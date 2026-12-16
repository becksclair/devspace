//! The native MCP Events surface, answered through the kit's `/mcp` interceptor.

use std::{sync::Arc, sync::LazyLock};

use http::request::Parts;
use mcp_kit::{
    BoxFuture,
    auth::AuthContext,
    events::{
        EventDescriptor, EventsBackend, EventsError, SubscribeParams, Subscription, TtlRequest,
        UnsubscribeParams,
    },
};
use serde_json::{Map, Value};

use crate::{
    dispatcher::iso,
    principal::{Principal, UNBOUND_REFUSAL},
    store::{EventName, Filter, Origin, Target},
    subscriptions::{ENDED, SubscribeError, Subscriptions, UNCONFIRMED},
    webhook::VerifyError,
};

const MIN_TTL_MS: i64 = 60_000;
const DEFAULT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub(crate) const MAX_FILTER_IDS: usize = 100;
pub(crate) const MAX_ID_LENGTH: usize = 200;

const SERVER_ERROR: i64 = -32000;
const VERIFICATION_FAILED: i64 = -32044;

static EVENTS: LazyLock<Vec<EventDescriptor>> = LazyLock::new(|| {
    let events: Vec<Value> =
        serde_json::from_str(include_str!("events.json")).expect("events.json is valid");

    events
        .into_iter()
        .map(|event| {
            let text = |field: &str| event[field].as_str().unwrap_or_default().to_owned();

            EventDescriptor {
                name: text("name"),
                description: text("description"),
                delivery: vec!["webhook".into()],
                input_schema: event["inputSchema"].clone(),
                payload_schema: event["payloadSchema"].clone(),
            }
        })
        .collect()
});

/// Serves `events/list`, `events/subscribe` and `events/unsubscribe`.
pub(crate) struct Backend(pub Arc<Subscriptions>);

impl EventsBackend for Backend {
    fn list<'a>(
        &'a self,
        _request: &'a Parts,
    ) -> BoxFuture<'a, Result<Vec<EventDescriptor>, EventsError>> {
        Box::pin(std::future::ready(Ok(EVENTS.clone())))
    }

    fn subscribe<'a>(
        &'a self,
        request: &'a Parts,
        params: SubscribeParams,
    ) -> BoxFuture<'a, Result<Subscription, EventsError>> {
        Box::pin(async move {
            let target = self.target(request, &params.name, &params.url)?;
            let filter = filter(target.event, &params.arguments)?;
            let ttl_ms = match params.ttl {
                TtlRequest::Default | TtlRequest::NoExpiry => DEFAULT_TTL_MS,
                TtlRequest::Millis(ttl) => {
                    i64::try_from(ttl).map_or(MAX_TTL_MS, |ttl| ttl.clamp(MIN_TTL_MS, MAX_TTL_MS))
                }
            };
            let secret = params.secret.expose().to_string();
            let saved = self
                .0
                .subscribe(target, secret, Origin::Mcp, filter, Some(ttl_ms))
                .await
                .map_err(|error| self.failure(error))?;

            Ok(Subscription {
                id: saved.webhook.id,
                refresh_before: saved.webhook.expires_at_ms.map(iso),
                cursor: None,
                truncated: false,
            })
        })
    }

    fn unsubscribe<'a>(
        &'a self,
        request: &'a Parts,
        params: UnsubscribeParams,
    ) -> BoxFuture<'a, Result<(), EventsError>> {
        Box::pin(async move {
            let target = self.target(request, &params.name, &params.url)?;
            self.0.unsubscribe(&target).await.map_err(store_failure)?;

            Ok(())
        })
    }
}

impl Backend {
    fn target(&self, request: &Parts, name: &str, url: &str) -> Result<Target, EventsError> {
        let event = EventName::ALL
            .into_iter()
            .find(|event| event.as_str() == name)
            .ok_or_else(|| {
                let name: String = name.chars().take(100).collect();
                EventsError::invalid_params(format!("Unsupported event: {name}"))
            })?;
        let auth = request.extensions.get::<AuthContext>().ok_or_else(|| {
            EventsError::invalid_params("Event subscriptions need an authenticated request.")
        })?;
        let owner = Principal::from_auth(auth, &self.0.authority.issuer);
        if matches!(owner, Principal::Unbound { .. }) {
            return Err(EventsError::invalid_params(UNBOUND_REFUSAL));
        }
        let url = self
            .0
            .client
            .policy
            .validate(url)
            .map_err(|refusal| EventsError::invalid_params(refusal.to_string()))?;

        Ok(Target {
            owner,
            event,
            url: url.into(),
        })
    }

    fn failure(&self, error: SubscribeError) -> EventsError {
        let verification = |reason: String| {
            EventsError::new(
                VERIFICATION_FAILED,
                format!("Callback verification failed{reason}"),
            )
        };

        match error {
            SubscribeError::Verification(VerifyError::Refused(refusal)) => {
                EventsError::invalid_params(refusal.to_string())
            }
            SubscribeError::Verification(VerifyError::Unreachable) => {
                verification(": the callback could not be reached.".into())
            }
            SubscribeError::Verification(VerifyError::Rejected(status)) => {
                verification(format!(" (HTTP {status})."))
            }
            SubscribeError::Ended => EventsError::invalid_params(ENDED),
            SubscribeError::Unconfirmed => EventsError::new(SERVER_ERROR, UNCONFIRMED),
            SubscribeError::LimitReached => EventsError::new(
                SERVER_ERROR,
                format!(
                    "This client already has {} active subscriptions.",
                    self.0.max_per_owner
                ),
            ),
            SubscribeError::Store(error) => store_failure(error),
        }
    }
}

fn store_failure(error: anyhow::Error) -> EventsError {
    tracing::error!(%error, "t3_webhook_store_error");
    EventsError::new(SERVER_ERROR, "The event request failed.")
}

fn filter(event: EventName, arguments: &Map<String, Value>) -> Result<Filter, EventsError> {
    let key = match event {
        EventName::Inbox => "projectIds",
        EventName::Thread => "threadIds",
    };
    if let Some(unknown) = arguments.keys().find(|name| *name != key) {
        let unknown: String = unknown.chars().take(100).collect();
        return Err(EventsError::invalid_params(format!(
            "{} does not accept the argument {unknown}.",
            event.as_str()
        )));
    }

    let ids = match (event, arguments.get(key)) {
        (EventName::Inbox, None) => return Ok(Filter::default()),
        (_, ids) => ids.and_then(id_list).ok_or_else(|| {
            EventsError::invalid_params(format!(
                "arguments.{key} must be a non-empty array of up to {MAX_FILTER_IDS} T3 ids."
            ))
        })?,
    };

    Ok(match event {
        EventName::Inbox => Filter {
            project_ids: Some(ids),
            thread_ids: None,
        },
        EventName::Thread => Filter {
            project_ids: None,
            thread_ids: Some(ids),
        },
    })
}

pub(crate) fn id_list(value: &Value) -> Option<Vec<String>> {
    let ids = value.as_array()?;
    if ids.is_empty() || ids.len() > MAX_FILTER_IDS {
        return None;
    }

    ids.iter()
        .map(|id| {
            id.as_str()
                .filter(|id| (1..=MAX_ID_LENGTH).contains(&id.encode_utf16().count()))
                .map(str::to_owned)
        })
        .collect()
}
