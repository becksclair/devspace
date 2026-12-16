// Two linked machines behind one bridge, and a third that is linked but not in `t3.environments`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
  const order = [running, away, older, oldest].map((thread) => thread.threadId);
  const listing = await checks.ok(call, "t3_thread_list");
  assert.deepEqual(ids(listing.threads), order);
  assert.deepEqual(ids(listing.threads, "machine"), ["desk", "server", "desk", "server"]);
  assert.equal(listing.total, 4);
  assert.equal(listing.nextCursor, null);
  assert.equal(listing.partial, undefined);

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

  // --- Catalog ---
  for (const tool of await catalog()) {
    const machine = (tool.inputSchema.properties as Json).environmentId;
    assert.equal(machine === undefined, ["t3_inbox", "t3_environment_links"].includes(tool.name), tool.name);
    assert.doesNotMatch(tool.description ?? "", /this machine only|cannot be started on a linked machine/);
  }
  assert.equal(excluded.calls.length, 0, "a linked machine outside the setting is never contacted");

  console.log("ok - project and task ownership, fleet catalog, and an untouched excluded machine");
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
