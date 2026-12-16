use std::{env, fs, io, path::PathBuf};

use anyhow::{Context, Result, bail, ensure};
use devspace_gateway::{
    role_config::absolute,
    settings::{config_path, process_env},
};
use serde_json::{Value, json};
use url::Url;

use crate::{
    files::{check_destination, write_json},
    help,
};

fn read() -> Result<(PathBuf, Value)> {
    let mut path = config_path(&process_env)?;
    // A role can share the user's config by symlink. Publish at the target
    // so an atomic update does not replace the link itself.
    // The target may not exist on first setup. Bound traversal for cycles.
    for _ in 0..40 {
        if !path.is_symlink() {
            break;
        }
        path.set_file_name(fs::read_link(&path)?);
    }
    if !check_destination(&path)? {
        return Ok((path, json!({})));
    }
    let file: Value =
        serde_json::from_slice(&fs::read(&path)?).context("Cannot parse config.json")?;
    ensure!(file.is_object(), "Expected an object in config.json");
    Ok((path, file))
}

pub(super) fn origin(text: &str) -> Result<String> {
    let url = Url::parse(text.trim()).context("Enter a valid public URL")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.path().trim_end_matches('/').is_empty(),
        "Enter an HTTP or HTTPS origin without credentials or /mcp"
    );
    Ok(url.origin().ascii_serialization())
}

pub fn config(args: &[String]) -> Result<()> {
    const USAGE: &str =
        "Usage: devspace config [get] | devspace config set publicBaseUrl <url|null>";
    if help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    let (path, mut file) = read()?;
    match args {
        _ if args.is_empty() || args == ["get"] => {
            if let Some(vars) = file
                .pointer_mut("/shell/environment")
                .and_then(Value::as_object_mut)
            {
                for value in vars.values_mut() {
                    *value = json!("[redacted]");
                }
            }
            file.as_object_mut().unwrap().remove("ownerToken");
            if let Some(oauth) = file.get_mut("oauth").and_then(Value::as_object_mut) {
                oauth.remove("ownerToken");
            }
            println!("{}", serde_json::to_string_pretty(&file)?);
        }
        [set, key, value] if set == "set" && key == "publicBaseUrl" => {
            file["publicBaseUrl"] = match value.trim() {
                "none" | "null" => Value::Null,
                url => json!(origin(url)?),
            };
            write_json(&[(&path, &file)])?;
            println!("Updated {}", path.display());
        }
        _ => bail!("{USAGE}"),
    }
    Ok(())
}

fn prompt(label: &str, default: &str) -> Result<String> {
    eprint!("{label} [{default}]: ");
    let mut line = String::new();
    ensure!(io::stdin().read_line(&mut line)? > 0, "Setup cancelled");
    Ok(if line.trim().is_empty() {
        default
    } else {
        line.trim()
    }
    .to_owned())
}

pub fn init(args: &[String]) -> Result<()> {
    const USAGE: &str = "Usage: devspace init [--force]";
    if help(args) {
        println!("{USAGE}");
        return Ok(());
    }
    ensure!(args.is_empty() || args == ["--force"], "{USAGE}");
    let (path, mut file) = read()?;
    // Match serve's first-run check. Empty lists name no folders, while
    // malformed policies must be repaired without losing their contents.
    let mut removed_empty = false;
    for key in ["roots", "allowedRoots"] {
        if !file[key].is_null() {
            let roots = file[key]
                .as_array()
                .with_context(|| format!("Expected an array in {key}"))?;
            if roots.is_empty() {
                file.as_object_mut().unwrap().remove(key);
                removed_empty = true;
            }
        }
    }
    let named = |name| process_env(name).is_some_and(|s| !s.is_empty());
    let policies = named("DEVSPACE_ROOTS");
    let allowed = named("DEVSPACE_ALLOWED_ROOTS");
    let saved_policies = !file["roots"].is_null();
    let saved_allowed = !file["allowedRoots"].is_null();
    ensure!(
        !((policies || saved_policies) && (allowed || saved_allowed)),
        "Cannot mix roots and allowedRoots in the environment or config.json"
    );
    if args.is_empty() && (saved_policies || saved_allowed) {
        if removed_empty {
            write_json(&[(&path, &file)])?;
        }
        println!(
            "DevSpace is already configured at {}. Run devspace init --force to update it.",
            path.display()
        );
        return Ok(());
    }

    eprintln!("DevSpace setup");
    if policies || allowed {
        eprintln!("Using project roots from the environment without saving them.");
    } else if saved_policies {
        eprintln!("Keeping the existing root policies from config.json.");
    } else {
        let default = match file.get("allowedRoots") {
            None | Some(Value::Null) => env::current_dir()?.display().to_string(),
            Some(roots) => serde_json::from_value::<Vec<String>>(roots.clone())?.join(", "),
        };
        let answer = prompt("Project roots, separated by commas", &default)?;
        let roots = answer
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(absolute)
            .collect::<Result<Vec<_>>>()?;
        ensure!(!roots.is_empty(), "Enter at least one project root");
        file["allowedRoots"] = json!(roots);
    }
    let port = prompt(
        "Local port",
        &file["port"].as_u64().unwrap_or(7676).to_string(),
    )?;
    let port = port
        .parse::<u16>()
        .ok()
        .filter(|n| *n > 0)
        .context("Enter a port between 1 and 65535")?;
    let default = file["publicBaseUrl"]
        .as_str()
        .and_then(|url| origin(url).ok())
        .unwrap_or_default();
    let public = origin(&prompt("Public origin without /mcp", &default)?)?;
    if file["host"].is_null() {
        file["host"] = json!("127.0.0.1");
    }
    file["port"] = json!(port);
    file["publicBaseUrl"] = json!(public);
    let host = file["host"].as_str().context("Invalid host")?;
    write_json(&[(&path, &file)])?;
    println!("Config: {}", path.display());
    println!("Local MCP URL: http://{host}:{port}/mcp");
    println!("Public MCP URL: {public}/mcp");
    println!(
        "Run devspace serve to start the server. Approve access in your browser with Sky Auth."
    );
    Ok(())
}
