//! Temporary compatibility for grants already in the TypeScript DevSpace store.
//! New client registration and authorization belong exclusively to Sky Auth.

mod http;
mod tokens;

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use mcp_kit::{
    BoxFuture,
    auth::{AuthContext, AuthError, TokenVerifier},
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use tokio::task::spawn_blocking;
use url::Url;

pub struct LegacyConfig {
    pub public_base_url: String,
    pub resource: String,
    pub scopes: Vec<String>,
    pub access_ttl_seconds: i64,
    pub refresh_ttl_seconds: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GrantStatus {
    Active,
    Inactive,
    Unknown,
}

type Listener = Arc<dyn Fn(&str) + Send + Sync>;

struct Store {
    path: PathBuf,
    issuer: Url,
    resource: Url,
    config: LegacyConfig,
    listeners: Mutex<Vec<Listener>>,
}

#[derive(Clone)]
pub struct LegacyAuth(Arc<Store>);

fn hash(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token))
}

// Match better-sqlite3 for writes. Reads must return Unknown/Unavailable promptly.
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const READ_TIMEOUT: Duration = Duration::from_millis(100);

fn connect(path: &Path, timeout: Duration) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(timeout)?;
    Ok(db)
}

impl LegacyAuth {
    /// A fresh install has no local issuer. Only upgrade existing TS tables.
    pub fn open(state_dir: &Path, config: LegacyConfig) -> Result<Option<Self>> {
        let path = state_dir.join("devspace.sqlite");
        if !path.try_exists()? {
            return Ok(None);
        }
        let mut db = connect(&path, WRITE_TIMEOUT)?;
        let tables: u32 = db.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='table'
             AND name IN ('oauth_tokens', 'oauth_clients')",
            [],
            |row| row.get(0),
        )?;
        if tables == 0 {
            return Ok(None);
        }
        ensure!(tables == 2, "Incomplete legacy OAuth schema");
        let issuer = Url::parse(&config.public_base_url)?;
        let resource = Url::parse(&config.resource)?;
        ensure!(issuer.join("/mcp")? == resource, "Invalid legacy resource");
        ensure!(
            config.access_ttl_seconds > 0 && config.refresh_ttl_seconds > 0,
            "Invalid token TTL"
        );

        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.prepare("SELECT client_id, client_info FROM oauth_clients")?;
        tx.prepare("SELECT token_hash, token_type, client_id, scopes, expires_at, resource, created_at FROM oauth_tokens")?;
        for column in ["chain_id", "revoked_at"] {
            if !tx
                .prepare("SELECT 1 FROM pragma_table_info('oauth_tokens') WHERE name=?1")?
                .exists([column])?
            {
                tx.execute(
                    &format!("ALTER TABLE oauth_tokens ADD COLUMN {column} TEXT"),
                    [],
                )?;
            }
        }
        tx.execute(
            "CREATE INDEX IF NOT EXISTS oauth_tokens_chain_idx ON oauth_tokens(chain_id)",
            [],
        )?;
        tx.commit()?;

        Ok(Some(Self(Arc::new(Store {
            path,
            issuer,
            resource,
            config,
            listeners: Mutex::default(),
        }))))
    }

    /// This is a discovery hint only. Even expired and revoked access tokens can
    /// identify a saved client with another live grant. Never use it to admit calls.
    pub fn can_refresh_locally(&self, token: &str) -> Result<bool> {
        Ok(connect(&self.0.path, READ_TIMEOUT)?
            .prepare(
                "SELECT 1 FROM oauth_tokens a JOIN oauth_tokens r ON r.client_id=a.client_id
             WHERE a.token_hash=?1 AND a.token_type='access'
             AND r.token_type='refresh' AND r.revoked_at IS NULL AND r.expires_at >= unixepoch()",
            )?
            .exists([hash(token)])?)
    }

    /// Match TS hasActiveRefreshChain. Only a successful negative query permits cleanup.
    pub async fn grant_status(&self, chain_id: &str) -> GrantStatus {
        let path = self.0.path.clone();
        let chain = chain_id.to_owned();
        match spawn_blocking(move || {
            connect(&path, READ_TIMEOUT)?
                .prepare(
                    "SELECT 1 FROM oauth_tokens WHERE chain_id=?1 AND token_type='refresh'
                 AND revoked_at IS NULL AND expires_at >= unixepoch()",
                )?
                .exists([chain])
        })
        .await
        {
            Ok(Ok(true)) => GrantStatus::Active,
            Ok(Ok(false)) => GrantStatus::Inactive,
            _ => GrantStatus::Unknown,
        }
    }

    pub fn on_chain_revoked(&self, listener: Listener) {
        self.0.listeners.lock().unwrap().push(listener);
    }
}

impl Store {
    // Match the TS SDK's checkResourceAllowed: origin and whole path segments.
    fn allows(&self, url: &Url) -> bool {
        url.origin() == self.resource.origin()
            && url
                .path()
                .strip_prefix(self.resource.path())
                .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
    }

    fn access(&self, digest: String) -> Result<Option<AuthContext>> {
        // Match the full TS /mcp path: the SDK checks expiry at millisecond
        // precision, then the server requires an explicit resource.
        let row = connect(&self.path, READ_TIMEOUT)?
            .query_row(
                "SELECT client_id, scopes, resource, chain_id, expires_at FROM oauth_tokens
             WHERE token_hash=?1 AND token_type='access' AND revoked_at IS NULL
             AND expires_at >= unixepoch('subsec') AND resource IS NOT NULL",
                [digest],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((client, scopes, resource, chain, expires)) = row else {
            return Ok(None);
        };
        if !Url::parse(&resource).is_ok_and(|url| self.allows(&url)) {
            return Ok(None);
        }
        Ok(Some(AuthContext {
            client_id: Some(client),
            scopes: serde_json::from_str(&scopes)?,
            audience: vec![resource],
            token_id: chain
                .filter(|id| !id.is_empty())
                .map(|id| format!("devspace-legacy-chain:{id}")),
            expires_at: Some(expires.try_into()?),
            ..Default::default()
        }))
    }
}

impl TokenVerifier for LegacyAuth {
    fn verify<'a>(&'a self, token: &'a str) -> BoxFuture<'a, Result<AuthContext, AuthError>> {
        Box::pin(async move {
            let store = self.0.clone();
            let digest = hash(token);
            match spawn_blocking(move || store.access(digest)).await {
                Ok(Ok(Some(context))) => Ok(context),
                Ok(Ok(None)) => Err(AuthError::InvalidToken(
                    "Invalid or expired access token".into(),
                )),
                _ => Err(AuthError::Unavailable(
                    "Legacy token store unavailable".into(),
                )),
            }
        })
    }
}
