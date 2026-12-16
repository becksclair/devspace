//! Both subscription surfaces over a running pipeline and a real callback server.

use std::{
    collections::HashMap,
    sync::{Mutex, atomic::AtomicBool, atomic::Ordering},
};

use anyhow::bail;
use axum::{
    Json, Router,
    extract::{Form, Path, State},
    http::{HeaderMap, Request, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use mcp_kit::{
    BoxFuture,
    auth::{AuthContext, GrantStatusConfig, ResourceServer, StaticTokenVerifier},
    events::{SubscribeParams, TtlRequest, UnsubscribeParams, WebhookSecret},
};
use serde_json::json;
use tempfile::TempDir;
use tokio::sync::Notify;

use super::*;
use crate::testing::{
    Credentials, HEX_SECRET, NoPeers, WHSEC, chain, inbox, milestone, open_store, save, serve,
    static_key, until,
};

/// T3 is down, so tests feed milestones to the dispatcher directly.
struct Offline;

impl Upstream for Offline {
    fn origin(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(async { bail!("offline") })
    }

    fn token(&self) -> BoxFuture<'_, Result<String>> {
        Box::pin(async { bail!("offline") })
    }

    fn refresh<'a>(&'a self, _rejected: &'a str) -> BoxFuture<'a, Result<String>> {
        Box::pin(async { bail!("offline") })
    }
}

#[derive(Clone)]
struct Received {
    path: String,
    subscription_id: String,
    webhook_id: String,
    body: Value,
}

/// The subscriber: echoes challenges and accepts deliveries.
#[derive(Default)]
struct Callbacks {
    received: Mutex<Vec<Received>>,
    /// Paths whose challenge answer waits.
    held: Mutex<HashMap<String, Arc<Notify>>>,
}

impl Callbacks {
    fn hold(&self, path: &str) -> Arc<Notify> {
        let release = Arc::new(Notify::new());
        self.held
            .lock()
            .unwrap()
            .insert(path.into(), Arc::clone(&release));

        release
    }

    fn posts(&self, path: &str, challenges: bool) -> Vec<Received> {
        self.received
            .lock()
            .unwrap()
            .iter()
            .filter(|post| post.path == path && post.body["challenge"].is_string() == challenges)
            .cloned()
            .collect()
    }

    fn challenges(&self, path: &str) -> Vec<Received> {
        self.posts(path, true)
    }

    fn deliveries(&self, path: &str) -> Vec<Received> {
        self.posts(path, false)
    }
}

async fn callback(
    State(callbacks): State<Arc<Callbacks>>,
    Path(path): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    callbacks.received.lock().unwrap().push(Received {
        path: path.clone(),
        subscription_id: headers["x-mcp-subscription-id"].to_str().unwrap().into(),
        webhook_id: headers["webhook-id"].to_str().unwrap().into(),
        body: body.clone(),
    });
    let held = callbacks.held.lock().unwrap().get(&path).cloned();
    if let Some(held) = held {
        held.notified().await;
    }
    if path == "silent" {
        return StatusCode::OK.into_response();
    }

    Json(body).into_response()
}

/// The issuer's answers by grant id. A missing one is an outage.
type Grants = Arc<Mutex<HashMap<String, Status>>>;

#[derive(Clone)]
enum Status {
    Active(bool),
    /// Reports that it was asked and never answers.
    Silent(Arc<Notify>),
}

async fn grant_status(
    State(grants): State<Grants>,
    Form(request): Form<HashMap<String, String>>,
) -> Response {
    let status = grants.lock().unwrap().get(&request["grant_id"]).cloned();
    match status {
        Some(Status::Active(active)) => Json(json!({ "active": active })).into_response(),
        Some(Status::Silent(asked)) => {
            asked.notify_one();
            std::future::pending().await
        }
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

struct Fixture {
    directory: TempDir,
    store: Arc<EventStore>,
    runtime: EventsRuntime,
    credentials: Arc<Credentials>,
    callbacks: Arc<Callbacks>,
    origin: String,
    grants: Grants,
    issuer: String,
}

impl Fixture {
    async fn new() -> Self {
        let (directory, store) = open_store();
        let credentials = Arc::new(Credentials::default());
        let callbacks = Arc::new(Callbacks::default());
        let origin = serve(
            Router::new()
                .route("/{path}", post(callback))
                .with_state(Arc::clone(&callbacks)),
        )
        .await;
        let grants = Grants::default();
        let issuer = serve(
            Router::new()
                .route("/grants/status", post(grant_status))
                .with_state(Arc::clone(&grants)),
        )
        .await;
        let runtime = start(Arc::clone(&store), &credentials, &issuer);

        Self {
            directory,
            store,
            runtime,
            credentials,
            callbacks,
            origin,
            grants,
            issuer,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}/{path}", self.origin)
    }

    fn auth(&self, owner: &Principal) -> AuthContext {
        let mut auth = AuthContext {
            client_id: Some("client".into()),
            ..AuthContext::default()
        };
        match owner {
            Principal::StaticKey { key_id } => {
                auth.client_id = Some(format!("{STATIC_KEY_CLIENT_PREFIX}{key_id}"));
            }
            Principal::LegacyChain { chain_id } => {
                auth.token_id = Some(format!("{LEGACY_CHAIN_TOKEN_PREFIX}{chain_id}"));
            }
            Principal::Grant { grant_id, .. } => auth.grant_id = Some(grant_id.clone()),
            Principal::Unbound { .. } => {}
        }

        auth
    }

    fn parts(&self, owner: &Principal) -> http::request::Parts {
        let mut request = Request::new(()).into_parts().0;
        request.extensions.insert(self.auth(owner));

        request
    }

    async fn subscribe(
        &self,
        owner: &Principal,
        path: &str,
        ttl: TtlRequest,
    ) -> Result<mcp_kit::events::Subscription, mcp_kit::events::EventsError> {
        let parts = self.parts(owner);
        let params = subscribe_params(&self.url(path), ttl);

        self.runtime.backend().subscribe(&parts, params).await
    }

    async fn tool(&self, owner: &Principal, name: &str, args: Value) -> Value {
        self.runtime.call(name, args, owner).await
    }

    async fn subscribe_tool(&self, owner: &Principal, path: &str) -> Value {
        let args = json!({"url": self.url(path), "secret": HEX_SECRET});

        self.tool(owner, "t3_subscribe_webhook", args).await
    }

    fn settle(&self) {
        self.runtime
            .0
            .subscriptions
            .dispatcher
            .on_milestone(&milestone("thread.run_settled", "thread:a"));
    }

    fn active(&self) -> Value {
        self.runtime.health().unwrap()["t3EventsActiveSubscriptions"].clone()
    }

    async fn challenged(&self, path: &str) {
        until("the challenge", || {
            !self.callbacks.challenges(path).is_empty()
        })
        .await;
    }
}

fn start(store: Arc<EventStore>, credentials: &Arc<Credentials>, issuer: &str) -> EventsRuntime {
    let status = GrantStatusConfig::new(issuer, "https://devspace.example/mcp", "status-secret");

    EventsRuntime::assemble(
        EventsConfig {
            quiet_window: Duration::from_millis(30),
            max_coalesce: Duration::from_millis(100),
            max_subscriptions_per_principal: 2,
            ..EventsConfig::default()
        },
        store,
        "https://devspace.example",
        Authority {
            issuer: issuer.into(),
            local: Arc::clone(credentials) as Arc<dyn LocalCredentials>,
            grants: Some(GrantStatusClient::new(status).unwrap()),
        },
        Parts {
            upstream: Arc::new(Offline),
            peers: Arc::new(NoPeers),
            is_self_action: Arc::new(|_, _| false),
            reconnect_delays: RECONNECT_DELAYS,
            seams: TestSeams {
                allow_loopback_callbacks: true,
                retry_delays: Some(vec![Duration::from_millis(10); 3]),
                recheck_delays: Some([Duration::from_millis(10); 2]),
            },
        },
    )
    .unwrap()
}

fn subscribe_params(url: &str, ttl: TtlRequest) -> SubscribeParams {
    SubscribeParams {
        name: "t3.inbox_activity".into(),
        arguments: Map::new(),
        url: url.into(),
        secret: WebhookSecret::parse(WHSEC).unwrap(),
        cursor: None,
        ttl,
    }
}

fn error_text(result: &Value) -> &str {
    assert_eq!(result["isError"], true, "{result}");
    result["content"][0]["text"].as_str().unwrap()
}

#[tokio::test]
async fn a_native_subscription_is_verified_then_renewed_in_place() {
    let f = Fixture::new().await;
    let owner = chain("a");
    let first = f
        .subscribe(&owner, "hook", TtlRequest::Default)
        .await
        .unwrap();
    let challenge = &f.callbacks.challenges("hook")[0];
    assert_eq!(challenge.subscription_id, first.id);
    assert_eq!((first.cursor, first.truncated), (None, false));

    let renewed = f
        .subscribe(&owner, "hook", TtlRequest::Millis(1))
        .await
        .unwrap();
    assert_eq!(renewed.id, first.id);
    let by_tool = f.subscribe_tool(&owner, "hook").await;
    let output = &by_tool["structuredContent"];
    assert_eq!(output["created"], false);
    assert_eq!(output["subscription"]["id"], first.id.as_str());
    assert_eq!(output["subscription"]["url"], format!("{}/…", f.origin));
    assert_eq!(output["subscription"]["expires_at"], Value::Null);
    assert!(!by_tool.to_string().contains(HEX_SECRET));
    assert_eq!(f.active(), 1);

    // The same callback under another authorization is another subscription.
    let other = f
        .subscribe(&chain("b"), "hook", TtlRequest::Default)
        .await
        .unwrap();
    assert_ne!(other.id, first.id);
    assert_eq!(f.active(), 2);
}

#[tokio::test]
async fn native_lifetimes_are_bounded() {
    let f = Fixture::new().await;
    let day = 24 * 60 * 60 * 1000;
    for (ttl, expected) in [
        (TtlRequest::Default, day),
        (TtlRequest::NoExpiry, day),
        (TtlRequest::Millis(1), 60_000),
        (TtlRequest::Millis(120_000), 120_000),
        (TtlRequest::Millis(u64::MAX), 7 * day),
    ] {
        let saved = f.subscribe(&chain("a"), "hook", ttl).await.unwrap();
        let until = chrono::DateTime::parse_from_rfc3339(&saved.refresh_before.unwrap()).unwrap();
        let left = until.timestamp_millis() - chrono::Utc::now().timestamp_millis();
        assert!(
            (expected - 5000..=expected).contains(&left),
            "{ttl:?}: {left}"
        );
    }
}

#[tokio::test]
async fn overlapping_subscribes_agree_on_one_id() {
    let f = Fixture::new().await;
    let owner = chain("a");
    let release = f.callbacks.hold("hook");
    let (native, tool, ()) = tokio::join!(
        f.subscribe(&owner, "hook", TtlRequest::Default),
        async {
            f.challenged("hook").await;
            f.subscribe_tool(&owner, "hook").await
        },
        async {
            f.challenged("hook").await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            release.notify_one();
        }
    );

    let id = native.unwrap().id;
    assert_eq!(tool["structuredContent"]["subscription"]["id"], id.as_str());
    assert_eq!(f.callbacks.challenges("hook")[0].subscription_id, id);
    assert_eq!(f.active(), 1);
}

#[tokio::test]
async fn nothing_is_saved_when_authorization_ends_during_the_challenge() {
    let f = Fixture::new().await;
    for (liveness, code) in [(Liveness::Inactive, -32602), (Liveness::Unknown, -32000)] {
        let path = format!("{liveness:?}");
        let owner = chain(&path);
        let release = f.callbacks.hold(&path);
        let (native, queued, ()) = tokio::join!(
            f.subscribe(&owner, &path, TtlRequest::Default),
            async {
                f.challenged(&path).await;
                f.subscribe_tool(&owner, &path).await
            },
            async {
                f.challenged(&path).await;
                f.credentials.set(&path, liveness);
                release.notify_one();
            }
        );
        assert_eq!(native.unwrap_err().code, code);
        error_text(&queued);
    }
    assert_eq!(f.active(), 0);
}

#[tokio::test]
async fn an_unsubscribe_waits_for_the_subscribe_in_progress() {
    let f = Fixture::new().await;
    let owner = chain("a");
    let release = f.callbacks.hold("hook");
    let (native, removed, ()) = tokio::join!(
        f.subscribe(&owner, "hook", TtlRequest::Default),
        async {
            f.challenged("hook").await;
            let args = json!({"url": f.url("hook")});
            f.tool(&owner, "t3_unsubscribe_webhook", args).await
        },
        async {
            f.challenged("hook").await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            release.notify_one();
        }
    );
    assert_eq!(
        removed["structuredContent"],
        json!({"removed": 1, "ids": [native.unwrap().id]})
    );
    assert_eq!(f.active(), 0);
}

#[tokio::test]
async fn unsubscribing_an_id_spares_the_subscription_that_replaced_it() {
    let f = Fixture::new().await;
    let owner = chain("a");
    let old = f
        .subscribe(&owner, "hook", TtlRequest::Default)
        .await
        .unwrap()
        .id;
    let unsubscribe = || f.tool(&owner, "t3_unsubscribe_webhook", json!({ "id": old }));
    let release = f.callbacks.hold("hook");

    // The renewal holds the target, so the rest queue behind it in this order.
    let (_, first, replacement, late, ()) = tokio::join!(
        f.subscribe(&owner, "hook", TtlRequest::Default),
        unsubscribe(),
        f.subscribe_tool(&owner, "hook"),
        unsubscribe(),
        async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            release.notify_one();
        }
    );
    assert_eq!(
        first["structuredContent"],
        json!({"removed": 1, "ids": [old]})
    );
    assert_eq!(replacement["structuredContent"]["created"], true);
    assert_eq!(late["structuredContent"], json!({"removed": 0, "ids": []}));
    assert_eq!(f.active(), 1);
}

#[tokio::test]
async fn unsubscribing_a_url_removes_both_events_at_once() {
    let f = Fixture::new().await;
    let owner = chain("a");
    f.subscribe_tool(&owner, "hook").await;
    let mut thread = subscribe_params(&f.url("hook"), TtlRequest::Default);
    thread.name = "t3.thread_activity".into();
    thread
        .arguments
        .insert("threadIds".into(), json!(["thread:a"]));
    let parts = f.parts(&owner);
    let backend = f.runtime.backend();
    let release = f.callbacks.hold("hook");

    let order = Mutex::new(Vec::new());
    let (_, removed, _, ()) = tokio::join!(
        backend.subscribe(&parts, thread),
        async {
            let args = json!({"url": f.url("hook")});
            let removed = f.tool(&owner, "t3_unsubscribe_webhook", args).await;
            order.lock().unwrap().push("unsubscribed");
            removed
        },
        async {
            f.subscribe_tool(&owner, "hook").await;
            order.lock().unwrap().push("subscribed again");
        },
        async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            release.notify_one();
        }
    );
    assert_eq!(removed["structuredContent"]["removed"], 2);
    assert_eq!(*order.lock().unwrap(), ["unsubscribed", "subscribed again"]);
    assert_eq!(f.active(), 1);
}

#[tokio::test]
async fn refused_native_requests_send_nothing_to_the_callback() {
    let f = Fixture::new().await;
    let parts = f.parts(&chain("a"));
    let refused = async |change: fn(&mut SubscribeParams)| {
        let mut params = subscribe_params(&f.url("hook"), TtlRequest::Default);
        change(&mut params);
        f.runtime
            .backend()
            .subscribe(&parts, params)
            .await
            .unwrap_err()
    };
    for (change, message) in [
        (
            (|params| params.name = "t3.other".into()) as fn(&mut SubscribeParams),
            "Unsupported event: t3.other",
        ),
        (
            |params| params.name = "t3.thread_activity".into(),
            "threadIds",
        ),
        (
            |params| _ = params.arguments.insert("threadIds".into(), json!(["t"])),
            "does not accept the argument threadIds",
        ),
        (
            |params| _ = params.arguments.insert("projectIds".into(), json!([])),
            "non-empty array",
        ),
        (
            |params| params.url = "https://10.0.0.8/hook".into(),
            "public address",
        ),
        (
            |params| params.url = "https://devspace.example/hook".into(),
            "",
        ),
    ] {
        let error = refused(change).await;
        assert_eq!(error.code, -32602);
        assert!(error.message.contains(message), "{}", error.message);
    }

    let unbound = Principal::Unbound {
        client_id: "client".into(),
    };
    let error = f.subscribe(&unbound, "hook", TtlRequest::Default).await;
    assert!(error.unwrap_err().message.contains("Reconnect DevSpace"));
    assert!(error_text(&f.subscribe_tool(&unbound, "hook").await).contains("Reconnect DevSpace"));
    let anonymous = Request::new(()).into_parts().0;
    let params = subscribe_params(&f.url("hook"), TtlRequest::Default);
    assert!(
        f.runtime
            .backend()
            .subscribe(&anonymous, params)
            .await
            .is_err()
    );
    assert!(f.callbacks.received.lock().unwrap().is_empty());

    let silent = f
        .subscribe(&chain("a"), "silent", TtlRequest::Default)
        .await;
    assert_eq!(silent.unwrap_err().code, -32044);
    assert_eq!(f.active(), 0);
}

#[tokio::test]
async fn the_limit_is_shared_by_both_surfaces() {
    let f = Fixture::new().await;
    let owner = static_key("k");
    f.subscribe(&owner, "one", TtlRequest::Default)
        .await
        .unwrap();
    assert_eq!(
        f.subscribe_tool(&owner, "two").await["isError"],
        Value::Null
    );

    let native = f.subscribe(&owner, "three", TtlRequest::Default).await;
    assert_eq!(native.unwrap_err().code, -32000);
    let tool = f.subscribe_tool(&owner, "three").await;
    assert!(error_text(&tool).contains("already have 2 active"));
    f.subscribe(&owner, "one", TtlRequest::Default)
        .await
        .unwrap();
}

#[tokio::test]
async fn tool_arguments_are_checked() {
    let f = Fixture::new().await;
    let owner = chain("a");
    let url = f.url("hook");
    for (tool, args, message) in [
        ("t3_subscribe_webhook", json!({}), "url"),
        ("t3_subscribe_webhook", json!({"url": url}), "secret"),
        (
            "t3_subscribe_webhook",
            json!({"url": url, "secret": HEX_SECRET, "ttl_ms": 59_999}),
            "ttl_ms",
        ),
        (
            "t3_subscribe_webhook",
            json!({"url": url, "secret": HEX_SECRET, "project_ids": []}),
            "project_ids",
        ),
        (
            "t3_subscribe_webhook",
            json!({"url": url, "secret": HEX_SECRET, "project_ids": ["p"], "thread_ids": ["t"]}),
            "not both",
        ),
        (
            "t3_subscribe_webhook",
            json!({"url": url, "secret": "short"}),
            "32 to 128",
        ),
        (
            "t3_subscribe_webhook",
            json!({"url": "https://10.0.0.8/", "secret": HEX_SECRET}),
            "public address",
        ),
        ("t3_unsubscribe_webhook", json!({}), "exactly one"),
        (
            "t3_unsubscribe_webhook",
            json!({"id": "a", "url": url}),
            "exactly one",
        ),
        ("t3_other", json!({}), "not found"),
    ] {
        let result = f.tool(&owner, tool, args).await;
        assert!(error_text(&result).contains(message), "{result}");
    }
    assert_eq!(f.active(), 0);
    let names: Vec<_> = f
        .runtime
        .tool_definitions()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(names, WEBHOOK_TOOL_NAMES);
}

#[tokio::test]
async fn owners_see_and_remove_only_their_own() {
    let f = Fixture::new().await;
    let id = f
        .subscribe(&chain("a"), "hook", TtlRequest::Default)
        .await
        .unwrap()
        .id;
    for other in [chain("b"), static_key("a")] {
        let listed = f.tool(&other, "t3_list_webhooks", json!({})).await;
        assert_eq!(listed["structuredContent"], json!({"webhooks": []}));
        for args in [json!({"id": id}), json!({"url": f.url("hook")})] {
            let removed = f.tool(&other, "t3_unsubscribe_webhook", args).await;
            assert_eq!(
                removed["structuredContent"],
                json!({"removed": 0, "ids": []})
            );
        }
        let params = UnsubscribeParams {
            name: "t3.inbox_activity".into(),
            arguments: Map::new(),
            url: f.url("hook"),
        };
        f.runtime
            .backend()
            .unsubscribe(&f.parts(&other), params)
            .await
            .unwrap();
    }
    assert_eq!(f.active(), 1);

    let removed = f
        .tool(&chain("a"), "t3_unsubscribe_webhook", json!({"id": id}))
        .await;
    assert_eq!(
        removed["structuredContent"],
        json!({"removed": 1, "ids": [id]})
    );
}

#[tokio::test]
async fn a_revoked_chain_loses_its_subscriptions_and_pending_wakes() {
    let f = Fixture::new().await;
    f.subscribe_tool(&chain("a"), "revoked").await;
    f.subscribe_tool(&static_key("a"), "kept").await;
    f.settle();
    assert_eq!(f.runtime.cancel_legacy_chain("a").unwrap(), 1);
    assert_eq!(f.runtime.cancel_legacy_chain("a").unwrap(), 0);

    until("the kept delivery", || {
        !f.callbacks.deliveries("kept").is_empty()
    })
    .await;
    assert!(f.callbacks.deliveries("revoked").is_empty());
    assert_eq!(f.active(), 1);
}

#[tokio::test]
async fn a_grant_delivers_waits_out_an_outage_and_stops_when_revoked() {
    let f = Fixture::new().await;
    let owner = Principal::Grant {
        issuer: f.issuer.clone(),
        grant_id: "g".into(),
    };
    let status = |active: Option<bool>| {
        let mut grants = f.grants.lock().unwrap();
        match active {
            Some(active) => _ = grants.insert("g".into(), Status::Active(active)),
            None => _ = grants.remove("g"),
        }
    };
    let unconfirmed = f.subscribe(&owner, "hook", TtlRequest::Default).await;
    assert_eq!(unconfirmed.unwrap_err().code, -32000);

    status(Some(true));
    let id = f
        .subscribe(&owner, "hook", TtlRequest::Default)
        .await
        .unwrap()
        .id;
    f.settle();
    until("the first delivery", || {
        f.callbacks.deliveries("hook").len() == 1
    })
    .await;
    assert_eq!(f.callbacks.deliveries("hook")[0].subscription_id, id);

    status(None);
    f.settle();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(f.callbacks.deliveries("hook").len(), 1);
    assert_eq!(f.active(), 1);
    status(Some(true));
    until("the delayed delivery", || {
        f.callbacks.deliveries("hook").len() == 2
    })
    .await;

    status(Some(false));
    f.settle();
    until("the removal", || f.active() == 0).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(f.callbacks.deliveries("hook").len(), 2);
    assert!(f.credentials.checks.lock().unwrap().is_empty());
}

#[tokio::test]
async fn subscriptions_survive_a_restart() {
    let f = Fixture::new().await;
    f.subscribe_tool(&chain("a"), "hook").await;
    f.runtime.close().await;
    f.settle();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(f.callbacks.deliveries("hook").is_empty(), "closed");

    let store = Arc::new(EventStore::open(f.directory.path()).unwrap());
    let runtime = start(store, &f.credentials, &f.issuer);
    let wake = milestone("thread.run_settled", "thread:a");
    runtime.0.subscriptions.dispatcher.on_milestone(&wake);
    until("a delivery after the restart", || {
        f.callbacks.deliveries("hook").len() == 1
    })
    .await;
    runtime.close().await;
}

/// One grant with a subscription whose wake is held because the issuer does not answer.
struct Outage {
    f: Fixture,
    owner: Principal,
    id: String,
}

impl Outage {
    async fn new() -> Self {
        let f = Fixture::new().await;
        let owner = Principal::Grant {
            issuer: f.issuer.clone(),
            grant_id: "g".into(),
        };
        let outage = Self {
            id: String::new(),
            f,
            owner,
        };
        outage.answer(Some(true));
        let saved = outage
            .f
            .subscribe(&outage.owner, "hook", TtlRequest::Default)
            .await
            .unwrap();
        outage.answer(None);
        outage.f.settle();
        until("the held wake", || outage.held().is_some()).await;

        Self {
            id: saved.id,
            ..outage
        }
    }

    fn answer(&self, active: Option<bool>) {
        let mut grants = self.f.grants.lock().unwrap();
        match active {
            Some(active) => _ = grants.insert("g".into(), Status::Active(active)),
            None => _ = grants.remove("g"),
        }
    }

    fn database(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.f.directory.path().join("devspace.sqlite")).unwrap()
    }

    fn held(&self) -> Option<String> {
        self.database()
            .query_row("select held_wake from t3_grant_webhooks", [], |row| {
                row.get(0)
            })
            .unwrap_or_default()
    }

    /// Starts again on the same files, or on the copy a crash would have left in `directory`.
    fn restart(&mut self, directory: &std::path::Path) {
        self.f.store = Arc::new(EventStore::open(directory).unwrap());
        self.f.runtime = start(
            Arc::clone(&self.f.store),
            &self.f.credentials,
            &self.f.issuer,
        );
    }

    async fn close_and_restart(&mut self) {
        self.f.runtime.close().await;
        let directory = self.f.directory.path().to_owned();
        self.restart(&directory);
    }

    fn deliveries(&self) -> Vec<Received> {
        self.f.callbacks.deliveries("hook")
    }

    async fn delivers(&self, count: usize) -> Vec<Received> {
        until("the held deliveries", || self.deliveries().len() >= count).await;
        self.settled().await;
        assert_eq!(self.deliveries().len(), count);

        self.deliveries()
    }

    /// Longer than the windows, rechecks and retries of these tests.
    async fn settled(&self) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

#[tokio::test]
async fn wakes_held_by_an_outage_survive_restarts_and_arrive_once() {
    let mut o = Outage::new().await;
    o.f.settle();
    o.f.settle();
    o.close_and_restart().await;
    o.f.settle();
    o.settled().await;
    o.close_and_restart().await;
    o.settled().await;
    assert!(o.deliveries().is_empty());

    o.answer(Some(true));
    let posts = o.delivers(2).await;
    let counts: Vec<_> = posts
        .iter()
        .map(|post| &post.body["data"]["count"])
        .collect();
    assert_eq!(counts, [1, 3]);
    assert!(posts.iter().all(|post| post.subscription_id == o.id));
    assert_eq!(o.held(), None);

    o.close_and_restart().await;
    o.delivers(2).await;
}

#[tokio::test]
async fn a_crash_keeps_the_held_wake() {
    let mut o = Outage::new().await;
    let copy = TempDir::new().unwrap();
    let file = copy.path().join("devspace.sqlite");
    o.database()
        .execute("vacuum into ?1", [file.to_str().unwrap()])
        .unwrap();
    o.f.runtime.0.subscriptions.dispatcher.cancel(&o.id);
    o.restart(copy.path());
    o.answer(Some(true));
    o.delivers(1).await;
}

#[tokio::test]
async fn a_held_wake_is_dropped_with_its_authorization() {
    let mut o = Outage::new().await;
    o.close_and_restart().await;
    o.answer(Some(false));
    until("the removal", || o.f.active() == 0).await;
    o.close_and_restart().await;
    o.answer(Some(true));
    o.settled().await;
    assert!(o.deliveries().is_empty());
}

#[tokio::test]
async fn a_held_wake_is_dropped_with_its_subscription() {
    // Unsubscribing does not need the issuer.
    for restart_first in [true, false] {
        let mut o = Outage::new().await;
        if restart_first {
            o.close_and_restart().await;
        }
        let args = json!({ "id": o.id });
        o.f.tool(&o.owner, "t3_unsubscribe_webhook", args).await;
        o.close_and_restart().await;
        o.answer(Some(true));
        let again =
            o.f.subscribe(&o.owner, "hook", TtlRequest::Default)
                .await
                .unwrap();
        assert_ne!(again.id, o.id);
        o.settled().await;
        assert!(o.deliveries().is_empty());
    }
}

#[tokio::test]
async fn a_held_wake_does_not_outlive_the_subscriptions_expiry() {
    for renew in [false, true] {
        let mut o = Outage::new().await;
        o.f.runtime.close().await;
        o.database()
            .execute("update t3_grant_webhooks set expires_at_ms = 1", [])
            .unwrap();
        if renew {
            // Subscribing again after the expiry keeps the id but starts over.
            let mut new = inbox(o.owner.clone(), &o.f.url("hook"));
            new.expires_at_ms = Some(i64::MAX);
            assert_eq!(save(&o.f.store, &new, 2).id, o.id);
        }
        let directory = o.f.directory.path().to_owned();
        o.restart(&directory);
        o.answer(Some(true));
        o.settled().await;
        assert!(o.deliveries().is_empty());
        assert_eq!(o.f.active(), u64::from(renew));
    }
}

#[tokio::test]
async fn a_renewal_keeps_the_held_wake() {
    let mut o = Outage::new().await;
    let mut renewed = inbox(o.owner.clone(), &o.f.url("hook"));
    renewed.expires_at_ms = Some(i64::MAX);
    assert_eq!(save(&o.f.store, &renewed, 0).id, o.id);
    o.close_and_restart().await;
    o.answer(Some(true));
    o.delivers(1).await;
}

#[tokio::test]
async fn a_held_wake_the_owner_already_read_is_not_sent() {
    use devspace_t3::EventStore as _;

    let mut o = Outage::new().await;
    o.f.runtime.close().await;
    let now_ms = chrono::Utc::now().timestamp_millis();
    let cursor = devspace_t3::InboxCursor {
        cursor_ms: now_ms,
        reported_keys: Vec::new(),
    };
    let key = o.owner.key();
    o.f.store
        .save_inbox_cursor(&key, "webhook", cursor, now_ms, false)
        .unwrap();
    let directory = o.f.directory.path().to_owned();
    o.restart(&directory);
    o.answer(Some(true));
    until("the settled wake", || o.held().is_none()).await;
    o.settled().await;
    assert!(o.deliveries().is_empty());
}

/// Whether the callback processed an interrupted POST is unknowable, so it is sent again under the
/// same `webhook-id`, which lets the callback drop the repeat.
#[tokio::test]
async fn a_post_interrupted_by_a_restart_repeats_its_webhook_id() {
    let mut o = Outage::new().await;
    o.f.callbacks.hold("hook");
    o.answer(Some(true));
    until("the first attempt", || o.deliveries().len() == 1).await;
    o.f.runtime.close().await;
    o.f.callbacks.held.lock().unwrap().clear();
    let directory = o.f.directory.path().to_owned();
    o.restart(&directory);

    let posts = o.delivers(2).await;
    assert_eq!(posts[0].webhook_id, posts[1].webhook_id);
    assert_eq!(posts[0].body["data"], posts[1].body["data"]);
}

#[tokio::test]
async fn a_later_held_wake_also_repeats_its_webhook_id() {
    let mut o = Outage::new().await;
    o.f.settle();
    let release = o.f.callbacks.hold("hook");
    o.answer(Some(true));
    until("the first wake", || o.deliveries().len() == 1).await;
    release.notify_one();
    until("the second wake", || o.deliveries().len() == 2).await;
    o.f.runtime.close().await;
    o.f.callbacks.held.lock().unwrap().clear();
    let directory = o.f.directory.path().to_owned();
    o.restart(&directory);

    let posts = o.delivers(3).await;
    assert_ne!(posts[0].webhook_id, posts[1].webhook_id);
    assert_eq!(posts[1].webhook_id, posts[2].webhook_id);
}

#[tokio::test]
async fn a_restart_during_the_first_check_keeps_the_wake() {
    let mut o = Outage::new().await;
    o.answer(Some(true));
    o.delivers(1).await;
    until("the settled wake", || o.held().is_none()).await;

    let asked = Arc::new(Notify::new());
    let silent = Status::Silent(Arc::clone(&asked));
    o.f.grants.lock().unwrap().insert("g".into(), silent);
    o.f.settle();
    asked.notified().await;
    assert_eq!(o.held(), None);
    o.answer(None);
    o.close_and_restart().await;
    assert!(o.held().is_some());
    o.answer(Some(true));
    o.delivers(2).await;
}

struct Handler;

impl rmcp::ServerHandler for Handler {}

/// The kit's HTTP route hands this backend the caller it authenticated.
#[tokio::test]
async fn the_kit_route_reaches_the_backend() {
    static SEEN: AtomicBool = AtomicBool::new(false);
    let f = Fixture::new().await;
    let url = "https://hooks.example/stored";
    save(&f.store, &inbox(chain("a"), url), 0);

    let mut auth = f.auth(&chain("a"));
    auth.subject = "owner".into();
    let verifier = StaticTokenVerifier::new().with_token("token", auth);
    let config = mcp_kit::http::HttpConfig::new("events", "1.0.0")
        .unwrap()
        .with_public_base_url("https://devspace.example")
        .unwrap()
        .with_auth(ResourceServer::new("https://issuer.example", verifier))
        .unwrap()
        .with_events(f.runtime.backend())
        .unwrap();
    let router = mcp_kit::http::router(config, || {
        SEEN.store(true, Ordering::Relaxed);
        Ok(Handler)
    });
    let origin = serve(router).await;
    let call = async |method: &str, params: Value| -> Value {
        let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        let text = reqwest::Client::new()
            .post(format!("{origin}/mcp"))
            .bearer_auth("token")
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .header("mcp-protocol-version", mcp_kit::events::PROTOCOL_VERSION)
            .header("mcp-method", method)
            .header("mcp-name", params["name"].as_str().unwrap_or_default())
            .body(body.to_string())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();

        serde_json::from_str(&text).unwrap()
    };

    let listed = call("events/list", json!({})).await;
    let expected: Value = serde_json::from_str(include_str!("events.json")).unwrap();
    assert_eq!(listed["result"]["events"], expected);

    let refused = call(
        "events/subscribe",
        json!({
            "name": "t3.inbox_activity",
            "delivery": {"mode": "webhook", "url": "https://10.0.0.8/hook", "secret": WHSEC},
        }),
    )
    .await;
    assert_eq!(refused["error"]["code"], -32602);

    assert_eq!(f.active(), 1);
    let removed = call(
        "events/unsubscribe",
        json!({"name": "t3.inbox_activity", "delivery": {"mode": "webhook", "url": url}}),
    )
    .await;
    assert_eq!(removed["result"], json!({"resultType": "complete"}));
    assert_eq!(f.active(), 0);
    assert!(!SEEN.load(Ordering::Relaxed), "events never reach rmcp");
}
