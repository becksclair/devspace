use super::fleet::Host;
use super::*;
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use futures_util::{StreamExt, TryStreamExt, stream};
use std::sync::Weak;

#[derive(Clone, Debug)]
pub struct InboxCursor {
    pub cursor_ms: i64,
    pub reported_keys: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EventPosition {
    pub ingested_at_ms: i64,
    pub row_id: i64,
}

#[derive(Clone, Debug)]
pub struct RecentEvent {
    pub position: EventPosition,
    pub milestone: Value,
}

pub trait EventStore: Send + Sync {
    fn get_inbox_cursor(
        &self,
        principal: &str,
        reader: &str,
    ) -> anyhow::Result<Option<InboxCursor>>;
    fn save_inbox_cursor(
        &self,
        principal: &str,
        reader: &str,
        cursor: InboxCursor,
        now_ms: i64,
        keep_all_reported_keys: bool,
    ) -> anyhow::Result<()>;
    fn list_recent_events_page(
        &self,
        since_ms: i64,
        until_ms: i64,
        limit: usize,
        after: Option<EventPosition>,
        project_ids: Option<&[String]>,
    ) -> anyhow::Result<Vec<RecentEvent>>;
}

pub fn inbox_project_scope(principal_key: &str, project_ids: &[String]) -> (Vec<String>, String) {
    let mut ids: Vec<_> = project_ids.iter().map(|s| s.trim().to_owned()).collect();
    ids.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ids.dedup();
    let principal = format!("project-inbox:{}", json!([principal_key, ids]));
    (ids, principal)
}

#[derive(Default)]
pub(super) struct Inbox {
    cursors: HashMap<String, InboxCursor>,
    reads: HashMap<(String, String), Weak<AsyncMutex<()>>>,
    actions: HashMap<(String, String), Instant>,
}

impl Bridge {
    pub fn is_self_action(&self, request_id: &str, principal_key: &str) -> bool {
        self.0
            .inbox
            .lock()
            .unwrap()
            .actions
            .get(&(principal_key.into(), request_id.into()))
            .is_some_and(|t| *t > Instant::now())
    }
    pub(super) fn record_self_action(&self, request: String, principal: &str) {
        let now = Instant::now();
        let mut inbox = self.0.inbox.lock().unwrap();
        inbox.actions.retain(|_, expires| *expires > now);
        inbox
            .actions
            .insert((principal.into(), request), now + Duration::from_secs(600));
    }
}

impl EventPosition {
    fn parse(value: &str) -> Option<Self> {
        let (time, row) = value.split_once(':')?;
        if !time.bytes().chain(row.bytes()).all(|b| b.is_ascii_digit()) {
            return None;
        }
        let ingested_at_ms = time.parse().ok()?;
        let row_id = row.parse().ok()?;
        const MAX: i64 = (1 << 53) - 1;
        (ingested_at_ms <= MAX && (1..=MAX).contains(&row_id)).then_some(Self {
            ingested_at_ms,
            row_id,
        })
    }
}

impl std::fmt::Display for EventPosition {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.ingested_at_ms, self.row_id)
    }
}

pub(super) fn time(value: &Value) -> Option<i64> {
    Some(
        DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()?
            .timestamp_millis(),
    )
}

// Match JS Date.parse for ISO dates (UTC) and unzoned date-times (local time).
// Keep server timestamps on the stricter RFC 3339 path.
fn since_time(value: &Value) -> Option<i64> {
    if let Some(ms) = time(value) {
        return Some(ms);
    }
    let input = value.as_str()?;
    if let Ok(date) = NaiveDate::parse_from_str(input, "%Y-%m-%d") {
        return Some(date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis());
    }
    for format in ["%Y-%m-%dT%H:%M:%S%.f%#z", "%Y-%m-%dT%H:%M%#z"] {
        if let Ok(time) = DateTime::parse_from_str(input, format) {
            return Some(time.timestamp_millis());
        }
    }
    let local = NaiveDateTime::parse_from_str(input, "%Y-%m-%dT%H:%M:%S%.f")
        .or_else(|_| NaiveDateTime::parse_from_str(input, "%Y-%m-%dT%H:%M"))
        .ok()?;
    let local = local.and_local_timezone(Local).earliest()?;
    Some(local.timestamp_millis())
}

fn iso(ms: i64) -> Result<String> {
    Ok(DateTime::from_timestamp_millis(ms)
        .ok_or("Invalid inbox cursor.")?
        .to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn outcome(row: &Value) -> Option<&'static str> {
    match row["status"].as_str()? {
        "completed" => Some("finished"),
        "failed" | "rolled_back" => Some("failed"),
        "cancelled" | "interrupted" => Some("stopped"),
        _ => None,
    }
}

/// Names one outcome in a cursor's reported keys.
fn key(host: &Host, row: &Value) -> String {
    let machine = host.target().map(|id| format!("{id}/")).unwrap_or_default();

    format!(
        "{machine}{} {}",
        row["threadId"].as_str().unwrap_or_default(),
        row["updatedAt"].as_str().unwrap_or_default()
    )
}

/// How far a linked machine's clock may run behind this one before the inbox misses an outcome.
const SKEW_MS: i64 = 60_000;
/// Marks, among the reported keys, the time up to which a linked machine's outcomes were reported.
/// Present only where that is not the cursor, such as after the machine did not answer.
const AWAY: &str = "away:";

const STORE_ERROR: &str = "T3 inbox event store is unavailable.";
const CONCURRENCY: usize = 4;
const MAX_INBOX_ROWS: u64 = 1_000;
const INVALID_PROJECTS: &str =
    "projectIds must be a non-empty array of non-empty T3 project ID strings.";

struct Page {
    since: i64,
    implicit: i64,
    explicit: bool,
    checked: i64,
    projects: Option<Vec<String>>,
    prefix: String,
    after: Option<EventPosition>,
    reported: Vec<String>,
    /// Reported keys that an explicit `since` leaves out of the answer, but not out of the cursor.
    kept: Vec<String>,
    away: HashMap<String, i64>,
}

impl Page {
    fn new(
        args: &Value,
        projects: Option<Vec<String>>,
        saved: Option<InboxCursor>,
        events: bool,
    ) -> Result<Self> {
        let checked = Utc::now().timestamp_millis();
        let implicit = saved.as_ref().map_or(checked - 86_400_000, |c| c.cursor_ms);
        let explicit = !args["since"].is_null();
        let since = if explicit {
            since_time(&args["since"])
                .ok_or("since must be an ISO-8601 timestamp, for example 2026-11-09T17:00:00Z.")?
        } else {
            implicit
        };
        let prefix = if let Some(ids) = &projects {
            format!("{since}/{}/", json!(ids))
        } else {
            format!("{since}/")
        };
        let away = saved
            .iter()
            .flat_map(|saved| &saved.reported_keys)
            .filter_map(|key| {
                let (id, since) = key.strip_prefix(AWAY)?.split_once(' ')?;
                Some((id.to_owned(), since.parse().ok()?))
            })
            .collect();
        let mut reported = saved.map(|c| c.reported_keys).unwrap_or_default();
        let mut kept = vec![];
        if explicit {
            kept = std::mem::take(&mut reported);
        }
        let after = if events && args.get("recentEventsCursor").is_some() {
            let position=args["recentEventsCursor"]
                .as_str()
                .and_then(|v|v.strip_prefix(&prefix))
                .and_then(EventPosition::parse)
                .filter(|pos|explicit && pos.ingested_at_ms>since)
                .ok_or("recentEventsCursor must come from a previous page with the same explicit since and projectIds.")?;
            Some(position)
        } else {
            reported
                .iter()
                .find_map(|s| s.strip_prefix("event:").and_then(EventPosition::parse))
        };
        for keys in [&mut reported, &mut kept] {
            keys.retain(|s| !s.starts_with("event:") && !s.starts_with(AWAY));
        }
        Ok(Self {
            since,
            implicit,
            explicit,
            checked,
            projects,
            prefix,
            after,
            reported,
            kept,
            away,
        })
    }

    /// Where the previous check without `since` left the host's outcomes.
    fn unreported_since(&self, host: &Host) -> i64 {
        match host.target() {
            None => self.implicit,
            Some(id) => *self.away.get(id).unwrap_or(&(self.implicit - SKEW_MS)),
        }
    }

    fn since(&self, host: &Host) -> i64 {
        if self.explicit {
            self.since
        } else {
            self.unreported_since(host)
        }
    }

    fn is_new(&self, host: &Host, updated_at: &Value) -> bool {
        time(updated_at).is_some_and(|at| at > self.since(host))
    }

    fn events(
        &self,
        store: &dyn EventStore,
        bridge: &Bridge,
        principal: &str,
        projects: Option<&[String]>,
        out: &mut Value,
    ) -> Result<(bool, Option<EventPosition>)> {
        let mut page = store
            .list_recent_events_page(
                self.since + i64::from(self.explicit),
                self.checked,
                101,
                self.after,
                projects,
            )
            .map_err(|_| STORE_ERROR)?;
        let drained = page.len() <= 100;
        page.truncate(100);
        let last = page.last().map(|e| e.position).or(self.after);
        if !drained {
            out["recentEventsOmitted"] = json!(true);
            if self.explicit
                && let Some(last) = last
            {
                out["recentEventsCursor"] = json!(format!("{}{last}", self.prefix));
            }
        }
        out["recentEvents"] = page
            .into_iter()
            .map(|e| e.milestone)
            .filter(|m| {
                !(m["type"] == "thread.input_resolved"
                    && m["requestId"]
                        .as_str()
                        .is_some_and(|id| bridge.is_self_action(id, principal)))
            })
            .collect();
        Ok((drained, last))
    }

    // Implicit event reads include the cursor millisecond. An explicit since excludes it.
    fn advance(
        mut self,
        shown: &[(&Host, Value)],
        hosts: &[&Host],
        failed: &[&Host],
        drained: bool,
        events: bool,
        last: Option<EventPosition>,
    ) -> Option<InboxCursor> {
        let covered = if events {
            self.after.is_none() && self.since < self.implicit
        } else {
            self.since <= self.implicit
        };
        let advance = drained && (!self.explicit || covered);
        if self.explicit && !advance {
            return None;
        }
        let cursor_ms = if advance { self.checked } else { self.since };
        let mut away = vec![];
        for host in hosts {
            let Some(id) = host.target() else {
                continue;
            };
            let since = self.unreported_since(host);
            let behind = if advance {
                failed.iter().any(|other| other.target() == Some(id))
                    || (self.explicit && self.since > since)
            } else {
                self.away.contains_key(id)
            };
            if behind {
                away.push((id, since));
            }
        }
        let shown = shown.iter().map(|(host, row)| key(host, row));
        if advance {
            // The next check reads these machines from before this one, so it needs their keys.
            let recent = |key: &String| {
                key.split_once('/').is_some_and(|(id, rest)| {
                    away.iter().any(|(away, _)| *away == id)
                        || rest
                            .split_once(' ')
                            .and_then(|(_, at)| time(&json!(at)))
                            .is_some_and(|at| at > cursor_ms - SKEW_MS)
                })
            };
            self.reported.append(&mut self.kept);
            self.reported.extend(shown);
            self.reported.retain(recent);
        } else {
            self.reported.extend(shown);
            if self.projects.is_none() && !events && self.reported.len() > 1000 {
                self.reported.drain(..self.reported.len() - 1000);
            }
        }
        let away = away.iter().map(|(id, since)| format!("{AWAY}{id} {since}"));
        self.reported.extend(away);
        if let Some(pos) = last
            && pos.ingested_at_ms >= cursor_ms
        {
            self.reported.push(format!("event:{pos}"));
        }
        Some(InboxCursor {
            cursor_ms,
            reported_keys: self.reported,
        })
    }
}

impl Call<'_> {
    pub(super) async fn read_inbox(&self, args: Value, principal: &str) -> Result<Value> {
        let inner = &self.bridge.0;
        let store = inner.store.as_deref();
        let reader = if store.is_some() && !args["reader"].is_null() {
            string(&args["reader"]).ok_or("reader must be a non-empty string.")?
        } else {
            "default"
        };
        let (projects, owner) = if let Some(value) = args.get("projectIds") {
            let list = value
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or(INVALID_PROJECTS)?;
            let ids = list
                .iter()
                .map(|v| string(v).map(str::to_owned).ok_or(INVALID_PROJECTS))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let (ids, key) = inbox_project_scope(principal, &ids);
            (Some(ids), key)
        } else {
            (
                None,
                if store.is_some() {
                    principal
                } else {
                    "default"
                }
                .to_owned(),
            )
        };

        let lock = {
            let mut inbox = inner.inbox.lock().unwrap();
            inbox.reads.retain(|_, weak| weak.strong_count() > 0);
            let slot = inbox
                .reads
                .entry((owner.clone(), reader.to_owned()))
                .or_default();
            let lock = slot.upgrade().unwrap_or_default();
            *slot = Arc::downgrade(&lock);
            lock
        };
        let _guard = tokio::select! {
            _ = self.cancel.cancelled() => return Err(self.sent_failure()),
            guard = lock.lock() => guard,
        };
        let saved = match store {
            Some(store) => store
                .get_inbox_cursor(&owner, reader)
                .map_err(|_| STORE_ERROR)?,
            None => inner.inbox.lock().unwrap().cursors.get(&owner).cloned(),
        };
        let page = Page::new(&args, projects, saved, store.is_some())?;
        let limit = if args["limit"].is_null() {
            8
        } else {
            args["limit"]
                .as_u64()
                .filter(|v| (1..=20).contains(v))
                .ok_or("limit must be an integer from 1 to 20.")? as usize
        };
        let scope = self.inbox_scope(page.projects.as_deref()).await?;
        let (lists, unread) = self
            .each(scope.targets, |call, ids| async move {
                call.host_rows(ids).await
            })
            .await?;
        let failed: Vec<_> = scope.failed.into_iter().chain(unread).collect();
        let truncated = lists.iter().any(|(_, (_, more))| *more);
        let mut rows: Vec<_> = lists
            .into_iter()
            .flat_map(|(host, (rows, _))| rows.into_iter().map(move |row| (host, row)))
            .collect();
        rows.sort_by_cached_key(|(_, r)| std::cmp::Reverse(time(&r["updatedAt"])));
        let mut out = self
            .attention(&rows, truncated || !failed.is_empty())
            .await?;
        let reported: HashSet<_> = page.reported.iter().collect();
        rows.retain(|(_, row)| outcome(row).is_some());
        let total = rows.len();
        rows.retain(|(host, r)| {
            page.is_new(host, &r["updatedAt"]) && !reported.contains(&key(host, r))
        });
        out["counts"]["unsettledBacklog"] = json!(total - rows.len());
        let omitted = rows.len().saturating_sub(limit);
        rows.truncate(limit);
        let mut previews = 0;
        let tasks = rows
            .iter()
            .map(|(host, row)| {
                let finished = outcome(row) == Some("finished");
                if finished {
                    previews += 1;
                }
                let call = self.at(host);
                let preview = finished && previews <= 5;
                let page = &page;
                async move {
                    call.enrich(row, preview, finished && store.is_some(), page)
                        .await
                }
            })
            .collect::<Vec<_>>();
        let shown: Vec<_> = stream::iter(tasks)
            .buffered(CONCURRENCY)
            .try_collect()
            .await?;
        out["new"] = Value::Array(shown);
        out["omitted"] = json!(omitted);
        out["since"] = json!(iso(page.since)?);
        out["checkedAt"] = json!(iso(page.checked)?);
        let scoped = page.projects.is_some();
        let checked = page.checked;
        let (events_drained, last) = match store {
            Some(store) => {
                let projects = scope.projects.as_deref();
                page.events(store, self.bridge, principal, projects, &mut out)?
            }
            None => (true, None),
        };
        // Events of a project that could not be found may be among those just read, so the next check
        // reads them all again. A full page still moves on, or later events would never be shown.
        let last = if scope.unresolved && events_drained {
            page.after
        } else {
            last
        };
        let drained =
            omitted == 0 && (!scoped || !truncated) && !scope.unresolved && events_drained;
        if self.cancel.is_cancelled() {
            return Err(self.sent_failure());
        }
        let away: Vec<_> = failed.iter().map(|(host, _)| *host).collect();
        let cursor = page.advance(&rows, &scope.hosts, &away, drained, store.is_some(), last);
        if let Some(cursor) = cursor {
            if let Some(store) = store {
                store
                    .save_inbox_cursor(&owner, reader, cursor, checked, scoped)
                    .map_err(|_| STORE_ERROR)?;
            } else {
                inner.inbox.lock().unwrap().cursors.insert(owner, cursor);
            }
        }
        let failed = failed
            .iter()
            .map(|(host, failure)| host.unavailable(failure));
        fleet::partial(&mut out, failed.collect());
        Ok(output(out))
    }

    /// The host's threads that belong in an inbox, and whether there are more.
    async fn host_rows(&self, projects: Vec<Option<String>>) -> Result<(Vec<Value>, bool)> {
        let lists: Vec<_> = stream::iter(projects)
            .map(|id| self.inbox_rows(id))
            .buffered(CONCURRENCY)
            .try_collect()
            .await?;
        let truncated = lists.iter().any(|(_, more)| *more);
        let rows: Vec<_> = lists
            .into_iter()
            .flat_map(|(rows, _)| rows)
            .filter(|r| r["snoozed"] != true && r["settled"] != true && r["archived"] != true)
            // The copy that a move left behind is out of date.
            .filter(|r| !r["movedTo"].is_object())
            .collect();
        self.ensure_titles(&rows).await;

        Ok((rows, truncated))
    }

    /// The host's threads updated after `since`, subagents included, newest first.
    pub(super) async fn threads_since(&self, since: i64) -> Result<Vec<Value>> {
        let mut rows = vec![];
        let mut args = json!({"allProjects":true,"includeSubagents":true,"limit":100});
        loop {
            let data = self.data("t3_thread_list", args.clone()).await?;
            for row in records(&data["threads"]) {
                if time(&row["updatedAt"]).is_none_or(|at| at <= since) {
                    return Ok(rows);
                }
                rows.push(row.clone());
            }
            let Some(next) = data["nextCursor"].as_u64() else {
                return Ok(rows);
            };
            // A successful poll advances its saved timestamp. Drain the time window first, even
            // when the byte budget causes many short pages.
            if next <= args["cursor"].as_u64().unwrap_or_default() {
                return Err("T3 Code returned a thread-list cursor that did not advance.".into());
            }
            args["cursor"] = json!(next);
        }
    }

    async fn inbox_rows(&self, project: Option<String>) -> Result<(Vec<Value>, bool)> {
        let mut rows = vec![];
        let mut seen = HashSet::new();
        let mut args = json!({"settled":false,"includeSubagents":false});
        if let Some(id) = &project {
            args["projectId"] = json!(id);
        } else {
            args["allProjects"] = json!(true);
        }
        let mut cursor = 0;
        while cursor < MAX_INBOX_ROWS {
            args["limit"] = json!((MAX_INBOX_ROWS - cursor).min(100));
            let data = self.data("t3_thread_list", args.clone()).await?;
            for row in records(&data["threads"]) {
                if project.as_ref().is_some_and(|id| row["projectId"] != *id) {
                    continue;
                }
                if seen.insert(row["threadId"].to_string()) {
                    rows.push(row.clone());
                }
            }
            let Some(next) = data["nextCursor"].as_u64() else {
                return Ok((rows, false));
            };
            if next <= cursor {
                return Ok((rows, true));
            }
            cursor = next;
            args["cursor"] = json!(cursor);
        }
        Ok((rows, true))
    }

    fn summary(&self, row: &Value) -> Value {
        let mut out = pick(row, &["threadId", "title", "link", "updatedAt"]);
        out["project"] = self.project_title(row);
        self.host.stamp(&mut out);
        if let Some(id) = row["projectId"].as_str() {
            out["projectId"] = json!(id);
        }
        out
    }

    async fn attention(&self, rows: &[(&Host, Value)], truncated: bool) -> Result<Value> {
        let active: Vec<_> = rows
            .iter()
            .filter(|(_, r)| {
                matches!(
                    r["status"].as_str(),
                    Some("preparing" | "queued" | "starting" | "running" | "waiting")
                )
            })
            .collect();
        let mut uninspected = active.len().saturating_sub(60);
        let mut running = 0;
        let mut needs = vec![];
        let tasks = active
            .iter()
            .take(60)
            .map(|(host, row)| {
                let call = self.at(host);
                async move { call.answered(call.pending(row)).await }
            })
            .collect::<Vec<_>>();
        let mut answers = stream::iter(tasks).buffered(CONCURRENCY);
        while let Some(answer) = answers.next().await {
            match answer {
                Err(Failure::Tool(_)) => uninspected += 1,
                Err(err) => return Err(err),
                Ok(Some(detail)) => needs.push(detail),
                Ok(None) => running += 1,
            }
        }
        let incomplete = uninspected > 0 || truncated;
        let mut out =
            json!({"needsYou":needs,"needsYouIncomplete":incomplete,"counts":{"running":running}});
        if incomplete {
            out["uninspected"] = json!(uninspected);
        }
        Ok(out)
    }

    async fn pending(&self, row: &Value) -> Result<Option<Value>> {
        let Some(id) = string(&row["threadId"]) else {
            return Err(Failure::Tool(Value::Null));
        };
        let detail = self
            .data(
                "t3_thread_read",
                json!({"threadId":id,"limit":1,"maxCharsPerItem":1}),
            )
            .await?;
        if detail["thread"]["pendingRequestCount"]
            .as_u64()
            .unwrap_or(0)
            == 0
        {
            return Ok(None);
        }
        let mut out = self.summary(row);
        let list = self
            .optional("t3_pending_request", json!({"action":"list","threadId":id}))
            .await?;
        let Some(request) = list["requestIds"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(string)
        else {
            out["kind"] = json!("approval");
            return Ok(Some(out));
        };
        out["kind"] = json!("question");
        out["requestId"] = json!(request);
        let detail = self
            .optional(
                "t3_pending_request",
                json!({"action":"read","threadId":id,"requestId":request}),
            )
            .await?;
        if let Some(q) = records(&detail["questions"]).next() {
            out["questionId"] = q["id"].clone();
            out["question"] = q["question"].clone();
            out["options"] = records(&q["options"])
                .filter_map(|o| o["label"].as_str().map(Value::from))
                .collect();
        }
        Ok(Some(out))
    }

    async fn optional(&self, tool: &str, args: Value) -> Result<Value> {
        match self.data(tool, args).await {
            Err(Failure::Tool(_)) => Ok(Value::Null),
            result => result,
        }
    }

    async fn enrich(
        &self,
        row: &Value,
        preview: bool,
        updates: bool,
        page: &Page,
    ) -> Result<Value> {
        let mut out = self.summary(row);
        out["outcome"] = json!(outcome(row));
        if preview && string(&row["threadId"]).is_some() {
            let tail = self.tail(&row["threadId"], json!("messages"), 4, 300);
            match self.answered(tail).await {
                Ok(data) => {
                    if let Some(text) = records(&data["items"])
                        .rev()
                        .filter(|i| i["type"] == "assistant_message")
                        .find_map(|i| i["text"].as_str())
                    {
                        out["preview"] = json!(utf16_prefix(text, 300));
                    }
                }
                Err(Failure::Tool(_)) => {}
                Err(e) => return Err(e),
            }
        }
        if updates {
            let mut messages = vec![];
            if let Some(id) = string(&row["threadId"]) {
                let updates = self.updates(id, page, &mut messages);
                if let Err(e @ Failure::Message(_)) = self.answered(updates).await {
                    return Err(e);
                }
            }
            messages.reverse();
            out["updates"] = json!(messages);
        }
        Ok(out)
    }

    async fn updates(&self, id: &str, page: &Page, messages: &mut Vec<String>) -> Result<()> {
        static SEND: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r#"^\{\s*"toolName"\s*:\s*"(?:execute|(?:[^"]*(?:__|[./]))?send_to_user)""#)
                .unwrap()
        });
        let mut settled = HashSet::new();
        let mut args = json!({"threadId":id,"view":"activity","limit":40,"maxCharsPerItem":1024});
        if !page.explicit {
            args["runLimit"] = json!(5);
        }
        for index in 0..40 {
            let data = self.data("t3_thread_read", args.clone()).await?;
            if index == 0 {
                remove(&mut args, &["runLimit"]);
                for run in records(&data["recentRuns"]) {
                    if page.is_new(self.host, &run["completedAt"])
                        && let Some(id) = run["runId"].as_str()
                    {
                        settled.insert(id.to_owned());
                    }
                }
            }
            let mut relevant = false;
            for item in records(&data["items"]).rev() {
                let updated = page.is_new(self.host, &item["updatedAt"]);
                let in_run = item["runId"].as_str().is_some_and(|r| settled.contains(r));
                relevant |= updated || in_run;
                if item["type"] != "dynamic_tool"
                    || item["sourceThreadId"] != id
                    || !(updated || (!page.explicit && in_run))
                {
                    continue;
                }
                let Some(text) = item["text"].as_str().filter(|s| SEND.is_match(s)) else {
                    continue;
                };
                let mut text = text.to_owned();
                let mut offset = item["nextTextOffset"].as_u64();
                while let (Some(pos), Some(item_id)) = (offset, string(&item["itemId"])) {
                    let args = json!({
                        "threadId": id, "view": "activity", "itemId": item_id,
                        "textOffset": pos, "maxCharsPerItem": 20000
                    });
                    let detail = self.data("t3_thread_read", args).await?;
                    let chunk = &detail["items"][0];
                    let Some(rest) = chunk["text"].as_str() else {
                        break;
                    };
                    text = utf16_prefix(&text, pos as usize);
                    text.push_str(rest);
                    offset = chunk["nextTextOffset"].as_u64().filter(|n| *n > pos);
                }
                if let Ok(value) = serde_json::from_str::<Value>(&text)
                    && let Some(message) = sent_message(&value["output"])
                {
                    messages.push(message);
                }
            }
            let Some(earlier) = data["earlierPosition"].as_i64() else {
                break;
            };
            if !relevant
                || args["beforePosition"]
                    .as_i64()
                    .is_some_and(|prev| earlier >= prev)
            {
                break;
            }
            args["beforePosition"] = json!(earlier);
        }
        Ok(())
    }
}

fn utf16_prefix(text: &str, length: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(length).collect::<Vec<_>>())
}

fn sent_message(output: &Value) -> Option<String> {
    let parsed;
    let result = if let Some(text) = output.as_str() {
        parsed = serde_json::from_str::<Value>(text).ok()?;
        &parsed
    } else {
        output
    };
    if result["isError"] == true || result["is_error"] == true || !result["error"].is_null() {
        return None;
    }
    let data = if result["structuredContent"].is_object() {
        &result["structuredContent"]
    } else {
        result
    };
    if let Some(text) = string(&data["sentMessage"]) {
        return Some(text.into());
    }
    let blocks = if result.is_object() {
        &result["content"]
    } else {
        result
    };
    records(blocks)
        .filter(|b| b["type"] == "text")
        .find_map(|b| {
            let message = serde_json::from_str::<Value>(b["text"].as_str()?).ok()?;
            string(&message["sentMessage"]).map(str::to_owned)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_key_matches_javascript_utf16_order_and_escaping() {
        let (ids, key) =
            inbox_project_scope("a:\"b", &["\u{e000}".into(), " 🌿 ".into(), "🌿".into()]);
        assert_eq!(ids, ["🌿", "\u{e000}"]);
        assert_eq!(key, "project-inbox:[\"a:\\\"b\",[\"🌿\",\"\u{e000}\"]]");
    }

    #[test]
    fn event_positions_require_exact_js_integers_and_a_positive_row_id() {
        for value in [
            "1:0",
            "1:-1",
            "1:3:4",
            "1:9007199254740992",
            "-1:1",
            "1:",
            "1:+2",
        ] {
            assert!(EventPosition::parse(value).is_none());
        }
        assert_eq!(EventPosition::parse("1:3").unwrap().to_string(), "1:3");
    }

    #[test]
    fn an_explicit_later_window_cannot_consume_the_implicit_cursor() {
        let saved = InboxCursor {
            cursor_ms: 1000,
            reported_keys: vec![],
        };
        let page = Page::new(
            &json!({"since":"1970-01-01T00:00:02Z"}),
            None,
            Some(saved),
            true,
        )
        .unwrap();
        assert!(page.advance(&[], &[], &[], true, true, None).is_none());
    }

    #[test]
    fn a_machine_that_did_not_answer_keeps_its_place() {
        let entry = fleet::environments(&json!({"b78d0fa1-5f91-4561-8341-7d47a94559d5": {}}));
        let linked = Host::linked(entry.unwrap().remove(0));
        let hosts = [&Host::default(), &linked];
        let read = |saved| Page::new(&json!({}), None, Some(saved), true).unwrap();
        let start = InboxCursor {
            cursor_ms: 1_000_000,
            reported_keys: vec![],
        };

        // Two checks without the machine, then one with it.
        let first = read(start).advance(&[], &hosts, &hosts[1..], true, true, None);
        let second = read(first.unwrap()).advance(&[], &hosts, &hosts[1..], true, true, None);
        let page = read(second.unwrap());
        assert!(page.since(hosts[0]) > 1_000_000);
        assert_eq!(page.since(&linked), 1_000_000 - SKEW_MS);

        // Its outcome is reported once, although the next check looks a minute further back.
        let row = json!({"threadId":"thread","updatedAt":iso(page.checked).unwrap()});
        let shown = [(&linked, row.clone())];
        let third = page.advance(&shown, &hosts, &[], true, true, None).unwrap();
        let page = read(third);
        assert!(page.is_new(&linked, &row["updatedAt"]));
        assert_eq!(page.reported, [key(&linked, &row)]);
        assert!(page.away.is_empty());
    }
}
