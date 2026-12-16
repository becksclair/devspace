//! Public-client authorization code flow. The configured issuer is authoritative.
//! The DevSpace URL selects only the resource, never the authorization server.
use std::{
    collections::HashMap,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use axum::{Router, extract::Query, http::StatusCode, routing::get};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD as BASE64};
use chrono::{SecondsFormat, Utc};
use devspace_gateway::{
    role_config::absolute,
    settings::{Settings, is_loopback, process_env},
};
use reqwest::{Client, RequestBuilder, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{net::TcpListener, sync::watch, time::timeout};
use url::Url;

use crate::{
    auth_settings,
    files::{check_destination, write_json},
    help, value,
};

const USAGE: &str = "Usage: devspace auth mint --output <file> | --hermes-home <directory>
  --server-name <name>   Hermes server name (default devspace)
  --url <base-url>       DevSpace resource origin
  --client-name <name>   Registered client name (default Hermes Agent)

Open the Sky Auth link in a browser on this machine to approve access.";

pub async fn mint(args: &[String]) -> Result<()> {
    if help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    let mut options = HashMap::new();
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        match flag.as_str() {
            "--output" | "--hermes-home" | "--server-name" | "--url" | "--client-name" => {
                let val = value(flag, &mut args)?;
                ensure!(
                    options.insert(flag.as_str(), val).is_none(),
                    "Duplicate auth mint option: {flag}"
                );
            }
            "--owner-token" => {
                bail!("Owner passwords are no longer accepted. Use browser approval with Sky Auth.")
            }
            _ => bail!("Unknown auth mint option"),
        }
    }

    let name = options.get("--server-name").copied().unwrap_or("devspace");
    let destinations = match (options.get("--output"), options.get("--hermes-home")) {
        (Some(path), None) => vec![absolute(path)?],
        (None, Some(home)) => hermes_paths(&absolute(home)?, name)?,
        _ => bail!("Specify exactly one of --output <file> or --hermes-home <directory>"),
    };
    for path in &destinations {
        check_destination(path)?;
    }

    let explicit = options
        .get("--url")
        .map(|text| trusted_url(text).map(|url| url.origin().ascii_serialization()))
        .transpose()?;
    let settings = auth_settings(explicit.as_deref())?;
    let configured = explicit
        .or_else(|| process_env("DEVSPACE_PUBLIC_BASE_URL").filter(|s| !s.trim().is_empty()))
        .or_else(|| settings.file["publicBaseUrl"].as_str().map(str::to_owned))
        .context(
            "DevSpace URL is required via --url, DEVSPACE_PUBLIC_BASE_URL, or DevSpace config",
        )?;
    // The gateway uses only the origin of saved public URLs. Keep the
    // stricter URL checks for --url and the issuer's endpoints.
    trusted_url(&crate::config::origin(&configured)?)?;
    let client_name = options
        .get("--client-name")
        .copied()
        .unwrap_or("Hermes Agent");
    let bundle = authorize(&settings, client_name).await?;
    if let [path] = destinations.as_slice() {
        write_json(&[(path, &bundle)])?;
        println!(
            "Minted OAuth credentials and wrote a protected bundle to {}.",
            path.display()
        );
    } else {
        let mut tokens = bundle["tokens"].clone();
        tokens["expires_at"] = json!(
            Utc::now()
                .timestamp()
                .checked_add(tokens["expires_in"].as_i64().unwrap())
                .context("Invalid expiry")?
        );
        write_json(&[
            (&destinations[0], &tokens),
            (&destinations[1], &bundle["client"]),
            (&destinations[2], &bundle["metadata"]),
        ])?;
        println!("Minted OAuth credentials and wrote 3 Hermes token files for '{name}'.");
    }
    Ok(())
}

fn hermes_paths(home: &Path, name: &str) -> Result<Vec<PathBuf>> {
    match fs::read(home.join("config.yaml")) {
        Ok(source) => {
            let config: serde_yaml_ng::Value = serde_yaml_ng::from_slice(&source)
                .map_err(|_| anyhow::anyhow!("Cannot parse Hermes configuration"))?;
            let id = &config["mcp_servers"][name]["oauth"]["client_id"];
            ensure!(
                id.is_null() || id.as_str().is_some_and(|s| s.trim().is_empty()),
                "Hermes MCP server configures oauth.client_id. Remove it before minting a dynamically registered client."
            );
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = safe.trim_matches('_').chars().take(128).collect::<String>();
    let safe = if safe.is_empty() { "default" } else { &safe };
    let dir = home.join("mcp-tokens");
    Ok([".json", ".client.json", ".meta.json"]
        .map(|suffix| dir.join(format!("{safe}{suffix}")))
        .into())
}

fn trusted_url(text: &str) -> Result<Url> {
    let url = Url::parse(text.trim()).context("Invalid OAuth URL")?;
    ensure!(
        url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "OAuth URLs must not contain credentials, query strings or fragments"
    );
    ensure!(
        url.scheme() == "https"
            || (url.scheme() == "http" && url.host_str().is_some_and(is_loopback)),
        "OAuth URLs must use HTTPS unless loopback"
    );
    Ok(url)
}

fn required<'a>(object: &'a Value, key: &str) -> Result<&'a str> {
    object[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("OAuth response missing {key}"))
}

async fn request(builder: RequestBuilder) -> Result<Value> {
    let mut response = builder
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("Cannot reach Sky Auth"))?;
    ensure!(
        response.status().is_success(),
        "Sky Auth returned HTTP {}",
        response.status()
    );
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("Cannot read Sky Auth response"))?
    {
        ensure!(
            data.len() + chunk.len() <= 1024 * 1024,
            "Sky Auth response too large"
        );
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).context("Invalid Sky Auth response")
}

fn random_string() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).context("Cannot generate OAuth randomness")?;
    Ok(BASE64.encode(bytes))
}

async fn authorize(settings: &Settings, name: &str) -> Result<Value> {
    let resource = settings.resource();
    let issuer = trusted_url(&settings.issuer)?;
    ensure!(issuer.path() == "/", "Sky Auth issuer must be an origin");
    let http = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()?;
    let metadata =
        request(http.get(issuer.join("/.well-known/oauth-authorization-server")?)).await?;
    ensure!(
        trusted_url(required(&metadata, "issuer")?)? == issuer,
        "Unexpected Sky Auth issuer"
    );
    let endpoint = |key| -> Result<Url> {
        let url = trusted_url(required(&metadata, key)?)?;
        ensure!(
            url.origin() == issuer.origin(),
            "{key} must use the Sky Auth origin"
        );
        Ok(url)
    };
    let mut auth = endpoint("authorization_endpoint")?;
    let register = endpoint("registration_endpoint")?;
    let token = endpoint("token_endpoint")?;

    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let redirect = format!("http://{}/callback", listener.local_addr()?);
    let client = request(http.post(register).json(&json!({
        "client_name": name,
        "redirect_uris": [redirect],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    })))
    .await?;
    let id = required(&client, "client_id")?;
    let verifier = random_string()?;
    let state = random_string()?;
    let challenge = BASE64.encode(Sha256::digest(verifier.as_bytes()));
    auth.query_pairs_mut().extend_pairs([
        ("response_type", "code"),
        ("client_id", id),
        ("redirect_uri", &redirect),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("scope", settings.required_scope()),
        ("state", &state),
        ("resource", &resource),
    ]);
    eprintln!("Open this Sky Auth link on this machine within five minutes:\n{auth}");
    let callback = receive(listener).await?;
    ensure!(
        callback.state == state,
        "OAuth authorization state mismatch"
    );
    if callback.iss.is_some() || metadata["authorization_response_iss_parameter_supported"] == true
    {
        ensure!(
            callback.iss.as_deref() == metadata["issuer"].as_str(),
            "OAuth callback issuer mismatch"
        );
    }
    ensure!(callback.error.is_none(), "Sky Auth approval declined");
    let code = callback
        .code
        .filter(|s| !s.is_empty())
        .context("OAuth callback missing code")?;
    let tokens = request(http.post(token).form(&[
        ("grant_type", "authorization_code"),
        ("code", &code),
        ("client_id", id),
        ("redirect_uri", &redirect),
        ("code_verifier", &verifier),
        ("resource", &resource),
    ]))
    .await?;
    required(&tokens, "access_token")?;
    required(&tokens, "refresh_token")?;
    ensure!(
        tokens["expires_in"].as_i64().is_some_and(|n| n > 0),
        "Invalid OAuth token expiry"
    );
    Ok(json!({
        "resource": resource, "client": client, "metadata": metadata, "tokens": tokens,
        "minted_at": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    }))
}

#[derive(Clone, Deserialize)]
struct Callback {
    state: String,
    iss: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

async fn receive(listener: TcpListener) -> Result<Callback> {
    let (sender, receiver) = watch::channel(None);
    let mut stop = receiver.clone();
    let app = Router::new().route(
        "/callback",
        get(move |Query(callback): Query<Callback>| async move {
            sender.send_if_modified(|slot| {
                if slot.is_some() {
                    return false;
                }
                *slot = Some(callback);
                true
            });
            (
                StatusCode::OK,
                [("Cache-Control", "no-store")],
                "Return to the DevSpace terminal to check the result.",
            )
        }),
    );
    let server = axum::serve(listener, app).with_graceful_shutdown(async move {
        let _ = stop.changed().await;
    });
    timeout(Duration::from_secs(300), async { server.await })
        .await
        .context("Sky Auth approval timed out")??;
    receiver
        .borrow()
        .clone()
        .context("Sky Auth closed without a callback")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hermes_filenames_match_the_existing_client() {
        let dir = tempfile::tempdir().unwrap();
        for (name, stem) in [
            (".devspace.", "devspace"),
            ("...", "default"),
            ("café", "café"),
            ("a/b", "a_b"),
            ("a-b", "a-b"),
            (&"é".repeat(129), &"é".repeat(128)),
        ] {
            let paths = hermes_paths(dir.path(), name).unwrap();
            assert_eq!(paths[0], dir.path().join(format!("mcp-tokens/{stem}.json")));
        }
    }
}
