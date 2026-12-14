import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_T3_EVENTS_CONFIG } from "./config.js";
import { T3Bridge } from "./t3-bridge.js";
import { T3EventStore, type T3Milestone } from "./t3-events/store.js";
import { T3_EVENT_STREAM_NAMES, T3EventStreamFollower, type T3EventStreamGap } from "./t3-events/stream-follower.js";
import { FakeT3 } from "./testing/fake-t3.js";
import { forwarded, ok, pairingCount, waitFor } from "./testing/t3-checks.js";

const stateDir = await mkdtemp(join(tmpdir(), "devspace-t3-events-stream-"));
const fake = await FakeT3.start({ completionDelayMs: 5 });
const milestones: T3Milestone[] = [];
const gaps: T3EventStreamGap[] = [];
const bridges: T3Bridge[] = [];
let now = Date.now() + 60_000;
let store = new T3EventStore(stateDir);
let follower: T3EventStreamFollower | undefined;

function makeBridge(label = "devspace-event-tests"): T3Bridge {
  const bridge = new T3Bridge({
    config: {
      enabled: true,
      cliPath: fake.cliPath,
      runtimeFile: fake.runtimeFile,
      events: { ...DEFAULT_T3_EVENTS_CONFIG, enabled: true },
    },
    label,
    secretNames: [],
    eventStore: store,
    now: () => now,
  });
  bridges.push(bridge);

  return bridge;
}

function startFollower(bridge: T3Bridge): T3EventStreamFollower {
  const next = new T3EventStreamFollower({
    connection: bridge.eventStreamConnection(),
    store,
    onMilestone: (milestone) => milestones.push(milestone),
    onGap: (gap) => gaps.push(gap),
    initialBackoffMs: 10,
    maxBackoffMs: 40,
    now: () => now,
  });
  next.start();

  return next;
}

function event(type: string, id: string, details = {}): T3Milestone {
  return {
    id,
    type,
    occurredAt: new Date().toISOString(),
    projectId: "project:test",
    threadId: "thread:test",
    parentThreadId: null,
    isSubagentChild: false,
    actor: { type: "system" },
    ...details,
  };
}

function reader(bridge: T3Bridge, principalKey?: string, args: Record<string, unknown> = {}) {
  return ok((name, input = {}) => bridge.call(name, input, undefined, { principalKey }), "t3_inbox", args);
}

function events(data: Record<string, unknown>): T3Milestone[] {
  assert.ok(Array.isArray(data.recentEvents));

  return data.recentEvents as T3Milestone[];
}

async function eventRpc(bridge: T3Bridge, method: string, params: Record<string, unknown> = {}) {
  const response = await fetch(`${fake.origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await bridge.eventStreamConnection().getToken()}`,
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200);

  return (await response.json()).result;
}

try {
  let bridge = makeBridge();
  const discovered = await eventRpc(bridge, "server/discover");
  assert.equal(discovered.protocolVersion, "2026-07-28");
  assert.deepEqual(discovered.capabilities.extensions["io.modelcontextprotocol/events"], {});

  const listed = await eventRpc(bridge, "events/list");
  assert.equal(listed.events.length, 12);
  assert.deepEqual(
    listed.events.slice(0, 6).map(({ name }: { name: string }) => name),
    [...T3_EVENT_STREAM_NAMES],
  );

  const pollStart = await eventRpc(bridge, "events/poll", { name: "pr.watch_wake", cursor: null });
  follower = startFollower(bridge);
  await waitFor("all six SSE streams connected", () => follower?.connectedCount() === 6);
  assert.equal(pairingCount(fake), 1);

  const firstEpoch = fake.events.cursor().split(".")[0];
  const initial = [
    event("thread.run_settled", "initial-settled", { runId: "run:test", outcome: "completed" }),
    event("thread.needs_input", "initial-input", { requestId: "ask:test", kind: "user_input" }),
    event("thread.input_resolved", "initial-resolved", {
      requestId: "ask:test",
      kind: "user_input",
      resolution: "resolved",
    }),
    event("thread.guest_request", "initial-guest", { shareId: "share:test", guestMessageId: "guest:test" }),
    event("thread.guest_request_resolved", "initial-guest-resolved", {
      shareId: "share:test",
      guestMessageId: "guest:test",
      resolution: "sent",
    }),
    event("pr.watch_wake", "initial-pr", {
      summary: "Checks passed ✅",
      pullRequests: [],
      outcome: "completed",
      watchEnded: false,
    }),
  ];
  for (const milestone of initial) fake.events.publish(milestone);
  await waitFor("all milestone types ingested", () => milestones.length === 6);
  assert.deepEqual(
    store
      .listRecentEvents(0, 10)
      .map((entry) => entry.milestone.id)
      .sort(),
    initial.map(({ id }) => id).sort(),
  );
  assert.equal(gaps.length, 0);

  const polled = await eventRpc(bridge, "events/poll", { name: "pr.watch_wake", cursor: pollStart.cursor });
  assert.equal(polled.truncated, false);
  assert.deepEqual(
    polled.events.map(({ data }: { data: T3Milestone }) => data),
    [initial[5]],
  );

  // A heartbeat advances across a milestone that did not match this subscription.
  fake.events.publish(event("workflow.run_started", "unmatched"));
  const heartbeat = fake.events.cursor();
  fake.events.finishStream("pr.watch_wake", [{ method: "heartbeat", params: { cursor: heartbeat } }]);
  await waitFor("resumed from heartbeat position", () =>
    fake.events.openings.some(({ name, cursor }) => name === "pr.watch_wake" && cursor === heartbeat),
  );
  await waitFor("heartbeat-disconnected stream reconnected", () => follower?.connectedCount() === 6);

  // The fake emits duplicate milestone IDs at different positions to verify store-level dedup.
  const resume = store.getUpstreamCursor("pr.watch_wake");
  await follower.stop();
  await waitFor("SSE sockets closed after stop", () => fake.events.connectedCount() === 0);
  assert.equal(follower.connectedCount(), 0);

  fake.events.publish(initial[5]);
  fake.events.publish(event("pr.watch_wake", "offline-pr", { summary: "Wake while DevSpace was offline" }));
  follower = startFollower(bridge);
  await waitFor("offline milestone replayed on resume", () => milestones.some(({ id }) => id === "offline-pr"));
  assert.equal(milestones.filter(({ id }) => id === "initial-pr").length, 1);
  assert.ok(fake.events.openings.some(({ name, cursor }) => name === "pr.watch_wake" && cursor === resume));

  // A full T3 restart keeps the auth sessions, loses the ring and sends a gap on each stream.
  await fake.restart();
  await waitFor(
    "all streams reconnected after hub restart",
    () => follower?.connectedCount() === 6 && gaps.length === 1,
  );
  assert.equal(fake.events.openings.slice(-6).filter(({ truncated }) => truncated).length, 6);
  assert.equal(pairingCount(fake), 1);

  const stalePoll = await eventRpc(bridge, "events/poll", { name: "pr.watch_wake", cursor: pollStart.cursor });
  assert.equal(stalePoll.truncated, true);
  assert.deepEqual(stalePoll.events, []);

  // Reopen SQLite and replay another truncated cursor in the same epoch. The gap was durable.
  await follower.stop();
  store.close();
  store = new T3EventStore(stateDir);
  bridge = makeBridge();
  for (let index = 0; index < 257; index++) fake.events.publish(event("workflow.run_started", `rollover-${index}`));
  follower = startFollower(bridge);
  await waitFor("reconnected after DevSpace restart", () => follower?.connectedCount() === 6);
  assert.equal(fake.events.openings.slice(-6).filter(({ truncated }) => truncated).length, 6);
  assert.equal(gaps.length, 1);

  // An old connection overlaps the new epoch and delivers a late event and a stale gap marker.
  const heldName = "pr.watch_wake";
  const oldCursor = fake.events.cursor();
  fake.events.restart(heldName);
  await waitFor("five new-epoch streams active", () => follower?.connectedCount() === 5 && gaps.length === 2);
  fake.events.finishStream(heldName, [
    { method: "active", params: { cursor: `${firstEpoch}.9999`, truncated: true } },
    { method: "event", params: { cursor: oldCursor, data: event(heldName, "stale-pr") } },
  ]);
  await waitFor("held stream reconnected to current epoch", () => follower?.connectedCount() === 6);
  assert.equal(gaps.length, 2);
  assert.equal(
    milestones.some(({ id }) => id === "stale-pr"),
    false,
  );
  assert.ok(store.getUpstreamCursor(heldName)?.startsWith(fake.events.cursor().split(".")[0] + "."));

  // Every connection gets a 401 for the same revoked credential. They share one T3 CLI re-mint.
  const pairings = pairingCount(fake);
  fake.revokeAllSessions();
  fake.events.disconnect();
  await waitFor(
    "all streams recovered after concurrent 401 responses",
    () => fake.events.unauthorizedStreams >= 6 && follower?.connectedCount() === 6 && pairingCount(fake) > pairings,
  );
  assert.equal(pairingCount(fake), pairings + 1);

  // Separate principals and separate readers discover the same wake independently.
  now += 1;
  const baseline = await Promise.all([
    reader(bridge, "oauth:alpha"),
    reader(bridge, "oauth:beta"),
    reader(bridge, "oauth:alpha", { reader: "webhook" }),
  ]);
  for (const inbox of baseline) assert.ok(events(inbox).some(({ id }) => id === "offline-pr"));

  const { threadId } = fake.addThread({ title: "PR checks" });
  const pr = { host: "github.com", repository: "example/project", number: 42 };
  const details = {
    summary: "Checks passed ✅; ready to review",
    pullRequests: [pr],
    outcome: "completed",
    watchEnded: false,
  };
  now += 1;
  const { threadId: finishedThread } = fake.addThread({
    title: "Finished work",
    updatedAt: new Date(now).toISOString(),
    messages: [{ role: "assistant", text: "Done" }],
  });
  fake.publishPrWake(threadId, details);
  await waitFor("PR wake ingested", () => milestones.some(({ summary }) => summary === details.summary));
  for (const [principalKey, name] of [
    ["oauth:alpha", undefined],
    ["oauth:beta", undefined],
    ["oauth:alpha", "webhook"],
  ]) {
    const inbox = await reader(bridge, principalKey, { reader: name });
    const seen = events(inbox);
    assert.equal(seen.length, 1);
    assert.deepEqual(
      (inbox.new as Array<{ threadId: string }>).map((outcome) => outcome.threadId),
      [finishedThread],
    );
    assert.deepEqual(
      seen.map(({ summary, pullRequests, outcome, watchEnded }) => ({ summary, pullRequests, outcome, watchEnded })),
      [details],
    );
  }
  assert.deepEqual(events(await reader(bridge, "oauth:alpha")), []);

  // A late insert with the same timestamp and a smaller ID survives the cursor and process restart.
  const late = event("pr.watch_wake", "00-late");
  fake.events.publish(late);
  await waitFor("same-ms late milestone ingested", () => milestones.some(({ id }) => id === late.id));
  const inboxBridge = makeBridge("devspace-inbox-restart");
  const concurrent = await Promise.all([reader(inboxBridge, "oauth:alpha"), reader(inboxBridge, "oauth:alpha")]);
  assert.deepEqual(
    concurrent.map((page) => events(page).map(({ id }) => id)),
    [[late.id], []],
  );
  assert.deepEqual(
    concurrent.map((page) => page.new),
    [[], []],
  );

  // More than one result page can share the same millisecond without repeats or skipped IDs.
  const burst = Array.from({ length: 205 }, (_, i) => event("pr.watch_wake", `burst-${i}`));
  for (const milestone of burst) fake.events.publish(milestone);
  await waitFor("same-ms burst ingested", () => milestones.some(({ id }) => id === "burst-204"));
  const pages = [];
  for (let page = 0; page < 3; page++) pages.push(await reader(inboxBridge, "oauth:alpha"));
  assert.deepEqual(
    pages.flatMap((page) => events(page).map(({ id }) => id)),
    burst.map(({ id }) => id),
  );
  assert.deepEqual(
    pages.map((page) => page.recentEventsOmitted),
    [true, true, undefined],
  );
  assert.deepEqual(events(await reader(inboxBridge, "oauth:alpha")), []);

  for (let page = 0; page < 3; page++) await reader(bridge, "oauth:beta");
  now += 1;

  // A failed answer never starts suppression. A successful answer suppresses only its actor.
  const { threadId: questionThread } = fake.addThread({ title: "Question" });
  const { requestId } = fake.addQuestion(questionThread, { question: "Proceed?", options: ["Yes", "No"] });
  const request = await ok((name, args = {}) => bridge.call(name, args), "t3_pending_request", {
    action: "read",
    threadId: questionThread,
    requestId,
  });
  const questionId = (request.questions as Array<{ id: string }>)[0].id;
  const context = { principalKey: "oauth:alpha" };
  const responseArgs = { action: "respond", threadId: questionThread, requestId };
  const failed = await bridge.call("t3_pending_request", { ...responseArgs, answers: {} }, undefined, context);
  assert.equal(failed.isError, true);
  assert.equal(bridge.isSelfAction(requestId, context.principalKey), false);

  const responded = await bridge.call(
    "t3_pending_request",
    { ...responseArgs, answers: { [questionId]: "Yes" } },
    undefined,
    context,
  );
  assert.equal(responded.isError, undefined);
  assert.equal(bridge.isSelfAction(requestId, context.principalKey), true);
  assert.equal(bridge.isSelfAction(requestId, "oauth:beta"), false);

  await waitFor("question resolution ingested", () =>
    milestones.some((milestone) => milestone.type === "thread.input_resolved" && milestone.requestId === requestId),
  );
  const resolution = (milestone: T3Milestone) =>
    milestone.type === "thread.input_resolved" && milestone.requestId === requestId;
  assert.equal(events(await reader(bridge, context.principalKey)).some(resolution), false);

  const other = await reader(bridge, "oauth:beta");
  assert.equal(events(other).find(resolution)?.resolution, "resolved");

  now += 10 * 60 * 1000;
  assert.equal(bridge.isSelfAction(requestId, context.principalKey), false);

  // send_to_user is an activity item, spans pages, and is delivered after the turn settles.
  now = Date.now();
  const { threadId: progressThread } = fake.addThread({ title: "In progress", status: "running" });
  fake.sendToUser(progressThread, "Older update", new Date(Date.now() - 3_600_000).toISOString());
  const updates = ["First draft " + "🌿".repeat(900), ...Array.from({ length: 42 }, (_, i) => `Update ${i}`)];
  for (const update of updates) fake.sendToUser(progressThread, update);
  const bare = "Update from a bare MCP content array";
  fake.sendToUser(progressThread, bare, undefined, [{ type: "text", text: JSON.stringify({ sentMessage: bare }) }]);
  const beforeSettled = await reader(bridge, "oauth:during-turn");
  assert.ok(!(beforeSettled.new as Array<{ threadId: string }>).some((entry) => entry.threadId === progressThread));
  assert.equal(
    milestones.some(({ threadId: id }) => id === progressThread),
    false,
  );

  await delay(2);
  fake.completeTurn(progressThread, "Final reply");
  await waitFor("progress turn settled", () =>
    milestones.some(({ type, threadId: id }) => type === "thread.run_settled" && id === progressThread),
  );
  const inbox = await reader(bridge, undefined, { since: new Date(Date.now() - 600_000).toISOString() });
  const finished = (inbox.new as Array<{ threadId: string; preview?: string; updates?: string[] }>).find(
    (entry) => entry.threadId === progressThread,
  );
  assert.equal(finished?.preview, "Final reply");

  now = Date.now();
  const recoveryMark = fake.calls.length;
  const afterSettled = await reader(bridge, "oauth:during-turn");
  const recoveryPages = forwarded(fake, "t3_thread_read", recoveryMark).filter(
    (args) => args.threadId === progressThread && args.view === "activity" && args.itemId === undefined,
  );
  assert.equal(recoveryPages[0]?.beforePosition, undefined);
  assert.equal(recoveryPages[0]?.runLimit, 5);
  assert.equal(typeof recoveryPages[1]?.beforePosition, "number");
  assert.equal(recoveryPages[1]?.runLimit, undefined);

  const recovered = (afterSettled.new as Array<{ threadId: string; updates?: string[] }>).find(
    (entry) => entry.threadId === progressThread,
  );

  const historicalAt = now - 2 * 86_400_000;
  const historical = Array.from({ length: 105 }, (_, index) => event("pr.watch_wake", `historical-${index}`));
  for (const milestone of historical) {
    store.ingestMilestone("pr.watch_wake", fake.events.cursor(), milestone, historicalAt);
  }
  const historicalSince = new Date(historicalAt - 1).toISOString();
  const page = await reader(bridge, "oauth:historical", { since: historicalSince });
  const more = await reader(bridge, "oauth:historical", {
    since: historicalSince,
    recentEventsCursor: page.recentEventsCursor,
  });
  assert.equal(typeof page.recentEventsCursor, "string");
  assert.equal(store.getInboxCursor("oauth:historical", "default"), undefined);

  const mismatchedPage = await bridge.call("t3_inbox", {
    since: new Date(historicalAt - 2).toISOString(),
    recentEventsCursor: page.recentEventsCursor,
  });
  assert.equal(mismatchedPage.isError, true);

  const historicalIds = [...events(page), ...events(more)]
    .filter(({ id }) => id.startsWith("historical-"))
    .map(({ id }) => id);

  assert.deepEqual(
    {
      explicitUpdates: finished?.updates?.slice(-1),
      implicitUpdates: recovered?.updates?.slice(0, 1),
      distinctHistoricalEvents: new Set(historicalIds).size,
    },
    {
      explicitUpdates: [bare],
      implicitUpdates: ["Older update"],
      distinctHistoricalEvents: 105,
    },
  );
  assert.deepEqual(finished?.updates, [...updates, bare]);
  assert.deepEqual(recovered?.updates, ["Older update", ...updates, bare]);

  // The earlier events from other projects must not fill even the first page of a scoped read.
  const { projectId: p1 } = fake.addProject({ title: "Scoped P1" });
  const { projectId: p2 } = fake.addProject({ title: "Scoped P2" });
  const scopedEvents = Array.from({ length: 101 }, (_, index) =>
    event("pr.watch_wake", `scoped-${index}`, { projectId: p1 }),
  );
  for (const milestone of scopedEvents) {
    store.ingestMilestone("pr.watch_wake", fake.events.cursor(), milestone, historicalAt + 1);
  }
  const scopedArgs = { reader: "webhook", since: historicalSince, projectIds: [p1, p2] };
  const scopedFirst = await reader(bridge, "oauth:scoped", scopedArgs);
  assert.equal(scopedFirst.recentEventsOmitted, true);
  assert.deepEqual(events(scopedFirst), scopedEvents.slice(0, 100));

  const scopedNext = await reader(bridge, "oauth:scoped", {
    ...scopedArgs,
    projectIds: [p2, p1, p2],
    recentEventsCursor: scopedFirst.recentEventsCursor,
  });
  assert.deepEqual(events(scopedNext), scopedEvents.slice(100));
  assert.equal(scopedNext.recentEventsOmitted, undefined);

  const wrongScope = await bridge.call("t3_inbox", {
    ...scopedArgs,
    projectIds: [p2],
    recentEventsCursor: scopedFirst.recentEventsCursor,
  });
  assert.equal(wrongScope.isError, true);

  const unfilteredScope = await bridge.call("t3_inbox", {
    since: historicalSince,
    recentEventsCursor: scopedFirst.recentEventsCursor,
  });
  assert.equal(unfilteredScope.isError, true);

  const freshScoped = event("pr.watch_wake", "fresh-scoped", { projectId: p1 });
  store.ingestMilestone("pr.watch_wake", fake.events.cursor(), freshScoped, now);
  const scopedImplicit = { reader: "webhook", projectIds: [p1, p2] };
  assert.deepEqual(events(await reader(bridge, "oauth:scoped", scopedImplicit)), [freshScoped]);

  const reopenedBridge = makeBridge("devspace-scoped-inbox-restart");
  assert.deepEqual(
    events(await reader(reopenedBridge, "oauth:scoped", { ...scopedImplicit, projectIds: [p2, p1, p1] })),
    [],
  );
  assert.deepEqual(events(await reader(reopenedBridge, "oauth:scoped", { ...scopedImplicit, projectIds: [p1] })), [
    freshScoped,
  ]);

  const { projectId: cappedProject } = fake.addProject({ title: "Capped durable inbox" });
  const outcomes = Array.from({ length: 540 }, (_, index) =>
    fake.addThread({
      projectId: cappedProject,
      title: `Failed ${index}`,
      status: "failed",
      updatedAt: new Date(now - 10_000 + index).toISOString(),
    }),
  );
  for (let index = 0; index < 461; index++) {
    fake.addThread({
      projectId: cappedProject,
      title: `Idle ${index}`,
      updatedAt: new Date(now - 20_000).toISOString(),
    });
  }
  const cappedArgs = { reader: "webhook", projectIds: [cappedProject], limit: 20 };
  const reportedOutcomes = [];
  for (let offset = 0; offset < outcomes.length; offset += cappedArgs.limit) {
    const inbox = await reader(bridge, "oauth:scoped", cappedArgs);
    assert.equal(inbox.needsYouIncomplete, true);

    reportedOutcomes.push(...(inbox.new as Array<{ threadId: string }>).map(({ threadId }) => threadId));
  }
  assert.deepEqual(reportedOutcomes, outcomes.map(({ threadId }) => threadId).reverse());
  assert.deepEqual((await reader(reopenedBridge, "oauth:scoped", cappedArgs)).new, []);

  // A stream that had no matches before DevSpace restarted still needs to replay its first wake.
  await follower.stop();
  store.close();
  const quietDir = join(stateDir, "quiet");
  store = new T3EventStore(quietDir);
  follower = startFollower(bridge);
  await waitFor("new DevSpace following a quiet hub", () => follower?.connectedCount() === 6);
  const quietCursor = fake.events.cursor();
  await follower.stop();
  store.close();
  const firstWake = event("pr.watch_wake", "first-offline-wake", { summary: "First wake while offline" });
  fake.events.publish(firstWake);
  store = new T3EventStore(quietDir);
  follower = startFollower(bridge);
  await waitFor("resumed after quiet DevSpace restarted", () => follower?.connectedCount() === 6);
  const reopen = fake.events.openings.slice(-6).find(({ name }) => name === "pr.watch_wake");
  assert.equal(reopen?.cursor, quietCursor);

  await waitFor("first offline wake ingested", () => milestones.some(({ id }) => id === firstWake.id));
  process.stdout.write("t3-events-stream.test passed\n");
} finally {
  await follower?.stop();
  await Promise.all(bridges.map((bridge) => bridge.close()));
  store.close();
  await fake.stop();
  await rm(stateDir, { recursive: true, force: true });
}
