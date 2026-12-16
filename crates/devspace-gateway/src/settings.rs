//! Public server settings, read from the environment and the user's
//! `config.json`. Names and defaults match the TypeScript server.

use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use url::Url;

use crate::role_config::{GatewayConfig, MachineKind, absolute};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Widgets {
    Off,
    Changes,
    Workspace,
    Full,
}

#[derive(Clone, Debug)]
pub struct Settings {
    pub host: String,
    pub port: u16,
    pub public_base_url: String,
    /// The authorization server that issues new grants.
    pub issuer: String,
    /// Extra `Host` names to admit. `*` admits any.
    pub allowed_hosts: Vec<String>,
    /// The first scope is the one `/mcp` requires.
    pub scopes: Vec<String>,
    pub access_ttl_seconds: u64,
    pub refresh_ttl_seconds: u64,

    pub minimal_tools: bool,
    pub short_names: bool,
    pub widgets: Widgets,
    pub trusted_owner: bool,
    pub skills_enabled: bool,
    pub disabled: BTreeSet<String>,

    pub state_dir: PathBuf,
    pub session_idle_seconds: u64,
    pub session_sweep_seconds: u64,
    pub log: LogSettings,
    /// Environment variables that no child process may inherit.
    pub secret_names: Vec<String>,

    pub sky_cua_root: PathBuf,
    pub sky_cua_bin: PathBuf,
    pub node_repl_bin: PathBuf,
    pub node_repl_cwd: PathBuf,
    pub node_repl_max: usize,
    /// The `t3` object of `config.json`, which the T3 bridge parses.
    pub t3: Value,
    /// The local executor's machine object in standalone mode.
    pub machine: Value,
    /// Every value of `config.json`, for the executor settings it can also hold.
    pub file: Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogSettings {
    pub level: Level,
    pub pretty: bool,
    pub requests: bool,
    pub assets: bool,
    pub trust_proxy: TrustProxy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Silent,
    Error,
    Warn,
    Info,
    Debug,
}

/// Which peers may name the client in `X-Forwarded-For`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrustProxy {
    No,
    Loopback,
    /// The address added by the nearest proxy, whoever it is.
    OneHop,
}

/// Whether this is a debug build told to trust a local test issuer. Only then
/// may the port be 0, for any free one.
pub fn dev_profile(env: Env) -> bool {
    cfg!(debug_assertions) && env("MCP_DEV_JWKS_URL").is_some_and(|url| !url.is_empty())
}

/// Reads one environment variable.
pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

impl Settings {
    /// Settings for `devspace serve`.
    pub fn standalone(env: Env) -> Result<Self> {
        let settings = Self::load(env, &config_path(env)?)?;
        ensure!(
            settings.widgets != Widgets::Workspace,
            "DEVSPACE_WIDGETS=workspace is only supported in gateway mode"
        );
        Ok(settings)
    }

    /// Settings for `devspace gateway`. The role config decides where the
    /// gateway listens and stores state; the user's `config.json` does not apply.
    pub fn gateway(env: Env, role: &GatewayConfig) -> Result<Self> {
        let overridden = |name: &str| match name {
            "HOST" => Some(role.host.clone()),
            "PORT" => Some(role.port.to_string()),
            "DEVSPACE_PUBLIC_BASE_URL" => Some(role.public_base_url.clone()),
            "DEVSPACE_STATE_DIR" => Some(role.state_dir.display().to_string()),
            _ => env(name),
        };
        let mut settings = Self::load(
            &overridden,
            &role.state_dir.join("role-config-source/config.json"),
        )?;

        settings.minimal_tools = false;
        if env("DEVSPACE_WIDGETS").is_none() {
            settings.widgets = Widgets::Workspace;
        }
        // Remote machines never expose these bridges, so only the local toggle matters.
        for machine in &role.machines {
            if matches!(machine.kind, MachineKind::Local(_)) {
                settings
                    .disabled
                    .extend(machine.disabled_capabilities.iter().cloned());
            }
        }
        for name in role.token_env_names() {
            if !settings.secret_names.iter().any(|known| known == name) {
                settings.secret_names.push(name.to_owned());
            }
        }
        Ok(settings)
    }

    fn load(env: Env, config: &Path) -> Result<Self> {
        let file = read_config(config)?;
        let get = |name: &str| env(name).filter(|value| !value.is_empty());
        let file_text = |key: &str| file[key].as_str().map(str::to_owned);
        let path = |name: &str, key: &str, default: &str| {
            absolute(
                &get(name)
                    .or_else(|| file_text(key))
                    .unwrap_or_else(|| default.to_owned()),
            )
        };

        let host = get("HOST")
            .or_else(|| file_text("host"))
            .unwrap_or_else(|| "127.0.0.1".into());
        let port = match get("PORT") {
            Some(port) => port,
            None if file["port"].is_null() => "7676".into(),
            None => file["port"].to_string(),
        };
        let any_port = dev_profile(env);
        let port = port
            .trim()
            .parse()
            .ok()
            .filter(|port| *port > 0 || any_port);
        let port: u16 = port.context("Invalid PORT")?;
        let public_base_url =
            match get("DEVSPACE_PUBLIC_BASE_URL").or_else(|| file_text("publicBaseUrl")) {
                Some(url) => public_origin(&url)?,
                None => format!("http://{}:{port}", local_host(&host)),
            };

        let mut allowed_hosts = list(get("DEVSPACE_ALLOWED_HOSTS"));
        if allowed_hosts.is_empty() {
            allowed_hosts = strings(&file["allowedHosts"], "allowedHosts")?;
        }
        allowed_hosts.push(host.clone());

        let mut secret_names = vec![
            "DEVSPACE_OAUTH_OWNER_TOKEN".to_owned(),
            GRANT_STATUS_SECRET_FILE.to_owned(),
        ];
        secret_names.extend(list(get("DEVSPACE_INFRA_SECRET_NAMES")));

        let mut scopes = list(get("DEVSPACE_OAUTH_SCOPES"));
        if scopes.is_empty() {
            scopes.push("devspace".into());
        }

        let minimal_tools = match get("DEVSPACE_TOOL_MODE").as_deref() {
            Some("minimal") => true,
            Some("full") => false,
            Some(mode) => bail!("Invalid DEVSPACE_TOOL_MODE: {mode}"),
            None => env("DEVSPACE_MINIMAL_TOOLS").is_none_or(|value| truthy(&value)),
        };
        let widgets = match get("DEVSPACE_WIDGETS").as_deref() {
            None | Some("full") => Widgets::Full,
            Some("off") => Widgets::Off,
            Some("changes") => Widgets::Changes,
            Some("workspace") => Widgets::Workspace,
            Some(mode) => bail!("Invalid DEVSPACE_WIDGETS: {mode}"),
        };
        let annotations =
            get("DEVSPACE_ANNOTATION_PROFILE").or_else(|| file_text("annotationProfile"));

        let sky_cua_root = absolute(&text_or(
            env,
            "DEVSPACE_SKY_CUA_PROJECT_ROOT",
            "~/projects/sky-cua",
        ))?;
        let sky_cua_bin = match trimmed(env, "DEVSPACE_SKY_CUA_BIN") {
            Some(bin) => absolute(&bin)?,
            None => sky_cua_root.join("bin/sky-cua-client"),
        };
        let node_repl_bin = match trimmed(env, "DEVSPACE_NODE_REPL_BIN")
            .or_else(|| trimmed(env, "NODE_REPL_BIN"))
        {
            Some(bin) => absolute(&bin)?,
            None => {
                let shared = absolute("~/.local/share/sky-cua/bin/node_repl")?;
                if shared.exists() {
                    shared
                } else {
                    absolute("~/projects/sky-cua/bin/node_repl")?
                }
            }
        };

        let state_dir = path("DEVSPACE_STATE_DIR", "stateDir", "~/.local/share/devspace")?;
        let sessions = &file["sessions"];

        Ok(Self {
            log: LogSettings::load(env, &host)?,
            machine: standalone_machine(env, &file, &state_dir, &path)?,
            host,
            port,
            public_base_url,
            issuer: text_or(env, "DEVSPACE_AUTH_ISSUER", DEFAULT_ISSUER),
            allowed_hosts,
            scopes,
            access_ttl_seconds: positive(
                env,
                "DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS",
                &Value::Null,
                60 * 60,
            )?,
            refresh_ttl_seconds: positive(
                env,
                "DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS",
                &Value::Null,
                30 * 24 * 60 * 60,
            )?,
            minimal_tools,
            short_names: choice(
                get("DEVSPACE_TOOL_NAMING"),
                "DEVSPACE_TOOL_NAMING",
                "short",
                "legacy",
            )?,
            widgets,
            trusted_owner: !choice(
                annotations,
                "DEVSPACE_ANNOTATION_PROFILE",
                "standard",
                "trusted-owner",
            )?,
            skills_enabled: env("DEVSPACE_SKILLS").is_none_or(|value| truthy(&value)),
            disabled: capabilities(&env("DISABLED_CAPABILITIES").unwrap_or_default()).collect(),
            state_dir,
            session_idle_seconds: positive(
                env,
                "DEVSPACE_SESSION_IDLE_TTL_SECONDS",
                &sessions["idleTtlSeconds"],
                30 * 60,
            )?,
            session_sweep_seconds: positive(
                env,
                "DEVSPACE_SESSION_SWEEP_INTERVAL_SECONDS",
                &sessions["sweepIntervalSeconds"],
                60,
            )?,
            secret_names,
            sky_cua_root,
            sky_cua_bin,
            node_repl_bin,
            node_repl_cwd: absolute(&text_or(
                env,
                "DEVSPACE_NODE_REPL_CWD",
                "~/.local/share/sky-cua",
            ))?,
            node_repl_max: usize::try_from(positive(
                env,
                "DEVSPACE_NODE_REPL_MAX_PER_HOST",
                &Value::Null,
                12,
            )?)?,
            t3: file["t3"].clone(),
            file,
        })
    }

    pub fn resource(&self) -> String {
        format!("{}/mcp", self.public_base_url)
    }

    /// The scope every `/mcp` request needs.
    pub fn required_scope(&self) -> &str {
        &self.scopes[0]
    }
}

pub const DEFAULT_ISSUER: &str = "https://auth.heliasar.com";

/// The user's `config.json`, which `devspace init` creates.
pub fn config_path(env: Env) -> Result<PathBuf> {
    let dir = text_or(env, "DEVSPACE_CONFIG_DIR", "~/.devspace");
    Ok(absolute(&dir)?.join("config.json"))
}

/// Whether `devspace serve` knows which folders to open, from the environment
/// or the file. If not, the user should run `devspace init` first, because the
/// fallback is whatever folder the server happens to start in.
pub fn is_configured(env: Env) -> Result<bool> {
    let named = |name| env(name).is_some_and(|value| !value.is_empty());
    if named("DEVSPACE_ROOTS") || named("DEVSPACE_ALLOWED_ROOTS") {
        return Ok(true);
    }
    let file = read_config(&config_path(env)?)?;
    Ok(["roots", "allowedRoots"]
        .iter()
        .any(|key| file[key].as_array().is_some_and(|roots| !roots.is_empty())))
}

/// Names the file that holds the credential for Sky Auth's grant status.
pub const GRANT_STATUS_SECRET_FILE: &str = "DEVSPACE_GRANT_STATUS_SECRET_FILE";

impl LogSettings {
    fn load(env: Env, host: &str) -> Result<Self> {
        let get = |name: &str| env(name).filter(|value| !value.is_empty());
        let level = match get("DEVSPACE_LOG_LEVEL").as_deref() {
            None | Some("info") => Level::Info,
            Some("silent") => Level::Silent,
            Some("error") => Level::Error,
            Some("warn") => Level::Warn,
            Some("debug") => Level::Debug,
            Some(level) => bail!("Invalid DEVSPACE_LOG_LEVEL: {level}"),
        };
        let trust_proxy = match trimmed(env, "DEVSPACE_TRUST_PROXY")
            .map(|value| value.to_lowercase())
            .as_deref()
        {
            None if is_loopback(host) => TrustProxy::Loopback,
            Some("loopback") => TrustProxy::Loopback,
            Some(value) if truthy(value) => TrustProxy::OneHop,
            _ => TrustProxy::No,
        };

        Ok(Self {
            level,
            pretty: !choice(
                get("DEVSPACE_LOG_FORMAT"),
                "DEVSPACE_LOG_FORMAT",
                "json",
                "pretty",
            )?,
            requests: env("DEVSPACE_LOG_REQUESTS").is_none_or(|value| truthy(&value)),
            assets: env("DEVSPACE_LOG_ASSETS").is_some_and(|value| truthy(&value)),
            trust_proxy,
        })
    }
}

/// Lowercased capability names from a comma-separated list.
pub fn capabilities(list: &str) -> impl Iterator<Item = String> + '_ {
    list.split(',')
        .map(|name| name.trim().to_lowercase())
        .filter(|name| !name.is_empty())
}

/// The machine object the executor parses, built from the standalone settings.
fn standalone_machine(
    env: Env,
    file: &Value,
    state_dir: &Path,
    path: &dyn Fn(&str, &str, &str) -> Result<PathBuf>,
) -> Result<Value> {
    let get = |name: &str| env(name).filter(|value| !value.is_empty());
    let mut machine = json!({
        "stateDir": state_dir,
        "worktreeRoot": path("DEVSPACE_WORKTREE_ROOT", "worktreeRoot", "~/.devspace/worktrees")?,
    });

    let sources = [
        get("DEVSPACE_ROOTS").is_some() || !file["roots"].is_null(),
        get("DEVSPACE_ALLOWED_ROOTS").is_some() || !file["allowedRoots"].is_null(),
    ];
    ensure!(
        sources != [true, true],
        "Root configuration cannot mix policy roots with legacy allowedRoots"
    );
    if let Some(roots) = get("DEVSPACE_ROOTS") {
        let roots: Value =
            serde_json::from_str(&roots).context("DEVSPACE_ROOTS must be valid JSON")?;
        ensure!(roots.is_array(), "DEVSPACE_ROOTS must be a JSON array");
        machine["roots"] = roots;
    } else if !file["roots"].is_null() {
        machine["roots"] = file["roots"].clone();
    } else {
        let mut roots = list(get("DEVSPACE_ALLOWED_ROOTS"));
        if roots.is_empty() {
            roots = strings(&file["allowedRoots"], "allowedRoots")?;
        }
        if roots.is_empty() {
            roots.push(std::env::current_dir()?.display().to_string());
        }
        machine["allowedRoots"] = json!(roots);
    }

    for (section, key, name) in [
        ("shell", "path", "DEVSPACE_SHELL_PATH"),
        ("shell", "mode", "DEVSPACE_SHELL_MODE"),
        ("shell", "environment", ""),
        ("terminals", "backend", "DEVSPACE_TERMINAL_BACKEND"),
        ("terminals", "runtimeDir", "DEVSPACE_TERMINAL_RUNTIME_DIR"),
    ] {
        let value = get(name).map_or_else(|| file[section][key].clone(), Value::from);
        if !value.is_null() {
            machine[section][key] = value;
        }
    }
    for (key, name, default) in [
        ("maxPerWorkspace", "DEVSPACE_TERMINAL_MAX_PER_WORKSPACE", 4),
        ("maxTotal", "DEVSPACE_TERMINAL_MAX_TOTAL", 12),
        (
            "idleTtlSeconds",
            "DEVSPACE_TERMINAL_IDLE_TTL_SECONDS",
            8 * 60 * 60,
        ),
    ] {
        machine["terminals"][key] = json!(positive(env, name, &file["terminals"][key], default)?);
    }
    machine["terminals"]["useUserSystemd"] = match env("DEVSPACE_TERMINAL_USER_SYSTEMD") {
        Some(value) => json!(truthy(&value)),
        None => json!(file["terminals"]["useUserSystemd"] != false),
    };

    Ok(machine)
}

fn read_config(path: &Path) -> Result<Value> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(error) => {
            return Err(error).with_context(|| format!("Unable to read {}", path.display()));
        }
    };
    let config: Value = serde_json::from_str(&text)
        .with_context(|| format!("Unable to read {}", path.display()))?;
    ensure!(
        config.is_object(),
        "Unable to read {}: expected an object",
        path.display()
    );
    Ok(config)
}

fn public_origin(url: &str) -> Result<String> {
    let url = Url::parse(url.trim()).context("Invalid DEVSPACE_PUBLIC_BASE_URL")?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && matches!(url.path(), "" | "/"),
        "DEVSPACE_PUBLIC_BASE_URL must be an http or https origin"
    );
    Ok(url.origin().ascii_serialization())
}

/// The name a local client uses for a server bound to `host`.
fn local_host(host: &str) -> String {
    match host {
        "0.0.0.0" | "::" => "127.0.0.1".into(),
        host if host.contains(':') && !host.starts_with('[') => format!("[{host}]"),
        host => host.into(),
    }
}

pub fn is_loopback(host: &str) -> bool {
    let host = host.trim().trim_matches(['[', ']']);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

fn truthy(value: &str) -> bool {
    matches!(value.to_lowercase().as_str(), "1" | "true" | "yes" | "on")
}

fn trimmed(env: Env, name: &str) -> Option<String> {
    env(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn text_or(env: Env, name: &str, default: &str) -> String {
    trimmed(env, name).unwrap_or_else(|| default.to_owned())
}

fn list(value: Option<String>) -> Vec<String> {
    let value = value.unwrap_or_default();
    value
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(crate) fn strings(value: &Value, name: &str) -> Result<Vec<String>> {
    if value.is_null() {
        return Ok(vec![]);
    }
    serde_json::from_value(value.clone())
        .with_context(|| format!("Invalid {name} in config.json: expected an array of strings"))
}

/// True for `first` or no value, false for `second`.
fn choice(value: Option<String>, name: &str, first: &str, second: &str) -> Result<bool> {
    match value {
        None => Ok(true),
        Some(value) if value == first => Ok(true),
        Some(value) if value == second => Ok(false),
        Some(value) => bail!("Invalid {name}: {value}"),
    }
}

pub(crate) fn positive(env: Env, name: &str, file: &Value, default: u64) -> Result<u64> {
    let value = match env(name).filter(|value| !value.is_empty()) {
        Some(value) => value,
        None if file.is_null() => return Ok(default),
        None => file.to_string(),
    };
    let parsed = value.trim().parse().ok().filter(|value| *value > 0);
    parsed.with_context(|| format!("Invalid {name}: {value}"))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn load(vars: &[(&str, &str)], file: Value) -> Result<Settings> {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("config.json"), file.to_string()).unwrap();
        let mut vars: HashMap<_, _> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        vars.insert(
            "DEVSPACE_CONFIG_DIR".into(),
            dir.path().display().to_string(),
        );
        Settings::standalone(&|name| vars.get(name).cloned())
    }

    #[test]
    fn standalone_defaults_match_the_typescript_server() {
        let settings = load(&[], json!({})).unwrap();
        assert_eq!(settings.resource(), "http://127.0.0.1:7676/mcp");
        assert_eq!(settings.issuer, DEFAULT_ISSUER);
        assert_eq!(
            (
                settings.minimal_tools,
                settings.short_names,
                settings.widgets
            ),
            (true, true, Widgets::Full)
        );
        assert_eq!(
            (
                settings.session_idle_seconds,
                settings.session_sweep_seconds
            ),
            (1800, 60)
        );
        assert_eq!(settings.log.trust_proxy, TrustProxy::Loopback);
        assert_eq!(settings.machine["terminals"]["maxTotal"], 12);
        assert!(settings.skills_enabled && !settings.trusted_owner && settings.disabled.is_empty());
    }

    #[test]
    fn the_environment_overrides_the_file() {
        let file = json!({"port": 9000, "host": "0.0.0.0", "allowedRoots": ["/srv"], "shell": {"mode": "login"},
                          "annotationProfile": "trusted-owner", "sessions": {"idleTtlSeconds": 5}});
        let vars = [
            ("PORT", "9001"),
            ("DISABLED_CAPABILITIES", " T3, sky-cua"),
            ("DEVSPACE_SHELL_MODE", "service"),
        ];
        let settings = load(&vars, file).unwrap();

        assert_eq!(settings.public_base_url, "http://127.0.0.1:9001");
        assert_eq!(settings.log.trust_proxy, TrustProxy::No);
        assert!(settings.trusted_owner);
        assert_eq!(settings.session_idle_seconds, 5);
        assert_eq!(
            settings.disabled.iter().collect::<Vec<_>>(),
            ["sky-cua", "t3"]
        );
        assert_eq!(settings.machine["shell"]["mode"], "service");
        assert_eq!(settings.machine["allowedRoots"], json!(["/srv"]));
    }

    #[test]
    fn needs_a_config_file_or_folders_to_start() {
        let dir = tempfile::tempdir().unwrap();
        let configured = |roots: Option<&str>| {
            is_configured(&|name| match name {
                "DEVSPACE_CONFIG_DIR" => Some(dir.path().display().to_string()),
                "DEVSPACE_ALLOWED_ROOTS" => roots.map(str::to_owned),
                _ => None,
            })
            .unwrap()
        };
        assert!(!configured(None) && !configured(Some("")) && configured(Some("/srv")));
        let save = |text| std::fs::write(dir.path().join("config.json"), text).unwrap();
        save(r#"{"publicBaseUrl": "https://devspace.example.com"}"#);
        assert!(!configured(None), "a file that names no folder");
        save(r#"{"allowedRoots": ["/srv"]}"#);
        assert!(configured(None));
    }

    #[test]
    fn refuses_invalid_values() {
        let error = |vars: &[(&str, &str)], file| load(vars, file).unwrap_err().to_string();
        assert!(error(&[("DEVSPACE_WIDGETS", "workspace")], json!({})).contains("gateway mode"));
        assert!(
            error(&[("DEVSPACE_TOOL_NAMING", "long")], json!({})).contains("DEVSPACE_TOOL_NAMING")
        );
        assert!(error(&[("PORT", "0")], json!({})).contains("PORT"));
        assert!(
            error(
                &[("DEVSPACE_ROOTS", "[]")],
                json!({"allowedRoots": ["/srv"]})
            )
            .contains("cannot mix")
        );
        assert!(error(&[], json!({"allowedHosts": "a"})).contains("allowedHosts"));
        assert!(
            error(
                &[("DEVSPACE_PUBLIC_BASE_URL", "https://a.example/b")],
                json!({})
            )
            .contains("origin")
        );
    }
}
