mod node;

use std::path::Path;

use anyhow::{Result, bail};
use devspace_gateway::{server, settings};

const USAGE: &str = "DevSpace

Usage:
  devspace serve                    Start the server
  devspace gateway --config <path>  Start the public gateway
  devspace node --config <path>     Start the private node
  devspace --version

For temporary tunnels:
  DEVSPACE_PUBLIC_BASE_URL=https://example.trycloudflare.com devspace serve";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words[..] {
        [] | ["serve" | "start"] => {
            if !settings::is_configured(&settings::process_env)? {
                bail!("DevSpace is not set up yet. Run `devspace init`.");
            }
            server::serve_standalone().await
        }
        ["gateway", "--config", path] => server::serve_gateway(Path::new(path)).await,
        ["node", "--config", path] => node::serve(path).await,
        ["gateway" | "node", ..] => bail!("Usage: devspace gateway|node --config <path>"),
        ["help" | "--help" | "-h"] => {
            println!("{USAGE}");
            Ok(())
        }
        ["--version" | "-V"] => {
            println!("devspace {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        _ => bail!("{USAGE}"),
    }
}
