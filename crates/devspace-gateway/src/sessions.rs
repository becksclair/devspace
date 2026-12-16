//! The `/mcp` route: which session a request belongs to, who may use it, and
//! when idle sessions end. rmcp runs the sessions themselves.

use std::{
    collections::{BTreeSet, HashMap},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::{Body, Bytes, HttpBody, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header, request::Parts},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
};
use devspace_events::Principal;
use futures_util::stream;
use http_body::{Frame, SizeHint};
use mcp_kit::{
    BoxFuture,
    auth::AuthContext,
    events::{
        EventDescriptor, EventsBackend, EventsError, PROTOCOL_VERSION, SubscribeParams,
        Subscription, UnsubscribeParams,
    },
};
use rmcp::transport::streamable_http_server::{
    StreamableHttpServerConfig, StreamableHttpService,
    session::{SessionManager, local::LocalSessionManager},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    events_headers,
    log::Log,
    mcp::{Disabled, Gateway, Negotiated, Session},
    server::RequestInfo,
    settings::capabilities,
};

const SESSION_ID: HeaderName = HeaderName::from_static("mcp-session-id");
const VERSION: HeaderName = HeaderName::from_static("mcp-protocol-version");

const META_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";

/// How long a call outside a session may take before its reply starts anyway.
/// Proxies give up on a request that stays silent for long.
const START_REPLY_AFTER: Duration = Duration::from_secs(2);

pub struct Sessions {
    gateway: Arc<Gateway>,
    service: StreamableHttpService<Session, LocalSessionManager>,
    manager: Arc<LocalSessionManager>,
    live: Mutex<HashMap<String, Live>>,
    /// `POST` requests being answered, sessionless ones included.
    calls: Arc<AtomicUsize>,
    log: Log,
}

struct Live {
    /// The only caller that may use this session.
    owner: String,
    use_: Arc<Use>,
}

/// When a session was last used, and how many requests are using it now.
struct Use {
    open: AtomicUsize,
    last: Mutex<Instant>,
}

impl Use {
    fn begin(self: &Arc<Self>) -> InUse {
        self.open.fetch_add(1, Ordering::SeqCst);
        InUse(self.clone())
    }

    fn idle(&self) -> Option<Duration> {
        (self.open.load(Ordering::SeqCst) == 0).then(|| self.last.lock().unwrap().elapsed())
    }
}

struct InUse(Arc<Use>);

impl Drop for InUse {
    fn drop(&mut self) {
        *self.0.last.lock().unwrap() = Instant::now();
        self.0.open.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Call(Arc<AtomicUsize>);

impl Call {
    fn begin(calls: &Arc<AtomicUsize>) -> Self {
        calls.fetch_add(1, Ordering::SeqCst);
        Self(calls.clone())
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Sessions {
    /// Sessions and their streams end when `shutdown` is cancelled.
    pub fn new(gateway: Arc<Gateway>, log: Log, shutdown: CancellationToken) -> Arc<Self> {
        let mut manager = LocalSessionManager::default();
        // This module ends idle sessions.
        manager.session_config.keep_alive = None;
        // Nobody can resume a reply: it is a single event, so a client that
        // knows its ID has it. Kept replies would fill the memory, and rmcp
        // goes through all of them on every message.
        manager.session_config.sse_retry = None;
        manager.session_config.completed_cache_ttl = Duration::ZERO;
        let manager = Arc::new(manager);

        let mut config = StreamableHttpServerConfig::default()
            .with_legacy_session_mode(true)
            .with_json_response(true)
            .disable_allowed_hosts();
        config.sse_retry = None;
        config.cancellation_token = shutdown;

        let factory = gateway.clone();
        Arc::new(Self {
            service: StreamableHttpService::new(
                move || Ok(Session::new(factory.clone())),
                manager.clone(),
                config,
            ),
            gateway,
            manager,
            live: Mutex::default(),
            calls: Arc::default(),
            log,
        })
    }

    pub fn calls_in_progress(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    /// Answers one authenticated `/mcp` request.
    pub async fn handle(self: Arc<Self>, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        // The front door has already limited the size.
        let Ok(body) = to_bytes(body, usize::MAX).await else {
            return rpc_error(StatusCode::BAD_REQUEST, -32700, "Parse error");
        };
        let call = (parts.method == Method::POST).then(|| Call::begin(&self.calls));
        let message = serde_json::from_slice(&body).unwrap_or(Value::Null);
        self.log_request(&parts, &message);
        if events_headers::contradicts(&parts, &message) {
            let error = "Mcp-Method header must match the body method";
            return rpc_error(StatusCode::BAD_REQUEST, -32020, error);
        }

        let response = match session_id(&parts.headers) {
            Some(id) => self.in_session(&id, parts, body, message).await,
            None if parts.method == Method::POST && starts_session(&message) => {
                self.start(parts, body, message).await
            }
            None if self.serves_without_session(&parts, &message) => {
                match events_headers::name(&parts, &body, &message) {
                    Some(named) => named,
                    None => self.without_session(parts, message).await,
                }
            }
            None => {
                self.refuse(&parts, "missing_mcp_session", None);
                rpc_error(StatusCode::BAD_REQUEST, -32000, "No valid MCP session")
            }
        };
        hold(response, call)
    }

    async fn in_session(&self, id: &str, parts: Parts, body: Bytes, message: Value) -> Response {
        let Some(in_use) = self.enter(id, &parts).await else {
            self.refuse(&parts, "unknown_mcp_session", Some(id));
            return rpc_error(StatusCode::NOT_FOUND, -32000, "Unknown MCP session");
        };

        if parts.method == Method::DELETE {
            self.end(id).await;
            return StatusCode::OK.into_response();
        }
        let response = match message {
            // Only clients without a session discover. rmcp would fault the metadata instead.
            message if message["method"] == "server/discover" => Json(json!({
                "jsonrpc": "2.0",
                "id": message["id"],
                "error": {"code": -32601, "message": "Method not found"},
            }))
            .into_response(),
            Value::Array(messages) => self.batch(&parts, messages).await,
            _ => self.forward(parts, body).await,
        };
        hold(response, in_use)
    }

    /// Marks the session as in use, if it exists and this caller started it.
    async fn enter(&self, id: &str, parts: &Parts) -> Option<InUse> {
        let in_use = {
            let live = self.live.lock().unwrap();
            let session = live
                .get(id)
                .filter(|live| live.owner == self.caller(parts))?;
            session.use_.begin()
        };
        // rmcp drops a session by itself only when its worker fails.
        let exists = self.manager.has_session(&id.to_owned().into()).await;
        if !exists.unwrap_or(false) {
            self.live.lock().unwrap().remove(id);
            return None;
        }
        Some(in_use)
    }

    async fn start(&self, mut parts: Parts, body: Bytes, message: Value) -> Response {
        let (body, message) = match message {
            Value::Array(messages) => {
                let Ok([message]) = <[Value; 1]>::try_from(messages) else {
                    return rpc_error(
                        StatusCode::BAD_REQUEST,
                        -32600,
                        "Invalid Request: Only one initialization request is allowed",
                    );
                };
                (Bytes::from(message.to_string()), message)
            }
            message => (body, message),
        };

        let params = &message["params"];
        let mut disabled = self.disabled(&parts);
        match &params["_meta"]["disabledCapabilities"] {
            Value::Array(names) => {
                disabled.extend(
                    names
                        .iter()
                        .filter_map(Value::as_str)
                        .flat_map(capabilities),
                );
            }
            Value::String(names) => disabled.extend(capabilities(names)),
            _ => {}
        }
        let negotiated = Negotiated::default();
        parts.extensions.insert(Disabled(Arc::new(disabled)));
        parts.extensions.insert(negotiated.clone());
        let owner = self.caller(&parts);
        let mut created = json!({
            "requestedProtocolVersion": clip(&params["protocolVersion"], 64),
            "clientName": clip(&params["clientInfo"]["name"], 128),
            "clientVersion": clip(&params["clientInfo"]["version"], 64),
        });
        let info = RequestInfo::of(&parts);

        let response = self.forward(parts, body).await;
        let Some(id) = session_id(response.headers()) else {
            return response;
        };
        let last = Mutex::new(Instant::now());
        let open = AtomicUsize::new(0);
        let use_ = Arc::new(Use { open, last });
        self.live
            .lock()
            .unwrap()
            .insert(id.clone(), Live { owner, use_ });

        self.log.info(
            "mcp_protocol_negotiated",
            json!({
                "requestId": info.id,
                "sessionIdPrefix": prefix(&id),
                "requestedProtocolVersion": created["requestedProtocolVersion"],
                "answeredProtocolVersion": negotiated.0.get(),
            }),
        );
        created["requestId"] = json!(info.id);
        created["sessionIdPrefix"] = json!(prefix(&id));
        for (key, value) in info.fields() {
            created[key] = value;
        }
        self.log.info("mcp_session_created", created);
        response
    }

    /// Newer clients send some requests outside any session. Only events need
    /// them, so without events everyone keeps using sessions.
    fn serves_without_session(&self, parts: &Parts, message: &Value) -> bool {
        let events = self
            .gateway
            .t3
            .as_ref()
            .is_some_and(|t3| t3.events.is_some());
        let newer = parts
            .headers
            .get(VERSION)
            .is_some_and(|version| version.as_bytes().trim_ascii() == PROTOCOL_VERSION.as_bytes());
        events
            && (newer || message["method"] == "server/discover")
            && !self.disabled(parts).contains("t3")
    }

    async fn without_session(&self, mut parts: Parts, message: Value) -> Response {
        if message["method"] == "server/discover" {
            let result = self.gateway.discovery();
            return Json(json!({"jsonrpc": "2.0", "id": message["id"], "result": result}))
                .into_response();
        }
        let disabled = Disabled(Arc::new(self.disabled(&parts)));
        parts.extensions.insert(disabled);
        let takes_stream = parts
            .headers
            .get(header::ACCEPT)
            .and_then(|accept| accept.to_str().ok())
            .is_some_and(|accept| accept.contains("text/event-stream"));
        let body = complete(&mut parts.headers, message).to_string();

        let mut answer = Box::pin(self.forward(parts, body.into()));
        if !takes_stream {
            return answer.await;
        }
        tokio::select! {
            response = &mut answer => return response,
            () = tokio::time::sleep(START_REPLY_AFTER) => {}
        }

        // Dropping this stream drops the call with it, which cancels the tool.
        let reply = stream::once(async move {
            let body = to_bytes(answer.await.into_body(), usize::MAX).await?;
            let message = String::from_utf8_lossy(&body);
            Ok::<_, axum::Error>(Event::default().event("message").data(message))
        });
        Sse::new(reply)
            .keep_alive(KeepAlive::default())
            .into_response()
    }

    /// Answers each message of a batch, then joins the replies into one stream.
    /// rmcp takes single messages only, while some older clients send arrays.
    async fn batch(&self, parts: &Parts, messages: Vec<Value>) -> Response {
        if messages.is_empty() || messages.iter().any(is_initialize) {
            return rpc_error(StatusCode::BAD_REQUEST, -32600, "Invalid Request");
        }
        let mut replies = Vec::new();
        let mut accepted = None;
        for message in messages {
            let response = self
                .forward(parts.clone(), Bytes::from(message.to_string()))
                .await;
            if !response.status().is_success() {
                return response;
            }
            if is_event_stream(&response) {
                replies.push(response);
            } else {
                accepted = Some(response);
            }
        }

        let Some(first) = replies.pop() else {
            return accepted.unwrap_or_else(|| StatusCode::ACCEPTED.into_response());
        };
        let (head, body) = first.into_parts();
        let bodies = replies.into_iter().map(Response::into_body).chain([body]);
        let joined = stream::select_all(bodies.map(Body::into_data_stream));
        Response::from_parts(head, Body::from_stream(joined))
    }

    fn forward(&self, parts: Parts, body: Bytes) -> impl Future<Output = Response> + use<> {
        let service = self.service.clone();
        let request = Request::from_parts(parts, Body::from(body));
        async move { service.handle(request).await.map(Body::new) }
    }

    fn caller(&self, parts: &Parts) -> String {
        let caller = parts.extensions.get::<AuthContext>();
        caller.map_or_else(String::new, |caller| {
            Principal::from_auth(caller, &self.gateway.settings.issuer).key()
        })
    }

    fn disabled(&self, parts: &Parts) -> BTreeSet<String> {
        disabled(&self.gateway.settings.disabled, parts)
    }

    async fn end(&self, id: &str) {
        let removed = self.live.lock().unwrap().remove(id);
        if removed.is_some() {
            self.close(id).await;
        }
    }

    /// Closes a session that is no longer listed.
    async fn close(&self, id: &str) {
        if let Err(error) = self.manager.close_session(&id.to_owned().into()).await {
            self.log.error(
                "mcp_transport_cleanup_error",
                json!({"sessionIdPrefix": prefix(id), "error": error.to_string()}),
            );
        }
        self.log
            .info("mcp_session_closed", json!({"sessionIdPrefix": prefix(id)}));
    }

    /// Ends every session idle for `ttl`. Clients rarely end theirs, and start
    /// a new one when told the old one is unknown.
    pub async fn sweep(&self, ttl: Duration) {
        // Taken out in one step, so no request can start using one in between.
        let expired =
            |_: &String, live: &mut Live| live.use_.idle().is_some_and(|idle| idle >= ttl);
        let idle: Vec<_> = self.live.lock().unwrap().extract_if(expired).collect();
        let evicted = idle.len();
        for (id, live) in idle {
            self.log.info(
                "mcp_session_evicted",
                json!({
                    "sessionIdPrefix": prefix(&id),
                    "idleSeconds": live.use_.idle().unwrap_or_default().as_secs(),
                    "ttlSeconds": ttl.as_secs(),
                }),
            );
            self.close(&id).await;
        }

        let remaining = self.live.lock().unwrap().len();
        self.log.debug(
            "mcp_session_count",
            json!({"sessions": remaining, "idleTtlSeconds": ttl.as_secs()}),
        );
        if evicted > 0 {
            self.log.info(
                "mcp_session_eviction_sweep",
                json!({"evicted": evicted, "remaining": remaining}),
            );
        }
    }

    fn log_request(&self, parts: &Parts, message: &Value) {
        if !self.log.settings().requests {
            return;
        }
        let session = session_id(&parts.headers);
        let mut fields = trace(parts, message);
        fields["requestId"] = json!(RequestInfo::of(parts).id);
        fields["method"] = json!(parts.method.as_str());
        fields["sessionIdPresent"] = json!(session.is_some());
        fields["sessionIdPrefix"] = json!(session.as_deref().map(prefix));
        fields["isInitialize"] = json!(parts.method == Method::POST && starts_session(message));
        self.log.info("mcp_request", fields);
    }

    fn refuse(&self, parts: &Parts, reason: &str, session: Option<&str>) {
        self.log.warn(
            "mcp_routing_error",
            json!({
                "requestId": RequestInfo::of(parts).id,
                "reason": reason,
                "sessionIdPrefix": session.map(prefix),
            }),
        );
    }
}

/// The capabilities left out for this request: the server's own, then those
/// named in its headers and query.
fn disabled(global: &BTreeSet<String>, parts: &Parts) -> BTreeSet<String> {
    let header = [
        "x-disabled-capabilities",
        "x-devspace-disabled-capabilities",
    ]
    .iter()
    .find_map(|name| parts.headers.get(*name)?.to_str().ok())
    .unwrap_or_default();
    let query = url::form_urlencoded::parse(parts.uri.query().unwrap_or_default().as_bytes())
        .filter(|(key, _)| key == "disabled_capabilities")
        .map(|(_, value)| value.into_owned())
        .collect::<Vec<_>>()
        .join(",");

    global
        .iter()
        .cloned()
        .chain(capabilities(header))
        .chain(capabilities(&query))
        .collect()
}

/// An event backend that a request can switch off together with T3's tools.
pub struct OptionalEvents<B> {
    pub backend: B,
    pub disabled: BTreeSet<String>,
}

impl<B> OptionalEvents<B> {
    fn check(&self, parts: &Parts) -> Result<(), EventsError> {
        if disabled(&self.disabled, parts).contains("t3") {
            return Err(EventsError::new(-32000, "No valid MCP session"));
        }
        Ok(())
    }
}

impl<B: EventsBackend> EventsBackend for OptionalEvents<B> {
    fn list<'a>(
        &'a self,
        request: &'a Parts,
    ) -> BoxFuture<'a, Result<Vec<EventDescriptor>, EventsError>> {
        Box::pin(async move {
            self.check(request)?;
            self.backend.list(request).await
        })
    }

    fn subscribe<'a>(
        &'a self,
        request: &'a Parts,
        params: SubscribeParams,
    ) -> BoxFuture<'a, Result<Subscription, EventsError>> {
        Box::pin(async move {
            self.check(request)?;
            self.backend.subscribe(request, params).await
        })
    }

    fn unsubscribe<'a>(
        &'a self,
        request: &'a Parts,
        params: UnsubscribeParams,
    ) -> BoxFuture<'a, Result<(), EventsError>> {
        Box::pin(async move {
            self.check(request)?;
            self.backend.unsubscribe(request, params).await
        })
    }
}

/// Adds what rmcp requires of a sessionless request and clients leave out: the
/// headers that repeat the body, and the metadata that repeats the headers.
fn complete(headers: &mut HeaderMap, mut message: Value) -> Value {
    headers.insert(
        header::ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    let mut fill = |name: HeaderName, value: Option<&str>| {
        if !headers.contains_key(&name)
            && let Some(value) = value.and_then(|value| HeaderValue::from_str(value).ok())
        {
            headers.insert(name, value);
        }
    };
    let params = &message["params"];
    let name = params["name"].as_str().or(params["uri"].as_str());
    fill(
        HeaderName::from_static("mcp-method"),
        message["method"].as_str(),
    );
    fill(HeaderName::from_static("mcp-name"), name);

    let asked = params["_meta"][META_VERSION].as_str();
    fill(VERSION, asked.or(Some(PROTOCOL_VERSION)));
    if asked.is_none() {
        headers.insert(VERSION, HeaderValue::from_static(PROTOCOL_VERSION));
    }
    if message["params"].is_null() {
        message["params"] = json!({});
    }
    if let Some(params) = message["params"].as_object_mut() {
        let meta = params.entry("_meta").or_insert_with(|| json!({}));
        if let Some(meta) = meta.as_object_mut() {
            meta.entry(META_VERSION)
                .or_insert_with(|| json!(PROTOCOL_VERSION));
            meta.entry(META_CAPABILITIES).or_insert_with(|| json!({}));
        }
    }
    message
}

fn session_id(headers: &HeaderMap) -> Option<String> {
    let id = headers.get(SESSION_ID)?.to_str().ok()?;
    (!id.is_empty()).then(|| id.to_owned())
}

/// Enough of a session ID to follow it through the log, and no more.
fn prefix(id: &str) -> String {
    id.chars().take(8).collect()
}

fn is_initialize(message: &Value) -> bool {
    message["method"] == "initialize" && !message["id"].is_null()
}

fn starts_session(message: &Value) -> bool {
    match message {
        Value::Array(messages) => messages.iter().any(is_initialize),
        message => is_initialize(message),
    }
}

fn is_event_stream(response: &Response) -> bool {
    let kind = response.headers().get(header::CONTENT_TYPE);
    kind.is_some_and(|kind| kind.as_bytes().starts_with(b"text/event-stream"))
}

fn rpc_error(status: StatusCode, code: i64, message: &str) -> Response {
    let error = json!({"jsonrpc": "2.0", "error": {"code": code, "message": message}, "id": null});
    (status, Json(error)).into_response()
}

/// What a message asks for, without its arguments.
fn trace(parts: &Parts, message: &Value) -> Value {
    let mut fields = if parts.method != Method::POST {
        json!({"rpcType": "transport", "transportMethod": parts.method.as_str()})
    } else if let Value::Array(messages) = message {
        json!({
            "rpcType": "batch",
            "rpcBatchSize": messages.len(),
            "rpcMessages": messages.iter().map(trace_message).collect::<Vec<_>>(),
        })
    } else if message.is_object() {
        trace_message(message)
    } else {
        json!({"rpcType": "invalid"})
    };
    let version = parts
        .headers
        .get(VERSION)
        .and_then(|value| value.to_str().ok());
    fields["protocolVersionHeader"] = clip(&json!(version), 64);
    fields
}

fn trace_message(message: &Value) -> Value {
    let method = clip(&message["method"], 128);
    let params = &message["params"];
    let kind = match &method {
        Value::String(_) if message["id"].is_null() => "notification",
        Value::String(_) => "request",
        _ if message.get("result").or(message.get("error")).is_some() => "response",
        _ => "unknown",
    };

    let mut fields = json!({"rpcType": kind, "rpcMethod": method, "rpcId": id(&message["id"])});
    match method.as_str().unwrap_or_default() {
        "tools/call" => fields["toolName"] = clip(&params["name"], 128),
        "notifications/cancelled" => fields["relatedRpcId"] = id(&params["requestId"]),
        method if method.starts_with("resources/") => {
            let uri = params["uri"]
                .as_str()
                .map(|uri| match url::Url::parse(uri) {
                    Ok(mut uri) => {
                        let _ = uri.set_username("");
                        let _ = uri.set_password(None);
                        uri.set_query(None);
                        uri.set_fragment(None);
                        clip(&json!(uri.as_str()), 512)
                    }
                    Err(_) => json!("<invalid-uri>"),
                });
            fields["resourceUri"] = json!(uri);
        }
        _ => {}
    }
    fields
}

fn id(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        clip(value, 128)
    }
}

/// A string cut to `max` characters for the log, or null for anything else.
fn clip(value: &Value, max: usize) -> Value {
    let Some(text) = value.as_str() else {
        return Value::Null;
    };
    if text.chars().count() <= max {
        return json!(text);
    }
    let start: String = text.chars().take(max - 3).collect();
    json!(format!("{start}..."))
}

/// Keeps `held` until the response has been sent or abandoned.
pub fn hold(response: Response, held: impl Send + 'static) -> Response {
    response.map(|inner| {
        Body::new(Holding {
            inner,
            _held: Box::new(held),
        })
    })
}

struct Holding {
    inner: Body,
    _held: Box<dyn Send>,
}

impl HttpBody for Holding {
    type Data = Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, axum::Error>>> {
        Pin::new(&mut self.inner).poll_frame(context)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> SizeHint {
        self.inner.size_hint()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(uri: &str, headers: &[(&str, &str)]) -> Parts {
        let mut request = Request::builder().method("POST").uri(uri);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        request.body(()).unwrap().into_parts().0
    }

    #[test]
    fn a_request_can_only_remove_capabilities() {
        let global = BTreeSet::from(["node_repl".to_owned()]);
        let request = parts(
            "/mcp?disabled_capabilities=T3,%20x",
            &[("x-disabled-capabilities", "Sky-CUA, ")],
        );
        let disabled: Vec<_> = disabled(&global, &request).into_iter().collect();
        assert_eq!(disabled, ["node_repl", "sky-cua", "t3", "x"]);
    }

    #[test]
    fn sessionless_requests_are_completed_but_never_overruled() {
        let mut headers = HeaderMap::new();
        let bare = json!({"id": 1, "method": "tools/call", "params": {"name": "read"}});
        let message = complete(&mut headers, bare);
        assert_eq!(headers["mcp-method"], "tools/call");
        assert_eq!(headers["mcp-name"], "read");
        assert_eq!(headers[VERSION], PROTOCOL_VERSION);
        let meta = &message["params"]["_meta"];
        assert_eq!(meta[META_VERSION], PROTOCOL_VERSION);
        assert_eq!(meta[META_CAPABILITIES], json!({}));

        headers.insert("mcp-name", HeaderValue::from_static("write"));
        let full = json!({"id": 1, "method": "tools/call", "params": {
            "name": "read",
            "_meta": {META_VERSION: "2099-01-01", META_CAPABILITIES: {"sampling": {}}, "other": 1},
        }});
        let message = complete(&mut headers, full.clone());
        assert_eq!(message, full);
        assert_eq!(headers["mcp-name"], "write");
        assert_eq!(headers[VERSION], PROTOCOL_VERSION);
    }

    #[test]
    fn traces_name_the_call_without_its_arguments() {
        let request = parts("/mcp", &[]);
        let call = json!({"id": 7, "method": "tools/call", "params": {"name": "bash", "arguments": {"command": "secret"}}});
        let fields = trace(&request, &call);
        assert_eq!(
            (&fields["toolName"], &fields["rpcId"]),
            (&json!("bash"), &json!(7))
        );
        assert!(!fields.to_string().contains("secret"));

        let read = json!({"id": "a", "method": "resources/read", "params": {"uri": "https://u:p@host/x?token=secret#f"}});
        assert_eq!(trace(&request, &read)["resourceUri"], "https://host/x");
        let batch = trace(
            &request,
            &json!([{"method": "notifications/cancelled", "params": {"requestId": 7}}]),
        );
        assert_eq!(batch["rpcMessages"][0]["relatedRpcId"], 7);
        assert_eq!(batch["rpcMessages"][0]["rpcType"], "notification");
    }

    #[test]
    fn long_values_are_clipped() {
        let clipped = clip(&json!("é".repeat(80)), 64);
        assert_eq!(clipped.as_str().unwrap().chars().count(), 64);
        assert!(clipped.as_str().unwrap().ends_with("..."));
        assert_eq!(clip(&json!({"a": 1}), 64), Value::Null);
    }
}
