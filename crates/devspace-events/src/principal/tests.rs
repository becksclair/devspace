use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use axum::{
    Form, Router, http::HeaderMap, http::StatusCode, response::IntoResponse, routing::post,
};
use mcp_kit::auth::GrantStatusConfig;
use serde::Deserialize;

use super::*;
use crate::testing::{Credentials, chain, serve, static_key};

fn auth(client_id: &str, token_id: Option<&str>, grant_id: Option<&str>) -> AuthContext {
    AuthContext {
        client_id: Some(client_id.into()),
        token_id: token_id.map(str::to_owned),
        grant_id: grant_id.map(str::to_owned),
        ..AuthContext::default()
    }
}

#[test]
fn callers_map_to_the_keys_already_stored() {
    let key = |auth: AuthContext| Principal::from_auth(&auth, "https://issuer.example").key();

    assert_eq!(key(auth("static-key:k1", None, None)), "key:k1");
    assert_eq!(
        key(auth("client", Some("devspace-legacy-chain:c1"), None)),
        "oauth:c1"
    );
    assert_eq!(
        key(auth("client", Some("jti"), Some("g1"))),
        r#"grant:["https://issuer.example","g1"]"#
    );
    for unbound in [
        auth("client", Some("jti"), None),
        auth("static-key:", None, None),
        auth("client", Some("devspace-legacy-chain:"), None),
    ] {
        assert!(matches!(
            Principal::from_auth(&unbound, "https://issuer.example"),
            Principal::Unbound { .. }
        ));
    }
}

#[test]
fn debug_output_names_no_credential() {
    for principal in [chain("secret-id"), static_key("secret-id")] {
        assert!(!format!("{principal:?}").contains("secret-id"));
    }
}

#[derive(Deserialize)]
struct StatusRequest {
    grant_id: String,
    resource: String,
}

async fn status(headers: HeaderMap, Form(request): Form<StatusRequest>) -> impl IntoResponse {
    let allowed = headers["authorization"] == "Bearer status-secret"
        && request.resource == "https://devspace.example/mcp";
    if !allowed {
        return (StatusCode::UNAUTHORIZED, "");
    }

    match request.grant_id.as_str() {
        "active" => (StatusCode::OK, r#"{"active":true}"#),
        "inactive" => (StatusCode::OK, r#"{"active":false}"#),
        "malformed" => (StatusCode::OK, r#"{"active":"false"}"#),
        "missing" => (StatusCode::NOT_FOUND, r#"{"active":false}"#),
        "slow" => std::future::pending().await,
        _ => (StatusCode::INTERNAL_SERVER_ERROR, r#"{"active":false}"#),
    }
}

/// Only an explicit answer decides. Everything else keeps the subscription.
#[tokio::test]
async fn a_grant_ends_only_on_an_explicit_answer() {
    let issuer = serve(Router::new().route("/grants/status", post(status))).await;
    let client = |secret: &str| {
        let config = GrantStatusConfig::new(&issuer, "https://devspace.example/mcp", secret)
            .with_timeout(Duration::from_millis(200));
        GrantStatusClient::new(config).unwrap()
    };
    let credentials = Arc::new(Credentials::default());
    let authority = |secret: &str| Authority {
        issuer: issuer.clone(),
        local: Arc::clone(&credentials) as Arc<dyn LocalCredentials>,
        grants: Some(client(secret)),
    };
    let grant = |issuer: &str, id: &str| Principal::Grant {
        issuer: issuer.into(),
        grant_id: id.into(),
    };

    let valid = authority("status-secret");
    for (id, liveness) in [
        ("active", Liveness::Active),
        ("inactive", Liveness::Inactive),
        ("malformed", Liveness::Unknown),
        ("missing", Liveness::Unknown),
        ("broken", Liveness::Unknown),
        ("slow", Liveness::Unknown),
    ] {
        assert_eq!(valid.check(&grant(&issuer, id)).await, liveness, "{id}");
    }

    let wrong_secret = authority("rotated");
    let other = grant("https://other.example", "inactive");
    assert_eq!(
        wrong_secret.check(&grant(&issuer, "inactive")).await,
        Liveness::Unknown
    );
    assert_eq!(valid.check(&other).await, Liveness::Unknown);
    assert!(credentials.checks.lock().unwrap().is_empty());
}

/// The issuer would call these ids inactive, which must not matter.
#[tokio::test]
async fn legacy_chains_never_reach_the_issuer() {
    let asked = Arc::new(AtomicBool::new(false));
    let seen = Arc::clone(&asked);
    let answer = async move || {
        seen.store(true, Ordering::Relaxed);
        r#"{"active":false}"#
    };
    let issuer = serve(Router::new().route("/grants/status", post(answer))).await;
    let config = GrantStatusConfig::new(&issuer, "https://devspace.example/mcp", "status-secret");
    let credentials = Arc::new(Credentials::default());
    credentials.set("dead", Liveness::Inactive);
    let authority = Authority {
        issuer,
        local: Arc::clone(&credentials) as Arc<dyn LocalCredentials>,
        grants: Some(GrantStatusClient::new(config).unwrap()),
    };

    assert_eq!(authority.check(&chain("live")).await, Liveness::Active);
    assert_eq!(authority.check(&chain("dead")).await, Liveness::Inactive);
    assert_eq!(authority.check(&static_key("live")).await, Liveness::Active);
    assert_eq!(
        *credentials.checks.lock().unwrap(),
        ["live", "dead", "live"]
    );
    assert!(!asked.load(Ordering::Relaxed));
}
