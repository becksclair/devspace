# Earlier Asgard gateway

> Superseded on 2026-11-08 by the [Svartal gateway with an Asgard node](svartal-gateway.md). The setup below records the earlier Asgard-hosted gateway.

## Current setup on Asgard (2026-11-03)

ChatGPT’s **DevSpace Gateway** plugin uses `https://devspace-saga.heliasar.com/mcp`. The hostname stays the same when the gateway moves. It currently routes through the shared `asgard-public` Cloudflare tunnel to `127.0.0.1:7679`. Asgard is the only configured machine, runs its executor locally, and is selected when `open_workspace` omits `machine`.

| Asgard user unit | Current role |
| --- | --- |
| `devspace-asgard-gateway.service` | Enabled and active. Runs the installed Node 24 artifact in `~/.local/opt/devspace` with `gateway --config ~/.config/devspace-asgard/gateway.json`. |
| `devspace-asgard-node.service` | Disabled and inactive. Its `node.json` and protected `node.env` remain in `~/.config/devspace-asgard/`. |
| `cloudflared-asgard-public.service` | Serves the public hostname using `~/.cloudflared/asgard-public.yml`. The same tunnel serves other applications. |
| `devspace.service` | Independent standalone MCP service on `127.0.0.1:7676`. Leave it running. |

The local executor uses the node’s allowed roots, workspace state in `~/.local/state/devspace-asgard`, and worktrees in `~/.local/share/devspace-asgard/worktrees`. The gateway keeps its own OAuth database and public workspace bindings in `~/.local/state/devspace-gateway`. Its owner password comes from `~/.devspace/auth.json` through the gateway’s `role-config-source/auth.json` symlink.
