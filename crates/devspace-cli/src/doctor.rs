use std::{
    env::consts::{ARCH, OS},
    path::Path,
    time::Duration,
};

use anyhow::Result;
use devspace_gateway::{
    executor::executor_config,
    settings::{Settings, config_path, process_env},
};
use rusqlite::{Connection, OpenFlags};

pub async fn run() -> Result<()> {
    let path = config_path(&process_env)?;
    println!("Config dir: {}", path.parent().unwrap().display());
    println!(
        "Config file: {}",
        if path.exists() {
            path.to_string_lossy()
        } else {
            "missing".into()
        }
    );
    println!("DevSpace: {} (native)", env!("CARGO_PKG_VERSION"));
    println!("Platform: {OS} {ARCH}");
    let git = tokio::process::Command::new("git")
        .arg("--version")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(Duration::from_secs(5), git).await {
        Ok(Ok(out)) if out.status.success() => {
            println!("Git: {}", String::from_utf8_lossy(&out.stdout).trim())
        }
        _ => println!("Git: unavailable"),
    }
    println!("SQLite: {}", rusqlite::version());
    println!("OAuth: Sky Auth (browser approval)");
    if let Err(e) = inspect().await {
        println!("Config status: {e:#}");
    }
    Ok(())
}

async fn inspect() -> Result<()> {
    let settings = Settings::standalone(&process_env)?;
    println!(
        "Local MCP URL: http://{}:{}/mcp",
        settings.host, settings.port
    );
    println!("Public MCP URL: {}", settings.resource());
    println!("Allowed hosts: {}", settings.allowed_hosts.join(", "));
    let machine = &settings.machine;
    if let Some(policies) = machine["roots"].as_array() {
        for policy in policies {
            println!(
                "Root policy: {} [{}] aliases={}",
                policy["path"], policy["access"], policy["aliases"]
            );
        }
    } else {
        println!("Allowed roots: {}", machine["allowedRoots"]);
    }

    let config = executor_config(&settings)?;
    if !config.skipped_roots.is_empty() {
        let skipped = config
            .skipped_roots
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        println!("Skipped missing roots: {skipped}");
    }
    let global = &config.global_instructions_file;
    println!(
        "Global instructions: {} ({})",
        global.display(),
        if global.exists() {
            "present"
        } else {
            "missing"
        }
    );
    let shell = &machine["shell"];
    println!(
        "Bash shell: {} ({})",
        shell["path"].as_str().unwrap_or("/bin/bash"),
        shell["mode"].as_str().unwrap_or("service")
    );
    println!(
        "Filtered child secret names: {}",
        settings.secret_names.join(", ")
    );
    let terminals = &machine["terminals"];
    let runtime = terminals["runtimeDir"]
        .as_str()
        .map(Into::into)
        .unwrap_or_else(|| settings.state_dir.join("terminal-runtime"));
    println!(
        "Terminals: {} runtime={} max={}/{} idle={}s user-systemd={}",
        terminals["backend"].as_str().unwrap_or("tmux"),
        runtime.display(),
        terminals["maxPerWorkspace"],
        terminals["maxTotal"],
        terminals["idleTtlSeconds"],
        terminals["useUserSystemd"]
    );
    println!(
        "Maintenance: every {}s closed={}s checkout={}s isolated={}s",
        config.maintenance_interval_seconds,
        config.closed_session_ttl_seconds,
        config.checkout_idle_ttl_seconds,
        config.isolated_idle_ttl_seconds
    );
    let disabled = settings
        .disabled
        .iter()
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    println!(
        "Disabled capabilities: {}",
        if disabled.is_empty() {
            "(none)"
        } else {
            &disabled
        }
    );
    println!(
        "sky-cua: {} (projectRoot={} bin={} {})",
        if settings.disabled.contains("sky-cua") {
            "disabled"
        } else {
            "enabled"
        },
        settings.sky_cua_root.display(),
        settings.sky_cua_bin.display(),
        if settings.sky_cua_bin.is_file() {
            "present"
        } else {
            "missing"
        }
    );
    match tokio::task::spawn_blocking(move || config.shell_diagnostics()).await? {
        Ok(probe) => println!("{probe}"),
        Err(e) => println!("Shell capability probe: {e:#}"),
    }
    match session_counts(&settings.state_dir) {
        Ok((active, closed)) => println!("Workspace sessions: {active} active, {closed} closed"),
        Err(_) => println!("Workspace sessions: unavailable"),
    }
    Ok(())
}

fn session_counts(dir: &Path) -> Result<(i64, i64)> {
    let path = dir.join("devspace.sqlite");
    if !path.try_exists()? {
        return Ok((0, 0));
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !db.table_exists(None, "workspace_sessions")? {
        return Ok((0, 0));
    }
    Ok(db.query_row(
        "SELECT count(*) FILTER (WHERE status='active'), count(*) FILTER (WHERE status='closed') FROM workspace_sessions",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}
