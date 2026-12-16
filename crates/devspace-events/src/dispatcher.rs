//! Coalesces milestones per subscription and delivers each batch as one signed pointer webhook.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use anyhow::Result;
use chrono::{DateTime, SecondsFormat};
use devspace_t3::{EventStore as _, inbox_project_scope, thread_link};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::{Instant, sleep, sleep_until};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use url::Position;
use uuid::Uuid;

use crate::{
    linked::Peers,
    principal::{Authority, Liveness},
    store::{EventName, EventStore, LastDelivery, Outcome, Webhook},
    webhook::{Delivery, Poster, timestamp},
};

/// Milestones listed per coalesced delivery. More are only counted.
const MAX_ENTRIES: usize = 1000;
/// Delays before each retry of a 429, 5xx or network failure.
pub(crate) const RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(5),
    Duration::from_secs(30),
    Duration::from_secs(120),
];
/// First and longest wait between checks while an owner's authorization is unknown.
pub(crate) const RECHECK_DELAYS: [Duration; 2] = [Duration::from_secs(5), Duration::from_secs(60)];

/// Milestones that wake `t3.inbox_activity`. Resolutions are only logged for `t3_inbox`.
const INBOX_WAKE_TYPES: [&str; 4] = [
    "thread.run_settled",
    "thread.needs_input",
    "thread.guest_request",
    "pr.watch_wake",
];

pub(crate) type SelfAction = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

/// Wall-clock epoch milliseconds.
pub(crate) type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Clone)]
pub(crate) struct Timing {
    pub quiet_window: Duration,
    pub max_coalesce: Duration,
    pub retry_delays: Vec<Duration>,
    pub recheck_delays: [Duration; 2],
}

#[derive(Clone, Serialize, Deserialize)]
struct Entry {
    kind: String,
    /// Set on a thread subscription's `thread.input_resolved`, to drop the owner's own answer.
    request_id: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Batch {
    entries: Vec<Entry>,
    overflow: usize,
    truncated: bool,
    last_at_ms: i64,
}

impl Batch {
    fn is_empty(&self) -> bool {
        self.entries.is_empty() && self.overflow == 0 && !self.truncated
    }
}

/// A batch that has fired, under the one event id all its attempts share.
#[derive(Clone, Serialize, Deserialize)]
struct Fired {
    event_id: String,
    batch: Batch,
}

/// What an outage keeps of a slot across a restart.
#[derive(Serialize, Deserialize)]
struct Held {
    fired: Option<Fired>,
    next: Batch,
}

/// One subscription's pending delivery. Its task fires it once it has been quiet long enough, or
/// `max_coalesce` after the first milestone. Milestones that arrive during a delivery open a new
/// window when it completes.
struct Slot {
    owner_key: String,
    batch: Batch,
    /// The batch being delivered.
    fired: Option<Fired>,
    /// Whether the store mirrors this slot, from the first unanswered check until it is empty.
    held: bool,
    first_at: Instant,
    last_at: Instant,
    cancel: CancellationToken,
}

#[derive(Clone)]
pub(crate) struct Dispatcher(Arc<Inner>);

struct Inner {
    store: Arc<EventStore>,
    authority: Arc<Authority>,
    is_self_action: SelfAction,
    peers: Arc<dyn Peers>,
    poster: Arc<dyn Poster>,
    timing: Timing,
    clock: Clock,
    slots: Mutex<HashMap<String, Slot>>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

enum Attempt {
    Accepted,
    Gone,
    Retry,
    Drop,
}

impl Dispatcher {
    pub fn new(
        store: Arc<EventStore>,
        authority: Arc<Authority>,
        is_self_action: SelfAction,
        peers: Arc<dyn Peers>,
        poster: Arc<dyn Poster>,
        timing: Timing,
        clock: Clock,
    ) -> Self {
        Self(Arc::new(Inner {
            store,
            authority,
            is_self_action,
            peers,
            poster,
            timing,
            clock,
            slots: Mutex::default(),
            shutdown: CancellationToken::new(),
            tasks: TaskTracker::new(),
        }))
    }

    pub fn on_milestone(&self, milestone: &Value) {
        let kind = milestone["type"].as_str().unwrap_or_default();
        let resolved = (kind == "thread.input_resolved")
            .then(|| milestone["requestId"].as_str().map(str::to_owned))
            .flatten();

        self.wake(|webhook, batch| {
            if !wants(webhook, kind, milestone, &*self.0.peers) {
                return false;
            }
            if batch.entries.len() < MAX_ENTRIES {
                batch.entries.push(Entry {
                    kind: milestone_kind(kind),
                    request_id: resolved
                        .clone()
                        .filter(|_| webhook.target.event == EventName::Thread),
                });
            } else {
                batch.overflow += 1;
            }

            true
        });
    }

    /// An upstream gap may have hidden anything, so every subscription gets a truncated wake.
    pub fn on_gap(&self) {
        self.wake(|_, batch| {
            batch.truncated = true;

            true
        });
    }

    /// Lets `add` fill each active subscription's batch, and arms those where it returns true.
    fn wake(&self, add: impl Fn(&Webhook, &mut Batch) -> bool) {
        let inner = &self.0;
        let now_ms = (inner.clock)();
        let webhooks = match inner.store.active_webhooks(now_ms) {
            Ok(webhooks) => webhooks,
            Err(error) => {
                tracing::error!(%error, "t3_webhook_lookup_error");
                return;
            }
        };

        let now = Instant::now();
        let mut slots = inner.slots();
        if inner.shutdown.is_cancelled() {
            return;
        }
        for webhook in webhooks {
            if let Some(slot) = slots.get_mut(&webhook.id) {
                let was_empty = slot.batch.is_empty();
                if add(&webhook, &mut slot.batch) {
                    slot.batch.last_at_ms = now_ms;
                    slot.last_at = now;
                    if was_empty {
                        slot.first_at = now;
                    }
                    if slot.held {
                        inner.mirror(&webhook.id, slot);
                    }
                }
                continue;
            }

            let mut batch = Batch::default();
            if !add(&webhook, &mut batch) {
                continue;
            }
            batch.last_at_ms = now_ms;
            let cancel = inner.shutdown.child_token();
            slots.insert(
                webhook.id.clone(),
                Slot {
                    owner_key: webhook.target.owner.key(),
                    batch,
                    fired: None,
                    held: false,
                    first_at: now,
                    last_at: now,
                    cancel: cancel.clone(),
                },
            );
            inner.tasks.spawn(Arc::clone(inner).run(webhook.id, cancel));
        }
    }

    /// Resumes the wakes that an outage held before a restart.
    pub fn restore(&self) -> Result<()> {
        let inner = &self.0;
        let now = Instant::now();
        for (id, held) in inner.store.held()? {
            let Some(webhook) = inner.current(&id)? else {
                continue;
            };
            let Held { fired, next } = match serde_json::from_str(&held) {
                Ok(held) => held,
                Err(error) => {
                    tracing::error!(subscriptionId = %id, %error, "t3_webhook_held_unreadable");
                    inner.store.hold(&id, None)?;
                    continue;
                }
            };

            let cancel = inner.shutdown.child_token();
            inner.slots().insert(
                id.clone(),
                Slot {
                    owner_key: webhook.target.owner.key(),
                    batch: next,
                    fired,
                    held: true,
                    first_at: now,
                    last_at: now,
                    cancel: cancel.clone(),
                },
            );
            inner.tasks.spawn(Arc::clone(inner).run(id, cancel));
        }

        Ok(())
    }

    /// Drops the subscription's pending batch. A POST already in flight finishes but is not retried.
    pub fn cancel(&self, id: &str) {
        if let Some(slot) = self.0.slots().remove(id) {
            slot.cancel.cancel();
        }
    }

    pub fn pending_count(&self) -> usize {
        self.0.slots().len()
    }

    pub async fn close(&self) {
        {
            // No wake can add a task once this lock is released.
            let _slots = self.0.slots();
            self.0.shutdown.cancel();
        }
        self.0.tasks.close();
        self.0.tasks.wait().await;
        self.0.slots().clear();
    }
}

impl Inner {
    fn slots(&self) -> MutexGuard<'_, HashMap<String, Slot>> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn run(self: Arc<Self>, id: String, cancel: CancellationToken) {
        loop {
            let Some((owner_key, fired)) = self.next_fired(&id, &cancel).await else {
                return;
            };
            let settled = match self.deliver(&id, &cancel, &owner_key, fired).await {
                Ok(settled) => settled,
                Err(error) => {
                    tracing::warn!(subscriptionId = %id, %error, "t3_webhook_delivery_error");
                    true
                }
            };

            let mut slots = self.slots();
            if !settled || self.removed(&cancel) {
                return;
            }
            let Some(slot) = slots.get_mut(&id) else {
                return;
            };
            slot.fired = None;
            if slot.held {
                self.mirror(&id, slot);
                slot.held = !slot.batch.is_empty();
            }
            if slot.batch.is_empty() {
                slots.remove(&id);
                return;
            }
            slot.first_at = Instant::now();
        }
    }

    /// Whether the subscription was cancelled, rather than everything shut down.
    fn removed(&self, cancel: &CancellationToken) -> bool {
        cancel.is_cancelled() && !self.shutdown.is_cancelled()
    }

    /// Keeps the slot's wakes in the store until they are settled, when their owner is a grant.
    fn hold(&self, id: &str) {
        if let Some(slot) = self.slots().get_mut(id) {
            slot.held = true;
            self.mirror(id, slot);
        }
    }

    /// Writes what the slot still has to deliver. The owner's own answers leave the slot here, because
    /// they are only known for a while and not after a restart.
    fn mirror(&self, id: &str, slot: &mut Slot) {
        self.drop_self_actions(&mut slot.batch, &slot.owner_key);
        if let Some(fired) = &mut slot.fired {
            self.drop_self_actions(&mut fired.batch, &slot.owner_key);
        }
        slot.fired.take_if(|fired| fired.batch.is_empty());

        let empty = slot.fired.is_none() && slot.batch.is_empty();
        let held = Held {
            fired: slot.fired.clone(),
            next: slot.batch.clone(),
        };
        let stored = serde_json::to_string(&held)
            .map_err(anyhow::Error::from)
            .and_then(|wake| self.store.hold(id, (!empty).then_some(&wake)));
        if let Err(error) = stored {
            tracing::error!(subscriptionId = %id, %error, "t3_webhook_hold_error");
        }
    }

    fn drop_self_actions(&self, batch: &mut Batch, owner_key: &str) {
        batch.entries.retain(|entry| {
            entry
                .request_id
                .as_ref()
                .is_none_or(|request_id| !(self.is_self_action)(request_id, owner_key))
        });
    }

    /// The batch a restart interrupted, or the next one once its coalescing window ends. `None` once
    /// the subscription is cancelled.
    async fn next_fired(&self, id: &str, cancel: &CancellationToken) -> Option<(String, Fired)> {
        loop {
            let due = {
                let mut slots = self.slots();
                if cancel.is_cancelled() {
                    return None;
                }
                let slot = slots.get_mut(id)?;
                if let Some(fired) = &slot.fired {
                    return Some((slot.owner_key.clone(), fired.clone()));
                }
                let due = (slot.last_at.max(slot.first_at) + self.timing.quiet_window)
                    .min(slot.first_at + self.timing.max_coalesce);
                if due <= Instant::now() {
                    let fired = Fired {
                        event_id: format!("evt_{}", Uuid::new_v4()),
                        batch: std::mem::take(&mut slot.batch),
                    };
                    slot.fired = Some(fired.clone());
                    if slot.held {
                        self.mirror(id, slot);
                    }

                    return Some((slot.owner_key.clone(), fired));
                }

                due
            };

            tokio::select! {
                () = cancel.cancelled() => return None,
                () = sleep_until(due) => {}
            }
        }
    }

    /// Returns false if it was cancelled before the batch was delivered or given up.
    async fn deliver(
        &self,
        id: &str,
        cancel: &CancellationToken,
        owner_key: &str,
        Fired {
            event_id,
            mut batch,
        }: Fired,
    ) -> Result<bool> {
        // Decided when the batch fires: the answer may be recorded after its milestone arrives.
        self.drop_self_actions(&mut batch, owner_key);
        if batch.is_empty() {
            return Ok(true);
        }

        let mut body = None;
        let mut retries = self.timing.retry_delays.iter();
        let mut attempt = 0_u64;

        loop {
            let Some(webhook) = self.authorize(id, cancel).await? else {
                return Ok(!cancel.is_cancelled());
            };
            let now_ms = (self.clock)();
            if body.is_none() && self.already_read(&webhook, batch.last_at_ms)? {
                return Ok(true);
            }

            let body = match &mut body {
                Some(body) => body,
                none => none.insert(payload(&webhook, &event_id, &batch, now_ms)?),
            };
            attempt += 1;
            let answer = tokio::select! {
                () = self.shutdown.cancelled() => return Ok(false),
                answer = self.attempt(&webhook, &event_id, body, now_ms) => answer,
            };

            let (outcome, name) = match answer {
                Attempt::Accepted => (Outcome::Accepted, "accepted"),
                Attempt::Drop => (Outcome::Failed, "drop"),
                Attempt::Gone => return self.remove(&webhook, "gone").map(|()| true),
                Attempt::Retry => match retries.next() {
                    Some(delay) => tokio::select! {
                        () = cancel.cancelled() => return Ok(false),
                        () = sleep(*delay) => continue,
                    },
                    None => (Outcome::Failed, "failed"),
                },
            };
            let last = LastDelivery {
                outcome,
                event_id,
                at_ms: now_ms,
            };
            self.store.record_delivery(id, &last)?;

            // As the TypeScript server logs it, so existing log filters match.
            let host = callback_host(&webhook.target.url);
            if name == "failed" {
                tracing::warn!(
                    subscriptionId = %id, %host, outcome = name, attempt, "t3_webhook_delivered"
                );
            } else {
                tracing::info!(
                    subscriptionId = %id, %host, outcome = name, attempt, "t3_webhook_delivered"
                );
            }

            return Ok(true);
        }
    }

    /// The subscription, re-read and authorized for one POST. Unsubscribing, renewing, expiring or
    /// losing authorization since the last attempt all apply here. While the owner's authorization is
    /// unknown this waits without using up a delivery attempt.
    async fn authorize(&self, id: &str, cancel: &CancellationToken) -> Result<Option<Webhook>> {
        let [mut wait, longest] = self.timing.recheck_delays;

        loop {
            let Some(webhook) = self.current(id)? else {
                return Ok(None);
            };
            let liveness = tokio::select! {
                () = cancel.cancelled() => {
                    // A shutdown during the check leaves it unanswered too.
                    self.hold(id);

                    return Ok(None);
                }
                liveness = self.authority.check(&webhook.target.owner) => liveness,
            };
            match liveness {
                // The row may have changed while the issuer answered.
                Liveness::Active if cancel.is_cancelled() => return Ok(None),
                Liveness::Active => return self.current(id),
                Liveness::Inactive => {
                    self.remove(&webhook, "authorization_ended")?;

                    return Ok(None);
                }
                Liveness::Unknown => {}
            }

            self.hold(id);
            tracing::warn!(
                subscriptionId = %id, retryInMs = wait.as_millis(), "t3_webhook_deferred"
            );
            tokio::select! {
                () = cancel.cancelled() => return Ok(None),
                () = sleep(wait) => {}
            }
            wait = (wait * 2).min(longest);
        }
    }

    /// The stored subscription, removed first if it has expired.
    fn current(&self, id: &str) -> Result<Option<Webhook>> {
        let now_ms = (self.clock)();
        let Some(webhook) = self.store.webhook(id)? else {
            return Ok(None);
        };
        if !webhook.expired(now_ms) {
            return Ok(Some(webhook));
        }
        if self.store.delete_expired(id, now_ms)? {
            log_removed(&webhook, "authorization_ended");

            return Ok(None);
        }

        // Renewed in between.
        self.store.webhook(id)
    }

    fn remove(&self, webhook: &Webhook, reason: &str) -> Result<()> {
        self.store.delete(&webhook.id)?;
        log_removed(webhook, reason);

        Ok(())
    }

    /// Whether the owner's `webhook` inbox reader already passed the batch's last milestone.
    fn already_read(&self, webhook: &Webhook, last_at_ms: i64) -> Result<bool> {
        if webhook.target.event != EventName::Inbox {
            return Ok(false);
        }

        let key = webhook.target.owner.key();
        let passed = |principal: &str| -> Result<bool> {
            let cursor = self.store.get_inbox_cursor(principal, "webhook")?;

            Ok(cursor.is_some_and(|cursor| cursor.cursor_ms >= last_at_ms))
        };
        if passed(&key)? {
            return Ok(true);
        }

        match &webhook.filter.project_ids {
            Some(project_ids) => passed(&inbox_project_scope(&key, project_ids).1),
            None => Ok(false),
        }
    }

    async fn attempt(&self, webhook: &Webhook, event_id: &str, body: &str, now_ms: i64) -> Attempt {
        let posted = self
            .poster
            .post(Delivery {
                url: &webhook.target.url,
                secret: &webhook.secret,
                subscription_id: &webhook.id,
                webhook_id: event_id,
                timestamp: timestamp(now_ms),
                body,
            })
            .await;

        match posted {
            Ok(200..300) => Attempt::Accepted,
            Ok(410) => Attempt::Gone,
            Ok(429 | 500..) | Err(_) => Attempt::Retry,
            Ok(_) => Attempt::Drop,
        }
    }
}

fn wants(webhook: &Webhook, kind: &str, milestone: &Value, peers: &dyn Peers) -> bool {
    let listed = |ids: &[String], field: &str, same: &dyn Fn(&str, &str) -> bool| {
        milestone[field]
            .as_str()
            .is_some_and(|id| ids.iter().any(|listed| listed == id || same(listed, id)))
    };
    // A thread may be listed by its link. Only a linked machine's milestones name theirs, so one
    // without a name is this machine's.
    let links_to = |listed: &str, id: &str| {
        thread_link(listed).is_some_and(|(environment, thread)| {
            let here = match milestone["environmentId"].as_str() {
                Some(machine) => machine == environment,
                None => !peers.environments().contains(&environment),
            };
            thread == id && here
        })
    };

    match webhook.target.event {
        EventName::Inbox => {
            INBOX_WAKE_TYPES.contains(&kind)
                && webhook
                    .filter
                    .project_ids
                    .as_ref()
                    .is_none_or(|ids| listed(ids, "projectId", &|a, b| peers.same_project(a, b)))
        }
        EventName::Thread => webhook
            .filter
            .thread_ids
            .as_ref()
            .is_some_and(|ids| listed(ids, "threadId", &links_to)),
    }
}

/// `thread.run_settled` becomes `run_settled`, and `pr.watch_wake` becomes `pr_watch_wake`.
fn milestone_kind(kind: &str) -> String {
    kind.strip_prefix("thread.")
        .map_or_else(|| kind.replace('.', "_"), str::to_owned)
}

/// Pointer only: kinds and counts, never thread content.
fn payload(webhook: &Webhook, event_id: &str, batch: &Batch, now_ms: i64) -> Result<String> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Payload<'a> {
        event_id: &'a str,
        name: EventName,
        timestamp: String,
        data: Data<'a>,
        cursor: Option<()>,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Data<'a> {
        kinds: Vec<&'a str>,
        count: usize,
        truncated: bool,
        next: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        thread_ids: Option<&'a [String]>,
    }

    let mut seen = HashSet::new();
    let event = webhook.target.event;

    Ok(serde_json::to_string(&Payload {
        event_id,
        name: event,
        timestamp: iso(now_ms),
        data: Data {
            kinds: batch
                .entries
                .iter()
                .map(|entry| entry.kind.as_str())
                .filter(|kind| seen.insert(*kind))
                .collect(),
            count: batch.entries.len() + batch.overflow,
            truncated: batch.truncated,
            next: match event {
                EventName::Inbox => "Call t3_inbox.",
                EventName::Thread => "Call t3_thread_read.",
            },
            thread_ids: match event {
                EventName::Inbox => None,
                EventName::Thread => Some(webhook.filter.thread_ids.as_deref().unwrap_or_default()),
            },
        },
        cursor: None,
    })?)
}

pub(crate) fn iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn log_removed(webhook: &Webhook, reason: &str) {
    tracing::info!(
        subscriptionId = %webhook.id, host = %callback_host(&webhook.target.url), reason,
        "t3_webhook_removed"
    );
}

/// The callback's host for logs, never its path or query.
fn callback_host(url: &str) -> String {
    url::Url::parse(url).map_or_else(
        |_| "invalid".into(),
        |url| url[Position::BeforeHost..Position::AfterPort].to_owned(),
    )
}

#[cfg(test)]
mod tests;
