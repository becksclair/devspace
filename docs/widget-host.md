# Widget host (developer harness)

`src/testing/widget-host/` is a local MCP Apps host for checking the DevSpace workspace card in a
real browser without ChatGPT, Claude, or the production server. It starts a real DevSpace server
in-process with a throwaway seeded Git workspace, loads the widget resource with `resources/read`,
frames it through a sandbox proxy, and delivers real `tools/call` results to it with `AppBridge`
from `@modelcontextprotocol/ext-apps/app-bridge`.

It is not a security boundary: the proxy runs real tools, including shell commands, against the
temporary workspace with your account's authority. It is not a substitute for testing in ChatGPT
and Claude, whose sandboxes, CSP, fonts, sizing, and lifecycle differ from this harness.

## Running it

```sh
bun run build:check                 # once, and after widget changes: builds dist/ui
bun run widget:host                 # --widgets full (default)
bun run widget:host --widgets changes
bun run widget:host --widgets workspace
```

The launcher prints one line with the host page URL, for example
`http://127.0.0.1:53817/?scenario=index`; open it as `127.0.0.1`, since requests with a
`localhost` Host header are refused. Ctrl-C, SIGTERM, or SIGHUP stops the servers and removes the
temporary directories; a second signal during that cleanup does not interrupt it, and an uncaught
exception or unhandled rejection runs the same cleanup and exits non-zero. Everything binds `127.0.0.1` on ephemeral ports unless `--port`, `--devspace-port`,
or `--sandbox-port` is given; ports 3000 and 7676-7680 are refused. `--tool-naming legacy` switches
DevSpace to the long tool names; scenarios discover names from `tools/list`.

The widget mode decides which scenarios can render, as in production:

| Mode | Renders |
|---|---|
| `full` | every card except the review card (`show_changes` is not registered in standalone `full`) |
| `changes` | `open_workspace`, `workspace_status`, `close_workspace`, `show_changes*` |
| `workspace` | DevSpace runs as a gateway with one local machine; only `open_workspace`, which becomes the live activity feed (`activity_feed`) |

`?scenario=index` lists every scenario and whether the current mode can render it.

## Deep links and automation

`?scenario=<id>&theme=light|dark&width=360|480|768[&csp=wasm]` runs a scenario without clicks.
The page sets `document.documentElement.dataset.harnessState` to `loading`, then `ready` or
`error` (the error text is in `#harness-error`); wait for `ready` before taking a screenshot. The
widget is inside `#stage`. Read, write, and edit cards are collapsed until their header is clicked;
an automated browser reaches it through the two nested frames.

A widget failure turns the state to `error` even after `ready`, so check it again after clicking:
an uncaught error, an unhandled rejection, or any CSP violation other than the one known benign
report (zod's `new Function` probe, `script-src` blocking `eval` in the `mcp-app-vendor` chunk).
A blocked WebAssembly compilation reports `blocked wasm-eval`. The page also sets
`data-harness-failures` and `data-harness-csp-violations` on `<html>`.

The toolbar can switch theme and width live (sent as `ui/notifications/host-context-changed`),
re-send the last tool result, and send `ui/resource-teardown`. The bridge log panel shows every
message in both directions; the CSP panel shows the policy applied to the widget document.
