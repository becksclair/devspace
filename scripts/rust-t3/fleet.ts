// Two linked machines behind one bridge, and a third that is linked but not in `t3.environments`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import type { FakeT3 } from "../../src/testing/fake-t3.js";
import * as checks from "../../src/testing/t3-checks.js";

type Json = Record<string, unknown>;

export interface Fleet {
  local: FakeT3;
  remote: FakeT3;
  /** Linked in T3 Code, but not a machine DevSpace may use. */
  excluded: FakeT3;
  call: checks.T3Call;
  catalog: () => Promise<checks.CatalogTool[]>;
}

export interface FleetRestart extends Pick<Fleet, "local" | "remote" | "call"> {
  /** Stores milestones as if T3 had just reported them. */
  seed: (events: Json[]) => Promise<unknown>;
}

const REPOSITORY = "https://github.com/example/shared.git";
const rows = (value: unknown) => value as Json[];
const ids = (value: unknown, key = "threadId") => rows(value).map((row) => row[key]);
/** The launches that ran on `fake`, without those it forwarded. */
const launches = (fake: FakeT3) =>
  fake.calls.filter((entry) => entry.tool === "t3_thread_launch" && entry.args.environmentId === undefined);

export async function checkFleetPaging(
  local: FakeT3,
  remote: FakeT3,
  call: checks.T3Call,
  linkedThreads: (since: number) => Promise<Json[]>,
) {
  const since = Date.now() + 1_000;
  const then = (order: number) => new Date(since + 1_000 - order).toISOString();
  const add = (fake: FakeT3, title: string, order: number) =>
    fake.addThread({ title, updatedAt: then(order) }).threadId;
  const long = "Byte budget " + "字".repeat(6_000);

  const first = add(local, long, 1);
  const second = add(local, long, 2);
  const third = add(remote, long, 3);
  const found: unknown[] = [];
  let cursor: unknown;
  for (let index = 0; index < 3; index++) {
    const mark = local.calls.length;
    const page = await checks.ok(call, "t3_thread_list", {
      titleContains: "Byte budget",
      limit: 3,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(checks.forwarded(local, "t3_thread_list", mark).length <= 2, "one list request per host per page");

    found.push(...ids(page.threads));
    cursor = page.nextCursor;
    if (cursor === null) break;
  }
  assert.deepEqual(found, [first, second, third]);
  assert.equal(cursor, null);

  local.omitThreadListShell(add(local, "Sparse first", 1));
  const middle = add(local, "Sparse middle", 2);
  const later = add(local, "Sparse later", 4);
  const newest = add(remote, "Sparse newest", 0);
  const early = add(remote, "Sparse early", 1);
  const sparse = await checks.ok(call, "t3_thread_list", { titleContains: "Sparse", limit: 3 });
  assert.deepEqual(ids(sparse.threads), [newest, early, middle]);

  const tail = await checks.ok(call, "t3_thread_list", {
    titleContains: "Sparse",
    limit: 1,
    cursor: sparse.nextCursor,
  });
  assert.deepEqual(ids(tail.threads), [later]);
  assert.equal(tail.nextCursor, null);

  const single = await checks.ok(call, "t3_thread_list", { titleContains: "Sparse", environmentId: "desk", limit: 1 });
  assert.deepEqual(ids(single.threads), []);
  assert.ok(single.nextCursor, "an empty native page carries its advanced cursor");

  const next = await checks.ok(call, "t3_thread_list", {
    titleContains: "Sparse",
    environmentId: "desk",
    limit: 1,
    cursor: single.nextCursor,
  });
  assert.deepEqual(ids(next.threads), [middle]);

  const backlog = Array.from({ length: 12 }, (_, order) => add(remote, long, 10 + order));
  const recovered = ids(await linkedThreads(since));
  assert.deepEqual(recovered, [newest, early, third, ...backlog], "the poller recovers the full time window");

  console.log("ok - byte-limited fleet ordering, sparse cursors, and linked notification catch-up");
}

export async function checkFleet({ local, remote, excluded, call, catalog }: Fleet) {
  const remoteId = remote.environmentId;
  const shared = local.addProject({ title: "Shared", remoteUrl: REPOSITORY }).projectId;
  const copy = remote.addProject({ title: "Shared copy", remoteUrl: REPOSITORY }).projectId;
  const localOnly = local.addProject({ title: "Local only" }).projectId;
  const remoteOnly = remote.addProject({ title: "Remote only" }).projectId;
  excluded.addProject({ title: "Excluded copy", remoteUrl: REPOSITORY });
  const at = (minute: number) => new Date(Date.now() - minute * 60_000).toISOString();

  // --- Discovery and identity ---
  const byName = await checks.ok(call, "t3_thread_list", { environmentId: "server" });
  assert.deepEqual(byName, { threads: [], nextCursor: null, total: 0 }, "a machine's own name works at once");

  const machines = await checks.ok(call, "t3_environment_links");
  assert.equal(machines.environmentId, local.environmentId);
  assert.equal(machines.label, "desk");
  assert.deepEqual(
    rows(machines.links).map((link) => [link.environmentId, link.label, link.status, link.weight]),
    [[remoteId, "server", "reachable", 50]],
  );
  assert.equal((rows(machines.links)[0].load as Json).cpuCount, 8);
  assert.equal(local.calls.filter((entry) => entry.tool === "t3_environment_links").length, 0);

  const projects = rows((await checks.ok(call, "t3_project_list")).projects);
  const named = (id: string) => projects.find((row) => row.projectId === id)!;
  assert.deepEqual([named(shared).machine, named(copy).machine], ["desk", "server"]);
  assert.equal(named(shared).repository, "github.com/example/shared");
  assert.equal(named(copy).repository, named(shared).repository);
  assert.equal(named(localOnly).repository, undefined);
  assert.ok(!projects.some((row) => row.title === "Excluded copy"));

  // --- Combined lists, paging and filters ---
  const running = local.addThread({ title: "Run here", projectId: shared, status: "running", updatedAt: at(1) });
  const away = remote.addThread({ title: "Run there", projectId: copy, status: "running", updatedAt: at(2) });
  const older = local.addThread({ title: "Older", projectId: localOnly, status: "completed", updatedAt: at(3) });
  const oldest = remote.addThread({ title: "Oldest", projectId: remoteOnly, status: "completed", updatedAt: at(4) });
  const settledRemote = remote.addThread({
    title: "Settled there",
    projectId: remoteOnly,
    status: "completed",
    settled: true,
    updatedAt: at(5),
  });
  const order = [running, away, older, oldest].map((thread) => thread.threadId);
  const listing = await checks.ok(call, "t3_thread_list");
  assert.deepEqual(ids(listing.threads), order);
  assert.deepEqual(ids(listing.threads, "projectId"), [shared, copy, localOnly, remoteOnly]);
  assert.deepEqual(ids(listing.threads, "machine"), ["desk", "server", "desk", "server"]);
  assert.equal(listing.total, 4);
  assert.equal(listing.nextCursor, null);
  assert.equal(listing.partial, undefined);

  const settledOnly = await checks.ok(call, "t3_thread_list", { settled: true });
  assert.deepEqual(ids(settledOnly.threads), [settledRemote.threadId]);
  assert.deepEqual(ids(settledOnly.threads, "projectId"), [remoteOnly]);

  const allThreads = await checks.ok(call, "t3_thread_list", { settled: "all" });
  assert.deepEqual(ids(allThreads.threads), [...order, settledRemote.threadId]);

  const paged: unknown[] = [];
  let cursor: unknown;
  do {
    const page = await checks.ok(call, "t3_thread_list", { limit: 1, ...(cursor ? { cursor } : {}) });
    paged.push(...ids(page.threads));
    assert.equal(page.total, 4, "every page counts all machines");

    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(paged, order);

  for (const projectId of [shared, copy]) {
    const page = await checks.ok(call, "t3_thread_list", { projectId });
    assert.deepEqual(ids(page.threads), order.slice(0, 2), "a shared project covers both machines");
  }
  for (const environmentId of [remoteId, "SERVER"]) {
    const page = await checks.ok(call, "t3_thread_list", { environmentId, projectId: shared });
    assert.deepEqual(ids(page.threads), [away.threadId]);
  }
  const found = await checks.ok(call, "t3_thread_search", { query: "Run" });
  assert.deepEqual(ids(found.matches, "machine").sort(), ["desk", "server"]);
  assert.match(await checks.fails(call, "t3_thread_list", { cursor: "nonsense" }), /nextCursor/);
  assert.match(await checks.fails(call, "t3_thread_list", { cursor: 1 }), /environmentId/);

  await checks.ok(call, "t3_thread_list", { cursor: 1, environmentId: "server" });

  console.log("ok - fleet discovery, shared projects, merged lists, paging and filters");

  // --- Links and cross-machine identity ---
  const link = String(rows(listing.threads)[1].link);
  assert.equal(link, `https://app.t3.codes/threads/${remoteId}/${encodeURIComponent(away.threadId)}`);

  const byLink = await checks.ok(call, "t3_thread_read", { threadId: link });
  assert.equal((byLink.thread as Json).link, link);
  assert.equal((byLink.thread as Json).threadId, away.threadId);
  assert.deepEqual([byLink.machine, byLink.environmentId], ["server", remoteId]);

  const native = `t3-thread://v2/${remoteId}/${away.threadId}`;
  for (const threadId of [native, `[Run there](${native})`])
    assert.equal((await checks.ok(call, "t3_thread_read", { threadId })).machine, "server");
  assert.equal((await checks.ok(call, "t3_thread_read", { threadId: away.threadId })).machine, "server");
  assert.equal((await checks.ok(call, "t3_thread_read", { threadId: running.threadId })).machine, "desk");
  assert.match(
    await checks.fails(call, "t3_thread_read", { threadId: link, environmentId: local.environmentId }),
    /not the machine the call names/,
  );

  await checks.ok(call, "t3_thread_update", { threadId: link, action: "rename", title: "Renamed there" });
  assert.equal(rows((await checks.ok(call, "t3_thread_list")).threads)[0].title, "Renamed there");
  assert.equal(remote.calls.findLast((entry) => entry.tool === "t3_thread_update")?.args.threadId, away.threadId);
  assert.match(await checks.fails(call, "t3_thread_read", { threadId: randomUUID() }), /no longer available|not found/);

  // --- Machines outside the setting are refused before anything is sent ---
  const before = local.calls.length;
  const outside = `https://app.t3.codes/threads/${excluded.environmentId}/${randomUUID()}`;
  const unlisted: Array<[string, Json]> = [
    ["t3_thread_read", { threadId: outside }],
    ["t3_thread_list", { environmentId: excluded.environmentId }],
    ["t3_thread_launch", { projectId: shared, title: "x", message: "x", environmentId: "excluded" }],
  ];
  for (const [tool, args] of unlisted)
    assert.match(await checks.fails(call, tool, args), /not a machine in t3\.environments, so nothing was sent/);
  assert.equal(local.calls.length, before);

  console.log("ok - canonical links, owner lookup, conflicts and excluded machines");

  // --- Placement ---
  const launch = (args: Json) => checks.ok(call, "t3_thread_launch", { title: "Job", message: "Work", ...args });
  remote.setMachine({ cpuCount: 32 });
  const automatic = await launch({ projectId: shared });
  assert.deepEqual([automatic.machine, (automatic.placement as Json).mode], ["server", "automatic"]);
  assert.equal(launches(remote).at(-1)!.args.projectId, copy);

  remote.setMachine({ cpuUsedPercent: 97 });
  assert.equal((await launch({ projectId: copy })).machine, "desk", "a busy machine is passed over");

  const pinned = await launch({ projectId: shared, environmentId: "server" });
  assert.deepEqual([pinned.machine, (pinned.placement as Json).mode], ["server", "pinned"]);

  local.setMachine({ cpuUsedPercent: 99 });
  const total = launches(local).length + launches(remote).length;
  assert.match(
    await checks.fails(call, "t3_thread_launch", { projectId: shared, title: "x", message: "x" }),
    /nothing was started\. Pass environmentId/,
  );
  assert.equal(launches(local).length + launches(remote).length, total);
  assert.equal((await launch({ projectId: remoteOnly })).machine, "server", "one copy needs no choice");
  assert.equal((await launch({ scratch: true })).machine, "desk");
  assert.match(
    await checks.fails(call, "t3_thread_launch", {
      projectId: localOnly,
      title: "x",
      message: "x",
      environmentId: remoteId,
    }),
    /no copy on server/,
  );

  local.setMachine({ cpuUsedPercent: 20 });
  remote.setMachine({ cpuUsedPercent: 20 });

  // --- A lost reply, then the retry after the load has moved ---
  const request = { projectId: shared, clientRequestId: randomUUID() };
  const mark = { local: launches(local).length, remote: launches(remote).length };
  local.loseNextPeerReply("t3_thread_launch");
  const lost = await checks.fails(call, "t3_thread_launch", { title: "Job", ...request, message: "Once" });
  assert.match(lost, /may still have run there/);
  assert.ok(lost.includes(request.clientRequestId) && lost.includes(remoteId), lost);

  local.setMachine({ cpuCount: 512 });
  const retried = await launch({ title: "Job", ...request, message: "Once" });
  assert.deepEqual([retried.machine, (retried.placement as Json).mode], ["server", "retry"]);

  const byCopy = await launch({ title: "Job", ...request, projectId: copy, message: "Once" });
  assert.deepEqual([byCopy.machine, byCopy.threadId], ["server", retried.threadId], "any copy names the same request");
  assert.equal(launches(local).length, mark.local);
  assert.equal(launches(remote).length, mark.remote + 3);

  const once = rows((await checks.ok(call, "t3_thread_list", { projectId: shared, limit: 50 })).threads);
  assert.equal(once.filter((row) => row.threadId === retried.threadId).length, 1);

  local.setMachine({ cpuCount: 8 });

  // --- A retry while T3 cannot say which repository the project has ---
  remote.setMachine({ cpuCount: 512 });
  for (const [first, then, machine] of [
    [REPOSITORY, null, "server"],
    [null, REPOSITORY, "desk"],
  ] as const) {
    const args = { projectId: shared, clientRequestId: randomUUID() };
    local.setProjectRemote(shared, first);
    const started = await launch(args);
    assert.equal(started.machine, machine);

    local.setProjectRemote(shared, then);
    const again = await launch(args);
    assert.deepEqual([again.machine, again.threadId], [machine, started.threadId]);
  }

  // --- An archived copy takes no part ---
  remote.archiveProject(copy);
  const single = await launch({ projectId: shared });
  assert.deepEqual([single.machine, (single.placement as Json).mode], ["desk", "only"]);

  remote.archiveProject(copy, false);
  remote.setMachine({ cpuCount: 8 });
  console.log("ok - automatic, pinned and fixed placement, refusal, and a retry on the same machine");

  // --- A machine goes away ---
  const inbox = () => checks.ok(call, "t3_inbox", { limit: 20 });
  const idle = async () =>
    rows((await checks.ok(call, "t3_thread_list", { limit: 50 })).threads).every(
      (row) => row.status === "completed" || [running.threadId, away.threadId].includes(String(row.threadId)),
    );
  await checks.waitFor("launched threads to finish", idle);
  await inbox();
  assert.deepEqual((await inbox()).new, []);

  remote.completeTurn(away.threadId, "Finished while unreachable");
  local.completeTurn(running.threadId, "Finished here");
  local.setLinkStatus(remoteId, "unreachable");
  const partial = await checks.ok(call, "t3_thread_list", { limit: 50 });
  assert.equal(partial.partial, true);
  assert.deepEqual(
    rows(partial.unavailable).map((row) => [row.environmentId, row.machine, row.status]),
    [[remoteId, "server", "unreachable"]],
  );
  assert.ok(ids(partial.threads, "machine").every((machine) => machine === "desk"));
  assert.equal(rows((await checks.ok(call, "t3_environment_links")).links)[0].status, "unreachable");

  const missing = await inbox();
  assert.deepEqual(ids(missing.new), [running.threadId]);
  assert.deepEqual([missing.partial, missing.needsYouIncomplete], [true, true]);
  assert.deepEqual((await inbox()).new, [], "this machine's outcomes are not repeated meanwhile");

  const scoped = { projectIds: [shared, remoteOnly], since: at(60) };
  assert.equal((await checks.ok(call, "t3_inbox", scoped)).partial, true);

  const sent = launches(local).length;
  assert.match(
    await checks.fails(call, "t3_thread_launch", {
      projectId: shared,
      title: "x",
      message: "x",
      environmentId: "server",
    }),
    /did not answer, so nothing was started there/,
  );
  assert.equal(launches(local).length, sent, "a pinned launch is never moved");

  const moved = await launch({ projectId: shared });
  assert.equal(moved.machine, "desk");
  assert.equal((moved.placement as Json).partial, true);

  // The absent machine's own project ID still finds the copy here.
  const here = await checks.ok(call, "t3_thread_list", { projectId: copy, limit: 50 });
  assert.ok(ids(here.threads).includes(running.threadId));
  assert.equal(here.partial, true);

  const byAbsentCopy = { projectId: copy, clientRequestId: randomUUID() };
  const only = await launch(byAbsentCopy);
  assert.deepEqual([only.machine, (only.placement as Json).mode], ["desk", "only"]);

  const repeated = await launch(byAbsentCopy);
  assert.deepEqual([repeated.threadId, (repeated.placement as Json).mode], [only.threadId, "retry"]);
  assert.match(
    await checks.fails(call, "t3_thread_launch", {
      projectId: copy,
      title: "x",
      message: "x",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/there" },
    }),
    /server did not answer/,
  );
  assert.match(await checks.fails(call, "t3_thread_read", { threadId: away.threadId }), /server did not answer/);
  assert.match(await checks.fails(call, "t3_thread_list", { environmentId: "server" }), /^server: .*did not answer/);

  local.setLinkStatus(remoteId, "expired");
  assert.equal(rows((await checks.ok(call, "t3_thread_list")).unavailable)[0].status, "expired");

  local.setLinkStatus(remoteId, "reachable");
  const back = await inbox();
  assert.ok(ids(back.new).includes(away.threadId), "the outcome waited for its machine");
  assert.equal(rows(back.new).find((row) => row.threadId === away.threadId)!.preview, "Finished while unreachable");
  assert.ok(!ids((await inbox()).new).includes(away.threadId), "and is reported once");

  // --- A scope named by the copy on a machine that goes away ---
  const byCopyId = (args: Json = {}) => checks.ok(call, "t3_inbox", { projectIds: [copy], limit: 20, ...args });
  await checks.waitFor("launched threads to finish", idle);
  await byCopyId();
  const meanwhile = local.addThread({ title: "Meanwhile", projectId: shared, status: "running" });
  local.completeTurn(meanwhile.threadId, "Finished here meanwhile");
  local.setLinkStatus(remoteId, "unreachable");
  const alone = await byCopyId();
  assert.deepEqual([ids(alone.new), alone.partial], [[meanwhile.threadId], true], "this machine's copy is still read");

  const unknown = { projectIds: [copy, randomUUID()] };
  const late = local.addThread({ title: "Late", projectId: shared, status: "running" });
  local.completeTurn(late.threadId, "Finished late");
  const first = await checks.ok(call, "t3_inbox", unknown);
  assert.equal((await checks.ok(call, "t3_inbox", unknown)).since, first.since, "an unread project keeps its place");

  local.setLinkStatus(remoteId, "reachable");
  assert.deepEqual(ids((await byCopyId()).new), [late.threadId]);

  // --- An explicit since does not repeat what was reported ---
  const recent = remote.addThread({ title: "Recent", projectId: copy, status: "running" });
  remote.completeTurn(recent.threadId, "Finished just now");
  assert.deepEqual(ids((await byCopyId()).new), [recent.threadId]);

  const { checkedAt } = await byCopyId();
  await byCopyId({ since: new Date(Date.parse(String(checkedAt)) - 1).toISOString() });
  assert.deepEqual((await byCopyId()).new, []);

  // --- Attention and answers on the other machine ---
  const asking = remote.addThread({ title: "Question", projectId: copy, status: "running" });
  const { requestId } = remote.addQuestion(asking.threadId, { question: "Proceed?", options: ["Yes", "No"] });
  const needs = rows((await checks.ok(call, "t3_inbox", { projectIds: [shared] })).needsYou);
  assert.deepEqual(
    needs.map((row) => [row.threadId, row.machine, row.requestId]),
    [[asking.threadId, "server", requestId]],
  );

  await checks.ok(call, "t3_pending_request", {
    action: "respond",
    threadId: asking.threadId,
    environmentId: needs[0].environmentId,
    requestId,
    answers: { "Proceed?": "Yes" },
  });
  console.log("ok - partial results, a kept inbox place, no rerouting, and answers on the owning machine");

  // --- Projects and tasks on the other machine ---
  const created = await checks.ok(call, "t3_project_create", {
    title: "Made there",
    workspaceRoot: "~/made-there",
    environmentId: "server",
  });
  assert.equal(created.machine, "server");
  assert.equal(
    remote.calls.findLast((entry) => entry.tool === "t3_project_create")?.args.workspaceRoot,
    "~/made-there",
    "a linked machine expands its own home",
  );

  const task = await checks.ok(call, "schedule_task", {
    projectId: remoteOnly,
    prompt: "Later",
    schedule: { type: "once", runAt: new Date(Date.now() + 86_400_000).toISOString() },
  });
  assert.equal(task.machine, "server");

  const ran = await checks.ok(call, "run_scheduled_task_now", { taskId: task.scheduledTaskId });
  assert.match(String(ran.link), /^https:\/\/app\.t3\.codes\/threads\//);
  assert.equal((await checks.ok(call, "t3_thread_read", { threadId: ran.link })).machine, "server");

  const tasks = rows((await checks.ok(call, "list_scheduled_tasks")).tasks);
  assert.deepEqual(ids(tasks, "machine"), ["server"]);

  await checks.ok(call, "delete_scheduled_task", { scheduledTaskId: task.scheduledTaskId });
  assert.deepEqual((await checks.ok(call, "list_scheduled_tasks")).tasks, []);

  // --- Without a session of the other machine, its threads stay there ---
  const kept = remote.addThread({ title: "Kept there", projectId: copy });
  assert.match(
    await checks.fails(call, "t3_thread_move", { threadId: kept.threadId, toEnvironmentId: "desk" }),
    /may not move threads away from server, so nothing was sent/,
  );

  // --- Catalog ---
  for (const tool of await catalog()) {
    const machine = (tool.inputSchema.properties as Json).environmentId;
    assert.equal(machine === undefined, ["t3_inbox", "t3_environment_links"].includes(tool.name), tool.name);
    assert.doesNotMatch(tool.description ?? "", /this machine only|cannot be started on a linked machine/);
  }
  assert.equal(excluded.calls.length, 0, "a linked machine outside the setting is never contacted");

  console.log("ok - project and task ownership, fleet catalog, and an untouched excluded machine");
}

export interface FleetMoves extends Fleet {
  /** Holds DevSpace's session of the linked machine's app API. */
  tokenFile: string;
}

/** Moves threads between the machines, as T3's app does. */
export async function checkFleetMoves({ local, remote, excluded, call, catalog, tokenFile }: FleetMoves) {
  const remoteUrl = "https://github.com/example/moving.git";
  const here = local.addProject({ title: "Moving", remoteUrl }).projectId;
  const there = remote.addProject({ title: "Moving copy", remoteUrl }).projectId;
  const move = (args: Json) => checks.ok(call, "t3_thread_move", args);
  const refused = (args: Json) => checks.fails(call, "t3_thread_move", args);
  const add = (fake: FakeT3, title: string, status = "completed") =>
    fake.addThread({ title, status, projectId: fake === local ? here : there }).threadId;
  const starts = (fake: FakeT3) => fake.appCalls.filter((entry) => entry.method === "threadHandoff.start");
  const store = (token: string) => writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  const tool = (await catalog()).find((entry) => entry.name === "t3_thread_move")!;
  assert.deepEqual(tool.inputSchema.required, ["threadId", "toEnvironmentId"]);
  assert.equal((tool.annotations as Json).readOnlyHint, false);

  // --- Away from this machine, with a session issued for the one move ---
  const threadId = add(local, "Goes there");
  const gone = await move({ threadId, toEnvironmentId: "SERVER" });
  const [from, to] = [gone.from, gone.to] as Json[];
  assert.equal(gone.state, "moved");
  assert.deepEqual([from.machine, from.threadId], ["desk", threadId]);
  assert.deepEqual([to.machine, to.environmentId], ["server", remote.environmentId]);
  assert.deepEqual(starts(local).at(-1)!.payload, { threadId, environmentId: remote.environmentId });
  assert.equal((await checks.ok(call, "t3_thread_read", { threadId: to.link })).machine, "server");

  // The copy left behind says where the thread goes on.
  const movedTo = { environmentId: remote.environmentId, label: "server", threadId: to.threadId };
  const left = (await checks.ok(call, "t3_thread_read", { threadId: from.link ?? threadId })).thread as Json;
  assert.deepEqual(left.movedTo, movedTo);

  const listed = rows((await checks.ok(call, "t3_thread_list", { titleContains: "Goes there" })).threads);
  assert.deepEqual(listed.find((row) => row.threadId === threadId)?.movedTo, movedTo);
  assert.ok(!("movedTo" in listed.find((row) => row.threadId === to.threadId)!));

  const issued = local.cliInvocations.findLast((entry) => entry.args[2] === "issue")!.args;
  assert.deepEqual(
    issued.filter((_, index) => issued[index - 1] === "--scope"),
    ["orchestration:read", "orchestration:operate"],
  );

  const label = issued[issued.indexOf("--label") + 1];
  await checks.waitFor("the session to end", () => local.liveSessions(label) === 0);

  // --- And back, with the linked machine's stored session ---
  remote.completeTurn(String(to.threadId), "Continued there");
  const session = { label: "devspace" };
  assert.match(await refused({ threadId: to.threadId, toEnvironmentId: "desk" }), /cannot be read\. Nothing was moved/);

  store(remote.issueAppSession(session).token);
  const back = await move({ threadId: to.threadId, toEnvironmentId: "desk" });
  assert.deepEqual([(back.from as Json).machine, (back.to as Json).machine], ["server", "desk"]);
  assert.equal(starts(remote).at(-1)!.label, session.label);
  assert.equal(local.cliInvocations.findLast((entry) => entry.args[2] === "issue")!.args, issued);

  const link = `https://app.t3.codes/threads/${remote.environmentId}/${add(remote, "By link")}`;
  assert.equal((await move({ threadId: link, toEnvironmentId: local.environmentId, projectId: there })).state, "moved");
  assert.equal(starts(remote).at(-1)!.payload.projectId, here, "any copy names the project");

  // --- What has already happened is the answer, so a repeated call moves nothing twice ---
  const repeated = await move({ threadId, toEnvironmentId: "server" });
  assert.deepEqual([repeated.state, (repeated.to as Json).threadId], ["moved", to.threadId]);

  const lost = add(local, "Lost reply");
  local.disturbNextMove("lose_reply");
  const kept = await move({ threadId: lost, toEnvironmentId: "server" });
  assert.equal(kept.state, "moved");
  assert.equal(
    ((await move({ threadId: lost, toEnvironmentId: "server" })).to as Json).threadId,
    (kept.to as Json).threadId,
  );

  // T3 shuts down during the move, and carries it out at its next start.
  const cut = add(local, "Cut off");
  local.disturbNextMove("interrupt");
  assert.equal((await move({ threadId: cut, toEnvironmentId: "server" })).state, "moving");

  const count = starts(local).length;
  assert.equal((await move({ threadId: cut, toEnvironmentId: "server" })).state, "moving");
  assert.equal(starts(local).length, count, "following a move starts nothing");

  for (const [state, reported] of [
    ["departing", "moving"],
    ["pending", "waiting"],
  ] as const) {
    const slow = add(local, state);
    local.setMove(slow, state, remote.environmentId);
    const answer = await move({ threadId: slow, toEnvironmentId: "server" });
    assert.deepEqual([answer.state, (answer.to as Json).threadId], [reported, undefined]);
  }
  const elsewhere = add(local, "Elsewhere");
  local.setMove(elsewhere, "departing", excluded.environmentId);
  assert.match(await refused({ threadId: elsewhere, toEnvironmentId: "server" }), /already has a move to excluded/);

  // --- Refusals ---
  const busy = add(local, "Busy", "running");
  assert.match(await refused({ threadId: busy, toEnvironmentId: "server" }), /running a turn\. Stop it, then move it/);

  const failing = add(local, "Failing");
  local.disturbNextMove("fail");
  assert.match(
    await refused({ threadId: failing, toEnvironmentId: "server" }),
    /stays on desk: The branch could not be sent/,
  );

  const second = await move({ threadId: failing, toEnvironmentId: "server" });
  assert.deepEqual([second.state, second.earlierFailure], ["moved", "The branch could not be sent."]);

  remote.addProject({ title: "Second copy", remoteUrl });
  const several = add(local, "Several");
  assert.match(
    await refused({ threadId: several, toEnvironmentId: "server" }),
    /pick one: Moving copy, Second copy\. Pass projectId: a project on server/,
  );
  assert.equal((await move({ threadId: several, toEnvironmentId: "server", projectId: there })).state, "moved");

  const stays = add(remote, "Stays");
  const sent = () => local.appCalls.length + remote.appCalls.length;
  const before = sent();
  for (const [args, reason] of [
    [{ threadId: stays, toEnvironmentId: "server" }, /is on server already/],
    [{ threadId: stays, toEnvironmentId: "excluded" }, /not a machine in t3\.environments, so nothing was sent/],
    [{ threadId: stays }, /toEnvironmentId is required/],
    [{ toEnvironmentId: "server" }, /threadId is required/],
    [{ threadId: randomUUID(), toEnvironmentId: "server" }, /no longer available|not found/],
  ] as const)
    assert.match(await refused(args), reason);

  // --- The stored session must be private and live ---
  chmodSync(tokenFile, 0o644);
  assert.match(await refused({ threadId: stays, toEnvironmentId: "desk" }), /readable only by its owner/);
  assert.equal(sent(), before);

  chmodSync(tokenFile, 0o600);
  remote.revokeAllSessions();
  assert.match(await refused({ threadId: stays, toEnvironmentId: "desk" }), /refused DevSpace's session/);
  assert.equal(sent(), before);
  assert.equal(excluded.calls.length + excluded.appCalls.length, 0);

  await checks.waitFor("the sessions to end", () => local.liveSessions(label) === 0);
  console.log("ok - moves both ways, repeated and lost calls, refusals and the stored session");
}

/** A bridge that starts while the linked machine is away, so it does not know that machine's projects. */
export async function checkFleetRestart({ local, remote, call, seed }: FleetRestart) {
  const remoteUrl = "https://github.com/example/restarted.git";
  const here = local.addProject({ title: "Restarted", remoteUrl }).projectId;
  const there = remote.addProject({ title: "Restarted copy", remoteUrl }).projectId;
  const other = local.addProject({ title: "Other" }).projectId;
  const event = (projectId: string) => ({ type: "thread.run_settled", projectId });
  const scopes = [
    { projectIds: [here], during: [event(here)], after: [event(there), event(here)] },
    {
      projectIds: [there, other],
      during: [event(there), event(other)],
      after: [event(there), event(here), event(other)],
    },
  ];
  local.setLinkStatus(remote.environmentId, "unreachable");
  await seed(scopes[1].after);
  const read = async (projectIds: string[]) => {
    const { partial, recentEvents } = await checks.ok(call, "t3_inbox", { projectIds });

    return [partial, recentEvents];
  };
  for (const { projectIds, during } of scopes) assert.deepEqual(await read(projectIds), [true, during]);

  local.setLinkStatus(remote.environmentId, "reachable");
  for (const { projectIds, after } of scopes) {
    assert.deepEqual(await read(projectIds), [undefined, after], "nothing was passed over meanwhile");
    assert.deepEqual(await read(projectIds), [undefined, []]);
  }

  console.log("ok - inbox events of a machine that was away when DevSpace started");
}
