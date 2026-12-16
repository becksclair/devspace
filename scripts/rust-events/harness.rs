//! Test-only stdin adapter that lets check.ts drive the events runtime on a TypeScript database.
//!
//! The first line configures it. Each later line is one request, answered by one line.

use std::{
    io::BufRead,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use devspace_events::{
    EventStore, EventsConfig, EventsOptions, EventsRuntime, LEGACY_CHAIN_TOKEN_PREFIX, Liveness,
    LocalCredentials, Principal, STATIC_KEY_CLIENT_PREFIX, TestSeams,
};
use devspace_t3::{Bridge, Config};
use mcp_kit::{
    BoxFuture,
    auth::{AuthContext, GrantStatusClient, GrantStatusConfig},
    events::{
        EventsBackend, EventsError, SubscribeParams, TtlRequest, UnsubscribeParams, WebhookSecret,
    },
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

/// Reads the credential tables the TypeScript server wrote, with its liveness rules.
struct Database(PathBuf);

impl Database {
    fn exists(&self, query: &str, id: &str) -> Liveness {
        let found = || -> Result<bool> {
            let connection =
                Connection::open_with_flags(&self.0, OpenFlags::SQLITE_OPEN_READ_ONLY)?;

            Ok(connection.query_row(query, [id], |row| row.get(0))?)
        };

        match found() {
            Ok(true) => Liveness::Active,
            Ok(false) => Liveness::Inactive,
            Err(_) => Liveness::Unknown,
        }
    }
}

impl LocalCredentials for Database {
    fn static_key<'a>(&'a self, key_id: &'a str) -> BoxFuture<'a, Liveness> {
        let query = "select exists (select 1 from api_keys
            where key_id = ?1 and expires_at > unixepoch())";

        Box::pin(async move { self.exists(query, key_id) })
    }

    fn legacy_chain<'a>(&'a self, chain_id: &'a str) -> BoxFuture<'a, Liveness> {
        let query = "select exists (select 1 from oauth_tokens
            where chain_id = ?1 and token_type = 'refresh' and revoked_at is null
                and expires_at >= unixepoch())";

        Box::pin(async move { self.exists(query, chain_id) })
    }
}

fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value[field]
        .as_str()
        .with_context(|| format!("{field} is missing"))
}

/// The context the gateway's verifiers would attach for `owner`, such as `{"chain": "id"}`.
fn auth(owner: &Value) -> AuthContext {
    let id = |kind: &str| owner[kind].as_str();

    AuthContext {
        client_id: Some(id("key").map_or_else(
            || "client".into(),
            |key| format!("{STATIC_KEY_CLIENT_PREFIX}{key}"),
        )),
        token_id: id("chain").map(|chain| format!("{LEGACY_CHAIN_TOKEN_PREFIX}{chain}")),
        grant_id: id("grant").map(str::to_owned),
        ..AuthContext::default()
    }
}

fn answer(result: Result<Value, EventsError>) -> Value {
    match result {
        Ok(result) => json!({ "result": result }),
        Err(error) => json!({"error": {"code": error.code, "message": error.message}}),
    }
}

async fn handle(runtime: &EventsRuntime, issuer: &str, request: &Value) -> Result<Value> {
    let auth = auth(&request["owner"]);
    let principal = Principal::from_auth(&auth, issuer);
    let (mut parts, ()) = http::Request::new(()).into_parts();
    parts.extensions.insert(auth);
    let arguments = request["arguments"]
        .as_object()
        .cloned()
        .unwrap_or_default();

    Ok(match text(request, "op")? {
        "health" => json!({ "result": runtime.health()? }),
        "cancelChain" => {
            json!({ "result": runtime.cancel_legacy_chain(text(request, "chain")?)? })
        }
        "tool" => {
            let result = runtime
                .call(
                    text(request, "name")?,
                    request["arguments"].clone(),
                    &principal,
                )
                .await;

            json!({ "result": result })
        }
        "subscribe" => {
            let params = SubscribeParams {
                name: text(request, "name")?.into(),
                arguments,
                url: text(request, "url")?.into(),
                secret: WebhookSecret::parse(text(request, "secret")?).context("bad secret")?,
                cursor: None,
                ttl: request["ttlMs"]
                    .as_u64()
                    .map_or(TtlRequest::Default, TtlRequest::Millis),
            };
            let saved = runtime.backend().subscribe(&parts, params).await;

            answer(
                saved.map(|saved| json!({"id": saved.id, "refreshBefore": saved.refresh_before})),
            )
        }
        "unsubscribe" => {
            let params = UnsubscribeParams {
                name: text(request, "name")?.into(),
                arguments,
                url: text(request, "url")?.into(),
            };

            answer(
                runtime
                    .backend()
                    .unsubscribe(&parts, params)
                    .await
                    .map(|()| json!({})),
            )
        }
        op => anyhow::bail!("unknown op {op}"),
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut lines = std::io::stdin().lock().lines();
    let setup: Value = serde_json::from_str(&lines.next().context("no setup line")??)?;
    let state_dir = Path::new(text(&setup, "stateDir")?);
    let issuer = text(&setup, "issuer")?.to_owned();

    let store = Arc::new(EventStore::open(state_dir)?);
    let bridge = Bridge::new(
        Config::parse(&setup["t3"])?,
        Path::new(text(&setup, "home")?),
        Vec::new(),
        Some(Arc::clone(&store) as Arc<dyn devspace_t3::EventStore>),
    )?;
    let status = GrantStatusConfig::new(
        &issuer,
        "https://devspace.example/mcp",
        text(&setup, "statusSecret")?,
    );
    let options = EventsOptions {
        config: EventsConfig::from_json(&setup["events"])?,
        store,
        public_base_url: "https://devspace.example".into(),
        issuer: issuer.clone(),
        bridge: bridge.clone(),
        local: Arc::new(Database(state_dir.join("devspace.sqlite"))),
        grants: Some(GrantStatusClient::new(status)?),
    };
    let seams = TestSeams {
        allow_loopback_callbacks: true,
        retry_delays: Some(vec![Duration::from_millis(50); 3]),
        recheck_delays: Some([Duration::from_millis(50); 2]),
    };
    let runtime = EventsRuntime::start_with_test_seams(options, seams).await?;
    println!("{}", json!({ "result": "ready" }));

    let mut requests = tokio::task::JoinSet::new();
    for line in lines {
        let request: Value = serde_json::from_str(&line?)?;
        let (runtime, issuer) = (runtime.clone(), issuer.clone());
        requests.spawn(async move {
            let mut reply = handle(&runtime, &issuer, &request)
                .await
                .unwrap_or_else(|error| json!({ "failure": error.to_string() }));
            reply["id"] = request["id"].clone();
            println!("{reply}");
        });
    }
    requests.join_all().await;
    runtime.close().await;
    bridge.close(false).await;

    Ok(())
}
