//! Creates and removes subscriptions for both surfaces: native `events/*` and the webhook tools.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError, Weak},
};

use anyhow::Result;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

use crate::{
    dispatcher::{Clock, Dispatcher},
    principal::{Authority, Liveness, Principal},
    store::{EventName, EventStore, NewWebhook, Origin, Saved, Target, Webhook},
    webhook::{VerifyError, WebhookClient},
};

pub(crate) struct Subscriptions {
    pub store: Arc<EventStore>,
    pub dispatcher: Dispatcher,
    pub authority: Arc<Authority>,
    pub client: WebhookClient,
    pub clock: Clock,
    pub max_per_owner: u32,
    pub locks: TargetLocks,
}

pub(crate) enum SubscribeError {
    Verification(VerifyError),
    /// The owner's authorization ended while the request was in progress.
    Ended,
    /// The owner's authorization could not be checked.
    Unconfirmed,
    LimitReached,
    Store(anyhow::Error),
}

pub(crate) const ENDED: &str = "Your authorization ended before the subscription was saved. Reconnect DevSpace and subscribe again.";
pub(crate) const UNCONFIRMED: &str =
    "DevSpace could not confirm your authorization, so nothing was saved. Try again shortly.";

impl Subscriptions {
    /// Saves a subscription. `ttl_ms` of `None` lasts as long as the authorization. A native one is
    /// first verified by a challenge to its callback, which names the id it will have.
    pub async fn subscribe(
        &self,
        target: Target,
        secret: String,
        origin: Origin,
        filter: crate::store::Filter,
        ttl_ms: Option<i64>,
    ) -> Result<Saved, SubscribeError> {
        // One target at a time, so overlapping subscribes agree on one id.
        let _guard = self.locks.acquire(&target).await;
        let mut id = format!("whk_{}", Uuid::new_v4());

        if origin == Origin::Mcp {
            let existing = self
                .store
                .webhook_for(&target)
                .map_err(SubscribeError::Store)?;
            if let Some(existing) = existing {
                id = existing.id;
            }
            self.client
                .verify(&target.url, &id, &secret, (self.clock)())
                .await
                .map_err(SubscribeError::Verification)?;
        }

        // The authorization may have ended during the challenge or while waiting for the lock.
        match self.authority.check(&target.owner).await {
            Liveness::Active => {}
            Liveness::Inactive => return Err(SubscribeError::Ended),
            Liveness::Unknown => return Err(SubscribeError::Unconfirmed),
        }

        let now_ms = (self.clock)();
        let existing = self
            .store
            .webhook_for(&target)
            .map_err(SubscribeError::Store)?;
        if let Some(expired) = existing.filter(|webhook| webhook.expired(now_ms)) {
            self.dispatcher.cancel(&expired.id);
        }

        self.store
            .upsert(
                &NewWebhook {
                    id,
                    target,
                    secret,
                    origin,
                    filter,
                    expires_at_ms: ttl_ms.map(|ttl| now_ms + ttl),
                },
                now_ms,
                self.max_per_owner,
            )
            .map_err(SubscribeError::Store)?
            .ok_or(SubscribeError::LimitReached)
    }

    /// Removes one target. Waits for a subscribe in progress, so this removal is not undone by it.
    pub async fn unsubscribe(&self, target: &Target) -> Result<Option<String>> {
        let _guard = self.locks.acquire(target).await;
        let Some(webhook) = self.store.webhook_for(target)? else {
            return Ok(None);
        };

        Ok(self.remove(&webhook.id)?.then_some(webhook.id))
    }

    /// Removes the owner's subscriptions to `url`, whatever their event. Holds every target until all
    /// are gone, so none is subscribed again halfway.
    pub async fn unsubscribe_url(&self, owner: &Principal, url: &str) -> Result<Vec<String>> {
        let targets = EventName::ALL.map(|event| Target {
            owner: owner.clone(),
            event,
            url: url.to_owned(),
        });
        let mut guards = Vec::new();
        for target in &targets {
            guards.push(self.locks.acquire(target).await);
        }

        let mut removed = Vec::new();
        for target in &targets {
            if let Some(webhook) = self.store.webhook_for(target)?
                && self.remove(&webhook.id)?
            {
                removed.push(webhook.id);
            }
        }

        Ok(removed)
    }

    /// Removes the owner's subscription `id`. Another owner's subscription is left alone.
    pub async fn unsubscribe_id(&self, owner: &Principal, id: &str) -> Result<Option<String>> {
        let Some(webhook) = self.store.webhook(id)? else {
            return Ok(None);
        };
        if webhook.target.owner != *owner {
            return Ok(None);
        }

        let _guard = self.locks.acquire(&webhook.target).await;
        // Another subscription may have replaced this one by now, so only its id is removed.
        Ok(self.remove(id)?.then_some(webhook.id))
    }

    pub fn active_of(&self, owner: &Principal) -> Result<Vec<Webhook>> {
        let now_ms = (self.clock)();
        let mut webhooks = self.store.webhooks_of(owner)?;
        webhooks.retain(|webhook| !webhook.expired(now_ms));

        Ok(webhooks)
    }

    /// Deletes every subscription of an owner whose authorization is known to have ended.
    pub fn remove_owner(&self, owner: &Principal) -> Result<usize> {
        let mut removed = 0;
        for webhook in self.store.webhooks_of(owner)? {
            removed += usize::from(self.remove(&webhook.id)?);
        }

        Ok(removed)
    }

    fn remove(&self, id: &str) -> Result<bool> {
        let removed = self.store.delete(id)?;
        self.dispatcher.cancel(id);

        Ok(removed)
    }
}

/// One fair lock per subscription target, shared by both surfaces.
#[derive(Default)]
pub(crate) struct TargetLocks(Mutex<HashMap<Target, Weak<AsyncMutex<()>>>>);

impl TargetLocks {
    async fn acquire(&self, target: &Target) -> OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            locks.retain(|_, lock| lock.strong_count() > 0);

            match locks.get(target).and_then(Weak::upgrade) {
                Some(lock) => lock,
                None => {
                    let lock = Arc::default();
                    locks.insert(target.clone(), Arc::downgrade(&lock));
                    lock
                }
            }
        };

        lock.lock_owned().await
    }
}
