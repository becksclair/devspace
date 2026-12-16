use std::{
    net::IpAddr,
    sync::{Arc, Mutex},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use devspace_legacy_auth::{GrantStatus::*, LegacyAuth, LegacyConfig};
use mcp_kit::auth::{AuthError, TokenVerifier};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::{TempDir, tempdir};
use tower::ServiceExt;

const RESOURCE: &str = "https://service.example/mcp";
const REFRESH: &str = "client_id=saved&grant_type=refresh_token&refresh_token=first";

fn config() -> LegacyConfig {
    LegacyConfig {
        public_base_url: "https://service.example".into(),
        resource: RESOURCE.into(),
        scopes: vec!["devspace".into(), "audit".into()],
        access_ttl_seconds: 3600,
        refresh_ttl_seconds: 86400,
    }
}

fn saved(db: &Connection, kind: &str, token: &str, client: &str) {
    db.execute(
        "INSERT INTO oauth_tokens(token_hash, token_type, client_id, scopes, expires_at, resource, created_at)
         VALUES (?1, ?2, ?3, '[\"devspace\",\"audit\"]', unixepoch()+600, ?4, '2026-01-01T00:00:00.000Z')",
        params![URL_SAFE_NO_PAD.encode(Sha256::digest(token)), kind, client, RESOURCE],
    ).unwrap();
}

fn fixture() -> (TempDir, Connection, LegacyAuth) {
    let dir = tempdir().unwrap();
    let db = Connection::open(dir.path().join("devspace.sqlite")).unwrap();
    // Schema before TS added chain tracking.
    db.execute_batch(
        "
        CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_info TEXT NOT NULL,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE oauth_tokens (token_hash TEXT PRIMARY KEY, token_type TEXT NOT NULL,
            client_id TEXT NOT NULL, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL,
            resource TEXT, created_at TEXT NOT NULL);
    ",
    )
    .unwrap();
    for client in ["saved", "other"] {
        let info = json!({"client_id":client, "redirect_uris":["https://client.example/callback"],
                         "token_endpoint_auth_method":"none"});
        db.execute(
            "INSERT INTO oauth_clients VALUES (?1,?2,'','')",
            params![client, info.to_string()],
        )
        .unwrap();
    }
    saved(&db, "refresh", "first", "saved");
    saved(&db, "access", "original", "saved");
    let auth = LegacyAuth::open(dir.path(), config()).unwrap().unwrap();
    (dir, db, auth)
}

async fn call(
    router: &Router,
    method: &str,
    path: &str,
    body: &str,
    status: u16,
) -> (HeaderMap, Value) {
    let (actual, headers, body) = request(router, method, path, body).await;
    assert_eq!(actual, status);
    (headers, body)
}

async fn request(
    router: &Router,
    method: &str,
    path: &str,
    body: &str,
) -> (StatusCode, HeaderMap, Value) {
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/x-www-form-urlencoded")
        .extension("192.0.2.1".parse::<IpAddr>().unwrap())
        .body(Body::from(body.to_owned()))
        .unwrap();
    let response = router.clone().oneshot(req).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
    (
        status,
        headers,
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}

async fn refresh(router: &Router, form: &str, status: u16) -> Value {
    call(router, "POST", "/token", form, status).await.1
}

#[test]
fn fresh_and_incomplete_schemas_are_distinct() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("devspace.sqlite");
    assert!(LegacyAuth::open(dir.path(), config()).unwrap().is_none());
    assert!(!path.exists());
    let db = Connection::open(path).unwrap();
    assert!(LegacyAuth::open(dir.path(), config()).unwrap().is_none());
    db.execute("CREATE TABLE oauth_tokens(token_hash TEXT)", [])
        .unwrap();
    assert!(LegacyAuth::open(dir.path(), config()).is_err());
}

#[tokio::test]
async fn pre_chain_client_rotates_once_and_keeps_scope_and_owner() {
    let (_dir, db, auth) = fixture();
    let router = auth.routes();
    let ctx = auth.verify("original").await.unwrap();
    assert_eq!(ctx.client_id.as_deref(), Some("saved"));
    assert_eq!(ctx.audience, [RESOURCE]);
    assert!(ctx.token_id.is_none());
    assert!(auth.can_refresh_locally("original").unwrap());
    assert!(!auth.can_refresh_locally("first").unwrap());
    for (form, code) in [
        (REFRESH.replace("saved", "other"), "invalid_grant"),
        (REFRESH.replace("first", "original"), "invalid_grant"),
        (format!("{REFRESH}&scope=admin"), "invalid_scope"),
        (format!("{REFRESH}&resource={RESOURCE}x"), "invalid_grant"),
        (
            format!("{REFRESH}&resource=https://other.example/mcp"),
            "invalid_grant",
        ),
        (format!("{REFRESH}&client_id=other"), "invalid_request"),
    ] {
        assert_eq!(refresh(&router, &form, 400).await["error"], code);
    }

    let narrowed = format!("{REFRESH}&scope=devspace");
    let (a, b) = tokio::join!(
        request(&router, "POST", "/token", &narrowed),
        request(&router, "POST", "/token", &narrowed)
    );
    let ((status, _, ok), (failure, _, rejected)) = if a.0.is_success() { (a, b) } else { (b, a) };
    assert_eq!(status, 200);
    assert_eq!(failure, 400);
    assert_eq!(rejected["error"], "invalid_grant");
    assert_eq!(ok["expires_in"], 3600);
    assert_eq!(ok["scope"], "devspace");
    assert_eq!(ok["token_type"], "bearer");
    let next = ok["refresh_token"].as_str().unwrap();
    let access = ok["access_token"].as_str().unwrap();
    assert_eq!((next.len(), access.len()), (43, 43));
    let ctx = auth.verify(access).await.unwrap();
    assert_eq!(ctx.scopes, ["devspace"]);
    let chain = ctx
        .token_id
        .as_ref()
        .unwrap()
        .strip_prefix("devspace-legacy-chain:")
        .unwrap();
    assert_eq!(auth.grant_status(chain).await, Active);
    assert!(auth.verify("original").await.is_ok());
    let form = REFRESH.replace("first", next);
    assert_eq!(
        refresh(&router, &format!("{form}&scope=audit"), 400).await["error"],
        "invalid_scope"
    );
    let rotated = refresh(&router, &format!("{form}&scope="), 200).await;
    assert_eq!(
        auth.verify(rotated["access_token"].as_str().unwrap())
            .await
            .unwrap()
            .token_id,
        ctx.token_id
    );
    assert!(
        db.prepare(
            "SELECT 1 FROM oauth_tokens WHERE token_type='refresh'
        AND expires_at > unixepoch()+86000 AND chain_id=?1"
        )
        .unwrap()
        .exists([chain])
        .unwrap()
    );
}

#[tokio::test]
async fn missing_resource_requires_an_explicit_target_on_refresh() {
    let (_dir, db, auth) = fixture();
    db.execute_batch("UPDATE oauth_tokens SET resource=NULL")
        .unwrap();
    let router = auth.routes();
    let unbound = refresh(&router, REFRESH, 200).await;
    for token in ["original", unbound["access_token"].as_str().unwrap()] {
        assert!(matches!(
            auth.verify(token).await,
            Err(AuthError::InvalidToken(_))
        ));
        assert!(auth.can_refresh_locally(token).unwrap());
    }

    let form = REFRESH.replace("first", unbound["refresh_token"].as_str().unwrap());
    let bound = refresh(&router, &format!("{form}&resource={RESOURCE}"), 200).await;
    let ctx = auth
        .verify(bound["access_token"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(ctx.audience, [RESOURCE]);
}

#[tokio::test]
async fn failed_insert_rolls_back_consumption_and_partial_rotation() {
    let (_dir, db, auth) = fixture();
    db.execute_batch(
        "UPDATE oauth_tokens SET chain_id='chain';
        CREATE TRIGGER reject_refresh BEFORE INSERT ON oauth_tokens WHEN NEW.token_type='refresh'
        BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
    )
    .unwrap();
    let router = auth.routes();
    let result = refresh(&router, REFRESH, 500).await;
    assert_eq!(
        result,
        json!({"error":"server_error", "error_description":"Internal Server Error"})
    );
    assert_eq!(auth.grant_status("chain").await, Active);
    assert_eq!(
        db.query_row("SELECT count(*) FROM oauth_tokens", [], |r| r
            .get::<_, u32>(0))
            .unwrap(),
        2
    );
    db.execute_batch("DROP TRIGGER reject_refresh").unwrap();
    refresh(&router, REFRESH, 200).await;
}

#[tokio::test]
async fn revoked_and_expired_rows_and_storage_failures() {
    let (_dir, db, auth) = fixture();
    db.execute_batch("UPDATE oauth_tokens SET chain_id='chain', expires_at=1")
        .unwrap();
    let router = auth.routes();
    assert_eq!(auth.grant_status("chain").await, Inactive);
    assert!(!auth.can_refresh_locally("original").unwrap());
    assert!(matches!(
        auth.verify("original").await,
        Err(AuthError::InvalidToken(_))
    ));
    assert_eq!(
        refresh(&router, REFRESH, 400).await["error"],
        "invalid_grant"
    );
    db.execute_batch(
        "UPDATE oauth_tokens SET expires_at=unixepoch()+600 WHERE token_type='refresh'",
    )
    .unwrap();
    assert!(auth.can_refresh_locally("original").unwrap());
    db.execute_batch("UPDATE oauth_tokens SET revoked_at='revoked'")
        .unwrap();
    assert_eq!(auth.grant_status("chain").await, Inactive);
    assert_eq!(
        refresh(&router, REFRESH, 400).await["error"],
        "invalid_grant"
    );
    db.execute_batch("UPDATE oauth_tokens SET revoked_at=NULL, expires_at=unixepoch()+600, resource='https://other.example/mcp'").unwrap();
    assert!(auth.verify("original").await.is_err());
    assert_eq!(
        refresh(&router, &format!("{REFRESH}&resource={RESOURCE}"), 400).await["error"],
        "invalid_grant"
    );
    db.execute_batch("BEGIN EXCLUSIVE").unwrap();
    assert_eq!(auth.grant_status("chain").await, Unknown);
    db.execute_batch("ROLLBACK; DROP TABLE oauth_tokens")
        .unwrap();
    assert_eq!(auth.grant_status("chain").await, Unknown);
    assert!(matches!(
        auth.verify("original").await,
        Err(AuthError::Unavailable(_))
    ));
    assert!(auth.can_refresh_locally("original").is_err());
}

#[tokio::test]
async fn revoke_is_idempotent_and_notifies_only_after_commit() {
    let (dir, db, auth) = fixture();
    let router = auth.routes();
    db.execute_batch("UPDATE oauth_tokens SET chain_id='one'")
        .unwrap();
    saved(&db, "refresh", "sibling", "saved");
    saved(&db, "access", "second", "saved");
    db.execute_batch("UPDATE oauth_tokens SET chain_id='two' WHERE chain_id IS NULL")
        .unwrap();
    saved(&db, "access", "foreign", "other");
    let path = dir.path().join("devspace.sqlite");
    let seen = Arc::new(Mutex::new(Vec::new()));
    let output = seen.clone();
    auth.on_chain_revoked(Arc::new(move |chain| {
        let db = Connection::open(&path).unwrap();
        let live = db
            .prepare("SELECT 1 FROM oauth_tokens WHERE chain_id=?1 AND revoked_at IS NULL")
            .unwrap()
            .exists([chain])
            .unwrap();
        output.lock().unwrap().push((chain.to_owned(), live));
    }));
    for body in [
        "client_id=other&token=first",
        "client_id=saved&token=unknown",
        "client_id=saved&token=original&token_type_hint=refresh_token",
    ] {
        assert_eq!(
            call(&router, "POST", "/revoke", body, 200).await.1,
            json!({})
        );
    }
    assert!(auth.verify("original").await.is_err());
    assert!(auth.verify("second").await.is_ok());
    assert_eq!(auth.grant_status("one").await, Active);
    assert!(seen.lock().unwrap().is_empty());

    for _ in 0..2 {
        call(
            &router,
            "POST",
            "/revoke",
            "client_id=saved&token=first&token_type_hint=access_token",
            200,
        )
        .await;
    }
    assert_eq!(*seen.lock().unwrap(), [("one".to_owned(), false)]);
    assert_eq!(auth.grant_status("one").await, Inactive);
    assert_eq!(auth.grant_status("two").await, Active);
    assert!(auth.verify("second").await.is_err());
    assert!(auth.verify("foreign").await.is_ok());
    assert!(auth.can_refresh_locally("original").unwrap());
    call(
        &router,
        "POST",
        "/revoke",
        "client_id=saved&token=sibling",
        200,
    )
    .await;
    assert!(!auth.can_refresh_locally("original").unwrap());
}

#[tokio::test]
async fn authenticate_saved_clients_without_new_authorization() {
    let (_dir, db, auth) = fixture();
    let router = auth.routes();
    let (_, metadata) = call(
        &router,
        "GET",
        "/.well-known/oauth-authorization-server",
        "",
        200,
    )
    .await;
    assert_eq!(metadata["grant_types_supported"], json!(["refresh_token"]));
    assert!(metadata.get("registration_endpoint").is_none());
    call(&router, "POST", "/register", "", 404).await;
    call(&router, "GET", "/authorize", "", 400).await;
    let (h, result) = call(
        &router,
        "POST",
        "/token",
        "grant_type=authorization_code&client_id=saved",
        400,
    )
    .await;
    assert_eq!(result["error"], "unsupported_grant_type");
    assert_eq!(h["cache-control"], "no-store");

    db.execute_batch(
        "UPDATE oauth_clients SET client_info=json_set(client_info,
        '$.token_endpoint_auth_method','client_secret_post','$.client_secret','example',
        '$.client_secret_expires_at',1) WHERE client_id='saved'",
    )
    .unwrap();
    for (suffix, message) in [
        ("", "Client secret is required"),
        ("&client_secret=invalid", "Invalid client_secret"),
        ("&client_secret=example", "Client secret has expired"),
    ] {
        let (headers, result) = call(
            &router,
            "POST",
            "/token",
            &format!("{REFRESH}{suffix}"),
            400,
        )
        .await;
        assert_eq!(
            result,
            json!({"error":"invalid_client","error_description":message})
        );
        assert!(!headers.contains_key("cache-control"));
    }
    call(
        &router,
        "POST",
        "/revoke",
        "client_id=saved&token=first",
        400,
    )
    .await;
    db.execute_batch(
        "UPDATE oauth_clients SET client_info=json_set(client_info,
        '$.client_secret_expires_at',0) WHERE client_id='saved'",
    )
    .unwrap();
    refresh(&router, &format!("{REFRESH}&client_secret=example"), 200).await;
}

#[tokio::test]
async fn preflight_and_endpoint_limits() {
    let (_dir, _db, auth) = fixture();
    let router = auth.routes();
    for (path, limit) in [("/token", 30), ("/revoke", 50)] {
        let (h, _) = call(&router, "OPTIONS", path, "", 204).await;
        assert_eq!(h["access-control-allow-origin"], "*");
        assert!(!h.contains_key("ratelimit-limit"));
        for count in 1..=limit {
            let (h, _) = call(&router, "GET", path, "", 405).await;
            assert_eq!(h["ratelimit-remaining"], (limit - count).to_string());
        }
        let (h, body) = call(&router, "POST", path, "", 429).await;
        assert!(h.contains_key("retry-after"));
        assert_eq!(body["error"], "too_many_requests");
    }
}

// Exercise the repository's actual TS store, provider and MCP client when Node
// dependencies are installed. Rust-only builders can run the rest independently.
#[tokio::test]
#[ignore = "requires bun install --frozen-lockfile and Node"]
async fn typescript_rollback() {
    let (dir, db, auth) = fixture();
    db.execute_batch(
        "UPDATE oauth_tokens SET chain_id='shared';
        PRAGMA journal_mode=WAL;",
    )
    .unwrap();
    drop(db);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let front = mcp_kit::http::HttpConfig::new("fixture", "1")
        .unwrap()
        .with_public_base_url("https://service.example")
        .unwrap()
        .with_auth(
            mcp_kit::auth::ResourceServer::new("https://issuer.example", auth.clone())
                .with_required_scopes(["devspace"]),
        )
        .unwrap()
        .merge(auth.routes());
    let router =
        mcp_kit::http::router_with_mcp(front, axum::routing::post(|| async { StatusCode::OK }));
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let state = dir.path().to_owned();
    let status = tokio::task::spawn_blocking(move || {
        std::process::Command::new("node")
            .args(["--import", "tsx", "tests/rollback.mjs"])
            .arg(state)
            .arg(addr.to_string())
            .status()
            .unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(status.success());
    assert_eq!(auth.grant_status("shared").await, Inactive);
    assert!(!auth.can_refresh_locally("original").unwrap());
}

#[tokio::test]
async fn refresh_waits_for_a_short_write_lock() {
    let (_dir, db, auth) = fixture();
    db.execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE")
        .unwrap();
    let writer = tokio::task::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(200));
        db.execute_batch("COMMIT").unwrap();
    });
    let router = auth.routes();
    let (result, _, _) = request(&router, "POST", "/token", REFRESH).await;
    writer.await.unwrap();
    assert_eq!(result, StatusCode::OK);
}
