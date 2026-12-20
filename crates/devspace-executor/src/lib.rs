mod config;
mod contract;
mod discovery;
mod files;
mod process;
#[cfg(test)]
mod reuse_tests;
mod review;
mod terminal;
#[cfg(test)]
mod touch_tests;
mod transfer;
pub use transfer::{CHUNK_BYTES, TRANSFER_TOOLS, TRANSFER_VERSION, transfer_schema};
mod workspace;

pub use config::{Config, positive_integer};
pub use contract::{PROTOCOL_MAJOR, TOOL_CONTRACT_HASH, TOOL_NAMES, validate};
pub use discovery::autoload_skills;

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    sync::{Arc, Mutex, RwLock, Weak},
    time::{Duration, Instant},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

#[derive(Clone)]
pub struct Executor(Arc<Core>);

/// Opening a connection parses the whole schema, and parallel opens contend
/// for SQLite's shared memory lock. Extra calls still open their own.
const MAX_IDLE_DATABASES: usize = 32;

#[derive(Default)]
struct WorkspaceLocks {
    lifecycle: RwLock<()>,
    review: Mutex<()>,
}

struct Core {
    config: Config,
    // Keep the WAL open and queue only the short last-used writes here.
    // Tool execution and maintenance use their own connections.
    touch_db: Mutex<Connection>,
    // Connections between tool calls. A running call owns the one it took.
    idle_dbs: Mutex<Vec<Connection>>,
    pending_touches: Mutex<Option<Vec<workspace::PendingTouch>>>,
    workspaces: Mutex<HashMap<String, Weak<WorkspaceLocks>>>,
    checkout_registration: Mutex<()>,
    terminal: Mutex<terminal::Backend>,
    transfers: transfer::Transfers,
    edits: Mutex<()>,
    skills: Mutex<HashMap<String, discovery::Skills>>,
    stopping: CancellationToken,
    // Blocking work, which goes on when its caller is gone.
    running: TaskTracker,
}

/// Call at service startup, including for remote-only gateways. Linux retains
/// the initial environment even after variables are removed. Disable core
/// dumps and restrict access to that process state before launching children.
pub fn protect_process() -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: PR_SET_DUMPABLE takes a scalar flag and no pointers.
        let rc = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0usize, 0usize, 0usize, 0usize) };
        if rc != 0 {
            return Err(std::io::Error::last_os_error()).context("Cannot protect executor process");
        }
    }
    Ok(())
}

impl Executor {
    pub fn new(config: Config) -> Result<Self> {
        protect_process()?;
        ensure!(
            config.maintenance_interval_seconds > 0
                && config.checkout_idle_ttl_seconds > 0
                && config.isolated_idle_ttl_seconds > 0
                && config.closed_session_ttl_seconds > 0,
            "Invalid maintenance policy"
        );
        fs::create_dir_all(&config.state)?;
        transfer::recover(&config.state)?;
        for path in &config.skipped_roots {
            eprintln!(
                "{}",
                json!({
                    "ts": now(),
                    "level": "warn",
                    "event": "root_skipped",
                    "reason": "not_found",
                    "path": path,
                })
            );
        }
        let db = config.database()?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        workspace::migrate(&db)?;
        db.execute_batch(include_str!("terminal.sql"))?;

        let interval = Duration::from_secs(config.maintenance_interval_seconds);
        let core = Arc::new(Core {
            config,
            touch_db: Mutex::new(db),
            idle_dbs: Mutex::default(),
            pending_touches: Mutex::default(),
            workspaces: Mutex::default(),
            checkout_registration: Mutex::default(),
            terminal: Mutex::default(),
            transfers: Default::default(),
            edits: Mutex::new(()),
            skills: Mutex::default(),
            stopping: CancellationToken::new(),
            running: TaskTracker::new(),
        });
        let weak = Arc::downgrade(&core);
        tokio::spawn(async move {
            while let Some(core) = weak.upgrade() {
                if !matches!(Executor(core).maintenance(Utc::now()).await, Ok(())) {
                    eprintln!("DevSpace maintenance failed");
                }
                tokio::time::sleep(interval).await;
            }
        });
        let weak = Arc::downgrade(&core);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(60)).await;
                let Some(core) = weak.upgrade() else { break };
                core.transfers.expire();
            }
        });
        Ok(Self(core))
    }

    pub async fn maintenance(&self, now: DateTime<Utc>) -> Result<()> {
        let core = self.0.clone();
        let work = self.0.running.spawn_blocking(move || {
            core.workspaces
                .lock()
                .unwrap()
                .retain(|_, lease| lease.strong_count() > 0);
            let db = core.config.database()?;
            core.terminal
                .lock()
                .unwrap()
                .maintenance(&core.config, &db, now)?;
            core.maintain_workspaces(&db, now)?;
            db.execute_batch("PRAGMA wal_checkpoint(PASSIVE)")?;
            Ok(())
        });
        work.await?
    }

    /// Cancels the running calls, refuses new ones, and waits up to `limit`
    /// until their commands are gone.
    ///
    /// Call this before the runtime shuts down. A thread that waits for its
    /// command needs the runtime to learn that the command ended, and the
    /// runtime in turn waits for that thread.
    pub async fn stop(&self, limit: Duration) {
        self.0.stopping.cancel();
        self.0.running.close();
        let _ = tokio::time::timeout(limit, self.0.running.wait()).await;
    }

    pub async fn execute(
        &self,
        tool: &str,
        args: Value,
        request_id: &str,
        cancel: CancellationToken,
    ) -> Result<Value> {
        ensure!(
            (1..=128).contains(&request_id.encode_utf16().count()),
            "requestId must be 1-128 characters"
        );
        ensure!(!self.0.stopping.is_cancelled(), "DevSpace is stopping");
        let args = validate(tool, args)?;
        let core = self.0.clone();
        let name = tool.to_owned();
        let started = Instant::now();
        // Keep only generated IDs and counts. Both arguments and failure text
        // can contain paths, credentials, or command output.
        let workspace = field(&args, "workspaceId")
            .strip_prefix("ws_")
            .and_then(|id| uuid::Uuid::try_parse(id).ok());
        let command_length = args["command"].as_str().map(|s| s.encode_utf16().count());
        let signal = cancel.child_token();
        let _guard = signal.clone().drop_guard();
        let stop = signal.clone();
        let mut work = self
            .0
            .running
            .spawn_blocking(move || core.dispatch(&name, &args, &signal));
        let result = tokio::select! {
            result = &mut work => result?,
            () = self.0.stopping.cancelled() => {
                stop.cancel();
                work.await?
            }
        };
        let failure = match &result {
            Ok(r) if r["isError"] != true => None,
            _ if stop.is_cancelled() => Some("cancelled"),
            Ok(_) => Some("tool_error"),
            Err(_) => Some("execution_error"),
        };
        let mut event = json!({
            "ts": now(),
            "level": if failure.is_some() { "warn" } else { "info" },
            "event": "tool_call",
            "tool": tool,
            "success": failure.is_none(),
            "durationMs": started.elapsed().as_millis(),
        });
        if let Some(id) = workspace {
            event["workspaceId"] = json!(format!("ws_{id}"));
        }
        if let Some(len) = command_length {
            event["commandLength"] = json!(len);
        }
        if let Some(label) = failure {
            event["error"] = json!(label);
        }
        eprintln!("{event}");
        result
    }
}

impl Config {
    fn database(&self) -> Result<Connection> {
        let db = Connection::open(self.state.join("devspace.sqlite"))?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(db)
    }
}

impl Core {
    // Never hold the map lock across filesystem work or SQLite operations.
    fn locks(&self, id: &str) -> Arc<WorkspaceLocks> {
        let mut map = self.workspaces.lock().unwrap();
        let weak = map.entry(id.to_owned()).or_default();
        weak.upgrade().unwrap_or_else(|| {
            let locks = Arc::new(WorkspaceLocks::default());
            *weak = Arc::downgrade(&locks);
            locks
        })
    }

    fn dispatch(&self, tool: &str, a: &Value, cancel: &CancellationToken) -> Result<Value> {
        let idle = self.idle_dbs.lock().unwrap().pop();
        let db = match idle {
            Some(db) => db,
            None => self.config.database()?,
        };
        let result = self.run(&db, tool, a, cancel);
        // Only a clean success returns its connection. After a failure, a
        // cancellation or a panic, dropping it closes it.
        if !cancel.is_cancelled() && matches!(&result, Ok(r) if r["isError"] != true) {
            self.keep(db);
        }
        result
    }

    // Statements borrow the connection, so none can still be open here. An
    // open transaction can, and it would also stop WAL checkpoints.
    fn keep(&self, db: Connection) {
        let mut idle = self.idle_dbs.lock().unwrap();
        if db.is_autocommit() && idle.len() < MAX_IDLE_DATABASES {
            idle.push(db);
        }
    }

    fn run(
        &self,
        db: &Connection,
        tool: &str,
        a: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        ensure!(!cancel.is_cancelled(), "Request cancelled");
        if tool == "open_workspace" {
            return self.open(db, a);
        }
        let id = field(a, "workspaceId");
        let locks = self.locks(id);
        if tool == "close_workspace" {
            let exclusive = locks.lifecycle.try_write();
            let w = self.session(db, id)?;
            return self.close(db, &w, exclusive.is_err());
        }
        let _lease = locks
            .lifecycle
            .try_read()
            .map_err(|_| anyhow::anyhow!("Workspace is closing: {id}"))?;
        let w = if tool == "terminal_close" {
            self.session(db, id)?
        } else {
            self.restore(db, id)?
        };
        self.touch_workspace(id)?;
        ensure!(!cancel.is_cancelled(), "Request cancelled");
        match tool {
            "workspace_status" => self.status(db, &w, &locks),
            "show_changes" => {
                let _guard = locks.review.lock().unwrap();
                review::changes(&self.config, &w, a)
            }
            "run_shell" => {
                let cwd = w.cwd(&self.config, a)?;
                Ok(self
                    .config
                    .shell_tool(&cwd, a, cancel)
                    .unwrap_or_else(error))
            }
            name if name.starts_with("terminal_") => {
                self.terminal
                    .lock()
                    .unwrap()
                    .execute(&self.config, db, &w, tool, a)
            }
            name if TRANSFER_TOOLS.contains(&name) => self.transfer(&w, name, a, cancel),
            _ => self.file_tool(&w, tool, a, cancel),
        }
    }
}

fn now() -> String {
    timestamp(Utc::now())
}
fn timestamp(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn digest(data: impl AsRef<[u8]>) -> String {
    hex_digest(Sha256::digest(data).as_slice())
}
fn hex_digest(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn field<'a>(a: &'a Value, key: &str) -> &'a str {
    a[key].as_str().unwrap_or_default()
}
fn text(s: impl AsRef<str>) -> Value {
    json!({"content":[{"type":"text","text":s.as_ref()}]})
}
fn response(s: impl AsRef<str>, mut structured: Value) -> Value {
    if let Some(map) = structured.as_object_mut() {
        map.retain(|_, v| !v.is_null());
    }
    let mut result = text(s);
    result["structuredContent"] = structured;
    result
}
fn error(e: anyhow::Error) -> Value {
    let mut r = text(e.to_string());
    r["isError"] = json!(true);
    r
}
fn path_str(path: &std::path::Path) -> Result<&str> {
    path.to_str().context("Expected UTF-8 path")
}
