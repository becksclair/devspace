//! Finds activity on linked machines. T3 streams milestones only of its own threads, so this polls
//! the machines in `t3.environments` while anyone is subscribed, and reports what changed as the
//! same milestones. Questions answered, guest requests and pull request wakes cannot be told from a
//! poll, so they are not reported for linked machines.

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::Result;
use devspace_t3::Bridge;
use mcp_kit::BoxFuture;
use serde_json::{Value, json};
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;

use crate::{dispatcher::Clock, store::EventStore};

/// Time between polls, and the longest wait after failures.
pub(crate) const POLL_DELAYS: [Duration; 2] = [Duration::from_secs(15), Duration::from_secs(120)];
/// Each poll looks this much further back, so a linked machine's slow clock hides nothing.
const OVERLAP_MS: i64 = 60_000;
/// An older position is not resumed after a restart.
const MAX_RESUME_MS: i64 = 24 * 60 * 60 * 1000;

/// Access to linked machines through the local T3.
pub(crate) trait Peers: Send + Sync + 'static {
    fn environments(&self) -> Vec<String>;
    /// Threads updated after `since_ms`.
    fn threads<'a>(
        &'a self,
        environment: &'a str,
        since_ms: i64,
    ) -> BoxFuture<'a, Result<Vec<Value>>>;
    /// A thread's latest `recentRuns`, newest first, and `pendingQuestionRequestIds`. Null when it
    /// is gone.
    fn thread<'a>(
        &'a self,
        environment: &'a str,
        thread_id: &'a str,
    ) -> BoxFuture<'a, Result<Value>>;
    /// Whether two project IDs are copies of one project on different machines.
    fn same_project(&self, left: &str, right: &str) -> bool;
}

impl Peers for Bridge {
    fn environments(&self) -> Vec<String> {
        self.linked_environments()
    }

    fn threads<'a>(
        &'a self,
        environment: &'a str,
        since_ms: i64,
    ) -> BoxFuture<'a, Result<Vec<Value>>> {
        Box::pin(self.linked_threads(environment, since_ms))
    }

    fn thread<'a>(
        &'a self,
        environment: &'a str,
        thread_id: &'a str,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(self.linked_thread(environment, thread_id))
    }

    fn same_project(&self, left: &str, right: &str) -> bool {
        Self::same_project(self, left, right)
    }
}

/// What the last poll that listed a thread saw of it. Any change is worth a read: a queued run hides
/// the end of the one before it, and a new question looks like the last one.
struct Seen {
    updated_at: Value,
    waiting: bool,
}

impl Seen {
    fn of(row: &Value) -> Self {
        Self {
            updated_at: row["updatedAt"].clone(),
            waiting: row["waitingForInput"] == true,
        }
    }
}

/// Polls one linked machine.
pub(crate) struct Poller {
    pub environment: String,
    pub peers: Arc<dyn Peers>,
    pub store: Arc<EventStore>,
    pub clock: Clock,
    pub delays: [Duration; 2],
    pub signal: Box<dyn Fn(&Value) + Send + Sync>,
}

impl Poller {
    pub async fn run(self, shutdown: CancellationToken) {
        let [interval, longest] = self.delays;
        let mut delay = interval;
        let mut since = self.resume();
        let mut seen = HashMap::new();

        loop {
            tokio::select! {
                () = shutdown.cancelled() => return,
                () = sleep(delay) => {}
            }

            let now_ms = (self.clock)();
            if !self.store.active_count(now_ms).is_ok_and(|count| count > 0) {
                // The next subscriber starts from its first poll, less the overlap.
                since = None;
                seen.clear();
                continue;
            }
            let polled = tokio::select! {
                () = shutdown.cancelled() => return,
                polled = self.poll(since.unwrap_or(now_ms), now_ms, &mut seen) => polled,
            };
            match polled {
                Ok(()) => {
                    since = Some(now_ms);
                    delay = interval;
                }
                // The position stays, so the machine's activity is found once it answers.
                Err(error) => {
                    since = since.or(Some(now_ms));
                    delay = (delay * 2).min(longest);
                    tracing::debug!(environment = %self.environment, %error, "t3_linked_poll_failed");
                }
            }
        }
    }

    fn stream(&self) -> String {
        format!("linked:{}", self.environment)
    }

    fn resume(&self) -> Option<i64> {
        let cursor = self.store.upstream_cursor(&self.stream()).ok()??;
        let since: i64 = cursor.parse().ok()?;

        (since >= (self.clock)() - MAX_RESUME_MS).then_some(since)
    }

    async fn poll(&self, since: i64, now_ms: i64, seen: &mut HashMap<String, Seen>) -> Result<()> {
        let after = since - OVERLAP_MS;
        let rows = self.peers.threads(&self.environment, after).await?;
        let mut unread = None;
        for row in rows.iter().rev() {
            let Some(id) = row["threadId"].as_str() else {
                continue;
            };
            let now = Seen::of(row);
            let before = seen.get(id);
            if before.is_some_and(|before| before.updated_at == now.updated_at) {
                continue;
            }
            // One thread that cannot be read must not stop the others. It stays unseen, and the
            // position stays too, so the next poll tries it again.
            let thread = match self.peers.thread(&self.environment, id).await {
                Ok(thread) => thread,
                Err(error) => {
                    unread = Some(error);
                    continue;
                }
            };

            let waited = before.is_some_and(|before| before.waiting);
            self.report_questions(row, &thread, now.waiting && !waited, since)?;
            for run in thread["recentRuns"].as_array().into_iter().flatten().rev() {
                self.report_settled(row, run, after, since)?;
            }
            seen.insert(id.to_owned(), now);
        }
        seen.retain(|id, last| last.waiting || rows.iter().any(|row| row["threadId"] == *id));
        if let Some(error) = unread {
            return Err(error);
        }

        self.store
            .save_upstream_cursor(&self.stream(), &now_ms.to_string(), now_ms)
    }

    /// Reports each open question once. An approval has no ID here, so it counts as news when the
    /// thread starts to wait.
    fn report_questions(
        &self,
        row: &Value,
        thread: &Value,
        started: bool,
        since: i64,
    ) -> Result<()> {
        let id = row["threadId"].as_str().unwrap_or_default();
        let at = row["updatedAt"].as_str().unwrap_or_default();
        let asked = thread["pendingQuestionRequestIds"].as_array();
        let mut requests: Vec<_> = asked
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if requests.is_empty() && started {
            requests.push(at);
        }
        for request in requests {
            let key = format!("{id}:{request}:needs_input");
            self.report(row, "thread.needs_input", &key, at, json!({}), since)?;
        }

        Ok(())
    }

    fn report_settled(&self, row: &Value, run: &Value, after: i64, since: i64) -> Result<()> {
        let settled = matches!(
            run["status"].as_str(),
            Some("completed" | "failed" | "interrupted" | "cancelled")
        );
        let (Some(run_id), Some(at)) = (run["runId"].as_str(), run["completedAt"].as_str()) else {
            return Ok(());
        };
        // T3 does not report a run that was cancelled before it started either.
        let recent =
            chrono::DateTime::parse_from_rfc3339(at).is_ok_and(|at| at.timestamp_millis() > after);
        if !settled || !recent || !run["startedAt"].is_string() {
            return Ok(());
        }

        let detail = json!({"runId": run_id, "outcome": run["status"]});
        self.report(row, "thread.run_settled", run_id, at, detail, since)
    }

    /// Stores and signals a milestone once. `key` names it on its machine.
    fn report(
        &self,
        row: &Value,
        kind: &str,
        key: &str,
        at: &str,
        mut milestone: Value,
        since: i64,
    ) -> Result<()> {
        let stream = self.stream();
        milestone["id"] = json!(format!("{stream}:{key}"));
        milestone["type"] = json!(kind);
        milestone["occurredAt"] = json!(at);
        milestone["actor"] = json!({"type": "agent"});
        milestone["isSubagentChild"] = json!(row["relationshipToParent"] == "subagent");
        for field in [
            "projectId",
            "threadId",
            "parentThreadId",
            "environmentId",
            "machine",
        ] {
            milestone[field] = row[field].clone();
        }

        // The position moves only after the whole poll, so a failure repeats it.
        let now_ms = (self.clock)();
        if self
            .store
            .ingest(&stream, &since.to_string(), &milestone, now_ms)?
        {
            (self.signal)(&milestone);
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering::SeqCst},
    };

    use anyhow::{Context, ensure};
    use devspace_t3::EventStore as _;

    use super::*;
    use crate::{
        dispatcher::iso,
        testing::{T0, advance, chain, clock, inbox, open_store, save},
    };

    /// A thread row with its runs.
    type Thread = (Value, Vec<Value>);

    /// One linked machine with scripted threads. `None` does not answer.
    #[derive(Default)]
    struct Machine {
        threads: Mutex<Option<Vec<Thread>>>,
        /// How many thread reads fail before one is answered.
        failures: AtomicUsize,
    }

    impl Machine {
        fn set(&self, threads: Option<Vec<Thread>>) {
            *self.threads.lock().unwrap() = threads;
        }
    }

    impl Peers for Machine {
        fn environments(&self) -> Vec<String> {
            vec!["server".into()]
        }

        fn threads<'a>(&'a self, _: &'a str, since_ms: i64) -> BoxFuture<'a, Result<Vec<Value>>> {
            Box::pin(async move {
                let threads = self.threads.lock().unwrap();
                let threads = threads.as_ref().context("offline")?;

                Ok(threads
                    .iter()
                    .map(|(row, _)| row.clone())
                    .filter(|row| row["updatedAt"].as_str() > Some(&iso(since_ms)))
                    .collect())
            })
        }

        fn thread<'a>(&'a self, _: &'a str, thread: &'a str) -> BoxFuture<'a, Result<Value>> {
            Box::pin(async move {
                let failed = self
                    .failures
                    .try_update(SeqCst, SeqCst, |left| left.checked_sub(1));
                ensure!(failed.is_err(), "timed out");
                let threads = self.threads.lock().unwrap();
                let mut threads = threads.iter().flatten();
                let found = threads.find(|(row, _)| row["threadId"] == thread);

                Ok(found.map_or(Value::Null, |(row, runs)| {
                    json!({"recentRuns": runs, "pendingQuestionRequestIds": row["asked"]})
                }))
            })
        }

        fn same_project(&self, _: &str, _: &str) -> bool {
            false
        }
    }

    fn thread(id: &str, status: &str, at: i64, waiting: bool) -> Value {
        json!({
            "threadId": id, "projectId": "copy", "status": status, "latestRunId": "run",
            "updatedAt": iso(at), "waitingForInput": waiting, "environmentId": "server",
        })
    }

    fn run(id: &str, status: &str, at: i64) -> Value {
        let completed = (status != "running").then(|| iso(at));
        json!({"runId": id, "status": status, "startedAt": iso(at), "completedAt": completed})
    }

    type Heard = Arc<Mutex<Vec<Value>>>;

    /// A poller for `machine` that writes down what it reports.
    fn poller(machine: &Arc<Machine>, store: &Arc<EventStore>, clock: &Clock) -> (Poller, Heard) {
        let heard = Heard::default();
        let signal = Arc::clone(&heard);
        let poller = Poller {
            environment: "server".into(),
            peers: Arc::clone(machine) as Arc<dyn Peers>,
            store: Arc::clone(store),
            clock: Arc::clone(clock),
            delays: [Duration::from_secs(15), Duration::from_secs(60)],
            signal: Box::new(move |milestone| {
                let key = [&milestone["type"], &milestone["runId"]];
                signal.lock().unwrap().push(json!(key));
            }),
        };

        (poller, heard)
    }

    fn settled(run: &str) -> Value {
        json!(["thread.run_settled", run])
    }

    #[tokio::test(start_paused = true)]
    async fn a_linked_machines_activity_is_reported_once_and_kept_while_it_is_away() {
        let (_directory, store) = open_store();
        let machine = Arc::new(Machine::default());
        let clock = clock();
        let shutdown = CancellationToken::new();
        let (poller, heard) = poller(&machine, &store, &clock);
        let take = || std::mem::take(&mut *heard.lock().unwrap());

        // Nobody is subscribed, so the machine is left alone.
        machine.set(Some(vec![(
            thread("a", "completed", T0, false),
            vec![run("early", "completed", T0)],
        )]));
        tokio::spawn(poller.run(shutdown.child_token()));
        advance(Duration::from_secs(90)).await;
        assert!(take().is_empty());

        save(
            &store,
            &inbox(chain("a"), "https://example.com/hook"),
            clock(),
        );
        advance(Duration::from_secs(16)).await;
        assert!(take().is_empty(), "earlier activity is not news");

        // A run that settles between polls is found although the next one already runs.
        let now = clock();
        machine.set(Some(vec![
            (
                thread("a", "running", now, false),
                vec![
                    run("second", "running", now),
                    run("first", "completed", now),
                ],
            ),
            (thread("b", "waiting", now, true), vec![]),
        ]));
        advance(Duration::from_secs(45)).await;
        let mut first = take();
        first.sort_by_key(Value::to_string);
        assert_eq!(
            first,
            [json!(["thread.needs_input", null]), settled("first")]
        );

        // It finishes while its machine does not answer, longer than the overlap.
        let done = clock();
        machine.set(None);
        advance(Duration::from_secs(300)).await;
        assert!(take().is_empty());
        machine.set(Some(vec![(
            thread("a", "failed", done, false),
            vec![
                run("second", "failed", done),
                run("first", "completed", now),
            ],
        )]));
        advance(Duration::from_secs(61)).await;
        assert_eq!(take(), [settled("second")]);

        // A restart repeats nothing.
        shutdown.cancel();
        let events = store.list_recent_events_page(0, i64::MAX, 10, None, None);
        assert_eq!(events.unwrap().len(), 3);
        assert!(
            store
                .upstream_cursor("linked:server")
                .unwrap()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                > done
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_queued_run_a_second_question_and_a_failed_read_hide_nothing() {
        let (_directory, store) = open_store();
        let machine = Arc::new(Machine::default());
        let clock = clock();
        save(
            &store,
            &inbox(chain("a"), "https://example.com/hook"),
            clock(),
        );
        let (poller, heard) = poller(&machine, &store, &clock);
        let take = || std::mem::take(&mut *heard.lock().unwrap());
        tokio::spawn(poller.run(CancellationToken::new()));

        // A queued run is the latest before and after the active one ends.
        let queued =
            json!({"runId": "next", "status": "queued", "startedAt": null, "completedAt": null});
        let began = clock();
        machine.set(Some(vec![(
            thread("a", "running", began, false),
            vec![queued, run("active", "running", began)],
        )]));
        advance(Duration::from_secs(40)).await;
        assert!(take().is_empty());
        let ended = clock();
        machine.set(Some(vec![(
            thread("a", "running", ended, false),
            vec![
                run("next", "running", ended),
                run("active", "completed", ended),
            ],
        )]));
        advance(Duration::from_secs(40)).await;
        assert_eq!(take(), [settled("active")]);

        // The second question is asked before a poll sees the first one answered.
        let asks = |request: &str, at: i64| {
            let mut row = thread("b", "waiting", at, true);
            row["asked"] = json!([request]);
            Some(vec![(row, vec![])])
        };
        for request in ["one", "two"] {
            machine.set(asks(request, clock()));
            advance(Duration::from_secs(40)).await;
            assert_eq!(take(), [json!(["thread.needs_input", null])], "{request}");
        }
        machine.set(asks("two", clock()));
        advance(Duration::from_secs(40)).await;
        assert!(take().is_empty(), "an open question is not news again");

        // The first read after a long absence fails.
        let done = clock();
        machine.set(None);
        advance(Duration::from_secs(300)).await;
        machine.failures.store(1, SeqCst);
        machine.set(Some(vec![(
            thread("c", "completed", done, false),
            vec![run("late", "completed", done)],
        )]));
        advance(Duration::from_secs(200)).await;
        assert_eq!(take(), [settled("late")]);
    }
}
