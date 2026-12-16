use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, SecondsFormat};
use devspace_gateway::{
    role_config::absolute,
    static_keys::{DEFAULT_TTL_SECONDS, StaticKeys},
};
use serde_json::json;

use crate::{auth_settings, help, value};

fn expires(seconds: u64) -> String {
    DateTime::from_timestamp(seconds as i64, 0)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| format!("{seconds} seconds since epoch"))
}

pub fn run(command: &str, args: &[String]) -> Result<()> {
    if help(args) {
        let options = match command {
            "mint-key" => "[--scope <scope>]... [--ttl <seconds>] [--key-id <id>] [--json] ",
            "revoke-key" => "--key-id <id> ",
            _ => "",
        };
        println!("Usage: devspace auth {command} {options}[--state-dir <dir>]");
        if command == "mint-key" {
            println!(
                "Default scope: devspace. Default lifetime: {DEFAULT_TTL_SECONDS} seconds. The key is printed only once."
            );
        }
        return Ok(());
    }

    let mut args = args.iter();
    let mut dir = None;
    let mut id = None;
    let mut scopes = Vec::new();
    let mut ttl = None;
    let mut json = false;
    while let Some(flag) = args.next() {
        match (command, flag.as_str()) {
            (_, "--state-dir") if dir.is_none() => dir = Some(absolute(value(flag, &mut args)?)?),
            ("mint-key" | "revoke-key", "--key-id") if id.is_none() => {
                id = Some(value(flag, &mut args)?.to_owned())
            }
            ("mint-key", "--scope") => scopes.push(value(flag, &mut args)?.to_owned()),
            ("mint-key", "--ttl") if ttl.is_none() => {
                let seconds = value(flag, &mut args)?
                    .parse::<u64>()
                    .ok()
                    .filter(|n| *n > 0);
                ttl = Some(seconds.context("--ttl must be a positive integer")?);
            }
            ("mint-key", "--json") if !json => json = true,
            _ => bail!("Unknown or duplicate option for auth {command}"),
        }
    }

    if command == "mint-key" {
        let settings = auth_settings(None)?;
        if scopes.is_empty() {
            scopes.push("devspace".to_owned());
        }
        ensure!(
            scopes.iter().all(|scope| settings.scopes.contains(scope)),
            "Invalid scope: supported scopes are {}",
            settings.scopes.join(", ")
        );
        let store = StaticKeys::open(dir.as_deref().unwrap_or(&settings.state_dir))?;
        let (secret, record) = store.mint(
            &settings.resource(),
            &scopes,
            ttl.unwrap_or(DEFAULT_TTL_SECONDS),
            id,
        )?;
        if json {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "key_id": record.key_id,
                    "raw_key": secret,
                    "scopes": record.scopes,
                    "expires_at": record.expires_at,
                    "resource": record.resource,
                }))?
            );
        } else {
            println!("Static API key minted successfully.");
            println!("Key ID: {}", record.key_id);
            println!("Key:    {secret}");
            println!("Scopes: {}", record.scopes.join(" "));
            println!("Expires: {}", expires(record.expires_at));
            println!("\nStore this key securely. It will not be shown again.");
        }
        return Ok(());
    }

    ensure!(
        command != "revoke-key" || id.is_some(),
        "--key-id is required"
    );
    let dir = match dir {
        Some(dir) => dir,
        None => auth_settings(None)?.state_dir,
    };
    let store = StaticKeys::open(&dir)?;
    if let Some(id) = id {
        if store.revoke(&id)? {
            println!("Revoked static API key: {id}");
        } else {
            println!("No key found with ID: {id}");
        }
    } else {
        let records = store.list()?;
        if records.is_empty() {
            println!("No static API keys found.");
        }
        for record in records {
            let suffix = if record.is_expired() {
                " [EXPIRED]"
            } else {
                ""
            };
            println!(
                "  {}  scopes={}  expires={}{}",
                record.key_id,
                record.scopes.join(","),
                expires(record.expires_at),
                suffix
            );
        }
    }
    Ok(())
}
