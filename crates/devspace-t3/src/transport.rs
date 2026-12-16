use super::*;
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::time::timeout;

const CONNECT: Duration = Duration::from_secs(15);
const PROTOCOL: &str = "2025-11-25";

pub(super) struct Session {
    endpoint: String,
    token: String,
    id: Option<String>,
    protocol: String,
    next: AtomicU64,
}

enum Fault {
    Http(u16),
    Protocol(String),
    Dropped,
    Unreachable,
}

impl From<reqwest::Error> for Fault {
    fn from(e: reqwest::Error) -> Self {
        if e.is_connect() {
            Self::Unreachable
        } else {
            Self::Dropped
        }
    }
}

type Wire<T> = std::result::Result<T, Fault>;

impl Session {
    async fn post(&self, http: &reqwest::Client, body: &Value) -> Wire<reqwest::Response> {
        let mut req = http
            .post(&self.endpoint)
            .bearer_auth(&self.token)
            .header("Accept", "application/json, text/event-stream");
        if let Some(id) = &self.id {
            req = req.header("Mcp-Session-Id", id);
        }
        if body["method"] != "initialize" {
            req = req.header("MCP-Protocol-Version", &self.protocol);
        }
        let response = req.json(body).send().await?;
        if !response.status().is_success() {
            return Err(Fault::Http(response.status().as_u16()));
        }
        Ok(response)
    }

    async fn open(http: &reqwest::Client, origin: &str, token: &str) -> Wire<Self> {
        let mut session = Self {
            endpoint: format!("{origin}/mcp"),
            token: token.to_owned(),
            id: None,
            protocol: PROTOCOL.into(),
            next: AtomicU64::new(1),
        };
        let initialize = json!({
            "jsonrpc":"2.0","id":0,"method":"initialize","params":{
                "protocolVersion":PROTOCOL,"capabilities":{},
                "clientInfo":{"name":"devspace-t3-bridge","version":env!("CARGO_PKG_VERSION")}
            }
        });
        let response = session.post(http, &initialize).await?;
        session.id = response
            .headers()
            .get("Mcp-Session-Id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let result = answer(response, 0).await?;
        session.protocol = string(&result["protocolVersion"])
            .ok_or(Fault::Dropped)?
            .to_owned();
        session
            .post(
                http,
                &json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            )
            .await?;
        Ok(session)
    }
}

async fn answer(response: reqwest::Response, id: u64) -> Wire<Value> {
    let message = if response
        .headers()
        .get("Content-Type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.starts_with("text/event-stream"))
    {
        let mut events = response.bytes_stream().eventsource();
        loop {
            let event = events
                .next()
                .await
                .ok_or(Fault::Dropped)?
                .map_err(|_| Fault::Dropped)?;
            if event.data.is_empty() {
                continue;
            }
            let value: Value = serde_json::from_str(&event.data).map_err(|_| Fault::Dropped)?;
            if value["id"] == id {
                break value;
            }
        }
    } else {
        response.json::<Value>().await?
    };
    if message["id"] != id || message["jsonrpc"] != "2.0" {
        return Err(Fault::Dropped);
    }
    if let Some(text) = message["error"]["message"].as_str() {
        return Err(Fault::Protocol(text.into()));
    }
    let mut message = message;
    if !message["result"].is_object() {
        return Err(Fault::Dropped);
    }
    Ok(message["result"].take())
}

// Dropping a gateway request future must also cancel T3's long-running wait.
struct InFlight<'a> {
    http: &'a reqwest::Client,
    session: &'a Arc<Session>,
    id: Option<u64>,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        let Some(id) = self.id else {
            return;
        };
        let session = self.session.clone();
        let http = self.http.clone();
        let notification =
            json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id}});
        tokio::spawn(async move {
            let _ = timeout(Duration::from_secs(2), session.post(&http, &notification)).await;
        });
    }
}

fn credential_error(error: anyhow::Error) -> Failure {
    if error.to_string() == UNREACHABLE {
        UNREACHABLE.into()
    } else {
        Failure::Message(format!("T3 Code credential setup failed: {error}"))
    }
}

impl Bridge {
    async fn session(&self, token: &str) -> Wire<Arc<Session>> {
        let mut current = self.0.session.lock().await;
        if let Some(session) = current.as_ref()
            && session.token == token
        {
            return Ok(session.clone());
        }
        let origin = self
            .resolve_origin()
            .await
            .map_err(|_| Fault::Unreachable)?;
        let session = timeout(CONNECT, Session::open(&self.0.http, &origin, token))
            .await
            .map_err(|_| Fault::Dropped)??;
        let session = Arc::new(session);
        *current = Some(session.clone());
        self.refresh_catalog();
        Ok(session)
    }

    async fn reachable(&self) -> bool {
        let Ok(origin) = self.resolve_origin().await else {
            return false;
        };
        !self
            .0
            .http
            .get(format!("{origin}/.well-known/oauth-protected-resource"))
            .timeout(Duration::from_secs(2))
            .send()
            .await
            .is_err_and(|e| e.is_connect())
    }
}

impl Call<'_> {
    pub(super) async fn invoke(&self, tool: &str, mut args: Value) -> Result<Value> {
        if let Some(environment) = self.host.target() {
            args["environmentId"] = json!(environment);
        }
        let safe = specs::IDEMPOTENT_READ_TOOLS.contains(&tool)
            || specs::CLIENT_REQUEST_ID_TOOLS.contains(&tool)
            || matches!(
                tool,
                "t3_project_update" | "t3_thread_configure" | "schedule_task"
            )
            || (tool == "t3_thread_transfer" && args["action"] == "status")
            || (tool == "t3_pending_request"
                && self.label == INBOX
                && matches!(args["action"].as_str(), Some("read" | "list")));
        let result = self
            .request("tools/call", json!({"name":tool,"arguments":args}), safe)
            .await?;
        if result["isError"] == true {
            return Err(Failure::Tool(result));
        }
        Ok(result)
    }

    pub(super) async fn request(&self, method: &str, params: Value, safe: bool) -> Result<Value> {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(self.sent_failure()),
            _ = self.bridge.0.shutdown.cancelled() => Err(UNREACHABLE.into()),
            result = self.retry(method, params, safe) => result,
        }
    }

    async fn retry(&self, method: &str, params: Value, safe: bool) -> Result<Value> {
        let bridge = self.bridge;
        let http = &bridge.0.http;
        let mut auth_retry = true;
        let mut session_retry = true;
        let mut send_retry = safe;
        loop {
            let token = bridge.get_token().await.map_err(credential_error)?;
            match bridge.session(&token).await {
                Err(Fault::Http(401)) => {}
                Err(_) => return Err(UNREACHABLE.into()),
                Ok(session) => {
                    let id = session.next.fetch_add(1, Ordering::Relaxed);
                    let body = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
                    let deadline = if method == "tools/list" {
                        CONNECT
                    } else {
                        Duration::from_secs(120)
                    };
                    let mut guard = InFlight {
                        session: &session,
                        http,
                        id: Some(id),
                    };
                    let result = timeout(deadline, async {
                        answer(session.post(http, &body).await?, id).await
                    })
                    .await;
                    let failure = match result {
                        Ok(result) => {
                            guard.id = None;
                            match result {
                                Ok(value) => return Ok(value),
                                Err(Fault::Protocol(message)) => {
                                    return Err(Failure::Message(format!(
                                        "T3 Code could not run {}: {message}",
                                        self.label
                                    )));
                                }
                                Err(failure) => failure,
                            }
                        }
                        Err(_) => {
                            drop(guard);
                            Fault::Dropped
                        }
                    };
                    // Retire only this session. Other in-flight requests keep their Arc.
                    let mut current = bridge.0.session.lock().await;
                    if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, &session)) {
                        *current = None;
                    }
                    drop(current);
                    match failure {
                        Fault::Http(401) => {}
                        Fault::Http(404) if session_retry => {
                            session_retry = false;
                            continue;
                        }
                        Fault::Unreachable => return Err(UNREACHABLE.into()),
                        _ if send_retry => {
                            send_retry = false;
                            continue;
                        }
                        _ if !bridge.reachable().await => return Err(UNREACHABLE.into()),
                        _ => return Err(self.sent_failure()),
                    }
                }
            }
            if !auth_retry {
                return Err("T3 Code rejected DevSpace's credential.".into());
            }
            auth_retry = false;
            bridge
                .refresh_rejected_token(&token)
                .await
                .map_err(credential_error)?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    async fn sse(body: &'static str) -> Wire<Value> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            let _ = socket.read(&mut request).await.unwrap();
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            socket.write_all(header.as_bytes()).await.unwrap();
            socket.write_all(body.as_bytes()).await.unwrap();
        });
        let response = reqwest::get(format!("http://{addr}/mcp")).await.unwrap();
        answer(response, 7).await
    }

    #[tokio::test]
    async fn sse_ignores_notifications_and_requires_a_complete_matching_response() {
        let response = sse(concat!(
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"content\":[]}}\n\n"
        ))
        .await;
        assert_eq!(response.ok(), Some(json!({"content":[]})));
        assert!(matches!(
            sse("data: {\"jsonrpc\":\"2.0\",\"id\":6,\"result\":{}}\n\n").await,
            Err(Fault::Dropped)
        ));
    }
}
