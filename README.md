<p align="center">
  <picture>
    <img src="docs/assets/devspace-logo-light.png" alt="DevSpace logo" width="140">
  </picture>
</p>

<h1 align="center">DevSpace</h1>

<p align="center">Bring a Codex-style coding workflow to ChatGPT.</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" /></a>
</p>

[![DevSpace connected to ChatGPT](docs/assets/devspace-screenshot.png)](docs/assets/devspace-screenshot.png)

**Give ChatGPT a secure connection to your own machine and turn ChatGPT into Codex.**

DevSpace is a self-hosted MCP server that lets ChatGPT and other MCP clients read, edit, search, and run code in your local projects — your files, your tools, your terminal — without uploading your repository to a third party. You run one native Rust `devspace` binary on your machine, expose it through an HTTPS tunnel you control, and authorize clients through your OIDC issuer (Sky Auth) or static API keys.

## Architecture

This fork ships one native Rust binary (`devspace`) that runs all three server roles — standalone (`devspace serve`), multi-machine gateway (`devspace gateway --config <path>`), and private remote executor node (`devspace node --config <path>`) — together with setup, diagnostics, and key/auth CLI subcommands. Both debug and release builds embed the compiled React widget bundle (`dist/ui`), with `DEVSPACE_UI_DIR` available as a runtime override for live widget development. This repository does not publish an npm package.

Three JavaScript/TypeScript components remain intentionally scoped outside the Rust server runtime:

1. **Isolated on-demand `node_repl` bridge** — an optional stdio helper (`bin/node_repl`) spawned only when configured and enabled (hide with `DISABLED_CAPABILITIES=node_repl`). It is not a persistent DevSpace server runtime.
2. **React widget frontend** — `src/ui/` built with Vite and `@heliasar/mcp-ui-kit` into `dist/ui/` before compiling the Rust binary (embedded at compile time in both debug and release builds).
3. **Developer, verification, and release tooling** — Bun/Node tooling for `just dev` (`@heliasar/mcp-kit/dev-host`), `scripts/local-release.mjs`, TypeScript contract-oracle and parity harnesses, and daily T3 fixture verification.

## Installation (Build From Source)

Runtime requirements for the compiled `devspace` binary:

- Git
- Bash (via WSL on Windows)
- `tmux` (for persistent terminals)

Build-time requirements:

- Rust toolchain (`cargo`, Rust 2024 edition)
- Bun `>=1.4` and Node `>=24 <27` (for building the React widget assets and running verification harnesses)
- `just` (optional, recommended for developer commands)

Build the widget bundle and release binary from a checkout:

```bash
bun install --frozen-lockfile
bun run build:app
cargo build --release --locked --bin devspace
```

The resulting executable is `target/release/devspace`. Place it on your `PATH` (for example `~/.local/bin/devspace`) or run it directly.

Then initialize and start the standalone server:

```bash
devspace init
devspace serve
```

For multi-machine deployments, run the same binary in its explicit role:

```bash
devspace gateway --config /path/to/gateway.json
devspace node --config /path/to/node.json
```

During `devspace init`, DevSpace asks for:

- the local project folders MCP clients are allowed to open through DevSpace
- the local port, usually `7676`
- your public HTTPS base URL from Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or another reverse proxy

Use the public origin without `/mcp` during setup:

```text
https://your-tunnel-host.example.com
```

Configure your MCP client with the public `/mcp` URL after setup.

### Authentication and CLI

New OAuth client authorizations go through the configured central OIDC/JWKS issuer (`DEVSPACE_AUTH_ISSUER`, defaulting to Sky Auth) rather than a local password-approval server. DevSpace validates JWT bearer tokens against the issuer's JWKS and can verify active grant status when `DEVSPACE_GRANT_STATUS_SECRET_FILE` is configured.

For existing clients connected before migration, DevSpace preserves read/refresh/revoke continuity for stored local OAuth grants (`devspace-legacy-auth`) without opening new local client registrations or authorizations.

For non-browser clients and scripts, DevSpace supports static API keys and browser-consented OAuth credential files via the native CLI (`--owner-token` is retired):

```bash
devspace auth mint-key --json
devspace auth list-keys
devspace auth revoke-key --key-id <key-id>
devspace auth mint --output /secure/path/devspace-oauth.json
devspace auth mint --hermes-home "${HERMES_HOME:-$HOME/.hermes}" --server-name devspace
```

`devspace init` writes `~/.devspace/config.json` only and leaves any existing legacy `auth.json` untouched. Credential files are written atomically with mode `0600`. Keep all credentials private. See [Setup Guide](docs/setup.md) and [Configuration Reference](docs/configuration.md) for details.

## Connect Your MCP Client

The default local endpoint is:

```text
http://127.0.0.1:7676/mcp
```

Most users connect through a public HTTPS tunnel:

```text
https://your-tunnel-host.example.com/mcp
```

## What ChatGPT Can Do

Once connected, ChatGPT can open one of your approved project folders as a workspace. From there, it can inspect the repo, make scoped edits, run commands, and show you what changed.

DevSpace gives ChatGPT tools to:

- read, write, and edit files inside the opened workspace
- search code and inspect directories
- run shell commands for tests, builds, git, and package scripts
- report logical/canonical paths, real writability, Git state, shell tools, user-systemd, and privilege capabilities when a workspace opens
- preserve configured path aliases while authorizing canonical filesystem targets
- use explicit Git worktrees or automatic `isolated` workspaces that fall back to independent clones when source Git metadata is read-only
- run persistent tmux-backed terminals for interactive processes, debuggers, and long builds
- close workspaces explicitly, cleaning safe managed state while retaining dirty isolated work
- follow project instructions from `AGENTS.md` and `CLAUDE.md`
- discover local agent skills from your skill folders
- show tool cards and live workspace activity in ChatGPT Apps and MCP Apps hosts

### Orchestrate T3 Code

When T3 Code runs on the same machine, DevSpace can also let ChatGPT orchestrate it: find projects and threads by name, start full-access coding threads, steer, interrupt, and read them, answer agent questions, check an inbox of threads that need you or have finished, create and clone projects, and schedule tasks that start threads later. Orchestrator agents connected over MCP can also link pull requests to a thread and have its agent watch them, read or change a thread's model, and fork a thread. The bridge is off by default; enable it in `~/.devspace/config.json` and restart DevSpace:

```json
{ "t3": { "enabled": true } }
```

See [T3 Code orchestration](docs/t3-code.md) for setup, usage, push events, and security implications.

## Mental Model

DevSpace is remote access to selected local folders and, when enabled by host policy, a persistent engineering terminal.

File tools use configured root policies with canonical-target authorization. A friendly alias such as `~/projects -> /srv/pool/projects` remains usable, while a nested symlink to an undeclared target is rejected. Roots may be read-only or read-write.

Shell and terminal tools are deliberately broader than file tools: they can do anything available to the DevSpace service account and may be root-capable on a trusted-host deployment. DevSpace strips its own control-plane credentials (`DEVSPACE_OAUTH_OWNER_TOKEN`, node bearer variables, `DEVSPACE_INFRA_SECRET_NAMES`, and—in standalone and gateway roles—`DEVSPACE_GRANT_STATUS_SECRET_FILE`) from child environments, but it is not a sandbox around shell execution. Treat a connected client like a trusted coding partner with access to your machine.

For a normal ChatGPT coding session:

1. Start your tunnel.
2. Run `devspace serve` (or `devspace gateway --config <path>`).
3. Connect the MCP client to your public `/mcp` URL and authorize via your OIDC issuer.
4. Ask ChatGPT to open a project inside one of your allowed roots.
5. Read the returned capability warnings. Use `mode: "isolated"` when the source checkout is read-only. Active checkout opens are reused; pass `fresh: true` only for an intentionally separate session and review baseline.
6. Use persistent terminal tools for long interactive processes, then `close_workspace` when the workstream is complete.

## Binary transfers

The native gateway and standalone server provide `upload_file` and `download_file`. Both use the machine selected by `open_workspace`. The gateway checks the node’s `fileTransferVersion` before sending bytes. Upgrade nodes first. Older nodes can continue serving the original tools during rollout.

See [binary transfers](plugin/skills/devspace/references/transfers.md) for examples and recovery. Each executor accepts up to 64 concurrent transfers. Linux uses anonymous staging on the destination mount where supported. Other uploads use private executor storage on the same volume or a hidden file beside the destination. Publication is atomic. Restart cleanup reclaims recorded stages only in the original directory. ChatGPT attachment downloads require HTTPS on an OpenAI file host, with byte ranges for larger files. The gateway rejects redirects.

## Platform Support

DevSpace supports Linux, macOS, and Windows through WSL.

| Platform | Status | Notes |
| --- | --- | --- |
| Linux | Supported | Native Rust binary; requires Git, Bash, and `tmux` at runtime. |
| macOS | Supported | Native Rust binary; requires Git, Bash, and `tmux` at runtime. |
| Windows (WSL) | Supported | Run the Linux build inside WSL. |
| Native Windows (Git Bash, PowerShell, `cmd.exe`) | Not supported | The native Rust binary uses Unix process and signal APIs; use WSL. |

Inspect your local setup with:

```bash
devspace doctor
```

## Documentation

- [Setup Guide](docs/setup.md)
- [Native CLI Reference](crates/devspace-cli/README.md)
- [Configuration Reference](docs/configuration.md)
- [Security Model](docs/security.md)
- [T3 Code orchestration](docs/t3-code.md)
- [Widget Host & Local Dev](docs/widget-host.md)
- [Native Executor & Private Node](docs/rust-node.md)
- [Native DevSpace Releases](docs/native-release.md)
- [Svartal gateway with an Asgard node](docs/svartal-gateway.md)
- [Earlier Asgard gateway and return to Saga](docs/asgard-gateway.md)
- [Legacy Node Runtime Artifact](docs/runtime-artifact.md)
- [Troubleshooting Gotchas](docs/gotchas.md)

## Local Development

Install tool dependencies, build the widget bundle and Rust binary, and run verification without touching any live service or user `~/.devspace` configuration:

```bash
just setup       # bun install --frozen-lockfile, build widget assets, fetch Cargo deps
just build       # build dist/ui and target/debug/devspace
just dev         # launch local widget dev-host against target/debug/devspace on throwaway state
just doctor      # run target/debug/devspace doctor in an isolated temporary HOME (use `devspace doctor` directly for real config)
just verify      # format, lint, typecheck, Cargo checks/tests, Rust smoke, and TS oracle tests
```

Additional developer and verification commands:

```bash
just rust-parity         # compare target/debug/devspace against the pinned 58aa049 TS reference
bun run format           # format TS/JS files (oxlint --fix + oxfmt)
bun run test:t3-live     # opt-in live T3 suite (uses provider credits)
bun run build            # versioned build: bumps patch and updates CHANGELOG.md
```

`just dev` (and `bun run dev`) runs `@heliasar/mcp-kit/dev-host` with an ephemeral Ed25519 JWKS (`MCP_DEV_JWKS_URL`, accepted in debug builds only and refused in release builds) and a throwaway Git fixture. It never modifies `~/.devspace` or restarts running services.

### Legacy TypeScript Reference and Rollback

The TypeScript runtime (`src/`), `dist/cli.js`, T3 contract snapshots (`src/testing/t3-tools.snapshot.json`, `src/testing/t3-contract-samples.json`), and historical release helpers remain in the repository as contract oracles and rollback targets while the migration settles:

- `bun run build:check` builds `dist/ui` and compiles the legacy TypeScript `dist/` tree (used by historical Gitea/Node artifact workflows and TS rollback).
- `just dev --connector ts` runs the widget dev-host against the TypeScript connector for side-by-side comparison.
- `bun run release:prepare` / `bun run release:activate` (`scripts/local-release.mjs`) handle both native Rust releases and explicit rollback to prepared Node releases; see [Native DevSpace Releases](docs/native-release.md).
- `bun run rebuild:local` is a Linux-only legacy helper for a user `devspace.service` running from a local `dist/` checkout; default developer commands never restart installed services.

## Origin and License

Originally created by [Waishnav](https://github.com/Waishnav/devspace) and licensed under the [MIT License](LICENSE).
