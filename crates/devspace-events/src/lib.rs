//! T3 push events: follows T3 Code's event streams and posts signed, coalesced webhooks to the
//! callers that subscribed, for as long as their authorization lasts.
//!
//! Open an [`EventStore`], build the T3 [`Bridge`](devspace_t3::Bridge) around it, then start an
//! [`EventsRuntime`]. Every delivery attempt first checks that the subscription's owner is still
//! authorized. An unanswered check keeps the subscription and sends nothing.
//!
//! While an issuer does not answer about a grant, that subscription's wake is also held in the
//! database, so it outlives a restart. It is sent once the grant is confirmed, and dropped when the
//! subscription is. A restart can still lose or repeat a wake:
//!
//! - Wakes of the last few seconds that no check has found unanswered yet are lost in a crash, and
//!   on a restart if they are still coalescing. So are the retries of a callback that fails while
//!   the issuer answers. The TypeScript server loses the same ones.
//! - A restart during the POST of a held wake sends it again with the same `webhook-id`.
//! - While the TypeScript server runs after a rollback, nothing wakes a grant's subscriptions.

mod config;
mod dispatcher;
mod follower;
mod linked;
mod native;
mod principal;
mod store;
mod subscriptions;
mod target;
#[cfg(test)]
mod testing;
mod tools;
mod webhook;

use std::{sync::Arc, time::Duration};

use anyhow::Result;
use devspace_t3::Bridge;
use mcp_kit::{auth::GrantStatusClient, events::EventsBackend};
use serde_json::{Map, Value};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub use config::EventsConfig;
pub use principal::{
    LEGACY_CHAIN_TOKEN_PREFIX, Liveness, LocalCredentials, Principal, STATIC_KEY_CLIENT_PREFIX,
};
pub use store::EventStore;
pub use tools::WEBHOOK_TOOL_NAMES;

use dispatcher::{Clock, Dispatcher, RECHECK_DELAYS, RETRY_DELAYS, SelfAction, Timing};
use follower::{Follower, Signal, Upstream};
use linked::{POLL_DELAYS, Peers, Poller};
use principal::Authority;
use subscriptions::{Subscriptions, TargetLocks};
use target::TargetPolicy;
use webhook::{Poster, WebhookClient};

const PRUNE_INTERVAL: Duration = Duration::from_secs(60 * 60);
const RECONNECT_DELAYS: [Duration; 2] = [Duration::from_millis(250), Duration::from_secs(15)];

pub struct EventsOptions {
    pub config: EventsConfig,
    pub store: Arc<EventStore>,
    /// DevSpace's own public origin. Callbacks to its host are refused.
    pub public_base_url: String,
    /// The issuer whose grants the gateway admits. Must match [`Principal::from_auth`]'s.
    pub issuer: String,
    pub bridge: Bridge,
    pub local: Arc<dyn LocalCredentials>,
    /// Without it, issuer grants cannot subscribe and their stored subscriptions wait.
    pub grants: Option<GrantStatusClient>,
}

/// Tests only. No setting maps to these.
#[derive(Clone, Default)]
pub struct TestSeams {
    /// Accept `http:` and loopback callbacks.
    pub allow_loopback_callbacks: bool,
    pub retry_delays: Option<Vec<Duration>>,
    /// First and longest wait between checks while an authorization is unknown.
    pub recheck_delays: Option<[Duration; 2]>,
}

/// A running event pipeline. Clones share it.
#[derive(Clone)]
pub struct EventsRuntime(Arc<Running>);

struct Running {
    subscriptions: Arc<Subscriptions>,
    follower: Arc<Follower>,
    shutdown: CancellationToken,
    tasks: TaskTracker,
}

/// What differs between production and this crate's tests.
struct Parts {
    upstream: Arc<dyn Upstream>,
    peers: Arc<dyn Peers>,
    is_self_action: SelfAction,
    reconnect_delays: [Duration; 2],
    seams: TestSeams,
}

impl EventsRuntime {
    /// Starts following T3 and delivering webhooks. The caller checks that T3 events are enabled.
    /// Must run inside a Tokio runtime.
    ///
    /// # Errors
    ///
    /// Returns an error if the store cannot be read or a URL in the options is invalid.
    pub async fn start(options: EventsOptions) -> Result<Self> {
        Self::start_with_test_seams(options, TestSeams::default()).await
    }

    /// [`EventsRuntime::start`] with test-only behavior.
    ///
    /// # Errors
    ///
    /// Returns an error if the store cannot be read or a URL in the options is invalid.
    pub async fn start_with_test_seams(options: EventsOptions, seams: TestSeams) -> Result<Self> {
        let actions = options.bridge.clone();
        let parts = Parts {
            upstream: Arc::new(options.bridge.clone()),
            peers: Arc::new(options.bridge),
            is_self_action: Arc::new(move |request_id, key| {
                actions.is_self_action(request_id, key)
            }),
            reconnect_delays: RECONNECT_DELAYS,
            seams,
        };
        let authority = Authority {
            issuer: options.issuer,
            local: options.local,
            grants: options.grants,
        };

        Self::assemble(
            options.config,
            options.store,
            &options.public_base_url,
            authority,
            parts,
        )
    }

    fn assemble(
        config: EventsConfig,
        store: Arc<EventStore>,
        public_base_url: &str,
        authority: Authority,
        parts: Parts,
    ) -> Result<Self> {
        let clock: Clock = Arc::new(|| chrono::Utc::now().timestamp_millis());
        let authority = Arc::new(authority);
        let client = WebhookClient {
            policy: TargetPolicy::new(public_base_url, config.allowed_webhook_hosts)?
                .allow_loopback(parts.seams.allow_loopback_callbacks),
            timeout: config.webhook_timeout,
        };
        let dispatcher = Dispatcher::new(
            Arc::clone(&store),
            Arc::clone(&authority),
            parts.is_self_action,
            Arc::clone(&parts.peers),
            Arc::new(client.clone()) as Arc<dyn Poster>,
            Timing {
                quiet_window: config.quiet_window,
                max_coalesce: config.max_coalesce,
                retry_delays: parts
                    .seams
                    .retry_delays
                    .unwrap_or_else(|| RETRY_DELAYS.to_vec()),
                recheck_delays: parts.seams.recheck_delays.unwrap_or(RECHECK_DELAYS),
            },
            Arc::clone(&clock),
        );

        store.prune(clock())?;
        dispatcher.restore()?;
        let wake = dispatcher.clone();
        let follower = Follower::start(
            parts.upstream,
            Arc::clone(&store),
            Arc::clone(&clock),
            parts.reconnect_delays,
            move |signal| match signal {
                Signal::Milestone(milestone) => wake.on_milestone(milestone),
                Signal::Gap => wake.on_gap(),
            },
        )?;
        let subscriptions = Arc::new(Subscriptions {
            store,
            dispatcher,
            authority,
            client,
            clock,
            max_per_owner: config.max_subscriptions_per_principal,
            locks: TargetLocks::default(),
        });

        let running = Running {
            subscriptions: Arc::clone(&subscriptions),
            follower,
            shutdown: CancellationToken::new(),
            tasks: TaskTracker::new(),
        };
        for environment in parts.peers.environments() {
            let wake = subscriptions.dispatcher.clone();
            let poller = Poller {
                environment,
                peers: Arc::clone(&parts.peers),
                store: Arc::clone(&subscriptions.store),
                clock: Arc::clone(&subscriptions.clock),
                delays: POLL_DELAYS,
                signal: Box::new(move |milestone| wake.on_milestone(milestone)),
            };
            running
                .tasks
                .spawn(poller.run(running.shutdown.child_token()));
        }
        let shutdown = running.shutdown.clone();
        running
            .tasks
            .spawn(async move { maintain(&subscriptions, &shutdown).await });

        Ok(Self(Arc::new(running)))
    }

    /// The webhook tools as MCP tool objects, with standard annotations.
    #[must_use]
    pub fn tool_definitions(&self) -> Vec<Value> {
        tools::definitions()
    }

    /// Calls one of [`WEBHOOK_TOOL_NAMES`] and answers an MCP `CallToolResult`, errors included.
    pub async fn call(&self, name: &str, args: Value, principal: &Principal) -> Value {
        tools::call(&self.0.subscriptions, name, &args, principal).await
    }

    /// Answers native `events/*` requests. Callers come from each request's
    /// [`AuthContext`](mcp_kit::auth::AuthContext).
    #[must_use]
    pub fn backend(&self) -> impl EventsBackend + use<> {
        native::Backend(Arc::clone(&self.0.subscriptions))
    }

    /// Counters for `/healthz`.
    ///
    /// # Errors
    ///
    /// Returns an error if the store cannot be read.
    pub fn health(&self) -> Result<Map<String, Value>> {
        let subscriptions = &self.0.subscriptions;
        let active = subscriptions.store.active_count((subscriptions.clock)())?;

        Ok(Map::from_iter([
            ("t3EventsActiveSubscriptions".into(), active.into()),
            (
                "t3EventsPendingCoalescers".into(),
                subscriptions.dispatcher.pending_count().into(),
            ),
            (
                "t3EventsUpstreamConnected".into(),
                self.0.follower.connected_count().into(),
            ),
        ]))
    }

    /// Deletes a revoked legacy grant's subscriptions and cancels their pending deliveries. Call it
    /// after the revocation commits. Returns how many were deleted.
    ///
    /// # Errors
    ///
    /// Returns an error if the store fails. Delivery checks still stop the revoked grant.
    pub fn cancel_legacy_chain(&self, chain_id: &str) -> Result<usize> {
        self.0.subscriptions.remove_owner(&Principal::LegacyChain {
            chain_id: chain_id.to_owned(),
        })
    }

    /// Stops following and delivering, and waits for both. Pending batches are dropped, except
    /// those held by an issuer outage.
    pub async fn close(&self) {
        self.0.shutdown.cancel();
        self.0.tasks.close();
        self.0.tasks.wait().await;
        self.0.follower.stop().await;
        self.0.subscriptions.dispatcher.close().await;
    }
}

async fn maintain(subscriptions: &Subscriptions, shutdown: &CancellationToken) {
    loop {
        tokio::select! {
            () = shutdown.cancelled() => return,
            () = tokio::time::sleep(PRUNE_INTERVAL) => {}
        }

        if let Err(error) = subscriptions.store.prune((subscriptions.clock)()) {
            tracing::warn!(%error, "t3_events_prune_error");
        }
    }
}

#[cfg(test)]
mod tests;
