//! The T3 push event tables in `devspace.sqlite`, shared with the TypeScript server.
//!
//! Subscriptions of the former embedded issuer and of static keys stay in `t3_webhooks`. Those of
//! external issuer grants live in `t3_grant_webhooks`, because the TypeScript dispatcher deletes any
//! `t3_webhooks` row whose owner it cannot verify, so a rollback would destroy them there. Their
//! `held_wake` is what an issuer outage keeps from being delivered. It goes with the row.

use std::{
    fmt,
    path::Path,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use anyhow::{Context, Result};
use devspace_t3::{EventPosition, InboxCursor, RecentEvent};
use rusqlite::{
    Connection, OptionalExtension, Row, ToSql, Transaction, TransactionBehavior, params,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::principal::Principal;

/// Recent events and idle inbox cursors older than this are pruned.
const RETENTION_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Most reported-outcome keys an inbox cursor keeps. The oldest are dropped first.
const MAX_REPORTED_KEYS: usize = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
pub(crate) enum EventName {
    #[serde(rename = "t3.inbox_activity")]
    Inbox,
    #[serde(rename = "t3.thread_activity")]
    Thread,
}

impl EventName {
    pub const ALL: [Self; 2] = [Self::Inbox, Self::Thread];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Inbox => "t3.inbox_activity",
            Self::Thread => "t3.thread_activity",
        }
    }
}

/// Which surface made a subscription.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Origin {
    Mcp,
    Tool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Outcome {
    Accepted,
    Failed,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Filter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LastDelivery {
    pub outcome: Outcome,
    pub event_id: String,
    pub at_ms: i64,
}

/// What identifies a subscription. Subscribing again with the same target updates it.
#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) struct Target {
    pub owner: Principal,
    pub event: EventName,
    pub url: String,
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Webhook {
    pub id: String,
    pub target: Target,
    pub secret: String,
    pub origin: Origin,
    pub filter: Filter,
    /// `None` lasts as long as the owner's authorization.
    pub expires_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub last_delivery: Option<LastDelivery>,
}

impl Webhook {
    pub fn expired(&self, now_ms: i64) -> bool {
        self.expires_at_ms.is_some_and(|expiry| expiry <= now_ms)
    }
}

impl fmt::Debug for Webhook {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Webhook")
            .field("id", &self.id)
            .field("event", &self.target.event)
            .finish_non_exhaustive()
    }
}

pub(crate) struct NewWebhook {
    /// Used only for a new row, such as an id already sent in a verification echo.
    pub id: String,
    pub target: Target,
    pub secret: String,
    pub origin: Origin,
    pub filter: Filter,
    pub expires_at_ms: Option<i64>,
}

pub(crate) struct Saved {
    pub webhook: Webhook,
    pub created: bool,
}

/// The T3 push event tables. Every time is epoch milliseconds.
pub struct EventStore {
    connection: Mutex<Connection>,
}

const SCHEMA: &str = "
    create table if not exists t3_upstream_cursors (
        stream_name text primary key,
        cursor text not null,
        last_gap_epoch text,
        updated_at_ms integer not null
    );

    create table if not exists t3_recent_events (
        milestone_id text primary key,
        event_type text not null,
        project_id text,
        thread_id text,
        occurred_at text not null,
        ingested_at_ms integer not null,
        payload text not null
    );

    create index if not exists t3_recent_events_ingested_idx
        on t3_recent_events(ingested_at_ms);

    create table if not exists t3_webhooks (
        id text primary key,
        principal_key text not null,
        event_name text not null,
        url text not null,
        secret text not null,
        origin text not null,
        filter text not null,
        oauth_chain_id text,
        expires_at_ms integer,
        created_at_ms integer not null,
        updated_at_ms integer not null,
        last_delivery_outcome text,
        last_delivery_event_id text,
        last_delivery_at_ms integer
    );

    create unique index if not exists t3_webhooks_tuple_idx
        on t3_webhooks(principal_key, event_name, url);

    create index if not exists t3_webhooks_chain_idx
        on t3_webhooks(oauth_chain_id);

    create table if not exists t3_inbox_cursors (
        principal_key text not null,
        reader text not null,
        cursor_ms integer not null,
        reported_keys text not null,
        updated_at_ms integer not null,
        primary key (principal_key, reader)
    );

    create table if not exists t3_grant_webhooks (
        id text primary key,
        principal_key text not null,
        event_name text not null,
        url text not null,
        secret text not null,
        origin text not null,
        filter text not null,
        issuer text not null,
        grant_id text not null,
        expires_at_ms integer,
        created_at_ms integer not null,
        updated_at_ms integer not null,
        last_delivery_outcome text,
        last_delivery_event_id text,
        last_delivery_at_ms integer,
        held_wake text
    );

    create unique index if not exists t3_grant_webhooks_tuple_idx
        on t3_grant_webhooks(principal_key, event_name, url);
";

/// Both subscription tables as one relation. TypeScript stores a fractional expiry when the client's
/// `ttlMs` had one.
const WEBHOOKS: &str = "(
    select id, principal_key, event_name, url, secret, origin, filter, oauth_chain_id,
        null as issuer, null as grant_id, cast(expires_at_ms as integer) as expires_at_ms, created_at_ms, updated_at_ms,
        last_delivery_outcome, last_delivery_event_id, last_delivery_at_ms
    from t3_webhooks
    union all
    select id, principal_key, event_name, url, secret, origin, filter, null,
        issuer, grant_id, expires_at_ms, created_at_ms, updated_at_ms,
        last_delivery_outcome, last_delivery_event_id, last_delivery_at_ms
    from t3_grant_webhooks
)";

const TABLES: [&str; 2] = ["t3_webhooks", "t3_grant_webhooks"];

impl EventStore {
    /// Opens `devspace.sqlite` in `state_dir` and creates the event tables it lacks.
    ///
    /// # Errors
    ///
    /// Returns an error if the database cannot be opened or migrated.
    pub fn open(state_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(state_dir)
            .with_context(|| format!("cannot create {}", state_dir.display()))?;
        let connection = Connection::open(state_dir.join("devspace.sqlite"))?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        connection.execute_batch(SCHEMA)?;

        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        // A panic rolls its transaction back, so the connection stays usable.
        self.connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn write<T>(&self, work: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut connection = self.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = work(&transaction)?;
        transaction.commit()?;

        Ok(value)
    }

    /// Records a milestone and advances its stream's cursor together. The cursor advances even for a
    /// milestone already seen. Returns whether the milestone was new.
    pub(crate) fn ingest(
        &self,
        stream: &str,
        cursor: &str,
        milestone: &Value,
        now_ms: i64,
    ) -> Result<bool> {
        let payload = milestone.to_string();

        self.write(|tx| {
            let inserted = tx.execute(
                "insert into t3_recent_events
                    (milestone_id, event_type, project_id, thread_id, occurred_at, ingested_at_ms, payload)
                 values (?1, ?2, ?3, ?4, ?5, ?6, ?7) on conflict do nothing",
                params![
                    milestone["id"].as_str(),
                    milestone["type"].as_str(),
                    milestone["projectId"].as_str(),
                    milestone["threadId"].as_str(),
                    milestone["occurredAt"].as_str(),
                    now_ms,
                    payload,
                ],
            )?;
            save_cursor(tx, stream, cursor, now_ms)?;

            Ok(inserted > 0)
        })
    }

    /// Records a truncated gap and advances the stream's cursor. Only the first stream to report a
    /// gap in a T3 epoch returns true, so one T3 restart is one gap across all streams.
    pub(crate) fn record_gap(&self, stream: &str, cursor: &str, now_ms: i64) -> Result<bool> {
        let epoch = cursor.split('.').next().unwrap_or(cursor);

        self.write(|tx| {
            let seen: bool = tx.query_row(
                "select exists (select 1 from t3_upstream_cursors where last_gap_epoch = ?1)",
                [epoch],
                |row| row.get(0),
            )?;
            save_cursor(tx, stream, cursor, now_ms)?;
            tx.execute(
                "update t3_upstream_cursors set last_gap_epoch = ?2 where stream_name = ?1",
                params![stream, epoch],
            )?;

            Ok(!seen)
        })
    }

    pub(crate) fn upstream_cursor(&self, stream: &str) -> Result<Option<String>> {
        Ok(self
            .lock()
            .query_row(
                "select cursor from t3_upstream_cursors where stream_name = ?1",
                [stream],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Checkpoints an acknowledged stream position that carried no milestone.
    pub(crate) fn save_upstream_cursor(
        &self,
        stream: &str,
        cursor: &str,
        now_ms: i64,
    ) -> Result<()> {
        save_cursor(&self.lock(), stream, cursor, now_ms)
    }

    /// Creates the subscription, or updates the one with the same target, which keeps its id and
    /// creation time. Returns `None` when a new or expired subscription would exceed
    /// `max_per_owner` active ones.
    pub(crate) fn upsert(
        &self,
        new: &NewWebhook,
        now_ms: i64,
        max_per_owner: u32,
    ) -> Result<Option<Saved>> {
        let Target { owner, event, url } = &new.target;
        let key = owner.key();
        let event = event.as_str();

        self.write(|tx| {
            let existing = by_target(tx, &new.target)?;
            let renews_active = existing
                .as_ref()
                .is_some_and(|webhook| !webhook.expired(now_ms));
            let active: u32 = tx.query_row(
                &format!(
                    "select count(*) from {WEBHOOKS} where principal_key = ?1
                     and (expires_at_ms is null or expires_at_ms > ?2)"
                ),
                params![key, now_ms],
                |row| row.get(0),
            )?;
            if !renews_active && active >= max_per_owner {
                return Ok(None);
            }

            if let Some(expired) = existing.as_ref().filter(|_| !renews_active) {
                // Subscribing again starts over, though it keeps the id.
                tx.execute(
                    "update t3_grant_webhooks set held_wake = null where id = ?1",
                    [&expired.id],
                )?;
            }

            let filter = serde_json::to_string(&new.filter)?;
            let origin = match new.origin {
                Origin::Mcp => "mcp",
                Origin::Tool => "tool",
            };
            let mut values: Vec<&dyn ToSql> = vec![
                &new.id,
                &key,
                &event,
                url,
                &new.secret,
                &origin,
                &filter,
                &new.expires_at_ms,
                &now_ms,
            ];
            let (table, owner_columns, placeholders) = match owner {
                Principal::Grant { issuer, grant_id } => {
                    values.extend([issuer as &dyn ToSql, grant_id]);

                    ("t3_grant_webhooks", "issuer, grant_id", "?10, ?11")
                }
                Principal::LegacyChain { chain_id } => {
                    values.push(chain_id);

                    ("t3_webhooks", "oauth_chain_id", "?10")
                }
                Principal::StaticKey { .. } | Principal::Unbound { .. } => {
                    ("t3_webhooks", "oauth_chain_id", "null")
                }
            };
            tx.execute(
                &format!(
                    "insert into {table} (id, principal_key, event_name, url, secret, origin, filter,
                        expires_at_ms, created_at_ms, updated_at_ms, {owner_columns})
                     values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, {placeholders})
                     on conflict (principal_key, event_name, url) do update set
                        secret = excluded.secret, origin = excluded.origin, filter = excluded.filter,
                        expires_at_ms = excluded.expires_at_ms, updated_at_ms = excluded.updated_at_ms"
                ),
                values.as_slice(),
            )?;

            Ok(Some(Saved {
                webhook: by_target(tx, &new.target)?.context("the saved subscription is missing")?,
                created: existing.is_none(),
            }))
        })
    }

    pub(crate) fn webhook(&self, id: &str) -> Result<Option<Webhook>> {
        one(&self.lock(), "id = ?1", params![id])
    }

    pub(crate) fn webhook_for(&self, target: &Target) -> Result<Option<Webhook>> {
        by_target(&self.lock(), target)
    }

    /// The owner's subscriptions, expired ones included, oldest first.
    pub(crate) fn webhooks_of(&self, owner: &Principal) -> Result<Vec<Webhook>> {
        many(&self.lock(), "principal_key = ?1", params![owner.key()])
    }

    /// Every owner's unexpired subscriptions, oldest first.
    pub(crate) fn active_webhooks(&self, now_ms: i64) -> Result<Vec<Webhook>> {
        many(
            &self.lock(),
            "expires_at_ms is null or expires_at_ms > ?1",
            params![now_ms],
        )
    }

    pub(crate) fn active_count(&self, now_ms: i64) -> Result<u64> {
        let count: i64 = self.lock().query_row(
            &format!(
                "select count(*) from {WEBHOOKS} where expires_at_ms is null or expires_at_ms > ?1"
            ),
            [now_ms],
            |row| row.get(0),
        )?;

        Ok(count.unsigned_abs())
    }

    pub(crate) fn delete(&self, id: &str) -> Result<bool> {
        self.write(|tx| {
            let mut deleted = 0;
            for table in TABLES {
                deleted += tx.execute(&format!("delete from {table} where id = ?1"), [id])?;
            }

            Ok(deleted > 0)
        })
    }

    /// Deletes the subscription only if it has expired, so a renewal that just landed survives.
    pub(crate) fn delete_expired(&self, id: &str, now_ms: i64) -> Result<bool> {
        self.write(|tx| {
            let mut deleted = 0;
            for table in TABLES {
                deleted += tx.execute(
                    &format!("delete from {table} where id = ?1 and expires_at_ms <= ?2"),
                    params![id, now_ms],
                )?;
            }

            Ok(deleted > 0)
        })
    }

    pub(crate) fn record_delivery(&self, id: &str, delivery: &LastDelivery) -> Result<()> {
        let outcome = match delivery.outcome {
            Outcome::Accepted => "accepted",
            Outcome::Failed => "failed",
        };

        self.write(|tx| {
            for table in TABLES {
                tx.execute(
                    &format!(
                        "update {table} set last_delivery_outcome = ?2, last_delivery_event_id = ?3,
                            last_delivery_at_ms = ?4 where id = ?1"
                    ),
                    params![id, outcome, delivery.event_id, delivery.at_ms],
                )?;
            }

            Ok(())
        })
    }

    /// Replaces what a grant's subscription holds. Does nothing for other owners' subscriptions.
    pub(crate) fn hold(&self, id: &str, wake: Option<&str>) -> Result<()> {
        self.lock().execute(
            "update t3_grant_webhooks set held_wake = ?2 where id = ?1",
            params![id, wake],
        )?;

        Ok(())
    }

    /// The held wakes by subscription id.
    pub(crate) fn held(&self) -> Result<Vec<(String, String)>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare("select id, held_wake from t3_grant_webhooks where held_wake is not null")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;

        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Deletes recent events and inbox cursors past retention, and expired subscriptions.
    pub(crate) fn prune(&self, now_ms: i64) -> Result<()> {
        let cutoff = now_ms - RETENTION_MS;

        self.write(|tx| {
            tx.execute(
                "delete from t3_recent_events where ingested_at_ms < ?1",
                [cutoff],
            )?;
            tx.execute(
                "delete from t3_inbox_cursors where updated_at_ms < ?1",
                [cutoff],
            )?;
            for table in TABLES {
                tx.execute(
                    &format!("delete from {table} where expires_at_ms <= ?1"),
                    [now_ms],
                )?;
            }

            Ok(())
        })
    }
}

impl devspace_t3::EventStore for EventStore {
    fn get_inbox_cursor(&self, principal: &str, reader: &str) -> Result<Option<InboxCursor>> {
        let row: Option<(i64, String)> = self
            .lock()
            .query_row(
                "select cursor_ms, reported_keys from t3_inbox_cursors
                 where principal_key = ?1 and reader = ?2",
                [principal, reader],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        row.map(|(cursor_ms, keys)| {
            Ok(InboxCursor {
                cursor_ms,
                reported_keys: serde_json::from_str(&keys)?,
            })
        })
        .transpose()
    }

    fn save_inbox_cursor(
        &self,
        principal: &str,
        reader: &str,
        cursor: InboxCursor,
        now_ms: i64,
        keep_all_reported_keys: bool,
    ) -> Result<()> {
        let keys = &cursor.reported_keys;
        let dropped = if keep_all_reported_keys {
            0
        } else {
            keys.len().saturating_sub(MAX_REPORTED_KEYS)
        };
        self.lock().execute(
            "insert into t3_inbox_cursors (principal_key, reader, cursor_ms, reported_keys, updated_at_ms)
             values (?1, ?2, ?3, ?4, ?5)
             on conflict (principal_key, reader) do update set cursor_ms = excluded.cursor_ms,
                reported_keys = excluded.reported_keys, updated_at_ms = excluded.updated_at_ms",
            params![
                principal,
                reader,
                cursor.cursor_ms,
                serde_json::to_string(&keys[dropped..])?,
                now_ms
            ],
        )?;

        Ok(())
    }

    /// Inclusive time window. Ties are ordered by insertion, so later writes in the same millisecond
    /// can still be read.
    fn list_recent_events_page(
        &self,
        since_ms: i64,
        until_ms: i64,
        limit: usize,
        after: Option<EventPosition>,
        project_ids: Option<&[String]>,
    ) -> Result<Vec<RecentEvent>> {
        let connection = self.lock();
        let mut statement = connection.prepare_cached(
            "select ingested_at_ms, rowid, payload from t3_recent_events
             where ingested_at_ms between ?1 and ?2
                and (?3 is null or project_id in (select value from json_each(?3)))
                and (?4 is null or (ingested_at_ms, rowid) > (?4, ?5))
             order by ingested_at_ms, rowid limit ?6",
        )?;
        let rows = statement.query_map(
            params![
                since_ms,
                until_ms,
                project_ids.map(serde_json::to_string).transpose()?,
                after.map(|position| position.ingested_at_ms),
                after.map(|position| position.row_id),
                i64::try_from(limit)?,
            ],
            |row| {
                let position = EventPosition {
                    ingested_at_ms: row.get(0)?,
                    row_id: row.get(1)?,
                };
                Ok((position, row.get::<_, String>(2)?))
            },
        )?;

        rows.map(|row| {
            let (position, payload) = row?;

            Ok(RecentEvent {
                position,
                milestone: serde_json::from_str(&payload)?,
            })
        })
        .collect()
    }
}

fn save_cursor(connection: &Connection, stream: &str, cursor: &str, now_ms: i64) -> Result<()> {
    connection.execute(
        "insert into t3_upstream_cursors (stream_name, cursor, updated_at_ms) values (?1, ?2, ?3)
         on conflict (stream_name) do update set cursor = excluded.cursor,
            updated_at_ms = excluded.updated_at_ms",
        params![stream, cursor, now_ms],
    )?;

    Ok(())
}

fn by_target(connection: &Connection, target: &Target) -> Result<Option<Webhook>> {
    one(
        connection,
        "principal_key = ?1 and event_name = ?2 and url = ?3",
        params![target.owner.key(), target.event.as_str(), target.url],
    )
}

fn one(
    connection: &Connection,
    condition: &str,
    params: impl rusqlite::Params,
) -> Result<Option<Webhook>> {
    Ok(many(connection, condition, params)?.pop())
}

fn many(
    connection: &Connection,
    condition: &str,
    params: impl rusqlite::Params,
) -> Result<Vec<Webhook>> {
    let mut statement = connection.prepare_cached(&format!(
        "select * from {WEBHOOKS} where {condition} order by created_at_ms, id"
    ))?;
    let mut rows = statement.query(params)?;
    let mut webhooks = Vec::new();
    while let Some(row) = rows.next()? {
        webhooks.push(webhook(row)?);
    }

    Ok(webhooks)
}

fn webhook(row: &Row<'_>) -> Result<Webhook> {
    let text = |column: &str| row.get::<_, String>(column);
    let optional = |column: &str| row.get::<_, Option<String>>(column);
    let key = text("principal_key")?;
    let owner = match (
        optional("grant_id")?,
        optional("issuer")?,
        optional("oauth_chain_id")?,
    ) {
        (Some(grant_id), Some(issuer), _) => Principal::Grant { issuer, grant_id },
        (_, _, Some(chain_id)) => Principal::LegacyChain { chain_id },
        _ => match key.strip_prefix("key:") {
            Some(key_id) => Principal::StaticKey {
                key_id: key_id.to_owned(),
            },
            None => Principal::Unbound { client_id: key },
        },
    };
    let event = if text("event_name")? == EventName::Thread.as_str() {
        EventName::Thread
    } else {
        EventName::Inbox
    };
    let last_delivery = match (
        optional("last_delivery_outcome")?,
        optional("last_delivery_event_id")?,
        row.get("last_delivery_at_ms")?,
    ) {
        (Some(outcome), Some(event_id), Some(at_ms)) => Some(LastDelivery {
            outcome: if outcome == "accepted" {
                Outcome::Accepted
            } else {
                Outcome::Failed
            },
            event_id,
            at_ms,
        }),
        _ => None,
    };

    Ok(Webhook {
        id: text("id")?,
        target: Target {
            owner,
            event,
            url: text("url")?,
        },
        secret: text("secret")?,
        origin: if text("origin")? == "mcp" {
            Origin::Mcp
        } else {
            Origin::Tool
        },
        filter: serde_json::from_str(&text("filter")?)?,
        expires_at_ms: row.get("expires_at_ms")?,
        created_at_ms: row.get("created_at_ms")?,
        last_delivery,
    })
}

#[cfg(test)]
mod tests;
