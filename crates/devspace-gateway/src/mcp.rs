//! The MCP server behind `/mcp`: what each session may see, and where each of
//! its calls goes.

use std::{
    collections::BTreeSet,
    sync::{Arc, OnceLock},
    time::Duration,
};

use axum::http::request::Parts;
use devspace_events::{EventsRuntime, Principal, WEBHOOK_TOOL_NAMES};
use mcp_kit::{auth::AuthContext, events::PROTOCOL_VERSION};
use rmcp::{
    ErrorData, RoleServer, ServerHandler,
    model::{
        CacheScope, CallToolRequestParams, CallToolResponse, CallToolResult, Implementation,
        InitializeRequestParams, InitializeResult, ListResourceTemplatesResult,
        ListResourcesResult, ListToolsResult, PaginatedRequestParams, ReadResourceRequestParams,
        ReadResourceResponse, ReadResourceResult, RequestId, ResultType, ServerCapabilities,
        ServerConfig,
    },
    service::RequestContext,
};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    arguments,
    bridge::{Repl, ReplLimit, SkyCua},
    catalog::{self, NODE_REPL_TOOLS},
    executor::{self, LoadedSkill},
    phone, results,
    router::Router,
    settings::{Settings, Widgets},
    widget::Widget,
};

/// Everything the sessions share.
pub struct Gateway {
    pub settings: Settings,
    pub machines: Machines,
    /// Where to read skills that load with every session.
    pub skills: Arc<devspace_executor::Config>,
    pub widget: Option<Widget>,
    pub sky_cua: SkyCua,
    pub repl_limit: ReplLimit,
    pub t3: Option<T3>,
}

pub enum Machines {
    /// `devspace serve`: this machine only, with its own workspace IDs.
    Standalone(devspace_executor::Executor),
    Routed(Box<Router>),
}

pub struct T3 {
    pub bridge: devspace_t3::Bridge,
    pub events: Option<EventsRuntime>,
}

/// The capabilities a request asked to leave out, with those the server leaves
/// out. Attached to each request that has no session yet.
#[derive(Clone, Default)]
pub struct Disabled(pub Arc<BTreeSet<String>>);

impl Disabled {
    pub fn has(&self, capability: &str) -> bool {
        self.0.contains(capability)
    }
}

/// Receives the protocol version that `initialize` settled on, for the log.
#[derive(Clone, Default)]
pub struct Negotiated(pub Arc<OnceLock<String>>);

/// One MCP session, or one request outside any session.
pub struct Session {
    gateway: Arc<Gateway>,
    started: OnceLock<Started>,
    repl: Repl,
}

/// What `initialize` fixed for the rest of the session.
struct Started {
    disabled: Disabled,
    loaded_skills: Vec<String>,
}

impl Session {
    pub fn new(gateway: Arc<Gateway>) -> Self {
        Self {
            gateway,
            started: OnceLock::new(),
            repl: Repl::default(),
        }
    }

    fn disabled(&self, context: &RequestContext<RoleServer>) -> Disabled {
        match self.started.get() {
            Some(started) => started.disabled.clone(),
            None => extension(context).unwrap_or_default(),
        }
    }

    fn describe(&self) -> ServerConfig {
        let mut capabilities = ServerCapabilities::builder().enable_tools().build();
        let list_changed = json!({"listChanged": true});
        capabilities.tools = serde_json::from_value(list_changed.clone()).ok();
        if self.gateway.widget.is_some() {
            capabilities.resources = serde_json::from_value(list_changed).ok();
        }
        ServerConfig::new(capabilities).with_server_info(
            Implementation::new("devspace", env!("CARGO_PKG_VERSION"))
                .with_title("DevSpace")
                .with_description(
                    "Secure local coding workspace for MCP clients. Provides workspace-scoped file, \
                     search, edit, write, and shell tools.",
                ),
        )
    }

    async fn list(&self, disabled: &Disabled) -> Vec<Value> {
        let gateway = &self.gateway;
        let settings = &gateway.settings;
        let card = gateway.widget.as_ref().map(Widget::uri);
        let mut tools = catalog::tools(
            settings,
            gateway.is_routed(),
            !disabled.has("node_repl"),
            card.as_deref(),
        );

        if !disabled.has("sky-cua") {
            tools.extend(gateway.sky_cua.tools(settings).await);
        }
        if let Some(t3) = gateway.t3.as_ref().filter(|_| !disabled.has("t3")) {
            let mut listed = t3.bridge.tool_definitions().await;
            listed.extend(t3.events.iter().flat_map(EventsRuntime::tool_definitions));
            for tool in &mut listed {
                catalog::finish(settings, tool);
            }
            tools.extend(listed);
        }
        tools
    }

    /// Runs a tool, or returns `None` if this session has no such tool.
    async fn run(
        &self,
        tool: &str,
        args: Map<String, Value>,
        context: &RequestContext<RoleServer>,
    ) -> Option<Value> {
        let gateway = &self.gateway;
        let settings = &gateway.settings;
        let cancel = &context.ct;
        let disabled = self.disabled(context);

        if NODE_REPL_TOOLS.contains(&tool) {
            if disabled.has("node_repl") {
                return None;
            }
            let limit = &gateway.repl_limit;
            return Some(self.repl.call(settings, limit, tool, args, cancel).await);
        }
        if let Some(name) = catalog::find(settings, gateway.is_routed(), tool) {
            let loaded = self.started.get().map(|started| &started.loaded_skills[..]);
            let request_id = request_id(&context.id);
            let call = gateway.workspace_tool(
                name,
                tool,
                args,
                &request_id,
                cancel,
                &disabled,
                loaded.unwrap_or_default(),
            );
            return Some(
                call.await
                    .unwrap_or_else(|message| results::error(&message)),
            );
        }

        if let Some(t3) = gateway.t3.as_ref().filter(|_| !disabled.has("t3")) {
            let events = t3.events.as_ref();
            let definitions =
                if devspace_t3::TOOL_NAMES.contains(&tool) || tool == devspace_t3::MOVE {
                    t3.bridge.tool_definitions().await
                } else if WEBHOOK_TOOL_NAMES.contains(&tool) {
                    events
                        .map(EventsRuntime::tool_definitions)
                        .unwrap_or_default()
                } else {
                    vec![]
                };
            if let Some(definition) = definitions.iter().find(|listed| listed["name"] == tool) {
                let args = match arguments::check(&definition["inputSchema"], args) {
                    Ok(args) => args.into(),
                    Err(error) => return Some(results::invalid_arguments(tool, &error)),
                };
                let principal = extension::<AuthContext>(context)
                    .map(|caller| Principal::from_auth(&caller, &settings.issuer));
                return match (events, principal) {
                    (Some(events), Some(principal)) if WEBHOOK_TOOL_NAMES.contains(&tool) => {
                        Some(events.call(tool, args, &principal).await)
                    }
                    (_, principal) => {
                        let key =
                            principal.map_or_else(|| "default".into(), |principal| principal.key());
                        Some(t3.bridge.call(tool, args, &key, cancel.clone()).await)
                    }
                };
            }
        }
        if disabled.has("sky-cua") {
            return None;
        }
        gateway.sky_cua.call(tool, args, cancel).await
    }
}

impl Gateway {
    pub fn is_routed(&self) -> bool {
        matches!(self.machines, Machines::Routed(_))
    }

    #[allow(clippy::too_many_arguments)]
    async fn workspace_tool(
        &self,
        tool: &str,
        public_tool: &str,
        mut args: Map<String, Value>,
        request_id: &str,
        cancel: &CancellationToken,
        disabled: &Disabled,
        loaded_skills: &[String],
    ) -> Result<Value, String> {
        let invalid = |error: String| results::invalid_message(public_tool, &error);

        if tool == "workspace_activity" {
            return self.activity(args, cancel).await.map_err(invalid);
        }
        if tool == "read_file"
            && !disabled.has("sky-cua")
            && let Some(text) = args
                .get("path")
                .and_then(Value::as_str)
                .and_then(|path| phone::read(&self.settings, path))
        {
            return Ok(results::text(&text));
        }

        // The executor's own schema has no `machine`, so it would be dropped.
        let machine = (tool == "open_workspace")
            .then(|| args.remove("machine"))
            .flatten();
        if machine.as_ref().is_some_and(|machine| !machine.is_string()) {
            return Err(invalid("machine: Expected string".into()));
        }
        if tool == "upload_file" {
            args.remove("sourceId");
            args.remove("sourceFingerprint");
            if let Some(file) = args.remove("file") {
                tokio::select! {
                    () = cancel.cancelled() => return Err("Request cancelled".into()),
                    result = crate::attachment::prepare(&mut args, file) => result?,
                }
            }
        }
        let mut args = devspace_executor::validate(tool, args.into())
            .map_err(|error| invalid(error.to_string()))?;

        let mut result = match &self.machines {
            Machines::Standalone(executor) => {
                if machine.is_some() {
                    return Err("machine selection is available only in gateway mode".into());
                }
                let result = executor
                    .execute(tool, args.clone(), request_id, cancel.clone())
                    .await
                    .map_err(|error| error.to_string())?;
                let source = if tool == "open_workspace" {
                    &result["structuredContent"]
                } else {
                    &args
                };
                let id = source["workspaceId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                results::publish(result, None, &id, tool, public_tool, &args)
            }
            Machines::Routed(router) => {
                if let Some(machine) = machine {
                    args["machine"] = machine;
                }
                let routed = router
                    .execute(tool, args.clone(), request_id, cancel)
                    .await
                    .map_err(|error| {
                        if let Some(code) = error.code() {
                            tracing::warn!(tool, reason = code, "mcp_tool_routing_error");
                        }
                        error.to_string()
                    })?;
                results::publish(
                    routed.result,
                    Some(&routed.machine),
                    &routed.public_workspace_id,
                    tool,
                    public_tool,
                    &args,
                )
            }
        };
        if tool == "open_workspace" {
            phone::adjust_opened(&self.settings, &disabled.0, loaded_skills, &mut result);
        }
        Ok(result)
    }

    /// The card's long poll.
    async fn activity(
        &self,
        args: Map<String, Value>,
        cancel: &CancellationToken,
    ) -> Result<Value, String> {
        let Machines::Routed(router) = &self.machines else {
            return Err("only available in gateway mode".into());
        };
        let workspace = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .ok_or("workspaceId: Expected string")?;
        let number = |key: &str, min: u64, max: u64, default: u64| match args.get(key) {
            None => Ok(default),
            Some(value) => value
                .as_f64()
                .filter(|number| number.fract() == 0.0)
                .filter(|number| (min as f64..=max as f64).contains(number))
                .map(|number| number as u64)
                .ok_or_else(|| format!("{key}: Expected an integer from {min} to {max}")),
        };
        let after = number("afterSeq", 0, (1 << 53) - 1, 0)?;
        let limit = number("limit", 1, 200, 100)?;
        let wait = Duration::from_millis(number("waitMs", 0, 30_000, 20_000)?);

        let page = router
            .activity
            .wait(workspace, after, limit as usize, wait, cancel)
            .await;
        Ok(json!({
            "content": [{
                "type": "text",
                "text": format!("{} workspace activity events", page.events.len()),
            }],
            "structuredContent": page,
        }))
    }

    fn instructions(&self, disabled: &Disabled, skills: &[LoadedSkill]) -> String {
        let settings = &self.settings;
        let read = catalog::public_name(settings, "read_file");
        let shell = catalog::public_name(settings, "run_shell");

        let mut text = format!(
            "Call open_workspace once per folder and reuse its workspaceId. Follow returned instructions and warnings. \
             Read relevant nested files in availableAgentsFiles with {read} before working there. \
             Use mode=\"isolated\" for writable independent work on a read-only checkout. \
             Prefer a persistent terminal for interactive or long-running tasks. Close the workspace when finished. \
             Root restrictions apply to file tools. Shell and terminal commands run with the service account's full authority. \
             Make requested changes and validate them."
        );
        if settings.minimal_tools {
            text += &format!(" Use {shell} for search and directory listings.");
        }
        if settings.skills_enabled {
            text += &format!(
                " Read matching skills with {read} unless their content is already loaded."
            );
        }
        if !disabled.has("sky-cua") {
            text += " Follow the applicable browser, computer or phone skill when available.";
        }
        if settings.widgets == Widgets::Changes {
            text += " After creating, editing, or overwriting files, call show_changes once after the related file changes are complete so the user can see the aggregate diff.";
        }
        if !skills.is_empty() {
            text += "\n\n## Autoloaded skills\n\nThe full SKILL.md of each skill below is already loaded; use it directly without reading it again or opening a workspace first. Commands it describes still run through the DevSpace shell or terminal tools, which need a workspaceId, and its reference files become readable after open_workspace.";
            for skill in skills {
                text += &format!(
                    "\n\n### Skill {} ({})\n\n{}",
                    skill.name,
                    skill.path,
                    skill.text.trim()
                );
            }
        }
        text
    }

    /// The answer to `server/discover` outside a session, which only servers
    /// with push events give. ChatGPT reads the events entry in either place.
    pub fn discovery(&self) -> Value {
        let mut capabilities = json!({
            "tools": {},
            "events": {},
            "extensions": {"io.modelcontextprotocol/events": {}},
        });
        if self.widget.is_some() {
            capabilities["resources"] = json!({});
        }
        json!({
            "resultType": "complete",
            "supportedVersions": [
                PROTOCOL_VERSION, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05",
            ],
            "ttlMs": 3_600_000,
            "cacheScope": "private",
            "capabilities": capabilities,
            "instructions": "DevSpace works in local development workspaces and orchestrates T3 Code threads. Subscribe to t3.inbox_activity (or t3.thread_activity for specific threads) to receive signed webhook pointers, then call t3_inbox or t3_thread_read to see what changed.",
            "_meta": {
                "io.modelcontextprotocol/serverInfo": {
                    "name": "devspace",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            },
        })
    }

    /// Stops what outlives a single request. Sessions end with their connections.
    pub async fn close(&self) {
        if let Some(t3) = &self.t3 {
            if let Some(events) = &t3.events {
                events.close().await;
            }
            t3.bridge.close(false).await;
        }
        self.sky_cua.close().await;
    }
}

/// A value that the HTTP layer attached to the request.
fn extension<T: Clone + Send + Sync + 'static>(context: &RequestContext<RoleServer>) -> Option<T> {
    context.extensions.get::<Parts>()?.extensions.get().cloned()
}

/// The JSON-RPC ID as the executors want it: at most 128 characters.
fn request_id(id: &RequestId) -> String {
    let mut units = 0;
    id.to_string()
        .chars()
        .take_while(|char| {
            units += char.len_utf16();
            units <= 128
        })
        .collect()
}

fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, ErrorData> {
    serde_json::from_value(value)
        .map_err(|error| ErrorData::internal_error(error.to_string(), None))
}

/// Lists are per caller and can change at any time, so nobody may keep them.
macro_rules! uncached {
    ($result:expr) => {{
        let mut result = $result;
        result.ttl_ms = Some(0);
        result.cache_scope = Some(CacheScope::Private);
        result
    }};
}

impl ServerHandler for Session {
    fn get_info(&self) -> ServerConfig {
        self.describe()
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        let disabled: Disabled = extension(&context).unwrap_or_default();
        let gateway = &self.gateway;
        let skills =
            executor::loaded_skills(&gateway.skills, &gateway.settings, disabled.has("sky-cua"))
                .await;

        context.peer.set_peer_info(request.clone());
        let mut result = self.negotiate_initialize(&request)?;
        result.instructions = Some(gateway.instructions(&disabled, &skills));

        if let Some(Negotiated(version)) = extension(&context) {
            let _ = version.set(result.protocol_version.to_string());
        }
        let _ = self.started.set(Started {
            disabled,
            loaded_skills: skills.into_iter().map(|skill| skill.name).collect(),
        });
        Ok(result)
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let tools = self.list(&self.disabled(&context)).await;
        Ok(uncached!(ListToolsResult::with_all_items(parse(
            tools.into()
        )?)))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let args = request.arguments.unwrap_or_default();
        let result = self
            .run(&request.name, args, &context)
            .await
            .ok_or_else(|| {
                ErrorData::invalid_params(format!("Tool {} not found", request.name), None)
            })?;
        let mut result: CallToolResult = parse(result)?;
        result.result_type = Some(ResultType::COMPLETE);
        Ok(result.into())
    }

    async fn list_resources(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        let widget = self.gateway.widget.as_ref().ok_or_else(no_resources)?;
        let resource = parse(widget.resource())?;
        Ok(uncached!(ListResourcesResult::with_all_items(vec![
            resource
        ])))
    }

    async fn list_resource_templates(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        let widget = self.gateway.widget.as_ref().ok_or_else(no_resources)?;
        let template = parse(widget.template())?;
        Ok(uncached!(ListResourceTemplatesResult::with_all_items(
            vec![template]
        )))
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        let widget = self.gateway.widget.as_ref().ok_or_else(no_resources)?;
        let contents = widget.read(&request.uri).ok_or_else(|| {
            ErrorData::invalid_params(
                format!("Resource not found: {}", request.uri),
                Some(json!({"uri": request.uri})),
            )
        })?;
        Ok(uncached!(ReadResourceResult::new(vec![parse(contents)?])).into())
    }
}

fn no_resources() -> ErrorData {
    ErrorData::new(
        rmcp::model::ErrorCode::METHOD_NOT_FOUND,
        "Method not found",
        None,
    )
}
