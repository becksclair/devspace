# Setup Guide

This guide covers building, configuring, and running the native Rust `devspace` binary so ChatGPT or another MCP host can work in local projects.

## Requirements

Runtime requirements:

- Git
- Bash (run inside WSL on Windows; native Windows is not supported by the Rust binary)
- `tmux` (for persistent terminals)
- a public HTTPS URL that forwards to the local DevSpace server

Build-from-source requirements:

- Rust toolchain (`cargo`, Rust 2024 edition)
- Bun `>=1.4` and Node `>=24 <27` (for building the React widget assets embedded in `devspace` builds)

DevSpace does not create the public tunnel for you. Use Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or your own HTTPS reverse proxy.

## Build From Source

```bash
bun install --frozen-lockfile
bun run build:app
cargo build --release --locked --bin devspace
```

Copy `target/release/devspace` onto your `PATH` (for example `~/.local/bin/devspace`), or invoke `./target/release/devspace` directly.

## Initialize And Configure

Run:

```bash
devspace init
```

The setup flow asks one question at a time and writes `~/.devspace/config.json` only (mode `0600`, following any existing symlink target and leaving legacy `auth.json` untouched). If `DEVSPACE_ROOTS` or `DEVSPACE_ALLOWED_ROOTS` is set in the environment, `devspace init` uses those folders without copying them into `config.json` — keep the same variable set when starting `devspace serve`. Pass `--force` to update an already-configured `config.json`.

### Project Roots

Choose the folders MCP clients are allowed to open through DevSpace. Keep this narrow.

Examples:

```text
~/personal,~/work
```

```text
/Users/alice/dev,/Users/alice/work
```

### Local Port

The default is `7676`.

The local MCP URL is:

```text
http://127.0.0.1:7676/mcp
```

### Public Base URL

Start your tunnel or reverse proxy before entering this value. Point the tunnel at:

```text
http://127.0.0.1:7676
```

Enter the public origin without `/mcp`:

```text
https://your-tunnel-host.example.com
```

Configure the MCP client with the full MCP endpoint:

```text
https://your-tunnel-host.example.com/mcp
```

## Start The Server

Standalone mode:

```bash
devspace serve
```

Multi-machine roles use an explicit JSON config file (see [Configuration Reference](configuration.md#gateway-and-node-roles)):

```bash
devspace gateway --config /path/to/gateway.json
devspace node --config /path/to/node.json
```

If your tunnel URL changes for one standalone run, override it without rewriting config:

```bash
DEVSPACE_PUBLIC_BASE_URL="https://new-tunnel.example.com" devspace serve
```

For a stable public URL, persist it:

```bash
devspace config set publicBaseUrl https://devspace.example.com
devspace serve
```

## Authorize The Client

New OAuth clients discover the configured central OIDC issuer (`DEVSPACE_AUTH_ISSUER`, defaulting to Sky Auth) from `/.well-known/oauth-protected-resource` and complete standard browser consent there. DevSpace does not expose a local client-registration or owner-password approval page.

For non-interactive scripts or clients that use static bearer tokens, mint a key directly into the local state store:

```bash
devspace auth mint-key --json
```

Or use `devspace auth mint` to obtain an OAuth credential bundle through the central issuer using browser consent (`--owner-token` is retired; see [Native CLI Reference](../crates/devspace-cli/README.md)):

```bash
devspace auth mint --output /secure/path/devspace-oauth.json
devspace auth mint --hermes-home "${HERMES_HOME:-$HOME/.hermes}" --server-name devspace
```

Keep generated credential files private (mode `0600`).

The default configuration directory is:

```text
~/.devspace/config.json
```

## Check Your Setup

Run:

```bash
devspace doctor
```

The doctor command reports the resolved configuration, platform, Git, Bash, `tmux`, public URL, allowed hosts, root policies, executor `PATH`, optional bridge binaries, and SQLite workspace session counts.

## Running From A Local Checkout

For local development and widget preview without touching `~/.devspace` or any running service:

```bash
just setup
just dev
```

`just dev` builds the widget assets and Rust debug binary (`target/debug/devspace`), starts an isolated loopback dev-host with an ephemeral Ed25519 JWKS (`MCP_DEV_JWKS_URL`) and a throwaway Git fixture, and watches for UI and binary changes. See [Widget host](widget-host.md).
