//! Static API keys for clients that cannot run an OAuth flow. The table is
//! shared with the TypeScript server, which stores only a hash of each key.

use std::{
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD as BASE64};
use rusqlite::{Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};

use crate::open_database;

/// Every key starts with this.
pub const PREFIX: &str = "obsk_";
pub const DEFAULT_TTL_SECONDS: u64 = 365 * 24 * 60 * 60;

/// A stored key, without the secret itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyRecord {
    pub key_id: String,
    pub subject: String,
    pub scopes: Vec<String>,
    /// The `/mcp` URL the key is valid for.
    pub resource: String,
    pub created_at: u64,
    pub expires_at: u64,
}

impl KeyRecord {
    pub fn is_expired(&self) -> bool {
        self.expires_at < unix_now()
    }
}

pub struct StaticKeys(Mutex<Connection>);

impl StaticKeys {
    pub fn open(state_dir: &Path) -> Result<Self> {
        let db = open_database(state_dir)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS api_keys (
                key_id TEXT PRIMARY KEY,
                key_hash TEXT NOT NULL UNIQUE,
                subject TEXT NOT NULL,
                scopes TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                resource TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS api_keys_hash_idx ON api_keys(key_hash);
            CREATE INDEX IF NOT EXISTS api_keys_expires_idx ON api_keys(expires_at);",
        )?;
        Ok(Self(Mutex::new(db)))
    }

    /// Stores a new key and returns it with its secret, which cannot be read again.
    pub fn mint(
        &self,
        resource: &str,
        scopes: &[String],
        ttl_seconds: u64,
        key_id: Option<String>,
    ) -> Result<(String, KeyRecord)> {
        ensure!(!scopes.is_empty(), "A key needs at least one scope");
        let key_id = match key_id {
            Some(id) => id,
            None => format!(
                "{PREFIX}{}",
                random::<16>()?
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>()
            ),
        };
        let secret = format!("{PREFIX}{}", BASE64.encode(random::<32>()?));
        let now = unix_now();
        let record = KeyRecord {
            key_id,
            subject: "vault-owner".into(),
            scopes: scopes.to_vec(),
            resource: resource.into(),
            created_at: now,
            expires_at: now
                .checked_add(ttl_seconds)
                .context("The key's lifetime is too long")?,
        };

        self.0.lock().unwrap().execute(
            "INSERT INTO api_keys (key_id, key_hash, subject, scopes, expires_at, resource, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                &record.key_id,
                hash(&secret),
                &record.subject,
                serde_json::to_string(scopes)?,
                i64::try_from(record.expires_at)?,
                resource,
                i64::try_from(now)?,
            ),
        )?;
        Ok((secret, record))
    }

    /// The key with this secret, expired or not.
    pub fn find(&self, secret: &str) -> Result<Option<KeyRecord>> {
        self.query_one("SELECT * FROM api_keys WHERE key_hash = ?", &hash(secret))
    }

    pub fn get(&self, key_id: &str) -> Result<Option<KeyRecord>> {
        self.query_one("SELECT * FROM api_keys WHERE key_id = ?", key_id)
    }

    /// Every key, oldest first.
    pub fn list(&self) -> Result<Vec<KeyRecord>> {
        let db = self.0.lock().unwrap();
        let mut query = db.prepare("SELECT * FROM api_keys ORDER BY created_at")?;
        Ok(query
            .query_map([], record)?
            .collect::<rusqlite::Result<_>>()?)
    }

    /// Returns whether the key existed.
    pub fn revoke(&self, key_id: &str) -> Result<bool> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .execute("DELETE FROM api_keys WHERE key_id = ?", [key_id])?
            > 0)
    }

    pub fn delete_expired(&self) -> Result<usize> {
        let now = i64::try_from(unix_now())?;
        Ok(self
            .0
            .lock()
            .unwrap()
            .execute("DELETE FROM api_keys WHERE expires_at < ?", [now])?)
    }

    fn query_one(&self, sql: &str, value: &str) -> Result<Option<KeyRecord>> {
        Ok(self
            .0
            .lock()
            .unwrap()
            .query_row(sql, [value], record)
            .optional()?)
    }
}

fn record(row: &Row) -> rusqlite::Result<KeyRecord> {
    let scopes: String = row.get("scopes")?;
    let seconds = |column: &str| {
        row.get::<_, i64>(column)
            .map(|value| u64::try_from(value).unwrap_or(0))
    };

    Ok(KeyRecord {
        key_id: row.get("key_id")?,
        subject: row.get("subject")?,
        // Unreadable scopes grant nothing.
        scopes: serde_json::from_str(&scopes).unwrap_or_default(),
        resource: row.get("resource")?,
        created_at: seconds("created_at")?,
        expires_at: seconds("expires_at")?,
    })
}

fn hash(secret: &str) -> String {
    BASE64.encode(Sha256::digest(secret))
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).context("The system could not provide random bytes")?;
    Ok(bytes)
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_round_trip_without_storing_the_secret() {
        let dir = tempfile::tempdir().unwrap();
        let keys = StaticKeys::open(dir.path()).unwrap();
        let scopes = ["devspace".to_owned()];
        let (secret, minted) = keys
            .mint("https://a.example/mcp", &scopes, 60, None)
            .unwrap();

        assert!(
            secret.starts_with(PREFIX)
                && minted.key_id.starts_with(PREFIX)
                && secret != minted.key_id
        );
        assert_eq!(keys.find(&secret).unwrap(), Some(minted.clone()));
        assert_eq!(keys.get(&minted.key_id).unwrap(), Some(minted.clone()));
        assert_eq!(keys.find(&minted.key_id).unwrap(), None);
        assert!(!format!("{:?}", keys.list().unwrap()).contains(&secret));

        assert!(
            keys.mint("r", &scopes, 60, Some(minted.key_id.clone()))
                .is_err()
        );
        assert!(keys.revoke(&minted.key_id).unwrap());
        assert!(!keys.revoke(&minted.key_id).unwrap());
        assert_eq!(keys.find(&secret).unwrap(), None);
    }

    #[test]
    fn reads_keys_the_typescript_server_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let keys = StaticKeys::open(dir.path()).unwrap();
        // From Node: `createHash("sha256").update("obsk_example").digest("base64url")`.
        assert_eq!(
            hash("obsk_example"),
            "XfGvFbpDJl3WZE2jwpaFueL6Rb5uvlNIf3cG19kan3c"
        );
        keys.0
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO api_keys VALUES ('id', ?, 'vault-owner', '[\"devspace\"]', 1, 'r', 0)",
                [hash("obsk_example")],
            )
            .unwrap();

        assert!(keys.find("obsk_example").unwrap().unwrap().is_expired());
        assert_eq!(keys.delete_expired().unwrap(), 1);
    }
}
