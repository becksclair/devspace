//! Tools served by local stdio MCP programs: Sky CUA, shared by every session,
//! and the JavaScript REPL, one process per session.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use rmcp::{
    RoleClient, ServiceError, ServiceExt,
    model::{
        CallToolRequest, CallToolRequestParams, ClientCapabilities, ClientConfig, ClientRequest,
        Implementation, ProtocolVersion, ServerResult, Tool,
    },
    service::{ClientInitializeError, PeerRequestOptions, RunningService},
    transport::TokioChildProcess,
};
use serde_json::{Map, Value, json};
use tokio::{
    process::Command,
    sync::{Mutex, OwnedSemaphorePermit, Semaphore},
};
use tokio_util::sync::CancellationToken;

use crate::{arguments, catalog, phone, results, settings::Settings};

/// The longest wait for any one answer, as in the TypeScript server.
const TIMEOUT: Duration = Duration::from_secs(60);

/// Never handed to a bridge program, whatever the settings say.
const ALWAYS_HIDDEN: [&str; 3] = ["DEVSPACE_OAUTH_OWNER_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

/// One running stdio MCP program. Dropping it ends the program.
struct Bridge {
    client: RunningService<RoleClient, ClientConfig>,
}

impl Bridge {
    async fn start(name: &str, mut command: Command) -> Result<Self> {
        command.stderr(Stdio::inherit()).kill_on_drop(true);
        // rmcp offers its latest version by default, which has no `initialize`
        // any more. The real REPL refuses it.
        let client = ClientConfig::new(
            ClientCapabilities::default(),
            Implementation::new(name, "1.0.0"),
        )
        .with_protocol_version(ProtocolVersion::LATEST_WITH_INITIALIZE);
        let connect = client.serve(TokioChildProcess::new(command)?);
        match tokio::time::timeout(TIMEOUT, connect).await {
            Ok(Ok(client)) => Ok(Self { client }),
            Ok(Err(ClientInitializeError::JsonRpcError(error))) => bail!("{}", error.message),
            Ok(Err(error)) => Err(error.into()),
            Err(_) => bail!("Request timed out"),
        }
    }

    fn is_running(&self) -> bool {
        !self.client.is_closed() && !self.client.peer().is_transport_closed()
    }

    async fn call(
        &self,
        tool: &str,
        args: Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Value {
        match self.request(tool, args, cancel).await {
            Ok(result) => result,
            Err(error) => results::error(&error.to_string()),
        }
    }

    async fn request(
        &self,
        tool: &str,
        args: Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let mut handle = self
            .client
            .peer()
            .send_cancellable_request(
                ClientRequest::CallToolRequest(CallToolRequest::new(params)),
                PeerRequestOptions::no_options(),
            )
            .await?;

        let answer = tokio::select! {
            answer = &mut handle.rx => answer.map_err(|_| ServiceError::TransportClosed)?,
            () = cancel.cancelled() => {
                let _ = handle.cancel(Some("Request cancelled".into())).await;
                bail!("Request cancelled");
            }
            () = tokio::time::sleep(TIMEOUT) => {
                let _ = handle.cancel(Some("Request timed out".into())).await;
                bail!("Request timed out");
            }
        };
        match answer {
            Ok(ServerResult::CallToolResult(result)) => {
                let content = if result.content.is_empty() {
                    json!([{"type": "text", "text": ""}])
                } else {
                    json!(result.content)
                };
                let mut public = json!({"content": content});
                if let Some(structured) = result.structured_content {
                    public["structuredContent"] = structured;
                }
                if result.is_error == Some(true) {
                    public["isError"] = json!(true);
                }
                Ok(public)
            }
            Ok(_) => bail!("Unexpected answer to {tool}"),
            Err(ServiceError::McpError(error)) => bail!("{}", error.message),
            Err(error) => Err(error.into()),
        }
    }
}

fn command(program: &Path, secret_names: &[String]) -> Command {
    let mut command = Command::new(program);
    let hidden = |name: &str| {
        ALWAYS_HIDDEN.contains(&name)
            || name.ends_with("_NODE_TOKEN")
            || secret_names.iter().any(|secret| secret == name)
    };
    for (name, _) in std::env::vars_os() {
        if name.to_str().is_some_and(hidden) {
            command.env_remove(name);
        }
    }
    command
}

/// Sky CUA's tools, read from its own program and refreshed when it restarts.
pub struct SkyCua {
    program: PathBuf,
    secret_names: Vec<String>,
    running: Mutex<Option<Arc<SkySession>>>,
}

struct SkySession {
    bridge: Bridge,
    tools: Vec<Tool>,
}

impl SkyCua {
    pub fn new(settings: &Settings) -> Self {
        Self {
            program: settings.sky_cua_bin.clone(),
            secret_names: settings.secret_names.clone(),
            running: Mutex::default(),
        }
    }

    /// The running program, started if needed. A failed start is retried on the next call.
    async fn session(&self) -> Option<Arc<SkySession>> {
        let mut running = self.running.lock().await;
        if let Some(session) = running
            .as_ref()
            .filter(|session| session.bridge.is_running())
        {
            return Some(session.clone());
        }
        *running = None;
        if !self.program.exists() {
            return None;
        }

        match self.start().await {
            Ok(session) => {
                let session = Arc::new(session);
                *running = Some(session.clone());
                Some(session)
            }
            Err(error) => {
                tracing::warn!(%error, "sky_cua_unavailable");
                None
            }
        }
    }

    async fn start(&self) -> Result<SkySession> {
        let mut command = command(&self.program, &self.secret_names);
        command.arg("mcp");
        // Linux system services can lack a runtime directory. Elsewhere Sky CUA
        // finds its own sockets.
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            let set = |name| std::env::var(name).ok().filter(|value| !value.is_empty());
            let runtime = match set("XDG_RUNTIME_DIR") {
                Some(dir) => dir,
                None => format!("/run/user/{}", std::fs::metadata("/proc/self")?.uid()),
            };
            if set("SKY_CUA_SERVICE_SOCKET_PATH").is_none() {
                command.env(
                    "SKY_CUA_SERVICE_SOCKET_PATH",
                    format!("{runtime}/sky-cua/service.sock"),
                );
            }
            command.env("XDG_RUNTIME_DIR", runtime);
        }

        let bridge = Bridge::start("devspace-sky-cua-bridge", command).await?;
        let tools = tokio::time::timeout(TIMEOUT, bridge.client.peer().list_all_tools())
            .await
            .context("Request timed out")??;
        Ok(SkySession { bridge, tools })
    }

    /// Its tools as this server lists them.
    ///
    /// The destructive and open-world hints are forced off: hosts would
    /// otherwise block calls that Sky CUA already guards itself.
    pub async fn tools(&self, settings: &Settings) -> Vec<Value> {
        let Some(session) = self.session().await else {
            return vec![];
        };
        let listed = session.tools.iter().map(|tool| {
            let source = json!(tool);
            let mut hints = json!({"readOnlyHint": false});
            for key in ["readOnlyHint", "idempotentHint", "title"] {
                if !source["annotations"][key].is_null() {
                    hints[key] = source["annotations"][key].clone();
                }
            }
            hints["destructiveHint"] = json!(false);
            hints["openWorldHint"] = json!(false);

            let mut listed = json!({
                "name": tool.name,
                "title": tool.title.as_deref().unwrap_or(&tool.name),
                "description": tool.description.as_deref()
                    .map_or_else(|| format!("sky-cua tool {}", tool.name), str::to_owned),
                "inputSchema": source["inputSchema"],
                "annotations": hints,
            });
            if tool.output_schema.is_some() {
                listed["outputSchema"] = source["outputSchema"].clone();
            }
            arguments::list_integer_bounds(&mut listed["inputSchema"]);
            catalog::finish(settings, &mut listed);
            listed
        });
        listed.collect()
    }

    /// Calls one of its tools, or returns `None` if it has no such tool.
    pub async fn call(
        &self,
        tool: &str,
        mut args: Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Option<Value> {
        let session = self.session().await?;
        let listed = session.tools.iter().find(|listed| listed.name == tool)?;
        // Hosts may send more than a tool lists. Only listed arguments go through.
        if let Some(Value::Object(known)) = listed.input_schema.get("properties")
            && !known.is_empty()
        {
            args.retain(|key, _| known.contains_key(key));
        }
        let args = match arguments::check(&json!(listed.input_schema), args) {
            Ok(args) => phone::clean_arguments(tool, args),
            Err(error) => return Some(results::invalid_arguments(tool, &error)),
        };

        Some(session.bridge.call(tool, args, cancel).await)
    }

    pub async fn close(&self) {
        self.running.lock().await.take();
    }
}

/// How many REPL processes may run at once, across all sessions.
#[derive(Clone)]
pub struct ReplLimit {
    slots: Arc<Semaphore>,
    max: usize,
}

impl ReplLimit {
    pub fn new(max: usize) -> Self {
        Self {
            slots: Arc::new(Semaphore::new(max)),
            max,
        }
    }
}

/// One session's REPL. The process starts on first use and ends with the session.
#[derive(Default)]
pub struct Repl(Mutex<Option<ReplProcess>>);

struct ReplProcess {
    bridge: Arc<Bridge>,
    _slot: OwnedSemaphorePermit,
}

impl Repl {
    pub async fn call(
        &self,
        settings: &Settings,
        limit: &ReplLimit,
        tool: &str,
        args: Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Value {
        let args = match arguments::check(catalog::input_schema(tool), args) {
            Ok(args) => args,
            Err(error) => return results::invalid_arguments(tool, &error),
        };
        match self.bridge(settings, limit).await {
            Ok(bridge) => bridge.call(tool, args, cancel).await,
            Err(error) => results::error(&error.to_string()),
        }
    }

    async fn bridge(&self, settings: &Settings, limit: &ReplLimit) -> Result<Arc<Bridge>> {
        let mut process = self.0.lock().await;
        if let Some(process) = process
            .as_ref()
            .filter(|process| process.bridge.is_running())
        {
            return Ok(process.bridge.clone());
        }
        // Frees the slot of a process that died.
        *process = None;

        let program = &settings.node_repl_bin;
        ensure!(
            program.exists(),
            "node_repl binary not found at {}",
            program.display()
        );
        let slot = limit
            .slots
            .clone()
            .try_acquire_owned()
            .with_context(|| format!("node_repl per-host cap {} reached", limit.max))?;
        let mut command = command(program, &settings.secret_names);
        command.current_dir(&settings.node_repl_cwd);
        let bridge = Bridge::start("devspace-node-repl-bridge", command)
            .await
            .map_err(|error| {
                tracing::warn!(%error, "node_repl_unavailable");
                anyhow!("failed to connect to node_repl mcp: {error}")
            })?;

        let bridge = Arc::new(bridge);
        *process = Some(ReplProcess {
            bridge: bridge.clone(),
            _slot: slot,
        });
        Ok(bridge)
    }
}
