//! Fixtures for this crate's unit tests.

use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, Once},
    time::Duration,
};

use anyhow::Result;
use mcp_kit::BoxFuture;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{sync::Notify, time::Instant};

use crate::{
    dispatcher::Clock,
    linked::Peers,
    principal::{Authority, Liveness, LocalCredentials, Principal},
    store::{EventName, EventStore, Filter, NewWebhook, Origin, Target, Webhook},
    webhook::{Delivery, PostError, Poster},
};

pub const T0: i64 = 1_800_000_000_000;
pub const ISSUER: &str = "https://issuer.example";
pub const HEX_SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
pub const WHSEC: &str = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

pub fn open_store() -> (TempDir, Arc<EventStore>) {
    let directory = TempDir::new().unwrap();
    let store = Arc::new(EventStore::open(directory.path()).unwrap());

    (directory, store)
}

pub fn chain(id: &str) -> Principal {
    Principal::LegacyChain {
        chain_id: id.into(),
    }
}

pub fn grant(id: &str) -> Principal {
    Principal::Grant {
        issuer: ISSUER.into(),
        grant_id: id.into(),
    }
}

pub fn static_key(id: &str) -> Principal {
    Principal::StaticKey { key_id: id.into() }
}

pub async fn serve(router: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await });

    format!("http://{address}")
}

/// Waits in real time for `condition`.
pub async fn until(what: &str, condition: impl Fn() -> bool) {
    for _ in 0..1000 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for {what}");
}

/// An inbox subscription made by a tool, without an expiry.
pub fn inbox(owner: Principal, url: &str) -> NewWebhook {
    NewWebhook {
        id: format!("whk_{}", uuid::Uuid::new_v4()),
        target: Target {
            owner,
            event: EventName::Inbox,
            url: url.into(),
        },
        secret: HEX_SECRET.into(),
        origin: Origin::Tool,
        filter: Filter::default(),
        expires_at_ms: None,
    }
}

pub fn thread(owner: Principal, url: &str, thread_ids: &[&str]) -> NewWebhook {
    let mut new = inbox(owner, url);
    new.target.event = EventName::Thread;
    new.filter.thread_ids = Some(thread_ids.iter().map(ToString::to_string).collect());

    new
}

pub fn save(store: &EventStore, new: &NewWebhook, now_ms: i64) -> Webhook {
    store.upsert(new, now_ms, 10).unwrap().unwrap().webhook
}

pub fn milestone(kind: &str, thread_id: &str) -> Value {
    json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "type": kind,
        "occurredAt": "2026-12-09T15:00:00.000Z",
        "projectId": "project:a",
        "threadId": thread_id,
    })
}

/// No linked machines, except that `project:copy` is a copy of `project:a`.
pub struct NoPeers;

impl Peers for NoPeers {
    fn environments(&self) -> Vec<String> {
        vec!["other".into()]
    }

    fn threads<'a>(&'a self, _: &'a str, _: i64) -> BoxFuture<'a, Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn thread<'a>(&'a self, _: &'a str, _: &'a str) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    fn same_project(&self, left: &str, right: &str) -> bool {
        (left, right) == ("project:copy", "project:a")
    }
}

/// Wall time that follows Tokio's clock, which tests pause.
pub fn clock() -> Clock {
    let start = Instant::now();

    Arc::new(move || T0 + i64::try_from(start.elapsed().as_millis()).unwrap())
}

/// Lets every timer due within `duration` run, and what it woke.
pub async fn advance(duration: Duration) {
    tokio::time::sleep(duration).await;
    for _ in 0..50 {
        tokio::task::yield_now().await;
    }
}

/// Every owner is active unless listed.
#[derive(Default)]
pub struct Credentials {
    states: Mutex<HashMap<String, Liveness>>,
    pub checks: Mutex<Vec<String>>,
}

impl Credentials {
    pub fn set(&self, id: &str, liveness: Liveness) {
        self.states.lock().unwrap().insert(id.into(), liveness);
    }

    fn check(&self, id: &str) -> BoxFuture<'static, Liveness> {
        self.checks.lock().unwrap().push(id.into());
        let state = self.states.lock().unwrap().get(id).copied();

        Box::pin(std::future::ready(state.unwrap_or(Liveness::Active)))
    }
}

impl LocalCredentials for Credentials {
    fn static_key<'a>(&'a self, key_id: &'a str) -> BoxFuture<'a, Liveness> {
        self.check(key_id)
    }

    fn legacy_chain<'a>(&'a self, chain_id: &'a str) -> BoxFuture<'a, Liveness> {
        self.check(chain_id)
    }
}

pub fn authority(credentials: &Arc<Credentials>) -> Arc<Authority> {
    Arc::new(Authority {
        issuer: ISSUER.into(),
        local: Arc::clone(credentials) as Arc<dyn LocalCredentials>,
        grants: None,
    })
}

#[derive(Clone, Debug)]
pub struct Posted {
    pub url: String,
    pub webhook_id: String,
    pub subscription_id: String,
    pub timestamp: u64,
    pub body: Value,
}

/// Records each POST and answers the queued statuses in order, then 200. `None` is a network error.
#[derive(Default)]
pub struct Receiver {
    posts: Mutex<Vec<Posted>>,
    answers: Mutex<VecDeque<Option<u16>>>,
    /// While set, answers wait for the notification.
    pub hold: Mutex<Option<Arc<Notify>>>,
}

impl Receiver {
    pub fn answer(&self, statuses: &[Option<u16>]) {
        self.answers.lock().unwrap().extend(statuses);
    }

    pub fn take(&self) -> Vec<Posted> {
        std::mem::take(&mut self.posts.lock().unwrap())
    }

    pub fn count(&self) -> usize {
        self.posts.lock().unwrap().len()
    }
}

impl Poster for Receiver {
    fn post<'a>(&'a self, delivery: Delivery<'a>) -> BoxFuture<'a, Result<u16, PostError>> {
        self.posts.lock().unwrap().push(Posted {
            url: delivery.url.into(),
            webhook_id: delivery.webhook_id.into(),
            subscription_id: delivery.subscription_id.into(),
            timestamp: delivery.timestamp,
            body: serde_json::from_str(delivery.body).unwrap(),
        });
        let answer = self
            .answers
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Some(200));
        let hold = self.hold.lock().unwrap().clone();

        Box::pin(async move {
            if let Some(hold) = hold {
                hold.notified().await;
            }

            answer.ok_or(PostError::Failed)
        })
    }
}

thread_local! {
    static LOGS: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// The log events of this test's thread since the last call. The first call starts recording, for
/// every thread: a callsite that another test reaches without a subscriber would stay disabled.
pub fn take_logs() -> Vec<Value> {
    static START: Once = Once::new();

    START.call_once(|| {
        tracing_subscriber::fmt()
            .json()
            .flatten_event(true)
            .without_time()
            .with_target(false)
            .with_writer(|| LogWriter)
            .init();
        tracing::callsite::rebuild_interest_cache();
    });

    serde_json::Deserializer::from_slice(&LOGS.take())
        .into_iter()
        .map(Result::unwrap)
        .collect()
}

struct LogWriter;

impl std::io::Write for LogWriter {
    fn write(&mut self, line: &[u8]) -> std::io::Result<usize> {
        LOGS.with_borrow_mut(|logs| logs.extend(line));

        Ok(line.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
