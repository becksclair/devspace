// Local developer host for DevSpace widgets using `@heliasar/mcp-kit/dev-host`.
//
// Starts the shared loopback dev host (ephemeral Ed25519 JWKS, dual MCP Apps + window.openai
// dialects, double-iframe sandbox, CSP enforcement), launches a throwaway DevSpace connector
// (Rust `target/debug/devspace gateway --config <path>` when built or selected, otherwise the
// TypeScript dev connector using the exact same signed-JWT dev contract), seeds throwaway Git
// fixtures, prepares DevSpace's multi-step scenarios over signed MCP requests, and watches
// `src/ui/` (and the Rust binary when active) to rebuild and hot-reload open widget tabs.
//
// Usage: just dev [--widgets full|changes|workspace] [--tool-naming short|legacy]
//                 [--connector auto|ts|rust] [--binary <path>] [--port N]
//                 [--no-open] [--no-watch]

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startDevHost, type Scenario as DevHostScenario } from "@heliasar/mcp-kit/dev-host";
import type { ToolNamingMode } from "../src/config.js";
import { seedFixtureRepository } from "../src/testing/widget-host/fixture.js";
import { widgetBundleExists, type HarnessWidgetMode } from "../src/testing/widget-host/harness-server.js";
import {
  SCENARIOS,
  ToolCatalog,
  createScenarioContext,
  scenarioUnavailableReason,
  toolResourceUri,
  type HarnessTransport,
  type Scenario,
} from "../src/testing/widget-host/scenarios.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_RUST_BINARY = join(REPO_ROOT, "target", "debug", "devspace");
const TSX_CLI = realpathSync(join(REPO_ROOT, "node_modules", ".bin", "tsx"));

/** Resolves the real Node binary under the caller's environment (bypassing version-manager shims when HOME is overridden). */
function resolveNodeExecutable(): string {
  const probe = Bun.spawnSync(["node", "-p", "process.execPath"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const resolved = probe.stdout.toString().trim();

  return probe.success && resolved ? resolved : "node";
}
const UI_SOURCE_DIR = join(REPO_ROOT, "src", "ui");
const UI_DIST_DIR = join(REPO_ROOT, "dist", "ui");
const WIDGET_MODES: HarnessWidgetMode[] = ["full", "changes", "workspace"];
const TOOL_NAMING_MODES: ToolNamingMode[] = ["short", "legacy"];
const CONNECTOR_MODES = ["auto", "ts", "rust"] as const;
const RESERVED_PORTS = new Set([3000, 7676, 7677, 7678, 7679, 7680]);
const DEFAULT_ISSUER = "https://auth.heliasar.com";
const DEFAULT_SUBJECT = "devspace-dev";
const DEV_SCOPE = "devspace";
const DISABLED_CAPABILITIES = ["sky-cua", "node_repl", "t3"];
const LISTENING_PATTERN = /listening on (http:\/\/127\.0\.0\.1:\d+)/;

const USAGE = `Usage: just dev [--widgets full|changes|workspace] [--tool-naming short|legacy]
                [--connector auto|ts|rust] [--binary <path>] [--port N]
                [--no-open] [--no-watch]

  --widgets      DevSpace widget mode (default full). "workspace" runs gateway mode with the live
                 activity feed; "changes" exposes show_changes review cards.
  --tool-naming  DevSpace tool naming mode (default short).
  --connector    Connector backend: auto (default: Rust binary if built, else TS), ts, or rust.
  --binary       Explicit path to a Rust devspace binary (implies --connector rust).
  --port         Dev-host page port on 127.0.0.1 (default 0: ephemeral). Ports 3000 and 7676-7680 refused.
  --no-open      Do not open the host URL in a browser (for headless QA and tests).
  --no-watch     Disable src/ui and Rust binary file watching.`;

function fail(message: string): never {
  console.error(`dev: ${message}`);
  process.exit(2);
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 0;

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) fail("--port must be a port number");
  if (RESERVED_PORTS.has(parsed)) fail(`--port ${parsed} is reserved for other local services; choose another port`);

  return parsed;
}

const { values } = parseArgs({
  options: {
    widgets: { type: "string", default: "full" },
    "tool-naming": { type: "string", default: "short" },
    connector: { type: "string", default: "auto" },
    binary: { type: "string" },
    port: { type: "string" },
    "no-open": { type: "boolean", default: false },
    "no-watch": { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
  strict: true,
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
if (!WIDGET_MODES.includes(values.widgets as HarnessWidgetMode)) {
  fail(`--widgets must be one of ${WIDGET_MODES.join(", ")} (got "${values.widgets}")`);
}
if (!TOOL_NAMING_MODES.includes(values["tool-naming"] as ToolNamingMode)) {
  fail(`--tool-naming must be one of ${TOOL_NAMING_MODES.join(", ")}`);
}
if (!CONNECTOR_MODES.includes(values.connector as (typeof CONNECTOR_MODES)[number])) {
  fail(`--connector must be one of ${CONNECTOR_MODES.join(", ")}`);
}

const widgets = values.widgets as HarnessWidgetMode;
const toolNaming = values["tool-naming"] as ToolNamingMode;
const hostPort = parsePort(values.port);
const issuer = process.env.DEVSPACE_AUTH_ISSUER || DEFAULT_ISSUER;
const rustBinary = values.binary ? resolve(values.binary) : DEFAULT_RUST_BINARY;
const useRust =
  Boolean(values.binary) || values.connector === "rust" || (values.connector === "auto" && existsSync(rustBinary));

if (useRust && !existsSync(rustBinary)) {
  fail(`Rust binary not found at ${rustBinary}. Build it with \`cargo build\` or pass --connector ts.`);
}
if (!widgetBundleExists(UI_DIST_DIR)) {
  console.error("[dev] dist/ui missing; building widget bundle...");
  const build = Bun.spawnSync(["bun", "run", "build:app"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "inherit",
  });
  if (!build.success) fail("widget build failed (`bun run build:app`)");
}

// tmux sockets live under the state directory; macOS's long tmpdir exceeds the Unix socket path
// limit, so use /tmp there, matching the terminal test suites.
const tempBase = process.platform === "darwin" ? "/tmp" : tmpdir();
const tempRoot = realpathSync(mkdtempSync(join(tempBase, "devspace-dev-")));
const projectsRoot = join(tempRoot, "projects");
const stateDir = join(tempRoot, "state");
const gatewayState = join(stateDir, "gateway");
const machineState = join(stateDir, "machine");
const worktreeRoot = join(stateDir, "worktrees");
const configPath = join(tempRoot, "gateway-config.json");

mkdirSync(projectsRoot, { recursive: true });
mkdirSync(gatewayState, { recursive: true });
mkdirSync(machineState, { recursive: true });
mkdirSync(worktreeRoot, { recursive: true });

writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      role: "gateway",
      host: "127.0.0.1",
      port: 0,
      publicBaseUrl: "http://127.0.0.1:0",
      stateDir: gatewayState,
      machines: [
        {
          id: "dev",
          displayName: "Dev Machine",
          kind: "local",
          canonical: true,
          roots: [{ path: projectsRoot, access: "read-write" }],
          stateDir: machineState,
          worktreeRoot,
          terminals: {
            backend: "tmux",
            runtimeDir: join(machineState, "terminal-runtime"),
            useUserSystemd: false,
          },
          disabledCapabilities: DISABLED_CAPABILITIES,
        },
      ],
    },
    null,
    2,
  )}\n`,
);

let fixtureCount = 0;
async function createFixture(): Promise<string> {
  fixtureCount += 1;
  const path = join(projectsRoot, `fixture-${String(fixtureCount).padStart(3, "0")}`);
  await seedFixtureRepository(path);

  return path;
}

const scenarios: DevHostScenario[] = [];
const host = await startDevHost({
  issuer,
  subject: DEFAULT_SUBJECT,
  scopes: [DEV_SCOPE],
  scenarios,
  port: hostPort,
});

interface RunningConnector {
  child: ChildProcess;
  origin: string;
  mcpUrl: string;
  stop(): Promise<void>;
}

let activeConnectorStop: (() => Promise<void>) | undefined;

const nodeBinary = useRust ? undefined : resolveNodeExecutable();

async function spawnConnector(): Promise<RunningConnector> {
  if (shuttingDown) throw new Error("shutting down");

  // Run the TS dev connector under Node + tsx so native Node addons (better-sqlite3) load with
  // Node's ABI rather than Bun's N-API shim.
  const command = useRust ? rustBinary : nodeBinary!;
  const args = useRust
    ? ["gateway", "--config", configPath]
    : [
        TSX_CLI,
        join(REPO_ROOT, "scripts", "dev-connector.ts"),
        "--config",
        configPath,
        ...(widgets === "workspace" ? [] : ["--standalone"]),
      ];
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    detached: true,
    env: {
      PATH: process.env.PATH,
      HOME: tempRoot,
      TMPDIR: process.env.TMPDIR,
      MCP_DEV_JWKS_URL: host.jwksUrl,
      DEVSPACE_AUTH_ISSUER: issuer,
      DEVSPACE_UI_DIR: UI_DIST_DIR,
      DEVSPACE_STATE_DIR: gatewayState,
      DEVSPACE_WIDGETS: widgets,
      DEVSPACE_TOOL_NAMING: toolNaming,
      DEVSPACE_SKILLS: "false",
      DEVSPACE_AUTOLOAD_SKILLS: "",
      DEVSPACE_AGENT_DIR: join(stateDir, "agent"),
      DEVSPACE_GLOBAL_INSTRUCTIONS_FILE: join(stateDir, "AGENTS.md"),
      DEVSPACE_LOG_LEVEL: "silent",
      DISABLED_CAPABILITIES: DISABLED_CAPABILITIES.join(","),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });

  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;

    child.kill("SIGTERM");
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolveDelay) => setTimeout(() => resolveDelay(true), 4_000).unref()),
    ]);
    if (timedOut && child.exitCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  };
  activeConnectorStop = stop;

  const lines = createInterface({ input: child.stdout });
  const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      rejectOrigin(new Error(`connector exited before reporting its address (${signal ?? code ?? "unknown"})`));
    };
    child.once("exit", onExit);
    lines.on("line", (line) => {
      const match = LISTENING_PATTERN.exec(line);
      if (match?.[1]) {
        child.off("exit", onExit);
        resolveOrigin(match[1]);
      }
    });
  });

  // Drain any subsequent stdout lines (e.g. JSON logs from Rust gateway) so the pipe never fills.
  lines.on("line", () => undefined);

  return { child, origin, mcpUrl: `${origin}/mcp`, stop };
}

function devHostTransport(): HarnessTransport {
  const endpoint = new URL("/api/mcp", host.url).href;

  return {
    async rpc(method, params = {}) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, params, scopes: [DEV_SCOPE] }),
      });
      const body = (await response.json()) as {
        result?: Record<string, unknown>;
        error?: { message?: string; code?: number };
      };
      if (!response.ok || !body.result) {
        return {
          error: {
            code: typeof body.error?.code === "number" ? body.error.code : response.status,
            message: body.error?.message ?? `HTTP ${response.status}`,
          },
        };
      }

      return { result: body.result };
    },
    createFixture,
  };
}

const cleanupCallbacks: Array<() => Promise<void> | void> = [];
let terminalCleanups: Array<() => Promise<void> | void> = [];

async function prepareScenarios(): Promise<void> {
  terminalCleanups = [];
  const transport = devHostTransport();
  const catalog = await ToolCatalog.load(transport);
  const ctx = createScenarioContext(transport, catalog);
  const preparedList: DevHostScenario[] = [];

  for (const scenario of SCENARIOS) {
    if (scenarioUnavailableReason(scenario, catalog, { requireWidget: true })) continue;

    const entry = await prepareSingleScenario(scenario, catalog, ctx);
    if (entry) preparedList.push(entry);
  }

  scenarios.splice(0, scenarios.length, ...preparedList);
}

async function prepareSingleScenario(
  scenario: Scenario,
  catalog: ToolCatalog,
  ctx: ReturnType<typeof createScenarioContext>,
): Promise<DevHostScenario | undefined> {
  const displayName = catalog.name(scenario.displayTool);
  if (!displayName) return undefined;

  if (scenario.id === "activity_feed") {
    // Seed and open a dedicated checkout workspace, run follow-up calls so the feed has real
    // operations (including an error), then point the scenario at `open_workspace` for the same
    // path. Opening an existing checkout workspace reuses its workspaceId so the widget's live
    // `workspace_activity` long poll immediately streams the recorded operations and stays live.
    const prepared = await scenario.prepare(ctx);
    const opened = await ctx.step(prepared.display.tool, prepared.display.arguments);
    await prepared.afterResult?.(opened);

    return {
      id: scenario.id,
      label: scenario.title,
      tool: displayName,
      args: prepared.display.arguments,
    };
  }

  const prepared = await scenario.prepare(ctx);
  if (scenario.id === "terminal") {
    const { workspaceId, terminalId } = prepared.display.arguments;
    terminalCleanups.push(async () => {
      await ctx.call("terminal_close", { workspaceId, terminalId, force: true }).catch(() => undefined);
    });
  }

  // Single-use mutating scenarios cannot be re-invoked cleanly on the same workspace (edit_file's
  // oldText changes on first apply; close_workspace closes its workspace). Run them once against
  // the real connector and register the real result so clicks and dialect switches stay repeatable.
  if (scenario.id === "edit_file" || scenario.id === "close_workspace") {
    const uri = toolResourceUri(catalog.definition(prepared.display.tool));
    if (uri) {
      const result = await ctx.call(prepared.display.tool, prepared.display.arguments);

      return {
        id: scenario.id,
        label: scenario.title,
        uri,
        result,
      };
    }
  }

  // Keep show_changes scenarios idempotent across repeated clicks and dialect/theme reloads.
  const args =
    prepared.display.tool === "show_changes"
      ? { ...prepared.display.arguments, since: "workspace_open", markReviewed: false }
      : prepared.display.arguments;

  return {
    id: scenario.id,
    label: scenario.title,
    tool: displayName,
    args,
  };
}

function watchWidget(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let building = false;
  let pending = false;

  const rebuild = () => {
    if (building) {
      pending = true;

      return;
    }

    building = true;
    const build = Bun.spawnSync([process.execPath, "run", "build:app"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "inherit",
    });
    building = false;
    if (build.success) {
      console.error("[dev] widget rebuilt; reloading dev-host");
      host.reload();
    }
    if (pending) {
      pending = false;
      rebuild();
    }
  };

  const watcher = watch(UI_SOURCE_DIR, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(rebuild, 200);
  });

  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

let connector: RunningConnector | undefined;
let shuttingDown = false;

async function startOrRestartConnector(): Promise<void> {
  const previous = connector;
  connector = undefined;
  if (previous) await previous.stop();

  const started = await spawnConnector();
  connector = started;
  await host.connect(started.mcpUrl);
  await prepareScenarios();
}

function watchRustBinary(): () => void {
  const binaryDir = dirname(rustBinary);
  const binaryName = basename(rustBinary);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let restarting = false;

  const watcher = watch(binaryDir, (_event, filename) => {
    if (filename && filename.toString() !== binaryName) return;

    clearTimeout(timer);
    timer = setTimeout(() => {
      if (shuttingDown || restarting || !existsSync(rustBinary)) return;

      restarting = true;
      console.error("[dev] Rust binary updated; restarting connector and reconnecting dev-host...");
      void startOrRestartConnector()
        .then(() => {
          console.error(`[dev] reconnected to ${connector?.mcpUrl ?? "connector"}`);
        })
        .catch((error: unknown) => {
          console.error(`[dev] connector restart failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          restarting = false;
        });
    }, 300);
  });

  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}

let exitCode = 0;
let closing: Promise<void> | undefined;
function shutdown(code: number): Promise<void> {
  shuttingDown = true;
  exitCode = Math.max(exitCode, code);
  closing ??= (async () => {
    const runCleanup = async (label: string, step: () => Promise<void> | void): Promise<void> => {
      try {
        await step();
      } catch (error) {
        console.error(`[dev] ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        exitCode = Math.max(exitCode, 1);
      }
    };
    try {
      for (const cleanup of [...terminalCleanups, ...cleanupCallbacks].reverse()) {
        await runCleanup("cleanup", cleanup);
      }
      await runCleanup("connector stop", () => (connector ? connector.stop() : activeConnectorStop?.()));
      activeConnectorStop = undefined;
      await runCleanup("dev-host close", () => host.close());
      await runCleanup("temp directory removal", () => rmSync(tempRoot, { recursive: true, force: true }));
    } finally {
      process.exit(exitCode);
    }
  })();

  return closing;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => void shutdown(0));
}
process.on("uncaughtException", (error) => {
  console.error("dev: uncaught exception:", error);
  void shutdown(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("dev: unhandled rejection:", reason);
  void shutdown(1);
});

try {
  await startOrRestartConnector();
  if (!values["no-watch"]) {
    cleanupCallbacks.push(watchWidget());
    if (useRust) cleanupCallbacks.push(watchRustBinary());
  }

  const defaultScenario =
    scenarios.find(
      (entry) =>
        entry.id ===
        (widgets === "workspace" ? "activity_feed" : widgets === "changes" ? "show_changes" : "open_workspace"),
    )?.id ?? scenarios[0]?.id;
  const link = defaultScenario ? `${host.url}?scenario=${encodeURIComponent(defaultScenario)}` : host.url;

  console.error(
    `[dev] ready (connector=${useRust ? "rust" : "ts"}, widgets=${widgets}, tool-naming=${toolNaming}, scenarios=${scenarios.length})`,
  );
  console.log(link);

  if (!values["no-open"]) {
    const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [link], {
      stdio: "ignore",
    });
    opener.on("error", (error) => console.error(`[dev] could not open browser: ${error.message}`));
    opener.unref();
  }
} catch (error) {
  console.error(`dev: ${error instanceof Error ? error.message : String(error)}`);
  await shutdown(1);
}
