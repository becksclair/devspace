use super::*;
use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::process::Stdio;
use tokio::{io::AsyncReadExt, process::Command, sync::watch, time::timeout};
use url::Url;

const REDIRECT: &str = "http://127.0.0.1:53682/callback";
const DAY: f64 = 86400.;

#[derive(Clone)]
pub struct Config {
    pub enabled: bool,
    pub cli_path: PathBuf,
    pub runtime_file: PathBuf,
    pub url: Option<String>,
    /// The linked machines the T3 tools may use.
    pub environments: Vec<Environment>,
}

pub(super) fn expand_home(path: &str) -> PathBuf {
    if (path == "~" || path.starts_with("~/"))
        && let Some(home) = std::env::home_dir()
    {
        let joined = home.join(path[1..].trim_start_matches('/'));
        return absolute(&joined).unwrap_or(joined);
    }
    path.into()
}

fn absolute(path: &Path) -> Result<PathBuf> {
    let mut result = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        if component == std::path::Component::ParentDir {
            result.pop();
        } else {
            result.push(component);
        }
    }
    Ok(result)
}

pub(super) fn origin(value: &Value) -> Option<String> {
    let url = Url::parse(value.as_str()?.trim()).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

impl Config {
    /// The events crate parses the optional nested events block.
    pub fn parse(raw: &Value) -> Result<Self> {
        ensure!(
            raw.is_null() || raw.is_object(),
            "Invalid t3 in config.json: expected an object"
        );
        if let Some(obj) = raw.as_object() {
            for key in obj.keys() {
                ensure!(
                    matches!(
                        key.as_str(),
                        "enabled" | "cliPath" | "runtimeFile" | "url" | "events" | "environments"
                    ),
                    "Invalid t3.{key} in config.json: unknown setting"
                );
            }
        }
        let path = |key: &str, default: &str| {
            let text = match raw.get(key) {
                Some(v) => string(v)
                    .with_context(|| {
                        format!("Invalid t3.{key} in config.json: expected a non-empty path")
                    })?
                    .trim(),
                None => default,
            };
            absolute(&expand_home(text))
        };
        let enabled = raw
            .get("enabled")
            .map(|v| {
                v.as_bool()
                    .context("Invalid t3.enabled in config.json: expected a boolean")
            })
            .transpose()?
            .unwrap_or(false);
        let url = if raw["url"].is_null() {
            None
        } else {
            Some(
                origin(&raw["url"])
                    .context("Invalid t3.url in config.json: expected an http(s) URL")?,
            )
        };
        Ok(Self {
            enabled,
            cli_path: path("cliPath", "~/.t3/bin/t3")?,
            runtime_file: path("runtimeFile", "~/.t3/userdata/server-runtime.json")?,
            url,
            environments: fleet::environments(&raw["environments"])?,
        })
    }
}

struct Credential {
    token: String,
    issued: Instant,
    lifetime: f64,
}

impl Credential {
    fn valid(&self, early: bool) -> bool {
        let margin = if early {
            (3. * DAY).min(self.lifetime * 0.1)
        } else {
            0.
        };
        self.issued.elapsed().as_secs_f64() < self.lifetime - margin
    }
}

type Mint = watch::Receiver<Option<std::result::Result<String, String>>>;

#[derive(Default)]
struct State {
    current: Option<Credential>,
    mint: Option<Mint>,
}

pub(super) struct Auth {
    config: Config,
    label: String,
    secrets: HashSet<String>,
    state: Mutex<State>,
}

impl Auth {
    pub fn new(config: Config, state_dir: &Path, names: Vec<String>) -> Result<Self> {
        let digest = Sha256::digest(absolute(state_dir)?.as_os_str().as_encoded_bytes());
        let suffix: String = digest[..5].iter().map(|b| format!("{b:02x}")).collect();
        let label = format!("devspace-t3-bridge:{suffix}");
        let secrets = names
            .iter()
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty())
            .collect::<HashSet<_>>();
        let valid = Regex::new("^[A-Za-z_][A-Za-z0-9_]*$")?;
        ensure!(
            secrets.iter().all(|n| valid.is_match(n)),
            "Invalid DevSpace infrastructure secret name"
        );
        Ok(Self {
            config,
            label,
            secrets,
            state: Mutex::default(),
        })
    }

    async fn run(&self, args: &[&str]) -> Result<Vec<u8>> {
        let name = args[..3].join(" ");
        let mut cmd = Command::new(&self.config.cli_path);
        for key in std::env::vars_os().map(|(k, _)| k) {
            let name = key.to_string_lossy();
            if matches!(
                name.as_ref(),
                "DEVSPACE_OAUTH_OWNER_TOKEN" | "GH_TOKEN" | "GITHUB_TOKEN"
            ) || name.ends_with("_NODE_TOKEN")
                || self.secrets.contains(name.as_ref())
            {
                cmd.env_remove(key);
            }
        }
        let mut child = cmd
            .env("ELECTRON_RUN_AS_NODE", "1")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => {
                    anyhow!("T3 CLI not found at {}.", self.config.cli_path.display())
                }
                std::io::ErrorKind::PermissionDenied => anyhow!(
                    "T3 CLI at {} is not executable.",
                    self.config.cli_path.display()
                ),
                _ => anyhow!("T3 CLI {name} could not run."),
            })?;
        timeout(Duration::from_secs(30), async {
            const MAX: usize = 4 * 1024 * 1024;
            let mut out = Vec::new();
            child
                .stdout
                .take()
                .unwrap()
                .take(MAX as u64 + 1)
                .read_to_end(&mut out)
                .await
                .context("T3 CLI output failed.")?;
            ensure!(out.len() <= MAX, "T3 CLI {name} printed too much output.");
            let status = child.wait().await.context("T3 CLI wait failed.")?;
            ensure!(
                status.success(),
                "T3 CLI {name} exited with {}.",
                status.code().unwrap_or(-1)
            );
            Ok(out)
        })
        .await
        .with_context(|| format!("T3 CLI {name} timed out after 30 seconds."))?
    }

    /// A session of T3's app API, which refuses the bridge's own MCP session.
    async fn issue(&self) -> Result<(String, String)> {
        let label = format!("{}:move", self.label);
        let session = cli_json(
            &self
                .run(&[
                    "auth",
                    "session",
                    "issue",
                    "--json",
                    "--ttl",
                    "10m",
                    "--label",
                    &label,
                    "--scope",
                    "orchestration:read",
                    "--scope",
                    "orchestration:operate",
                ])
                .await?,
        )?;
        let field = |name: &str| {
            string(&session[name])
                .map(str::to_owned)
                .with_context(|| format!("T3 CLI auth session issue did not return a {name}."))
        };

        Ok((field("sessionId")?, field("token")?))
    }

    async fn revoke(&self) -> Result<()> {
        let list = cli_json(&self.run(&["auth", "session", "list", "--json"]).await?)?;
        ensure!(
            list.is_array(),
            "T3 CLI auth session list did not print a list."
        );
        for session in records(&list) {
            if session["client"]["label"] == self.label
                && let Some(id) = session["sessionId"].as_str()
            {
                self.run(&["auth", "session", "revoke", id]).await?;
                self.state.lock().unwrap().current = None;
            }
        }
        Ok(())
    }

    pub async fn close(&self, revoke: bool) {
        let mint = self.state.lock().unwrap().mint.clone();
        if let Some(mut pending) = mint {
            let _ = pending.wait_for(Option::is_some).await;
        }
        if revoke && self.revoke().await.is_err() {
            eprintln!("t3_bridge_session_revocation_failed");
        }
    }
}

/// A short session of this machine's app API. Dropping it revokes it.
pub(super) struct AppSession {
    bridge: Bridge,
    id: String,
    pub token: String,
}

impl Drop for AppSession {
    fn drop(&mut self) {
        let bridge = self.bridge.clone();
        let id = std::mem::take(&mut self.id);
        tokio::spawn(async move {
            let revoke = ["auth", "session", "revoke", &id];
            if bridge.0.auth.run(&revoke).await.is_err() {
                eprintln!("t3_bridge_session_revocation_failed");
            }
        });
    }
}

// Electron launchers can write banners around the JSON. Never echo stdout or stderr.
fn cli_json(bytes: &[u8]) -> Result<Value> {
    for (offset, byte) in bytes.iter().enumerate() {
        if matches!(byte, b'{' | b'[')
            && (offset == 0 || bytes[offset - 1].is_ascii_whitespace())
            && let Some(Ok(value)) = serde_json::Deserializer::from_slice(&bytes[offset..])
                .into_iter::<Value>()
                .next()
        {
            return Ok(value);
        }
    }
    bail!("T3 CLI did not print JSON.")
}

async fn oauth(request: reqwest::RequestBuilder, step: &str) -> Result<Value> {
    let response = request
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| {
            if e.is_connect() {
                anyhow!(UNREACHABLE)
            } else {
                anyhow!("T3 Code {step} request failed.")
            }
        })?;
    ensure!(
        response.status().is_success(),
        "T3 Code {step} failed with HTTP {}.",
        response.status().as_u16()
    );
    let data = response
        .json::<Value>()
        .await
        .map_err(|_| anyhow!("T3 Code {step} returned invalid JSON."))?;
    ensure!(
        data.is_object(),
        "T3 Code {step} returned an unexpected response."
    );
    Ok(data)
}

impl Bridge {
    pub(super) async fn app_session(&self) -> Result<AppSession> {
        let (id, token) = self.0.auth.issue().await?;

        Ok(AppSession {
            bridge: self.clone(),
            id,
            token,
        })
    }

    pub async fn resolve_origin(&self) -> Result<String> {
        let config = &self.0.auth.config;
        if let Some(url) = &config.url {
            return origin(&json!(url)).context(UNREACHABLE);
        }
        let runtime = tokio::fs::read(&config.runtime_file)
            .await
            .map_err(|_| anyhow!(UNREACHABLE))?;
        let data = serde_json::from_slice::<Value>(&runtime).map_err(|_| anyhow!(UNREACHABLE))?;
        origin(&data["origin"]).context(UNREACHABLE)
    }

    pub async fn get_token(&self) -> Result<String> {
        self.token(None).await
    }
    pub async fn refresh_rejected_token(&self, rejected: &str) -> Result<String> {
        self.token(Some(rejected)).await
    }

    // A follower's connection deadline can expire while another caller still needs this mint.
    // Share both successes and failures, independent of any one waiter's lifetime.
    async fn token(&self, rejected: Option<&str>) -> Result<String> {
        let mut pending = {
            let mut state = self.0.auth.state.lock().unwrap();
            ensure!(!self.0.shutdown.is_cancelled(), UNREACHABLE);
            if let Some(token) = &state.current
                && Some(token.token.as_str()) == rejected
            {
                state.current = None;
            }
            if let Some(pending) = &state.mint {
                pending.clone()
            } else if let Some(token) = &state.current
                && token.valid(true)
            {
                return Ok(token.token.clone());
            } else {
                let (tx, rx) = watch::channel(None);
                state.mint = Some(rx.clone());
                let bridge = self.clone();
                tokio::spawn(async move {
                    let minted = bridge.mint().await;
                    let mut state = bridge.0.auth.state.lock().unwrap();
                    let result = match minted {
                        Ok(new) => {
                            let token = new.token.clone();
                            state.current = Some(new);
                            Ok(token)
                        }
                        Err(e) => state
                            .current
                            .as_ref()
                            .filter(|c| c.valid(false))
                            .map(|c| c.token.clone())
                            .ok_or_else(|| e.to_string()),
                    };
                    state.mint = None;
                    tx.send_replace(Some(result));
                });
                rx
            }
        };
        let value = pending
            .wait_for(Option::is_some)
            .await
            .context(UNREACHABLE)?;
        value.as_ref().unwrap().clone().map_err(anyhow::Error::msg)
    }

    async fn mint(&self) -> Result<Credential> {
        let origin = self.resolve_origin().await?;
        let http = &self.0.http;
        let auth = &self.0.auth;
        let metadata = oauth(
            http.get(format!("{origin}/.well-known/oauth-protected-resource")),
            "resource metadata",
        )
        .await?;
        let default = format!("{origin}/mcp");
        let resource = string(&metadata["resource"]).unwrap_or(&default);
        auth.revoke().await?;
        let pairing = cli_json(
            &auth
                .run(&[
                    "auth",
                    "pairing",
                    "create",
                    "--json",
                    "--ttl",
                    "2m",
                    "--label",
                    &auth.label,
                    "--scope",
                    "orchestration:read",
                    "--scope",
                    "orchestration:operate",
                    "--scope",
                    "settings:write",
                    "--scope",
                    "source-control:write",
                ])
                .await?,
        )?;
        let credential = string(&pairing["credential"])
            .context("T3 CLI auth pairing create did not return a pairing credential.")?;
        let registration = json!({
            "client_name":auth.label,"redirect_uris":[REDIRECT],"token_endpoint_auth_method":"none"
        });
        let registration = oauth(
            http.post(format!("{origin}/oauth/mcp/register"))
                .json(&registration),
            "client registration",
        )
        .await?;
        let client = string(&registration["client_id"])
            .context("T3 Code client registration did not return a client id.")?;
        let mut secret = [0; 48];
        getrandom::fill(&mut secret)
            .map_err(|_| anyhow!("T3 Code could not generate a verifier."))?;
        let verifier = BASE64.encode(&secret[..32]);
        let state = BASE64.encode(&secret[32..]);
        let authorization = json!({
            "authorization":{"response_type":"code","client_id":client,"redirect_uri":REDIRECT,
                "code_challenge":BASE64.encode(Sha256::digest(&verifier)),"code_challenge_method":"S256","state":state,"resource":resource},
            "decision":{"_tag":"pairing-code","access":"full-access","code":credential}
        });
        let decision = oauth(
            http.post(format!("{origin}/oauth/mcp/decision"))
                .json(&authorization),
            "pairing decision",
        )
        .await?;
        const DENIED: &str = "T3 Code did not approve the pairing decision.";
        let redirect = Url::parse(&origin)?
            .join(string(&decision["redirectTo"]).context(DENIED)?)
            .map_err(|_| anyhow!(DENIED))?;
        let query = |key: &str| {
            redirect
                .query_pairs()
                .find(|(k, _)| k == key)
                .map(|(_, v)| v.into_owned())
        };
        let code = query("code").filter(|c| !c.is_empty()).context(DENIED)?;
        ensure!(query("state").as_ref() == Some(&state), DENIED);
        let data = oauth(
            http.post(format!("{origin}/oauth/mcp/token")).form(&[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", REDIRECT),
                ("client_id", client),
                ("code_verifier", &verifier),
                ("resource", resource),
            ]),
            "token exchange",
        )
        .await?;
        let token = string(&data["access_token"])
            .context("T3 Code token exchange did not return an access token.")?
            .to_owned();
        Ok(Credential {
            token,
            issued: Instant::now(),
            lifetime: data["expires_in"]
                .as_f64()
                .filter(|s| *s > 0.)
                .unwrap_or(30. * DAY),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_validates_settings_and_resolves_paths() {
        assert!(!Config::parse(&Value::Null).unwrap().enabled);
        let config = Config::parse(
            &json!({"enabled":true,"events":{},"cliPath":" tooling/../cli ",
            "url":" https://example.invalid:8443/mcp/?x=1 "}),
        )
        .unwrap();
        assert_eq!(config.url.as_deref(), Some("https://example.invalid:8443"));
        assert_eq!(
            config.cli_path,
            std::env::current_dir().unwrap().join("cli")
        );
        for invalid in [
            json!({"enabled":"true"}),
            json!({"cliPath":" "}),
            json!({"url":"ftp://example.invalid"}),
            json!({"token":"unknown"}),
            json!([]),
        ] {
            assert!(Config::parse(&invalid).is_err());
        }
    }

    #[test]
    fn nightly_cli_and_response_contracts() {
        let samples: Value = serde_json::from_str(include_str!(
            "../../../src/testing/t3-contract-samples.json"
        ))
        .unwrap();
        let cli = &samples["cli"];
        let session = &cli["auth session list --json"]["entry"];
        assert!(session["client"]["label"].is_string() && session["sessionId"].is_string());
        assert!(
            cli["auth pairing create --json"]["keys"]
                .as_array()
                .unwrap()
                .contains(&json!("credential"))
        );
        let item = &samples["results"]["t3_thread_read.messages"]["items"][0];
        assert!(
            item["text"].is_string()
                && item["position"].is_number()
                && item["textTruncated"].is_boolean()
        );
        assert_eq!(
            cli_json(b"banner\n[{\"sessionId\":\"fixture\"}]\ntrailer").unwrap()[0]["sessionId"],
            "fixture"
        );
        assert!(
            !cli_json(b"private output")
                .unwrap_err()
                .to_string()
                .contains("private")
        );
    }

    #[test]
    fn renewal_uses_ten_percent_capped_at_three_days() {
        let now = Instant::now();
        for (lifetime, remaining, early) in [
            (100., 9., false),
            (100., 11., true),
            (60. * DAY, 4. * DAY, true),
            (60. * DAY, 2. * DAY, false),
        ] {
            let credential = Credential {
                token: String::new(),
                lifetime,
                issued: now - Duration::from_secs_f64(lifetime - remaining),
            };
            assert_eq!(credential.valid(true), early);
            assert!(credential.valid(false));
        }
    }
}
