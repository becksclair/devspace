//! Starts `devspace serve` and `devspace gateway`, and everything they share.

use std::{
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use axum::{
    Json, Router as HttpRouter,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::any,
    serve::ListenerExt,
};
use devspace_events::{EventStore, EventsConfig, EventsOptions, EventsRuntime, TestSeams};
use devspace_executor::{Executor, PROTOCOL_MAJOR, protect_process};
use devspace_legacy_auth::{LegacyAuth, LegacyConfig};
use mcp_kit::{
    auth::{JwtConfig, JwtVerifier, ResourceServer},
    http::{HttpConfig, router_with_mcp},
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{
    auth::{self, LegacyDiscovery, Local, Verifier},
    bridge::{ReplLimit, SkyCua},
    events_headers,
    executor::config_for,
    log::Log,
    mcp::{Gateway, Machines, T3},
    node_client::{NodeClient, Protocol},
    role_config::{GatewayConfig, MachineKind, env_secret},
    router::{MachineEntry, Router},
    sessions::{OptionalEvents, Sessions, hold},
    settings::{GRANT_STATUS_SECRET_FILE, Settings, Widgets, dev_profile, process_env},
    static_keys::StaticKeys,
    widget::{ASSETS_PATH, Widget, content_security_policy},
    workspace_store::WorkspaceStore,
};

/// Covers the longest shell call. It also ends event streams, which clients reopen.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// Open event streams count too, and each connected client keeps one.
const MAX_CONCURRENT_REQUESTS: usize = 1024;
/// How long a stopping server lets running calls finish before it cancels
/// them. A server killed while it stops can leave its commands running, so
/// these limits add up to seven seconds at most, with the runtime's own. The
/// macOS host allows eight.
const CALL_DRAIN: Duration = Duration::from_secs(4);
/// How long cancelled calls get to end their commands.
const CANCEL_DRAIN: Duration = Duration::from_secs(1);
/// How long their replies get to leave.
const REPLY_DRAIN: Duration = Duration::from_millis(250);
const CONNECTION_DRAIN: Duration = Duration::from_millis(750);
/// How long the bridges and push events get to close. Only a T3 sign-in that
/// is still in progress takes longer.
const CLOSE_DRAIN: Duration = Duration::from_millis(500);

/// Runs `devspace serve` until a signal stops it.
pub async fn serve_standalone() -> Result<()> {
    protect_process()?;
    run(Settings::standalone(&process_env)?, None).await
}

/// Runs `devspace gateway --config <path>` until a signal stops it.
pub async fn serve_gateway(config: &Path) -> Result<()> {
    // Before any secret is read. Without a local machine nothing else does this.
    protect_process()?;
    let role = GatewayConfig::load(config)?;
    run(Settings::gateway(&process_env, &role)?, Some(role)).await
}

async fn run(mut settings: Settings, role: Option<GatewayConfig>) -> Result<()> {
    let log = Log::new(settings.log);
    log.install();

    let listener = TcpListener::bind((settings.host.as_str(), settings.port))
        .await
        .with_context(|| format!("Unable to listen on {}:{}", settings.host, settings.port))?;
    let bound = listener.local_addr()?;
    let dev = dev_profile(&process_env);
    if dev {
        // The development verifier accepts only the address it is bound to.
        settings.public_base_url = format!("http://{bound}");
    }

    let gateway_role = role.is_some();
    let issuer = if dev {
        JwtVerifier::for_dev(&settings.issuer, bound, &settings.public_base_url)?
    } else {
        JwtVerifier::new(JwtConfig::new(&settings.issuer, settings.resource()))?
    };
    let shutdown = Shutdown::default();
    let server = assemble(settings, role, issuer, log, &shutdown).await?;

    if gateway_role {
        println!("devspace gateway listening on http://{bound}");
    } else {
        println!("devspace listening on http://{bound}/mcp");
    }
    serve(listener, server, shutdown).await
}

#[derive(Clone, Default)]
struct Shutdown {
    /// Accept no more connections.
    refuse: CancellationToken,
    /// End the open event streams.
    streams: CancellationToken,
}

struct Server {
    router: HttpRouter,
    gateway: Arc<Gateway>,
    sessions: Arc<Sessions>,
}

async fn assemble(
    settings: Settings,
    role: Option<GatewayConfig>,
    issuer: JwtVerifier,
    log: Log,
    shutdown: &Shutdown,
) -> Result<Server> {
    let widget = match settings.widgets {
        Widgets::Off => None,
        _ => {
            let folder = process_env("DEVSPACE_UI_DIR").filter(|folder| !folder.is_empty());
            Some(Widget::load(
                &settings.public_base_url,
                folder.map(PathBuf::from),
            )?)
        }
    };
    let gateway_role = role.is_some();

    let keys = Arc::new(StaticKeys::open(&settings.state_dir)?);
    keys.delete_expired()?;
    let legacy = LegacyAuth::open(
        &settings.state_dir,
        LegacyConfig {
            public_base_url: settings.public_base_url.clone(),
            resource: settings.resource(),
            scopes: settings.scopes.clone(),
            access_ttl_seconds: settings.access_ttl_seconds.try_into()?,
            refresh_ttl_seconds: settings.refresh_ttl_seconds.try_into()?,
        },
    )?;

    let local = Arc::new(Local {
        keys: keys.clone(),
        legacy: legacy.clone(),
    });
    let t3 = start_t3(&settings, local).await?;
    if let (Some(legacy), Some(events)) = (&legacy, t3.as_ref().and_then(|t3| t3.events.clone())) {
        legacy.on_chain_revoked(Arc::new(move |chain| {
            // The check before each delivery also stops a revoked grant.
            if let Err(error) = events.cancel_legacy_chain(chain) {
                tracing::warn!(%error, "t3_legacy_chain_cancel_failed");
            }
        }));
    }

    let (machines, skills) = machines(&settings, role)?;
    let gateway = Arc::new(Gateway {
        machines,
        skills: Arc::new(skills),
        widget,
        sky_cua: SkyCua::new(&settings),
        repl_limit: ReplLimit::new(settings.node_repl_max),
        t3,
        settings,
    });
    let settings = &gateway.settings;
    let sessions = Sessions::new(gateway.clone(), log, shutdown.streams.clone());

    let verifier = Verifier {
        issuer,
        keys,
        legacy: legacy.clone(),
        resource: settings.resource(),
    };
    let resource = ResourceServer::new(&settings.issuer, verifier)
        .with_required_scopes([settings.required_scope()])
        .with_scopes_supported(&settings.scopes)
        .with_resource_name("DevSpace");
    let health = gateway.clone();
    let mut http = HttpConfig::new("devspace", env!("CARGO_PKG_VERSION"))?
        .with_public_base_url(&settings.public_base_url)?
        .with_allowed_hosts(settings.allowed_hosts.iter().filter(|host| *host != "*"))
        .with_request_timeout(REQUEST_TIMEOUT)
        .with_max_concurrent_requests(MAX_CONCURRENT_REQUESTS)
        .with_health(move || {
            let gateway = health.clone();
            async move { health_response(&gateway, gateway_role).await }
        })
        .with_auth(resource)?;
    if let Some(events) = gateway.t3.as_ref().and_then(|t3| t3.events.as_ref()) {
        http = http.with_events(OptionalEvents {
            backend: events.backend(),
            disabled: settings.disabled.clone(),
        })?;
    }
    if let Some(widget) = &gateway.widget {
        http = http.merge(widget.routes());
    }
    if let Some(legacy) = &legacy {
        http = http.merge(legacy.routes());
    }

    let front = Arc::new(Front {
        any_host: settings.allowed_hosts.iter().any(|host| host == "*"),
        policy: HeaderValue::from_str(&content_security_policy(&settings.public_base_url, true))?,
        legacy: legacy.map(|legacy| LegacyDiscovery::new(legacy, settings)),
        log,
    });
    let mcp = any({
        let sessions = sessions.clone();
        move |request: Request| sessions.handle(request)
    });
    let router = router_with_mcp(http, mcp).layer(middleware::from_fn_with_state(front, at_front));

    Ok(Server {
        router,
        gateway,
        sessions,
    })
}

/// The machines that run workspace tools, and the configuration that says
/// which skills load with every session.
fn machines(
    settings: &Settings,
    role: Option<GatewayConfig>,
) -> Result<(Machines, devspace_executor::Config)> {
    let Some(role) = role else {
        let executor = Executor::new(config_for(settings, &settings.machine)?)?;
        let skills = config_for(settings, &settings.machine)?;
        return Ok((Machines::Standalone(executor), skills));
    };

    let protocol = Protocol {
        major: PROTOCOL_MAJOR,
        tool_contract_hash: devspace_executor::TOOL_CONTRACT_HASH,
    };
    let mut skills = None;
    let mut entries = Vec::new();
    for machine in role.machines {
        let target: Arc<dyn crate::ExecutionTarget> = match &machine.kind {
            MachineKind::Local(local) => {
                skills = Some(config_for(settings, local)?);
                Arc::new(Executor::new(config_for(settings, local)?)?)
            }
            MachineKind::Remote { url, token_env } => Arc::new(NodeClient::new(
                &machine.id,
                url,
                &env_secret(token_env)?,
                protocol,
            )?),
        };
        entries.push(MachineEntry {
            id: machine.id,
            display_name: machine.display_name,
            aliases: machine.aliases,
            canonical: machine.canonical,
            target,
        });
    }

    let router = Router::new(entries, WorkspaceStore::open(&settings.state_dir)?)?;
    let skills = match skills {
        Some(skills) => skills,
        None => config_for(settings, &settings.machine)?,
    };
    Ok((Machines::Routed(Box::new(router)), skills))
}

async fn start_t3(settings: &Settings, local: Arc<Local>) -> Result<Option<T3>> {
    // Read before looking at the switches, so a bad file or setting never waits
    // for someone to turn T3 on.
    let config = devspace_t3::Config::parse(&settings.t3)?;
    let events = EventsConfig::from_json(&settings.t3["events"])?;
    let grants = auth::grant_status(settings, process_env(GRANT_STATUS_SECRET_FILE))?;
    if !config.enabled || settings.disabled.contains("t3") {
        return Ok(None);
    }

    let bridge = |store| {
        let names = settings.secret_names.clone();
        devspace_t3::Bridge::new(config, &settings.state_dir, names, store)
    };
    if !events.enabled {
        return Ok(Some(T3 {
            bridge: bridge(None)?,
            events: None,
        }));
    }
    let store = Arc::new(EventStore::open(&settings.state_dir)?);
    let bridge = bridge(Some(store.clone()))?;
    let options = EventsOptions {
        config: events,
        store,
        public_base_url: settings.public_base_url.clone(),
        issuer: settings.issuer.clone(),
        bridge: bridge.clone(),
        local,
        grants,
    };
    // A development server can only be reached from this machine, and so can
    // whoever tests its callbacks.
    let seams = TestSeams {
        allow_loopback_callbacks: dev_profile(&process_env),
        ..TestSeams::default()
    };
    let events = EventsRuntime::start_with_test_seams(options, seams).await?;
    Ok(Some(T3 {
        bridge,
        events: Some(events),
    }))
}

async fn serve(listener: TcpListener, server: Server, shutdown: Shutdown) -> Result<()> {
    let Server {
        router,
        gateway,
        sessions,
    } = server;
    let signal = stop_signal()?;
    let listener = listener.tap_io(|tcp| {
        // Keeps short streamed replies from waiting for more data.
        let _ = tcp.set_nodelay(true);
    });
    let http = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown.refuse.clone().cancelled_owned());
    let http = tokio::spawn(http.into_future());

    let sweeper = tokio::spawn({
        let sessions = sessions.clone();
        let ttl = Duration::from_secs(gateway.settings.session_idle_seconds);
        let every = Duration::from_secs(gateway.settings.session_sweep_seconds);
        async move {
            loop {
                tokio::time::sleep(every).await;
                sessions.sweep(ttl).await;
            }
        }
    });

    signal.await;
    shutdown.refuse.cancel();
    if let Machines::Routed(router) = &gateway.machines {
        router.activity.close();
    }
    drain(&sessions, CALL_DRAIN).await;
    match &gateway.machines {
        Machines::Standalone(executor) => executor.stop(CANCEL_DRAIN).await,
        Machines::Routed(router) => router.stop(CANCEL_DRAIN).await,
    }
    drain(&sessions, REPLY_DRAIN).await;

    sweeper.abort();
    shutdown.streams.cancel();
    let served = tokio::time::timeout(CONNECTION_DRAIN, http).await;
    let _ = tokio::time::timeout(CLOSE_DRAIN, gateway.close()).await;
    if let Ok(served) = served {
        served??;
    }
    Ok(())
}

/// Waits up to `limit` for the running calls to end.
async fn drain(sessions: &Sessions, limit: Duration) {
    let deadline = Instant::now() + limit;
    while sessions.calls_in_progress() > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[cfg(unix)]
fn stop_signal() -> Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        tokio::select! {
            _ = interrupt.recv() => {}
            _ = terminate.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn stop_signal() -> Result<impl Future<Output = ()>> {
    Ok(async {
        let _ = tokio::signal::ctrl_c().await;
    })
}

/// The commit this binary was built from.
fn source_commit() -> String {
    let named = |commit: Option<String>| {
        commit
            .map(|commit| commit.trim().to_owned())
            .filter(|commit| !commit.is_empty())
    };
    named(process_env("DEVSPACE_SOURCE_COMMIT"))
        .or_else(|| named(option_env!("DEVSPACE_SOURCE_COMMIT").map(str::to_owned)))
        .unwrap_or_else(|| "unknown".into())
}

async fn health_response(gateway: &Gateway, gateway_role: bool) -> Response {
    let events = gateway.t3.as_ref().and_then(|t3| t3.events.as_ref());
    let events = events.map(EventsRuntime::health).transpose();
    let database = match &gateway.machines {
        Machines::Routed(router) => router.ping().is_ok(),
        Machines::Standalone(_) => true,
    };
    let (Ok(events), true) = (events, database) else {
        let role = if gateway_role {
            "gateway"
        } else {
            "standalone"
        };
        let body = Json(json!({"ok": false, "role": role}));
        return (StatusCode::SERVICE_UNAVAILABLE, body).into_response();
    };

    let mut body = if gateway_role {
        json!({
            "ok": true,
            "role": "gateway",
            "packageVersion": env!("CARGO_PKG_VERSION"),
            "sourceCommit": source_commit(),
            "protocolMajor": PROTOCOL_MAJOR,
        })
    } else {
        json!({"ok": true, "name": "devspace", "version": env!("CARGO_PKG_VERSION")})
    };
    for (key, value) in events.into_iter().flatten() {
        body[key] = value;
    }
    Json(body).into_response()
}

/// What the log says about a request, gathered before any route changes it.
#[derive(Clone, Default)]
pub struct RequestInfo {
    pub id: String,
    ip: Option<IpAddr>,
    headers: Vec<(&'static str, String)>,
}

impl RequestInfo {
    pub fn of(parts: &Parts) -> Self {
        parts.extensions.get().cloned().unwrap_or_default()
    }

    fn new(ip: Option<IpAddr>, headers: &HeaderMap) -> Self {
        let named = [
            ("host", header::HOST),
            ("userAgent", header::USER_AGENT),
            ("origin", header::ORIGIN),
            ("referer", header::REFERER),
            ("contentLength", header::CONTENT_LENGTH),
        ];
        let text = |name| headers.get(name)?.to_str().ok().map(str::to_owned);
        Self {
            id: Uuid::new_v4().to_string(),
            ip,
            headers: named
                .into_iter()
                .filter_map(|(key, name)| Some((key, text(name)?)))
                .collect(),
        }
    }

    pub fn fields(&self) -> impl Iterator<Item = (&'static str, Value)> {
        let headers = self.headers.iter();
        headers
            .map(|(key, value)| (*key, json!(value)))
            .chain([("ip", json!(self.ip))])
    }
}

struct Front {
    /// `*` in the allowed hosts.
    any_host: bool,
    policy: HeaderValue,
    legacy: Option<LegacyDiscovery>,
    log: Log,
}

/// Writes the request's log line once its response has been sent.
struct Logged {
    log: Log,
    started: Instant,
    fields: Value,
}

impl Drop for Logged {
    fn drop(&mut self) {
        let mut fields = self.fields.take();
        fields["durationMs"] = json!(self.started.elapsed().as_millis() as u64);
        self.log.info("http_request", fields);
    }
}

/// Runs before the kit's front door for every request.
async fn at_front(State(front): State<Arc<Front>>, mut request: Request, next: Next) -> Response {
    let started = Instant::now();
    let ip = auth::client_ip(front.log.settings().trust_proxy, &request);
    let info = RequestInfo::new(ip, request.headers());
    let method = request.method().to_string();
    let path = request.uri().path().to_owned();
    if let Some(ip) = ip {
        request.extensions_mut().insert(ip);
    }
    request.extensions_mut().insert(info.clone());
    if front.any_host {
        request
            .headers_mut()
            .insert(header::HOST, HeaderValue::from_static("localhost"));
    }

    let mut response = front.answer(request, next).await;
    response
        .headers_mut()
        .entry(header::CONTENT_SECURITY_POLICY)
        .or_insert_with(|| front.policy.clone());

    let settings = front.log.settings();
    if !settings.requests || (path.starts_with(ASSETS_PATH) && !settings.assets) {
        return response;
    }
    let mut fields = json!({
        "requestId": info.id,
        "method": method,
        "path": path,
        "status": response.status().as_u16(),
    });
    for (key, value) in info.fields() {
        fields[key] = value;
    }
    hold(
        response,
        Logged {
            log: front.log,
            started,
            fields,
        },
    )
}

impl Front {
    async fn answer(&self, request: Request, next: Next) -> Response {
        let Some(legacy) = &self.legacy else {
            return events_headers::run(request, next, self.log).await;
        };
        if let Some(metadata) = legacy.metadata(&request) {
            return metadata;
        }

        let token = auth::bearer(request.headers())
            .filter(|_| request.uri().path() == "/mcp")
            .map(str::to_owned);
        let response = events_headers::run(request, next, self.log).await;
        match token {
            Some(token) if response.status() == StatusCode::UNAUTHORIZED => {
                legacy.redirect(token, response).await
            }
            _ => response,
        }
    }
}
