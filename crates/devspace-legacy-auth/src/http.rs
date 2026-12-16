use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Form, Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::any,
};
use serde_json::json;
use tokio::task::spawn_blocking;

use crate::{
    LegacyAuth,
    tokens::{self, Error, INTERNAL},
};

impl LegacyAuth {
    /// Mount only for saved clients. The gateway's default resource metadata
    /// must continue to direct new authorizations to Sky Auth.
    pub fn routes(&self) -> Router {
        Router::new()
            .route("/token", any(exchange))
            .route("/revoke", any(exchange))
            .route("/.well-known/oauth-authorization-server", any(metadata))
            .route("/authorize", any(refuse))
            .layer(middleware::from_fn_with_state(
                Limits::default(),
                rate_limit,
            ))
            .layer(middleware::from_fn(cors))
            .layer(DefaultBodyLimit::max(100 * 1024))
            .with_state(self.clone())
    }
}

fn error(status: StatusCode, Error(code, description): Error) -> Response {
    (
        status,
        Json(json!({"error": code, "error_description": description})),
    )
        .into_response()
}

fn method_error(method: &Method, allowed: &'static str) -> Response {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, allowed)],
        Json(json!({
            "error": "method_not_allowed",
            "error_description": format!("The method {method} is not allowed for this endpoint"),
        })),
    )
        .into_response()
}

async fn refuse(method: Method) -> Response {
    if !matches!(method, Method::GET | Method::POST) {
        return method_error(&method, "GET, POST");
    }
    error(
        StatusCode::BAD_REQUEST,
        Error(
            "access_denied",
            "Reconnect using the current authorization server",
        ),
    )
}

async fn metadata(State(auth): State<LegacyAuth>, method: Method) -> Response {
    if method != Method::GET {
        return method_error(&method, "GET, OPTIONS");
    }
    let origin = auth.0.issuer.origin().ascii_serialization();
    Json(json!({
        "issuer": auth.0.issuer.as_str(),
        "authorization_endpoint": format!("{origin}/authorize"),
        "response_types_supported": ["code"],
        "token_endpoint": format!("{origin}/token"),
        "token_endpoint_auth_methods_supported": ["client_secret_post", "none"],
        "grant_types_supported": ["refresh_token"],
        "scopes_supported": auth.0.config.scopes,
        "revocation_endpoint": format!("{origin}/revoke"),
        "revocation_endpoint_auth_methods_supported": ["client_secret_post", "none"],
    }))
    .into_response()
}

async fn exchange(State(auth): State<LegacyAuth>, request: Request) -> Response {
    if request.method() != Method::POST {
        return method_error(request.method(), "POST");
    }
    let revoke = request.uri().path() == "/revoke";
    let is_json = request
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"application/json"));
    let fields = if is_json {
        Json::<tokens::Request>::from_request(request, &())
            .await
            .ok()
            .map(|j| j.0)
    } else {
        Form::<tokens::Request>::from_request(request, &())
            .await
            .ok()
            .map(|f| f.0)
    };
    let Some(fields) = fields else {
        return error(
            StatusCode::BAD_REQUEST,
            Error(
                "invalid_request",
                "Expected client_id and valid request parameters",
            ),
        );
    };

    let result = spawn_blocking(move || auth.0.exchange(fields, revoke))
        .await
        .unwrap_or(Err(INTERNAL));
    let mut response = match result {
        Ok(body) => Json(body).into_response(),
        Err(e @ Error("invalid_client", _)) => return error(StatusCode::BAD_REQUEST, e),
        Err(e @ Error("server_error", _)) => error(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => error(StatusCode::BAD_REQUEST, e),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn cors(request: Request, next: Next) -> Response {
    if request.uri().path() == "/authorize" {
        return next.run(request).await;
    }
    let mut response = if request.method() == Method::OPTIONS {
        let mut response = StatusCode::NO_CONTENT.into_response();
        let headers = response.headers_mut();
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET,HEAD,PUT,PATCH,POST,DELETE"),
        );
        headers.insert(
            header::VARY,
            HeaderValue::from_static("Access-Control-Request-Headers"),
        );
        if let Some(value) = request
            .headers()
            .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        {
            headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, value.clone());
        }
        response
    } else {
        next.run(request).await
    };
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    response
}

type Limits = Arc<Mutex<HashMap<(Option<IpAddr>, &'static str), (Instant, u32)>>>;

async fn rate_limit(State(limits): State<Limits>, req: Request, next: Next) -> Response {
    let (name, limit, seconds) = match req.uri().path() {
        "/token" => ("token", 30, 60),
        "/revoke" => ("revocation", 50, 900),
        "/authorize" => ("authorization", 10, 60),
        _ => return next.run(req).await,
    };
    // Only the gateway resolves trusted proxy addresses.
    let ip = req.extensions().get::<IpAddr>().copied().or_else(|| {
        req.extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|addr| addr.ip())
    });
    let (remaining, reset) = {
        let mut limits = limits.lock().unwrap();
        let now = Instant::now();
        limits.retain(|_, (until, _)| *until > now);
        let (until, count) = limits
            .entry((ip, name))
            .or_insert((now + Duration::from_secs(seconds), 0));
        *count = count.saturating_add(1);
        (
            u32::checked_sub(limit, *count),
            (*until - now).as_millis().div_ceil(1000).max(1) as u64,
        )
    };
    let mut response = if remaining.is_none() {
        let mut response = (StatusCode::TOO_MANY_REQUESTS, Json(json!({
            "error": "too_many_requests",
            "error_description": format!("You have exceeded the rate limit for {name} requests"),
        }))).into_response();
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, reset.into());
        response
    } else {
        next.run(req).await
    };
    let headers = response.headers_mut();
    headers.insert(
        "ratelimit-policy",
        format!("{limit};w={seconds}").parse().unwrap(),
    );
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", remaining.unwrap_or_default().into());
    headers.insert("ratelimit-reset", reset.into());
    response
}
