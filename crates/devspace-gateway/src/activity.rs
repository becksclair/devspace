//! The per-workspace activity feed behind the app-only `workspace_activity`
//! tool: a bounded in-memory log with long polling.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use serde::Serialize;
use serde_json::Value;
use tokio::{sync::Notify, time::Instant};
use tokio_util::sync::CancellationToken;

const MAX_EVENTS: usize = 400;
const MAX_LABEL: usize = 180;
const MAX_WAIT: Duration = Duration::from_secs(30);
/// How long a closed workspace's feed stays readable.
const RETENTION_AFTER_CLOSE: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub id: String,
    pub display_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Running,
    Success,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    /// Assigned when the event is appended.
    pub seq: u64,
    pub workspace_id: String,
    pub operation_id: String,
    pub tool: String,
    pub machine: Machine,
    pub status: Status,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub events: Vec<Event>,
    pub latest_seq: u64,
    pub total_operations: u64,
}

#[derive(Default)]
struct Feed {
    events: VecDeque<Event>,
    last_seq: u64,
    operations: u64,
    expires_at: Option<Instant>,
}

#[derive(Default)]
pub struct ActivityLog {
    feeds: Mutex<HashMap<String, Feed>>,
    changed: Notify,
    closed: CancellationToken,
}

impl ActivityLog {
    pub fn append(&self, mut event: Event) {
        {
            let mut feeds = self.feeds();
            let feed = feeds.entry(event.workspace_id.clone()).or_default();
            feed.last_seq += 1;
            event.seq = feed.last_seq;
            if event.status == Status::Running {
                feed.operations += 1;
            }
            feed.events.push_back(event);
            if feed.events.len() > MAX_EVENTS {
                feed.events.pop_front();
            }
        }
        self.changed.notify_waiters();
    }

    /// Drops the workspace's feed after the retention period.
    pub fn expire(&self, workspace_id: &str) {
        if let Some(feed) = self.feeds().get_mut(workspace_id) {
            feed.expires_at = Some(Instant::now() + RETENTION_AFTER_CLOSE);
        }
        self.changed.notify_waiters();
    }

    pub fn list(&self, workspace_id: &str, after: u64, limit: usize) -> Page {
        self.list_with_expiry(workspace_id, after, limit).0
    }

    /// Returns as soon as events after `after` exist, or the feed restarted,
    /// and otherwise after `wait`.
    pub async fn wait(
        &self,
        workspace_id: &str,
        after: u64,
        limit: usize,
        wait: Duration,
        cancel: &CancellationToken,
    ) -> Page {
        let deadline = Instant::now() + wait.min(MAX_WAIT);

        loop {
            // Register before reading, so an event appended in between still wakes this waiter.
            let mut changed = std::pin::pin!(self.changed.notified());
            changed.as_mut().enable();

            let (page, expires_at) = self.list_with_expiry(workspace_id, after, limit);
            if !page.events.is_empty()
                || page.latest_seq < after
                || Instant::now() >= deadline
                || cancel.is_cancelled()
                || self.closed.is_cancelled()
            {
                return page;
            }

            let until = expires_at.map_or(deadline, |at| at.min(deadline));
            tokio::select! {
                () = changed => {}
                () = tokio::time::sleep_until(until) => {}
                () = cancel.cancelled() => {}
                () = self.closed.cancelled() => {}
            }
        }
    }

    /// Releases every waiting poll, for shutdown.
    pub fn close(&self) {
        self.closed.cancel();
    }

    fn list_with_expiry(
        &self,
        workspace_id: &str,
        after: u64,
        limit: usize,
    ) -> (Page, Option<Instant>) {
        let limit = limit.clamp(1, 200);
        let feeds = self.feeds();
        let Some(feed) = feeds.get(workspace_id) else {
            return (
                Page {
                    events: vec![],
                    latest_seq: 0,
                    total_operations: 0,
                },
                None,
            );
        };

        let events = if after == 0 {
            let skip = feed.events.len().saturating_sub(limit);
            feed.events.iter().skip(skip).cloned().collect()
        } else {
            feed.events
                .iter()
                .filter(|event| event.seq > after)
                .take(limit)
                .cloned()
                .collect()
        };

        (
            Page {
                events,
                latest_seq: feed.last_seq,
                total_operations: feed.operations,
            },
            feed.expires_at,
        )
    }

    /// The feeds still within retention.
    fn feeds(&self) -> MutexGuard<'_, HashMap<String, Feed>> {
        let mut feeds = self.feeds.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        feeds.retain(|_, feed| feed.expires_at.is_none_or(|at| at > now));
        feeds
    }
}

/// A short description of what a call acts on.
pub fn label(tool: &str, args: &Value) -> String {
    let arg = |key: &str| {
        args[key]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    };
    let path = arg("path");

    match tool {
        "grep_files" => match (arg("pattern"), path) {
            (Some(pattern), Some(path)) => truncate(&format!("{pattern} · {path}")),
            (pattern, path) => truncate(pattern.or(path).unwrap_or(tool)),
        },
        "find_files" => truncate(arg("pattern").or(path).unwrap_or(tool)),
        "run_shell" => truncate(arg("command").unwrap_or("shell command")),
        "terminal_start" => truncate(arg("command").unwrap_or("terminal")),
        "terminal_read" | "terminal_write" | "terminal_resize" | "terminal_status"
        | "terminal_close" => truncate(arg("terminalId").unwrap_or("terminal")),
        "show_changes" => "aggregate diff".into(),
        "workspace_status" => "capabilities and Git state".into(),
        "close_workspace" => "workspace session".into(),
        "multi_read" => "batch read".into(),
        "open_workspace" => truncate(path.unwrap_or("workspace")),
        "read_file" | "write_file" | "edit_file" | "list_directory" | "download_file"
        | "upload_file" => truncate(path.unwrap_or(tool)),
        _ => truncate(tool),
    }
}

/// A short description of how a call ended.
pub fn detail(tool: &str, result: &Value) -> String {
    if result["isError"] == true {
        return "failed".into();
    }

    let structured = &result["structuredContent"];
    match tool {
        "edit_file" | "write_file" => match result["details"]["diff"]
            .as_str()
            .filter(|diff| !diff.is_empty())
        {
            Some(diff) => {
                let changed = |sign: char, header: &str| {
                    diff.split('\n')
                        .filter(|line| line.starts_with(sign) && !line.starts_with(header))
                        .count()
                };
                format!("+{} −{}", changed('+', "+++"), changed('-', "---"))
            }
            None => "applied".into(),
        },
        "show_changes" => {
            let summary = &structured["summary"];
            let count = |key: &str| summary[key].as_u64();
            let files = count("files").unwrap_or_else(|| {
                structured["files"]
                    .as_array()
                    .map_or(0, |files| files.len() as u64)
            });
            format!(
                "{files} {} · +{} −{}",
                if files == 1 { "file" } else { "files" },
                count("additions").unwrap_or(0),
                count("removals").unwrap_or(0),
            )
        }
        "close_workspace" => match structured["workspace"]["closed"].as_bool() {
            Some(true) => "closed".into(),
            Some(false) => match structured["workspace"]["reason"].as_str().map(str::trim) {
                Some(reason) if !reason.is_empty() => truncate(&format!("remains open · {reason}")),
                _ => "remains open".into(),
            },
            None => "completed".into(),
        },
        "workspace_status" => "updated".into(),
        "open_workspace" => "opened".into(),
        _ if tool.starts_with("terminal_") => {
            let terminal = if structured["terminal"].is_object() {
                &structured["terminal"]
            } else {
                &structured["terminals"][0]
            };
            terminal["status"]
                .as_str()
                .map_or_else(|| line_count(result), str::to_owned)
        }
        _ => line_count(result),
    }
}

fn line_count(result: &Value) -> String {
    let text = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| item["type"] == "text")
        .filter_map(|item| item["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let lines = if text.is_empty() {
        0
    } else {
        text.split('\n').count()
    };

    format!("{lines} {}", if lines == 1 { "line" } else { "lines" })
}

/// Collapses whitespace and caps the length, counted in UTF-16 units as the
/// TypeScript gateway does.
fn truncate(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.encode_utf16().count() <= MAX_LABEL {
        return compact;
    }

    let mut units = 0;
    let mut short: String = compact
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units < MAX_LABEL
        })
        .collect();
    short.push('…');
    short
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn event(workspace: &str, status: Status) -> Event {
        Event {
            seq: 0,
            workspace_id: workspace.into(),
            operation_id: "op".into(),
            tool: "read_file".into(),
            machine: Machine {
                id: "a".into(),
                display_name: "A".into(),
            },
            status,
            label: "file".into(),
            detail: None,
            started_at: String::new(),
            duration_ms: None,
            created_at: String::new(),
        }
    }

    #[test]
    fn pages_are_bounded_and_ordered() {
        let log = ActivityLog::default();
        for _ in 0..500 {
            log.append(event("w", Status::Running));
        }

        let tail = log.list("w", 0, 10);
        assert_eq!(
            tail.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            (491..=500).collect::<Vec<_>>()
        );
        assert_eq!((tail.latest_seq, tail.total_operations), (500, 500));

        // Events 1 to 100 were dropped; a reader behind them resumes at the oldest kept.
        assert_eq!(log.list("w", 5, 10).events[0].seq, 101);
        assert_eq!(log.list("w", 0, 10_000).events.len(), 200);
    }

    #[tokio::test(start_paused = true)]
    async fn waits_for_this_workspace_only() {
        let log = ActivityLog::default();
        log.append(event("w", Status::Running));
        let cancel = CancellationToken::new();
        let started = Instant::now();

        let (page, ()) = tokio::join!(
            log.wait("w", 1, 10, Duration::from_secs(20), &cancel),
            async {
                tokio::time::sleep(Duration::from_secs(1)).await;
                log.append(event("other", Status::Running));
                tokio::time::sleep(Duration::from_secs(1)).await;
                log.append(event("w", Status::Success));
            }
        );

        assert_eq!(page.events.len(), 1);
        assert_eq!(page.events[0].seq, 2);
        assert_eq!(started.elapsed(), Duration::from_secs(2));
    }

    #[tokio::test(start_paused = true)]
    async fn long_polls_are_capped_and_released() {
        let log = ActivityLog::default();
        let cancel = CancellationToken::new();
        let started = Instant::now();
        log.wait("w", 0, 10, Duration::from_secs(600), &cancel)
            .await;
        assert_eq!(started.elapsed(), Duration::from_secs(30));

        // A poll past the end of an expired feed learns that it restarted.
        log.append(event("w", Status::Running));
        log.expire("w");
        log.append(event("w", Status::Running));
        let page = log.wait("w", 2, 10, Duration::from_secs(30), &cancel).await;
        assert!(page.events.is_empty());
        tokio::time::sleep(Duration::from_secs(31)).await;
        assert_eq!(log.list("w", 2, 10).latest_seq, 0);

        log.close();
        log.wait("w", 0, 10, Duration::from_secs(30), &cancel).await;
    }

    #[test]
    fn describes_calls_and_results() {
        assert_eq!(
            label("grep_files", &json!({"pattern": " a\n b ", "path": "src"})),
            "a b · src"
        );
        assert_eq!(
            label("run_shell", &json!({"command": " "})),
            "shell command"
        );
        let long = label("run_shell", &json!({"command": "x".repeat(500)}));
        assert_eq!(long.chars().count(), 180);
        assert!(long.ends_with('…'));

        let diff = "--- a\n+++ b\n+one\n+two\n-three\n same";
        assert_eq!(
            detail("edit_file", &json!({"details": {"diff": diff}})),
            "+2 −1"
        );
        assert_eq!(
            detail(
                "read_file",
                &json!({"content": [{"type": "text", "text": "a\nb"}]})
            ),
            "2 lines"
        );
        assert_eq!(detail("read_file", &json!({"isError": true})), "failed");
        assert_eq!(
            detail(
                "close_workspace",
                &json!({"structuredContent": {"workspace": {"closed": false, "reason": "dirty"}}})
            ),
            "remains open · dirty"
        );
        assert_eq!(
            detail(
                "show_changes",
                &json!({"structuredContent": {"summary": {"files": 1, "additions": 2}}})
            ),
            "1 file · +2 −0"
        );
    }
}
