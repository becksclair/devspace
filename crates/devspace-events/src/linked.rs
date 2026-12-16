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
    /// A thread's latest runs, newest first.
    fn runs<'a>(
        &'a self,
        environment: &'a str,
        thread_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>>>;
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

    fn runs<'a>(
        &'a self,
        environment: &'a str,
        thread_id: &'a str,
    ) -> BoxFuture<'a, Result<Vec<Value>>> {
        Box::pin(self.linked_runs(environment, thread_id))
    }

    fn same_project(&self, left: &str, right: &str) -> bool {
        Self::same_project(self, left, right)
    }
}

/// What the last poll that listed a thread saw of it.
struct Seen {
    run: [Value; 2],
    waiting: bool,
}

impl Seen {
    fn of(row: &Value) -> Self {
        Self {
            run: [row["latestRunId"].clone(), row["status"].clone()],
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
                // The next subscriber starts from when it subscribed.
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
        for row in rows.iter().rev() {
            let Some(id) = row["threadId"].as_str() else {
                continue;
            };
            let now = Seen::of(row);
            let before = seen.get(id);

            if now.waiting && !before.is_some_and(|before| before.waiting) {
                let at = row["updatedAt"].as_str().unwrap_or_default();
                let key = format!("{id}:{at}:needs_input");
                self.report(row, "thread.needs_input", &key, at, json!({}), since)?;
            }
            if before.is_none_or(|before| before.run != now.run) {
                // One thread that cannot be read must not stop the others. It stays unseen, so the
                // next polls try it again while it is in their window.
                let runs = match self.peers.runs(&self.environment, id).await {
                    Ok(runs) => runs,
                    Err(error) => {
                        tracing::debug!(environment = %self.environment, %error, "t3_linked_runs_failed");
                        continue;
                    }
                };
                for run in runs.iter().rev() {
                    self.report_settled(row, run, after, since)?;
                }
            }
            seen.insert(id.to_owned(), now);
        }
        seen.retain(|id, last| last.waiting || rows.iter().any(|row| row["threadId"] == *id));

        self.store
            .save_upstream_cursor(&self.stream(), &now_ms.to_string(), now_ms)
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
    use std::sync::Mutex;

    use anyhow::{Context, bail};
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
    struct Machine(Mutex<Option<Vec<Thread>>>);

    impl Machine {
        fn set(&self, threads: Option<Vec<Thread>>) {
            *self.0.lock().unwrap() = threads;
        }
    }

    impl Peers for Machine {
        fn environments(&self) -> Vec<String> {
            vec!["server".into()]
        }

        fn threads<'a>(&'a self, _: &'a str, since_ms: i64) -> BoxFuture<'a, Result<Vec<Value>>> {
            Box::pin(async move {
                let threads = self.0.lock().unwrap();
                let threads = threads.as_ref().context("offline")?;

                Ok(threads
                    .iter()
                    .map(|(row, _)| row.clone())
                    .filter(|row| row["updatedAt"].as_str() > Some(&iso(since_ms)))
                    .collect())
            })
        }

        fn runs<'a>(&'a self, _: &'a str, thread: &'a str) -> BoxFuture<'a, Result<Vec<Value>>> {
            Box::pin(async move {
                let threads = self.0.lock().unwrap();
                let found = threads
                    .iter()
                    .flatten()
                    .find(|(row, _)| row["threadId"] == thread);

                match found {
                    Some((_, runs)) => Ok(runs.clone()),
                    None => bail!("not found"),
                }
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

    #[tokio::test(start_paused = true)]
    async fn a_linked_machines_activity_is_reported_once_and_kept_while_it_is_away() {
        let (_directory, store) = open_store();
        let machine = Arc::new(Machine::default());
        let heard = Arc::new(Mutex::new(Vec::new()));
        let clock = clock();
        let shutdown = CancellationToken::new();
        let start = || {
            let heard = Arc::clone(&heard);
            let poller = Poller {
                environment: "server".into(),
                peers: Arc::clone(&machine) as Arc<dyn Peers>,
                store: Arc::clone(&store),
                clock: Arc::clone(&clock),
                delays: [Duration::from_secs(15), Duration::from_secs(60)],
                signal: Box::new(move |milestone| {
                    let key = [&milestone["type"], &milestone["runId"]];
                    heard.lock().unwrap().push(json!(key));
                }),
            };
            tokio::spawn(poller.run(shutdown.child_token()))
        };
        let take = || std::mem::take(&mut *heard.lock().unwrap());
        let settled = |run: &str| json!(["thread.run_settled", run]);

        // Nobody is subscribed, so the machine is left alone.
        machine.set(Some(vec![(
            thread("a", "completed", T0, false),
            vec![run("early", "completed", T0)],
        )]));
        start();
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
}
