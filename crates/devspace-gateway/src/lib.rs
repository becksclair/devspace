//! The DevSpace gateway: one public MCP endpoint that routes workspace tools
//! to the local executor or to remote DevSpace nodes.

pub mod activity;
pub mod arguments;
mod attachment;
pub mod auth;
pub mod bridge;
pub mod catalog;
pub mod events_headers;
pub mod executor;
pub mod log;
pub mod mcp;
pub mod node_client;
pub mod phone;
pub mod results;
pub mod role_config;
pub mod router;
pub mod server;
pub mod sessions;
pub mod settings;
pub mod static_keys;
pub mod tailnet;
pub mod widget;
pub mod workspace_store;

use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

/// Why a machine could not return a tool result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TargetError {
    /// The machine could not be reached, or is not the machine configured.
    Unavailable(String),
    /// The caller cancelled the call.
    Cancelled,
    /// The machine ran the call and refused or failed it.
    Failed(String),
}

impl std::fmt::Display for TargetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(message) | Self::Failed(message) => f.write_str(message),
            Self::Cancelled => f.write_str("Request cancelled"),
        }
    }
}

impl std::error::Error for TargetError {}

/// A machine that runs workspace tools.
pub trait ExecutionTarget: Send + Sync + 'static {
    fn execute<'a>(
        &'a self,
        tool: &'a str,
        args: Value,
        request_id: &'a str,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Value, TargetError>>;

    /// Cancels the running calls and waits up to `limit` until they have
    /// ended. A command must not outlive the gateway that started it.
    fn stop(&self, _limit: Duration) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// Opens the database this server shares with the TypeScript one.
pub(crate) fn open_database(state_dir: &std::path::Path) -> anyhow::Result<rusqlite::Connection> {
    std::fs::create_dir_all(state_dir)?;
    let db = rusqlite::Connection::open(state_dir.join("devspace.sqlite"))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    Ok(db)
}

pub(crate) fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
