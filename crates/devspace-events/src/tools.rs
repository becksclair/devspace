//! The three flat webhook tools, for clients without native MCP Events.

use serde::Serialize;
use serde_json::{Map, Value, json};
use url::Url;

use crate::{
    dispatcher::iso,
    native::{MAX_FILTER_IDS, MAX_ID_LENGTH},
    principal::{Principal, UNBOUND_REFUSAL},
    store::{EventName, Filter, Origin, Outcome, Target, Webhook},
    subscriptions::{ENDED, SubscribeError, Subscriptions, UNCONFIRMED},
    webhook::secret_problem,
};

/// The webhook tools in catalog order.
pub const WEBHOOK_TOOL_NAMES: [&str; 3] = [
    "t3_subscribe_webhook",
    "t3_unsubscribe_webhook",
    "t3_list_webhooks",
];

const MIN_TTL_MS: i64 = 60_000;
const MAX_TTL_MS: i64 = 365 * 24 * 60 * 60 * 1000;

pub(crate) fn definitions() -> Vec<Value> {
    serde_json::from_str(include_str!("tools.json")).expect("tools.json is valid")
}

pub(crate) async fn call(
    subscriptions: &Subscriptions,
    name: &str,
    args: &Value,
    principal: &Principal,
) -> Value {
    let empty = Map::new();
    let input = Input {
        tool: name,
        args: args.as_object().unwrap_or(&empty),
    };
    let result = match name {
        "t3_subscribe_webhook" => subscribe(subscriptions, &input, principal).await,
        "t3_unsubscribe_webhook" => unsubscribe(subscriptions, &input, principal).await,
        "t3_list_webhooks" => list(subscriptions, principal),
        _ => Err(format!("Tool {name} not found")),
    };

    result.unwrap_or_else(
        |message| json!({"isError": true, "content": [{"type": "text", "text": message}]}),
    )
}

async fn subscribe(
    subscriptions: &Subscriptions,
    input: &Input<'_>,
    principal: &Principal,
) -> Result<Value, String> {
    let url = input.required("url", 2048)?;
    let secret = input.required("secret", 200)?;
    let project_ids = input.ids("project_ids")?;
    let thread_ids = input.ids("thread_ids")?;
    let ttl_ms = input.ttl()?;

    if matches!(principal, Principal::Unbound { .. }) {
        return Err(UNBOUND_REFUSAL.into());
    }
    if project_ids.is_some() && thread_ids.is_some() {
        return Err("Pass project_ids or thread_ids, not both.".into());
    }
    if let Some(problem) = secret_problem(secret, true) {
        return Err(problem.into());
    }
    let url = subscriptions
        .client
        .policy
        .validate(url)
        .map_err(|refusal| refusal.to_string())?;

    let target = Target {
        owner: principal.clone(),
        event: if thread_ids.is_some() {
            EventName::Thread
        } else {
            EventName::Inbox
        },
        url: url.into(),
    };
    let filter = Filter {
        project_ids,
        thread_ids,
    };
    let saved = subscriptions
        .subscribe(target, secret.to_owned(), Origin::Tool, filter, ttl_ms)
        .await
        .map_err(|error| match error {
            SubscribeError::Ended => ENDED.into(),
            SubscribeError::Unconfirmed => UNCONFIRMED.into(),
            SubscribeError::LimitReached => format!(
                "You already have {} active webhook subscriptions. Remove one with t3_unsubscribe_webhook first.",
                subscriptions.max_per_owner
            ),
            SubscribeError::Store(error) => store_failure(&error),
            SubscribeError::Verification(_) => "Callback verification failed.".into(),
        })?;

    #[derive(Serialize)]
    struct Output {
        subscription: Summary,
        created: bool,
    }

    Ok(success(&Output {
        subscription: Summary::of(saved.webhook),
        created: saved.created,
    }))
}

async fn unsubscribe(
    subscriptions: &Subscriptions,
    input: &Input<'_>,
    principal: &Principal,
) -> Result<Value, String> {
    let ids = match (input.text("id", 200)?, input.text("url", 2048)?) {
        (Some(id), None) => subscriptions
            .unsubscribe_id(principal, id)
            .await
            .map(Vec::from_iter),
        (None, Some(url)) => {
            let url = Url::parse(url).map_or_else(|_| url.to_owned(), String::from);
            subscriptions.unsubscribe_url(principal, &url).await
        }
        _ => return Err("Pass exactly one of id or url.".into()),
    }
    .map_err(|error| store_failure(&error))?;

    Ok(success(&json!({"removed": ids.len(), "ids": ids})))
}

fn list(subscriptions: &Subscriptions, principal: &Principal) -> Result<Value, String> {
    let webhooks: Vec<_> = subscriptions
        .active_of(principal)
        .map_err(|error| store_failure(&error))?
        .into_iter()
        .map(Summary::of)
        .collect();

    Ok(success(&json!({"webhooks": webhooks})))
}

/// What a caller may see of its subscription: no secret and no callback path.
#[derive(Serialize)]
struct Summary {
    id: String,
    event_name: EventName,
    origin: Origin,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread_ids: Option<Vec<String>>,
    created_at: String,
    expires_at: Option<String>,
    last_delivery_outcome: Option<Outcome>,
    last_delivery_event_id: Option<String>,
    last_delivery_at: Option<String>,
}

impl Summary {
    fn of(webhook: Webhook) -> Self {
        let url = Url::parse(&webhook.target.url).map_or_else(
            |_| "invalid".into(),
            |url| {
                let port = url
                    .port()
                    .map(|port| format!(":{port}"))
                    .unwrap_or_default();
                let host = url.host_str().unwrap_or_default();

                format!("{}://{host}{port}/…", url.scheme())
            },
        );
        let (outcome, event_id, at) = match webhook.last_delivery {
            Some(last) => (
                Some(last.outcome),
                Some(last.event_id),
                Some(iso(last.at_ms)),
            ),
            None => (None, None, None),
        };

        Self {
            id: webhook.id,
            event_name: webhook.target.event,
            origin: webhook.origin,
            url,
            project_ids: webhook.filter.project_ids,
            thread_ids: webhook.filter.thread_ids,
            created_at: iso(webhook.created_at_ms),
            expires_at: webhook.expires_at_ms.map(iso),
            last_delivery_outcome: outcome,
            last_delivery_event_id: event_id,
            last_delivery_at: at,
        }
    }
}

fn success(output: &impl Serialize) -> Value {
    let structured = serde_json::to_value(output).unwrap_or_default();

    json!({
        "content": [{"type": "text", "text": structured.to_string()}],
        "structuredContent": structured,
    })
}

fn store_failure(error: &anyhow::Error) -> String {
    tracing::error!(%error, "t3_webhook_store_error");
    "The webhook request failed.".into()
}

/// Tool arguments, checked against the published input schema.
struct Input<'a> {
    tool: &'a str,
    args: &'a Map<String, Value>,
}

impl<'a> Input<'a> {
    fn invalid(&self, key: &str, expected: &str) -> String {
        format!(
            "Input validation error: Invalid arguments for tool {}: {key}: expected {expected}",
            self.tool
        )
    }

    fn text(&self, key: &str, max: usize) -> Result<Option<&'a str>, String> {
        let Some(value) = self.args.get(key) else {
            return Ok(None);
        };

        value
            .as_str()
            .filter(|text| (1..=max).contains(&text.encode_utf16().count()))
            .map(Some)
            .ok_or_else(|| self.invalid(key, &format!("a string of 1 to {max} characters")))
    }

    fn required(&self, key: &str, max: usize) -> Result<&'a str, String> {
        self.text(key, max)?
            .ok_or_else(|| self.invalid(key, "a string, received undefined"))
    }

    fn ids(&self, key: &str) -> Result<Option<Vec<String>>, String> {
        let Some(value) = self.args.get(key) else {
            return Ok(None);
        };

        crate::native::id_list(value).map(Some).ok_or_else(|| {
            self.invalid(
                key,
                &format!(
                    "an array of 1 to {MAX_FILTER_IDS} strings of 1 to {MAX_ID_LENGTH} characters"
                ),
            )
        })
    }

    fn ttl(&self) -> Result<Option<i64>, String> {
        let Some(value) = self.args.get("ttl_ms") else {
            return Ok(None);
        };

        value
            .as_f64()
            .filter(|ttl| ttl.fract() == 0.0)
            .map(|ttl| ttl as i64)
            .filter(|ttl| (MIN_TTL_MS..=MAX_TTL_MS).contains(ttl))
            .map(Some)
            .ok_or_else(|| {
                self.invalid(
                    "ttl_ms",
                    &format!("an integer from {MIN_TTL_MS} to {MAX_TTL_MS}"),
                )
            })
    }
}
