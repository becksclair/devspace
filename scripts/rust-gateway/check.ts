// Drives the built `devspace` executable over HTTP: sign-in, sessions, routing to a second process,
// the stdio bridges, push events and the clients of the old authorization server. The issuer, T3 and
// every credential are synthetic, and all state lives in throwaway folders.
//
//   cargo build -p devspace && bun run tsx scripts/rust-gateway/check.ts [binary] [name filter]
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client as SdkClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SqliteOAuthStateStore } from "../../src/oauth-store.js";
import { StaticKeyStore } from "../../src/static-key-provider.js";
import { signWebhook } from "../../src/t3-events/webhooks.js";
import { FakeT3 } from "../../src/testing/fake-t3.js";
import { Client, freePort, Home, messages, start, text, until, type Json, type Running } from "./harness.js";

const BINARY = resolve(process.argv[2] ?? "target/debug/devspace");
const FILTER = process.argv[3] ?? "";
/** Shell arguments that run a program with launchd's default limit on open files. */
const AS_SERVICE = ["-c", 'ulimit -Sn 256 && exec "$0" "$@"'];
const BRIDGE = resolve("scripts/rust-gateway/bridge.mjs");
const STATUS_SECRET = "synthetic-status-secret";
const INBOX = "t3.inbox_activity";
/** Longer than the events' quiet window, so a delivery that has not arrived never will. */
const SETTLE_MS = 900;

const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const now = () => Math.floor(Date.now() / 1000);

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);

  return Buffer.concat(chunks).toString("utf8");
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The new authorization server: it signs tokens, publishes its key and answers grant checks. */
class Issuer {
  origin = "";
  /** Answers every request with 503. */
  down = false;
  keyRequests = 0;
  readonly active = new Map<string, boolean>();
  readonly checked: string[] = [];

  private readonly keys = generateKeyPairSync("ed25519");
  private readonly kid = randomUUID();
  private readonly server = createServer(async (request, response) => {
    if (this.down) return void response.writeHead(503).end();

    if (request.url === "/keys") {
      this.keyRequests += 1;
      const key = { ...this.keys.publicKey.export({ format: "jwk" }), alg: "EdDSA", kid: this.kid, use: "sig" };

      return void response.setHeader("content-type", "application/json").end(JSON.stringify({ keys: [key] }));
    }
    if (request.url !== "/grants/status") return void response.writeHead(404).end();

    const form = new URLSearchParams(await body(request));
    this.checked.push(String(form.get("grant_id")));
    if (request.headers.authorization !== `Bearer ${STATUS_SECRET}`) return void response.writeHead(401).end();

    response
      .setHeader("content-type", "application/json")
      .end(JSON.stringify({ active: this.active.get(String(form.get("grant_id"))) ?? false }));
  });

  async start(): Promise<this> {
    this.origin = await listen(this.server);

    return this;
  }

  token(origin: string, claims: Json = {}, key = this.keys.privateKey): string {
    const payload = {
      iss: this.origin,
      aud: `${origin}/mcp`,
      sub: "owner",
      scope: "devspace",
      iat: now(),
      exp: now() + 300,
      client_id: "new-client",
      grant_id: "grant-a",
      jti: randomUUID(),
      ...claims,
    };
    const input = [{ alg: "EdDSA", kid: this.kid, typ: "JWT" }, payload]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");

    return `${input}.${sign(null, Buffer.from(input), key).toString("base64url")}`;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

/** Receives push events and answers their challenges. */
class Subscriber {
  origin = "";
  readonly received: Array<{ path: string; headers: IncomingMessage["headers"]; body: string; json: Json }> = [];
  private readonly server = createServer(async (request, response) => {
    const raw = await body(request);
    const json = JSON.parse(raw) as Json;
    this.received.push({ path: String(request.url), headers: request.headers, body: raw, json });
    response.end(JSON.stringify({ challenge: json.challenge }));
  });

  async start(): Promise<this> {
    this.origin = await listen(this.server);

    return this;
  }

  deliveries(path: string) {
    return this.received.filter((entry) => entry.path === path && entry.json.type !== "verification");
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

interface Setup {
  env?: Record<string, string>;
  machines?: (home: Home) => Json[];
  t3?: FakeT3;
  standalone?: boolean;
  /** Runs before the server first opens its state folder. */
  prepare?: (fixture: Fixture) => void;
}

/** One gateway with its own issuer, state and callers. */
class Fixture {
  readonly home = new Home();
  readonly issuer = new Issuer();
  origin = "";
  server!: Running;
  private env: Record<string, string> = {};
  private args: string[] = [];

  static async start(setup: Setup = {}): Promise<Fixture> {
    const fixture = new Fixture();
    const { home, issuer } = fixture;
    await issuer.start();
    const port = await freePort();
    fixture.origin = `http://127.0.0.1:${port}`;

    const t3 = setup.t3 && {
      enabled: true,
      cliPath: setup.t3.cliPath,
      runtimeFile: setup.t3.runtimeFile,
      events: { enabled: true, quietWindowMs: 100, maxCoalesceMs: 400 },
    };
    home.write(setup.standalone ? "config/config.json" : "gateway/role-config-source/config.json", { t3 });
    fixture.env = home.env({
      MCP_DEV_JWKS_URL: `${issuer.origin}/keys`,
      DEVSPACE_AUTH_ISSUER: issuer.origin,
      DEVSPACE_GRANT_STATUS_SECRET_FILE: home.write("status.secret", STATUS_SECRET, 0o600),
      DEVSPACE_SKY_CUA_BIN: BRIDGE,
      DEVSPACE_NODE_REPL_BIN: BRIDGE,
      GH_TOKEN: "synthetic-github-token",
      NODE_TOKEN_FOR_CHECK: "synthetic-node-token",
      ...(setup.standalone && {
        PORT: String(port),
        DEVSPACE_STATE_DIR: home.state,
        DEVSPACE_ALLOWED_ROOTS: home.project,
        DEVSPACE_WORKTREE_ROOT: join(home.path, "trees"),
      }),
      ...setup.env,
    });
    const config = home.write("role.json", {
      role: "gateway",
      host: "127.0.0.1",
      port,
      publicBaseUrl: fixture.origin,
      stateDir: home.state,
      machines: setup.machines?.(home) ?? [home.localMachine()],
    });
    fixture.args = setup.standalone ? ["serve"] : ["gateway", "--config", config];
    setup.prepare?.(fixture);
    await fixture.boot();

    return fixture;
  }

  async boot(env: Record<string, string> = {}): Promise<void> {
    this.server = await start("/bin/sh", [...AS_SERVICE, BINARY, ...this.args], this.home, { ...this.env, ...env });
  }

  /** A caller with a token from the new issuer. */
  as(claims: Json = {}): Client {
    return new Client(this.origin, this.issuer.token(this.origin, claims));
  }

  /** A static key written by the TypeScript code. */
  key(keyId: string): string {
    const keys = new StaticKeyStore(this.home.state);
    const { rawKey } = keys.mint(`${this.origin}/mcp`, "owner", { scopes: ["devspace"], keyId });
    keys.close();

    return rawKey;
  }

  /** Runs `work` on the TypeScript store that shares this server's database. */
  oauth<T>(work: (store: SqliteOAuthStateStore) => T): T {
    const store = new SqliteOAuthStateStore(this.home.state);
    try {
      return work(store);
    } finally {
      store.close();
    }
  }

  /** Log lines with this event name. */
  logged(event: string): Json[] {
    return this.server
      .output()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Json)
      .filter((line) => line.event === event);
  }

  async stop(): Promise<void> {
    await this.server?.stop();
    this.issuer.stop();
    this.home.remove();
  }
}

/** A native node with one project, spoken to as a gateway does. */
class NodeProcess {
  readonly home = new Home();
  readonly env = { BOX_TOKEN: "synthetic-box-token" };
  port = 0;
  private child!: ChildProcess;
  private exited!: Promise<unknown[]>;
  private hello: Json = {};

  static async start(): Promise<NodeProcess> {
    const node = new NodeProcess();
    const { home, env } = node;
    node.port = await freePort();
    const config = home.write("node.json", {
      ...home.localMachine({ displayName: undefined, aliases: undefined, kind: undefined, canonical: undefined }),
      role: "node",
      host: "127.0.0.1",
      port: node.port,
      machineId: "box",
      nodeTokenEnv: "BOX_TOKEN",
    });
    node.child = spawn("/bin/sh", [...AS_SERVICE, BINARY, "node", "--config", config], {
      cwd: home.path,
      env: home.env(env),
      stdio: ["ignore", "ignore", "inherit"],
    });
    node.exited = once(node.child, "exit");
    node.hello = await until("the node", () =>
      node
        .fetch("hello")
        .then((response) => response.json() as Promise<Json>)
        .catch(() => undefined),
    );

    return node;
  }

  /** This node in a gateway's configuration. */
  get machine(): Json {
    const url = `http://127.0.0.1:${this.port}`;

    return { id: "box", displayName: "Box", aliases: [], kind: "remote", url, nodeTokenEnv: "BOX_TOKEN" };
  }

  call(requestId: string, tool: string, args: Json, signal?: AbortSignal): Promise<Response> {
    const { protocolMajor, toolContractHash, nodeInstanceId } = this.hello;
    const envelope = { protocolMajor, toolContractHash, nodeInstanceId, machineId: "box", resumable: true };

    return this.fetch("call", { ...envelope, requestId, tool, arguments: args }, signal);
  }

  /** Its exit code, or `late` when it takes five seconds. */
  stop(): Promise<unknown> {
    this.child.kill("SIGTERM");

    return Promise.race([this.exited.then(([code]) => code), delay(5_000, "late", { ref: false })]);
  }

  async remove(): Promise<void> {
    this.child.kill("SIGKILL");
    await this.exited;
    this.home.remove();
  }

  private fetch(path: string, body?: Json, signal?: AbortSignal): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}/internal/v1/${path}`, {
      method: body ? "POST" : "GET",
      signal,
      headers: { "x-devspace-node-token": this.env.BOX_TOKEN, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
  }
}

let failures = 0;
async function check(name: string, run: (launch: (setup?: Setup) => Promise<Fixture>) => Promise<void>): Promise<void> {
  if (!name.includes(FILTER)) return;

  const fixtures: Fixture[] = [];
  try {
    await run(async (setup) => {
      const fixture = await Fixture.start(setup);
      fixtures.push(fixture);

      return fixture;
    });
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}\n`, error);
    for (const fixture of fixtures) console.error(fixture.server?.output().split("\n").slice(-25).join("\n"));
  } finally {
    for (const fixture of fixtures) await fixture.stop();
  }
}

// --- Sign-in ---------------------------------------------------------------------------------------

await check("sign-in: only tokens for this server are accepted", async (launch) => {
  const gateway = await launch();
  const { origin, issuer } = gateway;
  const status = async (token?: string) => (await new Client(origin, token).send("tools/list")).status;

  const refused = await new Client(origin).send("initialize");
  assert.equal(refused.status, 401);

  const challenge = String(refused.headers.get("www-authenticate"));
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  assert.equal(metadataUrl, `${origin}/.well-known/oauth-protected-resource/mcp`);

  const metadata = (await (await fetch(metadataUrl)).json()) as Json;
  assert.equal(metadata.resource, `${origin}/mcp`);
  assert.deepEqual(metadata.authorization_servers, [issuer.origin]);
  assert.deepEqual(metadata.scopes_supported, ["devspace"]);

  // 400 means the token was accepted and only the session is missing.
  assert.equal(await status(issuer.token(origin)), 400);

  const key = gateway.key("check");
  assert.equal(await status(key), 400);

  const other = generateKeyPairSync("ed25519").privateKey;
  const rejected = {
    "another audience": issuer.token("https://other.example"),
    "another issuer": issuer.token(origin, { iss: "https://other.example" }),
    "an expired token": issuer.token(origin, { iat: now() - 900, exp: now() - 600 }),
    "another signature": issuer.token(origin, {}, other),
    "a static key's name": issuer.token(origin, { client_id: "static-key:check" }),
    "an old grant's name": issuer.token(origin, { jti: "devspace-legacy-chain:live" }),
    "an unknown key": `${key}x`,
    "an unknown old token": "synthetic-unknown",
  };
  for (const [reason, token] of Object.entries(rejected)) assert.equal(await status(token), 401, reason);

  const unscoped = await new Client(origin, issuer.token(origin, { scope: "other" })).send("tools/list");
  assert.equal(unscoped.status, 403);
  assert.match(String(unscoped.headers.get("www-authenticate")), /insufficient_scope/);
});

await check("sign-in: an unreachable issuer is not an invalid token", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  gateway.issuer.down = true;
  const reply = await client.send("initialize");
  assert.ok(reply.status >= 500, `an outage answers ${reply.status}`);
  assert.equal(reply.headers.get("www-authenticate"), null);

  gateway.issuer.down = false;
  await until("the issuer's keys", async () => (await client.send("tools/list")).status === 400, 60_000);
  assert.equal((await new Client(gateway.origin, gateway.key("offline")).send("tools/list")).status, 400);
});

await check("sign-in: there is no local registration or sign-in page", async (launch) => {
  const { origin } = await launch({ prepare: ({ home }) => new SqliteOAuthStateStore(home.state).close() });
  const post = (path: string, form: Record<string, string>) =>
    fetch(`${origin}${path}`, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });

  assert.ok((await post("/register", {})).status >= 400);
  assert.ok((await fetch(`${origin}/authorize?client_id=x`, { redirect: "manual" })).status >= 400);
  assert.ok((await post("/token", { grant_type: "authorization_code", code: "x", client_id: "x" })).status >= 400);
});

// --- Sessions --------------------------------------------------------------------------------------

await check("sessions: negotiation and requests without one", async (launch) => {
  const gateway = await launch();
  for (const [asked, answered] of [
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2025-03-26", "2025-03-26"],
    ["2024-11-05", "2024-11-05"],
    ["2026-07-28", "2025-11-25"],
    ["1999-01-01", "2025-11-25"],
  ]) {
    const client = gateway.as();
    const result = await client.initialize({}, { protocolVersion: asked });
    assert.equal(result.protocolVersion, answered, `asked for ${asked}`);
    assert.equal(result.serverInfo.name, "devspace");
    assert.ok((await client.tools()).length > 0);
  }

  // Some clients skip the notification that ends the handshake.
  const hasty = gateway.as();
  const first = await hasty.send("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "hasty", version: "1" },
  });
  hasty.session = String(first.headers.get("mcp-session-id"));
  assert.ok((await hasty.tools()).length > 0);

  const client = gateway.as();
  const none = await client.send("tools/list");
  assert.deepEqual([none.status, none.error?.code, none.error?.message], [400, -32000, "No valid MCP session"]);

  client.session = randomUUID();
  const unknown = await client.send("tools/list");
  assert.deepEqual([unknown.status, unknown.error?.message], [404, "Unknown MCP session"]);
});

await check("sessions: only the caller that started one can use or end it", async (launch) => {
  const gateway = await launch();
  const owner = gateway.as();
  await owner.initialize();

  const strangers = [gateway.issuer.token(gateway.origin, { grant_id: "grant-b" }), gateway.key("stranger")];
  for (const token of strangers) {
    const stranger = new Client(gateway.origin, token);
    stranger.session = owner.session;
    assert.equal((await stranger.send("tools/list")).status, 404);

    for (const method of ["GET", "DELETE"]) {
      const response = await stranger.fetch(undefined, {}, method);
      assert.equal(response.status, 404, method);

      await response.body?.cancel();
    }
  }
  assert.ok((await owner.tools()).length > 0, "the session survived");

  // The same grant with a refreshed token is the same caller.
  const refreshed = gateway.as();
  refreshed.session = owner.session;
  assert.ok((await refreshed.tools()).length > 0);

  assert.equal((await owner.fetch(undefined, {}, "DELETE")).status, 200);
  assert.equal((await owner.send("tools/list")).status, 404);
});

await check("sessions: batches", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "batch", version: "1" } },
  };
  const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list" });

  const mixed = await client.fetch([initialize, list(2)]);
  assert.equal(mixed.status, 400);
  assert.equal((await messages(mixed))[0].error.code, -32600);

  const started = await client.fetch([initialize]);
  assert.equal(started.status, 200);

  client.session = String(started.headers.get("mcp-session-id"));
  await started.text();

  const replies = await messages(await client.fetch([list(2), list(3)]));
  assert.deepEqual(replies.map(({ id }) => id).sort(), [2, 3]);
  assert.ok(replies.every(({ result }) => result.tools.length > 0));

  const notified = await client.fetch([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
  assert.equal(notified.status, 202);
});

await check("sessions: a delivered reply is not kept, and running calls are", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  await client.initialize();
  const { workspaceId } = await client.ok("open_workspace", { path: gateway.home.project });

  // The only event of a reply is the reply, so whoever knows its ID has already read it.
  const list = { jsonrpc: "2.0", id: "list", method: "tools/list" };
  const reply = await (await client.fetch(list)).text();
  const ids = [...reply.matchAll(/^id: ?(.+)$/gm)].map(([, id]) => id);
  assert.equal(ids.length, 1, reply.slice(0, 200));
  assert.equal(JSON.parse(String(/^data: ?(.+)$/m.exec(reply)?.[1])).id, "list");

  const resumed = await client.fetch(undefined, { headers: { "last-event-id": ids[0] } }, "GET");
  assert.equal(resumed.status, 200);
  assert.deepEqual(await messages(resumed), []);

  // The call ends only after the reads, however slow the disk is.
  let finished = false;
  const command = "until [ -e go ]; do sleep 0.05; done; echo finished";
  const slow = client
    .ok("bash", { workspaceId, command, timeout: 300 }, { signal: AbortSignal.timeout(300_000) })
    .finally(() => (finished = true));
  for (let round = 0; round < 5; round += 1) {
    const reads = Array.from({ length: 32 }, () => client.ok("read", { workspaceId, path: "note.txt" }));
    for (const read of await Promise.all(reads)) assert.match(JSON.stringify(read), /alpha/);
  }
  assert.ok(!finished, "the slow call outlasts the reads");

  gateway.home.write("project/go", "");
  assert.match(JSON.stringify(await slow), /finished/);
});

await check("sessions: idle ones end, with their REPL, and busy ones stay", async (launch) => {
  const gateway = await launch({
    env: { DEVSPACE_SESSION_IDLE_TTL_SECONDS: "1", DEVSPACE_SESSION_SWEEP_INTERVAL_SECONDS: "1" },
  });
  const idle = gateway.as();
  const streaming = gateway.as();
  const working = gateway.as();
  for (const client of [idle, streaming, working]) await client.initialize();

  const { pid } = await idle.ok("js", { code: "1" });
  const stream = new AbortController();
  const opened = await streaming.fetch(undefined, { signal: stream.signal }, "GET");
  assert.equal(opened.status, 200);

  const { workspaceId } = await working.ok("open_workspace", { path: gateway.home.project });
  const slow = working.tool("bash", { workspaceId, command: "sleep 3; echo finished" });

  await until("the idle session's end", async () => gateway.logged("mcp_session_evicted").length === 1);
  await until("its REPL's end", () => !isRunning(pid));
  assert.equal((await idle.send("tools/list")).status, 404);
  assert.match(text(await slow), /finished/);

  assert.ok((await streaming.tools()).length > 0);

  stream.abort();
});

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

// --- What a session sees ---------------------------------------------------------------------------

await check("capabilities: each way of leaving some out", async (launch) => {
  const fake = await FakeT3.start();
  try {
    const gateway = await launch({ t3: fake });
    const groups = async (options: Parameters<Client["initialize"]>[0], meta: Json = {}) => {
      const client = gateway.as();
      await client.initialize(options, { _meta: meta });
      const names = new Set((await client.tools()).map(({ name }) => name));
      const called = await client.send("tools/call", { name: "js", arguments: {} });
      assert.equal(called.error === undefined, names.has("js"), "a hidden tool cannot be called");

      return [names.has("js"), names.has("status"), names.has("t3_thread_list")];
    };

    assert.deepEqual(await groups({}), [true, true, true]);
    assert.deepEqual(await groups({ headers: { "x-disabled-capabilities": "node_repl, T3" } }), [false, true, false]);
    assert.deepEqual(await groups({ headers: { "x-devspace-disabled-capabilities": "sky-cua" } }), [true, false, true]);
    assert.deepEqual(await groups({ query: "?disabled_capabilities=t3" }), [true, true, false]);
    assert.deepEqual(await groups({}, { disabledCapabilities: ["node_repl"] }), [false, true, true]);

    await gateway.server.stop();
    await gateway.boot({ DISABLED_CAPABILITIES: "sky-cua,node_repl,t3" });
    assert.deepEqual(await groups({}), [false, false, false]);
  } finally {
    await fake.stop();
  }
});

await check("the card: resource, assets and both policies", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  await client.initialize();
  const [resource] = (await client.request("resources/list")).resources;
  assert.match(resource.uri, /^ui:\/\/devspace\/workspace-app-[0-9a-f]{12}\.html$/);

  // Hosts keep old addresses, which must show the current card.
  for (const uri of [resource.uri, "ui://devspace/workspace-app-0123456789ab.html"]) {
    const [card] = (await client.request("resources/read", { uri })).contents;
    assert.equal(card.uri, uri);
    assert.equal(card.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(card._meta.ui.csp.resourceDomains, [gateway.origin]);
    assert.deepEqual(card._meta["openai/widgetCSP"].resource_domains, [gateway.origin]);

    const assets = [...card.text.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, url]) => url);
    assert.ok(assets.length > 0);

    for (const url of assets) {
      assert.ok(url.startsWith(`${gateway.origin}/`), url);

      const asset = await fetch(url, { headers: { origin: "https://host.example" } });
      assert.equal(asset.status, 200, url);
      assert.equal(asset.headers.get("access-control-allow-origin"), "*");

      await asset.body?.cancel();
    }
  }
  const foreign = await client.send("resources/read", { uri: "ui://other/workspace-app-0123456789ab.html" });
  assert.equal(foreign.error?.code, -32602);
  assert.equal(foreign.body.error.data.uri, "ui://other/workspace-app-0123456789ab.html");

  const page = await fetch(`${gateway.origin}/healthz`);
  assert.match(String(page.headers.get("content-security-policy")), /frame-ancestors 'none'/);
});

await check("the card: a rebuilt folder reaches cards that are already open", async (launch) => {
  const gateway = await launch();
  const folder = join(gateway.home.path, "ui");
  cpSync("dist/ui", folder, { recursive: true });
  await gateway.server.stop();
  await gateway.boot({ DEVSPACE_UI_DIR: folder });

  const manifest = join(folder, ".vite", "manifest.json");
  const build = JSON.parse(readFileSync(manifest, "utf8"));
  const entry = build["workspace-app.html"];
  const load = async (file: string) => {
    const response = await fetch(`${gateway.origin}/mcp-app-assets/${file}`);

    return [response.status, response.headers.get("cache-control"), await response.text()];
  };
  const before = entry.file;
  const old = before.replace(/-[^-]+\.js$/, "-OLDER123.js");
  assert.equal((await load(before))[0], 200);

  entry.file = before.replace(/-[^-]+\.js$/, "-NEWER123.js");
  rmSync(join(folder, before));
  writeFileSync(join(folder, entry.file), "/* newer */");
  writeFileSync(manifest, JSON.stringify(build));

  // The second name is from a build before the one the server started with.
  for (const file of [before, old]) assert.deepEqual(await load(file), [200, "no-cache", "/* newer */"], file);

  const [status, cache, script] = await load(entry.file);
  assert.deepEqual([status, script], [200, "/* newer */"]);
  assert.match(String(cache), /immutable/);
});

// --- Workspace tools -------------------------------------------------------------------------------

await check("tools: files, shell, errors and activity", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  await client.initialize();
  const { project } = gateway.home;

  const { workspaceId } = await client.ok("open_workspace", { path: project });
  assert.match(text(await client.tool("read", { workspaceId, path: "note.txt" })), /alpha/);

  await client.ok("edit", { workspaceId, path: "note.txt", edits: [{ oldText: "alpha", newText: "beta" }] });
  await client.ok("write", { workspaceId, path: "new.txt", content: "gamma\n" });
  assert.equal(readFileSync(join(project, "note.txt"), "utf8"), "beta\n");
  assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "gamma\n");

  const failed = await client.tool("bash", { workspaceId, command: "exit 3" });
  assert.equal(failed._meta.card.isError === true, failed.isError === true);

  const missing = await client.tool("read", { workspaceId, path: "../outside.txt" });
  assert.equal(missing.isError, true);

  const invalid = await client.tool("read", { workspaceId });
  assert.equal(invalid.isError, true);
  assert.match(text(invalid), /^Input validation error: Invalid arguments for tool read: /);

  const unknown = await client.send("tools/call", { name: "nope", arguments: {} });
  assert.deepEqual([unknown.error?.code, unknown.error?.message], [-32602, "Tool nope not found"]);

  const stranger = await client.tool("read", { workspaceId: randomUUID(), path: "note.txt" });
  assert.equal(stranger.isError, true);

  // The card's long poll sees what any session does in the workspace.
  const seen = await client.ok("workspace_activity", { workspaceId, waitMs: 0 });
  assert.ok(seen.events.length >= 3);

  const watching = gateway.as();
  await watching.initialize();
  const poll = watching.ok("workspace_activity", {
    workspaceId,
    afterSeq: seen.nextSeq ?? seen.lastSeq,
    waitMs: 10_000,
  });
  await delay(100);
  await client.tool("read", { workspaceId, path: "new.txt" });
  assert.ok((await poll).events.length >= 1);
});

await check("tools: a cancelled call stops its command", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  await client.initialize();
  const { project } = gateway.home;
  const { workspaceId } = await client.ok("open_workspace", { path: project });
  const command = (name: string) => `echo $$ > ${name}; sleep 30; echo late > ${name}.done`;
  const pidOf = (name: string) =>
    until(`${name} to start`, () => {
      const path = join(project, name);

      return existsSync(path) && Number(readFileSync(path, "utf8"));
    });

  const id = client.nextId();
  const call = client
    .send("tools/call", { name: "bash", arguments: { workspaceId, command: command("one") } }, { id })
    .catch(() => undefined);
  const first = await pidOf("one");
  const cancelled = await client.send("notifications/cancelled", { requestId: id, reason: "check" }, { id: null });
  assert.equal(cancelled.status, 202);

  await until("the cancelled command's end", () => !isRunning(first));
  await call;

  // Ending the session stops its calls too.
  const ending = gateway.as();
  await ending.initialize();
  const abandoned = ending.tool("bash", { workspaceId, command: command("two") }).catch(() => undefined);
  const second = await pidOf("two");
  assert.equal((await ending.fetch(undefined, {}, "DELETE")).status, 200);

  await until("the abandoned command's end", () => !isRunning(second));
  await abandoned;
  assert.ok((await client.tools()).length > 0);
});

await check("tools: a slow call outside a session starts its reply early", async (launch) => {
  const fake = await FakeT3.start();
  try {
    const gateway = await launch({ t3: fake });
    const client = gateway.as();
    const { project } = gateway.home;
    const call = (name: string, args: Json, accept: string, signal?: AbortSignal) =>
      client.fetch(
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } },
        { signal, headers: { accept, "mcp-protocol-version": "2026-07-28" } },
      );
    const JSON_ONLY = "application/json";
    const BOTH = "application/json, text/event-stream";
    const [opened] = await messages(await call("open_workspace", { path: project }, JSON_ONLY));
    const { workspaceId } = opened.result.structuredContent;

    const run = async (command: string, accept: string) => {
      const started = Date.now();
      const response = await call("bash", { workspaceId, command }, accept);
      const waited = Date.now() - started;
      const [reply] = await messages(response);
      assert.equal(reply.id, 7);
      assert.match(text(reply.result), /done/);

      return { waited, type: response.headers.get("content-type") };
    };
    // A proxy drops a request whose reply takes too long to start.
    const slow = await run("sleep 4; echo done", BOTH);
    assert.equal(slow.type, "text/event-stream");
    assert.ok(slow.waited < 3_500, `the reply started after ${slow.waited} ms`);

    assert.equal((await run("echo done", BOTH)).type, "application/json");
    assert.equal((await run("sleep 3; echo done", JSON_ONLY)).type, "application/json");

    // Leaving a reply that has started still stops the command.
    const leave = new AbortController();
    await call("bash", { workspaceId, command: "echo $$ > left; sleep 30" }, BOTH, leave.signal);
    const left = Number(readFileSync(join(project, "left"), "utf8"));
    leave.abort();
    await until("the abandoned command's end", () => !isRunning(left));
  } finally {
    await fake.stop();
  }
});

await check("tools: the SDK's own client", async (launch) => {
  const gateway = await launch();
  const client = new SdkClient({ name: "sdk", version: "1" });
  const token = gateway.issuer.token(gateway.origin);
  const transport = new StreamableHTTPClientTransport(new URL(`${gateway.origin}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(({ name }) => name === "open_workspace"));

  const opened = await client.callTool({ name: "open_workspace", arguments: { path: gateway.home.project } });
  assert.ok((opened.structuredContent as Json).workspaceId);

  const { resources } = await client.listResources();
  assert.equal((await client.readResource({ uri: resources[0].uri })).contents.length, 1);

  await transport.terminateSession();
  await client.close();
});

await check("standalone: `devspace serve`", async (launch) => {
  const gateway = await launch({ standalone: true });
  assert.equal(gateway.server.firstLine, `devspace listening on ${gateway.origin}/mcp`);

  const health = (await (await fetch(`${gateway.origin}/healthz`)).json()) as Json;
  assert.deepEqual([health.ok, health.name], [true, "devspace"]);

  const client = gateway.as();
  await client.initialize();
  const { workspaceId } = await client.ok("open_workspace", { path: gateway.home.project });
  assert.match(text(await client.tool("read", { workspaceId, path: "note.txt" })), /alpha/);
  assert.ok(!(await client.tools()).some(({ name }) => name === "workspace_activity"));
});

// --- A second machine ------------------------------------------------------------------------------

await check("binary transfers: remote machine, resume and abort", async (launch) => {
  const node = await NodeProcess.start();
  try {
    const gateway = await launch({ env: node.env, machines: (home) => [home.localMachine(), node.machine] });
    const client = gateway.as();
    await client.initialize();
    const tools = await client.tools();
    const upload = tools.find((tool) => tool.name === "upload_file");
    assert.deepEqual(upload?._meta["openai/fileParams"], ["file"]);
    assert.ok(tools.some((tool) => tool.name === "download_file"));

    const { workspaceId } = await client.ok("open_workspace", { path: node.home.project, machine: "box" });
    const args = { workspaceId, path: "binary.dat" };
    const source = randomBytes(524289);
    const sha256 = createHash("sha256").update(source).digest("hex");
    const start = () =>
      client.ok("upload_file", {
        ...args,
        dataBase64: source.subarray(0, 524288).toString("base64"),
        final: false,
        sha256,
      });
    const first = await start();
    assert.equal(first.nextOffset, 524288);
    assert.ok(!existsSync(join(node.home.project, args.path)));

    const resume = { ...args, transferId: first.transferId };
    assert.equal((await client.ok("upload_file", { ...resume, action: "status" })).nextOffset, 524288);

    const end = await client.ok("upload_file", {
      ...resume,
      offset: first.nextOffset,
      dataBase64: source.subarray(-1).toString("base64"),
      final: true,
    });
    assert.equal(end.sha256, sha256);
    assert.deepEqual(readFileSync(join(node.home.project, args.path)), source);
    assert.ok(!existsSync(join(gateway.home.project, args.path)));

    const chunk = await client.ok("download_file", args);
    const last = await client.ok("download_file", { ...args, transferId: chunk.transferId, offset: chunk.nextOffset });
    assert.equal(last.sha256, sha256);
    assert.deepEqual(Buffer.concat([chunk, last].map((part) => Buffer.from(part.dataBase64, "base64"))), source);

    const pending = await client.ok("download_file", args);
    const abort = { ...args, transferId: pending.transferId, action: "abort" };
    assert.equal((await client.ok("download_file", abort)).status, "aborted");
    assert.equal((await client.tool("download_file", abort)).isError, true);
  } finally {
    await node.remove();
  }
});

await check("routing: a node, across restarts of either side", async (launch) => {
  const port = await freePort();
  const remote = new Home();
  const nodeConfig = remote.write("node.json", {
    ...remote.localMachine({ displayName: undefined, aliases: undefined, kind: undefined, canonical: undefined }),
    role: "node",
    host: "127.0.0.1",
    port,
    machineId: "box",
    nodeTokenEnv: "BOX_TOKEN",
    stateDir: remote.state,
  });
  const token = { BOX_TOKEN: "synthetic-box-token" };
  const spawnNode = async () => {
    const child = spawn(BINARY, ["node", "--config", nodeConfig], {
      cwd: remote.path,
      env: remote.env(token),
      stdio: ["ignore", "ignore", "inherit"],
    });
    await until("the node", () =>
      fetch(`http://127.0.0.1:${port}/internal/v1/hello`, { headers: { "x-devspace-node-token": token.BOX_TOKEN } })
        .then(({ ok }) => ok)
        .catch(() => false),
    );

    return child;
  };

  let child = await spawnNode();
  const stopNode = async () => {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  };
  try {
    const gateway = await launch({
      env: token,
      machines: (home) => [
        home.localMachine(),
        {
          id: "box",
          displayName: "Box",
          aliases: ["laptop"],
          kind: "remote",
          url: `http://127.0.0.1:${port}`,
          nodeTokenEnv: "BOX_TOKEN",
        },
      ],
    });
    const client = gateway.as();
    await client.initialize();

    const opened = await client.ok("open_workspace", { path: remote.project, machine: "laptop" });
    assert.equal(opened.machine.id, "box");

    const { workspaceId } = opened;
    const run = (command: string, from = client) => from.tool("bash", { workspaceId, command });
    assert.match(text(await run("pwd")), new RegExp(remote.project));
    assert.doesNotMatch(text(await run("env")), /synthetic-box-token/);

    // Cancelling reaches the other process.
    const id = client.nextId();
    const waiting = client
      .send("tools/call", { name: "bash", arguments: { workspaceId, command: "echo $$ > pid; sleep 30" } }, { id })
      .catch(() => undefined);
    const pidFile = join(remote.project, "pid");
    const pid = await until("the remote command", () => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")));
    await client.send("notifications/cancelled", { requestId: id }, { id: null });
    await until("its end", () => !isRunning(pid));
    await waiting;

    // A call waits for a lost node, and never runs again when its outcome is unknown.
    await stopNode();
    const during = run("echo ran >> ran");
    await delay(300);
    child = await spawnNode();
    assert.equal((await during).isError, true);
    assert.ok(!existsSync(join(remote.project, "ran")));
    assert.match(text(await run("echo back")), /back/);

    // Public IDs outlive the gateway.
    await gateway.server.stop();
    await gateway.boot();
    const later = gateway.as();
    await later.initialize();
    assert.match(text(await run("echo again", later)), /again/);

    const wrong = await later.tool("open_workspace", { path: remote.project, machine: "nowhere" });
    assert.equal(wrong.isError, true);
  } finally {
    await stopNode().catch(() => undefined);
    remote.remove();
  }
});

// --- Bridges ---------------------------------------------------------------------------------------

await check("bridges: a REPL that cannot start says why", async (launch) => {
  const refusal = { jsonrpc: "2.0", id: 0, error: { code: -32602, message: "Unsupported protocol version" } };
  const script = new Home();
  try {
    const program = script.write("repl.sh", `#!/bin/sh\nread -r request\necho '${JSON.stringify(refusal)}'\n`, 0o755);
    const gateway = await launch({ env: { DEVSPACE_NODE_REPL_BIN: program } });
    const client = gateway.as();
    await client.initialize();

    const failed = await client.tool("js", { code: "1" });
    assert.equal(failed.isError, true);
    assert.equal(text(failed), "failed to connect to node_repl mcp: Unsupported protocol version");

    const [logged] = gateway.logged("node_repl_unavailable");
    assert.match(String(logged?.error), /Unsupported protocol version/);
  } finally {
    script.remove();
  }
});

await check("bridges: one REPL per session, one Sky CUA for all, and no secrets", async (launch) => {
  const gateway = await launch({ env: { DEVSPACE_NODE_REPL_MAX_PER_HOST: "2" } });
  const [one, two, three] = [gateway.as(), gateway.as(), gateway.as()];
  for (const client of [one, two, three]) await client.initialize();

  const first = await one.ok("js", { code: "1" });
  assert.equal((await one.ok("js", { code: "2" })).calls, 2);

  const second = await two.ok("js", { code: "1" });
  assert.equal(second.calls, 1);
  assert.notEqual(second.pid, first.pid);
  assert.equal((await three.tool("js", { code: "1" })).isError, true, "the third is over the limit");

  // A cancelled call is cancelled in the REPL too.
  const id = one.nextId();
  const waiting = one.send("tools/call", { name: "js", arguments: { code: "wait" } }, { id }).catch(() => undefined);
  await until("the call to arrive", () => gateway.server.output().includes("bridge waiting"));
  await one.send("notifications/cancelled", { requestId: id }, { id: null });
  await until("the cancellation", () => gateway.server.output().includes("bridge cancelled"));
  await waiting;

  assert.equal((await one.fetch(undefined, {}, "DELETE")).status, 200);

  await until("the REPL's end", () => !isRunning(first.pid));
  assert.equal((await three.ok("js", { code: "1" })).calls, 1);

  const sky = await two.ok("phone_pointer", { device_id: "a", operation: "tap", x: 1, invented: true });
  assert.deepEqual(sky.arguments, { device_id: "a", operation: "tap", x: 1 });

  const same = await three.ok("status");
  assert.equal(same.pid, sky.pid);

  // Arguments that do not fit a bridged tool's schema never reach its program.
  const valid = { surface: "phone", resource: "devices" };
  const misfits = [
    { surface: "phone" },
    { ...valid, surface: "bogus" },
    { ...valid, limit: 0 },
    { ...valid, limit: 2 ** 53 },
    { ...valid, urls: [22] },
    { ...valid, full: "yes" },
  ];
  for (const misfit of misfits) {
    const refused = await three.tool("list_resources", misfit);
    assert.equal(refused.isError, true, JSON.stringify(misfit));
    assert.match(text(refused), /^Input validation error: Invalid arguments for tool list_resources: /);
  }
  assert.match(text(await three.tool("js", { code: 1 })), /^Input validation error/);

  const nested = { ...valid, surface: "browser", point: { x: 1, space: "screen" } };
  const accepted = await three.ok("list_resources", nested);
  assert.deepEqual(accepted.arguments, nested);
  assert.equal(accepted.calls, same.calls + 1, "nothing else reached it");

  for (const { environment } of [first, sky]) {
    for (const secret of ["GH_TOKEN", "DEVSPACE_GRANT_STATUS_SECRET_FILE"])
      assert.ok(!environment.includes(secret), secret);
  }
  process.kill(sky.pid);
  const restarted = await until("a new Sky CUA", async () => {
    const result = await three.tool("status").catch(() => undefined);

    return result && !result.isError && result.structuredContent;
  });
  assert.notEqual(restarted.pid, sky.pid);
});

// --- Events and the old authorization server -------------------------------------------------------

/**
 * Subscribes `client` through the tool, which accepts this machine's plain HTTP in a development
 * server. The native request shares its rows and owners but always needs HTTPS.
 */
async function subscribe(client: Client, url: string, secret: string): Promise<string> {
  const { result, body: reply } = await stateless(client, "tools/call", {
    name: "t3_subscribe_webhook",
    arguments: { url, secret },
  });
  assert.ok(result && !result.isError, JSON.stringify(reply));

  return result.structuredContent.subscription.id;
}

/** A request outside any session. Events need the headers that name them; the rest also work without. */
const stateless = (client: Client, method: string, params: Json = {}, headers: Record<string, string> = {}) =>
  client.send(method, params, {
    headers: {
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      ...(method.startsWith("events/") && { "mcp-method": method, ...(params.name && { "mcp-name": params.name }) }),
      ...headers,
    },
  });

await check("events: sessionless requests next to sessions", async (launch) => {
  const fake = await FakeT3.start({ completionDelayMs: 5 });
  const hooks = await new Subscriber().start();
  try {
    const gateway = await launch({ t3: fake });
    const client = gateway.as();
    // Discovery works whatever version header comes with it, and names events in both known places.
    const { capabilities, ttlMs, supportedVersions, instructions } = await client.request("server/discover");
    assert.deepEqual(capabilities, {
      tools: {},
      resources: {},
      events: {},
      extensions: { "io.modelcontextprotocol/events": {} },
    });
    assert.equal(supportedVersions[0], "2026-07-28");
    assert.equal(ttlMs, 3_600_000);
    assert.match(instructions, /t3\.inbox_activity/);

    assert.ok((await stateless(client, "events/list")).result.events.some(({ name }: Json) => name === INBOX));
    assert.ok((await stateless(client, "tools/list")).result.tools.length > 40);
    assert.equal((await stateless(client, "resources/list")).result.resources.length, 1);

    const hidden = await stateless(client, "events/list", {}, { "x-disabled-capabilities": "t3" });
    assert.ok(hidden.error, "leaving out t3 leaves out its events");

    const session = gateway.as();
    await session.initialize();
    assert.equal((await session.send("server/discover")).error?.code, -32601, "a session has nothing to discover");
    assert.ok((await session.tools()).some(({ name }) => name === "t3_list_webhooks"));
    assert.ok(!(await session.ok("t3_thread_list")).isError);
    assert.ok(!(await session.ok("t3_thread_list", { settled: "all" })).isError);

    // Incomplete calls never reach T3.
    const callsBefore = fake.calls.length;
    for (const name of ["t3_thread_organize", "t3_thread_update", "link_pull_requests", "unlink_pull_requests"]) {
      const refused = await session.tool(name, { threadId: "fixture" });
      assert.match(text(refused), /^Input validation error: Invalid arguments for tool /, name);
    }
    assert.match(text(await session.tool("t3_thread_list", { settled: "other" })), /^Input validation error/);
    assert.match(text(await session.tool("t3_subscribe_webhook", { url: 1 })), /^Input validation error/);
    assert.equal(fake.calls.length, callsBefore);

    // A delivery follows the grant: unknown waits, inactive ends it.
    const { projectId } = fake.addProject({ title: "Synthetic" });
    const settle = (title: string) => {
      const { threadId } = fake.addThread({ projectId, title, status: "running" });
      fake.completeTurn(threadId, "Done");
    };
    gateway.issuer.active.set("grant-a", true);
    await until("the event streams", async () => {
      const health = (await (await fetch(`${gateway.origin}/healthz`)).json()) as Json;

      return health.t3EventsUpstreamConnected === 6;
    });
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const native = { name: INBOX, arguments: {}, delivery: { mode: "webhook", url: `${hooks.origin}/new`, secret } };
    assert.match(String((await stateless(client, "events/subscribe", native)).error?.message), /https/);

    const subscription = await subscribe(client, `${hooks.origin}/new`, secret);

    settle("First");
    const [delivery] = await until("a delivery", () => hooks.deliveries("/new").length > 0 && hooks.deliveries("/new"));
    const signed = signWebhook({
      webhookId: String(delivery.headers["webhook-id"]),
      timestampSec: Number(delivery.headers["webhook-timestamp"]),
      body: delivery.body,
      secret,
      subscriptionId: subscription,
    });
    assert.equal(delivery.headers["webhook-signature"], signed["Webhook-Signature"]);

    await until("the delivery's log line", () => gateway.logged("t3_webhook_delivered").length > 0);

    gateway.issuer.active.set("grant-a", false);
    const before = hooks.deliveries("/new").length;
    settle("Second");
    await delay(SETTLE_MS);
    assert.equal(hooks.deliveries("/new").length, before);
    assert.ok(!gateway.server.output().includes(secret));
  } finally {
    hooks.stop();
    await fake.stop();
  }
});

await check("events: requests whose headers do not name them", async (launch) => {
  const fake = await FakeT3.start();
  try {
    const gateway = await launch({ t3: fake });
    const client = gateway.as();
    const version = { "mcp-protocol-version": "2026-07-28" };
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    // Nothing listens there, so a subscription gets as far as calling it.
    const url = `https://127.0.0.1:${await freePort()}/synthetic`;
    const params = { name: INBOX, arguments: {}, delivery: { mode: "webhook", url, secret } };

    for (const [method, body] of [
      ["events/list", {}],
      ["events/subscribe", params],
      ["events/unsubscribe", params],
    ] as const) {
      const named = { "mcp-method": method, "mcp-name": INBOX };
      const expected = await client.send(method, body, { headers: { ...version, ...named } });
      assert.equal(expected.status, 200);

      const partial: Record<string, string>[] = [{}, { "mcp-method": method }, { "mcp-name": INBOX }];
      for (const left of partial) {
        const reply = await client.send(method, body, { headers: { ...version, ...left } });
        const outcome = ({ status, result, error }: typeof reply) => ({ status, result, error });
        assert.deepEqual(outcome(reply), outcome(expected), `${method} with ${JSON.stringify(left)}`);
      }
    }
    assert.match(
      String((await client.send("events/subscribe", params, { headers: version })).error?.message),
      /verification/i,
    );

    // A header that contradicts the body is refused, whatever the other one says.
    const contradictions: Record<string, string>[] = [
      { "mcp-method": "events/list" },
      { "mcp-method": "events/unsubscribe" },
      { "mcp-method": "tools/call" },
      { "mcp-name": "t3.thread_activity" },
      { "mcp-method": "events/subscribe", "mcp-name": "t3.thread_activity" },
    ];
    for (const wrong of contradictions) {
      const reply = await client.send("events/subscribe", params, { headers: { ...version, ...wrong } });
      assert.equal(reply.status, 400, JSON.stringify(wrong));
      assert.ok(reply.error, JSON.stringify(wrong));
    }

    // Nor does an event header let another call through, in a session or not.
    const session = gateway.as();
    await session.initialize();
    const { workspaceId } = await session.ok("open_workspace", { path: gateway.home.project });
    const ran = join(gateway.home.project, "ran");
    const other = { name: "bash", arguments: { workspaceId, command: `echo > ${ran}` } };
    for (const [as, headers] of [
      [client, version],
      [session, {}],
    ] as const) {
      const reply = await as.send("tools/call", other, { headers: { ...headers, "mcp-method": "events/subscribe" } });
      assert.equal(reply.status, 400);
      assert.equal(reply.error?.code, -32020);
      assert.ok(!existsSync(ran));
    }

    // Sign-in, the size limit and switched-off capabilities apply as ever.
    const status = async (as: Client, body: Json, headers = {}) =>
      (await as.send("events/subscribe", body, { headers: { ...version, ...headers } })).status;
    assert.equal(await status(new Client(gateway.origin), params), 401);
    assert.equal(await status(new Client(gateway.origin, "unknown"), params), 401);
    assert.equal(await status(client, { ...params, padding: "x".repeat(5 * 1024 * 1024) }), 413);
    assert.equal(await status(client, params, { "x-disabled-capabilities": "t3" }), 400);

    // The log tells which headers came and what happened, and nothing else of the request.
    const lines = gateway.logged("mcp_events_request");
    const seen = lines.map(({ method, methodHeader, nameHeader, status, errorCode }) =>
      [method, methodHeader, nameHeader, status, errorCode ?? "ok"].join(" "),
    );
    for (const line of ["events/list false false 200 ok", "events/unsubscribe true false 200 ok"]) {
      assert.ok(seen.includes(line), `${line} in\n${seen.join("\n")}`);
    }
    assert.ok(
      seen.some((line) => /^events\/subscribe false false 200 -\d+$/.test(line)),
      seen.join("\n"),
    );

    const output = gateway.server.output();
    assert.ok(!output.includes(secret) && !output.includes("/synthetic"));
  } finally {
    await fake.stop();
  }
});

await check("old grants: refresh, renewal, revocation, and never a word to the new issuer", async (launch) => {
  const fake = await FakeT3.start({ completionDelayMs: 5 });
  const hooks = await new Subscriber().start();
  const save = ({ origin, home }: Fixture, name: string, clientId: string, chainId?: string) => {
    const store = new SqliteOAuthStateStore(home.state);
    const resource = new URL(`${origin}/mcp`);
    const token = { clientId, scopes: ["devspace"], expiresAt: now() + 3600, resource, chainId };
    store.saveToken({ ...token, tokenHash: sha256(`${name}-access`), tokenType: "access" });
    store.saveToken({ ...token, tokenHash: sha256(`${name}-refresh`), tokenType: "refresh" });
    store.close();
  };
  try {
    const gateway = await launch({
      t3: fake,
      prepare: (fixture) => {
        const store = new SqliteOAuthStateStore(fixture.home.state);
        for (const client_id of ["saved", "older"]) {
          store.saveClient({
            client_id,
            redirect_uris: ["https://client.example/callback"],
            token_endpoint_auth_method: "none",
          } as never);
        }
        store.close();
        save(fixture, "chained", "saved", "chain-1");
        save(fixture, "unchained", "older");
      },
    });
    const { origin } = gateway;
    const refresh = async (token: string, client = "saved") => {
      const form = { grant_type: "refresh_token", client_id: client, refresh_token: token };
      const response = await fetch(`${origin}/token`, { method: "POST", body: new URLSearchParams(form) });

      return { status: response.status, ...((await response.json()) as Json) } as Json;
    };

    // Both discovery documents, and a client that follows the 401.
    const old = new Client(origin, "chained-access");
    await old.initialize();
    gateway.oauth((store) =>
      store.saveToken({
        tokenHash: sha256("expired-access"),
        tokenType: "access",
        clientId: "saved",
        scopes: ["devspace"],
        expiresAt: now() - 60,
        resource: new URL(`${origin}/mcp`),
        chainId: "chain-1",
      }),
    );
    const expired = await new Client(origin, "expired-access").send("tools/list");
    assert.equal(expired.status, 401);

    const pointer = /resource_metadata="([^"]+)"/.exec(String(expired.headers.get("www-authenticate")))?.[1];
    assert.equal(pointer, `${origin}/.well-known/oauth-protected-resource/mcp?issuer=devspace`);

    const servers = async (url: string) => ((await (await fetch(url)).json()) as Json).authorization_servers;
    assert.deepEqual(await servers(pointer), [`${origin}/`]);
    assert.deepEqual(await servers(pointer.split("?")[0]), [gateway.issuer.origin]);

    const local = (await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()) as Json;
    assert.equal(local.token_endpoint, `${origin}/token`);

    // The old chain keeps its subscription through a refresh.
    await until("the event streams", async () => {
      const health = (await (await fetch(`${origin}/healthz`)).json()) as Json;

      return health.t3EventsUpstreamConnected === 6;
    });
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const hook = `${hooks.origin}/old`;
    const subscription = await subscribe(new Client(origin, "chained-access"), hook, secret);

    const rotated = await refresh("chained-refresh");
    assert.equal(rotated.status, 200, JSON.stringify(rotated));
    assert.equal((await refresh("chained-refresh")).status, 400, "a spent token stays spent");

    const renewed = new Client(origin, rotated.access_token);
    renewed.session = old.session;
    assert.ok((await renewed.tools()).length > 0, "the same grant keeps its session");

    renewed.session = undefined;
    assert.equal(await subscribe(renewed, hook, secret), subscription, "a renewal keeps its subscription");

    // A new grant with the same callback owns a row of its own.
    gateway.issuer.active.set("grant-a", true);
    const claim = await subscribe(gateway.as(), hook, secret);
    assert.notEqual(claim, subscription);

    const removal = { name: "t3_unsubscribe_webhook", arguments: { url: hook } };
    const removed = (await stateless(gateway.as(), "tools/call", removal)).result.structuredContent;
    assert.deepEqual(removed.ids, [claim]);

    const { projectId } = fake.addProject({ title: "Synthetic" });
    const settle = (title: string) => {
      const { threadId } = fake.addThread({ projectId, title, status: "running" });
      fake.completeTurn(threadId, "Done");
    };
    settle("First");
    await until("a delivery to the old client", () => hooks.deliveries("/old").length > 0);

    const unchained = await refresh("unchained-refresh", "older");
    assert.equal(unchained.status, 200, JSON.stringify(unchained));
    assert.equal((await new Client(origin, unchained.access_token).send("tools/list")).status, 400);

    const revoked = await fetch(`${origin}/revoke`, {
      method: "POST",
      body: new URLSearchParams({ client_id: "saved", token: rotated.refresh_token }),
    });
    assert.equal(revoked.status, 200);

    const count = hooks.deliveries("/old").length;
    settle("Second");
    await delay(SETTLE_MS);
    assert.equal(hooks.deliveries("/old").length, count, "revocation stops delivery");
    assert.equal((await renewed.send("tools/list")).status, 401);

    const plain = await new Client(origin, rotated.access_token).send("tools/list");
    assert.doesNotMatch(String(plain.headers.get("www-authenticate")), /issuer=devspace/);
    assert.deepEqual(
      [...new Set(gateway.issuer.checked)].filter((id) => id !== "grant-a"),
      [],
    );

    const output = gateway.server.output();
    for (const hidden of [secret, STATUS_SECRET, rotated.refresh_token, rotated.access_token, "chained-refresh"])
      assert.ok(!output.includes(hidden), "no credential reaches the log");
  } finally {
    hooks.stop();
    await fake.stop();
  }
});

await check("tools: commands may open as many files as under Node.js", async (launch) => {
  const print = 'process.stdout.write(require("node:child_process").execSync("ulimit -n"))';
  const expected = execFileSync("/bin/sh", [...AS_SERVICE, process.execPath, "-e", print], { encoding: "utf8" }).trim();
  assert.notEqual(expected, "256");

  const node = await NodeProcess.start();
  try {
    const gateway = await launch({
      // Lets this case run on a build without the workspace card.
      env: { ...node.env, DEVSPACE_WIDGETS: "off" },
      machines: (home) => [home.localMachine(), node.machine],
    });
    const client = gateway.as();
    await client.initialize();
    const limitOn = async (machine: string, path: string) => {
      const { workspaceId } = await client.ok("open_workspace", { path, machine });

      return text(await client.tool("bash", { workspaceId, command: "ulimit -n" })).trim();
    };

    assert.equal(await limitOn("local", gateway.home.project), expected, "the gateway's own commands");
    assert.equal(await limitOn("box", node.home.project), expected, "a node's commands");
  } finally {
    await node.remove();
  }
});

// --- Stopping --------------------------------------------------------------------------------------

// Root may read any process, so this needs an ordinary user, as in CI.
if (process.platform === "linux" && process.getuid?.() !== 0) {
  await check("linux: the environment is private, even without a local machine", async (launch) => {
    const url = `http://127.0.0.1:${await freePort()}`;
    const box = {
      id: "box",
      displayName: "Box",
      aliases: [],
      kind: "remote",
      canonical: true,
      url,
      nodeTokenEnv: "BOX_TOKEN",
    };
    const gateway = await launch({ env: { BOX_TOKEN: "synthetic-box-token" }, machines: () => [box] });

    assert.throws(() => readFileSync(`/proc/${gateway.server.child.pid}/environ`), { code: "EACCES" });
  });
}

await check("stopping: running calls finish and streams end", async (launch) => {
  const gateway = await launch();
  const client = gateway.as();
  await client.initialize();
  const { workspaceId } = await client.ok("open_workspace", { path: gateway.home.project });
  const stream = await client.fetch(undefined, {}, "GET");
  const slow = client.tool("bash", { workspaceId, command: "touch started; sleep 1; echo finished" });
  await until("the command", () => existsSync(join(gateway.home.project, "started")));

  const began = Date.now();
  const stopped = gateway.server.stop();
  assert.match(text(await slow), /finished/);

  await stream.text().catch(() => undefined);
  assert.equal(await stopped, 0);
  assert.ok(Date.now() - began < 5_000);

  const socket = connect(Number(new URL(gateway.origin).port), "127.0.0.1");
  await assert.rejects(once(socket, "connect"));
});

await check("stopping: a call that takes too long is cancelled", async (launch) => {
  const fake = await FakeT3.start();
  try {
    const gateway = await launch({ t3: fake });
    const { home, server } = gateway;
    const client = gateway.as();
    await client.initialize();
    const { workspaceId } = await client.ok("open_workspace", { path: home.project });
    const stream = await client.fetch(undefined, {}, "GET");
    const inSession = client.tool("bash", { workspaceId, command: longCommand("one"), timeout: 90 });
    const withoutSession = gateway
      .as()
      .request(
        "tools/call",
        { name: "bash", arguments: { workspaceId, command: longCommand("two"), timeout: 90 } },
        { headers: { "mcp-protocol-version": "2026-07-28" } },
      );
    const commands = [await commandIn(home, "one"), await commandIn(home, "two")];

    const began = Date.now();
    const stopped = server.stop();
    const replies = await Promise.all([inSession, withoutSession]);
    for (const reply of replies) assert.match(text(reply), /Command aborted/);

    await stream.text().catch(() => undefined);
    assert.equal(await stopped, 0);
    assert.ok(Date.now() - began < 7_000);

    for (const pid of commands) assert.ok(!isRunning(pid));

    // SQLite removes these when the last connection closes.
    for (const folder of ["gateway", "executor"])
      assert.ok(!existsSync(join(home.path, folder, "devspace.sqlite-wal")), folder);
  } finally {
    await fake.stop();
  }
});

await check("stopping: a remote command ends with the gateway", async (launch) => {
  const node = await NodeProcess.start();
  try {
    const gateway = await launch({
      env: node.env,
      machines: (home) => [home.localMachine(), node.machine],
    });
    const client = gateway.as();
    await client.initialize();
    const { workspaceId } = await client.ok("open_workspace", { path: node.home.project, machine: "box" });
    const slow = client.tool("bash", { workspaceId, command: longCommand("one"), timeout: 90 });
    const pid = await commandIn(node.home, "one");

    const stopped = gateway.server.stop();
    assert.equal((await slow).isError, true);
    assert.equal(await stopped, 0);

    await until("the remote command's end", () => !isRunning(pid));
  } finally {
    await node.remove();
  }
});

await check("stopping: a node waits for no caller", async () => {
  const node = await NodeProcess.start();
  const stalled = connect(node.port, "127.0.0.1");
  try {
    const opened = await (await node.call("open", "open_workspace", { path: node.home.project })).json();
    const { workspaceId } = opened.result.structuredContent;

    // One caller is gone, and another never finishes its request.
    const caller = new AbortController();
    const args = { workspaceId, command: longCommand("one"), timeout: 90 };
    const abandoned = node.call("slow", "run_shell", args, caller.signal).catch(() => undefined);
    const pid = await commandIn(node.home, "one");
    caller.abort();
    await abandoned;
    stalled.on("error", () => undefined);
    stalled.write(
      "POST /internal/v1/call HTTP/1.1\r\nhost: node\r\ncontent-type: application/json\r\n" +
        `x-devspace-node-token: ${node.env.BOX_TOKEN}\r\ncontent-length: 100\r\n\r\n{`,
    );
    await delay(100);

    assert.equal(await node.stop(), 0);
    assert.ok(!isRunning(pid));
  } finally {
    stalled.destroy();
    await node.remove();
  }
});

/** A command that would run for a minute, and writes its process ID to `name`. */
function longCommand(name: string): string {
  return `echo $$ > ${name}.tmp; mv ${name}.tmp ${name}; sleep 60`;
}

function commandIn(home: Home, name: string): Promise<number> {
  const file = join(home.project, name);

  return until("the command", () => existsSync(file) && Number(readFileSync(file, "utf8")));
}

console.log(failures ? `${failures} failed` : "every check passed");
process.exit(failures ? 1 : 0);
