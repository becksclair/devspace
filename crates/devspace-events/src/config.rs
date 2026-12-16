use std::time::Duration;

use anyhow::{Result, bail};
use serde_json::{Map, Value};
use url::Url;

/// The validated `t3.events` block of config.json.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventsConfig {
    pub enabled: bool,
    /// Quiet time after the last milestone before a coalesced webhook goes out.
    pub quiet_window: Duration,
    /// Longest a coalesced webhook waits after its first milestone.
    pub max_coalesce: Duration,
    pub webhook_timeout: Duration,
    pub max_subscriptions_per_principal: u32,
    /// When set, the only callback hostnames accepted (lowercase, exact match).
    pub allowed_webhook_hosts: Option<Vec<String>>,
}

impl Default for EventsConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            quiet_window: Duration::from_millis(1500),
            max_coalesce: Duration::from_millis(5000),
            webhook_timeout: Duration::from_millis(8000),
            max_subscriptions_per_principal: 10,
            allowed_webhook_hosts: None,
        }
    }
}

const KEYS: [&str; 6] = [
    "enabled",
    "quietWindowMs",
    "maxCoalesceMs",
    "webhookTimeoutMs",
    "maxSubscriptionsPerPrincipal",
    "allowedWebhookHosts",
];

impl EventsConfig {
    /// Parses the block. `null` means the disabled defaults.
    ///
    /// # Errors
    ///
    /// Refuses unknown keys and values out of range.
    pub fn from_json(value: &Value) -> Result<Self> {
        if value.is_null() {
            return Ok(Self::default());
        }
        let Some(raw) = value.as_object() else {
            bail!("Invalid t3.events in config.json: expected an object");
        };
        if let Some(key) = raw.keys().find(|key| !KEYS.contains(&key.as_str())) {
            bail!("Invalid t3.events.{key} in config.json: unknown setting");
        }

        let enabled = match raw.get("enabled") {
            None => false,
            Some(Value::Bool(enabled)) => *enabled,
            Some(_) => bail!("Invalid t3.events.enabled in config.json: expected a boolean"),
        };
        let quiet = integer(raw, "quietWindowMs", 1500, 100, 60_000)?;
        let max = integer(raw, "maxCoalesceMs", 5000, 100, 300_000)?;
        if max < quiet {
            bail!(
                "Invalid t3.events.maxCoalesceMs in config.json: must be at least t3.events.quietWindowMs"
            );
        }

        Ok(Self {
            enabled,
            quiet_window: Duration::from_millis(quiet.into()),
            max_coalesce: Duration::from_millis(max.into()),
            webhook_timeout: Duration::from_millis(
                integer(raw, "webhookTimeoutMs", 8000, 1000, 60_000)?.into(),
            ),
            max_subscriptions_per_principal: integer(
                raw,
                "maxSubscriptionsPerPrincipal",
                10,
                1,
                1000,
            )?,
            allowed_webhook_hosts: hosts(raw.get("allowedWebhookHosts"))?,
        })
    }
}

fn integer(raw: &Map<String, Value>, key: &str, default: u32, min: u32, max: u32) -> Result<u32> {
    let Some(entry) = raw.get(key) else {
        return Ok(default);
    };

    entry
        .as_f64()
        .filter(|number| {
            number.fract() == 0.0 && (f64::from(min)..=f64::from(max)).contains(number)
        })
        .map(|number| number as u32)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Invalid t3.events.{key} in config.json: expected an integer from {min} to {max}"
            )
        })
}

/// An empty list would refuse every callback, so it is an error.
fn hosts(value: Option<&Value>) -> Result<Option<Vec<String>>> {
    let entries = match value {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(entries)) if !entries.is_empty() => entries,
        Some(_) => bail!(
            "Invalid t3.events.allowedWebhookHosts in config.json: expected a non-empty array of hostnames"
        ),
    };

    entries
        .iter()
        .map(|entry| {
            let host = entry.as_str().unwrap_or_default().trim().to_lowercase();
            let host = host.strip_suffix('.').unwrap_or(&host).to_owned();
            let parsed = Url::parse(&format!("https://{host}/")).ok();
            if host.is_empty() || parsed.as_ref().and_then(Url::host_str) != Some(&host) {
                bail!("Invalid t3.events.allowedWebhookHosts entry in config.json: {entry}");
            }

            Ok(host)
        })
        .collect::<Result<Vec<_>>>()
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_defaults_and_overrides() {
        assert_eq!(
            EventsConfig::from_json(&Value::Null).unwrap(),
            EventsConfig::default()
        );
        assert_eq!(
            EventsConfig::from_json(&json!({})).unwrap(),
            EventsConfig::default()
        );
        assert_eq!(
            EventsConfig::from_json(&json!({
                "enabled": true, "quietWindowMs": 1000, "maxCoalesceMs": 1000,
                "webhookTimeoutMs": 5000, "maxSubscriptionsPerPrincipal": 3,
                "allowedWebhookHosts": [" Hooks.Example.NET. ", "api.x.ai"],
            }))
            .unwrap(),
            EventsConfig {
                enabled: true,
                quiet_window: Duration::from_secs(1),
                max_coalesce: Duration::from_secs(1),
                webhook_timeout: Duration::from_secs(5),
                max_subscriptions_per_principal: 3,
                allowed_webhook_hosts: Some(vec!["hooks.example.net".into(), "api.x.ai".into()]),
            }
        );
    }

    #[test]
    fn refuses_invalid_settings() {
        for (value, message) in [
            (json!([]), "t3.events in config.json: expected an object"),
            (
                json!({"retries": 3}),
                "t3.events.retries in config.json: unknown setting",
            ),
            (json!({"enabled": "yes"}), "expected a boolean"),
            (json!({"enabled": null}), "expected a boolean"),
            (json!({"quietWindowMs": 0}), "from 100 to 60000"),
            (json!({"webhookTimeoutMs": 1500.5}), "webhookTimeoutMs"),
            (
                json!({"maxSubscriptionsPerPrincipal": "10"}),
                "maxSubscriptionsPerPrincipal",
            ),
            (
                json!({"quietWindowMs": 3000, "maxCoalesceMs": 2000}),
                "at least t3.events.quietWindowMs",
            ),
            (json!({"allowedWebhookHosts": []}), "non-empty array"),
            (
                json!({"allowedWebhookHosts": "hooks.example.net"}),
                "non-empty array",
            ),
            (
                json!({"allowedWebhookHosts": ["https://hooks.example.net"]}),
                "entry",
            ),
            (
                json!({"allowedWebhookHosts": ["hooks.example.net:443"]}),
                "entry",
            ),
            (json!({"allowedWebhookHosts": [""]}), "entry"),
        ] {
            let error = EventsConfig::from_json(&value).unwrap_err().to_string();
            assert!(error.contains(message), "{value}: {error}");
        }
    }
}
