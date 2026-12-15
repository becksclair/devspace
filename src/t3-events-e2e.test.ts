// End-to-end suite for T3 push events (plan 024, phase 3): fake T3 over HTTP → DevSpace's
// upstream follower → dispatcher → signed webhooks to loopback receivers standing in for ChatGPT
// (native 2026-07-28 MCP Events) and Grok Bot (the three webhook tools). Every caller holds a real
// OAuth grant from DevSpace's own /register, /authorize, and /token. Runs in serve mode
// (createServer) and gateway mode (createGatewayServer reading role-config-source/config.json).
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import type express from "express";
import { DEFAULT_T3_EVENTS_CONFIG, type ServerConfig, type T3BridgeConfig } from "./config.js";
import { SqliteOAuthStateStore } from "./oauth-store.js";
import type { GatewayRoleConfig } from "./role-config.js";
import { normalizeRootPolicies } from "./roots.js";
import { createGatewayServer, createServer, type T3EventsTestOptions } from "./server.js";
import { T3Bridge, t3SessionLabel } from "./t3-bridge.js";
import { signWebhook } from "./t3-events/webhooks.js";
import { widgetBundleExists } from "./testing/widget-host/harness-server.js";
import { toolResourceUri, type ToolDefinition } from "./testing/widget-host/scenarios.js";
import { FakeT3 } from "./testing/fake-t3.js";
import { captureConsole, checkCatalog, ok, waitFor, WEBHOOK_TOOLS } from "./testing/t3-checks.js";

const OWNER_TOKEN = "t3-events-e2e-owner-token-long-enough";
const WHSEC = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const WHSEC_GROK = `whsec_${randomBytes(32).toString("base64")}`;
const HEX_SECRET = randomBytes(32).toString("hex");
const QUIET_MS = 150;
const MAX_MS = 600;
/** Longer than any coalescing window, so a delivery that has not arrived by then never will. */
const SETTLE_MS = MAX_MS + 400;
const TEST_SEAMS: T3EventsTestOptions = {
  allowLoopbackForTests: true,
  retryDelaysMs: [50, 50, 50],
  quietWindowMs: QUIET_MS,
  maxCoalesceMs: MAX_MS,
};

const widgets = widgetBundleExists();
if (process.env.CI) assert.ok(widgets, "Build the widget before running the ChatGPT gateway test in CI.");
process.env.DEVSPACE_WIDGETS = widgets ? "workspace" : "off";
process.env.DEVSPACE_LOG_LEVEL = "info";
delete process.env.DISABLED_CAPABILITIES;

const watchdog = setTimeout(() => {
  process.stderr.write("t3-events-e2e.test: timed out after 150 s\n");
  process.exit(1);
}, 150_000);
watchdog.unref();

const consoleCapture = captureConsole();
const cleanups: Array<() => Promise<void> | void> = [];

function progress(message: string): void {
  process.stdout.write(`${message}\n`);
}

// -------------------------------------------------------------------------------------------
// Loopback webhook receivers (ChatGPT and Grok Bot stand-ins)
// -------------------------------------------------------------------------------------------

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  json: Record<string, unknown>;
}

class Receivers {
  readonly received: Received[] = [];
  /** Statuses to answer per path, in order; 200 once exhausted. */
  readonly statuses = new Map<string, number[]>();
  /** Paths that answer a verification without echoing the challenge. */
  readonly refuseEcho = new Set<string>();
  /** Paths whose verification answer waits for this promise, to hold an echo in flight. */
  readonly holdEcho = new Map<string, Promise<void>>();
  origin = "";
  private readonly server: HttpServer;

  constructor() {
    this.server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const json = JSON.parse(body) as Record<string, unknown>;
        const path = (req.url ?? "").split("?")[0];
        this.received.push({ path, headers: req.headers, body, json });
        if (json.type === "verification") {
          const echoed = this.refuseEcho.has(path) ? {} : { challenge: json.challenge };
          void Promise.resolve(this.holdEcho.get(path)).then(() =>
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(echoed)),
          );

          return;
        }

        res.writeHead(this.statuses.get(path)?.shift() ?? 200).end();
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    cleanups.push(() => new Promise<void>((resolve) => this.server.close(() => resolve())));
  }

  url(path: string, query = ""): string {
    return `${this.origin}${path}${query}`;
  }

  deliveries(path: string): Received[] {
    return this.received.filter((entry) => entry.path === path && entry.json.type !== "verification");
  }

  verifications(path: string): Received[] {
    return this.received.filter((entry) => entry.path === path && entry.json.type === "verification");
  }

  posts(path: string): number {
    return this.received.filter((entry) => entry.path === path).length;
  }
}

function data(delivery: Received): { kinds: string[]; count: number; truncated: boolean; next: string } {
  return delivery.json.data as { kinds: string[]; count: number; truncated: boolean; next: string };
}

/** Checks the delivery's signature the way the subscriber would, with its own secret. */
function assertSigned(delivery: Received, secret: string): void {
  const headers = delivery.headers;
  const expected = signWebhook({
    webhookId: String(headers["webhook-id"]),
    timestampSec: Number(headers["webhook-timestamp"]),
    body: delivery.body,
    secret,
    subscriptionId: String(headers["x-mcp-subscription-id"]),
  });
  if (secret.startsWith("whsec_")) {
    assert.equal(headers["webhook-signature"], expected["Webhook-Signature"]);
    assert.equal(headers["stripe-signature"], undefined);
  } else {
    const ts = String(headers["webhook-timestamp"]);
    const hex = createHmac("sha256", secret).update(`${ts}.${delivery.body}`).digest("hex");
    assert.equal(headers["stripe-signature"], `t=${ts},v1=${hex}`);
  }

  if (delivery.json.type !== "verification") assert.equal(headers["webhook-id"], delivery.json.eventId);
}

// -------------------------------------------------------------------------------------------
// DevSpace: listener, OAuth grants, MCP calls
// -------------------------------------------------------------------------------------------

/** Binds first, because OAuth's issuer and resource come from publicBaseUrl. */
async function bindOrigin(): Promise<{ http: HttpServer; origin: string }> {
  const http = createHttpServer();
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );

  return { http, origin: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

function attach(http: HttpServer, app: express.Express): void {
  http.removeAllListeners("request");
  http.on("request", app);
}

interface Grant {
  access: string;
  refresh: string;
  clientId: string;
}

/** A real grant: dynamic registration, owner approval with the CSRF cookie, PKCE code exchange. */
async function oauthGrant(origin: string, ownerToken = OWNER_TOKEN): Promise<Grant> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const registered = await fetch(`${origin}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "T3 events e2e",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(registered.status, 201);

  const clientId = String(((await registered.json()) as { client_id: string }).client_id);
  const verifier = randomBytes(48).toString("base64url");
  const params = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "devspace",
    state: "e2e",
    resource: `${origin}/mcp`,
  };
  const page = await fetch(`${origin}/authorize?${new URLSearchParams(params).toString()}`);
  const csrf = /name="csrf_token" value="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(csrf, "approval page carries a CSRF token");

  const approved = await fetch(`${origin}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `devspace-csrf=${csrf}` },
    body: new URLSearchParams({ ...params, owner_token: ownerToken, csrf_token: csrf }).toString(),
  });
  const code = new URL(approved.headers.get("location") ?? "http://invalid/").searchParams.get("code");
  assert.ok(code, "approval redirects with a code");

  const token = await fetch(`${origin}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      client_id: clientId,
      resource: `${origin}/mcp`,
    }).toString(),
  });
  assert.equal(token.status, 200);

  const tokens = (await token.json()) as { access_token: string; refresh_token: string };

  return { access: tokens.access_token, refresh: tokens.refresh_token, clientId };
}

/** An access token issued before grant chains existed: no chainId and no refresh token. */
function seedChainlessToken(stateDir: string, origin: string): string {
  const token = `legacy-${randomBytes(16).toString("hex")}`;
  const store = new SqliteOAuthStateStore(stateDir);
  store.saveToken({
    tokenHash: createHash("sha256").update(token).digest("base64url"),
    tokenType: "access",
    clientId: "legacy-client",
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL(`${origin}/mcp`),
  });
  store.close();

  return token;
}

interface RpcReply {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A session-less MCP request as ChatGPT sends it on 2026-07-28. */
async function rpc(
  origin: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  options: { accept?: string; mcpName?: string; version?: string | null; headers?: Record<string, string> } = {},
): Promise<RpcReply> {
  const version = options.version === undefined ? "2026-07-28" : options.version;
  const name = options.mcpName ?? (typeof params.name === "string" ? params.name : undefined);
  const response = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: options.accept ?? "application/json",
      "mcp-method": method,
      ...(version ? { "mcp-protocol-version": version } : {}),
      ...(name ? { "mcp-name": name } : {}),
      ...options.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  const text = await response.text();
  const sse = response.headers.get("content-type")?.startsWith("text/event-stream");
  const payload = sse
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .find((line) => line.startsWith("{"))
    : text;

  return { status: response.status, headers: response.headers, body: payload ? JSON.parse(payload) : {} };
}

function result(reply: RpcReply): Record<string, unknown> {
  assert.equal(reply.status, 200);
  assert.equal(reply.body.error, undefined, JSON.stringify(reply.body.error));

  return reply.body.result as Record<string, unknown>;
}

function rpcError(reply: RpcReply): { code: number; message: string } {
  assert.equal(reply.status, 200);

  return reply.body.error as { code: number; message: string };
}

function subscribeParams(
  url: string,
  secret = WHSEC,
  name = "t3.inbox_activity",
  args: Record<string, unknown> = {},
  ttlMs?: number,
): Record<string, unknown> {
  return { name, arguments: args, delivery: { mode: "webhook", url, secret }, ...(ttlMs ? { ttlMs } : {}) };
}

async function statelessTool(
  origin: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const reply = result(await rpc(origin, token, "tools/call", { name, arguments: args }));
  const call = reply as unknown as CallToolResult;
  assert.notEqual(call.isError, true, JSON.stringify(call.content));

  return call.structuredContent as Record<string, unknown>;
}

async function connect(origin: string, token: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "grok-bot-e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
    }),
  );
  cleanups.push(() => client.close());

  return client;
}

/** Calls through the client, which validates structuredContent against the listed outputSchema. */
function caller(client: Client) {
  return async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args }, { timeout: 30_000 })) as CallToolResult;
}

async function health(origin: string): Promise<Record<string, unknown>> {
  return (await (await fetch(`${origin}/healthz`)).json()) as Record<string, unknown>;
}

async function waitUpstream(origin: string): Promise<void> {
  await waitFor(
    "all six upstream T3 streams",
    async () => (await health(origin)).t3EventsUpstreamConnected === 6,
    15_000,
  );
}

/** Finishes a fresh running thread in `projectId`; T3 publishes `thread.run_settled`. */
function finishThread(fake: FakeT3, projectId: string, title: string): string {
  const { threadId } = fake.addThread({ projectId, title, status: "running" });
  fake.completeTurn(threadId, `${title} done`);

  return threadId;
}

// -------------------------------------------------------------------------------------------
// Configuration
// -------------------------------------------------------------------------------------------

function t3Config(fake: FakeT3, eventsEnabled = true): T3BridgeConfig {
  return {
    enabled: true,
    cliPath: fake.cliPath,
    runtimeFile: fake.runtimeFile,
    events: { ...DEFAULT_T3_EVENTS_CONFIG, enabled: eventsEnabled },
  };
}

function serveConfig(stateDir: string, publicBaseUrl: string, t3: T3BridgeConfig): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    oauth: {
      ownerToken: OWNER_TOKEN,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 2592000,
      scopes: ["devspace"],
      allowedRedirectHosts: [],
    },
    allowedRoots: [process.cwd()],
    rootPolicies: normalizeRootPolicies([{ path: process.cwd(), access: "read-write" }]),
    allowedHosts: ["127.0.0.1"],
    publicBaseUrl,
    minimalTools: true,
    toolNaming: "short",
    widgets: "off",
    annotationProfile: "standard",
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
      level: "info",
      format: "json",
      requests: true,
      assets: false,
      toolCalls: true,
      shellCommands: false,
      trustProxy: false,
    },
    disabledCapabilities: new Set(["sky-cua", "node_repl"]),
    t3,
  };
}

function startServe(config: ServerConfig, http: HttpServer) {
  const running = createServer(config, {
    // The server's own bridge, built around the event store it hands over.
    createT3Bridge: ({ eventStore }) =>
      new T3Bridge({
        config: config.t3!,
        label: t3SessionLabel(config.stateDir),
        secretNames: config.secretNames,
        logging: config.logging,
        eventStore,
      }),
    t3Events: TEST_SEAMS,
  });
  attach(http, running.app);
  let closed = false;
  const close = async () => {
    if (closed) return;

    closed = true;
    await running.close?.();
  };
  cleanups.push(close);

  return { ...running, close };
}

// -------------------------------------------------------------------------------------------
// Serve mode
// -------------------------------------------------------------------------------------------

async function serveMode(): Promise<void> {
  const fake = await FakeT3.start({ completionDelayMs: 5 });
  cleanups.push(() => fake.stop());
  const { projectId } = fake.addProject({ title: "events-fixture" });
  const { projectId: otherProject } = fake.addProject({ title: "events-other" });
  const hooks = new Receivers();
  await hooks.start();
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-events-e2e-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
  const { http, origin } = await bindOrigin();
  const config = serveConfig(stateDir, origin, t3Config(fake));
  let running = startServe(config, http);
  await waitUpstream(origin);

  const chatgpt = await oauthGrant(origin);
  const grok = await oauthGrant(origin);
  const legacy = seedChainlessToken(stateDir, origin);
  const healthKeys = Object.keys(await health(origin));
  assert.deepEqual(healthKeys, [
    "ok",
    "name",
    "version",
    "t3EventsActiveSubscriptions",
    "t3EventsPendingCoalescers",
    "t3EventsUpstreamConnected",
  ]);

  // --- ChatGPT: discovery, listing, and the stateless method gate -------------------------------
  const discovered = result(await rpc(origin, chatgpt.access, "server/discover"));
  assert.equal(discovered.cacheScope, "private");
  assert.deepEqual(discovered.supportedVersions, [
    "2026-07-28",
    "2025-11-25",
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ]);
  assert.deepEqual(discovered.capabilities, {
    tools: {},
    events: {},
    extensions: { "io.modelcontextprotocol/events": {} },
  });
  assert.equal(
    result(await rpc(origin, chatgpt.access, "server/discover", {}, { version: null })).resultType,
    "complete",
  );

  const listed = result(await rpc(origin, chatgpt.access, "events/list")).events as Array<Record<string, unknown>>;
  assert.deepEqual(
    listed.map((event) => [event.name, event.delivery]),
    [
      ["t3.inbox_activity", ["webhook"]],
      ["t3.thread_activity", ["webhook"]],
    ],
  );
  assert.deepEqual((listed[1].inputSchema as { required: string[] }).required, ["threadIds"]);

  const get = await fetch(`${origin}/mcp`, {
    headers: { authorization: `Bearer ${chatgpt.access}`, "mcp-protocol-version": "2026-07-28" },
  });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");

  // Turning t3 off for the request leaves the session-less request to the ordinary 400.
  const hidden = await rpc(
    origin,
    chatgpt.access,
    "server/discover",
    {},
    { headers: { "x-disabled-capabilities": "t3" } },
  );
  assert.equal(hidden.status, 400);

  progress("ok - serve: server/discover, events/list, 405 on GET, per-request t3 gate");

  // --- ChatGPT: events/subscribe validation --------------------------------------------------
  const inboxUrl = hooks.url("/chatgpt");
  const mismatch = await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(inboxUrl), {
    mcpName: "t3.thread_activity",
  });
  assert.equal(rpcError(mismatch).code, -32043);
  assert.equal(
    rpcError(await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(inboxUrl, HEX_SECRET))).code,
    -32602,
  );
  assert.equal(
    rpcError(await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams("https://10.0.0.8/hook"))).code,
    -32602,
  );
  assert.equal(
    rpcError(
      await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(inboxUrl, WHSEC, "t3.thread_activity")),
    ).code,
    -32602,
  );

  hooks.refuseEcho.add("/no-echo");
  assert.equal(
    rpcError(await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(hooks.url("/no-echo")))).code,
    -32044,
  );

  const chainless = rpcError(await rpc(origin, legacy, "events/subscribe", subscribeParams(hooks.url("/legacy"))));
  assert.equal(chainless.code, -32602);
  assert.match(chainless.message, /Reconnect DevSpace/);
  assert.equal(hooks.posts("/legacy"), 0);
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, 0);

  // --- ChatGPT: two overlapping subscribes verify and persist one id --------------------------
  const [first, second] = await Promise.all([
    rpc(
      origin,
      chatgpt.access,
      "events/subscribe",
      subscribeParams(inboxUrl, WHSEC, "t3.inbox_activity", { projectIds: [projectId] }, 1),
    ),
    rpc(
      origin,
      chatgpt.access,
      "events/subscribe",
      subscribeParams(inboxUrl, WHSEC, "t3.inbox_activity", { projectIds: [projectId] }, 1),
    ),
  ]);
  const subscription = result(first);
  assert.equal(subscription.id, result(second).id);
  assert.match(String(subscription.id), /^whk_/);
  assert.deepEqual(
    { resultType: subscription.resultType, cursor: subscription.cursor, truncated: subscription.truncated },
    { resultType: "complete", cursor: null, truncated: false },
  );

  // A ttlMs below a minute is raised to one.
  const refreshBefore = Date.parse(String(subscription.refreshBefore)) - Date.now();
  assert.ok(refreshBefore > 50_000 && refreshBefore <= 60_000, `refreshBefore in ${refreshBefore} ms`);
  assert.deepEqual(
    hooks.verifications("/chatgpt").map((entry) => entry.headers["x-mcp-subscription-id"]),
    [subscription.id, subscription.id],
  );

  assertSigned(hooks.verifications("/chatgpt")[0], WHSEC);
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, 1);

  progress(
    "ok - serve: subscribe checks (-32043, -32602, -32044, chainless refusal) and one id for overlapping subscribes",
  );

  // --- ChatGPT: one completion is one signed pointer; a burst of five is one more ----------------
  finishThread(fake, projectId, "single");
  finishThread(fake, otherProject, "other project");
  await waitFor("ChatGPT single wake", () => hooks.deliveries("/chatgpt").length === 1);
  await delay(SETTLE_MS);
  const single = hooks.deliveries("/chatgpt");
  assert.equal(single.length, 1, "the other project's completion did not wake the project-scoped watch");

  assertSigned(single[0], WHSEC);
  assert.equal(single[0].json.name, "t3.inbox_activity");
  assert.equal(single[0].headers["x-mcp-subscription-id"], subscription.id);
  assert.deepEqual(data(single[0]), { kinds: ["run_settled"], count: 1, truncated: false, next: "Call t3_inbox." });
  assert.equal(single[0].json.cursor, null);

  for (let index = 0; index < 5; index++) finishThread(fake, projectId, `burst ${index}`);
  await waitFor("ChatGPT burst wake", () => hooks.deliveries("/chatgpt").length === 2);
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/chatgpt").length, 2);
  assert.deepEqual(data(hooks.deliveries("/chatgpt")[1]), {
    kinds: ["run_settled"],
    count: 5,
    truncated: false,
    next: "Call t3_inbox.",
  });

  progress("ok - serve: one completion → one signed wake; a five-thread burst → one wake");

  // --- Stateless 2026-07-28 tools/call, JSON-only and SSE ---------------------------------------
  const toolList = result(await rpc(origin, chatgpt.access, "tools/list")).tools as Array<{ name: string }>;
  for (const name of [...WEBHOOK_TOOLS, "t3_inbox", "t3_pending_request"]) {
    assert.ok(
      toolList.some((tool) => tool.name === name),
      `stateless tools/list has ${name}`,
    );
  }

  // t3_inbox waits on T3 over the network, so a transport torn down early would cut this reply short.
  const sseReply = await rpc(
    origin,
    chatgpt.access,
    "tools/call",
    { name: "t3_inbox", arguments: {} },
    { accept: "application/json, text/event-stream" },
  );
  assert.match(sseReply.headers.get("content-type") ?? "", /^text\/event-stream/);

  const sseResult = result(sseReply);
  assert.equal(sseResult.resultType, "complete");

  const sseInbox = (sseResult as unknown as CallToolResult).structuredContent as Record<string, unknown>;
  assert.ok(Array.isArray(sseInbox.new) && sseInbox.new.length >= 6, "the SSE reply carries the whole inbox");

  const jsonList = await statelessTool(origin, chatgpt.access, "t3_list_webhooks", {});
  assert.deepEqual(
    (jsonList.webhooks as Array<{ id: string; origin: string }>).map(({ id, origin: kind }) => [id, kind]),
    [[subscription.id, "mcp"]],
  );

  progress("ok - serve: stateless tools/list and tools/call with JSON-only and SSE accept");

  // --- Thread watch: filter, self-action suppression for its own principal only -----------------
  const grokClient = await connect(origin, grok.access);
  const grokTools = (await grokClient.listTools()).tools.map((tool) => tool.name);
  for (const name of WEBHOOK_TOOLS) assert.ok(grokTools.includes(name), `${name} is listed`);

  const grokCall = caller(grokClient);
  const { threadId: watched } = fake.addThread({ projectId, title: "watched", status: "running" });
  const threadUrl = hooks.url("/chatgpt-thread");
  result(
    await rpc(
      origin,
      chatgpt.access,
      "events/subscribe",
      subscribeParams(threadUrl, WHSEC, "t3.thread_activity", { threadIds: [watched] }),
    ),
  );
  await ok(grokCall, "t3_subscribe_webhook", {
    url: hooks.url("/grok-thread"),
    secret: HEX_SECRET,
    thread_ids: [watched],
  });
  finishThread(fake, projectId, "unwatched");
  const { requestId } = fake.addQuestion(watched, { question: "Proceed?", options: ["Yes", "No"] });
  await waitFor("thread watch wake", () => hooks.deliveries("/chatgpt-thread").length === 1);
  await delay(SETTLE_MS);
  assert.deepEqual(data(hooks.deliveries("/chatgpt-thread")[0]), {
    kinds: ["needs_input"],
    count: 1,
    truncated: false,
    next: "Call t3_thread_read.",
    threadIds: [watched],
  });

  const pending = await statelessTool(origin, chatgpt.access, "t3_pending_request", {
    action: "read",
    threadId: watched,
    requestId,
  });
  const questionId = (pending.questions as Array<{ id: string }>)[0].id;
  await statelessTool(origin, chatgpt.access, "t3_pending_request", {
    action: "respond",
    threadId: watched,
    requestId,
    answers: { [questionId]: "Yes" },
  });
  await waitFor("Grok's thread watch sees the resolution", () =>
    hooks.deliveries("/grok-thread").some((entry) => data(entry).kinds.includes("input_resolved")),
  );
  await delay(SETTLE_MS);
  assert.ok(
    hooks.deliveries("/chatgpt-thread").every((entry) => !data(entry).kinds.includes("input_resolved")),
    "ChatGPT's own answer does not wake its thread watch",
  );

  progress("ok - serve: t3.thread_activity filter and self-action suppression per principal");

  // --- events/unsubscribe ---------------------------------------------------------------------
  const before = (await health(origin)).t3EventsActiveSubscriptions as number;
  assert.deepEqual(
    result(
      await rpc(origin, chatgpt.access, "events/unsubscribe", {
        name: "t3.thread_activity",
        delivery: { mode: "webhook", url: threadUrl },
      }),
    ),
    {},
  );
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, before - 1);

  const threadWakes = hooks.deliveries("/chatgpt-thread").length;
  fake.addQuestion(watched, { question: "Again?", options: ["Yes"] });
  await waitFor("Grok still watches the thread", () => hooks.deliveries("/grok-thread").length >= 3);
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/chatgpt-thread").length, threadWakes);

  progress("ok - serve: events/unsubscribe stops deliveries");

  // --- 410 Gone deletes the subscription at once --------------------------------------------------
  const goneUrl = hooks.url("/gone");
  result(await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(goneUrl)));
  hooks.statuses.set("/gone", [410]);
  finishThread(fake, projectId, "gone 1");
  await waitFor("410 delivery", () => hooks.deliveries("/gone").length === 1);
  await delay(SETTLE_MS);
  finishThread(fake, projectId, "gone 2");
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/gone").length, 1, "no POST after 410");

  progress("ok - serve: 410 Gone deletes the subscription");

  // --- Grok Bot: Stripe-Signature and whsec_ tool subscriptions, burst, listing --------------------
  const grokUrl = hooks.url("/grok", "?token=query-secret-value");
  const subscribed = await ok(grokCall, "t3_subscribe_webhook", {
    url: grokUrl,
    secret: HEX_SECRET,
    project_ids: [projectId],
  });
  const grokSub = subscribed.subscription as Record<string, unknown>;
  assert.equal(subscribed.created, true);
  assert.equal(grokSub.event_name, "t3.inbox_activity");
  assert.equal(grokSub.origin, "tool");
  assert.equal(grokSub.expires_at, null);

  const noDelivery = await ok(grokCall, "t3_list_webhooks");
  const beforeDelivery = (noDelivery.webhooks as Array<Record<string, unknown>>).find(({ id }) => id === grokSub.id);
  assert.ok(beforeDelivery);
  assert.equal(beforeDelivery.created_at, new Date(String(beforeDelivery.created_at)).toISOString());
  assert.equal(beforeDelivery.last_delivery_at, null);

  await ok(grokCall, "t3_subscribe_webhook", { url: hooks.url("/grok-whsec"), secret: WHSEC_GROK });
  assert.equal(hooks.verifications("/grok").length, 0, "tool subscriptions activate without a handshake");

  for (let index = 0; index < 3; index++) finishThread(fake, projectId, `grok burst ${index}`);
  await waitFor(
    "Grok wakes",
    () => hooks.deliveries("/grok").length === 1 && hooks.deliveries("/grok-whsec").length === 1,
  );
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/grok").length, 1);

  const grokWake = hooks.deliveries("/grok")[0];
  assertSigned(grokWake, HEX_SECRET);
  assertSigned(hooks.deliveries("/grok-whsec")[0], WHSEC_GROK);
  assert.deepEqual(data(grokWake), { kinds: ["run_settled"], count: 3, truncated: false, next: "Call t3_inbox." });

  const listing = await ok(grokCall, "t3_list_webhooks");
  const listingText = JSON.stringify(listing);
  const listedGrok = (listing.webhooks as Array<Record<string, unknown>>).find((entry) => entry.id === grokSub.id);
  assert.ok(listedGrok);

  const deliveryAt = new Date(String(listedGrok.last_delivery_at));
  assert.ok(deliveryAt.getTime() >= Date.parse(String(beforeDelivery.created_at)));
  assert.deepEqual(listedGrok, {
    id: grokSub.id,
    event_name: "t3.inbox_activity",
    origin: "tool",
    url: `${hooks.origin}/…`,
    project_ids: [projectId],
    created_at: beforeDelivery.created_at,
    expires_at: null,
    last_delivery_outcome: "accepted",
    last_delivery_event_id: grokWake.json.eventId,
    last_delivery_at: deliveryAt.toISOString(),
  });

  for (const hidden of [HEX_SECRET, WHSEC_GROK, "/grok", "query-secret-value"]) {
    assert.ok(!listingText.includes(hidden), `t3_list_webhooks never shows ${hidden}`);
  }
  assert.ok(!JSON.stringify(listing).includes(subscription.id as string), "another principal's rows are not listed");

  progress("ok - serve: Grok Bot Stripe-Signature and whsec_ subscriptions, burst, redacted listing");

  // --- Inbox readers stay apart -------------------------------------------------------------------
  const finishedForReaders = finishThread(fake, projectId, "reader isolation");
  const otherFinished = finishThread(fake, otherProject, "other reader isolation");
  await waitFor("reader wake", () => hooks.deliveries("/grok").length === 2);
  const newRows = (inbox: Record<string, unknown>) => inbox.new as Array<{ threadId: string; projectId: string }>;
  const newIds = (inbox: Record<string, unknown>) => newRows(inbox).map((entry) => entry.threadId);
  const readP1 = { reader: "webhook", projectIds: [projectId], limit: 20 };
  const p1Inbox = await ok(grokCall, "t3_inbox", readP1);
  assert.ok(newIds(p1Inbox).includes(finishedForReaders));
  assert.deepEqual(new Set(newRows(p1Inbox).map((row) => row.projectId)), new Set([projectId]));

  const recent = p1Inbox.recentEvents as Array<{ threadId: string; projectId: string }>;
  assert.ok(recent.some((row) => row.threadId === finishedForReaders));
  assert.deepEqual(new Set(recent.map((row) => row.projectId)), new Set([projectId]));
  assert.deepEqual((await ok(grokCall, "t3_inbox", readP1)).new, []);

  const p2Inbox = await ok(grokCall, "t3_inbox", { reader: "webhook", projectIds: [otherProject] });
  assert.ok(newIds(p2Inbox).includes(otherFinished));
  assert.ok(!newIds(p2Inbox).includes(finishedForReaders));

  const allProjects = newIds(await ok(grokCall, "t3_inbox", { reader: "webhook", limit: 20 }));
  assert.ok(allProjects.includes(otherFinished));
  assert.ok(allProjects.includes(finishedForReaders));
  assert.ok(!newIds(await ok(grokCall, "t3_inbox", { reader: "webhook" })).includes(finishedForReaders));

  const defaultReader = newIds(await ok(grokCall, "t3_inbox"));
  assert.ok(defaultReader.includes(finishedForReaders));
  assert.ok(defaultReader.includes(otherFinished));

  progress("ok - serve: t3_inbox reader webhook and default keep separate cursors");

  // --- Retry on 503 keeps the Webhook-Id ------------------------------------------------------------
  await ok(grokCall, "t3_subscribe_webhook", { url: hooks.url("/flaky"), secret: HEX_SECRET });
  hooks.statuses.set("/flaky", [503, 503]);
  finishThread(fake, projectId, "flaky");
  await waitFor("retried delivery", () => hooks.deliveries("/flaky").length === 3);
  await delay(SETTLE_MS);
  const flaky = hooks.deliveries("/flaky");
  assert.equal(flaky.length, 3);
  assert.equal(new Set(flaky.map((entry) => entry.headers["webhook-id"])).size, 1);
  assert.equal(new Set(flaky.map((entry) => entry.body)).size, 1);

  for (const attempt of flaky) assertSigned(attempt, HEX_SECRET);
  progress("ok - serve: 503 retries keep the Webhook-Id and body");

  // --- t3_unsubscribe_webhook ---------------------------------------------------------------------
  const removed = await ok(grokCall, "t3_unsubscribe_webhook", { url: hooks.url("/flaky") });
  assert.equal(removed.removed, 1);

  const removedById = await ok(grokCall, "t3_unsubscribe_webhook", { id: String(grokSub.id) });
  assert.deepEqual(removedById, { removed: 1, ids: [grokSub.id] });
  assert.deepEqual(await ok(grokCall, "t3_unsubscribe_webhook", { id: String(subscription.id) }), {
    removed: 0,
    ids: [],
  });

  const grokWakes = hooks.deliveries("/grok").length;
  const chatgptMark = hooks.deliveries("/chatgpt").length;
  finishThread(fake, projectId, "after unsubscribe");
  await waitFor("ChatGPT still subscribed", () => hooks.deliveries("/chatgpt").length > chatgptMark);
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/grok").length, grokWakes);
  assert.equal(hooks.deliveries("/flaky").length, 3);

  progress("ok - serve: t3_unsubscribe_webhook by url and id, scoped to the caller");

  // --- Chainless tokens are refused by the tool too ----------------------------------------------
  const legacyClient = await connect(origin, legacy);
  const refused = await caller(legacyClient)("t3_subscribe_webhook", { url: hooks.url("/legacy"), secret: HEX_SECRET });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /Reconnect DevSpace/);

  await legacyClient.close();

  // --- OAuth chain revocation: subscriptions go with zero outbound HTTP ---------------------------
  const revokedGrant = await oauthGrant(origin);
  const revokedClient = await connect(origin, revokedGrant.access);
  await ok(caller(revokedClient), "t3_subscribe_webhook", { url: hooks.url("/revoked"), secret: HEX_SECRET });
  const withRevoked = (await health(origin)).t3EventsActiveSubscriptions as number;
  await revokedClient.close();
  const revoke = await fetch(`${origin}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: revokedGrant.refresh, client_id: revokedGrant.clientId }).toString(),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, withRevoked - 1);

  const revokeMark = hooks.deliveries("/chatgpt").length;
  finishThread(fake, projectId, "after revoke");
  await waitFor("ChatGPT wake after revoke", () => hooks.deliveries("/chatgpt").length > revokeMark);
  await delay(SETTLE_MS);
  assert.equal(hooks.posts("/revoked"), 0);

  progress("ok - serve: chainless tokens refused; a revoked grant chain sends nothing more");

  // --- Races while a verification echo is in flight ----------------------------------------------
  const subscriptionsBeforeRaces = (await health(origin)).t3EventsActiveSubscriptions;
  let releaseRevokedEcho!: () => void;
  hooks.holdEcho.set("/revoked-echo", new Promise((resolve) => (releaseRevokedEcho = resolve)));
  const racedGrant = await oauthGrant(origin);
  const racedSubscribe = rpc(
    origin,
    racedGrant.access,
    "events/subscribe",
    subscribeParams(hooks.url("/revoked-echo")),
  );
  await waitFor("echo in flight", () => hooks.verifications("/revoked-echo").length === 1);
  const racedRevoke = await fetch(`${origin}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: racedGrant.refresh, client_id: racedGrant.clientId }).toString(),
  });
  assert.equal(racedRevoke.status, 200);

  releaseRevokedEcho();
  assert.equal(rpcError(await racedSubscribe).code, -32602);
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, subscriptionsBeforeRaces);

  let releaseSharedEcho!: () => void;
  hooks.holdEcho.set("/shared", new Promise((resolve) => (releaseSharedEcho = resolve)));
  const sharedGrant = await oauthGrant(origin);
  const nativeShared = rpc(origin, sharedGrant.access, "events/subscribe", subscribeParams(hooks.url("/shared")));
  await waitFor("shared echo in flight", () => hooks.verifications("/shared").length === 1);
  const toolShared = statelessTool(origin, sharedGrant.access, "t3_subscribe_webhook", {
    url: hooks.url("/shared"),
    secret: HEX_SECRET,
  });
  await delay(100);
  releaseSharedEcho();
  const nativeId = result(await nativeShared).id;
  const toolId = ((await toolShared).subscription as { id: string }).id;
  assert.equal(hooks.verifications("/shared")[0].headers["x-mcp-subscription-id"], nativeId);
  assert.equal(toolId, nativeId, "the tool upsert waits for the native subscribe and keeps its id");

  await statelessTool(origin, sharedGrant.access, "t3_unsubscribe_webhook", { id: toolId });

  let releaseQueuedEcho!: () => void;
  hooks.holdEcho.set("/queued", new Promise((resolve) => (releaseQueuedEcho = resolve)));
  const queuedNative = rpc(origin, sharedGrant.access, "events/subscribe", subscribeParams(hooks.url("/queued")));
  await waitFor("queued echo in flight", () => hooks.verifications("/queued").length === 1);
  const queuedTool = rpc(origin, sharedGrant.access, "tools/call", {
    name: "t3_subscribe_webhook",
    arguments: { url: hooks.url("/queued"), secret: HEX_SECRET },
  });
  await delay(100);
  const queuedRevoke = await fetch(`${origin}/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: sharedGrant.refresh, client_id: sharedGrant.clientId }).toString(),
  });
  assert.equal(queuedRevoke.status, 200);

  releaseQueuedEcho();
  assert.equal(rpcError(await queuedNative).code, -32602);
  assert.equal(
    (result(await queuedTool) as unknown as CallToolResult).isError,
    true,
    "a tool call queued behind the lock rechecks the grant",
  );
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, subscriptionsBeforeRaces);

  let releaseUnsubscribeEcho!: () => void;
  hooks.holdEcho.set("/unsubscribe-race", new Promise((resolve) => (releaseUnsubscribeEcho = resolve)));
  const inFlight = rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(hooks.url("/unsubscribe-race")));
  await waitFor("unsubscribe-race echo in flight", () => hooks.verifications("/unsubscribe-race").length === 1);
  const removal = statelessTool(origin, chatgpt.access, "t3_unsubscribe_webhook", {
    url: hooks.url("/unsubscribe-race"),
  });
  await delay(100);
  releaseUnsubscribeEcho();
  result(await inFlight);
  assert.equal((await removal).removed, 1, "the removal waits for the in-flight subscribe and then deletes it");
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, subscriptionsBeforeRaces);

  progress("ok - serve: a grant revoked mid-echo saves nothing; native and tool subscribes share one id");

  // --- T3 restarts: one truncated wake per subscription --------------------------------------------
  const chatgptBefore = hooks.deliveries("/chatgpt").length;
  await fake.restart();
  await waitFor("truncated wake", () => hooks.deliveries("/chatgpt").length === chatgptBefore + 1, 15_000);
  await delay(SETTLE_MS);
  assert.equal(hooks.deliveries("/chatgpt").length, chatgptBefore + 1);
  assert.deepEqual(data(hooks.deliveries("/chatgpt").at(-1)!), {
    kinds: [],
    count: 0,
    truncated: true,
    next: "Call t3_inbox.",
  });

  await waitUpstream(origin);
  progress("ok - serve: a T3 restart wakes each subscription once with truncated");

  // --- DevSpace restarts: subscriptions and upstream cursors survive --------------------------------
  const subscriptionsBefore = (await health(origin)).t3EventsActiveSubscriptions;
  await grokClient.close();
  await running.close();
  const openingsBefore = fake.events.openings.length;
  running = startServe(config, http);
  await waitUpstream(origin);
  const reopened = fake.events.openings.slice(openingsBefore);
  assert.equal(reopened.length, 6);
  assert.ok(
    reopened.every((opening) => opening.cursor !== null && !opening.truncated),
    "every stream resumed from its stored cursor",
  );
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, subscriptionsBefore);

  finishThread(fake, projectId, "after DevSpace restart");
  await waitFor("wake after DevSpace restart", () => hooks.deliveries("/chatgpt").length === chatgptBefore + 2);
  assert.deepEqual(data(hooks.deliveries("/chatgpt").at(-1)!).kinds, ["run_settled"]);

  progress("ok - serve: DevSpace restart keeps t3_webhooks and t3_upstream_cursors");

  await running.close();
  assert.ok(running.app, "closed cleanly");
}

// -------------------------------------------------------------------------------------------
// Events disabled: /mcp and /healthz as before
// -------------------------------------------------------------------------------------------

async function disabledMode(): Promise<void> {
  const fake = await FakeT3.start({ completionDelayMs: 5 });
  cleanups.push(() => fake.stop());
  for (const events of [false, undefined]) {
    const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-events-off-"));
    cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
    const { http, origin } = await bindOrigin();
    const t3 = events === undefined ? { ...t3Config(fake), events: undefined } : t3Config(fake, events);
    const running = createServer(serveConfig(stateDir, origin, t3));
    cleanups.push(() => running.close?.());
    attach(http, running.app);
    const grant = await oauthGrant(origin);

    assert.deepEqual(Object.keys(await health(origin)), ["ok", "name", "version"]);

    const noSession = '{"jsonrpc":"2.0","error":{"code":-32000,"message":"No valid MCP session"},"id":null}';
    for (const [method, version] of [
      ["server/discover", "2026-07-28"],
      ["server/discover", null],
      ["tools/list", "2026-07-28"],
    ] as const) {
      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${grant.access}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(version ? { "mcp-protocol-version": version } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
      assert.equal(response.status, 400, `${method} ${version}`);
      assert.equal(await response.text(), noSession);
    }
    const get = await fetch(`${origin}/mcp`, {
      headers: { authorization: `Bearer ${grant.access}`, "mcp-protocol-version": "2026-07-28" },
    });
    assert.equal(get.status, 400);
    assert.equal(await get.text(), noSession);

    const client = await connect(origin, grant.access);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("t3_inbox"));

    for (const name of WEBHOOK_TOOLS) assert.ok(!names.includes(name), `${name} is absent with events off`);
    await client.close();
    await running.close?.();
  }

  progress("ok - disabled: t3.events off or absent leaves /mcp and /healthz unchanged and hides the tools");
}

// -------------------------------------------------------------------------------------------
// Gateway mode: Svartal's path, settings from role-config-source/config.json
// -------------------------------------------------------------------------------------------

async function checkWorkspaceCard(origin: string, token: string): Promise<void> {
  const cacheable = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
  const catalog = result(await rpc(origin, token, "tools/list"));
  const uri = toolResourceUri((catalog.tools as ToolDefinition[]).find((tool) => tool.name === "open_workspace"));
  assert.ok(uri, "open_workspace must point to a widget");

  for (const accept of ["application/json", "application/json, text/event-stream"]) {
    const reply = await rpc(origin, token, "resources/read", { uri }, { accept });
    const expected = accept.includes("text/event-stream") ? "text/event-stream" : "application/json";
    assert.ok(reply.headers.get("content-type")?.startsWith(expected));

    const read = result(reply);
    assert.partialDeepStrictEqual(read, cacheable, "resources/read must return a complete result with cache metadata");

    const [card] = read.contents as Array<{ uri: string; mimeType: string; text: string }>;
    assert.equal(card.uri, uri);
    assert.equal(card.mimeType, "text/html;profile=mcp-app");
    assert.ok(card.text.includes(origin + "/mcp-app-assets/"));
  }

  assert.partialDeepStrictEqual(catalog, cacheable);

  for (const method of ["resources/list", "resources/templates/list"]) {
    assert.partialDeepStrictEqual(result(await rpc(origin, token, method)), cacheable);
  }

  assert.equal(rpcError(await rpc(origin, token, "resources/read", { uri: "ui://devspace/missing" })).code, -32602);

  progress("ok - ChatGPT: stateless workspace card loads over JSON and SSE");
}

async function gatewayMode(): Promise<void> {
  const fake = await FakeT3.start({ completionDelayMs: 5 });
  cleanups.push(() => fake.stop());
  const { projectId } = fake.addProject({ title: "gateway-fixture" });
  const hooks = new Receivers();
  await hooks.start();
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-events-gateway-"));
  cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
  const source = join(stateDir, "role-config-source");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, "config.json"),
    JSON.stringify({
      t3: {
        enabled: true,
        cliPath: fake.cliPath,
        runtimeFile: fake.runtimeFile,
        events: { enabled: true, quietWindowMs: QUIET_MS, maxCoalesceMs: MAX_MS },
      },
    }),
  );
  writeFileSync(join(source, "auth.json"), JSON.stringify({ ownerToken: OWNER_TOKEN }));
  const { http, origin } = await bindOrigin();
  const roleConfig: GatewayRoleConfig = {
    role: "gateway",
    host: "127.0.0.1",
    port: (http.address() as AddressInfo).port,
    publicBaseUrl: origin,
    stateDir,
    machines: [
      {
        id: "local",
        displayName: "Local",
        canonical: true,
        kind: "local",
        allowedRoots: [process.cwd()],
        stateDir: join(stateDir, "machine-local"),
        worktreeRoot: join(stateDir, "machine-worktrees"),
        terminals: { useUserSystemd: false },
        disabledCapabilities: ["sky-cua", "node_repl"],
      },
    ],
  };
  // Only the test seams are injected: the bridge, store, and follower are the production ones.
  const running = createGatewayServer(roleConfig, {
    t3Events: { allowLoopbackForTests: true, retryDelaysMs: [50, 50, 50] },
  });
  cleanups.push(() => running.close?.());
  attach(http, running.app);
  assert.equal(running.config.t3?.events?.enabled, true);

  await waitUpstream(origin);

  const gatewayHealth = await health(origin);
  assert.equal(gatewayHealth.role, "gateway");
  assert.deepEqual(
    {
      t3EventsActiveSubscriptions: gatewayHealth.t3EventsActiveSubscriptions,
      t3EventsPendingCoalescers: gatewayHealth.t3EventsPendingCoalescers,
      t3EventsUpstreamConnected: gatewayHealth.t3EventsUpstreamConnected,
    },
    { t3EventsActiveSubscriptions: 0, t3EventsPendingCoalescers: 0, t3EventsUpstreamConnected: 6 },
  );

  // The gateway reads process.env over auth.json, so CI's DEVSPACE_OAUTH_OWNER_TOKEN wins there.
  const ownerToken = running.config.oauth.ownerToken;
  const chatgpt = await oauthGrant(origin, ownerToken);
  const grok = await oauthGrant(origin, ownerToken);
  const discovery = result(await rpc(origin, chatgpt.access, "server/discover"));
  const capabilities = discovery.capabilities as Record<string, unknown>;
  assert.ok(capabilities.events);

  if (widgets) {
    await checkWorkspaceCard(origin, chatgpt.access);
    assert.deepEqual(capabilities.resources, {});
  }
  assert.equal((result(await rpc(origin, chatgpt.access, "events/list")).events as unknown[]).length, 2);

  result(await rpc(origin, chatgpt.access, "events/subscribe", subscribeParams(hooks.url("/chatgpt"))));

  const client = await connect(origin, grok.access);
  const disabled = await connect(origin, grok.access, { "x-disabled-capabilities": "t3" });
  const baseline = new Set((await disabled.listTools()).tools.map((tool) => tool.name));
  await disabled.close();

  checkCatalog((await client.listTools()).tools, {
    baseline,
    webhooks: running.config.t3.events.enabled,
    annotationProfile: running.config.annotationProfile,
  });
  await ok(caller(client), "t3_subscribe_webhook", { url: hooks.url("/grok"), secret: HEX_SECRET });
  assert.equal((await health(origin)).t3EventsActiveSubscriptions, 2);

  for (let index = 0; index < 3; index++) finishThread(fake, projectId, `gateway ${index}`);
  await waitFor(
    "gateway wakes",
    () => hooks.deliveries("/chatgpt").length === 1 && hooks.deliveries("/grok").length === 1,
  );
  assertSigned(hooks.deliveries("/chatgpt")[0], WHSEC);
  assertSigned(hooks.deliveries("/grok")[0], HEX_SECRET);
  assert.equal(data(hooks.deliveries("/grok")[0]).count, 3);
  assert.deepEqual(
    result(await rpc(origin, chatgpt.access, "events/unsubscribe", subscribeParams(hooks.url("/chatgpt")))),
    {},
  );

  await client.close();
  progress("ok - gateway: discover, events/*, webhook tools, deliveries, and healthz fields");
}

let failed = false;
try {
  await serveMode();
  await disabledMode();
  await gatewayMode();

  // Nothing secret reached the logs: not a token, a signing secret, or a callback path.
  const logged = consoleCapture.lines.join("\n");
  assert.ok(consoleCapture.lines.some((line) => line.includes('"event":"t3_webhook_delivered"')));

  for (const secret of [HEX_SECRET, WHSEC, WHSEC_GROK, "query-secret-value", "/grok-whsec", OWNER_TOKEN]) {
    assert.ok(!logged.includes(secret), `logs never carry ${secret.slice(0, 12)}…`);
  }
  progress("ok - logs carry no secrets or callback paths");
} catch (error) {
  failed = true;
  process.stderr.write(
    `t3-events-e2e.test failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch {
      // keep tearing down
    }
  }
  consoleCapture.restore();
  clearTimeout(watchdog);
}

if (failed) process.exit(1);
progress("t3-events-e2e.test: all checks passed");
