import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inboxProjectScope, principalFromAuth, principalLiveness } from "./t3-events/principal.js";
import { T3EventStore, type T3Milestone, type T3Webhook, type T3WebhookInput } from "./t3-events/store.js";
import { WebhookUrlError, type WebhookUrlPolicy } from "./t3-events/url.js";
import {
  postWebhook,
  sendVerificationEcho,
  signWebhook,
  T3WebhookDispatcher,
  webhookSecretProblem,
  type DispatcherClock,
} from "./t3-events/webhooks.js";

const WHSEC = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const HEX_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LOOPBACK: WebhookUrlPolicy = { publicBaseUrl: "https://devspace.example.com", allowLoopbackForTests: true };

// --- signWebhook: Watercooler v2's golden vectors ----------------------------------------------

const golden = {
  webhookId: "evt_1",
  timestampSec: 1700000000,
  body: '{"eventId":"evt_1","name":"watercooler.inbox_activity"}',
  subscriptionId: "sub_1",
};
assert.deepEqual(signWebhook({ ...golden, secret: WHSEC }), {
  "Webhook-Id": "evt_1",
  "Webhook-Timestamp": "1700000000",
  "X-MCP-Subscription-Id": "sub_1",
  "Webhook-Signature": "v1,NXrISqY3OmwnmKCJLexOJKGbZwYtnPeGiizphH61lRw=",
});
assert.deepEqual(signWebhook({ ...golden, secret: HEX_SECRET }), {
  "Webhook-Id": "evt_1",
  "Webhook-Timestamp": "1700000000",
  "X-MCP-Subscription-Id": "sub_1",
  "Stripe-Signature": "t=1700000000,v1=cec2757e0aa904089607bda3c97dce8b51adf379d79cf55145a4affb83d9d22d",
});

// --- principals ----------------------------------------------------------------------------------

const auth = (clientId: string, extra?: Record<string, unknown>) => ({ token: "t", clientId, scopes: [], extra });
assert.deepEqual(principalFromAuth(auth("static-key:k1", { authMethod: "static-key" })), {
  kind: "static-key",
  key: "key:k1",
  keyId: "k1",
});
assert.deepEqual(principalFromAuth(auth("https://chatgpt.com/oauth/client.json", { chainId: "c1" })), {
  kind: "oauth-chain",
  key: "oauth:c1",
  oauthChainId: "c1",
});
assert.deepEqual(principalFromAuth(auth("legacy")), { kind: "oauth-client", key: "client:legacy" });
assert.deepEqual(principalFromAuth(auth("static-key:k1")), { kind: "oauth-client", key: "client:static-key:k1" });
assert.equal(principalFromAuth(undefined), undefined);

const nowMs = 1_800_000_000_000;
const live = principalLiveness({
  oauth: { hasActiveRefreshChain: (chainId, nowSeconds) => chainId === "live" && nowSeconds === nowMs / 1000 },
  staticKeys: {
    findById: (keyId) =>
      keyId === "missing"
        ? undefined
        : {
            keyId,
            keyHash: "",
            subject: "",
            scopes: [],
            resource: "",
            createdAt: 0,
            expiresAt: keyId === "old" ? 1 : 2e9,
          },
  },
});
const row = (principalKey: string, oauthChainId?: string) =>
  ({ principalKey, ...(oauthChainId ? { oauthChainId } : {}) }) as T3Webhook;
assert.deepEqual(
  [
    live(row("oauth:live", "live"), nowMs),
    live(row("oauth:dead", "dead"), nowMs),
    live(row("key:k1"), nowMs),
    live(row("key:old"), nowMs),
    live(row("key:missing"), nowMs),
    live(row("client:legacy"), nowMs),
  ],
  [true, false, true, false, false, false],
);

// --- secrets -------------------------------------------------------------------------------------

assert.equal(webhookSecretProblem(WHSEC, false), undefined);
assert.equal(webhookSecretProblem(HEX_SECRET, true), undefined);
assert.match(webhookSecretProblem(HEX_SECRET, false) ?? "", /whsec_/);
assert.match(webhookSecretProblem("whsec_MDEy", true) ?? "", /24 to 64 bytes/);
assert.match(webhookSecretProblem(`whsec_${Buffer.alloc(65).toString("base64")}`, true) ?? "", /24 to 64 bytes/);
assert.match(webhookSecretProblem("whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY", true) ?? "", /strict base64/);
assert.match(webhookSecretProblem("whsec_MDEyMzQ1Njc4OWFi Y2RlZjAxMjM0NTY3ODlhYmNkZWY=", true) ?? "", /strict base64/);
assert.match(webhookSecretProblem("short", true) ?? "", /32 to 128/);
assert.match(webhookSecretProblem(`${"a".repeat(40)} ${"b".repeat(10)}`, true) ?? "", /32 to 128/);
assert.match(webhookSecretProblem("x".repeat(129), true) ?? "", /32 to 128/);

// --- T3WebhookDispatcher under a manual clock ----------------------------------------------------

class ManualClock implements DispatcherClock {
  time = 1_800_000_000_000;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  private nextId = 1;

  now = (): number => this.time;

  setTimeout = (callback: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, callback });

    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  /** Runs every timer due within `ms`, in order, letting each callback's promises settle. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      await settle();
      const [id, due] =
        [...this.timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (id === undefined || !due) break;

      this.timers.delete(id);
      this.time = due.at;
      due.callback();
    }
    this.time = target;
    await settle();
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

interface Posted {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

// --- postWebhook and the verification echo against a loopback receiver ---------------------------

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let handler: Handler = (_req, _body, res) => res.end();
const received: Array<{ headers: IncomingMessage["headers"]; body: string }> = [];
const receiver = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    received.push({ headers: req.headers, body });
    handler(req, body, res);
  });
});
await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook?token=abc`;

const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-webhooks-"));
const store = new T3EventStore(stateDir);

try {
  handler = (_req, _body, res) => res.writeHead(201).end("created");
  const created = await postWebhook(receiverUrl, '{"a":1}', { "X-Test": "yes" }, { policy: LOOPBACK, timeoutMs: 2000 });
  assert.deepEqual(created, { status: 201, body: "created" });
  assert.equal(received.at(-1)?.headers["x-test"], "yes");
  assert.equal(received.at(-1)?.headers["content-type"], "application/json");
  assert.equal(received.at(-1)?.body, '{"a":1}');

  // Redirects are answered, never followed.
  const before = received.length;
  handler = (_req, _body, res) => res.writeHead(302, { location: receiverUrl.replace("/hook", "/elsewhere") }).end();
  assert.equal((await postWebhook(receiverUrl, "{}", {}, { policy: LOOPBACK, timeoutMs: 2000 })).status, 302);
  assert.equal(received.length, before + 1);

  // The response read stops at 64 KiB.
  handler = (_req, _body, res) => res.end("z".repeat(200 * 1024));
  assert.equal(
    (await postWebhook(receiverUrl, "{}", {}, { policy: LOOPBACK, timeoutMs: 2000 })).body.length,
    64 * 1024,
  );

  // One deadline covers the whole exchange.
  handler = () => undefined;
  await assert.rejects(postWebhook(receiverUrl, "{}", {}, { policy: LOOPBACK, timeoutMs: 150 }));

  // A hostname connects only to the addresses it resolved to when checked, never to a fresh DNS answer.
  handler = (_req, _body, res) => res.writeHead(204).end();
  const hostnameUrl = receiverUrl.replace("127.0.0.1", "localhost");
  const pinnedTo = (address: string, family: 4 | 6) => async () => [{ address, family }];
  const pinned = await postWebhook(
    hostnameUrl,
    "{}",
    {},
    {
      policy: LOOPBACK,
      timeoutMs: 2000,
      resolveAll: pinnedTo("127.0.0.1", 4),
    },
  );
  assert.equal(pinned.status, 204);

  const elsewhereBefore = received.length;
  await assert.rejects(
    postWebhook(hostnameUrl, "{}", {}, { policy: LOOPBACK, timeoutMs: 2000, resolveAll: pinnedTo("::1", 6) }),
  );
  assert.equal(received.length, elsewhereBefore);

  // Without the test flag, loopback and plain http are refused before any connection.
  const refusedBefore = received.length;
  await assert.rejects(
    postWebhook(receiverUrl, "{}", {}, { policy: { publicBaseUrl: LOOPBACK.publicBaseUrl }, timeoutMs: 2000 }),
    WebhookUrlError,
  );
  await assert.rejects(
    postWebhook(
      "https://internal.example/hook",
      "{}",
      {},
      {
        policy: { publicBaseUrl: LOOPBACK.publicBaseUrl },
        timeoutMs: 2000,
        resolveAll: async () => [{ address: "10.0.0.5", family: 4 }],
      },
    ),
    WebhookUrlError,
  );
  assert.equal(received.length, refusedBefore);

  // The echo succeeds only on a 2xx answer that repeats the challenge, and is signed.
  handler = (_req, body, res) => res.end(JSON.stringify({ challenge: JSON.parse(body).challenge }));
  await sendVerificationEcho(receiverUrl, "whk_echo", WHSEC, LOOPBACK, 2000);
  const echo = received.at(-1)!;
  assert.equal(JSON.parse(echo.body).type, "verification");
  assert.equal(echo.headers["x-mcp-subscription-id"], "whk_echo");
  assert.equal(
    echo.headers["webhook-signature"],
    signWebhook({
      webhookId: String(echo.headers["webhook-id"]),
      timestampSec: Number(echo.headers["webhook-timestamp"]),
      body: echo.body,
      secret: WHSEC,
      subscriptionId: "whk_echo",
    })["Webhook-Signature"],
  );

  handler = (_req, _body, res) => res.end(JSON.stringify({ challenge: "wrong" }));
  await assert.rejects(sendVerificationEcho(receiverUrl, "whk_echo", WHSEC, LOOPBACK, 2000), /verification failed/);

  handler = (_req, body, res) => res.writeHead(500).end(JSON.stringify({ challenge: JSON.parse(body).challenge }));
  await assert.rejects(sendVerificationEcho(receiverUrl, "whk_echo", WHSEC, LOOPBACK, 2000), /HTTP 500/);

  await dispatcherChecks();
  process.stdout.write("t3-events-webhooks.test passed\n");
} finally {
  store.close();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
  await rm(stateDir, { recursive: true, force: true });
}

async function dispatcherChecks(): Promise<void> {
  const clock = new ManualClock();
  const posts: Posted[] = [];
  const statuses: Array<number | "error"> = [];
  const selfActions = new Set<string>();
  const dead = new Set<string>();
  const dispatcher = new T3WebhookDispatcher({
    store,
    isSelfAction: (requestId, principalKey) => selfActions.has(`${principalKey} ${requestId}`),
    isPrincipalLive: (webhook) => !dead.has(webhook.principalKey),
    policy: LOOPBACK,
    quietWindowMs: 1500,
    maxCoalesceMs: 5000,
    timeoutMs: 1000,
    retryDelaysMs: [5000, 30000, 120000],
    clock,
    post: async (url, body, headers) => {
      posts.push({ url, body: JSON.parse(body) as Record<string, unknown>, headers });
      const status = statuses.shift() ?? 200;
      if (status === "error") throw new Error("connection reset");

      return { status };
    },
  });
  const subscribe = (input: Partial<T3WebhookInput> & { principalKey: string; url: string }): T3Webhook => {
    const result = store.upsertWebhook(
      { eventName: "t3.inbox_activity", secret: HEX_SECRET, origin: "tool", filter: {}, ...input },
      clock.now(),
      10,
    );
    assert.ok(result.ok);

    return result.webhook;
  };
  const milestone = (type: string, threadId: string, extra: Record<string, unknown> = {}): T3Milestone => ({
    id: `${type}-${threadId}-${clock.now()}-${Math.random()}`,
    type,
    occurredAt: new Date(clock.now()).toISOString(),
    projectId: "project:a",
    threadId,
    ...extra,
  });
  const reset = () => {
    posts.length = 0;
    statuses.length = 0;
    for (const webhook of store.listActiveWebhooks(clock.now())) store.deleteWebhookById(webhook.id);
  };

  // A five-thread burst is one delivery after the quiet window, signed for the subscription.
  const inbox = subscribe({ principalKey: "oauth:alpha", url: "https://hooks.example/inbox" });
  for (let thread = 0; thread < 5; thread++) {
    dispatcher.onMilestone(milestone("thread.run_settled", `thread:${thread}`));
    await clock.advance(200);
  }
  assert.equal(posts.length, 0);
  assert.equal(dispatcher.pendingCount(), 1);

  await clock.advance(1500);
  assert.equal(posts.length, 1);
  assert.equal(dispatcher.pendingCount(), 0);

  const burst = posts[0];
  assert.equal(burst.url, inbox.url);
  assert.deepEqual(burst.body.data, { kinds: ["run_settled"], count: 5, truncated: false, next: "Call t3_inbox." });
  assert.equal(burst.body.name, "t3.inbox_activity");
  assert.equal(burst.body.cursor, null);
  assert.match(String(burst.body.eventId), /^evt_[0-9a-f-]{36}$/);
  assert.equal(burst.headers["Webhook-Id"], burst.body.eventId);
  assert.equal(burst.headers["X-MCP-Subscription-Id"], inbox.id);

  const ts = burst.headers["Webhook-Timestamp"];
  const expected = createHmac("sha256", HEX_SECRET)
    .update(`${ts}.${JSON.stringify(burst.body)}`)
    .digest("hex");
  assert.equal(burst.headers["Stripe-Signature"], `t=${ts},v1=${expected}`);
  assert.equal(store.getWebhook(inbox.id)?.lastDelivery?.outcome, "accepted");
  assert.equal(store.getWebhook(inbox.id)?.lastDelivery?.eventId, burst.body.eventId);

  // A steady trickle fires at the five-second cap from the first milestone.
  posts.length = 0;
  for (let step = 0; step < 8; step++) {
    dispatcher.onMilestone(milestone("thread.needs_input", "thread:trickle"));
    await clock.advance(1000);
  }
  assert.equal(posts.length, 1);
  assert.equal((posts[0].body.data as { count: number }).count, 5);

  await clock.advance(1500);
  assert.equal(posts.length, 2);

  // Resolutions do not wake an inbox subscription, and the project filter applies.
  reset();
  subscribe({
    principalKey: "oauth:alpha",
    url: "https://hooks.example/project-b",
    filter: { projectIds: ["project:b"] },
  });
  dispatcher.onMilestone(
    milestone("thread.input_resolved", "thread:r", { requestId: "ask:1", projectId: "project:b" }),
  );
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:other-project"));
  await clock.advance(6000);
  assert.equal(posts.length, 0);

  dispatcher.onMilestone(milestone("pr.watch_wake", "thread:pr", { projectId: "project:b" }));
  await clock.advance(1500);
  assert.deepEqual((posts[0].body.data as { kinds: string[] }).kinds, ["pr_watch_wake"]);

  // A thread subscription sees only its threads, and a resolution its own principal caused is
  // dropped when the batch fires, even though the answer was recorded after the milestone arrived.
  reset();
  subscribe({
    principalKey: "oauth:alpha",
    url: "https://hooks.example/thread",
    eventName: "t3.thread_activity",
    filter: { threadIds: ["thread:watched"] },
  });
  subscribe({
    principalKey: "oauth:beta",
    url: "https://hooks.example/thread-beta",
    eventName: "t3.thread_activity",
    filter: { threadIds: ["thread:watched"] },
  });
  dispatcher.onMilestone(milestone("thread.input_resolved", "thread:watched", { requestId: "ask:self" }));
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:unwatched"));
  selfActions.add("oauth:alpha ask:self");
  await clock.advance(1500);
  assert.deepEqual(
    posts.map((post) => [post.url, post.body.data]),
    [
      [
        "https://hooks.example/thread-beta",
        {
          kinds: ["input_resolved"],
          count: 1,
          truncated: false,
          next: "Call t3_thread_read.",
          threadIds: ["thread:watched"],
        },
      ],
    ],
  );

  // A milestone during an in-flight delivery opens a new window once it completes.
  reset();
  subscribe({ principalKey: "oauth:alpha", url: "https://hooks.example/slow" });
  let release!: () => void;
  const slow = new T3WebhookDispatcher({
    store,
    isSelfAction: () => false,
    isPrincipalLive: () => true,
    policy: LOOPBACK,
    quietWindowMs: 1500,
    maxCoalesceMs: 5000,
    timeoutMs: 1000,
    clock,
    post: async (url, body, headers) => {
      posts.push({ url, body: JSON.parse(body) as Record<string, unknown>, headers });
      if (posts.length === 1) await new Promise<void>((resolve) => (release = resolve));

      return { status: 204 };
    },
  });
  slow.onMilestone(milestone("thread.run_settled", "thread:a"));
  await clock.advance(1500);
  slow.onMilestone(milestone("thread.needs_input", "thread:b"));
  await clock.advance(10_000);
  assert.equal(posts.length, 1);

  release();
  await clock.advance(1499);
  assert.equal(posts.length, 1);

  await clock.advance(1);
  assert.deepEqual(
    posts.map((post) => (post.body.data as { kinds: string[] }).kinds),
    [["run_settled"], ["needs_input"]],
  );

  slow.close();

  // 429, 5xx, and network errors retry on the configured delays with the same Webhook-Id.
  reset();
  const retried = subscribe({ principalKey: "oauth:alpha", url: "https://hooks.example/retry" });
  statuses.push(503, "error", 429, 200);
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:retry"));
  await clock.advance(1500);
  await clock.advance(4999);
  assert.equal(posts.length, 1);

  await clock.advance(1);
  await clock.advance(30_000);
  await clock.advance(120_000);
  assert.equal(posts.length, 4);
  assert.equal(new Set(posts.map((post) => post.headers["Webhook-Id"])).size, 1);
  assert.equal(new Set(posts.map((post) => post.headers["Webhook-Timestamp"])).size, 4);
  assert.equal(store.getWebhook(retried.id)?.lastDelivery?.outcome, "accepted");

  // Retries stop after the last delay and record the failure.
  posts.length = 0;
  statuses.push(500, 500, 500, 500);
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:retry"));
  await clock.advance(1500 + 5000 + 30_000 + 120_000 + 60_000);
  assert.equal(posts.length, 4);
  assert.equal(store.getWebhook(retried.id)?.lastDelivery?.outcome, "failed");

  // Another 4xx is dropped without a retry.
  posts.length = 0;
  statuses.push(400);
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:retry"));
  await clock.advance(200_000);
  assert.equal(posts.length, 1);
  assert.equal(store.getWebhook(retried.id)?.lastDelivery?.outcome, "failed");

  // 410 Gone deletes the subscription at once.
  posts.length = 0;
  statuses.push(410);
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:gone"));
  await clock.advance(200_000);
  assert.equal(posts.length, 1);
  assert.equal(store.getWebhook(retried.id), undefined);

  // A dead principal or an expired row is deleted with no HTTP call; so is a retry after revocation.
  reset();
  const revoked = subscribe({ principalKey: "oauth:revoked", url: "https://hooks.example/revoked" });
  const expiring = subscribe({
    principalKey: "oauth:alpha",
    url: "https://hooks.example/expiring",
    expiresAtMs: clock.now() + 1000,
  });
  dead.add("oauth:revoked");
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:x"));
  await clock.advance(1000);
  await clock.advance(1500);
  assert.equal(posts.length, 0);
  assert.equal(store.getWebhook(revoked.id), undefined);
  assert.equal(store.getWebhook(expiring.id), undefined);

  const revokedLater = subscribe({ principalKey: "oauth:later", url: "https://hooks.example/later" });
  statuses.push(503);
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:x"));
  await clock.advance(1500);
  dead.add("oauth:later");
  await clock.advance(200_000);
  assert.equal(posts.length, 1);
  assert.equal(store.getWebhook(revokedLater.id), undefined);

  // The webhook reader already read past the batch's last milestone, so nothing is sent.
  reset();
  subscribe({ principalKey: "oauth:reader", url: "https://hooks.example/reader" });
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:read"));
  await clock.advance(100);
  store.saveInboxCursor("oauth:reader", "webhook", { cursorMs: clock.now(), reportedKeys: [] }, clock.now());
  await clock.advance(1500);
  assert.equal(posts.length, 0);

  store.saveInboxCursor("oauth:reader", "default", { cursorMs: clock.now() + 10_000, reportedKeys: [] }, clock.now());
  dispatcher.onMilestone(milestone("thread.run_settled", "thread:read"));
  await clock.advance(1500);
  assert.equal(posts.length, 1);

  reset();
  const principalKey = "oauth:scoped-reader";
  const everyProject = "https://hooks.example/every-project";
  const projectA = "https://hooks.example/a";
  const projectB = "https://hooks.example/b";
  subscribe({ principalKey, url: everyProject });
  subscribe({ principalKey, url: projectA, filter: { projectIds: ["project:a", "project:a"] } });
  subscribe({ principalKey, url: projectB, filter: { projectIds: ["project:b"] } });

  const wakeBothProjects = () => {
    dispatcher.onMilestone(milestone("thread.run_settled", "thread:a"));
    dispatcher.onMilestone(milestone("thread.run_settled", "thread:b", { projectId: "project:b" }));
    assert.equal(dispatcher.pendingCount(), 3);
  };
  wakeBothProjects();
  await clock.advance(100);
  const scopeA = inboxProjectScope(principalKey, ["project:a"]);
  store.saveInboxCursor(scopeA.cursorPrincipal, "webhook", { cursorMs: clock.now(), reportedKeys: [] }, clock.now());
  await clock.advance(1500);
  assert.deepEqual(posts.map(({ url }) => url).sort(), [projectB, everyProject]);

  posts.length = 0;
  wakeBothProjects();
  await clock.advance(100);
  store.saveInboxCursor(principalKey, "webhook", { cursorMs: clock.now(), reportedKeys: [] }, clock.now());
  await clock.advance(1500);
  assert.equal(posts.length, 0);

  // A gap wakes every subscription with truncated set; cancel and close stop pending batches.
  reset();
  const first = subscribe({ principalKey: "oauth:alpha", url: "https://hooks.example/gap-1" });
  subscribe({
    principalKey: "oauth:beta",
    url: "https://hooks.example/gap-2",
    eventName: "t3.thread_activity",
    filter: { threadIds: ["thread:z"] },
  });
  dispatcher.onGap();
  dispatcher.cancel(first.id);
  assert.equal(dispatcher.pendingCount(), 1);

  await clock.advance(1500);
  assert.deepEqual(
    posts.map((post) => [post.url, (post.body.data as { truncated: boolean; count: number }).truncated]),
    [["https://hooks.example/gap-2", true]],
  );

  dispatcher.onGap();
  dispatcher.close();
  await clock.advance(10_000);
  assert.equal(posts.length, 1);
  assert.equal(dispatcher.pendingCount(), 0);

  dispatcher.onMilestone(milestone("thread.run_settled", "thread:z"));
  assert.equal(dispatcher.pendingCount(), 0);
}
