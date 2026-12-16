//! The gateway's role config file: where it listens and which machines it
//! routes to. The format is shared with the TypeScript gateway.

use std::{
    collections::HashSet,
    env,
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use url::Url;

use crate::{
    node_client::allows_plain_http,
    settings::{dev_profile, process_env},
};

#[derive(Debug)]
pub struct GatewayConfig {
    pub host: String,
    pub port: u16,
    pub public_base_url: String,
    pub state_dir: PathBuf,
    pub machines: Vec<MachineConfig>,
}

#[derive(Debug)]
pub struct MachineConfig {
    pub id: String,
    pub display_name: String,
    pub aliases: Vec<String>,
    pub canonical: bool,
    pub disabled_capabilities: Vec<String>,
    pub kind: MachineKind,
}

#[derive(Debug)]
pub enum MachineKind {
    /// The machine's own object, which the executor parses.
    Local(Value),
    Remote {
        url: String,
        token_env: String,
    },
}

impl GatewayConfig {
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("Unable to read {}", path.display()))?;
        let raw = serde_json::from_str(&text)
            .with_context(|| format!("Unable to read {}", path.display()))?;
        Self::parse(&raw)
    }

    fn parse(raw: &Value) -> Result<Self> {
        let role = match &raw["role"] {
            Value::Null if raw["machines"].is_array() => "gateway",
            Value::Null => "",
            role => non_empty(role, "role")?,
        };
        ensure!(
            role == "gateway",
            "Expected a gateway config, found role: {role}"
        );

        let machines = raw["machines"]
            .as_array()
            .filter(|machines| !machines.is_empty());
        let machines = machines
            .context("machines must be a non-empty array")?
            .iter()
            .enumerate()
            .map(|(index, machine)| MachineConfig::parse(machine, &format!("machines[{index}]")))
            .collect::<Result<Vec<_>>>()?;

        let mut names = HashSet::new();
        for name in machines
            .iter()
            .flat_map(|machine| std::iter::once(&machine.id).chain(&machine.aliases))
        {
            ensure!(names.insert(name), "Duplicate machine id or alias: {name}");
        }
        ensure!(
            machines.iter().filter(|machine| machine.canonical).count() == 1,
            "exactly one canonical machine is required"
        );

        let state_dir = path(&raw["stateDir"], "stateDir")?;
        let mut owned = vec![state_dir.clone()];
        for machine in &machines {
            let MachineKind::Local(local) = &machine.kind else {
                continue;
            };
            for key in ["stateDir", "worktreeRoot"] {
                let dir = path(&local[key], &format!("local machine {} {key}", machine.id))?;
                ensure!(
                    !owned
                        .iter()
                        .any(|other| dir.starts_with(other) || other.starts_with(&dir)),
                    "gateway and local machine roots must not overlap ({})",
                    machine.id
                );
                owned.push(dir);
            }
        }

        Ok(Self {
            host: non_empty(&raw["host"], "host")?.to_owned(),
            port: port(&raw["port"])?,
            public_base_url: base_url(&raw["publicBaseUrl"], "publicBaseUrl")?,
            state_dir,
            machines,
        })
    }

    /// The environment variables that hold node tokens, which no child process may inherit.
    pub fn token_env_names(&self) -> impl Iterator<Item = &str> {
        self.machines
            .iter()
            .filter_map(|machine| match &machine.kind {
                MachineKind::Remote { token_env, .. } => Some(token_env.as_str()),
                MachineKind::Local(_) => None,
            })
    }
}

impl MachineConfig {
    fn parse(raw: &Value, name: &str) -> Result<Self> {
        ensure!(raw.is_object(), "{name} must be an object");

        let aliases = raw["aliases"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let disabled = raw
            .get("disabledCapabilities")
            .or_else(|| raw.get("disabled_capabilities"));
        let disabled = disabled
            .map(|list| capabilities(list, &format!("{name}.disabledCapabilities")))
            .transpose()?;

        let (kind, default_disabled) = match non_empty(&raw["kind"], &format!("{name}.kind"))? {
            "local" => (MachineKind::Local(raw.clone()), vec![]),
            "remote" => {
                let url = base_url(&raw["url"], &format!("{name}.url"))?;
                let parsed = Url::parse(&url)?;
                ensure!(
                    parsed.scheme() == "https" || parsed.host_str().is_some_and(allows_plain_http),
                    "{name} http is only allowed for Tailnet targets (*.ts.net, 100.64.0.0/10, fd7a:115c:a1e0::/48)"
                );
                let token_env = non_empty(&raw["nodeTokenEnv"], "nodeTokenEnv")?.to_owned();
                (
                    MachineKind::Remote { url, token_env },
                    vec!["sky-cua".to_owned()],
                )
            }
            kind => bail!("invalid machine kind: {kind}"),
        };

        Ok(Self {
            id: non_empty(&raw["id"], &format!("{name}.id"))?.to_lowercase(),
            display_name: non_empty(&raw["displayName"], &format!("{name}.displayName"))?
                .to_owned(),
            aliases: aliases
                .iter()
                .map(|alias| Ok(non_empty(alias, "alias")?.to_lowercase()))
                .collect::<Result<_>>()?,
            canonical: raw["canonical"] == true,
            disabled_capabilities: disabled.unwrap_or(default_disabled),
            kind,
        })
    }
}

/// Reads a required secret from the environment.
pub fn env_secret(name: &str) -> Result<String> {
    let value = env::var(name).unwrap_or_default().trim().to_owned();
    ensure!(
        !value.is_empty(),
        "required environment variable is missing: {name}"
    );
    Ok(value)
}

fn non_empty<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    let value = value
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    value.with_context(|| format!("{name} is required"))
}

fn capabilities(value: &Value, name: &str) -> Result<Vec<String>> {
    let list = value
        .as_array()
        .with_context(|| format!("{name} must be an array"))?;
    list.iter()
        .map(|entry| Ok(non_empty(entry, &format!("{name} entries"))?.to_lowercase()))
        .collect()
}

fn port(value: &Value) -> Result<u16> {
    let port = match value {
        Value::Null => Some(7676),
        Value::String(text) => text.trim().parse().ok(),
        value => value.as_u64().and_then(|port| u16::try_from(port).ok()),
    };
    let any_port = dev_profile(&process_env);
    port.filter(|port| *port > 0 || any_port)
        .context("Invalid port")
}

fn base_url(value: &Value, name: &str) -> Result<String> {
    let mut url =
        Url::parse(non_empty(value, name)?).with_context(|| format!("{name} is not a URL"))?;
    ensure!(
        matches!(url.scheme(), "http" | "https"),
        "{name} must use http or https"
    );
    url.set_fragment(None);
    url.set_query(None);
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn path(value: &Value, name: &str) -> Result<PathBuf> {
    absolute(non_empty(value, name)?)
}

/// An absolute path with `~` expanded and `.` and `..` resolved by name.
pub fn absolute(text: &str) -> Result<PathBuf> {
    let expanded = match text.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => env::home_dir()
            .context("home directory required")?
            .join(rest.trim_start_matches('/')),
        _ => PathBuf::from(text),
    };

    let mut resolved = PathBuf::new();
    for part in env::current_dir()?.join(expanded).components() {
        match part {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            part => resolved.push(part),
        }
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn config() -> Value {
        json!({
            "role": "gateway", "host": "127.0.0.1", "port": 7676,
            "publicBaseUrl": "https://devspace.example.com/", "stateDir": "/srv/gateway",
            "machines": [
                {"id": "One", "displayName": "One", "canonical": true, "kind": "local", "aliases": [" Main "],
                 "allowedRoots": ["/srv"], "stateDir": "/srv/one", "worktreeRoot": "/srv/trees"},
                {"id": "two", "displayName": "Two", "kind": "remote", "url": "http://two.example.ts.net:7676/",
                 "nodeTokenEnv": "TWO_TOKEN"},
            ],
        })
    }

    fn error(change: impl FnOnce(&mut Value)) -> String {
        let mut raw = config();
        change(&mut raw);
        GatewayConfig::parse(&raw).unwrap_err().to_string()
    }

    #[test]
    fn reads_the_shared_format() {
        let config = GatewayConfig::parse(&config()).unwrap();
        assert_eq!(config.public_base_url, "https://devspace.example.com");
        assert_eq!(
            (
                config.machines[0].id.as_str(),
                config.machines[0].aliases[0].as_str()
            ),
            ("one", "main")
        );
        assert!(config.machines[0].disabled_capabilities.is_empty());
        assert_eq!(config.machines[1].disabled_capabilities, ["sky-cua"]);
        assert_eq!(config.token_env_names().collect::<Vec<_>>(), ["TWO_TOKEN"]);
    }

    #[test]
    fn refuses_ambiguous_or_unsafe_configs() {
        assert!(error(|c| c["role"] = json!("node")).contains("role: node"));
        assert!(error(|c| c["machines"] = json!([])).contains("non-empty"));
        assert!(error(|c| c["machines"][1]["aliases"] = json!(["MAIN"])).contains("Duplicate"));
        assert!(error(|c| c["machines"][1]["canonical"] = json!(true)).contains("canonical"));
        assert!(
            error(|c| c["machines"][0]["stateDir"] = json!("/srv/gateway/../gateway/x"))
                .contains("overlap")
        );
        assert!(
            error(|c| c["machines"][0]["worktreeRoot"] = json!("/srv/one")).contains("overlap")
        );
        assert!(
            error(|c| c["machines"][1]["url"] = json!("http://example.com")).contains("Tailnet")
        );
        assert!(error(|c| c["port"] = json!(0)).contains("port"));
        assert!(
            error(|c| c["machines"][1]["disabledCapabilities"] = json!("t3")).contains("array")
        );
    }

    #[test]
    fn similar_directory_names_do_not_overlap() {
        let mut raw = config();
        raw["machines"][0]["worktreeRoot"] = json!("/srv/one-trees");
        assert!(GatewayConfig::parse(&raw).is_ok());
    }
}
