import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DEFAULT_T3_EVENTS_CONFIG, parseT3BridgeConfig, parseT3EventsConfig } from "./config.js";
import { databasePath } from "./db/client.js";
import {
  InMemoryOAuthStateStore,
  SqliteOAuthStateStore,
  type OAuthStateStore,
  type StoredOAuthToken,
} from "./oauth-store.js";
import { MAX_INBOX_REPORTED_KEYS, T3_EVENTS_RETENTION_MS, T3EventStore, type T3Milestone } from "./t3-events/store.js";
import {
  isGlobalAddress,
  pinnedLookup,
  resolveWebhookTarget,
  validateWebhookUrl,
  WebhookUrlError,
  type ResolvedAddress,
  type WebhookUrlPolicy,
  type WebhookUrlRejection,
} from "./t3-events/url.js";

const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-events-test-"));

try {
  // --- Callback URL validation ---------------------------------------------------------------
  const policy: WebhookUrlPolicy = { publicBaseUrl: "https://devspace.example.com" };
  const rejection = (raw: string, rejectedBy: WebhookUrlPolicy = policy): WebhookUrlRejection | undefined => {
    try {
      validateWebhookUrl(raw, rejectedBy);

      return undefined;
    } catch (error) {
      assert.ok(error instanceof WebhookUrlError, `${raw}: ${String(error)}`);

      return error.reason;
    }
  };

  assert.equal(validateWebhookUrl("https://hooks.example.net/t3?x=1", policy).href, "https://hooks.example.net/t3?x=1");
  assert.equal(rejection("https://8.8.8.8:8443/hook"), undefined);
  assert.equal(rejection("https://[2606:4700:4700::1111]/hook"), undefined);

  const syntaxCases: Array<[string, WebhookUrlRejection]> = [
    ["not a url", "invalid_url"],
    [`https://hooks.example.net/${"a".repeat(2048)}`, "invalid_url"],
    ["http://hooks.example.net/hook", "not_https"],
    ["ftp://hooks.example.net/hook", "not_https"],
    ["https://user:pass@hooks.example.net/hook", "credentials"],
    ["https://user@hooks.example.net/hook", "credentials"],
    ["https://hooks.example.net/hook#frag", "fragment"],
    ["https://hooks.example.net/hook#", "fragment"],
    ["https://devspace.example.com/hook", "own_host"],
    ["https://DevSpace.Example.COM./other", "own_host"],
  ];
  for (const [raw, reason] of syntaxCases) assert.equal(rejection(raw), reason, raw);

  // Every non-global form, including the encodings WHATWG URL rewrites to dotted quads or hex IPv6.
  const nonGlobalHosts = [
    "127.0.0.1",
    "2130706433",
    "0x7f.1",
    "127.1",
    "017700000001",
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "[::]",
    "[::1]",
    "[fe80::1]",
    "[fc00::1]",
    "[fd12:3456::1]",
    "[fec0::1]",
    "[ff02::1]",
    "[100::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[::ffff:10.0.0.1]",
    "[::ffff:169.254.169.254]",
    "[::127.0.0.1]",
    "[64:ff9b::a00:1]",
    "[64:ff9b:1::1]",
    "[2002:7f00:1::1]",
    "[2002:c0a8:101::1]",
    "[2001::1]",
    "[2001:db8::1]",
    "[3fff::1]",
    "localhost",
    "LocalHost.",
    "metadata.localhost",
  ];
  for (const host of nonGlobalHosts) {
    assert.equal(rejection(`https://${host}/hook`), "non_global_address", host);
  }

  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) {
    assert.equal(isGlobalAddress(address), true, address);
  }
  assert.equal(isGlobalAddress("2002:808:808::1"), true, "6to4 of a public IPv4 address");
  assert.equal(isGlobalAddress("::ffff:192.168.0.1"), false);
  assert.equal(isGlobalAddress("172.32.0.1"), true, "just outside 172.16.0.0/12");
  assert.equal(isGlobalAddress("hooks.example.net"), false);

  const allowlisted: WebhookUrlPolicy = { ...policy, allowedHosts: ["hooks.example.net"] };
  assert.equal(rejection("https://HOOKS.example.net./hook", allowlisted), undefined);
  assert.equal(rejection("https://other.example.net/hook", allowlisted), "host_not_allowed");
  assert.equal(rejection("https://sub.hooks.example.net/hook", allowlisted), "host_not_allowed");
  assert.equal(
    rejection("https://10.0.0.1/hook", { ...policy, allowedHosts: ["10.0.0.1"] }),
    "non_global_address",
    "the allowlist narrows, it never admits a private address",
  );

  const loopbackTests: WebhookUrlPolicy = { ...policy, allowLoopbackForTests: true };
  assert.equal(rejection("http://127.0.0.1:4555/hook"), "not_https");
  assert.equal(rejection("http://127.0.0.1:4555/hook", loopbackTests), undefined);
  assert.equal(rejection("http://localhost:4555/hook", loopbackTests), undefined);
  assert.equal(rejection("http://[::1]:4555/hook", loopbackTests), undefined);
  assert.equal(rejection("http://hooks.example.net/hook", loopbackTests), "not_https");
  assert.equal(rejection("http://10.0.0.1/hook", loopbackTests), "not_https");

  // --- DNS resolution and pinning ------------------------------------------------------------
  const resolvesTo =
    (...addresses: ResolvedAddress[]) =>
    async () =>
      addresses;
  const resolveRejection = async (url: string, resolveAll: () => Promise<ResolvedAddress[]>, used = policy) => {
    try {
      await resolveWebhookTarget(new URL(url), used, resolveAll);

      return undefined;
    } catch (error) {
      assert.ok(error instanceof WebhookUrlError);

      return error.reason;
    }
  };
  const publicV4: ResolvedAddress = { address: "93.184.216.34", family: 4 };
  const publicV6: ResolvedAddress = { address: "2606:2800:220:1::1", family: 6 };

  assert.deepEqual(
    await resolveWebhookTarget(new URL("https://hooks.example.net/"), policy, resolvesTo(publicV4, publicV6)),
    [publicV4, publicV6],
  );
  assert.equal(
    await resolveRejection("https://hooks.example.net/", resolvesTo(publicV4, { address: "10.0.0.5", family: 4 })),
    "non_global_address",
    "one private answer refuses the whole host",
  );
  assert.equal(
    await resolveRejection("https://hooks.example.net/", resolvesTo({ address: "::ffff:127.0.0.1", family: 6 })),
    "non_global_address",
  );
  assert.equal(await resolveRejection("https://hooks.example.net/", resolvesTo()), "unresolvable");
  assert.equal(
    await resolveRejection("https://hooks.example.net/", async () => {
      throw new Error("ENOTFOUND");
    }),
    "unresolvable",
  );

  let resolverCalls = 0;
  const counting = async () => {
    resolverCalls += 1;

    return [publicV4];
  };
  assert.deepEqual(await resolveWebhookTarget(new URL("https://8.8.8.8/"), policy, counting), [
    { address: "8.8.8.8", family: 4 },
  ]);
  assert.equal(await resolveRejection("https://devspace.example.com/", counting), "own_host");
  assert.equal(resolverCalls, 0, "IP literals and refused URLs never reach DNS");

  const loopbackAnswer = resolvesTo({ address: "127.0.0.1", family: 4 });
  assert.equal(await resolveRejection("https://hooks.example.net/", loopbackAnswer), "non_global_address");
  assert.equal(await resolveRejection("https://hooks.example.net/", loopbackAnswer, loopbackTests), undefined);

  const lookup = pinnedLookup([publicV4, publicV6]);
  const lookupResult = (options: object) =>
    new Promise<unknown[]>((resolve) => {
      lookup("attacker-controlled.example", options as never, (...args: unknown[]) => resolve(args));
    });
  assert.deepEqual(await lookupResult({}), [null, publicV4.address, 4]);
  assert.deepEqual(await lookupResult({ family: 6 }), [null, publicV6.address, 6]);
  assert.deepEqual(await lookupResult({ all: true }), [null, [publicV4, publicV6]]);

  const v4Only = await new Promise<unknown[]>((resolve) => {
    pinnedLookup([publicV4])("hooks.example.net", { family: 6 }, (...args: unknown[]) => resolve(args));
  });
  assert.ok(v4Only[0] instanceof Error, "no pinned address of the requested family is a lookup error");

  assert.equal(isGlobalAddress("fe80::1%en0"), false);
  assert.equal(isGlobalAddress("2606:4700:4700::1111%en0"), false);
  assert.equal(
    await resolveRejection("https://hooks.example.net/", resolvesTo({ address: "fe80::1%en0", family: 6 })),
    "non_global_address",
  );

  // --- Milestone ingest: atomic, deduplicated, restart-safe ----------------------------------
  const eventsDir = join(stateDir, "events");
  let store = new T3EventStore(eventsDir);
  const milestone = (id: string, type = "thread.run_settled"): T3Milestone => ({
    id,
    type,
    occurredAt: "2026-12-09T15:00:00.000Z",
    projectId: "project-1",
    threadId: `thread-${id}`,
    outcome: "completed",
  });
  const t0 = 1_800_000_000_000;

  assert.equal(store.ingestMilestone("thread.run_settled", "e1.1", milestone("m1"), t0), true);
  assert.equal(store.ingestMilestone("thread.run_settled", "e1.2", milestone("m1"), t0 + 1), false);
  assert.equal(store.getUpstreamCursor("thread.run_settled"), "e1.2", "a duplicate still advances the cursor");
  assert.equal(store.getUpstreamCursor("pr.watch_wake"), undefined);

  assert.throws(() => store.ingestMilestone("thread.run_settled", null as unknown as string, milestone("m2"), t0 + 2));
  assert.equal(store.getUpstreamCursor("thread.run_settled"), "e1.2");
  assert.deepEqual(
    store.listRecentEvents(0, 10).map((event) => event.milestone.id),
    ["m1"],
    "a failed cursor write rolls back the milestone insert",
  );

  assert.equal(store.ingestMilestone("pr.watch_wake", "e1.3", milestone("m3", "pr.watch_wake"), t0 + 3), true);
  assert.deepEqual(store.listRecentEvents(t0, 10), [
    { milestone: milestone("m3", "pr.watch_wake"), ingestedAtMs: t0 + 3 },
  ]);

  store.close();
  store = new T3EventStore(eventsDir);
  assert.equal(
    store.ingestMilestone("thread.run_settled", "e1.4", milestone("m1"), t0 + 4),
    false,
    "dedup survives restart",
  );
  assert.equal(store.getUpstreamCursor("thread.run_settled"), "e1.4");

  // --- Gap dedup: one gap per T3 epoch across every stream -----------------------------------
  assert.equal(store.recordGap("thread.run_settled", "e2.0", t0), true);
  assert.equal(store.recordGap("thread.needs_input", "e2.3", t0), false);
  assert.equal(store.recordGap("thread.run_settled", "e2.5", t0), false);
  assert.equal(store.getUpstreamCursor("thread.needs_input"), "e2.3");

  store.close();
  store = new T3EventStore(eventsDir);
  assert.equal(store.recordGap("pr.watch_wake", "e2.9", t0), false, "gap dedup survives restart");
  assert.equal(store.recordGap("pr.watch_wake", "e3.0", t0), true, "a new epoch is a new gap");

  // --- Webhook upsert, lookup, and deletion ---------------------------------------------------
  const chatgpt = "oauth:chain-chatgpt";
  const grok = "oauth:chain-grok";
  const created = store.upsertWebhook(
    {
      principalKey: chatgpt,
      eventName: "t3.inbox_activity",
      url: "https://hooks.example.net/a",
      secret: "whsec_first",
      origin: "mcp",
      filter: { projectIds: ["project-1"] },
      oauthChainId: "chain-chatgpt",
      expiresAtMs: t0 + 60_000,
    },
    t0,
    3,
  );
  assert.ok(created.ok && created.created);
  assert.match(created.webhook.id, /^whk_/);

  const refreshed = store.upsertWebhook(
    {
      principalKey: chatgpt,
      eventName: "t3.inbox_activity",
      url: "https://hooks.example.net/a",
      secret: "whsec_second",
      origin: "mcp",
      filter: {},
      oauthChainId: "chain-chatgpt",
      expiresAtMs: t0 + 120_000,
    },
    t0 + 10,
    3,
  );
  assert.ok(refreshed.ok);
  assert.equal(refreshed.created, false);
  assert.equal(refreshed.webhook.id, created.webhook.id, "an upsert keeps the existing id");
  assert.equal(refreshed.webhook.secret, "whsec_second");
  assert.equal(refreshed.webhook.expiresAtMs, t0 + 120_000);
  assert.deepEqual(refreshed.webhook.filter, {});
  assert.equal(refreshed.webhook.createdAtMs, t0);
  assert.equal(refreshed.webhook.updatedAtMs, t0 + 10);
  assert.deepEqual(store.getWebhook(created.webhook.id), refreshed.webhook);

  // A caller-chosen id names a new row only; a refresh of the tuple keeps the id it already has.
  const echoed = store.upsertWebhook(
    {
      principalKey: grok,
      eventName: "t3.inbox_activity",
      url: "https://hooks.example.net/echoed",
      secret: "whsec_echoed",
      origin: "mcp",
      filter: {},
      id: "whk_echoed",
    },
    t0,
    3,
  );
  assert.ok(echoed.ok && echoed.created);
  assert.equal(echoed.webhook.id, "whk_echoed");

  const keptId = store.upsertWebhook({ ...echoed.webhook, secret: "whsec_rotated", id: "whk_ignored" }, t0 + 1, 3);
  assert.ok(keptId.ok && !keptId.created);
  assert.equal(keptId.webhook.id, "whk_echoed");
  assert.equal(keptId.webhook.secret, "whsec_rotated");
  assert.equal(store.getWebhook("whk_ignored"), undefined);
  assert.ok(store.deleteWebhookById("whk_echoed"));

  const toolInput = (principalKey: string, url: string) => ({
    principalKey,
    eventName: "t3.inbox_activity" as const,
    url,
    secret: "a".repeat(64),
    origin: "tool" as const,
    filter: {},
  });
  const thread = store.upsertWebhook(
    {
      ...toolInput(chatgpt, "https://hooks.example.net/a"),
      eventName: "t3.thread_activity",
      filter: { threadIds: ["t1"] },
    },
    t0 + 1,
    3,
  );
  assert.ok(
    thread.ok && thread.created && thread.webhook.id !== created.webhook.id,
    "another event name is another row",
  );
  assert.equal("expiresAtMs" in thread.webhook, false, "no ttl means no expiry");
  assert.equal("oauthChainId" in thread.webhook, false);

  const third = store.upsertWebhook(toolInput(chatgpt, "https://hooks.example.net/c"), t0 + 2, 3);
  assert.ok(third.ok && third.created);
  assert.deepEqual(store.upsertWebhook(toolInput(chatgpt, "https://hooks.example.net/d"), t0, 3), {
    ok: false,
    reason: "limit_reached",
  });
  assert.ok(store.upsertWebhook(toolInput(chatgpt, "https://hooks.example.net/c"), t0, 3).ok, "a refresh at the cap");
  assert.ok(store.upsertWebhook(toolInput(grok, "https://hooks.example.net/d"), t0, 3).ok, "the cap is per principal");

  assert.deepEqual(
    store.listWebhooks(chatgpt).map((webhook) => webhook.id),
    [created.webhook.id, thread.webhook.id, third.webhook.id],
  );
  assert.deepEqual(
    store.listActiveWebhooks(t0 + 120_000).map((webhook) => webhook.principalKey),
    [grok, chatgpt, chatgpt],
    "a webhook is expired at its expiresAtMs",
  );

  store.recordDelivery(third.webhook.id, { outcome: "accepted", eventId: "evt_1", atMs: t0 + 5 });
  assert.deepEqual(store.getWebhook(third.webhook.id)?.lastDelivery, {
    outcome: "accepted",
    eventId: "evt_1",
    atMs: t0 + 5,
  });
  assert.equal("lastDelivery" in (store.getWebhook(thread.webhook.id) ?? {}), false);

  assert.equal(store.deleteWebhook(grok, third.webhook.id), false, "a principal cannot delete another's webhook");
  assert.equal(store.deleteWebhook(chatgpt, third.webhook.id), true);
  assert.equal(store.deleteWebhooksByUrl(chatgpt, "https://hooks.example.net/a"), 2, "by url across event names");
  assert.deepEqual(store.listWebhooks(chatgpt), []);

  const tuple = store.upsertWebhook(toolInput(chatgpt, "https://hooks.example.net/e"), t0, 3);
  assert.ok(tuple.ok);
  assert.equal(store.deleteWebhookByTuple(chatgpt, "t3.thread_activity", "https://hooks.example.net/e"), false);
  assert.equal(store.deleteWebhookByTuple(chatgpt, "t3.inbox_activity", "https://hooks.example.net/e"), true);

  const gone = store.upsertWebhook(toolInput(grok, "https://hooks.example.net/gone"), t0, 3);
  assert.ok(gone.ok);
  assert.equal(store.deleteWebhookById(gone.webhook.id), true, "410 Gone deletes whatever the principal");
  assert.equal(store.getWebhook(gone.webhook.id), undefined);

  for (const url of ["https://hooks.example.net/f", "https://hooks.example.net/g"]) {
    assert.ok(store.upsertWebhook({ ...toolInput(grok, url), oauthChainId: "chain-grok" }, t0, 5).ok);
  }
  assert.equal(store.deleteWebhooksByChain("chain-grok"), 2);
  assert.deepEqual(
    store.listWebhooks(grok).map((webhook) => webhook.url),
    ["https://hooks.example.net/d"],
  );

  // Only unexpired subscriptions count toward the cap; reactivating an expired one is checked again.
  const capped = "key:capped";
  assert.ok(
    store.upsertWebhook({ ...toolInput(capped, "https://hooks.example.net/old"), expiresAtMs: t0 + 100 }, t0, 1).ok,
  );
  assert.deepEqual(store.upsertWebhook(toolInput(capped, "https://hooks.example.net/new"), t0 + 99, 1), {
    ok: false,
    reason: "limit_reached",
  });
  assert.ok(store.upsertWebhook(toolInput(capped, "https://hooks.example.net/new"), t0 + 100, 1).ok);
  assert.deepEqual(store.upsertWebhook(toolInput(capped, "https://hooks.example.net/old"), t0 + 100, 1), {
    ok: false,
    reason: "limit_reached",
  });

  // --- Inbox cursors per (principal, reader) --------------------------------------------------
  assert.equal(store.getInboxCursor(chatgpt, "default"), undefined);

  store.saveInboxCursor(chatgpt, "default", { cursorMs: 100, reportedKeys: ["t1 a"] }, t0);
  store.saveInboxCursor(chatgpt, "webhook", { cursorMs: 200, reportedKeys: [] }, t0);
  store.saveInboxCursor(grok, "default", { cursorMs: 300, reportedKeys: ["t2 b"] }, t0);
  assert.deepEqual(store.getInboxCursor(chatgpt, "default"), { cursorMs: 100, reportedKeys: ["t1 a"] });
  assert.deepEqual(store.getInboxCursor(chatgpt, "webhook"), { cursorMs: 200, reportedKeys: [] });
  assert.deepEqual(store.getInboxCursor(grok, "default"), { cursorMs: 300, reportedKeys: ["t2 b"] });

  store.saveInboxCursor(chatgpt, "webhook", { cursorMs: 250, reportedKeys: ["x"] }, t0);
  assert.deepEqual(
    store.getInboxCursor(chatgpt, "default"),
    { cursorMs: 100, reportedKeys: ["t1 a"] },
    "readers are isolated",
  );

  const manyKeys = Array.from({ length: MAX_INBOX_REPORTED_KEYS + 20 }, (_, index) => `key-${index}`);
  store.saveInboxCursor(grok, "webhook", { cursorMs: 1, reportedKeys: manyKeys }, t0);
  assert.deepEqual(store.getInboxCursor(grok, "webhook")?.reportedKeys, manyKeys.slice(-MAX_INBOX_REPORTED_KEYS));

  // --- Pruning -------------------------------------------------------------------------------
  const later = t0 + 4 + T3_EVENTS_RETENTION_MS + 1;
  store.ingestMilestone("thread.run_settled", "e3.1", milestone("fresh"), later);
  store.saveInboxCursor(grok, "default", { cursorMs: 400, reportedKeys: [] }, later);
  assert.ok(
    store.upsertWebhook({ ...toolInput(grok, "https://hooks.example.net/h"), expiresAtMs: later }, later, 5).ok,
  );
  assert.deepEqual(store.prune(later), { recentEvents: 2, inboxCursors: 3, webhooks: 2 });
  assert.deepEqual(
    store.listRecentEvents(0, 10).map((event) => event.milestone.id),
    ["fresh"],
  );
  assert.deepEqual(store.getInboxCursor(grok, "default"), { cursorMs: 400, reportedKeys: [] });
  assert.deepEqual(
    store.listWebhooks(grok).map((webhook) => webhook.url),
    ["https://hooks.example.net/d"],
    "a webhook without expiry is never pruned",
  );

  store.close();

  // --- Migrations are idempotent beside the other devspace.sqlite tables ----------------------
  const sharedDir = join(stateDir, "shared");
  const oauthBeside = new SqliteOAuthStateStore(sharedDir);
  for (let open = 0; open < 2; open += 1) new T3EventStore(sharedDir).close();
  const tables = new Database(databasePath(sharedDir))
    .prepare("select name from sqlite_master where type = 'table' and name like 't3_%' order by name")
    .all();
  assert.deepEqual(
    tables.map((table) => (table as { name: string }).name),
    ["t3_inbox_cursors", "t3_recent_events", "t3_upstream_cursors", "t3_webhooks"],
  );

  oauthBeside.close();

  // --- OAuth grant chains in both stores -------------------------------------------------------
  const nowSeconds = 1_800_000_000;
  const token = (
    tokenHash: string,
    tokenType: "access" | "refresh",
    chainId?: string,
    expiresAt = nowSeconds,
  ): StoredOAuthToken => ({
    tokenHash,
    tokenType,
    clientId: "client-1",
    scopes: ["devspace"],
    expiresAt,
    ...(chainId ? { chainId } : {}),
  });

  const chainStores: Array<[string, OAuthStateStore]> = [
    ["memory", new InMemoryOAuthStateStore()],
    ["sqlite", new SqliteOAuthStateStore(join(stateDir, "oauth"))],
  ];
  for (const [label, oauth] of chainStores) {
    oauth.saveToken(token("a1", "access", "chain-a"));
    oauth.saveToken(token("r1", "refresh", "chain-a"));
    oauth.saveToken(token("r2", "refresh", "chain-b"));
    oauth.saveToken(token("legacy", "refresh"));
    oauth.saveToken(token("access-only", "access", "chain-c"));

    assert.equal(oauth.getToken("r1", "refresh")?.chainId, "chain-a", label);
    assert.equal("chainId" in (oauth.getToken("legacy", "refresh") ?? {}), false, label);
    assert.equal(oauth.hasActiveRefreshChain("chain-a", nowSeconds), true, `${label}: expiresAt equal to now is live`);
    assert.equal(oauth.hasActiveRefreshChain("chain-a", nowSeconds + 1), false, `${label}: expired refresh`);
    assert.equal(oauth.hasActiveRefreshChain("chain-c", nowSeconds), false, `${label}: no refresh token`);
    assert.equal(oauth.hasActiveRefreshChain("unknown", nowSeconds), false, label);

    const notified: string[] = [];
    oauth.onChainRevoked(() => {
      throw new Error("listener failure");
    });
    const stopListening = oauth.onChainRevoked((chainId) => notified.push(chainId));

    assert.equal(oauth.revokeChain("chain-a", "2026-12-09T00:00:00.000Z"), true, label);
    assert.deepEqual(notified, ["chain-a"], `${label}: a throwing listener does not stop the others`);
    assert.equal(oauth.getToken("a1", "access"), undefined, `${label}: revoked access token is gone`);
    assert.equal(oauth.findToken("r1"), undefined, `${label}: revoked refresh token is gone`);
    assert.equal(oauth.hasActiveRefreshChain("chain-a", nowSeconds), false, label);
    assert.equal(oauth.hasActiveRefreshChain("chain-b", nowSeconds), true, `${label}: other chains are untouched`);
    assert.ok(oauth.getToken("legacy", "refresh"), `${label}: tokens without a chain are untouched`);

    assert.equal(oauth.revokeChain("chain-a", "2026-12-09T00:00:01.000Z"), false, `${label}: revoking twice`);
    assert.equal(oauth.revokeChain("unknown", "2026-12-09T00:00:01.000Z"), false, label);
    assert.deepEqual(notified, ["chain-a"], `${label}: no notification when nothing was revoked`);

    stopListening();
    oauth.revokeChain("chain-b", "2026-12-09T00:00:02.000Z");
    assert.deepEqual(notified, ["chain-a"], `${label}: a removed listener is not called`);

    oauth.close?.();
  }

  // A refresh revocation is one transaction: when the access-token delete fails, the chain stays live
  // and the refresh token stays findable, so a retry completes the revocation.
  const atomicDir = join(stateDir, "atomic-oauth");
  const atomic = new SqliteOAuthStateStore(atomicDir);
  const atomicNotified: string[] = [];
  atomic.onChainRevoked((chainId) => atomicNotified.push(chainId));
  atomic.saveToken(token("ar", "refresh", "chain-x", nowSeconds + 60));
  atomic.saveToken(token("aa", "access", "chain-x", nowSeconds + 60));
  atomic.saveToken(token("sibling", "access", "chain-y", nowSeconds + 60));
  const faults = new Database(databasePath(atomicDir));
  faults.exec(`create trigger fail_access_delete before delete on oauth_tokens when old.token_type = 'access'
    begin select raise(abort, 'injected failure'); end`);

  assert.throws(() => atomic.revokeRefreshToken("ar", "client-1", "chain-x", "2026-12-09T00:00:00.000Z"), /injected/);
  assert.equal(atomic.hasActiveRefreshChain("chain-x", nowSeconds), true);
  assert.ok(atomic.findToken("ar"));
  assert.deepEqual(atomicNotified, []);

  faults.exec("drop trigger fail_access_delete");
  faults.close();
  atomic.revokeRefreshToken("ar", "client-1", "chain-x", "2026-12-09T00:00:01.000Z");
  assert.equal(atomic.hasActiveRefreshChain("chain-x", nowSeconds), false);
  assert.equal(atomic.findToken("sibling"), undefined, "every access token of the client is deleted");
  assert.deepEqual(atomicNotified, ["chain-x"]);

  atomic.close();

  // A database created before grant chains gains the columns; its tokens keep working.
  const legacyDir = join(stateDir, "legacy-oauth");
  const seeded = new SqliteOAuthStateStore(legacyDir);
  seeded.close();
  const legacyDb = new Database(databasePath(legacyDir));
  legacyDb.exec(`
    drop table oauth_tokens;
    create table oauth_tokens (
      token_hash text primary key,
      token_type text not null,
      client_id text not null,
      scopes text not null,
      expires_at integer not null,
      resource text,
      created_at text not null
    );
    insert into oauth_tokens values ('old', 'refresh', 'client-1', '["devspace"]', ${nowSeconds}, null, '2026-01-01T00:00:00.000Z');
  `);
  legacyDb.close();

  for (let open = 0; open < 2; open += 1) {
    const migrated = new SqliteOAuthStateStore(legacyDir);
    assert.deepEqual(migrated.getToken("old", "refresh"), { ...token("old", "refresh"), resource: undefined });

    migrated.close();
  }
  const columns = new Database(databasePath(legacyDir)).prepare("pragma table_info(oauth_tokens)").all();
  assert.ok(
    ["chain_id", "revoked_at"].every((name) => columns.some((column) => (column as { name: string }).name === name)),
  );

  // --- t3.events configuration ----------------------------------------------------------------
  assert.deepEqual(DEFAULT_T3_EVENTS_CONFIG, {
    enabled: false,
    quietWindowMs: 1500,
    maxCoalesceMs: 5000,
    webhookTimeoutMs: 8000,
    maxSubscriptionsPerPrincipal: 10,
  });
  assert.deepEqual(parseT3EventsConfig(undefined), DEFAULT_T3_EVENTS_CONFIG);
  assert.deepEqual(parseT3EventsConfig({}), DEFAULT_T3_EVENTS_CONFIG);
  assert.equal("events" in parseT3BridgeConfig({ enabled: true }), false, "no block means the disabled defaults");
  assert.equal("events" in parseT3BridgeConfig({ events: null }), false);
  assert.deepEqual(parseT3BridgeConfig({ events: {} }).events, DEFAULT_T3_EVENTS_CONFIG);
  assert.deepEqual(
    parseT3BridgeConfig({
      enabled: true,
      events: {
        enabled: true,
        quietWindowMs: 1000,
        maxCoalesceMs: 1000,
        webhookTimeoutMs: 5000,
        maxSubscriptionsPerPrincipal: 3,
        allowedWebhookHosts: [" Hooks.Example.NET. ", "api.x.ai"],
      },
    }).events,
    {
      enabled: true,
      quietWindowMs: 1000,
      maxCoalesceMs: 1000,
      webhookTimeoutMs: 5000,
      maxSubscriptionsPerPrincipal: 3,
      allowedWebhookHosts: ["hooks.example.net", "api.x.ai"],
    },
  );

  const configErrors: Array<[unknown, RegExp]> = [
    [[], /t3\.events in config\.json: expected an object/],
    [{ retries: 3 }, /t3\.events\.retries .*unknown setting/],
    [{ enabled: "yes" }, /t3\.events\.enabled .*expected a boolean/],
    [{ quietWindowMs: 0 }, /t3\.events\.quietWindowMs .*from 100 to 60000/],
    [{ webhookTimeoutMs: 1500.5 }, /t3\.events\.webhookTimeoutMs/],
    [{ maxSubscriptionsPerPrincipal: "10" }, /t3\.events\.maxSubscriptionsPerPrincipal/],
    [{ quietWindowMs: 3000, maxCoalesceMs: 2000 }, /maxCoalesceMs .*at least t3\.events\.quietWindowMs/],
    [{ allowedWebhookHosts: [] }, /allowedWebhookHosts .*non-empty array/],
    [{ allowedWebhookHosts: "hooks.example.net" }, /allowedWebhookHosts .*non-empty array/],
    [{ allowedWebhookHosts: ["https://hooks.example.net"] }, /allowedWebhookHosts entry/],
    [{ allowedWebhookHosts: ["hooks.example.net:443"] }, /allowedWebhookHosts entry/],
    [{ allowedWebhookHosts: [""] }, /allowedWebhookHosts entry/],
  ];
  for (const [events, message] of configErrors) {
    assert.throws(() => parseT3BridgeConfig({ events }), message, JSON.stringify(events));
  }
} finally {
  await rm(stateDir, { recursive: true, force: true });
}
