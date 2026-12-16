//! Moves threads between machines, as T3 Code's app does.
//!
//! Over MCP an agent can only ask its user for a move. Starting one takes a session of the app's
//! own API on the machine that the thread leaves. That T3 then does all the work, and it starts no
//! second move unless the first one failed.
use super::*;
use fleet::{Access, Host, hosted_link};
use futures_util::{SinkExt, StreamExt};
use reqwest::{StatusCode, header};
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::{
    Message,
    handshake::{client::generate_key, derive_accept_key},
    protocol::Role,
};

const CONNECT: Duration = Duration::from_secs(15);
/// How long a call waits for a move. T3 carries on without it.
const WAIT: Duration = Duration::from_secs(40);

enum Fault {
    /// T3 answered that it will not, and why.
    Refused {
        reason: String,
        message: String,
    },
    Dropped,
}

/// T3's app API: Effect RPC as JSON over a WebSocket.
struct App {
    socket: WebSocketStream<reqwest::Upgraded>,
    requests: u64,
}

impl App {
    async fn open(http: &reqwest::Client, origin: &str, token: &str) -> anyhow::Result<Self> {
        let key = generate_key();
        let response = http
            .get(format!("{origin}/ws?orchestrationProtocol=2"))
            .bearer_auth(token)
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, &key)
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("it did not answer"))?;
        match response.status() {
            StatusCode::SWITCHING_PROTOCOLS => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                anyhow::bail!("it refused DevSpace's session, which may have expired")
            }
            StatusCode::UPGRADE_REQUIRED => {
                anyhow::bail!("its version needs a newer DevSpace")
            }
            status => anyhow::bail!("it answered HTTP {}", status.as_u16()),
        }
        let accepted = response.headers().get(header::SEC_WEBSOCKET_ACCEPT);
        anyhow::ensure!(
            accepted.is_some_and(|value| value == derive_accept_key(key.as_bytes()).as_str()),
            "it did not open a WebSocket"
        );
        let stream = response.upgrade().await?;

        Ok(Self {
            socket: WebSocketStream::from_raw_socket(stream, Role::Client, None).await,
            requests: 0,
        })
    }

    async fn request(&mut self, method: &str, payload: Value) -> std::result::Result<Value, Fault> {
        self.requests += 1;
        let id = self.requests.to_string();
        let request = json!({"_tag":"Request","id":id,"tag":method,"payload":payload,"headers":[]});
        self.socket
            .send(Message::text(request.to_string()))
            .await
            .map_err(|_| Fault::Dropped)?;

        while let Some(Ok(message)) = self.socket.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            let replies = match serde_json::from_str(&text) {
                Ok(Value::Array(replies)) => replies,
                Ok(reply) => vec![reply],
                Err(_) => continue,
            };
            let exit = replies
                .into_iter()
                .find(|reply| reply["_tag"] == "Exit" && reply["requestId"] == id.as_str());
            if let Some(mut exit) = exit {
                return outcome(exit["exit"].take());
            }
        }

        Err(Fault::Dropped)
    }

    /// The thread's move, if it has one.
    async fn state(&mut self, thread: &str) -> Option<Value> {
        let family = self.request("orchestration.getThreadFamily", json!({"threadId":thread}));
        let family = timeout(CONNECT, family).await.ok()?.ok()?;

        records(&family["threads"])
            .find(|row| row["id"] == thread)
            .map(|row| row["handoff"].clone())
            .filter(Value::is_object)
    }
}

fn outcome(mut exit: Value) -> std::result::Result<Value, Fault> {
    if exit["_tag"] == "Success" {
        return Ok(exit["value"].take());
    }
    // A T3 that shuts down ends the call without an error of its own, and goes on with the move later.
    let Some(error) = records(&exit["cause"])
        .map(|cause| &cause["error"])
        .find(|error| error.is_object())
    else {
        return Err(Fault::Dropped);
    };
    let text = |field: &str, default: &str| string(&error[field]).unwrap_or(default).to_owned();

    Err(Fault::Refused {
        reason: text("reason", "failed"),
        message: text("message", "T3 Code could not move the thread."),
    })
}

/// The session a linked machine's owner issued for DevSpace.
async fn stored(access: &Access) -> anyhow::Result<String> {
    use anyhow::Context;
    use std::os::unix::fs::PermissionsExt;

    let path = &access.token_file;
    let meta = tokio::fs::metadata(path)
        .await
        .with_context(|| format!("{} cannot be read", path.display()))?;
    anyhow::ensure!(
        meta.permissions().mode() & 0o077 == 0,
        "{} must be readable only by its owner (mode 0600)",
        path.display()
    );
    let token = tokio::fs::read_to_string(path)
        .await
        .with_context(|| format!("{} cannot be read", path.display()))?;

    Ok(token.trim().to_owned())
}

impl<'a> Call<'a> {
    pub(super) async fn move_thread(
        &self,
        args: Value,
        machines: &[&'a Host],
        from: Option<&'a Host>,
    ) -> Result<Value> {
        let to = string(&args["toEnvironmentId"])
            .ok_or("toEnvironmentId is required: the machine to move the thread to.")?;
        let to = self.named(machines, to).await?;
        let thread = string(&args["threadId"]).ok_or(MISSING_THREAD)?.to_owned();

        let query = json!({"threadId":thread,"limit":1,"maxCharsPerItem":1});
        let first = from.unwrap_or(machines[0]);
        let from = match self.at(first).data("t3_thread_read", query).await {
            Ok(_) => first,
            Err(Failure::Tool(answer)) if from.is_none() && fleet::not_found(&answer) => {
                self.locate(&args, &machines[1..], answer).await?
            }
            Err(failure) => return Err(failure),
        };
        if std::ptr::eq(from, to) {
            return Err(Failure::Message(format!(
                "This thread is on {} already, so nothing was sent. A thread that has moved goes on under a new ID.",
                to.name()
            )));
        }
        let mut payload = json!({"threadId":thread,"environmentId":to.id()});
        if let Some(project) = string(&args["projectId"]) {
            let (_, id) = self.directory(machines).await?.on(project, to)?;
            payload["projectId"] = json!(id);
        }

        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(lost(from)),
            _ = self.bridge.0.shutdown.cancelled() => Err(lost(from)),
            result = self.depart(from, to, &thread, payload) => result,
        }
    }

    async fn depart(&self, from: &Host, to: &Host, thread: &str, payload: Value) -> Result<Value> {
        let closed = |error: anyhow::Error| {
            Failure::Message(format!(
                "DevSpace could not use T3 Code's app API on {}: {error}. Nothing was moved.",
                from.name()
            ))
        };
        // A session of this machine ends with `_session`.
        let (origin, token, _session) = match from.access() {
            Some(Some(access)) => {
                let token = stored(access).await.map_err(closed)?;

                (access.url.clone(), token, None)
            }
            Some(None) => {
                return Err(Failure::Message(format!(
                    "DevSpace may not move threads away from {}, so nothing was sent. That takes a `session` for it in t3.environments.",
                    from.name()
                )));
            }
            None => {
                let origin = self.bridge.resolve_origin().await.map_err(closed)?;
                let session = self.bridge.app_session().await.map_err(closed)?;

                (origin, session.token.clone(), Some(session))
            }
        };
        let connect = || async {
            timeout(CONNECT, App::open(&self.bridge.0.http, &origin, &token))
                .await
                .unwrap_or_else(|_| Err(anyhow::anyhow!("it did not answer in time")))
        };

        let mut app = connect().await.map_err(closed)?;
        let earlier = app.state(thread).await;
        if let Some(state) = earlier.as_ref().filter(|state| state["state"] != "failed") {
            return report(from, thread, to, state, None);
        }

        let started = timeout(WAIT, app.request("threadHandoff.start", payload)).await;
        let state = match &started {
            Ok(Ok(state)) => Some(state.clone()),
            Ok(Err(Fault::Dropped)) => match connect().await {
                Ok(mut app) => app.state(thread).await,
                Err(_) => None,
            },
            _ => app.state(thread).await,
        };
        match (started, state) {
            (_, Some(state)) if state["state"] != "failed" => {
                report(from, thread, to, &state, earlier.as_ref())
            }
            // What is left of an earlier attempt says nothing about this one.
            (_, Some(state))
                if earlier.is_none_or(|earlier| earlier["handoffId"] != state["handoffId"]) =>
            {
                Err(Failure::Message(format!(
                    "The move failed, and the thread stays on {}: {}",
                    from.name(),
                    string(&state["lastError"]).unwrap_or("T3 Code gave no reason.")
                )))
            }
            (Ok(Err(Fault::Refused { reason, message })), _) => {
                let hint = if reason == "project_required" {
                    format!(" Pass projectId: a project on {}.", to.name())
                } else {
                    String::new()
                };

                Err(Failure::Message(format!("{message}{hint}")))
            }
            _ => Err(lost(from)),
        }
    }
}

fn lost(from: &Host) -> Failure {
    Failure::Message(format!(
        "The connection to T3 Code on {} ended first, so the move may or may not have started. Repeat the call: a move that started is not started again, and the answer says where the thread is.",
        from.name()
    ))
}

/// What the move's state means for the caller.
///
/// `failed` is an attempt before this one, which a caller that follows a move has not heard of.
fn report(
    from: &Host,
    thread: &str,
    to: &Host,
    handoff: &Value,
    failed: Option<&Value>,
) -> Result<Value> {
    let mut source = json!({"threadId":thread});
    from.stamp(&mut source);

    let (state, next) = match handoff["state"].as_str() {
        Some("departed") => (
            "moved",
            "The thread goes on in `to`, where its agent continued by itself. The copy in `from` only reads.",
        ),
        Some("departing") => (
            "moving",
            "T3 is still moving the thread. Repeat the call to see when it is there.",
        ),
        _ => (
            "waiting",
            "The thread moves when its running turn ends. A message sent to it before then keeps it where it is.",
        ),
    };
    let there = handoff["environmentId"].as_str().unwrap_or_default();
    if to.id().is_none_or(|id| !id.eq_ignore_ascii_case(there)) {
        return Err(Failure::Message(format!(
            "This call changed nothing, because the thread already has a move to {}: {state}.",
            string(&handoff["label"]).unwrap_or(there)
        )));
    }
    let mut target = json!({});
    if let Some(id) = string(&handoff["threadId"]) {
        target = json!({"threadId":id,"link":hosted_link(there, id)});
    }
    to.stamp(&mut target);

    let mut out = json!({"state":state,"from":source,"to":target,"next":next});
    if let Some(error) = failed.and_then(|failed| string(&failed["lastError"])) {
        out["earlierFailure"] = json!(error);
    }

    Ok(output(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_keeps_t3s_reason_and_message() {
        assert_eq!(
            outcome(json!({"_tag":"Success","value":{"state":"departed"}}))
                .ok()
                .unwrap()["state"],
            "departed"
        );
        let refused = json!({"_tag":"Failure","cause":[{"_tag":"Fail","error":{
            "_tag":"ThreadHandoffError","reason":"refused","message":"Unarchive the thread to move it."}}]});
        assert!(matches!(
            outcome(refused),
            Err(Fault::Refused { reason, message })
                if reason == "refused" && message == "Unarchive the thread to move it."
        ));
        // As when T3 shuts down, and then finishes the move at its next start.
        let interrupted = json!({"_tag":"Failure","cause":[{"_tag":"Interrupt"}]});
        assert!(matches!(outcome(interrupted), Err(Fault::Dropped)));
    }
}
