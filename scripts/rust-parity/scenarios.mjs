import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./fixture.mjs";
import { assertOwner, client } from "./wire.mjs";

async function call(api, name, args = {}, expectError = false) {
  const result = await api.request("tools/call", { name, arguments: args });
  assert.equal(result.isError ?? false, expectError, name);

  return result;
}

export async function workspace({ project, home, issue }, api, report) {
  report.open = await call(api, "open_workspace", { path: project, machine: "here" });
  const { workspaceId, machine, agentsFiles } = report.open.structuredContent;
  assert.ok(workspaceId);
  assert.equal(machine.id, "local");
  assert.ok(agentsFiles.some((file) => file.content.includes("Use synthetic data only.")));

  for (const view of [report.open.structuredContent, report.open._meta.card]) {
    const { runtime } = view.capabilities;
    const shared = ["DEVSPACE_OAUTH_OWNER_TOKEN"];
    assert.deepEqual(runtime.filteredSecretNames, issue ? ["DEVSPACE_GRANT_STATUS_SECRET_FILE", ...shared] : shared);

    runtime.filteredSecretNames = shared;
  }

  const run = (name, args, expectError) => call(api, name, { workspaceId, ...args }, expectError);
  report.read = await run("read", { path: "note.txt" });
  assert.equal(report.read.content[0].text, "alpha\n");

  report.outside = await run("read", { path: "../outside.txt" }, true);
  assert.ok(!JSON.stringify(report.outside).includes("outside fixture contents"));

  report.write = await run("write", { path: "new.txt", content: "new\n" });
  report.edit = await run("edit", { path: "note.txt", edits: [{ oldText: "alpha", newText: "beta" }] });
  report.multi = await run("multi_read", { reads: [{ path: "note.txt" }, { path: "new.txt" }] });
  assert.equal(readFileSync(join(project, "note.txt"), "utf8"), "beta\n");
  assert.equal(readFileSync(join(project, "new.txt"), "utf8"), "new\n");

  report.preview = await run("show_changes", { markReviewed: false });
  assert.equal(report.preview.structuredContent.summary.files, 2);

  report.review = await run("show_changes", { markReviewed: true });
  assert.deepEqual(report.review.structuredContent, report.preview.structuredContent);

  report.reviewed = await run("show_changes");
  assert.equal(report.reviewed.structuredContent.summary.files, 0);

  report.list = await run("ls", { path: "." });
  report.glob = await run("glob", { pattern: "*.txt" });
  report.grep = await run("grep", { pattern: "beta", include: "*.txt" });
  report.shell = await run("bash", { command: "printf done" });
  assert.equal(report.shell.content[0].text, "done");

  report.missing = await run("read", { path: "missing.txt" }, true);
  assert.equal(report.missing._meta.card.isError, issue ? true : undefined);

  delete report.missing._meta.card.isError;
  report.activity = await run("workspace_activity", { limit: 2 });
  const [start, end] = report.activity.structuredContent.events;
  assert.equal(start.operationId, end.operationId);
  assert.deepEqual([start.status, end.status], ["running", "error"]);

  report.increment = await run("workspace_activity", { afterSeq: end.seq, waitMs: 0 });
  assert.deepEqual(report.increment.structuredContent.events, []);

  const pidFile = join(home, "cancel.pid");
  await api.cancel(
    "bash",
    { workspaceId, command: 'echo $$ > "$HOME/cancel.pid" && exec sleep 45' },
    async () => {
      await until("shell start", () => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0);
    },
    async () => {
      const pid = Number(readFileSync(pidFile, "utf8"));
      await until("shell cancellation", () => {
        try {
          process.kill(pid, 0);
        } catch (error) {
          return error.code === "ESRCH";
        }

        return false;
      });
    },
  );

  return workspaceId;
}

export async function bridges({ origin, tokens }, api, report) {
  report.sky = await call(api, "list_resources", { surface: "phone", resource: "devices", target: "desktop" });
  assert.deepEqual(report.sky.structuredContent.request, { surface: "phone", resource: "devices" });

  const another = client(origin, tokens[0]);
  await another.initialize();
  const js = (session) => call(session, "js", { code: "fixture" });
  report.repl = [await js(api), await js(api), await js(another), await call(api, "js_reset"), await js(api)];
  assert.deepEqual(
    report.repl.map((reply) => reply.structuredContent.calls),
    [1, 2, 1, 0, 1],
  );
}

// Required is a set. Check the effect of omitting each member before comparing the four reordered lists.
const pairedInputs = [
  ["t3_thread_organize", "action", { action: "pin" }],
  ["t3_thread_update", "action", { action: "rename", title: "Renamed", clientRequestId: "fixture" }],
  ["link_pull_requests", "urls", { urls: ["https://example.invalid/fixture"] }],
  ["unlink_pull_requests", "states", { states: ["closed"] }],
];

export async function forms({ fake, bridgeCalls }, api, report) {
  for (const [name, args] of [
    ["phone_storage", { limit: 1 }],
    ["phone_storage", { limit: Number.MAX_SAFE_INTEGER }],
    ["browser_input", { urls: ["about:blank"] }],
    ["observe", { include_accessibility: true }],
    ["desktop_action", { point: { x: 1, y: 2, extra: "kept" } }],
  ]) {
    const result = await call(api, name, { ...args, unknown: "dropped" });
    assert.deepEqual(result.structuredContent.request, args, name);
  }
  const recorded = () => readFileSync(bridgeCalls, "utf8");
  assert.ok(recorded().includes("js\n") && recorded().includes("list_resources\n"));

  const invalid = {
    required: ["list_resources", { surface: "phone" }],
    enum: ["list_resources", { resource: "devices", surface: "bogus" }],
    minimum: ["phone_storage", { limit: 0 }],
    integer: ["phone_storage", { limit: 1.5 }],
    overflow: ["phone_storage", { limit: 2 ** 53 }],
    array: ["browser_input", { urls: [22] }],
    boolean: ["observe", { include_accessibility: "yes" }],
    js: ["js", { code: 23 }],
  };
  for (const [name, key, args] of pairedInputs) {
    const required = report.tools[name].inputSchema.required;
    assert.deepEqual(required.sort(), ["threadId", key].sort());

    invalid[name + ".threadId"] = [name, args];
    invalid[name + "." + key] = [name, { threadId: "fixture" }];
  }
  report.forms = {};
  for (const [label, [name, args]] of Object.entries(invalid)) {
    const before = recorded();
    const count = fake.calls.length;
    const result = await api.request("tools/call", { name, arguments: args });
    report.forms[label] = {
      validation:
        result.isError === true &&
        result.content[0]?.text.startsWith(`Input validation error: Invalid arguments for tool ${name}: `),
      forwarded: recorded() !== before || fake.calls.length !== count,
    };
  }
}

// Both representations are part of the T3 contract. Compare JSON structurally, including the text mirror.
async function t3(api, name, args) {
  const result = await call(api, name, args);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);

  result.content[0].text = result.structuredContent;

  return result;
}

const streams = [
  "thread.run_settled",
  "thread.needs_input",
  "thread.input_resolved",
  "thread.guest_request",
  "thread.guest_request_resolved",
  "pr.watch_wake",
].sort();
async function connected(fake, mark = 0) {
  await until(
    "event streams",
    () => fake.events.connectedCount() === streams.length && fake.events.openings.length >= mark + streams.length,
  );
  const openings = fake.events.openings.slice(mark);
  assert.deepEqual(openings.map((item) => item.name).sort(), streams);

  if (mark)
    assert.ok(
      openings.every((item) => item.cursor && !item.truncated),
      "resume every stream",
    );
}

async function inbox(api, threadId, expected) {
  const result = await t3(api, "t3_inbox", { reader: "parity" });
  const ids = expected ? [threadId] : [];
  assert.deepEqual(
    result.structuredContent.new.map((row) => row.threadId),
    ids,
  );
  assert.deepEqual(
    result.structuredContent.recentEvents.map((row) => row.threadId),
    ids,
  );

  return result;
}

export async function events({ origin, tokens, fake }, api, report) {
  await connected(fake);
  await until("gateway event health", async () => {
    const response = await fetch(origin + "/healthz", { redirect: "error", signal: AbortSignal.timeout(3000) });
    const { sourceCommit, ...health } = await response.json();
    assert.ok(sourceCommit);

    report.health = health;

    return health.t3EventsUpstreamConnected === streams.length;
  });
  const thread = fake.addThread({ title: "Fixture", status: "running" });
  await api.cancel(
    "t3_thread_wait",
    { ...thread, timeoutMs: 30000 },
    () => until("T3 wait", () => fake.calls.some((entry) => entry.tool === "t3_thread_wait")),
    () => until("T3 cancellation", () => fake.cancelledCalls.includes("t3_thread_wait")),
  );

  const mark = fake.events.openings.length;
  const since = new Date(Date.now() - 10000).toISOString();
  fake.events.disconnect();
  fake.completeTurn(thread.threadId, "ready");
  await connected(fake, mark);
  await until("replayed event", async () => {
    const result = await t3(api, "t3_inbox", { reader: "probe", since });

    return result.structuredContent.recentEvents.some((row) => row.threadId === thread.threadId);
  });

  report.thread = await t3(api, "t3_thread_read", thread);
  assert.equal(report.thread.structuredContent.items[0].text, "ready");

  await fake.setAvailable(false);
  try {
    report.unavailable = await call(api, "t3_inbox", { reader: "parity" }, true);
    assert.deepEqual(
      (await api.request("tools/list")).tools.map((tool) => tool.name).sort(),
      Object.keys(report.tools).sort(),
    );
  } finally {
    await fake.setAvailable(true);
  }
  report.first = await inbox(api, thread.threadId, true);
  report.repeat = await inbox(api, thread.threadId, false);
  const other = client(origin, tokens[1]);
  await other.initialize();
  report.independent = await inbox(other, thread.threadId, true);
  const same = client(origin, tokens[0]);
  await same.initialize();
  report.same = await inbox(same, thread.threadId, false);
  await until("T3 reconnect", () => fake.events.connectedCount() === streams.length);

  return thread.threadId;
}

export async function resume({ origin, tokens, fake, restart }, api, report, workspaceId, threadId) {
  const mark = fake.events.openings.length;
  await restart();
  assert.equal((await api.send("ping")).status, 404);

  const fresh = client(origin, tokens[0]);
  await fresh.initialize();
  await connected(fake, mark);
  report.resumed = await inbox(fresh, threadId, false);
  report.persisted = await call(fresh, "show_changes", { workspaceId });
  assert.equal(report.persisted.structuredContent.summary.files, 0);

  report.initial = await call(fresh, "show_changes", { workspaceId, since: "workspace_open", markReviewed: false });
  assert.deepEqual(report.initial.structuredContent, report.review.structuredContent);

  report.close = await call(fresh, "close_workspace", { workspaceId });

  // Exercise the same forms with both required fields, after the reader checks.
  for (const [name, , fields] of pairedInputs) {
    const args = { threadId, ...fields };
    const before = fake.calls.length;
    report[name] = await t3(fresh, name, args);
    assert.deepEqual(
      fake.calls.slice(before).map(({ tool, args }) => ({ tool, args })),
      [{ tool: name, args }],
    );
  }
}

// A refreshed token for one grant must continue the same reader. A second grant starts fresh.
export async function identity({ origin, issue }, threadId) {
  for (const [label, token] of [
    ["signature", issue({}, generateKeyPairSync("ed25519").privateKey)],
    ["aud", issue({ aud: origin + "/other" })],
    ["iss", issue({ iss: origin })],
    ["exp", issue({ exp: 1 })],
    ["client_id", issue({ client_id: "static-key:sample" })],
    ["jti", issue({ jti: "devspace-legacy-chain:sample" })],
  ]) {
    const response = await fetch(origin + "/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    assert.equal(response.status, 401, label);
  }
  for (const [grant_id, expected] of [
    ["grant-a", true],
    ["grant-a", false],
    ["grant-b", true],
  ]) {
    const reader = client(origin, issue({ grant_id }));
    await reader.initialize();
    if (grant_id === "grant-a" && expected)
      await assertOwner(origin, reader, issue({ grant_id: "grant-b" }), issue({ grant_id }));
    await inbox(reader, threadId, expected);
  }
}
