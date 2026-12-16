use std::panic::{AssertUnwindSafe, catch_unwind};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use url::Url;
use uuid::Uuid;

use crate::{Store, WRITE_TIMEOUT, connect, hash};

#[derive(Deserialize)]
pub(super) struct Request {
    client_id: String,
    client_secret: Option<String>,
    grant_type: Option<String>,
    refresh_token: Option<String>,
    resource: Option<String>,
    scope: Option<String>,
    token: Option<String>,
}

#[derive(Deserialize)]
struct SavedClient {
    client_id: String,
    client_secret: Option<String>,
    client_secret_expires_at: Option<i64>,
}

pub(super) struct Error(pub &'static str, pub &'static str);
pub(super) const INTERNAL: Error = Error("server_error", "Internal Server Error");

impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        INTERNAL
    }
}

fn authenticate(db: &Connection, req: &Request, now: i64) -> Result<(), Error> {
    let invalid = Error("invalid_client", "Invalid client_id");
    let info: String = db
        .query_row(
            "SELECT client_info FROM oauth_clients WHERE client_id=?1",
            [&req.client_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(invalid)?;
    let saved: SavedClient = serde_json::from_str(&info).map_err(|_| INTERNAL)?;
    if saved.client_id != req.client_id {
        return Err(INTERNAL);
    }
    if let Some(secret) = saved.client_secret.filter(|value| !value.is_empty()) {
        let presented = req
            .client_secret
            .as_deref()
            .filter(|value| !value.is_empty())
            .ok_or(Error("invalid_client", "Client secret is required"))?;
        if !bool::from(secret.as_bytes().ct_eq(presented.as_bytes())) {
            return Err(Error("invalid_client", "Invalid client_secret"));
        }
        if saved
            .client_secret_expires_at
            .is_some_and(|t| t != 0 && t < now)
        {
            return Err(Error("invalid_client", "Client secret has expired"));
        }
    }
    Ok(())
}

impl Store {
    pub(super) fn exchange(&self, req: Request, revoking: bool) -> Result<Value, Error> {
        let mut db = connect(&self.path, WRITE_TIMEOUT)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = tx.query_row("SELECT unixepoch()", [], |row| row.get(0))?;
        authenticate(&tx, &req, now)?;

        if revoking {
            let chain = revoke(&tx, req)?;
            tx.commit()?;
            if let Some(chain) = chain {
                let listeners = self.listeners.lock().unwrap().clone();
                for listener in listeners {
                    // Cleanup failure cannot undo the committed revocation.
                    let _ = catch_unwind(AssertUnwindSafe(|| listener(&chain)));
                }
            }
            Ok(json!({}))
        } else {
            let result = self.rotate(&tx, req, now)?;
            tx.commit()?;
            Ok(result)
        }
    }

    fn rotate(&self, db: &Connection, req: Request, now: i64) -> Result<Value, Error> {
        match req.grant_type.as_deref() {
            Some("refresh_token") => {}
            None => return Err(Error("invalid_request", "Missing grant_type")),
            _ => {
                return Err(Error(
                    "unsupported_grant_type",
                    "The grant type is not supported by this authorization server.",
                ));
            }
        }
        let refresh = req
            .refresh_token
            .ok_or(Error("invalid_request", "Missing refresh_token"))?;
        let digest = hash(&refresh);
        let (scopes, resource, chain): (String, Option<String>, Option<String>) = db
            .query_row(
                "SELECT scopes, resource, chain_id FROM oauth_tokens WHERE token_hash=?1
             AND token_type='refresh' AND client_id=?2 AND expires_at>=?3 AND revoked_at IS NULL",
                params![digest, req.client_id, now],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or(Error("invalid_grant", "Invalid refresh token"))?;

        let requested = req
            .resource
            .as_deref()
            .map(Url::parse)
            .transpose()
            .map_err(|_| Error("invalid_request", "Invalid resource"))?;
        let stored = resource
            .as_deref()
            .map(Url::parse)
            .transpose()
            .map_err(|_| Error("invalid_grant", "Invalid resource"))?;
        if requested.iter().chain(&stored).any(|url| !self.allows(url)) {
            return Err(Error("invalid_grant", "Invalid resource"));
        }
        let resource = requested.or(stored).map(String::from);
        let mut scopes: Vec<String> = serde_json::from_str(&scopes).map_err(|_| INTERNAL)?;
        if let Some(scope) = req.scope.filter(|s| !s.is_empty()) {
            let requested: Vec<String> = scope.split(' ').map(str::to_owned).collect();
            if !requested.iter().all(|s| scopes.contains(s)) {
                return Err(Error(
                    "invalid_scope",
                    "Refresh token cannot grant requested scopes",
                ));
            }
            scopes = requested;
        }

        // A pre-chain refresh acquires an identity only on its first rotation.
        let chain = chain
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        db.execute("DELETE FROM oauth_tokens WHERE token_hash=?1", [digest])?;
        let encoded_scopes = serde_json::to_string(&scopes).map_err(|_| INTERNAL)?;
        let insert = |kind: &str, ttl: i64| -> Result<String, Error> {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).map_err(|_| INTERNAL)?;
            let token = URL_SAFE_NO_PAD.encode(bytes);
            db.execute(
                "INSERT INTO oauth_tokens(token_hash, token_type, client_id, scopes, expires_at,
                 resource, chain_id, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
                params![hash(&token), kind, req.client_id, encoded_scopes,
                        now.checked_add(ttl).ok_or(INTERNAL)?, resource, chain],
            )?;
            Ok(token)
        };
        let access = insert("access", self.config.access_ttl_seconds)?;
        let refresh = insert("refresh", self.config.refresh_ttl_seconds)?;
        Ok(json!({
            "access_token": access, "token_type": "bearer", "expires_in": self.config.access_ttl_seconds,
            "refresh_token": refresh, "scope": scopes.join(" ")
        }))
    }
}

fn revoke(db: &Connection, req: Request) -> Result<Option<String>, Error> {
    let token = req.token.ok_or(Error("invalid_request", "Missing token"))?;
    let digest = hash(&token);
    let row: Option<(String, Option<String>)> = db
        .query_row(
            "SELECT token_type, chain_id FROM oauth_tokens WHERE token_hash=?1 AND client_id=?2
         AND revoked_at IS NULL",
            params![digest, req.client_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((kind, chain)) = row else {
        return Ok(None);
    };
    if kind == "access" {
        db.execute("UPDATE oauth_tokens SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE token_hash=?1", [digest])?;
        return Ok(None);
    }
    // Same-client access tokens stop working across all chains, as in TS.
    // Retain their hashes for 401 discovery. Other refresh grants survive.
    let chain = chain.filter(|s| !s.is_empty());
    db.execute(
        "UPDATE oauth_tokens SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL
         AND (token_hash=?1 OR chain_id=?2 OR (client_id=?3 AND token_type='access'))",
        params![digest, chain, req.client_id],
    )?;
    Ok(chain)
}
