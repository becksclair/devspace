use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use devspace_executor::{Config, Executor, PROTOCOL_MAJOR, TOOL_CONTRACT_HASH, validate};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs,
    net::{IpAddr, Ipv4Addr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::{
    net::{TcpListener, lookup_host},
    sync::watch,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const LIMIT: usize = 1024 * 1024;
/// How long a stopping node waits for its connections, which a stalled caller
/// could keep open.
const CONNECTION_LIMIT: Duration = Duration::from_secs(1);
/// How long cancelled calls then get to end their commands.
const STOP_LIMIT: Duration = Duration::from_secs(1);
type Shared = Arc<Node>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Role {
    role: Option<String>,
    host: Option<String>,
    port: Option<Value>,
    machine_id: String,
    node_token_env: String,
}

struct Node {
    machine: String,
    epoch: String,
    token: String,
    executor: Executor,
    operations: Mutex<HashMap<String, Operation>>,
    shutdown: CancellationToken,
}

fn private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => v == Ipv4Addr::LOCALHOST || matches!(v.octets(), [100, 64..=127, _, _]),
        IpAddr::V6(v) => v.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

pub async fn serve(path: &str) -> Result<()> {
    devspace_executor::protect_process()?;
    let raw: Value = serde_json::from_slice(&fs::read(path)?)?;
    let role: Role = serde_json::from_value(raw.clone())?;
    ensure!(
        role.role.as_deref().unwrap_or("node") == "node" && !role.machine_id.trim().is_empty(),
        "Expected a node role and machineId"
    );
    let host = role.host.as_deref().unwrap_or("127.0.0.1").trim();
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let port = role
        .port
        .as_ref()
        .map(devspace_executor::positive_integer)
        .transpose()?
        .unwrap_or(7676);
    let port = u16::try_from(port).context("Invalid node port")?;
    ensure!(
        host.parse::<IpAddr>().is_ok_and(private) || host.to_ascii_lowercase().ends_with(".ts.net"),
        "Node host must be 127.0.0.1 or a Tailnet address"
    );
    let address = lookup_host((host, port))
        .await?
        .find(|a| private(a.ip()))
        .context("Host did not resolve to a private node address")?;
    let token = env::var(role.node_token_env.trim())
        .context("Missing node token")?
        .trim()
        .to_owned();
    ensure!(!token.is_empty(), "Missing node token");
    let config = Config::from_machine(&raw, &[])?;
    let socket = TcpListener::bind(address).await?;
    let shutdown = CancellationToken::new();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let executor = Executor::new(config)?;
    let node = Arc::new(Node {
        machine: role.machine_id.trim().to_lowercase(),
        token,
        epoch: Uuid::new_v4().to_string(),
        executor: executor.clone(),
        operations: Mutex::default(),
        shutdown: shutdown.clone(),
    });
    let app = Router::new()
        .route("/internal/v1/hello", get(hello))
        .route("/internal/v1/call", post(call))
        .route("/internal/v1/cancel", post(cancel))
        .layer(DefaultBodyLimit::max(LIMIT))
        .layer(middleware::from_fn_with_state(node.clone(), authenticate))
        .with_state(node);
    let closing = shutdown.clone();
    let server = axum::serve(socket, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = term.recv() => {},
                _ = tokio::signal::ctrl_c() => {},
            }
            shutdown.cancel();
        })
        .into_future();
    tokio::select! {
        served = server => served?,
        () = async {
            closing.cancelled().await;
            tokio::time::sleep(CONNECTION_LIMIT).await;
        } => {}
    }
    // A resumable call can outlive its connection.
    executor.stop(STOP_LIMIT).await;
    Ok(())
}

async fn authenticate(State(node): State<Shared>, req: Request, next: Next) -> Response {
    let provided = req
        .headers()
        .get("x-devspace-node-token")
        .map(|v| v.as_bytes())
        .unwrap_or_default();
    if !bool::from(node.token.as_bytes().ct_eq(provided)) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":{"code":"unauthorized","message":"Unauthorized"}})),
        )
            .into_response();
    }
    next.run(req).await
}

async fn hello(State(node): State<Shared>) -> Json<Value> {
    let source = option_env!("DEVSPACE_SOURCE_COMMIT")
        .map(str::to_owned)
        .or_else(|| env::var("DEVSPACE_SOURCE_COMMIT").ok())
        .unwrap_or_else(|| "unknown".into());
    Json(
        json!({"protocolMajor":PROTOCOL_MAJOR,"machineId":node.machine,"packageVersion":env!("CARGO_PKG_VERSION"),
        "fileTransferVersion":devspace_executor::TRANSFER_VERSION,"sourceCommit":source,"toolContractHash":TOOL_CONTRACT_HASH,"resumableCalls":true,"nodeInstanceId":node.epoch}),
    )
}

#[derive(Clone)]
struct Outcome(StatusCode, Bytes);
impl IntoResponse for Outcome {
    fn into_response(self) -> Response {
        (self.0, [(header::CONTENT_TYPE, "application/json")], self.1).into_response()
    }
}
fn fail(code: u16, kind: &str, message: &str) -> Outcome {
    let message = message.chars().take(1024).collect::<String>();
    Outcome(
        StatusCode::from_u16(code).unwrap(),
        json!({"ok":false,"error":{"code":kind,"message":message}})
            .to_string()
            .into(),
    )
}
fn ok(body: Value) -> Outcome {
    let bytes = body.to_string();
    if bytes.len() > LIMIT {
        return fail(
            500,
            "response_too_large",
            "Executor response exceeds the configured limit",
        );
    }
    Outcome(StatusCode::OK, bytes.into())
}

struct Operation {
    fingerprint: [u8; 32],
    state: Phase,
}

enum Phase {
    Running {
        signal: CancellationToken,
        rx: watch::Receiver<Option<Outcome>>,
    },
    Finished {
        at: Instant,
        result: Option<Outcome>,
    },
}

// Discard large response bodies before their reservations. A caller that
// lost the response must never repeat an expired operation during reattach.
fn prune(ops: &mut HashMap<String, Operation>, now: Instant) {
    let mut completed = vec![];
    ops.retain(|key, op| {
        if let Phase::Finished { at, result } = &mut op.state {
            let age = now.duration_since(*at);
            if age >= Duration::from_secs(600) {
                return false;
            }
            if age >= Duration::from_secs(60) {
                *result = None;
            } else if result.is_some() {
                completed.push((*at, key.clone()));
            }
        }
        true
    });
    if completed.len() > 128 {
        completed.sort_unstable();
        for (_, key) in &completed[..completed.len() - 128] {
            if let Phase::Finished { result, .. } = &mut ops.get_mut(key).unwrap().state {
                *result = None;
            }
        }
    }
}

fn envelope<'a>(node: &Node, body: &'a Value) -> Result<&'a str, Outcome> {
    if body["protocolMajor"] != PROTOCOL_MAJOR || body["toolContractHash"] != TOOL_CONTRACT_HASH {
        return Err(fail(
            400,
            "protocol_mismatch",
            "Protocol or tool contract mismatch",
        ));
    }
    if body["machineId"] != node.machine {
        return Err(fail(409, "identity_mismatch", "Machine identity mismatch"));
    }
    body["requestId"]
        .as_str()
        .filter(|s| (1..=128).contains(&s.encode_utf16().count()))
        .ok_or_else(|| fail(400, "invalid_request", "Invalid requestId"))
}
fn epoch_mismatch() -> Outcome {
    fail(
        409,
        "operation_epoch_mismatch",
        "Remote node instance changed while the operation result was uncertain",
    )
}

async fn cancel(State(node): State<Shared>, Json(body): Json<Value>) -> Result<Outcome, Outcome> {
    let request = envelope(&node, &body)?;
    if body["nodeInstanceId"] != node.epoch {
        return Err(epoch_mismatch());
    }
    let mut ops = node.operations.lock().unwrap();
    prune(&mut ops, Instant::now());
    let op = ops
        .get(request)
        .ok_or_else(|| fail(404, "unknown_operation", "Unknown remote operation"))?;
    let state = if let Phase::Running { signal, .. } = &op.state {
        signal.cancel();
        "cancelling"
    } else {
        "completed"
    };
    Ok(ok(json!({"ok":true,"state":state})))
}

async fn execute(
    node: &Node,
    tool: &str,
    args: Value,
    id: &str,
    signal: CancellationToken,
) -> Outcome {
    match node.executor.execute(tool, args, id, signal).await {
        Ok(result) => ok(json!({"ok":true,"machineId":node.machine,"result":result})),
        Err(e) => fail(500, "executor_error", &e.to_string()),
    }
}

async fn call(State(node): State<Shared>, Json(mut body): Json<Value>) -> Result<Outcome, Outcome> {
    let id = envelope(&node, &body)?.to_owned();
    let tool = body["tool"]
        .as_str()
        .filter(|s| {
            devspace_executor::TOOL_NAMES.contains(s)
                || devspace_executor::TRANSFER_TOOLS.contains(s)
        })
        .ok_or_else(|| fail(400, "invalid_request", "Invalid call envelope"))?
        .to_owned();
    if body.get("resumable").is_some_and(|v| !v.is_boolean()) {
        return Err(fail(400, "invalid_request", "Invalid resumable call flag"));
    }
    let args = validate(&tool, body["arguments"].take())
        .map_err(|_| fail(400, "invalid_arguments", "Invalid tool arguments"))?;
    if body["resumable"] != true {
        return Ok(execute(&node, &tool, args, &id, node.shutdown.child_token()).await);
    }
    if body["nodeInstanceId"] != node.epoch {
        return Err(epoch_mismatch());
    }
    let fingerprint: [u8; 32] = Sha256::digest(serde_json::to_vec(&(&tool, &args)).unwrap()).into();
    let mut rx =
        {
            let mut ops = node.operations.lock().unwrap();
            prune(&mut ops, Instant::now());
            if let Some(op) = ops.get(&id) {
                if op.fingerprint != fingerprint {
                    return Err(fail(
                        409,
                        "request_id_conflict",
                        "requestId is already bound to different tool arguments",
                    ));
                }
                match &op.state {
                    Phase::Running { rx, .. } => rx.clone(),
                    Phase::Finished { result, .. } => return result.clone().ok_or_else(|| {
                        fail(
                            410,
                            "operation_result_expired",
                            "Remote operation already ran but its replayable result has expired",
                        )
                    }),
                }
            } else {
                if ops
                    .values()
                    .filter(|o| matches!(o.state, Phase::Running { .. }))
                    .count()
                    >= 64
                {
                    return Err(fail(
                        503,
                        "operation_capacity",
                        "Remote operation capacity is temporarily exhausted",
                    ));
                }
                let (tx, rx) = watch::channel(None);
                let signal = node.shutdown.child_token();
                ops.insert(
                    id.clone(),
                    Operation {
                        fingerprint,
                        state: Phase::Running {
                            signal: signal.clone(),
                            rx: rx.clone(),
                        },
                    },
                );
                // Only explicit cancellation stops a resumable call. A disconnected
                // transport may be replaced by another waiter for this same ID.
                let node = node.clone();
                tokio::spawn(async move {
                    let outcome = execute(&node, &tool, args, &id, signal).await;
                    let mut ops = node.operations.lock().unwrap();
                    ops.get_mut(&id).unwrap().state = Phase::Finished {
                        at: Instant::now(),
                        result: Some(outcome.clone()),
                    };
                    tx.send_replace(Some(outcome));
                });
                rx
            }
        };
    let result = rx
        .wait_for(Option::is_some)
        .await
        .map_err(|_| fail(500, "executor_error", "Operation interrupted"))?;
    Ok(result.as_ref().unwrap().clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_private_bind_addresses() {
        for ip in [
            "127.0.0.1",
            "100.64.0.1",
            "100.127.255.254",
            "fd7a:115c:a1e0::3",
        ] {
            assert!(private(ip.parse().unwrap()));
        }
        for ip in [
            "0.0.0.0",
            "100.63.0.1",
            "100.128.0.1",
            "192.0.2.1",
            "::",
            "fd7a:115c:a1e1::3",
        ] {
            assert!(!private(ip.parse().unwrap()));
        }
    }
    #[test]
    fn expire_replies_before_reservations() {
        let start = Instant::now();
        let mut ops = HashMap::new();
        for i in 0..129 {
            ops.insert(
                i.to_string(),
                Operation {
                    fingerprint: [0; 32],
                    state: Phase::Finished {
                        at: start + Duration::from_millis(i),
                        result: Some(ok(json!(i))),
                    },
                },
            );
        }
        prune(&mut ops, start + Duration::from_secs(1));
        assert!(matches!(
            ops["0"].state,
            Phase::Finished { result: None, .. }
        ));
        prune(&mut ops, start + Duration::from_secs(61));
        assert_eq!(ops.len(), 129);
        assert!(
            ops.values()
                .all(|op| matches!(op.state, Phase::Finished { result: None, .. }))
        );
        prune(&mut ops, start + Duration::from_secs(601));
        assert!(ops.is_empty());
    }
}
