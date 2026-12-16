// The unmodified TypeScript server and the Rust events runtime take turns on one state directory,
// with synthetic credentials: an upgrade, a rollback, and an upgrade again.
//
// Run from the repository root with: bun run tsx scripts/rust-events/check.ts
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingHttpHeaders, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { DEFAULT_T3_EVENTS_CONFIG, loadConfig } from "../../src/config.js";
import { SqliteOAuthStateStore } from "../../src/oauth-store.js";
import { createServer } from "../../src/server.js";
import { StaticKeyStore } from "../../src/static-key-provider.js";
import { signWebhook } from "../../src/t3-events/webhooks.js";
import { FakeT3 } from "../../src/testing/fake-t3.js";
import { captureConsole, waitFor } from "../../src/testing/t3-checks.js";

type Json = Record<string, unknown>;
type Row = Json & { id: string; url: string; expires_at_ms: number | null };
type Reply = { result?: Json; error?: { code: number; message: string }; failure?: string };
type Owner = { chain: string } | { key: string } | { grant: string };

const STATUS_SECRET = "synthetic-status-secret";
const INBOX = "t3.inbox_activity";
const THREAD = "t3.thread_activity";
const HOUR_MS = 3_600_000;
/** Longer than any coalescing window or retry, so a delivery that has not arrived never will. */
const SETTLE_MS = 900;
const QUIET = { quietWindowMs: 100, maxCoalesceMs: 400 };
/** Upstream cursors are absent: every reconnect moves them to T3's current position. */
const KEPT_TABLES = [
  "api_keys",
  "oauth_clients",
  "oauth_tokens",
  "t3_inbox_cursors",
  "t3_recent_events",
  "t3_webhooks",
];

const secret = () => `whsec_${randomBytes(32).toString("base64")}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const cleanups: Array<() => Promise<unknown> | void> = [];
const logs = captureConsole();
const progress = (message: string) => process.stdout.write(`ok - ${message}\n`);

async function listen(listener?: RequestListener) {
  const server = createHttpServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// --- The subscriber ------------------------------------------------------------------------------

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  json: Json;
}
let received: Received[] = [];

async function readBody(request: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);

  return Buffer.concat(chunks).toString("utf8");
}

const hooks = await listen(async (request, response) => {
  const body = await readBody(request);
  const json = JSON.parse(body) as Json;
  received.push({ path: request.url ?? "", headers: request.headers, body, json });
  response.end(JSON.stringify({ challenge: json.challenge }));
});
const hookUrl = (path: string) => `${hooks.origin}${path}`;
const challenges = (path: string) =>
  received.filter((entry) => entry.path === path && entry.json.type === "verification");

/** Runs `wake`, lets it settle, and checks which paths got exactly one delivery, and no others. */
async function delivers(wake: () => unknown, expected: Record<string, { id: string; secret: string }>) {
  received = [];
  await wake();
  await waitFor(`deliveries to ${Object.keys(expected).join(", ") || "nobody"}`, () =>
    Object.keys(expected).every((path) => received.some((entry) => entry.path === path)),
  );
  await delay(SETTLE_MS);

  assert.deepEqual(received.map(({ path }) => path).sort(), Object.keys(expected).sort());

  for (const { path, headers, body } of received) {
    const { id } = expected[path];
    const signed = signWebhook({
      webhookId: String(headers["webhook-id"]),
      timestampSec: Number(headers["webhook-timestamp"]),
      body,
      secret: expected[path].secret,
      subscriptionId: id,
    });
    assert.equal(headers["x-mcp-subscription-id"], id, path);
    assert.equal(headers["webhook-signature"], signed["Webhook-Signature"], path);
  }
}

// --- The issuer of the new grants ----------------------------------------------------------------

/** Missing grants are an outage, not an answer. */
const grants = new Map<string, boolean>();
const statusRequests: string[] = [];
const issuer = await listen(async (request, response) => {
  const form = new URLSearchParams(await readBody(request));
  assert.equal(request.headers.authorization, `Bearer ${STATUS_SECRET}`);

  statusRequests.push(String(form.get("grant_id")));
  const active = grants.get(String(form.get("grant_id")));
  if (active === undefined) response.writeHead(503).end();
  else response.end(JSON.stringify({ active }));
});

// --- One state directory with synthetic credentials ----------------------------------------------

const stateDir = await mkdtemp(join(tmpdir(), "devspace-rust-events-"));
cleanups.push(() => rm(stateDir, { recursive: true, force: true }));
const fake = await FakeT3.start({ completionDelayMs: 5 });
cleanups.push(() => fake.stop());
const { projectId } = fake.addProject({ title: "Synthetic" });
const { threadId: watched } = fake.addThread({ projectId, title: "Watched", status: "running" });
const t3 = { enabled: true, cliPath: fake.cliPath, runtimeFile: fake.runtimeFile };

let titles = 0;
function settleThread(): void {
  const { threadId } = fake.addThread({ projectId, title: `Work ${++titles}`, status: "running" });
  fake.completeTurn(threadId, "Done");
}

const db = new Database(join(stateDir, "devspace.sqlite"));
cleanups.push(() => void db.close());
const rows = (table = "t3_webhooks") => db.prepare(`select * from ${table} order by 1, 2`).all() as Row[];
const row = (id: string, table?: string) => rows(table).find((candidate) => candidate.id === id);
const schema = () =>
  db.prepare("select name, sql from sqlite_master where tbl_name <> 't3_grant_webhooks' order by name").all() as Json[];

function saveChain(chainId: string, resource: string): string {
  const oauth = new SqliteOAuthStateStore(stateDir);
  const access = `access-${randomBytes(16).toString("hex")}`;
  const expiresAt = Math.floor(Date.now() / 1000) + 86_400;
  const token = { clientId: "synthetic-client", scopes: ["devspace"], expiresAt, resource: new URL(resource), chainId };
  oauth.saveToken({ ...token, tokenHash: sha256(access), tokenType: "access" });
  oauth.saveToken({ ...token, tokenHash: sha256(`refresh-${chainId}`), tokenType: "refresh" });
  oauth.close();

  return access;
}

/** Revokes from outside the serving process, as the CLI does. */
function revokeChain(chainId: string): void {
  const oauth = new SqliteOAuthStateStore(stateDir);
  assert.equal(oauth.revokeChain(chainId, new Date().toISOString()), true);

  oauth.close();
}

// --- The TypeScript server -----------------------------------------------------------------------

const devspace = await listen();

async function startTypeScript() {
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(stateDir, "config"),
    DEVSPACE_STATE_DIR: stateDir,
    DEVSPACE_PUBLIC_BASE_URL: devspace.origin,
    DEVSPACE_ALLOWED_ROOTS: stateDir,
    DEVSPACE_OAUTH_OWNER_TOKEN: "synthetic-owner-token-that-is-long-enough",
  });
  const running = createServer(
    { ...config, t3: { ...t3, events: { ...DEFAULT_T3_EVENTS_CONFIG, enabled: true, ...QUIET } } },
    { t3Events: { allowLoopbackForTests: true, retryDelaysMs: [50, 50, 50] } },
  );
  devspace.server.removeAllListeners("request");
  devspace.server.on("request", running.app);
  await waitFor("six TypeScript streams", async () => (await health()).t3EventsUpstreamConnected === 6);

  async function health(): Promise<Json> {
    return (await (await fetch(`${devspace.origin}/healthz`)).json()) as Json;
  }

  return {
    health,
    close: () => running.close?.(),
    async rpc(token: string, method: string, params: Json): Promise<Reply> {
      const response = await fetch(`${devspace.origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          "mcp-name": String(params.name),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });

      return (await response.json()) as Reply;
    },
  };
}

// --- The Rust runtime ----------------------------------------------------------------------------

const harness = execFileSync(
  "cargo",
  ["build", "--locked", "-p", "devspace-events", "--example", "events-harness", "--message-format=json"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((item) => item.target?.name === "events-harness" && item.executable)?.executable;
assert.ok(harness, "cargo built the harness");

const rustOutput: string[] = [];

async function startRust() {
  const child = spawn(harness, { env: { PATH: process.env.PATH, HOME: fake.home } });
  const exit = once(child, "close");
  const replies = new Map<number, (reply: Reply) => void>();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => (ready = resolve));
  child.stderr.setEncoding("utf8").on("data", (chunk) => rustOutput.push(chunk));
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, ...reply } = JSON.parse(line) as Reply & { id?: number };
    if (id === undefined) return ready();

    replies.get(id)?.(reply);
  });
  const setup = {
    stateDir,
    home: fake.home,
    t3,
    events: { enabled: true, ...QUIET },
    issuer: issuer.origin,
    statusSecret: STATUS_SECRET,
  };
  child.stdin.write(`${JSON.stringify(setup)}\n`);
  await Promise.race([started, exit.then(() => assert.fail(`The harness exited: ${rustOutput.join("")}`))]);

  let nextId = 0;
  const send = async (op: string, params: Json = {}): Promise<Reply> => {
    const id = ++nextId;
    const reply = new Promise<Reply>((resolve) => replies.set(id, resolve));
    child.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`);
    const answered = await reply;
    assert.equal(answered.failure, undefined);

    return answered;
  };
  await waitFor("six Rust streams", async () => (await send("health")).result?.t3EventsUpstreamConnected === 6);

  return {
    send,
    async tool(owner: Owner, name: string, args: Json = {}): Promise<Json> {
      const { result } = await send("tool", { owner, name, arguments: args });
      assert.ok(result && !result.isError, JSON.stringify(result));

      return result.structuredContent as Json;
    },
    /** As a crash or power loss would end it. */
    async kill() {
      child.kill("SIGKILL");
      await exit;
    },
    async close() {
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0, rustOutput.join(""));
    },
  };
}

function resumedWithoutGap(mark: number): void {
  const openings = fake.events.openings.slice(mark);
  assert.equal(openings.length, 6);
  assert.ok(openings.every(({ cursor, truncated }) => cursor !== null && !truncated));
}

// -------------------------------------------------------------------------------------------------

async function run(): Promise<void> {
  const resource = `${devspace.origin}/mcp`;
  const tokens = { live: saveChain("live", resource), revoked: saveChain("revoked", resource) };
  const keys = new StaticKeyStore(stateDir);
  const key = keys.mint(resource, "owner", { scopes: ["devspace"] });

  // --- The TypeScript server creates every row, over its real /mcp. -------------------------------
  let typescript = await startTypeScript();
  const subscriptions: Record<string, { id: string; secret: string; name: string }> = {};
  const subscribe = async (path: string, token: string, name = INBOX, args: Json = {}, ttlMs = 5 * HOUR_MS) => {
    const signing = secret();
    const params = { name, arguments: args, delivery: { mode: "webhook", url: hookUrl(path), secret: signing }, ttlMs };
    const { result, error } = await typescript.rpc(token, "events/subscribe", params);
    assert.ok(result, JSON.stringify(error));

    subscriptions[path] = { id: String(result.id), secret: signing, name };

    return subscriptions[path];
  };
  // Four native subscriptions of one chain, each with its own expiry.
  await subscribe("/live/a", tokens.live, INBOX, {}, 5 * HOUR_MS);
  await subscribe("/live/b", tokens.live, INBOX, { projectIds: [projectId] }, 6 * HOUR_MS);
  await subscribe("/live/c", tokens.live, THREAD, { threadIds: [watched] }, 7 * HOUR_MS);
  await subscribe("/live/d", tokens.live, INBOX, {}, 8 * HOUR_MS);
  await subscribe("/revoked", tokens.revoked);
  await subscribe("/key", key.rawKey);
  const pick = (...paths: string[]) => Object.fromEntries(paths.map((path) => [path, subscriptions[path]]));

  await delivers(settleThread, pick("/live/a", "/live/b", "/live/d", "/revoked", "/key"));
  await typescript.close();
  const original = { schema: schema(), tables: KEPT_TABLES.map((table) => rows(table)) };
  assert.equal(rows().length, 6);

  progress("TypeScript: six native subscriptions written over /mcp");

  // --- Upgrade: the same rows, resumed and delivered once. ----------------------------------------
  let mark = fake.events.openings.length;
  let rust = await startRust();
  resumedWithoutGap(mark);
  assert.deepEqual(schema(), original.schema, "no existing table, index or column changed");
  assert.deepEqual(
    KEPT_TABLES.map((table) => rows(table)),
    original.tables,
    "opening changed no row",
  );

  await delivers(settleThread, pick("/live/a", "/live/b", "/live/d", "/revoked", "/key"));
  await delivers(() => fake.addQuestion(watched, { question: "Go?", options: ["Yes"] }), {
    ...pick("/live/a", "/live/b", "/live/c", "/live/d", "/revoked", "/key"),
  });
  progress("upgrade: rows and schema untouched, streams resumed, each subscription delivered once");

  // --- The client renews in place. ----------------------------------------------------------------
  const live = { chain: "live" };
  const renewInRust = async (path: string, owner: Owner, args: Json = {}) => {
    const { id, name } = subscriptions[path];
    const before = row(id)!;
    const signing = secret();
    received = [];
    const { result, error } = await rust.send("subscribe", {
      owner,
      name,
      url: hookUrl(path),
      secret: signing,
      arguments: args,
    });
    assert.ok(result, JSON.stringify(error));
    assert.equal(result.id, id, "the client keeps its subscription id");
    assert.deepEqual(
      challenges(path).map(({ headers }) => headers["x-mcp-subscription-id"]),
      [id],
    );

    const after = row(id)!;
    assert.deepEqual(after, {
      ...before,
      secret: signing,
      expires_at_ms: after.expires_at_ms,
      updated_at_ms: after.updated_at_ms,
    });
    assert.ok(Number(after.expires_at_ms) > Number(before.expires_at_ms));

    subscriptions[path].secret = signing;
  };
  await renewInRust("/live/a", live);
  await renewInRust("/live/c", live, { threadIds: [watched] });
  assert.equal(rows().length, 6);

  progress("upgrade: a TypeScript row renews in place under its own chain");

  // --- Another authorization never takes a row over, whatever its callback. -----------------------
  grants.set("sky", true);
  const beforeSky = rows();
  const sky = { grant: "sky" };
  const skySecret = secret();
  const granted = await rust.send("subscribe", { owner: sky, name: INBOX, url: hookUrl("/live/a"), secret: skySecret });
  const skyId = String(granted.result?.id);
  assert.notEqual(skyId, subscriptions["/live/a"].id);
  assert.deepEqual(rows(), beforeSky, "a new grant leaves every earlier row alone");
  assert.equal(row(skyId, "t3_grant_webhooks")?.grant_id, "sky");

  const params = { owner: sky, name: INBOX, url: hookUrl("/live/a") };
  assert.deepEqual((await rust.send("unsubscribe", params)).result, {});
  assert.deepEqual(rows(), beforeSky, "and cannot remove them");
  assert.deepEqual(rows("t3_grant_webhooks"), []);

  progress("upgrade: a new grant with the same callback neither adopts nor removes the old row");

  const skyHook = { id: "", secret: skySecret };
  const own = await rust.send("subscribe", { owner: sky, name: INBOX, url: hookUrl("/sky"), secret: skySecret });
  skyHook.id = String(own.result?.id);

  // --- Unsubscribe and revoke, once by the CLI and once through the gateway. ----------------------
  const unsubscribed = { owner: live, name: INBOX, url: hookUrl("/live/d") };
  assert.deepEqual((await rust.send("unsubscribe", unsubscribed)).result, {});

  revokeChain("revoked");
  await delivers(settleThread, { ...pick("/live/a", "/live/b", "/key"), "/sky": skyHook });
  assert.equal(row(subscriptions["/revoked"].id), undefined);
  assert.equal(row(subscriptions["/live/d"].id), undefined);

  // An outage keeps the subscription, sends nothing, and delivers once when it ends.
  grants.delete("sky");
  await delivers(settleThread, pick("/live/a", "/live/b", "/key"));
  assert.ok(row(skyHook.id, "t3_grant_webhooks"));

  await delivers(() => grants.set("sky", true), { "/sky": skyHook });
  progress("upgrade: unsubscribe and revocation stop delivery; an issuer outage only delays it");

  assert.ok(statusRequests.length > 0);
  assert.deepEqual([...new Set(statusRequests)], ["sky"], "no earlier credential reached the new issuer");

  await rust.close();
  const upgraded = rows("t3_grant_webhooks");

  // --- Rollback: the TypeScript server reopens the same directory. --------------------------------
  settleThread(); // While neither server runs.
  mark = fake.events.openings.length;
  await delivers(
    async () => {
      typescript = await startTypeScript();
    },
    pick("/live/a", "/live/b", "/key"),
  );
  resumedWithoutGap(mark);
  assert.equal((await typescript.health()).t3EventsActiveSubscriptions, 4);

  await delivers(settleThread, pick("/live/a", "/live/b", "/key"));
  assert.deepEqual(rows("t3_grant_webhooks"), upgraded, "the new grant's rows wait untouched");

  progress("rollback: no dead subscription returns, the missed wake arrives once, new rows wait");

  const { id: keptId } = subscriptions["/live/a"];
  const rustExpiry = Number(row(keptId)?.expires_at_ms);
  await subscribe("/live/a", tokens.live, INBOX, {}, 48 * HOUR_MS);
  assert.equal(subscriptions["/live/a"].id, keptId);
  assert.ok(Number(row(keptId)?.expires_at_ms) > rustExpiry);

  await delivers(settleThread, pick("/live/a", "/live/b", "/key"));
  await typescript.close();
  progress("rollback: a row Rust renewed renews in place in TypeScript");

  // --- Upgrade again. ------------------------------------------------------------------------------
  mark = fake.events.openings.length;
  rust = await startRust();
  resumedWithoutGap(mark);
  await delivers(settleThread, { ...pick("/live/a", "/live/b", "/key"), "/sky": skyHook });
  await renewInRust("/live/b", live, { projectIds: [projectId] });

  // --- An outage, a crash, a rollback and an upgrade, all before the issuer answers. --------------
  const held: Record<string, { id: string; secret: string }> = {};
  for (const grant of ["kept", "ended", "left", "expired"]) {
    const signing = secret();
    grants.set(grant, true);
    const url = hookUrl(`/${grant}`);
    const { result } = await rust.send("subscribe", { owner: { grant }, name: INBOX, url, secret: signing });
    held[grant] = { id: String(result?.id), secret: signing };
    grants.delete(grant);
  }
  const wake = (grant: string) => row(held[grant].id, "t3_grant_webhooks")?.held_wake;
  await delivers(settleThread, { ...pick("/live/a", "/live/b", "/key"), "/sky": skyHook });
  await waitFor("four held wakes", () => Object.keys(held).every((grant) => wake(grant)));
  const left = { owner: { grant: "left" }, name: INBOX, url: hookUrl("/left") };
  assert.deepEqual((await rust.send("unsubscribe", left)).result, {});

  await rust.kill();
  db.prepare("update t3_grant_webhooks set expires_at_ms = 1 where id = ?").run(held.expired.id);
  const crashed = rows("t3_grant_webhooks");
  await delivers(async () => {
    typescript = await startTypeScript();
  }, {});
  await typescript.close();
  assert.deepEqual(rows("t3_grant_webhooks"), crashed, "TypeScript leaves held wakes alone");

  grants.set("ended", false);
  await delivers(async () => {
    rust = await startRust();
  }, {});
  assert.ok(wake("kept"), "still held while the issuer does not answer");

  for (const grant of ["ended", "left", "expired"]) {
    assert.equal(row(held[grant].id, "t3_grant_webhooks"), undefined, grant);

    grants.set(grant, true);
  }
  await delivers(() => grants.set("kept", true), { "/kept": held.kept });
  assert.equal(wake("kept"), null);

  await rust.close();
  await delivers(async () => {
    rust = await startRust();
  }, {});
  progress("a wake held by an outage survives a crash and a rollback, arrives once, and ends with its access");

  const kept = { owner: { grant: "kept" }, name: INBOX, url: hookUrl("/kept") };
  assert.deepEqual((await rust.send("unsubscribe", kept)).result, {});

  grants.set("sky", false);
  assert.equal((await rust.send("cancelChain", { chain: "live" })).result as unknown, 3);

  await delivers(settleThread, pick("/key"));
  assert.deepEqual(rows("t3_grant_webhooks"), []);
  assert.deepEqual(
    rows().map(({ id }) => id),
    [subscriptions["/key"].id],
  );

  const listed = await rust.tool({ key: key.keyId }, "t3_list_webhooks");
  assert.equal((listed.webhooks as Json[]).length, 1);

  await rust.close();
  progress("upgrade again: new grants resume, renewals continue, revoked owners are removed");

  const output = [...rustOutput, ...logs.lines].join("\n");
  const secrets = Object.values(subscriptions).map((subscription) => subscription.secret);
  for (const hidden of [...secrets, ...Object.values(tokens), key.rawKey, skySecret, STATUS_SECRET]) {
    assert.ok(!output.includes(hidden), "no credential reaches an output");
  }
}

let failure: unknown;
try {
  await run();
} catch (error) {
  failure = error;
}
for (const cleanup of cleanups.reverse()) await cleanup();
logs.restore();
if (failure) {
  console.error(failure, rustOutput.join(""));
  process.exit(1);
}
progress("every check passed");
process.exit(0);
