// Pins the per-tool metadata every MCP host sees in tools/list, over HTTP, for every widgets mode,
// annotation profile, and tool mode (standalone and gateway), including the bridged node_repl,
// sky-cua (a fake stdio binary), and T3 (an offline bridge serving its static catalog) tools:
// every tool states readOnlyHint, destructiveHint, and openWorldHint explicitly, and declares
// `_meta.securitySchemes` with the OAuth scope the /mcp door requires.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, glob, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnnotationProfile, ServerConfig, WidgetMode } from "./config.js";
import { GatewayExecutionRouter, type ExecutionTarget } from "./gateway-router.js";
import type { GatewayWorkspaceStore, PublicWorkspaceBinding } from "./gateway-workspace-store.js";
import { SqliteOAuthStateStore } from "./oauth-store.js";
import { normalizeRootPolicies } from "./roots.js";
import { createServer } from "./server.js";
import { T3Bridge, T3_TOOL_NAMES } from "./t3-bridge.js";

const accessToken = "tool-metadata-test-access-token";
const protocolVersion = "2025-11-25";
const publicBaseUrl = "http://127.0.0.1:7676";
// The first configured scope is the one the /mcp door requires; a second one must not leak in.
const requiredScope = "devspace-metadata";
const HINTS = ["readOnlyHint", "destructiveHint", "openWorldHint"] as const;

interface WireTool {
  name: string;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

// Widgets need a manifest entry and its asset; give this test its own isolated UI fixture so it
// never races with other tests over `dist/ui`.
const tempUiDir = await mkdtemp(join(tmpdir(), "devspace-tool-metadata-ui-"));
await mkdir(join(tempUiDir, ".vite"), { recursive: true });
await mkdir(join(tempUiDir, "assets"), { recursive: true });
await writeFile(join(tempUiDir, "assets", "workspace-app-placeholder.js"), "export {};\n");
await writeFile(
  join(tempUiDir, ".vite", "manifest.json"),
  JSON.stringify({ "workspace-app.html": { file: "assets/workspace-app-placeholder.js" } }),
);

// Fake sky-cua advertises mixed annotation sets and echoes the arguments it receives.
const fakeSkyRoot = await mkdtemp(join(tmpdir(), "devspace-fake-sky-cua-"));
const fakeSkyBin = join(fakeSkyRoot, "bin", "sky-cua-client");
const FAKE_SKY_TOOLS = ["phone_pointer", "phone_keyboard", "status", "browser_navigate", "observe"];
await mkdir(join(fakeSkyRoot, "bin"));
await writeFile(
  fakeSkyBin,
  `#!/usr/bin/env node
const inputSchema = { type: "object", properties: {
  ...Object.fromEntries(["surface", "session_id", "device_id", "alias", "serial", "detail", "operation", "phone_snapshot_id", "text", "key"].map(name => [name, { type: "string" }])),
  x: { type: "number" }, y: { type: "number" }, include_accessibility: { type: "boolean" },
} };
const tools = [
  { name: "phone_pointer", inputSchema, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
  { name: "phone_keyboard", inputSchema },
  { name: "status", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "browser_navigate", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
  { name: "observe", inputSchema, annotations: { title: "Observe" } },
];
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-sky-cua", version: "0.0.0" } }
      : message.method === "tools/call" ? { content: [{ type: "text", text: JSON.stringify(message.params.arguments) }] }
      : message.method === "tools/list" ? { tools } : message.method === "ping" ? {} : undefined;
    process.stdout.write(JSON.stringify(result
      ? { jsonrpc: "2.0", id: message.id, result }
      : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not found" } }) + "\\n");
  }
});
`,
);
await chmod(fakeSkyBin, 0o755);

class MemoryStore implements GatewayWorkspaceStore {
  readonly rows = new Map<string, PublicWorkspaceBinding>();
  save(binding: PublicWorkspaceBinding): void {
    this.rows.set(binding.publicWorkspaceId, binding);
  }
  get(id: string): PublicWorkspaceBinding | undefined {
    return this.rows.get(id);
  }
  findByExecutor(): PublicWorkspaceBinding | undefined {
    return undefined;
  }
  touch(): void {}
  delete(id: string): void {
    this.rows.delete(id);
  }
  deleteByExecutor(): void {}
  ping(): void {}
  close(): void {}
}

function configFor(
  stateDir: string,
  widgets: WidgetMode,
  annotationProfile: AnnotationProfile,
  minimalTools: boolean,
): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 7676,
    oauth: {
      ownerToken: "tool-metadata-test-owner-token-long-enough",
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000,
      scopes: [requiredScope, "devspace-extra"],
      allowedRedirectHosts: [],
    },
    allowedRoots: [fakeSkyRoot],
    rootPolicies: normalizeRootPolicies([{ path: fakeSkyRoot, access: "read-write" }]),
    allowedHosts: ["127.0.0.1"],
    publicBaseUrl,
    minimalTools,
    toolNaming: "short",
    widgets,
    annotationProfile,
    stateDir,
    worktreeRoot: join(stateDir, "worktrees"),
    skillsEnabled: false,
    skillPaths: [],
    agentDir: stateDir,
    globalInstructionsFile: join(stateDir, "AGENTS.md"),
    shell: { mode: "service" },
    secretNames: ["DEVSPACE_OAUTH_OWNER_TOKEN"],
    terminals: {
      backend: "tmux",
      runtimeDir: join(stateDir, "terminal-runtime"),
      maxPerWorkspace: 2,
      maxTotal: 4,
      idleTtlSeconds: 3600,
      useUserSystemd: false,
    },
    maintenance: {
      intervalSeconds: 3600,
      closedSessionTtlSeconds: 604800,
      checkoutIdleTtlSeconds: 2592000,
      isolatedIdleTtlSeconds: 604800,
    },
    sessions: { idleTtlSeconds: 1800, sweepIntervalSeconds: 60 },
    logging: {
      level: "silent",
      format: "json",
      requests: false,
      assets: false,
      toolCalls: false,
      shellCommands: false,
      trustProxy: false,
    },
    skyCua: { projectRoot: fakeSkyRoot, binPath: fakeSkyBin },
    t3: {
      enabled: true,
      cliPath: join(fakeSkyRoot, "no-t3-cli"),
      runtimeFile: join(fakeSkyRoot, "no-t3-runtime.json"),
    },
  };
}

async function post(
  endpoint: string,
  body: unknown,
  sessionId?: string,
): Promise<{ sessionId?: string; result?: unknown; error?: unknown }> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      ...(sessionId ? { "mcp-protocol-version": protocolVersion, "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify(body),
  });
  assert.ok(response.ok, `${JSON.stringify(body)} answered HTTP ${response.status}`);

  const text = await response.text();
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6))
    .join("");
  const message = data ? (JSON.parse(data) as { result?: unknown; error?: unknown }) : undefined;

  return {
    sessionId: response.headers.get("mcp-session-id") ?? undefined,
    result: message?.result,
    error: message?.error,
  };
}

async function checkBridgeArguments(endpoint: string, sessionId: string) {
  // The fake bridge echoes exactly what crossed the process boundary.
  const selectors = { session_id: "current", device_id: "device", alias: "phone", serial: "serial" };
  const tap = { operation: "tap", x: 2, y: 3, phone_snapshot_id: "current-frame" };
  const phone = { surface: "phone", include_accessibility: true };
  let id = 3;
  for (const [name, args, expected] of [
    ["observe", { ...phone, ...selectors, detail: "full" }, { ...phone, session_id: "current" }],
    ["observe", { surface: "desktop", detail: "full" }, { surface: "desktop", detail: "full" }],
    ["phone_pointer", { ...selectors, ...tap, ...phone }, { session_id: "current", ...tap }],
    [
      "phone_keyboard",
      { operation: "type_text", alias: "phone", text: "ok", key: "Enter" },
      { operation: "type_text", alias: "phone", text: "ok" },
    ],
  ] as const) {
    const reply = await post(
      endpoint,
      {
        jsonrpc: "2.0",
        id: id++,
        method: "tools/call",
        params: { name, arguments: args },
      },
      sessionId,
    );
    assert.equal(reply.error, undefined);

    const result = reply.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.ok(!result.isError);
    assert.deepEqual(JSON.parse(result.content[0].text), expected, name);
  }

  const opened = await post(
    endpoint,
    {
      jsonrpc: "2.0",
      id: id++,
      method: "tools/call",
      params: { name: "open_workspace", arguments: { path: fakeSkyRoot } },
    },
    sessionId,
  );
  const { structuredContent } = opened.result as {
    structuredContent: {
      workspaceId: string;
      agentsFiles: Array<{ path: string; content: string }>;
      instruction: string;
    };
  };
  const [file] = structuredContent.agentsFiles.filter((entry) => entry.path === ".devspace/phone-AGENTS.md");
  assert.ok(file?.content);
  assert.ok(
    !structuredContent.instruction.includes(file.content),
    "do not duplicate the injected file in instructions",
  );

  const read = await post(
    endpoint,
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "read", arguments: { workspaceId: structuredContent.workspaceId, path: file.path } },
    },
    sessionId,
  );
  assert.deepEqual((read.result as { structuredContent: unknown }).structuredContent, { result: file.content });
}

async function listTools(
  widgets: WidgetMode,
  profile: AnnotationProfile,
  minimalTools: boolean,
  gateway: boolean,
): Promise<WireTool[]> {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-tool-metadata-"));
  const store = new SqliteOAuthStateStore(stateDir);
  store.saveToken({
    tokenHash: createHash("sha256").update(accessToken).digest("base64url"),
    tokenType: "access",
    clientId: "tool-metadata-test-client",
    scopes: [requiredScope],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL(`${publicBaseUrl}/mcp`),
  });
  store.close();
  const config = configFor(stateDir, widgets, profile, minimalTools);
  const t3Bridge = new T3Bridge({
    config: config.t3!,
    label: "tool-metadata-test",
    secretNames: [],
    catalogTimeoutMs: 50,
    resolveOrigin: async () => {
      throw new Error("T3 is offline in this test");
    },
  });
  const target: ExecutionTarget = {
    async execute() {
      return { content: [{ type: "text", text: "unused" }] };
    },
  };
  const gatewayRouter = gateway
    ? new GatewayExecutionRouter(
        [{ id: "local", displayName: "Local", aliases: [], canonical: true }],
        new Map([["local", target]]),
        new MemoryStore(),
      )
    : undefined;
  const running = createServer(config, {
    t3Bridge,
    uiDir: tempUiDir,
    ...(gateway ? { gatewayRouter, role: "gateway" as const } : {}),
  });
  const httpServer = running.app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("listening", resolve);
      httpServer.once("error", reject);
    });
    const endpoint = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
    const initialized = await post(endpoint, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion, capabilities: {}, clientInfo: { name: "tool-metadata-test", version: "1.0.0" } },
    });
    assert.ok(initialized.sessionId, "initialize assigns a session");

    await post(endpoint, { jsonrpc: "2.0", method: "notifications/initialized" }, initialized.sessionId);
    const listed = await post(
      endpoint,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      initialized.sessionId,
    );
    assert.equal(listed.error, undefined, "tools/list succeeds");

    if (widgets === "off" && !gateway && profile === "standard" && !minimalTools) {
      await checkBridgeArguments(endpoint, initialized.sessionId);
    }

    return (listed.result as { tools: WireTool[] }).tools;
  } finally {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections();
    });
    running.close?.();
    await rm(stateDir, { recursive: true, force: true });
  }
}

// The Rust gateway lists this one when `t3.environments` is set. `scripts/rust-t3/fleet.ts` checks it.
const RUST_ONLY_TOOLS = ["t3_thread_move"];

// Bare lowercase code spans in the plugin are tool names. Check the names advertised to
// clients, including the offline T3 catalog and the simulated Sky CUA bridge.
async function checkPluginTools(names: Set<string>) {
  const cwd = join(import.meta.dirname, "../plugin/skills");
  for await (const path of glob("**/*.md", { cwd })) {
    const content = await readFile(join(cwd, path), "utf8");
    for (const [, name] of content.matchAll(/`([a-z][a-z0-9_]*)`/g)) {
      assert.ok(names.has(name), path + " references unknown tool " + name);
    }
  }
}

const cases: Array<{ widgets: WidgetMode; gateway: boolean }> = [
  { widgets: "off", gateway: false },
  { widgets: "changes", gateway: false },
  { widgets: "full", gateway: false },
  { widgets: "workspace", gateway: true },
  { widgets: "full", gateway: true },
];

try {
  for (const { widgets, gateway } of cases) {
    for (const profile of ["standard", "trusted-owner"] as const) {
      for (const minimalTools of [false, true]) {
        const label = `${gateway ? "gateway" : "standalone"} widgets=${widgets} profile=${profile} minimal=${minimalTools}`;
        const tools = await listTools(widgets, profile, minimalTools, gateway);
        const names = new Set(tools.map((tool) => tool.name));
        for (const name of [...FAKE_SKY_TOOLS, ...T3_TOOL_NAMES, "js", "js_reset", "js_add_node_module_dir"]) {
          assert.ok(names.has(name), `${label}: bridged tool ${name} is listed`);
        }
        if (gateway) assert.ok(names.has("show_changes"), `${label}: show_changes is listed`);
        if (widgets === "workspace") {
          assert.ok(names.has("workspace_activity"), `${label}: workspace_activity is listed`);

          if (!minimalTools && profile === "standard") await checkPluginTools(new Set([...names, ...RUST_ONLY_TOOLS]));
        }

        for (const tool of tools) {
          for (const hint of HINTS) {
            assert.equal(
              typeof tool.annotations?.[hint],
              "boolean",
              `${label}: ${tool.name} states ${hint} explicitly`,
            );
          }
          if (tool.annotations?.readOnlyHint === true) {
            assert.equal(
              tool.annotations.destructiveHint,
              false,
              `${label}: read-only ${tool.name} is not destructive`,
            );
          }
          assert.deepEqual(
            tool._meta?.securitySchemes,
            [{ type: "oauth2", scopes: [requiredScope] }],
            `${label}: ${tool.name} declares the OAuth scope the /mcp door requires`,
          );
        }
        process.stdout.write(`ok - ${label}: ${tools.length} tools state all three hints and their securitySchemes\n`);
      }
    }
  }
} finally {
  await rm(fakeSkyRoot, { recursive: true, force: true });
  await rm(tempUiDir, { recursive: true, force: true });
}

process.stdout.write("server-tool-metadata.test: all checks passed\n");
