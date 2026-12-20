//! The gateway's side of the `/internal/v1` protocol spoken by remote nodes.
//!
//! The gateway owns retries. A call carries a stable request ID and the node's
//! instance ID, so after a transport loss it can reattach to the same
//! operation instead of running it twice.

use std::{
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use futures_util::future::{BoxFuture, FutureExt, Shared};
use reqwest::{Method, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use url::Url;
use uuid::Uuid;

use crate::{
    ExecutionTarget, TargetError,
    settings::{dev_profile, is_loopback, process_env},
    tailnet::is_tailnet_host,
};

const TIMEOUT: Duration = Duration::from_secs(30);
const CANCEL_TIMEOUT: Duration = Duration::from_secs(2);
const HELLO_TTL: Duration = Duration::from_secs(30);
const HELLO_ATTEMPTS: u32 = 4;
const MAX_BODY: usize = 4 * 1024 * 1024;

/// What both ends must agree on before a call.
#[derive(Clone, Copy, Debug)]
pub struct Protocol {
    pub major: u32,
    pub tool_contract_hash: &'static str,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    protocol_major: u32,
    machine_id: String,
    tool_contract_hash: String,
    #[serde(default)]
    file_transfer_version: u32,
    #[serde(default)]
    resumable_calls: bool,
    #[serde(default)]
    node_instance_id: Option<String>,
}

impl Hello {
    /// The instance to reattach to, when the node supports it.
    fn resumable_instance(&self) -> Option<&str> {
        self.node_instance_id
            .as_deref()
            .filter(|id| self.resumable_calls && !id.is_empty())
    }
}

#[derive(Debug)]
enum CallError {
    /// The connection failed, so whether the node acted is unknown.
    Transport(String),
    /// The node is the wrong one, or refused before running anything.
    Unavailable(String),
    /// The node's hello no longer describes it, and nothing ran.
    StaleHello(String),
    /// The node answered with a tool-level error.
    Execution { code: String, message: String },
}

type PendingHello = Shared<BoxFuture<'static, Result<Arc<Hello>, String>>>;

#[derive(Default)]
struct HelloState {
    cached: Option<(Arc<Hello>, Instant)>,
    pending: Option<PendingHello>,
}

/// Whether the node token may reach `host` without TLS: inside the tailnet, or
/// on this machine for a development server.
pub fn allows_plain_http(host: &str) -> bool {
    is_tailnet_host(host) || (dev_profile(&process_env) && is_loopback(host))
}

pub struct NodeClient(Arc<Inner>);

struct Inner {
    machine_id: String,
    url: Url,
    token: header::HeaderValue,
    protocol: Protocol,
    http: reqwest::Client,
    hello: Mutex<HelloState>,
    stopping: CancellationToken,
    running: TaskTracker,
}

impl NodeClient {
    pub fn new(
        machine_id: &str,
        url: &str,
        token: &str,
        protocol: Protocol,
    ) -> anyhow::Result<Self> {
        let url = Url::parse(url)?;
        anyhow::ensure!(
            matches!(url.scheme(), "https" | "http"),
            "Remote node URL must use HTTPS or HTTP"
        );
        anyhow::ensure!(
            url.scheme() == "https" || url.host_str().is_some_and(allows_plain_http),
            "Remote node HTTP is only allowed for Tailnet targets (100.64.0.0/10, fd7a:115c:a1e0::/48, or *.ts.net)"
        );

        Self::build(machine_id, url, token, protocol)
    }

    fn build(machine_id: &str, url: Url, token: &str, protocol: Protocol) -> anyhow::Result<Self> {
        let mut token = header::HeaderValue::from_str(token)?;
        token.set_sensitive(true);

        Ok(Self(Arc::new(Inner {
            machine_id: machine_id.to_owned(),
            url,
            token,
            protocol,
            // The node token must go to the configured node and nowhere else.
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()?,
            hello: Mutex::default(),
            stopping: CancellationToken::new(),
            running: TaskTracker::new(),
        })))
    }

    /// The node's current hello. Callers share one request, and one caller's
    /// cancellation does not fail the others.
    async fn hello(&self) -> Result<Arc<Hello>, TargetError> {
        let pending = {
            let mut state = self.0.hello();
            if let Some((hello, expires_at)) = &state.cached
                && Instant::now() < *expires_at
            {
                return Ok(hello.clone());
            }

            match &state.pending {
                Some(pending) => pending.clone(),
                None => {
                    let inner = self.0.clone();
                    let request = tokio::spawn(async move {
                        let result = inner.fetch_hello().await.map(Arc::new);
                        let mut state = inner.hello();
                        state.pending = None;
                        if let Ok(hello) = &result {
                            state.cached = Some((hello.clone(), Instant::now() + HELLO_TTL));
                        }
                        result
                    });
                    let pending = request
                        .map(|joined| {
                            joined.unwrap_or_else(|_| Err("Remote node hello failed".into()))
                        })
                        .boxed()
                        .shared();
                    state.pending = Some(pending.clone());
                    pending
                }
            }
        };

        pending.await.map_err(TargetError::Unavailable)
    }

    async fn call(
        &self,
        tool: &str,
        args: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value, TargetError> {
        let mut retried_hello = false;

        loop {
            let hello = tokio::select! {
                () = cancel.cancelled() => return Err(TargetError::Cancelled),
                hello = self.hello() => hello?,
            };
            if devspace_executor::TRANSFER_TOOLS.contains(&tool)
                && hello.file_transfer_version != devspace_executor::TRANSFER_VERSION
            {
                return Err(TargetError::Failed(
                    "This machine does not support binary transfers".into(),
                ));
            }
            match self.attempt(&hello, tool, args, cancel).await {
                Err(Attempt::StaleHello(_)) if !retried_hello => {
                    retried_hello = true;
                    // A concurrent call may already have fetched a newer hello. Keep that one.
                    let mut state = self.0.hello();
                    if state
                        .cached
                        .as_ref()
                        .is_some_and(|(cached, _)| Arc::ptr_eq(cached, &hello))
                    {
                        state.cached = None;
                    }
                }
                Err(Attempt::StaleHello(message)) => return Err(TargetError::Unavailable(message)),
                Err(Attempt::Final(error)) => return Err(error),
                Ok(result) => return Ok(result),
            }
        }
    }

    /// Runs one operation, reattaching to it across transport losses.
    async fn attempt(
        &self,
        hello: &Hello,
        tool: &str,
        args: &Value,
        cancel: &CancellationToken,
    ) -> Result<Value, Attempt> {
        // MCP request IDs repeat across sessions, so the operation needs its own.
        let request_id = Uuid::new_v4().to_string();
        let instance = hello.resumable_instance();
        let mut body = json!({
            "protocolMajor": self.0.protocol.major,
            "toolContractHash": self.0.protocol.tool_contract_hash,
            "machineId": self.0.machine_id,
            "requestId": request_id,
            "tool": tool,
            "arguments": args,
        });
        if let Some(instance) = instance {
            body["resumable"] = json!(true);
            body["nodeInstanceId"] = json!(instance);
        }
        let body = body.to_string();
        if body.len() > MAX_BODY {
            return Err(Attempt::Final(TargetError::Failed(
                "Internal request is too large".into(),
            )));
        }

        let deadline = Instant::now() + tool_timeout(tool, args);
        let mut retries = 0;

        loop {
            let stopped = tokio::select! {
                biased;
                () = cancel.cancelled() => TargetError::Cancelled,
                () = tokio::time::sleep_until(deadline) => {
                    TargetError::Unavailable("Remote node call exceeded its execution deadline".into())
                }
                outcome = self.0.call_once(body.clone()) => match outcome {
                    Ok(result) => return Ok(result),
                    Err(CallError::StaleHello(message)) => return Err(Attempt::StaleHello(message)),
                    // The node checks the instance before it creates or runs anything. On the first
                    // try this proves nothing ran. After a reattach, the previous instance may have
                    // run the call, so its outcome stays uncertain and it must not run again.
                    Err(CallError::Execution { code, .. }) if code == "operation_epoch_mismatch" && retries == 0 => {
                        return Err(Attempt::StaleHello("Remote node instance changed before the operation started".into()));
                    }
                    Err(CallError::Execution { message, .. }) if instance.is_some() => {
                        return Err(Attempt::Final(TargetError::Failed(message)));
                    }
                    Err(CallError::Transport(_)) if instance.is_some() => {
                        retries += 1;
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => {}
                            () = tokio::time::sleep_until(deadline) => {}
                            () = tokio::time::sleep(backoff(retries)) => {}
                        }
                        continue;
                    }
                    Err(CallError::Unavailable(message) | CallError::Transport(message)) => {
                        return Err(Attempt::Final(TargetError::Unavailable(message)));
                    }
                    Err(CallError::Execution { .. }) => {
                        return Err(Attempt::Final(TargetError::Unavailable("Remote node call failed".into())));
                    }
                },
            };

            if let Some(instance) = instance {
                self.0.cancel(&request_id, instance).await;
            }
            return Err(Attempt::Final(stopped));
        }
    }
}

enum Attempt {
    StaleHello(String),
    Final(TargetError),
}

impl ExecutionTarget for NodeClient {
    fn execute<'a>(
        &'a self,
        tool: &'a str,
        args: Value,
        _request_id: &'a str,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Value, TargetError>> {
        Box::pin(self.0.running.track_future(async move {
            let signal = cancel.child_token();
            let call = self.call(tool, &args, &signal);
            tokio::pin!(call);
            tokio::select! {
                // A call that starts during the stop must not reach the node.
                biased;
                () = self.0.stopping.cancelled() => {
                    signal.cancel();
                    call.await
                }
                result = &mut call => result,
            }
        }))
    }

    /// The node runs a call until it is told to stop, also when this gateway
    /// is gone.
    fn stop(&self, limit: Duration) -> BoxFuture<'_, ()> {
        Box::pin(async move {
            self.0.stopping.cancel();
            self.0.running.close();
            let _ = tokio::time::timeout(limit, self.0.running.wait()).await;
        })
    }
}

impl Inner {
    fn hello(&self) -> std::sync::MutexGuard<'_, HelloState> {
        self.hello.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn fetch_hello(&self) -> Result<Hello, String> {
        let request = async {
            let mut attempt = 0;
            loop {
                match self.request(Method::GET, "/internal/v1/hello", None).await {
                    Ok((status, body)) if status.is_success() => {
                        return serde_json::from_slice::<Hello>(&body)
                            .map_err(|_| "Remote node hello failed".to_owned());
                    }
                    Ok((status, _)) => {
                        return Err(format!("Remote node hello failed ({})", status.as_u16()));
                    }
                    Err(CallError::Transport(message)) => {
                        attempt += 1;
                        if attempt >= HELLO_ATTEMPTS {
                            return Err(message);
                        }
                        tokio::time::sleep(backoff(attempt)).await;
                    }
                    Err(CallError::Unavailable(message)) => return Err(message),
                    Err(_) => return Err("Remote node hello failed".into()),
                }
            }
        };
        let hello = tokio::time::timeout(TIMEOUT, request)
            .await
            .map_err(|_| "Remote node hello failed")??;

        if hello.protocol_major != self.protocol.major
            || hello.machine_id != self.machine_id
            || hello.tool_contract_hash != self.protocol.tool_contract_hash
        {
            return Err("Remote node identity is incompatible".into());
        }
        Ok(hello)
    }

    async fn call_once(&self, body: String) -> Result<Value, CallError> {
        let (status, body) = self
            .request(Method::POST, "/internal/v1/call", Some(body))
            .await?;
        let mut envelope: Value = serde_json::from_slice(&body)
            .map_err(|_| CallError::Unavailable("Remote node returned invalid JSON".into()))?;

        if !status.is_success() || envelope["ok"] != true {
            let code = envelope["error"]["code"]
                .as_str()
                .unwrap_or("target_error")
                .to_owned();
            let failed = format!("Remote node call failed ({code})");
            return Err(match code.as_str() {
                "protocol_mismatch" | "identity_mismatch" => CallError::StaleHello(failed),
                "unauthorized" | "target_error" => CallError::Unavailable(failed),
                _ => {
                    let message = envelope["error"]["message"]
                        .as_str()
                        .filter(|message| !message.is_empty());
                    let message =
                        message.map_or(failed, |message| message.chars().take(1024).collect());
                    CallError::Execution { code, message }
                }
            });
        }
        // The call may have run, so this must not be retried as a stale hello.
        if envelope["machineId"] != self.machine_id.as_str() {
            return Err(CallError::Unavailable(
                "Remote node call identity is incompatible".into(),
            ));
        }

        Ok(envelope["result"].take())
    }

    /// Asks the node to stop an operation. The node also enforces its own
    /// timeouts, and the transport may be what failed, so errors are ignored.
    async fn cancel(&self, request_id: &str, instance: &str) {
        let body = json!({
            "protocolMajor": self.protocol.major,
            "toolContractHash": self.protocol.tool_contract_hash,
            "machineId": self.machine_id,
            "requestId": request_id,
            "nodeInstanceId": instance,
        });
        let request = self.request(Method::POST, "/internal/v1/cancel", Some(body.to_string()));
        let _ = tokio::time::timeout(CANCEL_TIMEOUT, request).await;
    }

    /// Sends one request and reads its whole body, up to the size limit.
    async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<String>,
    ) -> Result<(StatusCode, Vec<u8>), CallError> {
        let lost = |_| CallError::Transport("Remote node transport failed".into());
        let too_large = || CallError::Unavailable("Remote node response is too large".into());
        let url = self
            .url
            .join(path)
            .map_err(|error| CallError::Unavailable(error.to_string()))?;

        let mut request = self
            .http
            .request(method, url)
            .header("X-DevSpace-Node-Token", self.token.clone());
        if let Some(body) = body {
            request = request
                .header(header::CONTENT_TYPE, "application/json")
                .body(body);
        }
        let mut response = request.send().await.map_err(lost)?;
        let status = response.status();

        if status.is_redirection() {
            return Err(CallError::Unavailable(
                "Remote node redirect rejected".into(),
            ));
        }
        // What a proxy in front of the node answers when it cannot reach it.
        if matches!(status.as_u16(), 502..=504 | 520..=527) {
            return Err(CallError::Transport(format!(
                "Remote node transport failed ({})",
                status.as_u16()
            )));
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_BODY as u64)
        {
            return Err(too_large());
        }

        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(lost)? {
            if bytes.len() + chunk.len() > MAX_BODY {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok((status, bytes))
    }
}

/// How long the gateway waits. A shell call gets its own timeout plus time for
/// the node to stop it and answer.
fn tool_timeout(tool: &str, args: &Value) -> Duration {
    if tool != "run_shell" {
        return TIMEOUT;
    }

    Duration::from_secs_f64(args["timeout"].as_f64().unwrap_or(30.0).clamp(1.0, 300.0) + 10.0)
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_millis((100 << (attempt - 1).min(5)).min(2_000))
}

#[cfg(test)]
mod tests {
    use std::{collections::VecDeque, future::pending};

    use axum::{
        Json, Router,
        extract::State,
        http::HeaderMap,
        response::{IntoResponse, Response},
        routing::{get, post},
    };

    use super::*;

    const PROTOCOL: Protocol = Protocol {
        major: 1,
        tool_contract_hash: "hash",
    };

    enum Answer {
        Json(Value),
        Status(u16),
        Redirect,
        Hang,
    }

    #[derive(Default)]
    struct Node {
        instances: Mutex<VecDeque<&'static str>>,
        hellos: Mutex<u32>,
        answers: Mutex<VecDeque<Answer>>,
        calls: Mutex<Vec<Value>>,
        cancels: Mutex<Vec<Value>>,
    }

    async fn start(instances: &[&'static str], answers: Vec<Answer>) -> (NodeClient, Arc<Node>) {
        let node = Arc::new(Node {
            instances: Mutex::new(instances.iter().copied().collect()),
            answers: Mutex::new(answers.into()),
            ..Default::default()
        });
        let app = Router::new()
            .route(
                "/internal/v1/hello",
                get(async |State(node): State<Arc<Node>>, headers: HeaderMap| {
                    assert_eq!(headers["x-devspace-node-token"], "secret");
                    *node.hellos.lock().unwrap() += 1;
                    let mut instances = node.instances.lock().unwrap();
                    let instance = if instances.len() > 1 {
                        instances.pop_front()
                    } else {
                        instances.front().copied()
                    };
                    Json(json!({
                        "protocolMajor": 1, "machineId": "box", "toolContractHash": "hash",
                        "resumableCalls": instance.is_some(), "nodeInstanceId": instance,
                    }))
                }),
            )
            .route(
                "/internal/v1/call",
                post(
                    async |State(node): State<Arc<Node>>, Json(body): Json<Value>| -> Response {
                        node.calls.lock().unwrap().push(body);
                        let answer = node.answers.lock().unwrap().pop_front();
                        match answer.unwrap() {
                            Answer::Json(value) => Json(value).into_response(),
                            Answer::Status(status) => {
                                StatusCode::from_u16(status).unwrap().into_response()
                            }
                            Answer::Redirect => {
                                (StatusCode::FOUND, [("location", "http://127.0.0.1:1/")])
                                    .into_response()
                            }
                            Answer::Hang => pending().await,
                        }
                    },
                ),
            )
            .route(
                "/internal/v1/cancel",
                post(
                    async |State(node): State<Arc<Node>>, Json(body): Json<Value>| {
                        node.cancels.lock().unwrap().push(body);
                        Json(json!({"ok": true}))
                    },
                ),
            )
            .with_state(node.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // `new` refuses plain HTTP outside the tailnet, which loopback is.
        (
            NodeClient::build("box", Url::parse(&url).unwrap(), "secret", PROTOCOL).unwrap(),
            node,
        )
    }

    fn ok(value: &str) -> Answer {
        Answer::Json(json!({"ok": true, "machineId": "box", "result": value}))
    }

    fn refused(code: &str) -> Answer {
        Answer::Json(json!({"ok": false, "error": {"code": code, "message": format!("{code}!")}}))
    }

    async fn run(client: &NodeClient) -> Result<Value, TargetError> {
        client
            .execute("read_file", json!({}), "1", &CancellationToken::new())
            .await
    }

    fn request_ids(node: &Node) -> Vec<String> {
        node.calls
            .lock()
            .unwrap()
            .iter()
            .map(|call| call["requestId"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn plain_http_needs_a_tailnet_host() {
        let client = |url| NodeClient::new("box", url, "secret", PROTOCOL);
        assert!(client("http://box.example.ts.net:7676").is_ok());
        assert!(client("https://example.com").is_ok());
        assert!(client("http://example.com").is_err());
        assert!(client("ftp://box.example.ts.net").is_err());
    }

    #[tokio::test]
    async fn reattaches_to_the_same_operation_after_a_transport_loss() {
        let (client, node) = start(
            &["i1"],
            vec![Answer::Status(502), Answer::Status(503), ok("done")],
        )
        .await;
        assert_eq!(run(&client).await, Ok(json!("done")));

        let ids = request_ids(&node);
        assert_eq!(ids.len(), 3);
        assert!(ids.iter().all(|id| *id == ids[0]));
        assert!(
            node.calls
                .lock()
                .unwrap()
                .iter()
                .all(|call| call["nodeInstanceId"] == "i1")
        );
    }

    #[tokio::test]
    async fn never_repeats_a_call_it_cannot_reattach_to() {
        let (client, node) = start(&[], vec![Answer::Status(502)]).await;
        assert!(matches!(
            run(&client).await,
            Err(TargetError::Unavailable(_))
        ));
        assert_eq!(request_ids(&node).len(), 1);
    }

    #[tokio::test]
    async fn retries_a_restarted_node_only_when_nothing_ran() {
        let (client, node) = start(
            &["i1", "i2"],
            vec![refused("operation_epoch_mismatch"), ok("done")],
        )
        .await;
        assert_eq!(run(&client).await, Ok(json!("done")));
        let ids = request_ids(&node);
        assert_ne!(ids[0], ids[1]);
        assert_eq!(node.calls.lock().unwrap()[1]["nodeInstanceId"], "i2");

        // Lost first, then mismatched: the old instance may have run it.
        let (client, node) = start(
            &["i1", "i2"],
            vec![
                Answer::Status(502),
                refused("operation_epoch_mismatch"),
                ok("twice"),
            ],
        )
        .await;
        assert_eq!(
            run(&client).await,
            Err(TargetError::Failed("operation_epoch_mismatch!".into()))
        );
        assert_eq!(request_ids(&node).len(), 2);
    }

    #[tokio::test]
    async fn refreshes_a_rejected_hello_once() {
        let mismatch = || refused("protocol_mismatch");
        let (client, node) = start(&["i1"], vec![mismatch(), mismatch(), ok("no")]).await;
        assert!(matches!(
            run(&client).await,
            Err(TargetError::Unavailable(_))
        ));
        assert_eq!(*node.hellos.lock().unwrap(), 2);
    }

    #[tokio::test]
    async fn passes_tool_errors_through_and_refuses_impostors() {
        let other = Answer::Json(json!({"ok": true, "machineId": "other", "result": 1}));
        let (client, node) = start(
            &["i1"],
            vec![refused("execution_failed"), other, Answer::Redirect],
        )
        .await;
        assert_eq!(
            run(&client).await,
            Err(TargetError::Failed("execution_failed!".into()))
        );
        assert!(matches!(
            run(&client).await,
            Err(TargetError::Unavailable(_))
        ));
        assert!(matches!(
            run(&client).await,
            Err(TargetError::Unavailable(_))
        ));
        assert_eq!(request_ids(&node).len(), 3);
        assert_eq!(*node.hellos.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn cancelling_stops_the_remote_operation() {
        let (client, node) = start(&["i1"], vec![Answer::Hang]).await;
        let cancel = CancellationToken::new();
        let (result, ()) = tokio::join!(
            client.execute("run_shell", json!({}), "1", &cancel),
            async {
                while node.calls.lock().unwrap().is_empty() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                cancel.cancel();
            }
        );

        assert_eq!(result, Err(TargetError::Cancelled));
        let cancels = node.cancels.lock().unwrap();
        assert_eq!(cancels.len(), 1);
        assert_eq!(cancels[0]["requestId"], json!(request_ids(&node)[0]));
        assert_eq!(cancels[0]["nodeInstanceId"], "i1");
    }

    #[test]
    fn shell_calls_get_time_to_finish() {
        assert_eq!(
            tool_timeout("read_file", &json!({"timeout": 200})),
            Duration::from_secs(30)
        );
        assert_eq!(
            tool_timeout("run_shell", &json!({})),
            Duration::from_secs(40)
        );
        assert_eq!(
            tool_timeout("run_shell", &json!({"timeout": 9999})),
            Duration::from_secs(310)
        );
        assert_eq!(
            (1..8).map(|n| backoff(n).as_millis()).collect::<Vec<_>>(),
            [100, 200, 400, 800, 1600, 2000, 2000]
        );
    }
}
