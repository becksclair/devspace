// Shared orchestrator scenarios (S1–S11) for the T3 Code bridge.
//
// Each scenario drives DevSpace's exposed T3 tools the way a ChatGPT-like
// orchestrator would, through an MCP SDK client connected to DevSpace /mcp.
// The same code runs against the fake T3 (end-to-end suite), the real T3 on
// this machine (live suite), and the deployed gateway (deployed suite), so it
// relies only on DevSpace's shaped tool results, never on T3 internals.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/client";

export type ScenarioTargetKind = "fake" | "live" | "deployed";

export interface ScenarioContext {
  kind: ScenarioTargetKind;
  client: Client;
  stamp: string;
  projectName: string;
  modelSelection?: { instanceId: string; model: string };
  timeoutMs: number;
  /**
   * Absolute folder on T3's machine where S9 and S10 clone and create project folders. The
   * harness removes it, the projects titled with `stamp`, and their worktrees afterwards.
   */
  workDir?: string;
}

export interface Scenario {
  id: string;
  title: string;
  targets: ScenarioTargetKind[];
  run(ctx: ScenarioContext): Promise<Record<string, unknown>>;
}

export interface ScenarioResult {
  id: string;
  ok: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

// The fake T3 parses these exact forms; keep them stable.
export const SCENARIO_PROMPTS: {
  reply(word: string): string;
  ask(question: string, first: string, second: string): string;
  sleep(seconds: number): string;
} = {
  reply: (word) => `Reply with exactly ${word}`,
  ask: (question, first, second) =>
    `Use your user-question tool (request_user_input or AskUserQuestion) to ask me exactly one question, '${question}', with exactly two options: '${first}' and '${second}'. After I answer, reply with only the option I picked, in lowercase, and nothing else.`,
  sleep: (seconds) =>
    `Run exactly this shell command in the foreground and wait for it to exit: python3 -c 'import time; time.sleep(${seconds})'. Then reply with exactly DONE.`,
};

type T3ToolName =
  | "t3_project_list"
  | "t3_thread_search"
  | "t3_thread_list"
  | "t3_thread_read"
  | "t3_thread_wait"
  | "t3_inbox"
  | "t3_thread_launch"
  | "t3_thread_send"
  | "t3_thread_interrupt"
  | "t3_pending_request"
  | "t3_thread_organize"
  | "t3_queue"
  | "t3_thread_update"
  | "orchestrator_capabilities"
  | "t3_project_create"
  | "t3_project_clone"
  | "t3_project_update"
  | "list_scheduled_tasks"
  | "schedule_task"
  | "run_scheduled_task_now"
  | "delete_scheduled_task"
  | "watch_pull_request"
  | "unwatch_pull_request"
  | "link_pull_requests"
  | "list_thread_pull_requests"
  | "unlink_pull_requests"
  | "unlink_pull_request"
  | "t3_thread_configure"
  | "t3_thread_transfer"
  | "t3_worktree_list"
  | "t3_project_read"
  | "t3_environment_links";

// DevSpace's shaped results (plan 015, "Result shaping", "Reading", "t3_inbox").
interface ProjectRow {
  projectId: string;
  title: string;
  workspaceRoot: string;
}
interface ProjectListResult {
  projects: ProjectRow[];
  nextCursor?: number | string | null;
}
interface ThreadRow {
  threadId: string;
  project?: string;
  projectId?: string;
  title: string;
  status: string;
  settled: boolean;
  archivedAt?: string;
  updatedAt: string;
  link: string;
}
interface ThreadListResult {
  threads: ThreadRow[];
  nextCursor?: number | string | null;
  total?: number;
}
interface SearchMatch {
  threadId: string;
  project?: string;
  title: string;
  source?: string;
  link: string;
}
interface SearchResult {
  matches: SearchMatch[];
}
interface ThreadSummary {
  threadId: string;
  project?: string;
  title: string;
  status: string;
  runtimeMode: string;
  pendingRequestCount: number;
  settled: boolean;
  archived: boolean;
  link: string;
}
interface ThreadItem {
  position: number;
  itemId: string;
  type: string;
  createdBy?: string;
  text?: string | null;
  updatedAt?: string;
}
interface ThreadReadResult {
  thread: ThreadSummary;
  items: ThreadItem[];
  olderAvailable: boolean;
  earlierPosition: number | null;
}
interface LaunchResult {
  threadId: string;
  link: string;
  projectId?: string;
  runId?: string;
  status?: string;
}
interface WaitResult {
  threadId: string;
  runId?: string | null;
  status: string;
  timedOut: boolean;
  output?: unknown;
}
interface SendResult {
  read?: boolean | null;
  threadId: string;
  runId?: string;
  status?: string;
  delivery: string;
}
interface InterruptResult {
  threadId: string;
  runId?: string | null;
  status: string;
}
interface InboxNeedsYou {
  threadId: string;
  project?: string;
  title: string;
  link: string;
  kind: string;
  requestId?: string;
  questionId?: string;
  question?: string;
  options?: string[];
  updatedAt: string;
}
interface InboxNew {
  threadId: string;
  project?: string;
  title: string;
  link: string;
  outcome: string;
  updatedAt: string;
  preview?: string;
}
interface InboxResult {
  needsYou: InboxNeedsYou[];
  needsYouIncomplete: boolean;
  uninspected?: number;
  new: InboxNew[];
  omitted: number;
  counts: { running: number; unsettledBacklog: number };
  since: string;
  checkedAt: string;
}
interface PendingQuestion {
  id: string;
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}
interface PendingRequestRead {
  requestId: string;
  questions: PendingQuestion[];
}
interface QueueItem {
  queuedRunId: string;
  text: string;
  truncated?: boolean;
}
interface QueueListResult {
  items: QueueItem[];
  nextCursor?: number | string | null;
}

interface ThreadUpdateResult {
  threadId: string;
  action: string;
  title: string;
  titleRegeneration?: unknown;
}
interface CapabilitiesResult {
  providers: Array<{ providerInstanceId: string; displayName?: string; models: Array<{ id: string }> }>;
}
interface ProjectRecord {
  id: string;
  title: string;
  workspaceRoot: string;
  defaultModelSelection?: { instanceId?: string; model?: string } | null;
}
interface CloneResult {
  cwd: string;
  remoteUrl?: string;
}
interface ScheduledTask {
  scheduledTaskId: string;
  title?: string;
  enabled?: boolean;
  projectId?: string;
  boundThreadId?: string | null;
  sendMode: "queue" | "auto";
}
interface ScheduledTaskList {
  tasks: ScheduledTask[];
}
interface RunNowResult {
  taskId: string;
  threadId: string | null;
  link?: string;
}
interface ThreadConfiguration {
  threadId: string;
  modelSelection: { instanceId?: string; model?: string };
  runtimeMode: string;
  interactionMode: string;
}
interface TransferResult {
  sequence: number;
  targetThreadId: string;
}
interface TransferStatus {
  transfers: Array<{ id: string; sourceThreadId: string; targetThreadId: string; status: string }>;
}
interface LinkResult {
  linked: Array<{ repository: string; numbers: number[] }>;
  alreadyLinked: unknown[];
  linkedCount: number;
  invalidUrls?: string[];
}
interface PullRequestEntry {
  url: string;
  repository: string;
  number: number;
  state: string | null;
  watching: boolean;
}
interface PullRequestList {
  pullRequests: PullRequestEntry[];
  nextCursor: string | null;
}
interface WatchResult {
  url: string;
  number: number;
  watching: boolean;
  wasWatching: boolean;
}
interface UnlinkResult {
  unlinked: Array<{ state: string; numbers: number[] }>;
  unlinkedCount: number;
  remaining: number;
}
interface UnlinkOneResult {
  repository: string;
  number: number;
  wasLinked: boolean;
}
interface WorktreeList {
  refs: Array<{ name: string }>;
  isRepo: boolean;
  totalCount: number;
}
interface EnvironmentLinks {
  environmentId: string;
  links: Array<{ environmentId: string; label: string; status: string }>;
}

interface ScenarioRun {
  ctx: ScenarioContext;
  id: string;
  deadline: number;
  launched: string[];
  archived: Set<string>;
}

const ALL_TARGETS: readonly ScenarioTargetKind[] = ["fake", "live", "deployed"];
const NON_DEPLOYED_TARGETS: readonly ScenarioTargetKind[] = ["fake", "live"];
const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const COMPACT_ROW_KEYS = ["link", "project", "projectId", "settled", "status", "threadId", "title", "updatedAt"];
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const REQUEST_TIMEOUT_MS = 90_000;
const WAIT_SLICE_MS = 20_000;
const CLEANUP_WAIT_MS = 10_000;
const FAKE_POLL_MS = 25;
const REAL_POLL_MS = 2_000;
// Inbox cursors are taken slightly before launch so clock granularity cannot hide the thread.
const SINCE_MARGIN_MS = 2_000;
const SLEEP_SECONDS = 60;
const STEER_MESSAGE = "No change; keep waiting for the command to finish.";
// A public pull request that has been open, untouched, since 2012, so T3 can link and watch it
// (T3 watches no pull request that already merged or closed).
const SCENARIO_PULL_REQUEST = "https://github.com/octocat/Hello-World/pull/37";
// Linked and unlinked by URL straight away, before T3 can have read its state.
const SCENARIO_SECOND_PULL_REQUEST = "https://github.com/octocat/Hello-World/pull/2";
const PULL_REQUEST_STATES = ["open", "closed", "merged"] as const;
const INTERRUPT_REASON = "DevSpace bridge check";
/** A tiny public repository for the clone scenarios (the fake never fetches it). */
const CLONE_URL = "https://github.com/octocat/Hello-World.git";
const DEFAULT_SCENARIO_MODEL = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
const FAR_FUTURE_MS = 300 * 24 * 60 * 60 * 1000;

function threadTitle(ctx: ScenarioContext, id: string): string {
  return `DevSpace bridge check ${ctx.stamp} ${id}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;

  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") return block.text;
  }

  return undefined;
}

async function callTool<T>(ctx: ScenarioContext, name: T3ToolName, args: Record<string, unknown>): Promise<T> {
  const result: Record<string, unknown> = await ctx.client.callTool(
    { name, arguments: args },
    { timeout: REQUEST_TIMEOUT_MS },
  );
  const text = firstText(result.content);
  if (result.isError === true) throw new Error(`${name} failed: ${text ?? "(no error text)"}`);
  if (isRecord(result.structuredContent)) return result.structuredContent as T;
  if (text === undefined) throw new Error(`${name} returned neither structured content nor text`);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${name} returned non-JSON text: ${text.slice(0, 200)}`);
  }
  if (!isRecord(parsed)) throw new Error(`${name} returned JSON that is not an object`);

  return parsed as T;
}

/** Calls a tool that must fail and returns its error text. */
async function callToolError(ctx: ScenarioContext, name: T3ToolName, args: Record<string, unknown>): Promise<string> {
  const result: Record<string, unknown> = await ctx.client.callTool(
    { name, arguments: args },
    { timeout: REQUEST_TIMEOUT_MS },
  );
  assert.equal(result.isError, true, `${name} ${JSON.stringify(Object.keys(args))} must be refused`);

  return firstText(result.content) ?? "";
}

function assertIsoTimestamp(value: unknown, label: string): void {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.match(value as string, ISO_TIMESTAMP, `${label} must be an ISO-8601 timestamp`);
  assert.ok(!Number.isNaN(Date.parse(value as string)), `${label} must parse as a date`);
}

function assertCount(value: unknown, label: string): void {
  assert.equal(typeof value, "number", `${label} must be a number`);
  assert.ok(Number.isInteger(value) && (value as number) >= 0, `${label} must be a non-negative integer`);
}

function sinceJustBefore(): string {
  return new Date(Date.now() - SINCE_MARGIN_MS).toISOString();
}

async function pollUntil<T>(
  run: ScenarioRun,
  label: string | (() => string),
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const interval = run.ctx.kind === "fake" ? FAKE_POLL_MS : REAL_POLL_MS;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() + interval > run.deadline) {
      throw new Error(
        `${run.id} timed out after ${run.ctx.timeoutMs} ms waiting for ${typeof label === "string" ? label : label()}`,
      );
    }

    await delay(interval);
  }
}

async function readThread(ctx: ScenarioContext, threadId: string, limit?: number): Promise<ThreadReadResult> {
  const result = await callTool<ThreadReadResult>(
    ctx,
    "t3_thread_read",
    limit === undefined ? { threadId } : { threadId, limit },
  );
  assert.ok(isRecord(result.thread), "t3_thread_read must return a thread summary");
  assert.ok(Array.isArray(result.items), "t3_thread_read must return an items array");

  return result;
}

async function readInbox(ctx: ScenarioContext, args: { since?: string; limit?: number } = {}): Promise<InboxResult> {
  const result = await callTool<InboxResult>(ctx, "t3_inbox", args);
  assert.ok(Array.isArray(result.needsYou), "t3_inbox must return a needsYou array");
  assert.ok(Array.isArray(result.new), "t3_inbox must return a new array");
  assert.ok(isRecord(result.counts), "t3_inbox must return counts");

  return result;
}

async function organize(ctx: ScenarioContext, threadId: string, action: "settle" | "archive"): Promise<void> {
  await callTool<Record<string, unknown>>(ctx, "t3_thread_organize", { threadId, action });
}

async function settleThenArchive(run: ScenarioRun, threadId: string): Promise<void> {
  await organize(run.ctx, threadId, "settle");
  await organize(run.ctx, threadId, "archive");
  run.archived.add(threadId);
}

async function launch(
  run: ScenarioRun,
  message: string,
  placement: { projectId: string } | { scratch: true } = { scratch: true },
  extra: Record<string, unknown> = {},
): Promise<LaunchResult> {
  const { ctx } = run;
  const result = await callTool<LaunchResult>(ctx, "t3_thread_launch", {
    ...placement,
    title: threadTitle(ctx, run.id),
    message,
    ...(ctx.modelSelection ? { modelSelection: ctx.modelSelection } : {}),
    ...extra,
  });
  assert.equal(typeof result.threadId, "string", "t3_thread_launch must return a threadId");

  run.launched.push(result.threadId);
  assert.equal(typeof result.link, "string", "t3_thread_launch must return a link");

  return result;
}

// Loops bounded t3_thread_wait calls until the run stops or the scenario deadline passes.
async function waitForRun(run: ScenarioRun, threadId: string, untilOutput = false): Promise<WaitResult> {
  for (;;) {
    const remaining = run.deadline - Date.now();
    if (remaining <= 0) {
      const awaited = untilOutput ? "to finish and submit its output" : "to finish";
      throw new Error(`${run.id} timed out after ${run.ctx.timeoutMs} ms waiting for thread ${threadId} ${awaited}`);
    }

    const timeoutMs = Math.min(WAIT_SLICE_MS, Math.max(1_000, remaining));
    const result = await callTool<WaitResult>(run.ctx, "t3_thread_wait", {
      threadId,
      timeoutMs,
      ...(untilOutput ? { untilOutput } : {}),
    });
    assert.equal(typeof result.timedOut, "boolean", "t3_thread_wait must return timedOut");

    if (!result.timedOut) return result;
  }
}

async function waitForStatus(run: ScenarioRun, threadId: string, wanted: string): Promise<ThreadSummary> {
  let last = "unknown";

  return pollUntil(
    run,
    () => `thread ${threadId} to reach status ${wanted} (last ${last})`,
    async () => {
      const { thread } = await readThread(run.ctx, threadId, 1);
      last = thread.status;
      if (thread.status === wanted) return thread;
      if (!ACTIVE_STATUSES.has(thread.status)) {
        throw new Error(`thread ${threadId} ended with status ${thread.status} before reaching ${wanted}`);
      }

      return undefined;
    },
  );
}

async function waitForEnd(run: ScenarioRun, threadId: string): Promise<ThreadSummary> {
  let last = "unknown";

  return pollUntil(
    run,
    () => `thread ${threadId} to stop (last ${last})`,
    async () => {
      const { thread } = await readThread(run.ctx, threadId, 1);
      last = thread.status;

      return ACTIVE_STATUSES.has(thread.status) ? undefined : thread;
    },
  );
}

function lastAssistantText(read: ThreadReadResult): string | undefined {
  const item = [...read.items].reverse().find((entry) => entry.type === "assistant_message");

  return item?.text?.trim();
}

async function findProject(ctx: ScenarioContext, name: string): Promise<ProjectRow> {
  const wanted = name.toLowerCase();
  let cursor: number | string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const result = await callTool<ProjectListResult>(ctx, "t3_project_list", cursor === undefined ? {} : { cursor });
    assert.ok(Array.isArray(result.projects), "t3_project_list must return a projects array");

    const found = result.projects.find(
      (project) => typeof project.title === "string" && project.title.toLowerCase() === wanted,
    );
    if (found) return found;
    if (result.nextCursor === null || result.nextCursor === undefined) break;

    cursor = result.nextCursor;
  }
  assert.fail(`No T3 project titled "${name}"`);
}

// Settles and archives one thread, stopping it first when it is still active.
// Returns false when the thread was already archived.
async function settleAndArchive(ctx: ScenarioContext, threadId: string): Promise<boolean> {
  const { thread } = await readThread(ctx, threadId, 1);
  if (thread.archived === true) return false;

  if (ACTIVE_STATUSES.has(thread.status)) {
    try {
      await callTool<InterruptResult>(ctx, "t3_thread_interrupt", { threadId, reason: INTERRUPT_REASON });
      await callTool<WaitResult>(ctx, "t3_thread_wait", { threadId, timeoutMs: CLEANUP_WAIT_MS });
    } catch {
      // Archiving below is what matters; a failed stop must not block it.
    }
  }
  if (thread.settled !== true) await organize(ctx, threadId, "settle");
  await organize(ctx, threadId, "archive");

  return true;
}

async function cleanupLaunched(run: ScenarioRun): Promise<string[]> {
  const failures: string[] = [];
  for (const threadId of run.launched) {
    if (run.archived.has(threadId)) continue;

    try {
      await settleAndArchive(run.ctx, threadId);
      run.archived.add(threadId);
    } catch (error) {
      failures.push(`${threadId}: ${describeError(error)}`);
    }
  }

  return failures;
}

async function cleanupMatching(
  ctx: ScenarioContext,
  query: string,
  matchesTitle: (title: string) => boolean,
): Promise<number> {
  const result = await callTool<SearchResult>(ctx, "t3_thread_search", { query, limit: 50 });
  assert.ok(Array.isArray(result.matches), "t3_thread_search must return a matches array");

  const threadIds = [
    ...new Set(
      result.matches
        .filter((match) => typeof match.title === "string" && matchesTitle(match.title))
        .map((match) => match.threadId),
    ),
  ];
  const failures: string[] = [];
  let archived = 0;
  for (const threadId of threadIds) {
    try {
      if (await settleAndArchive(ctx, threadId)) archived += 1;
    } catch (error) {
      failures.push(`${threadId}: ${describeError(error)}`);
    }
  }
  if (failures.length > 0)
    throw new Error(`Could not settle and archive ${failures.length} thread(s): ${failures.join("; ")}`);

  return archived;
}

// Wraps a scenario body so every thread it launched is settled and archived
// afterwards, whether the body passed or failed.
function tracked(
  id: string,
  body: (run: ScenarioRun) => Promise<Record<string, unknown>>,
): (ctx: ScenarioContext) => Promise<Record<string, unknown>> {
  return async (ctx) => {
    const run: ScenarioRun = { ctx, id, deadline: Date.now() + ctx.timeoutMs, launched: [], archived: new Set() };
    let details: Record<string, unknown>;
    try {
      details = await body(run);
    } catch (error) {
      await cleanupLaunched(run);
      throw error;
    }
    const failures = await cleanupLaunched(run);
    if (failures.length > 0) throw new Error(`${id} could not settle and archive its threads: ${failures.join("; ")}`);

    return details;
  };
}

// S1: "What's going on?"
async function inboxOverview(run: ScenarioRun): Promise<Record<string, unknown>> {
  const inbox = await readInbox(run.ctx);
  assert.equal(typeof inbox.needsYouIncomplete, "boolean", "needsYouIncomplete must be a boolean");

  if (inbox.needsYouIncomplete) assertCount(inbox.uninspected, "uninspected");
  assertCount(inbox.omitted, "omitted");
  assertCount(inbox.counts.running, "counts.running");
  assertCount(inbox.counts.unsettledBacklog, "counts.unsettledBacklog");
  assertIsoTimestamp(inbox.checkedAt, "checkedAt");
  assertIsoTimestamp(inbox.since, "since");

  return {
    needsYou: inbox.needsYou.length,
    needsYouIncomplete: inbox.needsYouIncomplete,
    new: inbox.new.length,
    omitted: inbox.omitted,
    counts: inbox.counts,
    since: inbox.since,
    checkedAt: inbox.checkedAt,
  };
}

// S2: find a thread by title, read its latest messages, see it in the recent list.
async function findAndRead(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const clientRequestId = randomUUID();
  const launched = await launch(run, SCENARIO_PROMPTS.reply("OK"), { scratch: true }, { clientRequestId });
  const threadId = launched.threadId;
  const wait = await waitForRun(run, threadId);

  const query = `${ctx.stamp} ${run.id}`;
  const match = await pollUntil(run, `t3_thread_search "${query}" to find ${threadId}`, async () => {
    const result = await callTool<SearchResult>(ctx, "t3_thread_search", { query });
    assert.ok(Array.isArray(result.matches), "t3_thread_search must return a matches array");

    return result.matches.find((entry) => entry.threadId === threadId);
  });
  assert.equal(match.title, threadTitle(ctx, run.id));
  assert.ok(typeof match.project === "string" && match.project.length > 0, "search match must carry the project title");
  assert.ok(typeof match.link === "string" && match.link.length > 0, "search match must carry a link");

  const read = await readThread(ctx, threadId);
  assert.equal(read.thread.threadId, threadId);
  assert.ok(read.items.length > 0, "t3_thread_read must return the latest items");

  const last = read.items[read.items.length - 1];
  assert.equal(last.type, "assistant_message", "the latest item must be the assistant reply");
  assert.equal(last.text?.trim(), "OK");

  const latest = await readThread(ctx, threadId, 1);
  assert.deepEqual(latest.items, [last]);
  assert.equal(latest.earlierPosition, last.position);

  const first = await callTool<ThreadReadResult>(ctx, "t3_thread_read", { threadId, afterPosition: -1, limit: 1 });
  assert.equal(first.items[0]?.type, "user_message");
  assert.equal(first.earlierPosition, null);
  assert.equal(first.olderAvailable, false);

  const list = await callTool<ThreadListResult>(ctx, "t3_thread_list", {});
  assert.ok(Array.isArray(list.threads), "t3_thread_list must return a threads array");

  const row = list.threads.find((entry) => entry.threadId === threadId);
  assert.ok(row, `t3_thread_list must include ${threadId}`);

  const lookup = await callTool<ThreadListResult>(ctx, "t3_thread_list", { clientRequestId });
  assert.deepEqual(
    lookup.threads.map((entry) => entry.threadId),
    [threadId],
  );

  // With linked machines, each row also names its own.
  const keys = Object.keys(row).filter((key) => key !== "environmentId" && key !== "machine");
  assert.deepEqual(keys.sort(), COMPACT_ROW_KEYS, "t3_thread_list rows must carry compact fields only");

  return {
    threadId,
    link: launched.link,
    waitStatus: wait.status,
    project: match.project,
    source: match.source,
    itemCount: read.items.length,
    olderAvailable: read.olderAvailable,
    listedStatus: row.status,
  };
}

// S3: start work in a project named by voice, then settle and archive it.
async function projectLifecycle(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const project = await findProject(ctx, ctx.projectName);
  assert.equal(typeof project.projectId, "string", "project rows must carry projectId");

  const launched = await launch(run, SCENARIO_PROMPTS.reply("OK"), { projectId: project.projectId });
  const threadId = launched.threadId;
  assert.ok(launched.link.length > 0, "t3_thread_launch must return a non-empty link");

  const wait = await waitForRun(run, threadId);

  const read = await readThread(ctx, threadId);
  assert.equal(read.thread.runtimeMode, "full-access");
  assert.equal(
    read.thread.project?.toLowerCase(),
    ctx.projectName.toLowerCase(),
    "thread summary must name the resolved project",
  );
  assert.equal(lastAssistantText(read), "OK");

  await settleThenArchive(run, threadId);
  const list = await callTool<ThreadListResult>(ctx, "t3_thread_list", { settled: "all" });
  assert.ok(Array.isArray(list.threads), "t3_thread_list must return a threads array");
  assert.ok(!list.threads.some((entry) => entry.threadId === threadId), "an archived thread must not be listed");

  const archive = await callTool<ThreadListResult>(ctx, "t3_thread_list", {
    projectId: project.projectId,
    archived: true,
    titleContains: threadTitle(ctx, run.id),
  });
  const archived = archive.threads.find((entry) => entry.threadId === threadId);
  assert.ok(archived?.archivedAt, "the archived list must include the thread and its archive timestamp");

  return {
    projectId: project.projectId,
    project: project.title,
    threadId,
    link: launched.link,
    waitStatus: wait.status,
    finalStatus: read.thread.status,
    runtimeMode: read.thread.runtimeMode,
  };
}

// S4: steer a long-running turn, interrupt it, and see it stopped in the inbox.
async function steerAndInterrupt(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const since = sinceJustBefore();
  const launched = await launch(run, SCENARIO_PROMPTS.sleep(SLEEP_SECONDS));
  const threadId = launched.threadId;
  await waitForStatus(run, threadId, "running");

  const steer = await callTool<SendResult>(ctx, "t3_thread_send", { threadId, message: STEER_MESSAGE, mode: "steer" });
  assert.equal(steer.delivery, "steered");
  assert.equal(typeof steer.read, "boolean");

  const interrupt = await callTool<InterruptResult>(ctx, "t3_thread_interrupt", { threadId, reason: INTERRUPT_REASON });
  assert.equal(interrupt.status, "interrupt_requested");

  const wait = await waitForRun(run, threadId);
  const final = await waitForEnd(run, threadId);
  // Real T3 ends an interrupted turn as `interrupted` or `cancelled` depending on timing; both are "stopped".
  assert.ok(
    final.status === "interrupted" || final.status === "cancelled",
    `interrupted thread ends stopped, got ${String(final.status)}`,
  );

  const inbox = await readInbox(ctx, { since, limit: 20 });
  const entry = inbox.new.find((item) => item.threadId === threadId);
  assert.ok(entry, `t3_inbox (since ${since}) must list ${threadId} in new`);
  assert.equal(entry.outcome, "stopped");

  return {
    threadId,
    link: launched.link,
    since,
    delivery: steer.delivery,
    read: steer.read,
    interruptStatus: interrupt.status,
    waitStatus: wait.status,
    finalStatus: final.status,
    inboxOutcome: entry.outcome,
  };
}

// S5: the agent asks a question; the inbox surfaces it; the orchestrator answers it.
async function answerQuestion(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const questionText = "Pick a color";
  const launched = await launch(run, SCENARIO_PROMPTS.ask(questionText, "red", "blue"));
  const threadId = launched.threadId;

  const pending = await pollUntil(run, `t3_inbox to list a question from ${threadId}`, async () => {
    const inbox = await readInbox(ctx);
    if (inbox.new.some((item) => item.threadId === threadId)) {
      throw new Error(`thread ${threadId} finished without asking a question`);
    }

    return inbox.needsYou.find((item) => item.threadId === threadId && item.kind === "question");
  });
  assert.equal(pending.question, questionText);
  assert.ok(Array.isArray(pending.options), "a question must carry its option labels");
  assert.ok(
    pending.options.includes("red") && pending.options.includes("blue"),
    `options must include red and blue, got ${JSON.stringify(pending.options)}`,
  );
  assert.ok(
    typeof pending.requestId === "string" && pending.requestId.length > 0,
    "a question must carry its requestId",
  );
  assert.ok(
    typeof pending.questionId === "string" && pending.questionId.length > 0,
    "a question must carry its questionId",
  );

  const { requestId, questionId } = pending;

  const request = await callTool<PendingRequestRead>(ctx, "t3_pending_request", {
    action: "read",
    threadId,
    requestId,
  });
  assert.ok(Array.isArray(request.questions), "t3_pending_request read must return questions");

  const question = request.questions.find((entry) => entry.id === questionId);
  assert.ok(question, `t3_pending_request read must include question ${questionId}`);
  assert.equal(question.question, questionText);

  const labels = question.options.map((option) => option.label);
  assert.ok(
    labels.includes("red") && labels.includes("blue"),
    `question options must include red and blue, got ${JSON.stringify(labels)}`,
  );

  await callTool<Record<string, unknown>>(ctx, "t3_pending_request", {
    action: "respond",
    threadId,
    requestId,
    answers: { [questionId]: "red" },
  });
  const wait = await waitForRun(run, threadId);
  const read = await readThread(ctx, threadId);
  assert.equal(lastAssistantText(read), "red");

  return {
    threadId,
    link: launched.link,
    requestId,
    questionId,
    options: pending.options,
    waitStatus: wait.status,
    finalStatus: read.thread.status,
  };
}

// S6: queue a message on a running turn, then list, read, edit, reorder, and cancel it.
async function editQueue(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  // Queued texts are harmless prompts in case one ever runs.
  const queuedText = SCENARIO_PROMPTS.reply("QUEUED");
  const editedText = SCENARIO_PROMPTS.reply("EDITED");
  const launched = await launch(run, SCENARIO_PROMPTS.sleep(SLEEP_SECONDS));
  const threadId = launched.threadId;
  await waitForStatus(run, threadId, "running");

  const send = await callTool<SendResult>(ctx, "t3_thread_send", { threadId, message: queuedText, mode: "queue" });
  assert.ok(!("read" in send));

  const listed = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.ok(Array.isArray(listed.items), "t3_queue list must return an items array");

  const queued = listed.items.find((item) => item.text === queuedText);
  assert.ok(queued, `t3_queue list must show the queued message (send delivery: ${send.delivery})`);

  const { queuedRunId } = queued;

  const readBack = await callTool<QueueItem>(ctx, "t3_queue", { action: "read", threadId, queuedRunId });
  assert.equal(readBack.text, queuedText);

  await callTool<Record<string, unknown>>(ctx, "t3_queue", { action: "edit", threadId, queuedRunId, text: editedText });
  const afterEdit = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.ok(Array.isArray(afterEdit.items), "t3_queue list must return an items array");
  assert.equal(
    afterEdit.items.find((item) => item.queuedRunId === queuedRunId)?.text,
    editedText,
    "t3_queue list must show the edited text",
  );

  // `beforeRunId: null` moves the message behind a second one. T3 refuses a reorder that changes
  // nothing ("Command produced no domain events."), so the queue needs two messages.
  const laterText = SCENARIO_PROMPTS.reply("LATER");
  await callTool<SendResult>(ctx, "t3_thread_send", { threadId, message: laterText, mode: "queue" });
  const withLater = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.ok(Array.isArray(withLater.items), "t3_queue list must return an items array");

  const later = withLater.items.find((item) => item.text === laterText);
  assert.ok(later, "t3_queue list must show the second queued message");
  assert.equal(withLater.items.at(-1)?.queuedRunId, later.queuedRunId, "a queued message goes to the end");

  // A target that is not another queued message is refused and leaves the queue as it was.
  const refused = await callToolError(ctx, "t3_queue", {
    action: "reorder",
    threadId,
    queuedRunId,
    beforeRunId: queuedRunId,
  });
  assert.match(refused, /is not queued/, "reorder before itself must be refused as not queued");

  const afterRefused = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.deepEqual(
    afterRefused.items.map((item) => item.queuedRunId),
    withLater.items.map((item) => item.queuedRunId),
    "a refused reorder must leave the queue unchanged",
  );

  await callTool<Record<string, unknown>>(ctx, "t3_queue", {
    action: "reorder",
    threadId,
    queuedRunId,
    beforeRunId: null,
  });
  const afterReorder = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.ok(Array.isArray(afterReorder.items), "t3_queue list must return an items array");
  assert.deepEqual(
    afterReorder.items.map((item) => item.queuedRunId),
    [later.queuedRunId, queuedRunId],
    "reorder with beforeRunId null must move it to the end",
  );

  await callTool<Record<string, unknown>>(ctx, "t3_queue", {
    action: "cancel",
    threadId,
    queuedRunId: later.queuedRunId,
  });
  await callTool<Record<string, unknown>>(ctx, "t3_queue", { action: "cancel", threadId, queuedRunId });
  const afterCancel = await callTool<QueueListResult>(ctx, "t3_queue", { action: "list", threadId });
  assert.ok(Array.isArray(afterCancel.items), "t3_queue list must return an items array");
  assert.equal(afterCancel.items.length, 0, "the queue must be empty after cancel");

  const interrupt = await callTool<InterruptResult>(ctx, "t3_thread_interrupt", { threadId, reason: INTERRUPT_REASON });
  const wait = await waitForRun(run, threadId);
  const final = await waitForEnd(run, threadId);

  return {
    threadId,
    link: launched.link,
    delivery: send.delivery,
    queuedRunId,
    interruptStatus: interrupt.status,
    waitStatus: wait.status,
    finalStatus: final.status,
  };
}

// S7: scratch thread lifecycle visible in the inbox, then acknowledged by settling.
async function inboxLifecycle(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const since = sinceJustBefore();
  const launched = await launch(run, SCENARIO_PROMPTS.reply("OK"));
  const threadId = launched.threadId;
  const wait = await waitForRun(run, threadId);

  const before = await readInbox(ctx, { since, limit: 20 });
  const entry = before.new.find((item) => item.threadId === threadId);
  assert.ok(entry, `t3_inbox (since ${since}) must list ${threadId} in new`);
  assert.equal(entry.outcome, "finished");
  assert.ok(
    typeof entry.preview === "string" && entry.preview.includes("OK"),
    `the finished entry must carry a preview containing OK, got ${JSON.stringify(entry.preview)}`,
  );

  await organize(ctx, threadId, "settle");
  const after = await readInbox(ctx, { since, limit: 20 });
  const stillListed =
    after.new.some((item) => item.threadId === threadId) || after.needsYou.some((item) => item.threadId === threadId);
  assert.ok(!stillListed, "a settled thread must leave the inbox");

  await organize(ctx, threadId, "archive");
  run.archived.add(threadId);

  return {
    threadId,
    link: launched.link,
    since,
    waitStatus: wait.status,
    outcome: entry.outcome,
    preview: entry.preview,
  };
}

// S8: start a thread that returns a structured result, then rename it and regenerate its title.
async function renameThread(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const outputSchema = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  };
  const launched = await launch(
    run,
    `${SCENARIO_PROMPTS.reply("OK")}. Return that word as \`answer\`.`,
    { scratch: true },
    { outputSchema },
  );
  const threadId = launched.threadId;
  const wait = await waitForRun(run, threadId, true);
  assert.equal(wait.status, "completed");
  assert.ok(
    isRecord(wait.output) && typeof wait.output.answer === "string",
    `t3_thread_wait with untilOutput must return the output, got ${JSON.stringify(wait.output)}`,
  );
  assert.match(wait.output.answer, /OK/, "the structured answer carries the reply");

  const title = `${threadTitle(ctx, run.id)} renamed`;
  const renamed = await callTool<ThreadUpdateResult>(ctx, "t3_thread_update", { threadId, action: "rename", title });
  assert.equal(renamed.title, title, "t3_thread_update must return the new title");

  const found = await callTool<SearchResult>(ctx, "t3_thread_search", { query: title, limit: 5 });
  assert.ok(
    found.matches.some((match) => match.threadId === threadId && match.title === title),
    "the renamed thread is found by its new title",
  );
  assert.equal((await readThread(ctx, threadId, 1)).thread.title, title);

  const regenerating = await callTool<ThreadUpdateResult>(ctx, "t3_thread_update", {
    threadId,
    action: "regenerate_title",
  });
  assert.ok(isRecord(regenerating.titleRegeneration), "regenerate_title must report the regeneration request");

  return { threadId, link: launched.link, output: wait.output, renamedTo: title };
}

/** Picks the scenario model from orchestrator_capabilities, the way an orchestrator would. */
async function pickModel(ctx: ScenarioContext): Promise<{ instanceId: string; model: string }> {
  const wanted = ctx.modelSelection ?? DEFAULT_SCENARIO_MODEL;
  const capabilities = await callTool<CapabilitiesResult>(ctx, "orchestrator_capabilities", {});
  assert.ok(
    Array.isArray(capabilities.providers) && capabilities.providers.length > 0,
    "orchestrator_capabilities must list providers",
  );

  const provider = capabilities.providers.find((entry) => entry.providerInstanceId === wanted.instanceId);
  assert.ok(provider, `orchestrator_capabilities must list provider ${wanted.instanceId}`);
  assert.ok(
    provider.models.some((model) => model.id === wanted.model),
    `orchestrator_capabilities must list model ${wanted.model}`,
  );

  return wanted;
}

function workDir(ctx: ScenarioContext): string {
  assert.ok(ctx.workDir, "this scenario needs ctx.workDir");

  return ctx.workDir;
}

/** Clones the sample repository and registers it as a project. */
async function clonedProject(run: ScenarioRun): Promise<ProjectRecord> {
  const { ctx } = run;
  const destinationPath = `${workDir(ctx)}/hello-${ctx.stamp}-${run.id}`;
  const clone = await callTool<CloneResult>(ctx, "t3_project_clone", { remoteUrl: CLONE_URL, destinationPath });
  assert.equal(clone.cwd, destinationPath, "t3_project_clone must clone into the requested folder");

  const project = await callTool<ProjectRecord>(ctx, "t3_project_create", {
    title: threadTitle(ctx, run.id),
    workspaceRoot: clone.cwd,
  });
  assert.equal(project.workspaceRoot, clone.cwd);

  return project;
}

// S9: clone a repository, register it, pick a model, and rename the project; create a project in a new folder.
async function projectSetup(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const model = await pickModel(ctx);
  const registered = await clonedProject(run);
  const project = await callTool<ProjectRecord>(ctx, "t3_project_update", {
    projectId: registered.id,
    title: `${registered.title} renamed`,
  });
  assert.equal(project.title, `${registered.title} renamed`, "t3_project_update must rename the project");

  // T3 lists projects oldest first, so on a machine with more projects than a page holds the new
  // one is on a later page.
  const listed = await findProject(ctx, project.title);
  assert.deepEqual(
    { projectId: listed.projectId, title: listed.title },
    { projectId: project.id, title: project.title },
    "the new project is listed",
  );

  const createdRoot = `${workDir(ctx)}/created-${ctx.stamp}`;
  const created = await callTool<ProjectRecord>(ctx, "t3_project_create", {
    title: `${threadTitle(ctx, run.id)} created`,
    workspaceRoot: createdRoot,
  });
  assert.equal(created.workspaceRoot, createdRoot, "a missing workspace root is created");

  return {
    projectId: project.id,
    workspaceRoot: project.workspaceRoot,
    model,
    createdProjectId: created.id,
    createdRoot,
  };
}

// S10: schedule a task, list it, run it now (a new full-access thread), delete it.
async function scheduledTask(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const project = await clonedProject(run);
  const title = threadTitle(ctx, run.id);
  const runAt = new Date(Date.now() + FAR_FUTURE_MS).toISOString();
  const task = await callTool<ScheduledTask>(ctx, "schedule_task", {
    projectId: project.id,
    title,
    prompt: SCENARIO_PROMPTS.reply("SCHEDULED"),
    schedule: { type: "once", runAt },
  });
  const taskId = task.scheduledTaskId;
  let deleted = false;
  try {
    assert.equal(typeof taskId, "string", "schedule_task must return a scheduledTaskId");
    assert.equal(task.boundThreadId ?? null, null, "a task created through DevSpace is not bound to a thread");

    assert.equal(task.sendMode, "queue", "new threads always queue");

    const listed = await callTool<ScheduledTaskList>(ctx, "list_scheduled_tasks", { projectId: project.id });
    assert.equal(listed.tasks.find((entry) => entry.scheduledTaskId === taskId)?.sendMode, "queue");

    for (const entry of listed.tasks) assert.ok(!("webhookUrl" in entry), "webhook URLs are never returned");

    const started = await callTool<RunNowResult>(ctx, "run_scheduled_task_now", { taskId });
    assert.equal(typeof started.threadId, "string", "run_scheduled_task_now must start a thread");

    const threadId = started.threadId as string;
    run.launched.push(threadId);
    assert.ok(!("lastRunQueued" in started), "a new thread has no busy turn to queue behind");

    const wait = await waitForRun(run, threadId);
    const read = await readThread(ctx, threadId);
    assert.equal(read.thread.runtimeMode, "full-access", "scheduled runs run in full-access mode");
    assert.equal(read.thread.status, "completed", `the scheduled run must complete, got ${read.thread.status}`);
    assert.equal(lastAssistantText(read), "SCHEDULED");

    await callTool<Record<string, unknown>>(ctx, "delete_scheduled_task", { scheduledTaskId: taskId });
    deleted = true;
    const after = await callTool<ScheduledTaskList>(ctx, "list_scheduled_tasks", { projectId: project.id });
    assert.ok(!after.tasks.some((entry) => entry.scheduledTaskId === taskId), "a deleted task is no longer listed");

    return {
      projectId: project.id,
      taskId,
      threadId,
      link: started.link,
      waitStatus: wait.status,
      runtimeMode: read.thread.runtimeMode,
    };
  } finally {
    if (!deleted && typeof taskId === "string") {
      await callTool<Record<string, unknown>>(ctx, "delete_scheduled_task", { scheduledTaskId: taskId }).catch(
        () => undefined,
      );
    }
  }
}

// S11: read a thread's model, fork it, link and unlink pull requests on it, and watch a pull
// request from a thread that works in that pull request's repository.
async function threadTools(run: ScenarioRun): Promise<Record<string, unknown>> {
  const { ctx } = run;
  const launched = await launch(run, SCENARIO_PROMPTS.reply("OK"));
  const threadId = launched.threadId;
  const wait = await waitForRun(run, threadId);
  assert.equal(wait.status, "completed", "the source run must complete before forking");

  // The model and modes, then a write that sets the model the thread already has.
  const configuration = await callTool<ThreadConfiguration>(ctx, "t3_thread_configure", { threadId });
  assert.equal(configuration.threadId, threadId);
  assert.equal(configuration.runtimeMode, "full-access", "a bridge-launched thread is full-access");
  assert.equal(typeof configuration.modelSelection.model, "string", "t3_thread_configure must return the model");

  if (ctx.modelSelection) assert.equal(configuration.modelSelection.model, ctx.modelSelection.model);
  const set = await callTool<{ sequence: number }>(ctx, "t3_thread_configure", {
    threadId,
    modelSelection: configuration.modelSelection,
  });
  assert.equal(typeof set.sequence, "number", "setting the model returns a sequence");
  assert.equal(
    (await callTool<ThreadConfiguration>(ctx, "t3_thread_configure", { threadId })).modelSelection.model,
    configuration.modelSelection.model,
  );

  // A fork is a new idle thread with the same setup; both threads list the transfer.
  const forkTitle = `${threadTitle(ctx, run.id)} fork`;
  const fork = await callTool<TransferResult>(ctx, "t3_thread_transfer", {
    threadId,
    action: "fork",
    title: forkTitle,
  });
  assert.equal(typeof fork.targetThreadId, "string", "fork must return targetThreadId");
  assert.notEqual(fork.targetThreadId, threadId);

  run.launched.push(fork.targetThreadId);
  const forked = (await readThread(ctx, fork.targetThreadId, 2)).thread;
  assert.equal(forked.title, forkTitle);
  assert.equal(forked.runtimeMode, "full-access", "the fork keeps the source's runtime mode");
  assert.ok(!ACTIVE_STATUSES.has(forked.status), `a fork runs nothing until it is messaged (status ${forked.status})`);

  for (const id of [threadId, fork.targetThreadId]) {
    const status = await callTool<TransferStatus>(ctx, "t3_thread_transfer", { threadId: id, action: "status" });
    assert.ok(
      status.transfers.some(
        (transfer) => transfer.sourceThreadId === threadId && transfer.targetThreadId === fork.targetThreadId,
      ),
      `the fork is among the context transfers of ${id === threadId ? "its source" : "the fork"}`,
    );
  }

  // Link two pull requests and unlink one by URL at once; then wait for T3 to read the other's
  // state and unlink it with the batch tool.
  const linked = await callTool<LinkResult>(ctx, "link_pull_requests", {
    threadId,
    urls: [SCENARIO_PULL_REQUEST, SCENARIO_SECOND_PULL_REQUEST, "https://example.com/not-a-pull-request"],
  });
  assert.equal(linked.linkedCount, 2);
  assert.deepEqual(
    linked.linked.map((group) => [...group.numbers].sort((x, y) => x - y)),
    [[2, 37]],
  );
  assert.deepEqual(linked.invalidUrls, ["https://example.com/not-a-pull-request"]);

  const unlinkedOne = await callTool<UnlinkOneResult>(ctx, "unlink_pull_request", {
    threadId,
    url: SCENARIO_SECOND_PULL_REQUEST,
  });
  assert.deepEqual(
    [unlinkedOne.number, unlinkedOne.wasLinked],
    [2, true],
    "one pull request is unlinked by URL whatever its state",
  );

  const again = await callTool<UnlinkOneResult>(ctx, "unlink_pull_request", {
    threadId,
    url: SCENARIO_SECOND_PULL_REQUEST,
  });
  assert.equal(again.wasLinked, false);

  const entry = await pollUntil(run, "T3 to read the linked pull request's state", async () => {
    const listing = await callTool<PullRequestList>(ctx, "list_thread_pull_requests", { threadId });
    assert.deepEqual(
      listing.pullRequests.map((pullRequest) => pullRequest.url),
      [SCENARIO_PULL_REQUEST],
    );

    return typeof listing.pullRequests[0]!.state === "string" ? listing.pullRequests[0] : undefined;
  });
  const state = String(entry.state);
  assert.equal(entry.watching, false, "linking does not start a watch");

  // A scratch thread has no repository of its own, so it cannot arm a watch on a linked pull request.
  const scratchWatch = { threadId, url: SCENARIO_PULL_REQUEST };
  let refusal: string;
  try {
    refusal = await callToolError(ctx, "watch_pull_request", scratchWatch);
  } catch (error) {
    // The watch went through, or its answer was lost: it must not outlive the scenario.
    const removed = await callTool<WatchResult>(ctx, "unwatch_pull_request", scratchWatch).then(
      () => "the watch was removed",
      (cleanupError) => `the watch could NOT be removed: ${describeError(cleanupError)}`,
    );
    throw new Error(`${describeError(error)} (${removed})`);
  }
  assert.match(refusal, /watches only pull requests of the thread's own repository/);

  const stillLinked = await callTool<PullRequestList>(ctx, "list_thread_pull_requests", { threadId });
  assert.deepEqual(
    stillLinked.pullRequests.map((pullRequest) => [pullRequest.url, pullRequest.watching]),
    [[SCENARIO_PULL_REQUEST, false]],
  );

  // Every state: the pull request may have changed state since the listing above.
  const unlinked = await callTool<UnlinkResult>(ctx, "unlink_pull_requests", {
    threadId,
    states: [...PULL_REQUEST_STATES],
  });
  assert.deepEqual([unlinked.unlinkedCount, unlinked.remaining], [1, 0]);
  assert.deepEqual((await callTool<PullRequestList>(ctx, "list_thread_pull_requests", { threadId })).pullRequests, []);

  // A thread that works in a clone of the pull request's repository can watch it. The watch is
  // removed whatever happens next, so no failed step leaves a full-access thread watching a public
  // pull request; a failed removal fails the scenario.
  const repository = await clonedProject(run);
  const inRepository = await launch(run, SCENARIO_PROMPTS.reply("OK"), { projectId: repository.id });
  await waitForRun(run, inRepository.threadId);
  const watchTarget = { threadId: inRepository.threadId, url: SCENARIO_PULL_REQUEST };
  let watched: WatchResult;
  let unwatched: WatchResult | undefined;
  try {
    watched = await callTool<WatchResult>(ctx, "watch_pull_request", watchTarget);
  } finally {
    // Two attempts: a watch left behind would let anyone who comments on the public pull request
    // start turns in a full-access thread, and archiving the thread does not end it.
    const failures: string[] = [];
    for (let attempt = 0; attempt < 2 && unwatched?.watching !== false; attempt += 1) {
      unwatched = await callTool<WatchResult>(ctx, "unwatch_pull_request", watchTarget).catch((error: unknown) => {
        failures.push(describeError(error));

        return undefined;
      });
    }
    if (unwatched?.watching !== false) {
      // oxlint-disable-next-line no-unsafe-finally -- a watch left on outranks the step's own error
      throw new Error(
        `the watch on ${SCENARIO_PULL_REQUEST} may still be on in thread ${inRepository.threadId}: ${failures.join("; ") || "unwatch reported watching"}`,
      );
    }
  }
  assert.deepEqual([watched.number, watched.watching, watched.wasWatching], [37, true, false]);

  const afterWatch = await callTool<UnlinkOneResult>(ctx, "unlink_pull_request", watchTarget);
  assert.equal(afterWatch.wasLinked, true, "watching linked the pull request to the thread");

  // The thread's branches and worktrees (a scratch thread has no repository), its project, and linked machines.
  const refs = await callTool<WorktreeList>(ctx, "t3_worktree_list", { threadId });
  assert.equal(typeof refs.isRepo, "boolean", "t3_worktree_list must say whether the folder is a repository");
  assert.ok(Array.isArray(refs.refs));

  const row = await findProject(ctx, ctx.projectName);
  const project = await callTool<ProjectRecord>(ctx, "t3_project_read", { projectId: row.projectId });
  assert.deepEqual([project.id, project.title, project.workspaceRoot], [row.projectId, row.title, row.workspaceRoot]);

  const links = await callTool<EnvironmentLinks>(ctx, "t3_environment_links", {});
  assert.equal(typeof links.environmentId, "string");
  assert.ok(Array.isArray(links.links));
  assert.ok(launched.link.includes(links.environmentId), "thread links carry this machine's environment id");

  return {
    threadId,
    link: launched.link,
    model: configuration.modelSelection.model,
    forkThreadId: fork.targetThreadId,
    pullRequestState: state,
    isRepo: refs.isRepo,
    project: project.title,
    linkedEnvironments: links.links.length,
  };
}

export const SCENARIOS: Scenario[] = [
  { id: "S1", title: "What's going on? Check the inbox", targets: [...ALL_TARGETS], run: tracked("S1", inboxOverview) },
  {
    id: "S2",
    title: "Find a thread by title and read its latest messages",
    targets: [...ALL_TARGETS],
    run: tracked("S2", findAndRead),
  },
  {
    id: "S3",
    title: "Start work in a named project, wait, read, settle, archive",
    targets: [...ALL_TARGETS],
    run: tracked("S3", projectLifecycle),
  },
  {
    id: "S4",
    title: "Steer a long-running turn, then interrupt it",
    targets: [...NON_DEPLOYED_TARGETS],
    run: tracked("S4", steerAndInterrupt),
  },
  {
    id: "S5",
    title: "Answer an agent question surfaced by the inbox",
    targets: [...NON_DEPLOYED_TARGETS],
    run: tracked("S5", answerQuestion),
  },
  {
    id: "S6",
    title: "Queue a message on a running turn, then edit, reorder, and cancel it",
    targets: [...NON_DEPLOYED_TARGETS],
    run: tracked("S6", editQueue),
  },
  {
    id: "S7",
    title: "Scratch thread lifecycle with inbox preview and settling",
    targets: [...ALL_TARGETS],
    run: tracked("S7", inboxLifecycle),
  },
  {
    id: "S8",
    title: "Get a structured result from a thread, rename it, and regenerate its title",
    targets: [...ALL_TARGETS],
    run: tracked("S8", renameThread),
  },
  {
    id: "S9",
    title: "Clone and register a project, pick a model, rename the project",
    targets: [...ALL_TARGETS],
    run: tracked("S9", projectSetup),
  },
  {
    id: "S10",
    title: "Schedule a task, run it now as a full-access thread, delete it",
    targets: [...ALL_TARGETS],
    run: tracked("S10", scheduledTask),
  },
  {
    id: "S11",
    title: "Read a thread's model, fork it, link and unlink pull requests, and watch one from its own repository",
    targets: [...ALL_TARGETS],
    run: tracked("S11", threadTools),
  },
];

function selectScenarios(kind: ScenarioTargetKind, ids?: string[]): Scenario[] {
  if (ids === undefined) return SCENARIOS.filter((scenario) => scenario.targets.includes(kind));

  return ids.map((id) => {
    const scenario = SCENARIOS.find((entry) => entry.id === id);
    if (!scenario) throw new Error(`Unknown scenario ${id}`);
    if (!scenario.targets.includes(kind)) throw new Error(`Scenario ${id} does not run against the ${kind} target`);

    return scenario;
  });
}

/**
 * Runs the selected scenarios (default: every scenario for ctx.kind) one after
 * another. A failing scenario is reported, not thrown, and any thread titled
 * for it is swept up so the next scenario starts clean.
 */
export async function runScenarios(ctx: ScenarioContext, ids?: string[]): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of selectScenarios(ctx.kind, ids)) {
    try {
      const details = await scenario.run(ctx);
      results.push({ id: scenario.id, ok: true, details });
    } catch (error) {
      let message = describeError(error);
      try {
        const title = threadTitle(ctx, scenario.id);
        await cleanupMatching(ctx, `${ctx.stamp} ${scenario.id}`, (candidate) => candidate === title);
      } catch (cleanupError) {
        message += ` (cleanup: ${describeError(cleanupError)})`;
      }
      results.push({ id: scenario.id, ok: false, error: message });
    }
  }

  return results;
}

/** Settles and archives every unarchived thread whose title carries ctx.stamp; returns how many it archived. */
export async function cleanupScenarioThreads(ctx: ScenarioContext): Promise<number> {
  return cleanupMatching(ctx, ctx.stamp, (title) => title.includes(ctx.stamp));
}
