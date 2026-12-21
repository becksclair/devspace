// Run from the repository root with: bun run tsx scripts/rust-t3/check.ts
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { registerT3Tools, T3Bridge, t3SessionLabel, T3_UNREACHABLE_MESSAGE } from "../../src/t3-bridge.js";
import { FakeT3 } from "../../src/testing/fake-t3.js";
import * as checks from "../../src/testing/t3-checks.js";
import { runScenarios } from "../../src/testing/t3-scenarios.js";
import { checkFleet, checkFleetMoves, checkFleetPaging, checkFleetRestart } from "./fleet.js";

type Json = Record<string, unknown>;

const cargo = execFileSync(
  "cargo",
  ["build", "--locked", "-p", "devspace-t3", "--example", "fake-t3-bridge", "--message-format=json"],
  { encoding: "utf8" },
);
const binary = cargo
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .find((item) => item.target?.name === "fake-t3-bridge" && item.executable)?.executable;
assert.ok(binary);

async function fixture(
  events: boolean,
  test: (fake: FakeT3, adapter: ReturnType<typeof driver>, label: string) => Promise<void>,
) {
  const fake = await FakeT3.start({ sleepScaleMs: 100 });
  const label = t3SessionLabel(fake.home);
  const bridge = driver(fake, events);
  try {
    await test(fake, bridge, label);
    bridge.verify();
  } finally {
    try {
      await bridge.close();
    } finally {
      await fake.stop();
    }
  }
}

function driver(fake: FakeT3, events: boolean, settings: Json = {}) {
  const config = { enabled: true, cliPath: fake.cliPath, runtimeFile: fake.runtimeFile, ...settings };
  const child = spawn(binary, [], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TZ: process.env.TZ,
      TEST_SECRET: "fixture",
      GH_TOKEN: "fixture",
      DEVSPACE_OAUTH_OWNER_TOKEN: "fixture",
      FAKE_NODE_TOKEN: "fixture",
    },
  });
  const outputs: string[] = [];
  const pending = new Map<number, (value: unknown) => void>();
  const exit = once(child, "close");
  child.on("close", () => assert.equal(pending.size, 0, "Rust adapter exited mid-call"));
  child.stderr.setEncoding("utf8").on("data", (line) => outputs.push(line));
  child.stdin.write(JSON.stringify({ config, home: fake.home, events }) + "\n");
  createInterface({ input: child.stdout }).on("line", (line) => {
    outputs.push(line);
    const { id, result } = JSON.parse(line);
    pending.get(id)!(result);
    pending.delete(id);
  });
  let id = 0;
  function send<T>(name: string, args: Json = {}, principal = "default"): Promise<T> {
    id++;
    const result = new Promise<T>((resolve) => pending.set(id, (value) => resolve(value as T)));
    child.stdin.write(JSON.stringify({ id, name, args, principal }) + "\n");

    return result;
  }
  const call: checks.T3Call = (name, args) => send(name, args);
  const catalog = () => send<checks.CatalogTool[]>("catalog");

  return {
    call,
    catalog,
    send,
    config,
    cancel: () => child.stdin.write(JSON.stringify({ cancel: id }) + "\n"),
    async close() {
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0);
      assert.equal(fake.liveSessions(t3SessionLabel(fake.home)), 0);
    },
    verify(...secrets: string[]) {
      for (const secret of secrets) assert.ok(!outputs.some((line) => line.includes(secret)));
      checks.checkCliEnvironment(fake, "TEST_SECRET");
      checks.checkNoSecrets(fake, outputs);
      for (const row of fake.cliInvocations)
        assert.ok(!row.envNames.some((k) => ["DEVSPACE_OAUTH_OWNER_TOKEN", "FAKE_NODE_TOKEN"].includes(k)));
    },
  };
}

const watchdog = setTimeout(() => {
  console.error("Rust T3 suite timed out");
  process.exit(1);
}, 150_000);
watchdog.unref();

await fixture(false, async (fake, bridge) => {
  const { call } = bridge;
  const { projectId } = fake.addProject({ title: "Title lookup" });
  fake.addThread({ title: "Uncached project", projectId, status: "running" });

  const task = await checks.ok(call, "schedule_task", {
    projectId,
    enabled: false,
    prompt: "Synthetic scheduled task",
    schedule: { type: "once", runAt: new Date(Date.now() + 86400000).toISOString() },
  });
  assert.equal(Object.hasOwn(task, "tasks"), false, "schedule_task must not add a tasks field");

  const release = fake.holdNextResponse("t3_project_list");
  const pending = call("t3_thread_list", { projectId });
  try {
    await checks.waitFor("project title lookup", () => checks.forwarded(fake, "t3_project_list", 0).length === 1);
    bridge.cancel();
    await pending;
  } finally {
    release();
  }
  const listing = await checks.ok(call, "t3_thread_list", { projectId });
  assert.equal((listing.threads as Json[])[0].project, "Title lookup", "cancellation must not cache a missing title");

  for (const since of ["2026-12-01", "2026-12-01T00:00Z", "2026-12-01T00:00:00", "2026-12-01T00:00:00+0200"]) {
    const inbox = await checks.ok(call, "t3_inbox", { since });
    assert.equal(inbox.since, new Date(since).toISOString(), since);
  }
  console.log("ok - cancelled title loads, schedule result shape and ISO inbox timestamps");
});

await fixture(false, async (fake, bridge, label) => {
  const { call, catalog, config } = bridge;
  // Compare the actual SDK wire descriptors, including JSON Schema conversion.
  const oracle = async () => {
    const ts = new T3Bridge({ label: "fixture-oracle", config, secretNames: [] });
    const server = new McpServer({ name: "fixture", version: "1" });
    const client = new Client({ name: "fixture", version: "1" });
    try {
      await registerT3Tools(server, ts, "standard");
      const [input, output] = InMemoryTransport.createLinkedPair();
      await server.connect(output);
      await client.connect(input);

      return JSON.parse(JSON.stringify((await client.listTools()).tools)) as checks.CatalogTool[];
    } finally {
      await client.close();
      await server.close();
      await ts.close();
    }
  };
  function normalized(tools: checks.CatalogTool[]) {
    return tools.map((tool) => {
      const schema = structuredClone(tool.inputSchema);
      if (Array.isArray(schema.required)) schema.required.sort();

      return { ...tool, inputSchema: schema };
    });
  }
  await fake.setAvailable(false);
  try {
    const offline = await catalog();
    checks.checkCatalog(offline, { annotationProfile: "standard", live: false });
    assert.deepEqual(offline, await oracle());
    assert.equal(await checks.fails(call, "t3_project_list"), T3_UNREACHABLE_MESSAGE);

    for (const tool of offline)
      assert.match(await checks.fails(call, tool.name, { environmentId: "other" }), /environmentId is not supported/);
    assert.equal(fake.cliInvocations.length, 0);
  } finally {
    await fake.setAvailable(true);
  }

  await checks.ok(call, "t3_project_list");
  await checks.waitFor("catalog recovery", async () =>
    (await catalog()).some((t) => t.name === "t3_thread_launch" && (t.inputSchema.properties as Json).message),
  );
  const tools = await catalog();
  checks.checkCatalog(tools, { annotationProfile: "standard" });
  assert.deepEqual(normalized(tools), normalized(await oracle()));
  assert.equal(checks.pairingCount(fake, label), 1);

  console.log("ok - offline fallback, live recovery, full catalog parity");

  const projectName = "devspace-fixture";
  fake.addProject({ title: projectName });
  await checks.checkInbox(call, fake);
  await checks.checkInboxOmitted(call, fake);
  await checks.checkListing(call, fake);
  await checks.checkReading(call, fake);
  await checks.checkShaping(call, fake);
  await checks.checkThreadUpdate(call, fake);
  const project = await checks.checkProjects(call, fake);
  await checks.checkScheduledTasks(call, fake, String(project.projectId));
  await checks.checkPullRequests(call, fake);
  await checks.checkThreadConfigureAndTransfer(call, fake);
  await checks.checkWorkspaceReads(call, fake);
  await checks.checkEnvironmentRejected(call, fake);
  await checks.checkWatchScope(call, fake);
  await checks.checkFullAccessMint(fake, label, ["TEST_SECRET"]);
  console.log("ok - shaped calls and results, project and repository boundaries, full-access mint");

  const client = {
    callTool: ({ name, arguments: args }: { name: string; arguments: Json }) => call(name, args),
  } as Client;
  const results = await runScenarios({
    kind: "fake",
    client,
    stamp: "rust-" + Date.now(),
    projectName,
    timeoutMs: 20000,
    workDir: join(fake.home, "scenarios"),
  });
  assert.equal(results.length, 11);

  for (const result of results) assert.ok(result.ok, result.id + " " + result.error);
  console.log("ok - S1 through S11");

  await checks.checkCredentialRecovery(call, fake, label);
  await checks.checkUnavailable(call, fake, async () => (await catalog()).map((t) => t.name));
  await checks.checkRestart(call, fake);
  await checks.checkDroppedLaunch(call, fake);
  await checks.checkNoBlindRetry(call, fake);
  await checks.checkPhase2Retries(call, fake);
  await checks.checkExpansionRetries(call, fake);
  const before = checks.pairingCount(fake, label);
  assert.equal(await bridge.send("refresh"), true);
  assert.equal(checks.pairingCount(fake, label), before + 1);

  console.log("ok - credential recovery, restart, retry safety and concurrent refresh");

  const { threadId } = fake.addThread({ title: "Cancel waiting", status: "running" });
  const mark = fake.calls.length;
  const wait = checks.fails(call, "t3_thread_wait", { threadId, timeoutMs: 25000 });
  await checks.waitFor("wait started", () => checks.forwarded(fake, "t3_thread_wait", mark).length > 0);
  bridge.cancel();
  await wait;
  await checks.waitFor("upstream cancelled", () => fake.cancelledCalls.includes("t3_thread_wait"));
  assert.equal(checks.forwarded(fake, "t3_thread_wait", mark).length, 1);
  assert.match(
    await checks.fails(call, "t3_project_list", { limit: "invalid" }),
    /^T3 Code could not run t3_project_list/,
  );

  fake.setToolDescription("schedule_task", checks.REWORDED_SCHEDULE_TASK);
  await fake.restart();
  await checks.ok(call, "t3_project_list");
  await checks.waitFor(
    "new catalog",
    async () =>
      (await catalog()).find((t) => t.name === "schedule_task")?.description !==
      tools.find((t) => t.name === "schedule_task")?.description,
  );
  checks.checkRewordedCatalog(await catalog());
  console.log("ok - cancellation, protocol errors and description refresh");
});

await fixture(false, async (fake, { call }) => {
  await checks.checkInboxCompleteness(call, fake);
  console.log("ok - bounded active inspection and inbox pagination");
});

await fixture(true, async (fake, { call, catalog, send }) => {
  const props = (await catalog()).find((t) => t.name === "t3_inbox")!.inputSchema.properties as Json;
  assert.ok(props.reader && props.recentEventsCursor);

  const { projectId } = fake.addProject({ title: "Selected" });
  const other = fake.addProject({ title: "Other" });
  const { threadId } = fake.addThread({ title: "Workflow", projectId, status: "running" });
  fake.addThread({ title: "Unrelated", projectId: other.projectId, status: "failed" });
  const scoped = { projectIds: [projectId] };
  const read = (args: Json = {}, principal = "reader-a") =>
    checks.ok((name, input) => send(name, input, principal), "t3_inbox", args);
  fake.sendToUser(threadId, "Earlier", new Date(Date.now() - 3600000).toISOString());
  const updates = ["Draft " + "🌿".repeat(900), ...Array.from({ length: 42 }, (_, i) => "Update " + i)];
  for (const text of updates) fake.sendToUser(threadId, text);
  fake.sendToUser(threadId, "Bare", undefined, [{ type: "text", text: JSON.stringify({ sentMessage: "Bare" }) }]);
  await read(scoped);
  await delay(4);
  fake.completeTurn(threadId, "Done");
  const pair = await Promise.all([read(scoped), read({ projectIds: [" " + projectId, projectId] })]);
  const rows = pair.flatMap((r) => r.new as Json[]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].preview, "Done");
  assert.deepEqual(rows[0].updates, ["Earlier", ...updates, "Bare"]);

  const explicit = await read({ ...scoped, since: new Date(Date.now() - 60000).toISOString() });
  assert.deepEqual((explicit.new as Json[])[0].updates, [...updates, "Bare"]);
  assert.equal(((await read({ ...scoped, reader: "webhook" })).new as Json[]).length, 1);
  assert.equal(((await read(scoped, "reader-b")).new as Json[]).length, 1);
  assert.equal(((await read()).new as Json[]).length, 2);

  for (const projectIds of [[], [42], ["  "], null])
    assert.match(await checks.fails(call, "t3_inbox", { projectIds }), /projectIds/);

  const question = fake.addThread({ title: "Question", projectId, status: "running" });
  const { requestId } = fake.addQuestion(question.threadId, { question: "Proceed?", options: ["Yes", "No"] });
  const args = { threadId: question.threadId, requestId, action: "respond" };
  const actor: checks.T3Call = (name, input) => send(name, input, "reader-a");
  await checks.fails(actor, "t3_pending_request", { ...args, answers: {} });
  const at = Date.now() - 50;
  const since = new Date(at - 1).toISOString();
  const resolved = { type: "thread.input_resolved", requestId, projectId };
  await send("seed", { at, events: [resolved] });
  assert.deepEqual((await read({ ...scoped, since })).recentEvents, [resolved]);

  await checks.ok(actor, "t3_pending_request", { ...args, answers: { "Proceed?": "Yes" } });
  assert.deepEqual((await read({ ...scoped, since })).recentEvents, []);
  assert.deepEqual((await read({ ...scoped, since }, "reader-b")).recentEvents, [resolved]);

  const events = Array.from({ length: 101 }, (_, index) => ({ index, projectId, type: "thread.run_settled" }));
  await send("seed", { at, events: [...events, { type: "thread.run_settled", projectId: other.projectId }] });
  const first = await read({ ...scoped, since });
  const recentEventsCursor = first.recentEventsCursor;
  assert.equal(first.recentEventsOmitted, true);
  assert.deepEqual(first.recentEvents, events.slice(0, 99));

  const next = await read({ ...scoped, since, recentEventsCursor });
  assert.deepEqual(next.recentEvents, events.slice(99));
  assert.equal(next.recentEventsOmitted, undefined);

  await checks.fails(actor, "t3_inbox", { projectIds: [other.projectId], since, recentEventsCursor });
  await checks.fails(actor, "t3_inbox", { ...scoped, recentEventsCursor });
  const implicit = { ...scoped, reader: "pages" };
  assert.deepEqual((await read(implicit)).recentEvents, events.slice(0, 99));
  assert.deepEqual((await read(implicit)).recentEvents, events.slice(99));
  assert.deepEqual((await read(implicit)).recentEvents, []);

  console.log("ok - scoped readers, tied event timestamps, self actions, settled-run and UTF-16 update recovery");
});

const machines = await Promise.all([FakeT3.start(), FakeT3.start(), FakeT3.start()]);
const [local, remote, excluded] = machines;
local.setMachine({ label: "desk" });
remote.setMachine({ label: "server" });
local.addEnvironmentLink({ label: "server", peer: remote });
local.addEnvironmentLink({ label: "excluded", peer: excluded });
const environments = { [remote.environmentId]: {} };
try {
  const fleet = driver(local, true, { environments });
  try {
    await checkFleet({ local, remote, excluded, call: fleet.call, catalog: fleet.catalog });
    await checkFleetPaging(local, remote, fleet.call, (since) =>
      fleet.send("linked-threads", { environmentId: remote.environmentId, since }),
    );
    fleet.verify();
  } finally {
    await fleet.close();
  }

  const restarted = driver(local, true, { environments });
  try {
    const seed = (events: Json[]) => restarted.send("seed", { at: Date.now() - 50, events });
    await checkFleetRestart({ local, remote, call: restarted.call, seed });
  } finally {
    await restarted.close();
  }

  remote.addEnvironmentLink({ label: "desk", peer: local });
  const tokenFile = join(local.home, "server-session");
  const session = { url: remote.origin, tokenFile };
  const moving = driver(local, false, { environments: { [remote.environmentId]: { session } } });
  try {
    await checkFleetMoves({ local, remote, excluded, call: moving.call, catalog: moving.catalog, tokenFile });
    moving.verify(...remote.issuedSecrets());
  } finally {
    await moving.close();
  }
} finally {
  await Promise.all(machines.map((machine) => machine.stop()));
}
