// TypeScript dev-profile connector runner used by `scripts/dev.ts` (`just dev`) while the Rust
// `devspace gateway` binary is being ported. Implements the exact same process contract agreed
// with the Rust gateway lane:
//   - Requires `MCP_DEV_JWKS_URL` (loopback Ed25519 JWKS from `@heliasar/mcp-kit/dev-host`).
//   - Reads `DEVSPACE_AUTH_ISSUER` (default `https://auth.heliasar.com`), `DEVSPACE_UI_DIR`,
//     `DEVSPACE_WIDGETS` (default `workspace`), and `DEVSPACE_TOOL_NAMING` (default `short`).
//   - Accepts `--config <path>` (a gateway config JSON) and `--standalone` (for `full`/`changes`).
//   - Binds 127.0.0.1:0 (or `config.port`) and prints `devspace gateway listening on http://127.0.0.1:<port>`
//     as its first stdout line.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { ToolNamingMode } from "../src/config.js";
import type { GatewayRoleConfig } from "../src/role-config.js";
import { startHarness, type HarnessWidgetMode } from "../src/testing/widget-host/harness-server.js";

const { values } = parseArgs({
  options: {
    config: { type: "string" },
    standalone: { type: "boolean", default: false },
  },
  strict: true,
});

const jwksUrl = process.env.MCP_DEV_JWKS_URL;
if (!jwksUrl) {
  console.error("dev-connector: MCP_DEV_JWKS_URL is required in dev mode");
  process.exit(2);
}

if (!values.config) {
  console.error("dev-connector: --config <path> is required");
  process.exit(2);
}

const roleConfig = JSON.parse(readFileSync(values.config, "utf8")) as GatewayRoleConfig;
const localMachine = roleConfig.machines.find((machine) => machine.kind === "local");
const projectsRoot = localMachine?.roots?.[0]?.path ?? localMachine?.allowedRoots?.[0];
if (!projectsRoot) {
  console.error("dev-connector: gateway config must define a local machine root");
  process.exit(2);
}

const widgets = (process.env.DEVSPACE_WIDGETS ?? "workspace") as HarnessWidgetMode | "off";
const toolNaming = (process.env.DEVSPACE_TOOL_NAMING ?? "short") as ToolNamingMode;
const issuer = process.env.DEVSPACE_AUTH_ISSUER ?? "https://auth.heliasar.com";
const uiDir = process.env.DEVSPACE_UI_DIR || undefined;
const port = typeof roleConfig.port === "number" ? roleConfig.port : 0;

const harness = await startHarness({
  widgets,
  toolNaming,
  devspacePort: port,
  gateway: !values.standalone,
  uiDir,
  projectsRoot,
  stateDir: roleConfig.stateDir,
  devAuth: { jwksUrl, issuer },
});

console.log(`devspace gateway listening on ${harness.devspaceOrigin}`);

let closing: Promise<void> | undefined;
function stop(code: number): void {
  closing ??= harness.close().finally(() => process.exit(code));
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => stop(0));
}
