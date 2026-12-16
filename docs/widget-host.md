# Widget host (developer harness)

`just dev` (`scripts/dev.ts`) runs the shared `@heliasar/mcp-kit/dev-host` loopback MCP host against
a real DevSpace connector with a throwaway seeded Git workspace. Every request is signed with an
ephemeral Ed25519 JWT whose JWKS is served on loopback (`MCP_DEV_JWKS_URL`), so the connector runs
its real bearer verifier instead of an auth bypass.

It is not a security boundary: the connector runs real tools, including shell commands, against the
temporary workspace with your account's authority. It is not a substitute for testing in ChatGPT
and Claude, whose sandboxes, CSP, fonts, sizing, and lifecycle differ from the local dev host.

## Running it

```sh
just dev                                      # builds dist/ui, starts dev-host (--widgets full), opens browser
just dev --widgets changes                    # show_changes review cards
just dev --widgets workspace                  # gateway mode with live workspace_activity polling
just dev --no-open                            # headless QA (prints the URL on stdout)
bun run widget:host --widgets changes         # alias for `bun scripts/dev.ts --no-open`
```

When `target/debug/devspace` is built (or `--binary <path>` / `--connector rust` is passed),
`just dev` spawns the Rust binary with `devspace gateway --config <tmp>` and `MCP_DEV_JWKS_URL`.
Otherwise it runs the TypeScript dev connector (`scripts/dev-connector.ts`) with the exact same
signed-JWT dev-profile contract (`iss: https://auth.heliasar.com`, `sub: devspace-dev`,
`scope: devspace`).

Edits under `src/ui/` trigger `bun run build:app` and call `host.reload()`, which re-reads the
widget resource and replays the latest result without re-running tools. In Rust connector mode,
rebuilding the binary restarts the connector and reconnects open pages via `host.connect()`.

Ctrl-C, SIGTERM, or SIGHUP stops the connector, closes the dev host, and removes all temporary
directories. Everything binds `127.0.0.1` on ephemeral ports unless `--port` is given; ports 3000
and 7676–7680 are refused. `--tool-naming legacy` switches DevSpace to long tool names.

## Widget modes

| Mode | Renders |
|---|---|
| `full` | every card except `show_changes` (not registered in standalone `full`) |
| `changes` | `open_workspace`, `workspace_status`, `close_workspace`, `show_changes*` |
| `workspace` | gateway mode with one local machine; `open_workspace` becomes the live activity feed (`activity_feed`) |

## Deep links and automation

`@heliasar/mcp-kit/dev-host` supports deep links:

```text
?scenario=<id>&dialect=apps|openai&theme=light|dark&width=360|480|768&mode=inline|fullscreen|pip
```

- `dialect=apps` exercises the MCP Apps (`ui/*`) `AppBridge` protocol.
- `dialect=openai` injects `window.openai` (`toolOutput`, `toolResponseMetadata`, `openai:set_globals`, `callTool`).
- Wait for `document.documentElement.dataset.harnessState !== "loading"` (`ready` or `error`, error text in `#harness-error`).
- The widget renders inside `#stage`, two frames deep (`#stage iframe` → `iframe`).
- Any uncaught widget error, unhandled rejection, or CSP violation turns `data-harness-state` to `error` even after `ready`.
