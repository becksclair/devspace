mod node;

use std::{
    io::{IsTerminal, stdin, stdout},
    path::Path,
    process::ExitCode,
    time::Duration,
};

use anyhow::{Result, bail};
use devspace_gateway::{server, settings};

const USAGE: &str = "DevSpace

Usage:
  devspace                          Run first-time setup if needed, then start the server
  devspace serve                    Start the server
  devspace gateway --config <path>  Start the public gateway
  devspace node --config <path>     Start the private node
  devspace init                     Create or update ~/.devspace/config.json
  devspace doctor                   Show config and runtime status
  devspace config get               Print persisted config
  devspace config set publicBaseUrl <url|null>
  devspace auth mint --output <file>|--hermes-home <directory> [options]
  devspace auth mint-key [options]
  devspace auth revoke-key --key-id <id>
  devspace auth list-keys
  devspace --version

For temporary tunnels:
  DEVSPACE_PUBLIC_BASE_URL=https://example.trycloudflare.com devspace serve";

/// How long work that nobody waits for may keep a finished process alive.
const RUNTIME_DRAIN: Duration = Duration::from_millis(500);

fn main() -> ExitCode {
    // Children inherit the limit, so raise it before anything starts one.
    if let Err(error) = raise_open_file_limit() {
        eprintln!("Cannot raise the open file limit: {error}");
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = tokio::runtime::Runtime::new().expect("a Tokio runtime");
    let code = runtime.block_on(run(&args)).unwrap_or_else(|error| {
        eprintln!("{error:#}");
        ExitCode::FAILURE
    });
    // Dropping the runtime would wait for blocking work without a limit.
    runtime.shutdown_timeout(RUNTIME_DRAIN);
    code
}

/// Raises the soft open file limit towards the hard one, as Node.js does.
/// Services often start with a soft limit of 256 or 1024, which is too low for
/// some of the commands that DevSpace runs.
fn raise_open_file_limit() -> std::io::Result<()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is valid for writes during the call.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let raise = |soft| {
        let wanted = libc::rlimit {
            rlim_cur: soft,
            ..limit
        };
        // SAFETY: `wanted` is valid for reads during the call.
        match unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &wanted) } {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        }
    };

    // Node.js stops at this value when there is no hard limit.
    let target = match limit.rlim_max {
        libc::RLIM_INFINITY => (1 << 20) - 1,
        hard => hard,
    };
    if limit.rlim_cur >= target {
        return Ok(());
    }
    let Err(refused) = raise(target) else {
        return Ok(());
    };

    // macOS can refuse more than its limit per process, so search for that.
    let (mut accepted, mut rejected) = (limit.rlim_cur, target);
    while accepted + 1 < rejected {
        let middle = accepted + (rejected - accepted) / 2;
        match raise(middle) {
            Ok(()) => accepted = middle,
            Err(_) => rejected = middle,
        }
    }
    if accepted == limit.rlim_cur {
        return Err(refused);
    }
    Ok(())
}

async fn run(args: &[String]) -> Result<ExitCode> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words[..] {
        [] | ["serve" | "start"] => serve().await,
        ["gateway", "--config", path] => {
            server::serve_gateway(Path::new(path)).await?;
            Ok(ExitCode::SUCCESS)
        }
        ["node", "--config", path] => {
            node::serve(path).await?;
            Ok(ExitCode::SUCCESS)
        }
        ["gateway" | "node", ..] => bail!("Usage: devspace gateway|node --config <path>"),
        ["init" | "doctor" | "config" | "auth", ..] => devspace_cli::run(args).await,
        ["help" | "--help" | "-h"] => {
            println!("{USAGE}");
            Ok(ExitCode::SUCCESS)
        }
        ["--version" | "-V"] => {
            println!("devspace {}", env!("CARGO_PKG_VERSION"));
            Ok(ExitCode::SUCCESS)
        }
        _ => bail!("{USAGE}"),
    }
}

async fn serve() -> Result<ExitCode> {
    if !settings::is_configured(&settings::process_env)? {
        if !(stdin().is_terminal() && stdout().is_terminal()) {
            bail!("DevSpace is not set up yet. Run `devspace init`.");
        }
        let set_up = devspace_cli::run(&["init".to_owned()]).await?;
        if set_up != ExitCode::SUCCESS {
            return Ok(set_up);
        }
    }
    server::serve_standalone().await?;
    Ok(ExitCode::SUCCESS)
}
