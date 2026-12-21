//! Local T3 orchestration. Share one Bridge across sessions and the event follower.
mod auth;
mod catalog;
mod fleet;
mod inbox;
mod moves;
mod projects;
mod specs;
mod transport;

pub use auth::Config;
pub use fleet::{Environment, thread_link};
pub use inbox::{EventPosition, EventStore, InboxCursor, RecentEvent, inbox_project_scope};
pub use specs::{MOVE, TOOL_NAMES};

use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

const UNREACHABLE: &str = "T3 Code is not reachable on this machine.";
const MISSING_THREAD: &str =
    "threadId is required. Find the thread with t3_thread_search or t3_thread_list.";
const INBOX: &str = "t3_inbox";

#[derive(Clone)]
pub struct Bridge(Arc<Inner>);

struct Inner {
    auth: auth::Auth,
    http: reqwest::Client,
    session: AsyncMutex<Option<Arc<transport::Session>>>,
    catalog: Mutex<catalog::Catalog>,
    local: fleet::Host,
    /// The machines in `t3.environments`. Empty keeps every call on this one.
    linked: Vec<fleet::Host>,
    placements: Mutex<fleet::Placements>,
    store: Option<Arc<dyn EventStore>>,
    inbox: Mutex<inbox::Inbox>,
    shutdown: CancellationToken,
}

struct Call<'a> {
    bridge: &'a Bridge,
    label: &'a str,
    cancel: CancellationToken,
    /// Whose T3 Code runs the call.
    host: &'a fleet::Host,
}

// Preserve upstream tool errors intact. Only these may be skipped during inbox enrichment.
#[derive(Debug)]
enum Failure {
    Tool(Value),
    Message(String),
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Message(message.to_owned())
    }
}

type Result<T> = std::result::Result<T, Failure>;

impl Bridge {
    pub fn new(
        config: Config,
        state_dir: &Path,
        secret_names: Vec<String>,
        store: Option<Arc<dyn EventStore>>,
    ) -> anyhow::Result<Self> {
        anyhow::ensure!(config.enabled, "T3 bridge is disabled.");
        let linked = config.environments.iter().cloned();
        let linked = linked.map(fleet::Host::linked).collect();

        Ok(Self(Arc::new(Inner {
            auth: auth::Auth::new(config, state_dir, secret_names)?,
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()?,
            session: AsyncMutex::default(),
            catalog: Mutex::default(),
            local: fleet::Host::default(),
            linked,
            placements: Mutex::default(),
            store,
            inbox: Mutex::default(),
            shutdown: CancellationToken::new(),
        })))
    }

    pub async fn call(
        &self,
        name: &str,
        args: Value,
        principal_key: &str,
        cancel: CancellationToken,
    ) -> Value {
        let call = Call {
            bridge: self,
            label: name,
            cancel,
            host: &self.0.local,
        };
        let args = if args.is_object() { args } else { json!({}) };
        let mut result = match call.route(args, principal_key).await {
            Ok(value) | Err(Failure::Tool(value)) => value,
            Err(Failure::Message(text)) => {
                json!({"isError":true,"content":[{"type":"text","text":text}]})
            }
        };
        if !result["content"]
            .as_array()
            .is_some_and(|blocks| !blocks.is_empty())
        {
            let text = result
                .get("structuredContent")
                .map(Value::to_string)
                .unwrap_or_default();
            result["content"] = json!([{"type":"text","text":text}]);
        }
        if result["isError"] == true {
            static HINT: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"\s*Thread ids belong to one environment:[^.]*\.").unwrap()
            });
            let hint = if self.has_fleet() {
                " Pass environmentId, or the T3 thread link as threadId, to reach another machine."
            } else {
                " These tools reach only the T3 Code of the machine DevSpace runs on; find the thread with t3_thread_search or t3_thread_list."
            };
            for block in result["content"].as_array_mut().unwrap() {
                if block["type"] == "text"
                    && let Some(text) = block["text"].as_str()
                {
                    block["text"] = json!(HINT.replace_all(text, hint));
                }
            }
        }
        result
    }

    pub async fn close(&self, revoke: bool) {
        self.0.shutdown.cancel();
        self.0.session.lock().await.take();
        self.0.auth.close(revoke).await;
    }
}

impl Call<'_> {
    fn sent_failure(&self) -> Failure {
        Failure::Message(format!(
            "T3 Code connection failed during {}; it may or may not have run.",
            self.label
        ))
    }

    async fn route(&self, args: Value, principal: &str) -> Result<Value> {
        let name = self.label;
        let fleet = self.bridge.has_fleet();
        if !TOOL_NAMES.contains(&name) && !(fleet && name == MOVE) {
            return Err(Failure::Message(format!(
                "{name} is not a DevSpace T3 tool."
            )));
        }
        if !fleet && !args["environmentId"].is_null() {
            return Err(specs::T3_ENVIRONMENT_REJECTED_MESSAGE.into());
        }
        if self.cancel.is_cancelled() {
            return Err(self.sent_failure());
        }
        if fleet {
            return self.route_fleet(args, principal).await;
        }
        if name == INBOX {
            return self.read_inbox(args, principal).await;
        }

        self.run(args, principal).await
    }

    /// Runs any tool but `t3_inbox` on the call's host.
    async fn run(&self, mut args: Value, principal: &str) -> Result<Value> {
        let name = self.label;
        shape(name, &mut args, self.host.is_local())?;
        match name {
            "t3_thread_read" => self.read_thread(args).await,
            "t3_project_list" | "t3_thread_list" | "t3_thread_search" => self.listing(args).await,
            "t3_project_create" | "t3_project_update" | "t3_project_read" => {
                self.project(args).await
            }
            "t3_pending_request" => {
                let request = string(&args["requestId"]).map(str::to_owned);
                let respond = args["action"] == "respond";
                let result = self.invoke(name, args).await?;
                if respond
                    && self.bridge.0.store.is_some()
                    && let Some(request) = request
                {
                    self.bridge.record_self_action(request, principal);
                }
                Ok(result)
            }
            "orchestrator_capabilities" => {
                let data = self.data(name, args).await?;
                let providers: Vec<_> = records(&data["providers"])
                    .map(|provider| {
                        let mut row = pick(provider, &["providerInstanceId", "displayName"]);
                        if provider["constraints"]
                            .as_array()
                            .is_some_and(|a| !a.is_empty())
                        {
                            row["constraints"] = provider["constraints"].clone();
                        }
                        row["models"] = records(&provider["models"])
                            .map(|model| {
                                let mut row = pick(model, &["id", "label"]);
                                let options: Vec<_> = records(&model["options"])
                                    .map(|o| pick(o, &["id", "values", "default"]))
                                    .collect();
                                if !options.is_empty() {
                                    row["options"] = Value::Array(options);
                                }
                                row
                            })
                            .collect();
                        row
                    })
                    .collect();
                Ok(output(json!({"providers":providers})))
            }
            "t3_environment_links" => {
                let data = self.data(name, args).await?;
                Ok(output(
                    json!({"environmentId":data["environmentId"],"links": records(&data["links"]).collect::<Vec<_>>()}),
                ))
            }
            "schedule_task" | "list_scheduled_tasks" => {
                let mut data = self.data(name, args).await?;
                let secrets = &["webhookUrl", "webhookSignature"];
                remove(&mut data, secrets);
                if let Some(tasks) = data.get_mut("tasks").and_then(Value::as_array_mut) {
                    tasks.retain(Value::is_object);
                    for task in tasks {
                        remove(task, secrets);
                    }
                }
                Ok(output(data))
            }
            "watch_pull_request" | "unwatch_pull_request" | "link_pull_requests" => {
                if name == "watch_pull_request" {
                    args = self.watch(args).await?;
                }
                let result = self.invoke(name, args).await?;
                let mut data = record(&result);
                if data.get("next").is_none() {
                    return Ok(result);
                }
                remove(&mut data, &["next"]);
                Ok(output(data))
            }
            _ => self.invoke(name, args).await,
        }
    }

    async fn data(&self, tool: &str, args: Value) -> Result<Value> {
        Ok(record(&self.invoke(tool, args).await?))
    }
}

const QUESTION_ACTIONS: &[&str] = &["list", "read", "respond"];
const LAUNCH_HIDDEN: &[&str] = &[
    "runtimeMode",
    "delegatedFrom",
    "workflowRun",
    "notifyOnCompletion",
    "reviewPullRequest",
];
const CREATE: &[&str] = &["title", "workspaceRoot", "createWorkspaceRootIfMissing"];
const UPDATE: &[&str] = &["projectId", "title"];
const SCHEDULE_HIDDEN: &[&str] = &["bindToCurrentThread", "sendMode"];
const WEBHOOK: &[&str] = &["signature", "maxDeliveryAgeMinutes", "dedupe", "filters"];

fn shape(name: &str, args: &mut Value, local: bool) -> Result<()> {
    remove(args, &["environmentId"]);
    if (specs::THREAD_REQUIRED_TOOLS.contains(&name) || name == "t3_thread_read")
        && string(&args["threadId"]).is_none()
    {
        return Err(MISSING_THREAD.into());
    }
    let mut request_id = specs::CLIENT_REQUEST_ID_TOOLS.contains(&name);
    match name {
        "t3_pending_request"
            if !args["action"]
                .as_str()
                .is_some_and(|s| QUESTION_ACTIONS.contains(&s)) =>
        {
            return Err("Only questions can be handled through DevSpace. Grant approvals in the T3 Code app.".into());
        }
        "t3_thread_launch" => {
            remove(args, LAUNCH_HIDDEN);
            args["runtimeMode"] = json!("full-access");
        }
        "t3_thread_list" => {
            if string(&args["projectId"]).is_none() {
                remove(args, &["projectId"]);
                args["allProjects"] = json!(true);
            }
            if args["includeSubagents"].is_null() {
                args["includeSubagents"] = json!(false);
            }
            if args["settled"] == "all" || (args["archived"] == true && args["settled"].is_null()) {
                remove(args, &["settled"]);
            } else if args["settled"].is_null() {
                args["settled"] = json!(false);
            }
            if args["limit"].is_null() {
                args["limit"] = json!(10);
            }
        }
        "t3_thread_search" if args["limit"].is_null() => args["limit"] = json!(8),
        "t3_project_list" | "t3_worktree_list" if args["limit"].is_null() => {
            args["limit"] = json!(50)
        }
        "t3_environment_links" => *args = json!({}),
        "t3_thread_wait" => {
            let ms = args["timeoutMs"]
                .as_f64()
                .unwrap_or(20_000.)
                .clamp(0., 25_000.);
            args["timeoutMs"] = if ms.fract() == 0. {
                json!(ms as u64)
            } else {
                json!(ms)
            };
        }
        "t3_project_create" => {
            if args.get("workspaceRoot").is_none() {
                *args = pick(args, &["title"]);
            } else {
                *args = pick(args, CREATE);
                absolute_path(args, "workspaceRoot", local)?;
                if args["createWorkspaceRootIfMissing"].is_null() {
                    args["createWorkspaceRootIfMissing"] = json!(true);
                }
            }
        }
        "t3_project_clone" => absolute_path(args, "destinationPath", local)?,
        "t3_project_update" => *args = pick(args, UPDATE),
        "schedule_task" => {
            if let Some(schedule) = args.get_mut("schedule") {
                if !schedule.is_object() {
                    return Err(r#"schedule must be an object, such as { type: "once", runAt: "2026-12-01T09:00:00Z" }."#.into());
                }
                if schedule["type"] == "webhook" {
                    return Err("Webhook triggers are not available through DevSpace; set them up in the T3 Code app.".into());
                }
                remove(schedule, WEBHOOK);
            }
            remove(args, SCHEDULE_HIDDEN);
            if string(&args["scheduledTaskId"]).is_none() {
                args["bindToCurrentThread"] = json!(false);
                request_id = true;
            }
        }
        _ => {}
    }
    if request_id && string(&args["clientRequestId"]).is_none() {
        args["clientRequestId"] = json!(uuid::Uuid::new_v4().to_string());
    }
    Ok(())
}

fn absolute_path(args: &mut Value, field: &str, local: bool) -> Result<()> {
    let path = string(&args[field])
        .ok_or_else(|| {
            Failure::Message(format!("{field} is required and must be an absolute path."))
        })?
        .trim();
    // `~` on a linked machine is that machine's home, so T3 expands it there.
    let expanded = if local {
        auth::expand_home(path)
    } else {
        path.into()
    };
    if !expanded.is_absolute() && (local || !path.starts_with("~/")) {
        return Err(Failure::Message(format!(
            "{field} must be an absolute path (or start with ~/), not \"{path}\"."
        )));
    }
    args[field] = json!(expanded);
    Ok(())
}

fn pick(value: &Value, fields: &[&str]) -> Value {
    Value::Object(
        fields
            .iter()
            .filter_map(|&key| value.get(key).map(|v| (key.to_owned(), v.clone())))
            .collect(),
    )
}

fn remove(value: &mut Value, fields: &[&str]) {
    if let Some(obj) = value.as_object_mut() {
        for key in fields {
            obj.remove(*key);
        }
    }
}

fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn records(value: &Value) -> impl DoubleEndedIterator<Item = &Value> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| v.is_object())
}

fn output(value: Value) -> Value {
    json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value})
}

fn record(result: &Value) -> Value {
    if result["structuredContent"].is_object() {
        return result["structuredContent"].clone();
    }
    records(&result["content"])
        .filter(|b| b["type"] == "text")
        .find_map(|b| {
            serde_json::from_str::<Value>(b["text"].as_str()?)
                .ok()
                .filter(Value::is_object)
        })
        .unwrap_or_else(|| json!({}))
}
