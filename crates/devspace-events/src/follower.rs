//! Follows T3's event streams over loopback with the bridge's credential.

use std::{
    collections::{HashMap, HashSet},
    net::IpAddr,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use devspace_t3::Bridge;
use mcp_kit::{BoxFuture, events::PROTOCOL_VERSION};
use serde_json::{Value, json};
use tokio::time::{Instant, sleep, timeout_at};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use url::{Host, Url};

use crate::{dispatcher::Clock, store::EventStore};

pub(crate) const STREAMS: [&str; 6] = [
    "thread.run_settled",
    "thread.needs_input",
    "thread.input_resolved",
    "thread.guest_request",
    "thread.guest_request_resolved",
    "pr.watch_wake",
];

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: usize = 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Access to T3's loopback origin.
pub(crate) trait Upstream: Send + Sync + 'static {
    fn origin(&self) -> BoxFuture<'_, Result<String>>;
    fn token(&self) -> BoxFuture<'_, Result<String>>;
    fn refresh<'a>(&'a self, rejected: &'a str) -> BoxFuture<'a, Result<String>>;
}

impl Upstream for Bridge {
    fn origin(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(self.resolve_origin())
    }

    fn token(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(self.get_token())
    }

    fn refresh<'a>(&'a self, rejected: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(self.refresh_rejected_token(rejected))
    }
}

/// What the follower reports, once per new milestone and once per T3 epoch with a gap.
pub(crate) enum Signal<'a> {
    Milestone(&'a Value),
    Gap,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Position {
    cursor: String,
    /// T3's hub startup time. A slow old socket can still deliver frames after another stream has
    /// connected to a newer hub.
    epoch: u64,
    seq: u64,
}

impl Position {
    fn parse(cursor: &str) -> Option<Self> {
        let (epoch, seq) = cursor.split_once('.')?;
        let base36 = !epoch.is_empty()
            && epoch
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase());
        let digits = !seq.is_empty() && seq.bytes().all(|byte| byte.is_ascii_digit());
        if !base36 || !digits {
            return None;
        }

        let epoch = u64::from_str_radix(epoch, 36).ok()?;
        let seq = seq.parse().ok()?;

        (epoch <= MAX_SAFE_INTEGER && seq <= MAX_SAFE_INTEGER).then(|| Self {
            cursor: cursor.to_owned(),
            epoch,
            seq,
        })
    }
}

#[derive(Default)]
struct State {
    positions: HashMap<&'static str, Position>,
    connected: HashSet<&'static str>,
    epoch: Option<u64>,
}

pub(crate) struct Follower {
    upstream: Arc<dyn Upstream>,
    store: Arc<EventStore>,
    signal: Box<dyn Fn(Signal<'_>) + Send + Sync>,
    clock: Clock,
    /// First and longest delay between connection attempts.
    backoff: [Duration; 2],
    http: reqwest::Client,
    state: Mutex<State>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

impl Follower {
    /// Starts one stateless subscription per upstream event, each resuming from its stored cursor.
    pub fn start(
        upstream: Arc<dyn Upstream>,
        store: Arc<EventStore>,
        clock: Clock,
        backoff: [Duration; 2],
        signal: impl Fn(Signal<'_>) + Send + Sync + 'static,
    ) -> Result<Arc<Self>> {
        let mut state = State::default();
        for stream in STREAMS {
            let cursor = store.upstream_cursor(stream)?;
            if let Some(position) = cursor.as_deref().and_then(Position::parse) {
                state.epoch = state.epoch.max(Some(position.epoch));
                state.positions.insert(stream, position);
            }
        }

        let follower = Arc::new(Self {
            upstream,
            store,
            signal: Box::new(signal),
            clock,
            backoff,
            http: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            state: Mutex::new(state),
            shutdown: CancellationToken::new(),
            tasks: TaskTracker::new(),
        });
        for stream in STREAMS {
            let follower = Arc::clone(&follower);
            follower
                .tasks
                .clone()
                .spawn(async move { follower.follow(stream).await });
        }

        Ok(follower)
    }

    /// Streams acknowledged by the current T3 hub.
    pub fn connected_count(&self) -> usize {
        self.state().connected.len()
    }

    pub async fn stop(&self) {
        self.shutdown.cancel();
        self.tasks.close();
        self.tasks.wait().await;
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn follow(&self, stream: &'static str) {
        let [initial, longest] = self.backoff;
        let mut backoff = initial;

        loop {
            let ended = tokio::select! {
                () = self.shutdown.cancelled() => None,
                ended = self.connect(stream) => Some(ended),
            };
            if self.state().connected.remove(stream) {
                backoff = initial;
            }
            // HTTP failures, EOF and bad frames all reconnect from the last accepted position.
            match ended {
                None => return,
                Some(Ok(())) => {}
                Some(Err(error)) => tracing::debug!(stream, %error, "t3_event_stream_ended"),
            }

            tokio::select! {
                () = self.shutdown.cancelled() => return,
                () = sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(longest);
        }
    }

    async fn connect(&self, stream: &'static str) -> Result<()> {
        let mut deadline = Instant::now() + CONNECT_TIMEOUT;
        let Some(mut response) = timeout_at(deadline, self.open(stream)).await?? else {
            return Ok(());
        };

        let mut decoder = SseDecoder::default();
        while let Some(chunk) = timeout_at(deadline, response.chunk()).await?? {
            for frame in decoder.push(&chunk)? {
                deadline = Instant::now() + HEARTBEAT * 3;
                if !self.accept(stream, &serde_json::from_str(&frame)?)? {
                    return Ok(());
                }
            }
        }

        Ok(())
    }

    async fn open(&self, stream: &str) -> Result<Option<reqwest::Response>> {
        let endpoint = loopback_endpoint(&self.upstream.origin().await?)?;
        let token = self.upstream.token().await?;
        let cursor = self
            .state()
            .positions
            .get(stream)
            .map(|position| position.cursor.clone());
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "events/stream",
            "params": {
                "name": stream,
                "arguments": {},
                "cursor": cursor,
                "heartbeatMs": HEARTBEAT.as_millis() as u64,
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {
                        "extensions": { "io.modelcontextprotocol/events": {} },
                    },
                    "io.modelcontextprotocol/clientInfo": { "name": "devspace", "version": "1" },
                },
            },
        });
        let response = self
            .http
            .post(endpoint)
            .bearer_auth(&token)
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", PROTOCOL_VERSION)
            .header("mcp-method", "events/stream")
            .header("mcp-name", stream)
            .body(body.to_string())
            .send()
            .await?;

        if response.status().as_u16() == 401 {
            self.upstream.refresh(&token).await?;
            return Ok(None);
        }
        let is_sse = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.split(';').next() == Some("text/event-stream"));

        Ok((response.status().is_success() && is_sse).then_some(response))
    }

    /// Applies one frame. Returns false when the stream must reconnect.
    fn accept(&self, stream: &'static str, message: &Value) -> Result<bool> {
        let method = message["method"].as_str().unwrap_or_default();
        if !message["error"].is_null() || method == "notifications/events/terminated" {
            return Ok(false);
        }
        let params = &message["params"];
        let Some(position) = params["cursor"].as_str().and_then(Position::parse) else {
            return Ok(true);
        };

        // Held across the store write, so no other stream can move the epoch under this frame.
        let mut state = self.state();
        let active = method == "notifications/events/active";
        if Some(position.epoch) < state.epoch {
            return Ok(false);
        }
        if Some(position.epoch) > state.epoch {
            if !active {
                return Ok(true);
            }

            state.epoch = Some(position.epoch);
            state.connected.clear();
        }
        let previous = state.positions.get(stream);
        if previous.is_some_and(|last| last.epoch == position.epoch && last.seq > position.seq) {
            return Ok(true);
        }
        let moved = previous != Some(&position);

        if active {
            state.connected.insert(stream);
        }
        if !state.connected.contains(stream) {
            return Ok(true);
        }

        let now_ms = (self.clock)();
        let cursor = position.cursor.clone();
        match method {
            "notifications/events/active" if params["truncated"] == true => {
                if self.store.record_gap(stream, &cursor, now_ms)? {
                    (self.signal)(Signal::Gap);
                }
            }
            "notifications/events/active" | "notifications/events/heartbeat" => {
                if moved {
                    self.store.save_upstream_cursor(stream, &cursor, now_ms)?;
                }
            }
            "notifications/events/event" => {
                let milestone = &params["data"];
                let valid = milestone["type"] == stream
                    && milestone["id"].is_string()
                    && milestone["occurredAt"].is_string();
                if !valid {
                    return Ok(false);
                }
                if self.store.ingest(stream, &cursor, milestone, now_ms)? {
                    (self.signal)(Signal::Milestone(milestone));
                }
            }
            _ => return Ok(true),
        }
        state.positions.insert(stream, position);

        Ok(true)
    }
}

fn loopback_endpoint(origin: &str) -> Result<Url> {
    let url = Url::parse(origin)?.join("/mcp")?;
    let loopback = match url.host().context("T3 origin has no host")? {
        Host::Domain(domain) => domain == "localhost",
        Host::Ipv4(address) => IpAddr::from(address).is_loopback(),
        Host::Ipv6(address) => IpAddr::from(address).is_loopback(),
    };
    let plain = matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none();
    ensure!(
        loopback && plain,
        "T3 events require a loopback HTTP origin."
    );

    Ok(url)
}

/// Splits a byte stream into the `data` of each SSE frame.
#[derive(Default)]
struct SseDecoder {
    line: Vec<u8>,
    data: String,
}

impl SseDecoder {
    fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>> {
        let mut frames = Vec::new();
        for piece in chunk.split_inclusive(|byte| *byte == b'\n') {
            self.line.extend_from_slice(piece);
            if self.line.len() + self.data.len() > MAX_FRAME_BYTES {
                bail!("T3 SSE frame is too large.");
            }
            if self.line.last() != Some(&b'\n') {
                continue;
            }

            let line = String::from_utf8_lossy(&self.line);
            let line = line.trim_end_matches('\n');
            let line = line.strip_suffix('\r').unwrap_or(line);
            if line.is_empty() && !self.data.is_empty() {
                self.data.pop();
                frames.push(std::mem::take(&mut self.data));
            } else if let Some(value) = line.strip_prefix("data:") {
                self.data.push_str(value.strip_prefix(' ').unwrap_or(value));
                self.data.push('\n');
            }
            self.line.clear();
        }

        Ok(frames)
    }
}

#[cfg(test)]
mod tests;
