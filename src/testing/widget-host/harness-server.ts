// Server half of the DevSpace widget harness: starts a real DevSpace server (standalone or
// gateway) on 127.0.0.1 with a throwaway temp root/state and seeded Git fixture support.
//
// Browser hosting, double-iframe sandboxing, CSP enforcement, and signed dev JWT minting live in
// `@heliasar/mcp-kit/dev-host` (see `scripts/dev.ts`). This module owns only the DevSpace server
// instance and throwaway fixture lifecycle so both Node tests and the Bun dev-host launcher share
// one implementation.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerConfig, ToolNamingMode, WidgetMode } from "../../config.js";
import type { GatewayRoleConfig } from "../../role-config.js";
import { normalizeRootPolicies } from "../../roots.js";
import { createGatewayServer, createServer } from "../../server.js";
import { StaticKeyStore } from "../../static-key-provider.js";
import { createDevJwksVerifier } from "./dev-jwks.js";
import { seedFixtureRepository } from "./fixture.js";

export type HarnessWidgetMode = Exclude<WidgetMode, "off">;

export interface HarnessDevAuth {
  jwksUrl: string;
  issuer: string;
}

export interface HarnessOptions {
  /** Widget mode. `workspace` runs DevSpace as a gateway with one local machine. */
  widgets: HarnessWidgetMode | "off";
  toolNaming?: ToolNamingMode;
  /** DevSpace server port on 127.0.0.1; 0 picks an ephemeral port. */
  devspacePort?: number;
  /** Run DevSpace as a gateway even when widgets is not `workspace`. */
  gateway?: boolean;
  /** Override the directory containing `.vite/manifest.json` and `assets/`. */
  uiDir?: string;
  /** Verify bearer tokens against a loopback Ed25519 JWKS instead of minting a static key. */
  devAuth?: HarnessDevAuth;
  /** Existing projects root to use instead of creating a new temp root (caller owns cleanup). */
  projectsRoot?: string;
  /** Existing state directory to use instead of creating a new temp root (caller owns cleanup). */
  stateDir?: string;
}

export interface RunningHarness {
  devspaceOrigin: string;
  mcpUrl: string;
  /** Present when `devAuth` is not used (static-key mode for non-browser tests). */
  bearerToken?: string;
  projectsRoot: string;
  widgets: HarnessOptions["widgets"];
  toolNaming: ToolNamingMode;
  role: "standalone" | "gateway";
  createFixture(): Promise<string>;
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
const DISABLED_CAPABILITIES = ["sky-cua", "node_repl", "t3"];
const DEFAULT_UI_DIR = fileURLToPath(new URL("../../../dist/ui", import.meta.url));

export class HarnessSetupError extends Error {}

/** True when `bun run build:check` (or `bun run build:app`) has produced the widget bundle. */
export function widgetBundleExists(uiDir: string = DEFAULT_UI_DIR): boolean {
  return existsSync(join(uiDir, ".vite", "manifest.json"));
}

async function listen(server: HttpServer, port: number): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return `http://${HOST}:${(server.address() as AddressInfo).port}`;
}

async function closeHttp(server: HttpServer): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function standaloneConfig(base: {
  origin: string;
  port: number;
  stateDir: string;
  root: string;
  widgets: WidgetMode;
  toolNaming: ToolNamingMode;
  ownerToken: string;
}): ServerConfig {
  return {
    host: HOST,
    port: base.port,
    oauth: {
      ownerToken: base.ownerToken,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86400,
      scopes: ["devspace"],
      allowedRedirectHosts: [],
    },
    allowedRoots: [base.root],
    rootPolicies: normalizeRootPolicies([{ path: base.root, access: "read-write" }]),
    allowedHosts: [HOST],
    publicBaseUrl: base.origin,
    minimalTools: false,
    toolNaming: base.toolNaming,
    widgets: base.widgets,
    annotationProfile: "trusted-owner",
    stateDir: base.stateDir,
    worktreeRoot: join(base.stateDir, "worktrees"),
    skillsEnabled: false,
    skillPaths: [],
    agentDir: join(base.stateDir, "agent"),
    globalInstructionsFile: join(base.stateDir, "AGENTS.md"),
    shell: { mode: "service" },
    secretNames: ["DEVSPACE_OAUTH_OWNER_TOKEN"],
    terminals: {
      backend: "tmux",
      runtimeDir: join(base.stateDir, "terminal-runtime"),
      maxPerWorkspace: 4,
      maxTotal: 8,
      idleTtlSeconds: 3600,
      useUserSystemd: false,
    },
    maintenance: {
      intervalSeconds: 3600,
      closedSessionTtlSeconds: 86400,
      checkoutIdleTtlSeconds: 86400,
      isolatedIdleTtlSeconds: 86400,
    },
    sessions: { idleTtlSeconds: 3600, sweepIntervalSeconds: 60 },
    logging: {
      level: "silent",
      format: "json",
      requests: false,
      assets: false,
      toolCalls: false,
      shellCommands: false,
      trustProxy: false,
    },
    disabledCapabilities: new Set(DISABLED_CAPABILITIES),
  };
}

/**
 * `createGatewayServer` builds its public config from `process.env`, so the gateway mode first
 * replaces every DevSpace variable in this process with harness values.
 */
function applyGatewayEnvironment(values: Record<string, string>): void {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("DEVSPACE_") || name === "DISABLED_CAPABILITIES") delete process.env[name];
  }
  Object.assign(process.env, values);
}

export async function startHarness(options: HarnessOptions): Promise<RunningHarness> {
  const widgets = options.widgets;
  const toolNaming = options.toolNaming ?? "short";
  const uiDir = options.uiDir ?? DEFAULT_UI_DIR;
  if (widgets !== "off" && !widgetBundleExists(uiDir)) {
    throw new HarnessSetupError(
      `${uiDir} is missing .vite/manifest.json: the widget bundle has not been built. Run \`bun run build:app\` first.`,
    );
  }

  let tempRoot: string | undefined;
  let stateDir: string;
  let projectsRoot: string;
  if (options.projectsRoot && options.stateDir) {
    stateDir = options.stateDir;
    projectsRoot = options.projectsRoot;
    await mkdir(stateDir, { recursive: true });
    await mkdir(projectsRoot, { recursive: true });
  } else {
    // tmux sockets live under the state directory; macOS's long tmpdir exceeds the Unix socket
    // path limit, so use /tmp there, as the terminal test suites do.
    const tempBase = process.platform === "darwin" ? "/tmp" : tmpdir();
    tempRoot = await realpath(await mkdtemp(join(tempBase, "devspace-widget-host-")));
    stateDir = options.stateDir ?? join(tempRoot, "state");
    projectsRoot = options.projectsRoot ?? join(tempRoot, "projects");
    await mkdir(stateDir, { recursive: true });
    await mkdir(projectsRoot, { recursive: true });
  }

  const closers: Array<() => Promise<void> | void> = [];
  const close = async (): Promise<void> => {
    for (const closer of closers.reverse()) {
      try {
        await closer();
      } catch {
        // Keep closing the rest.
      }
    }
    closers.length = 0;
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  };

  try {
    // DevSpace derives its OAuth resource and token audience from publicBaseUrl, so bind first and
    // attach the app after.
    const devspaceHttp = createHttpServer();
    const devspaceOrigin = await listen(devspaceHttp, options.devspacePort ?? 0);
    closers.push(() => closeHttp(devspaceHttp));
    const devspacePort = Number(new URL(devspaceOrigin).port);
    const mcpUrl = new URL("/mcp", devspaceOrigin).href;
    const ownerToken = randomBytes(24).toString("base64url");
    const tokenVerifier = options.devAuth
      ? createDevJwksVerifier({
          jwksUrl: options.devAuth.jwksUrl,
          issuer: options.devAuth.issuer,
          audience: mcpUrl,
        })
      : undefined;

    let running: ReturnType<typeof createServer>;
    const role = widgets === "workspace" || options.gateway ? "gateway" : "standalone";
    if (role === "gateway") {
      const gatewayState = join(stateDir, "gateway");
      const machineState = join(stateDir, "machine");
      applyGatewayEnvironment({
        DEVSPACE_OAUTH_OWNER_TOKEN: ownerToken,
        DEVSPACE_WIDGETS: widgets,
        DEVSPACE_TOOL_NAMING: toolNaming,
        DEVSPACE_SKILLS: "false",
        DEVSPACE_AUTOLOAD_SKILLS: "",
        DEVSPACE_AGENT_DIR: join(stateDir, "agent"),
        DEVSPACE_GLOBAL_INSTRUCTIONS_FILE: join(stateDir, "AGENTS.md"),
        DEVSPACE_LOG_LEVEL: "silent",
        DEVSPACE_LOG_REQUESTS: "false",
        DEVSPACE_LOG_TOOL_CALLS: "false",
        DISABLED_CAPABILITIES: DISABLED_CAPABILITIES.join(","),
      });
      const roleConfig: GatewayRoleConfig = {
        role: "gateway",
        host: HOST,
        port: devspacePort,
        publicBaseUrl: devspaceOrigin,
        stateDir: gatewayState,
        machines: [
          {
            id: "harness",
            displayName: "Harness Machine",
            kind: "local",
            canonical: true,
            roots: [{ path: projectsRoot, access: "read-write" }],
            stateDir: machineState,
            worktreeRoot: join(machineState, "worktrees"),
            terminals: { backend: "tmux", runtimeDir: join(machineState, "terminal-runtime"), useUserSystemd: false },
            disabledCapabilities: DISABLED_CAPABILITIES,
          },
        ],
      };
      running = createGatewayServer(roleConfig, { uiDir, tokenVerifier });
    } else {
      running = createServer(
        standaloneConfig({
          origin: devspaceOrigin,
          port: devspacePort,
          stateDir,
          root: projectsRoot,
          widgets,
          toolNaming,
          ownerToken,
        }),
        { uiDir, tokenVerifier },
      );
    }
    closers.push(() => running.close?.());
    devspaceHttp.on("request", running.app);

    let bearerToken: string | undefined;
    if (!options.devAuth) {
      const keyStore = new StaticKeyStore(running.config.stateDir);
      const key = keyStore.mint(mcpUrl, "widget-host", {
        scopes: ["devspace"],
        ttlSeconds: 24 * 60 * 60,
      });
      keyStore.close();
      bearerToken = key.rawKey;
    }

    let fixtureCount = 0;

    return {
      devspaceOrigin,
      mcpUrl,
      bearerToken,
      projectsRoot,
      widgets,
      toolNaming,
      role,
      async createFixture() {
        fixtureCount += 1;
        const path = join(projectsRoot, `fixture-${String(fixtureCount).padStart(3, "0")}`);
        await seedFixtureRepository(path);

        return path;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
