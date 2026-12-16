use axum::{
    Router,
    body::Body,
    extract::State as Extract,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use futures_util::stream;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

use super::*;
use crate::testing::{T0, milestone, open_store, serve, until};

const PR: &str = "pr.watch_wake";

#[derive(Debug, PartialEq)]
struct Opening {
    stream: String,
    cursor: Option<String>,
}

/// A T3 hub whose streams the test drives frame by frame.
#[derive(Default)]
struct Hub {
    epoch: Mutex<&'static str>,
    token: Mutex<&'static str>,
    streams: Mutex<HashMap<String, UnboundedSender<String>>>,
    openings: Mutex<Vec<Opening>>,
    rejected: Mutex<usize>,
    refreshes: Mutex<usize>,
}

impl Hub {
    fn send(&self, stream: &str, method: &str, params: &Value) {
        let message = json!({
            "jsonrpc": "2.0",
            "method": format!("notifications/events/{method}"),
            "params": params,
        });
        let frame = format!(
            "event: message\r\ndata: {{\r\ndata: {}\r\n\r\n",
            &message.to_string()[1..]
        );
        let _ = self.streams.lock().unwrap()[stream].send(frame);
    }

    fn publish(&self, stream: &str, cursor: &str, id: &str) {
        let mut data = milestone(stream, "thread:a");
        data["id"] = json!(id);
        self.send(stream, "event", &json!({"cursor": cursor, "data": data}));
    }

    fn openings(&self, stream: &str) -> Vec<Option<String>> {
        self.openings
            .lock()
            .unwrap()
            .iter()
            .filter(|opening| opening.stream == stream)
            .map(|opening| opening.cursor.clone())
            .collect()
    }

    fn disconnect(&self) {
        self.streams.lock().unwrap().clear();
    }
}

async fn open(Extract(hub): Extract<Arc<Hub>>, headers: HeaderMap, body: String) -> Response {
    let request: Value = serde_json::from_str(&body).unwrap();
    let stream = request["params"]["name"].as_str().unwrap().to_owned();
    assert_eq!(headers["mcp-method"], "events/stream");
    assert_eq!(headers["mcp-name"], stream.as_str());
    assert_eq!(headers["mcp-protocol-version"], PROTOCOL_VERSION);
    let bearer = format!("Bearer {}", hub.token.lock().unwrap());
    if headers["authorization"] != bearer.as_str() {
        *hub.rejected.lock().unwrap() += 1;
        return StatusCode::UNAUTHORIZED.into_response();
    }

    let cursor = request["params"]["cursor"].as_str().map(str::to_owned);
    let epoch = *hub.epoch.lock().unwrap();
    let truncated = cursor
        .as_ref()
        .is_some_and(|cursor| !cursor.starts_with(&format!("{epoch}.")));
    let start = match &cursor {
        Some(cursor) if !truncated => cursor.clone(),
        _ => format!("{epoch}.0"),
    };
    hub.openings.lock().unwrap().push(Opening {
        stream: stream.clone(),
        cursor,
    });
    let (sender, receiver) = unbounded_channel::<String>();
    hub.streams.lock().unwrap().insert(stream.clone(), sender);
    hub.send(
        &stream,
        "active",
        &json!({"cursor": start, "truncated": truncated}),
    );

    let frames = stream::unfold(receiver, async |mut receiver| {
        let frame = receiver.recv().await?;
        Some((Ok::<_, std::io::Error>(frame), receiver))
    });

    (
        [("content-type", "text/event-stream; charset=utf-8")],
        Body::from_stream(frames),
    )
        .into_response()
}

struct Access {
    hub: Arc<Hub>,
    origin: String,
    token: Mutex<&'static str>,
}

impl Upstream for Access {
    fn origin(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(async { Ok(self.origin.clone()) })
    }

    fn token(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(async { Ok((*self.token.lock().unwrap()).to_owned()) })
    }

    fn refresh<'a>(&'a self, rejected: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            let mut token = self.token.lock().unwrap();
            if *token == rejected {
                *token = *self.hub.token.lock().unwrap();
                *self.hub.refreshes.lock().unwrap() += 1;
            }

            Ok((*token).to_owned())
        })
    }
}

#[derive(Default)]
struct Signals {
    milestones: Mutex<Vec<String>>,
    gaps: Mutex<usize>,
}

struct Fixture {
    hub: Arc<Hub>,
    access: Arc<Access>,
    signals: Arc<Signals>,
    store: Arc<EventStore>,
    _directory: tempfile::TempDir,
}

impl Fixture {
    async fn new() -> Self {
        let hub = Arc::new(Hub {
            epoch: Mutex::new("aa"),
            token: Mutex::new("first"),
            ..Hub::default()
        });
        let router = Router::new()
            .route("/mcp", post(open))
            .with_state(Arc::clone(&hub));
        let access = Arc::new(Access {
            hub: Arc::clone(&hub),
            origin: serve(router).await,
            token: Mutex::new("first"),
        });
        let (directory, store) = open_store();

        Self {
            hub,
            access,
            signals: Arc::default(),
            store,
            _directory: directory,
        }
    }

    fn start(&self) -> Arc<Follower> {
        let signals = Arc::clone(&self.signals);

        Follower::start(
            Arc::clone(&self.access) as Arc<dyn Upstream>,
            Arc::clone(&self.store),
            Arc::new(|| T0),
            [Duration::from_millis(5), Duration::from_millis(20)],
            move |signal| match signal {
                Signal::Milestone(milestone) => {
                    let id = milestone["id"].as_str().unwrap().to_owned();
                    signals.milestones.lock().unwrap().push(id);
                }
                Signal::Gap => *signals.gaps.lock().unwrap() += 1,
            },
        )
        .unwrap()
    }

    fn seen(&self) -> Vec<String> {
        self.signals.milestones.lock().unwrap().clone()
    }

    fn gaps(&self) -> usize {
        *self.signals.gaps.lock().unwrap()
    }
}

async fn connected(follower: &Follower, count: usize) {
    until("connected streams", || follower.connected_count() == count).await;
}

#[tokio::test]
async fn resumes_from_the_last_position_without_repeats() {
    let f = Fixture::new().await;
    let follower = f.start();
    connected(&follower, 6).await;
    f.hub.publish(PR, "aa.1", "one");
    f.hub.send(PR, "heartbeat", &json!({"cursor": "aa.5"}));
    until("the first milestone", || f.seen() == ["one"]).await;
    until("the heartbeat position", || {
        f.store.upstream_cursor(PR).unwrap().as_deref() == Some("aa.5")
    })
    .await;

    f.hub.disconnect();
    until("a resumed stream", || f.hub.openings(PR).len() == 2).await;
    assert_eq!(f.hub.openings(PR), [None, Some("aa.5".into())]);
    connected(&follower, 6).await;

    follower.stop().await;
    assert_eq!(follower.connected_count(), 0);
    let follower = f.start();
    connected(&follower, 6).await;
    f.hub.publish(PR, "aa.6", "one");
    f.hub.publish(PR, "aa.7", "two");
    until("the next milestone", || f.seen() == ["one", "two"]).await;
    assert_eq!(f.hub.openings(PR).last(), Some(&Some("aa.5".into())));
    assert_eq!(f.gaps(), 0);
    follower.stop().await;
}

#[tokio::test]
async fn a_hub_restart_is_one_gap_and_stale_frames_are_ignored() {
    let f = Fixture::new().await;
    let follower = f.start();
    connected(&follower, 6).await;

    // One old connection outlives the restart.
    *f.hub.epoch.lock().unwrap() = "ab";
    f.hub
        .streams
        .lock()
        .unwrap()
        .retain(|stream, _| stream == PR);
    connected(&follower, 5).await;
    until("the gap", || f.gaps() == 1).await;
    f.hub.publish(PR, "aa.9", "stale");
    connected(&follower, 6).await;

    assert_eq!(f.gaps(), 1);
    assert!(f.seen().is_empty());
    let cursor = f.store.upstream_cursor(PR).unwrap().unwrap();
    assert!(cursor.starts_with("ab."), "{cursor}");
    follower.stop().await;
}

#[tokio::test]
async fn a_rejected_credential_is_replaced_once() {
    let f = Fixture::new().await;
    let follower = f.start();
    connected(&follower, 6).await;
    *f.hub.token.lock().unwrap() = "second";
    f.hub.disconnect();
    until("rejections", || *f.hub.rejected.lock().unwrap() >= 1).await;
    connected(&follower, 6).await;

    assert_eq!(*f.hub.refreshes.lock().unwrap(), 1);
    follower.stop().await;
}

#[tokio::test]
async fn a_malformed_milestone_reconnects_without_moving_the_cursor() {
    let f = Fixture::new().await;
    let follower = f.start();
    connected(&follower, 6).await;
    f.hub.send(
        PR,
        "event",
        &json!({"cursor": "aa.4", "data": {"type": PR, "id": 7}}),
    );
    until("a reconnect", || f.hub.openings(PR).len() == 2).await;

    assert_eq!(f.hub.openings(PR)[1].as_deref(), Some("aa.0"));
    assert!(f.seen().is_empty());
    follower.stop().await;
}

#[test]
fn the_credential_goes_only_to_loopback() {
    for origin in [
        "http://127.0.0.1:4100",
        "http://localhost:1",
        "http://[::1]:1",
    ] {
        assert_eq!(loopback_endpoint(origin).unwrap().path(), "/mcp");
    }
    for origin in [
        "http://10.0.0.1",
        "https://t3.example",
        "http://localhost.example",
        "http://user@127.0.0.1",
        "ftp://127.0.0.1",
        "t3",
    ] {
        assert!(loopback_endpoint(origin).is_err(), "{origin}");
    }
}

#[test]
fn cursors_need_a_base36_epoch_and_a_safe_sequence() {
    let position = Position::parse("zz.12").unwrap();
    assert_eq!((position.epoch, position.seq), (35 * 36 + 35, 12));
    for bad in [
        "",
        ".1",
        "a.",
        "A.1",
        "a.-1",
        "a.b",
        "a",
        "a.9007199254740992",
        "a.1.2",
    ] {
        assert_eq!(Position::parse(bad), None, "{bad}");
    }
}

#[test]
fn frames_survive_any_chunking() {
    let stream = "event: message\r\ndata: {\"a\":\r\ndata: \"✅\"}\r\n\r\n: ping\n\ndata:[1]\n\n";
    for size in [1, 2, 7, stream.len()] {
        let mut decoder = SseDecoder::default();
        let frames: Vec<_> = stream
            .as_bytes()
            .chunks(size)
            .flat_map(|chunk| decoder.push(chunk).unwrap())
            .collect();
        assert_eq!(frames, ["{\"a\":\n\"✅\"}", "[1]"]);
    }

    let mut decoder = SseDecoder::default();
    assert!(decoder.push(&vec![b'x'; MAX_FRAME_BYTES + 1]).is_err());
}
