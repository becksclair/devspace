//! Operator commands called by the native DevSpace binary.
mod config;
mod doctor;
mod files;
mod keys;
mod oauth;

use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use devspace_gateway::settings::{Settings, process_env};

/// The first argument is the command. The binary prints errors on stderr.
pub async fn run(args: &[String]) -> Result<ExitCode> {
    let (command, args) = args.split_first().context("Missing command")?;
    match command.as_str() {
        "init" => config::init(args)?,
        "config" => config::config(args)?,
        "doctor" if args.is_empty() => doctor::run().await?,
        "doctor" if help(args) => println!("Usage: devspace doctor"),
        "doctor" => bail!("Usage: devspace doctor"),
        "auth" => match args.split_first() {
            Some((command, args)) if command == "mint" => oauth::mint(args).await?,
            Some((command, args))
                if matches!(command.as_str(), "mint-key" | "list-keys" | "revoke-key") =>
            {
                keys::run(command, args)?
            }
            _ if help(args) => {
                println!("Usage: devspace auth mint|mint-key|revoke-key|list-keys [options]")
            }
            _ => bail!("Usage: devspace auth mint|mint-key|revoke-key|list-keys [options]"),
        },
        _ => bail!("Unknown command"),
    }
    Ok(ExitCode::SUCCESS)
}

fn help(args: &[String]) -> bool {
    matches!(args, [flag] if flag == "-h" || flag == "--help")
}

fn value<'a>(flag: &str, args: &mut std::slice::Iter<'a, String>) -> Result<&'a str> {
    args.next()
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty() && !value.starts_with("--"))
        .with_context(|| format!("Missing value for {flag}"))
}

// Gateway operators may have workspace widgets enabled. That setting only
// restricts standalone serving and should not prevent credential management.
fn auth_settings(origin: Option<&str>) -> Result<Settings> {
    Settings::standalone(&|key| match key {
        "DEVSPACE_PUBLIC_BASE_URL" if origin.is_some() => origin.map(str::to_owned),
        "DEVSPACE_WIDGETS" => None,
        _ => process_env(key),
    })
}
