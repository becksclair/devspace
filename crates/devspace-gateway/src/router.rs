//! Routes workspace tools to the machine that owns the workspace, and keeps
//! each machine's own workspace IDs private.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::future::join_all;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    ExecutionTarget, TargetError,
    activity::{self, ActivityLog, Event, Machine, Status},
    now_iso,
    workspace_store::{Binding, WorkspaceStore},
};

pub struct MachineEntry {
    pub id: String,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub canonical: bool,
    pub target: Arc<dyn ExecutionTarget>,
}

#[derive(Debug)]
pub struct Routed {
    pub result: Value,
    pub machine: Machine,
    /// Empty when `open_workspace` did not open a workspace.
    pub public_workspace_id: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RouteError {
    UnknownMachine(String),
    TargetUnavailable(String),
    UnknownWorkspace(String),
    Cancelled,
    /// The machine's own error message.
    Failed(String),
}

impl RouteError {
    /// The routing failure's code in logs, or `None` when routing succeeded.
    #[must_use]
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::UnknownMachine(_) => Some("unknown_machine"),
            Self::TargetUnavailable(_) => Some("target_unavailable"),
            Self::UnknownWorkspace(_) => Some("unknown_workspace"),
            Self::Cancelled | Self::Failed(_) => None,
        }
    }
}

impl std::fmt::Display for RouteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownMachine(message)
            | Self::TargetUnavailable(message)
            | Self::UnknownWorkspace(message)
            | Self::Failed(message) => f.write_str(message),
            Self::Cancelled => f.write_str("Request cancelled"),
        }
    }
}

impl std::error::Error for RouteError {}

impl From<rusqlite::Error> for RouteError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

pub struct Router {
    machines: HashMap<String, MachineEntry>,
    /// Every ID and alias, normalized, to a machine ID.
    names: BTreeMap<String, String>,
    canonical: String,
    store: WorkspaceStore,
    pub activity: ActivityLog,
}

impl Router {
    pub fn new(machines: Vec<MachineEntry>, store: WorkspaceStore) -> anyhow::Result<Self> {
        let mut names = BTreeMap::new();
        let mut by_id = HashMap::new();
        let mut canonical = None;

        for mut machine in machines {
            machine.id = normalize(&machine.id);
            for name in std::iter::once(&machine.id).chain(&machine.aliases) {
                let name = normalize(name);
                anyhow::ensure!(
                    !name.is_empty() && names.insert(name.clone(), machine.id.clone()).is_none(),
                    "Duplicate machine ID or alias: {name}"
                );
            }
            if machine.canonical {
                anyhow::ensure!(
                    canonical.replace(machine.id.clone()).is_none(),
                    "Gateway requires exactly one canonical machine"
                );
            }
            by_id.insert(machine.id.clone(), machine);
        }

        Ok(Self {
            machines: by_id,
            names,
            canonical: canonical
                .ok_or_else(|| anyhow::anyhow!("Gateway requires exactly one canonical machine"))?,
            store,
            activity: ActivityLog::default(),
        })
    }

    /// Fails when the bindings database cannot answer.
    pub fn ping(&self) -> rusqlite::Result<()> {
        self.store.ping()
    }

    /// Ends the running calls of every machine, within `limit`.
    pub async fn stop(&self, limit: Duration) {
        join_all(
            self.machines
                .values()
                .map(|machine| machine.target.stop(limit)),
        )
        .await;
    }

    pub async fn execute(
        &self,
        tool: &str,
        mut args: Value,
        request_id: &str,
        cancel: &CancellationToken,
    ) -> Result<Routed, RouteError> {
        if tool == "open_workspace" {
            return self.open(args, request_id, cancel).await;
        }

        let public_id = args["workspaceId"].as_str().unwrap_or_default().to_owned();
        let binding = if public_id.is_empty() {
            None
        } else {
            self.store.get(&public_id)?
        };
        let binding = binding.ok_or_else(|| unknown_workspace(&public_id))?;
        let machine = self.machines.get(&binding.machine_id).ok_or_else(|| {
            RouteError::TargetUnavailable(format!(
                "Workspace target {} is no longer configured.",
                binding.machine_id
            ))
        })?;

        let started = Instant::now();
        let started_at = now_iso();
        let running = Event {
            seq: 0,
            workspace_id: public_id.clone(),
            operation_id: Uuid::new_v4().to_string(),
            tool: tool.to_owned(),
            machine: machine.public(),
            status: Status::Running,
            label: activity::label(tool, &args),
            detail: None,
            started_at: started_at.clone(),
            duration_ms: None,
            created_at: started_at,
        };
        self.activity.append(running.clone());

        // Records an end even if this future is dropped mid-call, so the card never shows a
        // call as running forever.
        let mut finish = Finish {
            log: &self.activity,
            event: Some(running),
            started,
        };

        args["workspaceId"] = json!(binding.executor_workspace_id);
        let result = match machine.target.execute(tool, args, request_id, cancel).await {
            Ok(result) => result,
            Err(error) => {
                finish.record(Status::Error, "failed".into());
                return Err(self.call_error(error, machine, &public_id)?);
            }
        };

        let closed =
            tool == "close_workspace" && result["structuredContent"]["workspace"]["closed"] == true;
        let result = rewrite_workspace_id(result, &binding.executor_workspace_id, &public_id);
        let failed = result["isError"] == true;
        let event = finish.record(
            if failed {
                Status::Error
            } else {
                Status::Success
            },
            activity::detail(tool, &result),
        );
        if let (Some(event), "multi_read") = (event, tool) {
            self.record_each_read(&event, &result);
        }

        if closed {
            self.store
                .delete_by_executor(&machine.id, &binding.executor_workspace_id)?;
            self.activity.expire(&public_id);
        } else {
            self.store.touch(&public_id)?;
        }

        Ok(Routed {
            result,
            machine: machine.public(),
            public_workspace_id: public_id,
        })
    }

    async fn open(
        &self,
        mut args: Value,
        request_id: &str,
        cancel: &CancellationToken,
    ) -> Result<Routed, RouteError> {
        let requested = args.as_object_mut().and_then(|args| args.remove("machine"));
        let id = match &requested {
            None => Some(&self.canonical),
            Some(name) => name
                .as_str()
                .and_then(|name| self.names.get(&normalize(name))),
        };
        let machine = id.and_then(|id| self.machines.get(id)).ok_or_else(|| {
            let requested = requested.unwrap_or_default();
            let valid = self
                .names
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            let shown = if requested.is_string() {
                requested
            } else {
                json!(requested.to_string())
            };
            RouteError::UnknownMachine(format!("Unknown machine {shown}. Valid machines: {valid}."))
        })?;

        let result = match machine
            .target
            .execute("open_workspace", args, request_id, cancel)
            .await
        {
            Ok(result) => result,
            Err(TargetError::Failed(message)) => return Err(RouteError::Failed(message)),
            Err(error) => return Err(self.call_error(error, machine, "")?),
        };
        let executor_id = result["structuredContent"]["workspaceId"]
            .as_str()
            .unwrap_or_default()
            .to_owned();

        if executor_id.is_empty() || result["isError"] == true {
            let result = if executor_id.is_empty() {
                result
            } else {
                rewrite_workspace_id(result, &executor_id, "")
            };
            return Ok(Routed {
                result,
                machine: machine.public(),
                public_workspace_id: String::new(),
            });
        }

        let public_id = match self.store.find_by_executor(&machine.id, &executor_id)? {
            Some(existing) => {
                self.store.touch(&existing.public_workspace_id)?;
                existing.public_workspace_id
            }
            None => {
                let binding = Binding {
                    public_workspace_id: format!("gw_{}", Uuid::new_v4()),
                    machine_id: machine.id.clone(),
                    executor_workspace_id: executor_id.clone(),
                };
                self.store.save(&binding)?;
                binding.public_workspace_id
            }
        };

        let mut result = rewrite_workspace_id(result, &executor_id, &public_id);
        result["structuredContent"]["machine"] = json!(machine.public());

        Ok(Routed {
            result,
            machine: machine.public(),
            public_workspace_id: public_id,
        })
    }

    /// Turns a machine's error into the caller's, and forgets a workspace the
    /// machine no longer has.
    fn call_error(
        &self,
        error: TargetError,
        machine: &MachineEntry,
        public_id: &str,
    ) -> Result<RouteError, RouteError> {
        Ok(match error {
            TargetError::Cancelled => RouteError::Cancelled,
            TargetError::Unavailable(_) => RouteError::TargetUnavailable(format!(
                "Target {} is unavailable.",
                machine.display_name
            )),
            TargetError::Failed(message)
                if message.contains("Unknown workspaceId:")
                    || message.contains("Workspace is not active:") =>
            {
                self.store.delete(public_id)?;
                self.activity.expire(public_id);
                unknown_workspace(public_id)
            }
            TargetError::Failed(message) => RouteError::Failed(message),
        })
    }

    /// Adds one event per file, so the card shows what a batch read touched.
    fn record_each_read(&self, batch: &Event, result: &Value) {
        let Some(reads) = result["structuredContent"]["results"].as_array() else {
            return;
        };
        let each = batch
            .duration_ms
            .map(|total| total / reads.len().max(1) as u64);

        for (index, read) in reads.iter().enumerate() {
            let path = read["path"].as_str().unwrap_or_default();
            let status = read["status"].as_str().unwrap_or_default();
            let mut name: String = path
                .chars()
                .take(80)
                .map(|c| {
                    if c.is_ascii_alphanumeric() || "._-".contains(c) {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            if name.is_empty() {
                name = "file".into();
            }

            self.activity.append(Event {
                operation_id: format!("{}:{name}:{index}", batch.operation_id),
                tool: "read_file".into(),
                status: if status == "ok" {
                    Status::Success
                } else {
                    Status::Error
                },
                label: format!("read_file {path}"),
                detail: Some(status.to_owned()),
                duration_ms: each,
                ..batch.clone()
            });
        }
    }
}

impl MachineEntry {
    fn public(&self) -> Machine {
        Machine {
            id: self.id.clone(),
            display_name: self.display_name.clone(),
        }
    }
}

struct Finish<'a> {
    log: &'a ActivityLog,
    event: Option<Event>,
    started: Instant,
}

impl Finish<'_> {
    fn record(&mut self, status: Status, detail: String) -> Option<Event> {
        let event = Event {
            status,
            detail: Some(detail),
            duration_ms: Some(
                u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX),
            ),
            created_at: now_iso(),
            ..self.event.take()?
        };
        self.log.append(event.clone());
        Some(event)
    }
}

impl Drop for Finish<'_> {
    fn drop(&mut self) {
        self.record(Status::Error, "failed".into());
    }
}

fn normalize(name: &str) -> String {
    name.trim().to_lowercase()
}

fn unknown_workspace(public_id: &str) -> RouteError {
    let shown = if public_id.is_empty() {
        "<missing>"
    } else {
        public_id
    };
    RouteError::UnknownWorkspace(format!(
        "Unknown workspaceId: {shown}. Call open_workspace first."
    ))
}

/// Replaces a machine's workspace ID in the fields that name a workspace, at any
/// depth, and in the fixed opening words of a text block. File content, diffs, logs
/// and terminal output stay byte-identical even when they contain the ID.
fn rewrite_workspace_id(value: Value, private: &str, public: &str) -> Value {
    match value {
        Value::Array(items) => items
            .into_iter()
            .map(|item| rewrite_workspace_id(item, private, public))
            .collect(),
        Value::Object(fields) => fields
            .into_iter()
            .map(|(key, item)| {
                let item = match (key.as_str(), item) {
                    ("workspaceId" | "executorWorkspaceId", item) if item == private => {
                        json!(public)
                    }
                    ("content", Value::Array(blocks)) => blocks
                        .into_iter()
                        .map(|block| rewrite_block(block, private, public))
                        .collect(),
                    (_, item) => rewrite_workspace_id(item, private, public),
                };
                (key, item)
            })
            .collect(),
        other => other,
    }
}

fn rewrite_block(mut block: Value, private: &str, public: &str) -> Value {
    let Some(text) = block["text"].as_str() else {
        return rewrite_workspace_id(block, private, public);
    };

    let rewritten = [
        "Opened workspace ",
        "Workspace ",
        "workspace ",
        "Closed workspace ",
    ]
    .iter()
    .find_map(|prefix| {
        Some(format!(
            "{prefix}{public}{}",
            text.strip_prefix(prefix)?.strip_prefix(private)?
        ))
    });
    if let Some(text) = rewritten {
        block["text"] = json!(text);
    }
    block
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use futures_util::future::BoxFuture;

    use super::*;

    /// Answers each call from a queue and records what it was asked.
    #[derive(Default)]
    struct Fake {
        answers: Mutex<Vec<Result<Value, TargetError>>>,
        calls: Mutex<Vec<(String, Value)>>,
    }

    impl ExecutionTarget for Fake {
        fn execute<'a>(
            &'a self,
            tool: &'a str,
            args: Value,
            _: &'a str,
            _: &'a CancellationToken,
        ) -> BoxFuture<'a, Result<Value, TargetError>> {
            self.calls.lock().unwrap().push((tool.into(), args));
            let answer = self.answers.lock().unwrap().remove(0);
            Box::pin(async move { answer })
        }
    }

    fn opened(id: &str) -> Result<Value, TargetError> {
        Ok(json!({
            "content": [{"type": "text", "text": format!("Opened workspace {id} at /tmp")}],
            "structuredContent": {"workspaceId": id, "root": "/tmp"},
        }))
    }

    fn router(
        dir: &std::path::Path,
        answers: Vec<Result<Value, TargetError>>,
    ) -> (Router, Arc<Fake>) {
        let fake = Arc::new(Fake {
            answers: Mutex::new(answers),
            ..Default::default()
        });
        let machine = |id: &str, alias: &str, canonical| MachineEntry {
            id: id.into(),
            display_name: id.to_uppercase(),
            aliases: vec![alias.into()],
            canonical,
            target: fake.clone(),
        };
        let store = WorkspaceStore::open(dir).unwrap();
        let machines = vec![
            machine("one", "first", true),
            machine("two", "second", false),
        ];
        (Router::new(machines, store).unwrap(), fake)
    }

    async fn call(router: &Router, tool: &str, args: Value) -> Result<Routed, RouteError> {
        router
            .execute(tool, args, "request", &CancellationToken::new())
            .await
    }

    #[tokio::test]
    async fn public_ids_survive_a_restart_and_hide_the_machine_id() {
        let dir = tempfile::tempdir().unwrap();
        let (first, fake) = router(dir.path(), vec![opened("ws_private")]);
        let open = call(
            &first,
            "open_workspace",
            json!({"path": "/tmp", "machine": " Second "}),
        )
        .await
        .unwrap();

        assert!(open.public_workspace_id.starts_with("gw_"));
        assert_eq!(open.machine.id, "two");
        assert_eq!(
            open.result["structuredContent"]["machine"],
            json!({"id": "two", "displayName": "TWO"})
        );
        assert!(!open.result.to_string().contains("ws_private"));
        assert_eq!(fake.calls.lock().unwrap()[0].1, json!({"path": "/tmp"}));
        drop(first);

        // File content that mentions the private ID is data, and must not change.
        let content = json!({"content": [{"type": "text", "text": "id = ws_private"}], "structuredContent": {"workspaceId": "ws_private"}});
        let (second, fake) = router(dir.path(), vec![Ok(content), opened("ws_private")]);
        let read = call(
            &second,
            "read_file",
            json!({"workspaceId": open.public_workspace_id, "path": "a"}),
        )
        .await
        .unwrap();
        assert_eq!(read.result["content"][0]["text"], "id = ws_private");
        assert_eq!(
            read.result["structuredContent"]["workspaceId"],
            json!(open.public_workspace_id)
        );
        assert_eq!(fake.calls.lock().unwrap()[0].1["workspaceId"], "ws_private");

        let again = call(
            &second,
            "open_workspace",
            json!({"path": "/tmp", "machine": "two"}),
        )
        .await
        .unwrap();
        assert_eq!(again.public_workspace_id, open.public_workspace_id);
    }

    #[tokio::test]
    async fn terminals_show_the_public_id_and_keep_their_output() {
        let dir = tempfile::tempdir().unwrap();
        let terminal =
            json!({"terminalId": "t", "workspaceId": "ws_private", "output": "ws_private"});
        let status = json!({"structuredContent": {"terminal": terminal, "terminals": [terminal], "result": "ws_private"}});
        let (router, _) = router(dir.path(), vec![opened("ws_private"), Ok(status)]);
        let id = call(&router, "open_workspace", json!({"path": "/tmp"}))
            .await
            .unwrap()
            .public_workspace_id;

        let status = call(&router, "terminal_status", json!({"workspaceId": id}))
            .await
            .unwrap()
            .result;
        let terminal = json!({"terminalId": "t", "workspaceId": id, "output": "ws_private"});
        assert_eq!(
            status["structuredContent"],
            json!({"terminal": terminal, "terminals": [terminal], "result": "ws_private"})
        );
    }

    #[tokio::test]
    async fn forgets_only_workspaces_the_machine_lost_or_closed() {
        let dir = tempfile::tempdir().unwrap();
        let (router, _) = router(
            dir.path(),
            vec![
                opened("a"),
                Err(TargetError::Unavailable("down".into())),
                Err(TargetError::Failed("disk full".into())),
                Ok(
                    json!({"structuredContent": {"workspace": {"closed": false, "reason": "dirty"}}}),
                ),
                Err(TargetError::Failed("Unknown workspaceId: a".into())),
                opened("b"),
                Ok(json!({"structuredContent": {"workspace": {"closed": true}}})),
            ],
        );
        let id = call(&router, "open_workspace", json!({"path": "/"}))
            .await
            .unwrap()
            .public_workspace_id;
        let args = json!({"workspaceId": id});

        let unavailable = RouteError::TargetUnavailable("Target ONE is unavailable.".into());
        assert_eq!(
            call(&router, "read_file", args.clone()).await.unwrap_err(),
            unavailable
        );
        assert_eq!(
            call(&router, "read_file", args.clone()).await.unwrap_err(),
            RouteError::Failed("disk full".into())
        );
        call(&router, "close_workspace", args.clone())
            .await
            .unwrap();

        let unknown = RouteError::UnknownWorkspace(format!(
            "Unknown workspaceId: {id}. Call open_workspace first."
        ));
        assert_eq!(
            call(&router, "read_file", args.clone()).await.unwrap_err(),
            unknown
        );
        // The binding is gone, so this is answered without asking the machine.
        assert_eq!(call(&router, "read_file", args).await.unwrap_err(), unknown);

        let id = call(&router, "open_workspace", json!({"path": "/"}))
            .await
            .unwrap()
            .public_workspace_id;
        call(&router, "close_workspace", json!({"workspaceId": id}))
            .await
            .unwrap();
        assert_eq!(
            call(&router, "read_file", json!({"workspaceId": id}))
                .await
                .unwrap_err()
                .code(),
            Some("unknown_workspace")
        );
    }

    #[tokio::test]
    async fn rejects_machines_it_does_not_know() {
        let dir = tempfile::tempdir().unwrap();
        let (router, fake) = router(dir.path(), vec![]);
        for (machine, shown) in [
            (json!("three"), "\"three\""),
            (json!(""), "\"\""),
            (json!(3), "\"3\""),
        ] {
            let error = call(
                &router,
                "open_workspace",
                json!({"path": "/", "machine": machine}),
            )
            .await
            .unwrap_err();
            assert_eq!(
                error.to_string(),
                format!("Unknown machine {shown}. Valid machines: first, one, second, two.")
            );
        }
        assert!(fake.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn records_activity_for_each_file_and_for_dropped_calls() {
        let dir = tempfile::tempdir().unwrap();
        let reads = json!({"structuredContent": {"results": [{"path": "src/a b.rs", "status": "ok"}, {"path": "c", "status": "error"}]}});
        let (router, _) = router(dir.path(), vec![opened("a"), Ok(reads)]);
        let id = call(&router, "open_workspace", json!({"path": "/"}))
            .await
            .unwrap()
            .public_workspace_id;
        call(&router, "multi_read", json!({"workspaceId": id}))
            .await
            .unwrap();

        let page = router.activity.list(&id, 0, 50);
        let seen: Vec<_> = page
            .events
            .iter()
            .map(|event| (event.label.as_str(), event.status))
            .collect();
        assert_eq!(
            seen,
            [
                ("batch read", Status::Running),
                ("batch read", Status::Success),
                ("read_file src/a b.rs", Status::Success),
                ("read_file c", Status::Error),
            ]
        );
        assert!(page.events[2].operation_id.ends_with(":src_a_b.rs:0"));
        assert_eq!(page.total_operations, 1);

        let finish = Finish {
            log: &router.activity,
            event: Some(page.events[0].clone()),
            started: Instant::now(),
        };
        drop(finish);
        assert_eq!(
            router.activity.list(&id, 0, 1).events[0].status,
            Status::Error
        );
    }
}
