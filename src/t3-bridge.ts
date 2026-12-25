/**
 * T3 Code orchestration bridge (plan 015).
 *
 * Exposes a fixed allowlist of T3 Code's orchestration tools, plus the DevSpace-native
 * `t3_inbox`, through DevSpace's MCP server. The bridge talks to T3 Code's local Streamable
 * HTTP MCP endpoint with a full-access client credential minted headlessly through the T3 CLI
 * pairing flow. The credential lives in memory only and is never logged or returned.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { ProtocolError, SdkHttpError } from "@modelcontextprotocol/client";
import type { McpServer, CallToolResult } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import type { AnnotationProfile, ServerConfig, T3BridgeConfig } from "./config.js";
import { logEvent, type LoggingConfig } from "./logger.js";
import { toolAnnotationsForProfile } from "./mcp-bridge-utils.js";
import { bridgeChildEnvironment } from "./shell-environment.js";
import { principalFromAuth } from "./t3-events/principal.js";
import { inboxProjectScope } from "./t3-events/principal.js";
import type { T3EventStore, T3InboxCursor, T3RecentEventPosition } from "./t3-events/store.js";
import { DEVSPACE_VERSION } from "./version.js";

export const T3_CAPABILITY = "t3";

export const T3_INBOX_TOOL = "t3_inbox";

export const T3_UNREACHABLE_MESSAGE = "T3 Code is not reachable on this machine.";
/** Answer to any call that names another machine; such a call is never forwarded. */
export const T3_ENVIRONMENT_REJECTED_MESSAGE =
  "environmentId is not supported: these tools act only on the T3 Code of the machine DevSpace runs on, so a thread cannot be started or reached on another machine through them. t3_environment_links only lists linked machines. To act on this machine instead, call the tool again without environmentId.";
const T3_CREDENTIAL_REJECTED_MESSAGE = "T3 Code rejected DevSpace's credential.";

const T3_SCOPES = ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"] as const;
const PAIRING_TTL = "2m";
const CLI_TIMEOUT_MS = 30_000;
const CLI_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const OAUTH_TIMEOUT_MS = 15_000;
// T3 accepts loopback http redirect URIs and never calls them; the code is read from the decision response.
const OAUTH_REDIRECT_URI = "http://127.0.0.1:53682/callback";
const DAY_MS = 24 * 60 * 60 * 1000;
// Renew when fewer than min(three days, 10% of the token's lifetime) remain.
const TOKEN_RENEW_MARGIN_MS = 3 * DAY_MS;
const TOKEN_RENEW_FRACTION = 0.1;
const DEFAULT_TOKEN_LIFETIME_MS = 30 * DAY_MS;
const DEFAULT_CATALOG_TIMEOUT_MS = 3_000;
/** After a failed or timed-out catalog load, sessions get the fallback catalog at once for this long. */
const CATALOG_FALLBACK_MS = 60_000;
/** A project id the project list did not contain is not looked up again for this long. */
const PROJECT_MISS_TTL_MS = 60_000;
const REACHABILITY_TIMEOUT_MS = 2_000;
const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const WAIT_DEFAULT_MS = 20_000;
const WAIT_MAX_MS = 25_000;
const WAIT_TIMEOUT_DESCRIPTION = `Default ${WAIT_DEFAULT_MS}, max ${WAIT_MAX_MS}.`;
const READ_DEFAULT_LIMIT = 6;
const READ_DEFAULT_MAX_CHARS = 1_500;
const TAIL_MAX_PAGES = 40;
const PROJECT_MAX_PAGES = 20;
const INBOX_DEFAULT_LIMIT = 8;
const INBOX_MAX_LIMIT = 20;
const INBOX_PAGE_SIZE = 100;
/** At most 1000 unsettled top-level rows per listing (all projects or one selected project). */
const INBOX_MAX_ROWS = 1_000;
const INBOX_MAX_INSPECTED = 60;
const INBOX_MAX_REPORTED = 1_000;
const INBOX_CONCURRENCY = 4;
const INBOX_PREVIEW_COUNT = 5;
const INBOX_PREVIEW_CHARS = 300;
const INBOX_RECENT_EVENT_LIMIT = 100;
const SELF_ACTION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_T3_PRINCIPAL = "default";
const INBOX_EVENT_POSITION_PREFIX = "event:";

const T3_GUIDANCE =
  "Find threads with t3_thread_search or t3_thread_list; never ask the user for IDs. Refer to threads by title and project, and give the thread link when the user may want to open it in the T3 app. Threads you launch always run in full-access mode.";

/**
 * Tools T3 runs against "this thread" when `threadId` is omitted. An outside client has no thread,
 * so the bridge requires `threadId` and answers without contacting T3 when it is missing.
 */
const THREAD_REQUIRED_TOOLS = new Set([
  "t3_pending_request",
  "t3_thread_organize",
  "t3_queue",
  "t3_thread_update",
  "watch_pull_request",
  "unwatch_pull_request",
  "link_pull_requests",
  "list_thread_pull_requests",
  "unlink_pull_requests",
  "unlink_pull_request",
  "t3_thread_configure",
  "t3_thread_transfer",
  "t3_worktree_list",
]);
const CLIENT_REQUEST_ID_TOOLS = new Set([
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_interrupt",
  "t3_thread_update",
]);
/** Read-only T3 tools: safe to retry once after the connection dropped mid-request. */
const IDEMPOTENT_READ_TOOLS = new Set([
  "t3_project_list",
  "t3_thread_search",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
  "list_scheduled_tasks",
  "orchestrator_capabilities",
  "list_thread_pull_requests",
  "t3_worktree_list",
  "t3_project_read",
  "t3_environment_links",
]);
/**
 * Writes that set a thread or project to the given values and answer a repeat as they answered
 * the first attempt, so a retry is invisible unless another session changed the value between
 * the two attempts. Left out although they also set a value:
 * - `link_pull_requests`, `unlink_pull_request`, `unlink_pull_requests`: the result says what the
 *   call changed (`linked` or `alreadyLinked`, `wasLinked`, `unlinked`), and a repeat would report
 *   that nothing changed when the first attempt did it.
 * - `watch_pull_request` and `unwatch_pull_request`: a watch is a trigger that starts agent turns,
 *   and a repeat could restore one that another session removed in between (or remove one it set).
 */
const REPEATABLE_WRITE_TOOLS = new Set(["t3_project_update", "t3_thread_configure"]);
const WATCH_TARGET_REQUIRED_MESSAGE =
  "watch_pull_request needs the pull request itself: pass `url`, or `repository` and `number`. Nothing was sent.";
const WATCH_NOT_SENT_MESSAGE =
  "T3 Code connection failed while DevSpace looked up the thread's repository for watch_pull_request; the watch was not sent.";
/** T3's hint for a thread it cannot find: it tells the caller to pass `environmentId`, which is refused here. */
const T3_OTHER_ENVIRONMENT_HINT = /\s*Thread ids belong to one environment:[^.]*\./g;
/** What replaces it. It sits inside T3's failure JSON as well, so it must stay free of quotes and backslashes. */
const LOCAL_THREAD_HINT =
  " These tools reach only the T3 Code of the machine DevSpace runs on; find the thread with t3_thread_search or t3_thread_list.";
/**
 * A repository key the watch scope can use: `host/owner/name`. When T3 cannot parse a remote, its
 * key is the remote URL itself, credentials and all; such a key matches no pull request and must
 * not be printed.
 */
const REPOSITORY_KEY = /^[a-z0-9.-]+(?::\d+)?(?:\/[^\s/@:?#]+)+$/;
/**
 * Path of a pull request below its repository on GitHub, GitLab, Bitbucket, Forgejo, and Azure
 * DevOps. Only GitLab puts `/-/` before it; T3 reads `/o/r/-/pulls/1` as repository `o/r/-`.
 */
const PULL_REQUEST_PATH = /^\/(?:pull|pulls|-\/merge_requests|pull-requests|pullrequest)\/\d+\/?$/;
const WORKTREE_LIST_DEFAULT_LIMIT = 50;
/**
 * Fields the project create and update tools forward. T3's other project settings cannot be
 * changed through DevSpace, notably `scripts` (commands T3 runs on every new worktree) and
 * `trackedFolders` (the extra git folders a project's threads get worktrees of);
 * `t3_project_read` returns them read-only. Nor can a project's default model: T3 refuses one at
 * creation, and although T3 applies one given to `t3_project_update` again (since
 * v0.1.12-nightly.20261124.5204), exposing it is an operator decision (docs/t3-code.md), so the
 * field is not forwarded.
 */
const PROJECT_CREATE_FIELDS = ["title", "workspaceRoot", "createWorkspaceRootIfMissing"] as const;
const PROJECT_UPDATE_FIELDS = ["projectId", "title"] as const;
/** Review threads have their own PR-driven settlement behavior. */
const LAUNCH_HIDDEN_FIELDS = [
  "runtimeMode",
  "delegatedFrom",
  "workflowRun",
  "notifyOnCompletion",
  "reviewPullRequest",
] as const;
/** Webhook trigger settings; webhook triggers are not exposed (they accept requests from outside). */
const WEBHOOK_SCHEDULE_FIELDS = ["signature", "maxDeliveryAgeMinutes", "dedupe", "filters"] as const;
/** Secret-bearing scheduled-task fields removed from results: the webhook URL carries its access token. */
const WEBHOOK_RESULT_FIELDS = ["webhookUrl", "webhookSignature"] as const;
const SCHEDULE_DESCRIPTION =
  "Trigger: {type:'interval',everyMs} (everyMs at least 60000), {type:'fixed_time',timeOfDay:'HH:MM',weekdays?} (weekdays 0-6, 0 is Sunday; default every day), or {type:'once',runAt} (ISO-8601).";
/** T3's own wording addresses the thread's agent ("this thread", "you will act on it yourself"). */
const WATCH_UNTIL_DESCRIPTION =
  'How long T3 keeps the watching thread working on the watch. Omit it to keep the current value; a new watch starts at "checks". "checks": until the PR\'s checks finish. "merged": until the PR merges or closes or the watch is removed. The watch wakes the thread\'s agent either way.';
const THREAD_LIST_SETTLED_DESCRIPTION =
  'Filter by settled state. Defaults to false for active threads and "all" for archived threads. Pass true for settled threads, or "all" for both.';
const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const OUTCOME_BY_STATUS: Record<string, "finished" | "failed" | "stopped"> = {
  completed: "finished",
  failed: "failed",
  rolled_back: "failed",
  interrupted: "stopped",
  cancelled: "stopped",
};
const UNREACHABLE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
]);

interface ToolSpec {
  title: string;
  readOnly: boolean;
  /** Description used when T3's live description is unavailable. */
  summary: string;
  /** DevSpace behavior appended to the description. */
  note?: string;
  /** Use `summary` even when T3's live description is available (T3 writes it for in-thread agents). */
  ownDescription?: boolean;
}

/** Every DevSpace T3 tool in registration order. `t3_feedback` stays upstream because it sends reports to T3. */
const TOOL_SPECS: Record<string, ToolSpec> = {
  t3_project_list: {
    title: "List T3 projects",
    readOnly: true,
    summary: "List T3 Code projects with their titles and folders.",
  },
  t3_thread_search: {
    title: "Search T3 threads",
    readOnly: true,
    summary: "Search T3 Code threads by title, branch, pull request, project, then message text.",
  },
  t3_thread_list: {
    title: "List T3 threads",
    readOnly: true,
    summary: "List T3 Code threads newest first, in one project or across all projects.",
    note: "Without `projectId` it lists all projects. The default is 10 active, unsettled, non-subagent threads. Pass `archived: true` for archived threads, with `archivedAt` on each row. Page with `cursor`. Rows include `projectId` when available. A row with `movedTo` is the old copy of a thread that continues on another machine under `movedTo.threadId`; its status is out of date.",
  },
  t3_thread_read: {
    title: "Read a T3 thread",
    readOnly: true,
    summary: "Read a T3 Code thread's messages.",
    note: "Without `afterPosition`, `beforePosition`, or `itemId` it returns the latest `limit` messages (default 6), oldest first; `olderAvailable` says whether earlier ones exist. `movedTo` on the thread means it continues on another machine under that `threadId`, and this copy is out of date.",
  },
  t3_thread_wait: {
    title: "Wait for a T3 thread",
    readOnly: true,
    summary: "Wait briefly for a T3 Code thread's run to finish.",
    note: "`timeoutMs` defaults to 20000 and is capped at 25000.",
  },
  [T3_INBOX_TOOL]: {
    title: "Check the T3 inbox",
    readOnly: true,
    summary:
      'Check T3 Code for threads that need the user (agent questions, and approvals only the T3 app can grant) and threads that finished, failed, or stopped since the last check. `needsYou` lists waiting threads. If `needsYouIncomplete` is true, `uninspected` counts active threads left unchecked. `new` lists outcomes after the cursor, newest first, up to `limit`. `omitted` counts outcomes left for the next check without `since`. Both lists include the thread\'s `projectId` when available and its `project` display name. Optional `projectIds` restricts both lists and `recentEvents` to those projects and uses a separate cursor for that project set. For a `t3.inbox_activity` watch, use `reader: "webhook"` and the same project IDs as the subscription. `since` (ISO-8601) overrides the cursor for that check. The cursor defaults to the previous check or 24 hours ago. Answer questions with t3_pending_request, and settle a handled thread with t3_thread_organize action `settle`.',
  },
  t3_thread_launch: {
    title: "Start a T3 thread",
    readOnly: false,
    summary:
      "Start a new T3 Code thread in a project (`projectId`) or a new scratch folder (`scratch: true`), with the task in `message`.",
    note: "The thread starts on this machine; a thread cannot be started on a linked machine from here.",
  },
  t3_thread_send: {
    title: "Send to a T3 thread",
    readOnly: false,
    summary: "Send a message to a T3 Code thread: start it, steer the running turn, queue a new turn, or restart.",
  },
  t3_thread_interrupt: {
    title: "Interrupt a T3 thread",
    readOnly: false,
    summary: "Stop a T3 Code thread's running turn.",
  },
  t3_pending_request: {
    title: "Answer a T3 agent question",
    readOnly: false,
    summary:
      "List, read, and answer the questions a T3 Code agent is waiting on. `respond` takes `answers` keyed by each question's `id` with the chosen option's `label`. Approvals are not listed and cannot be granted here.",
  },
  t3_thread_organize: {
    title: "Organize a T3 thread",
    readOnly: false,
    summary:
      "Settle, snooze, pin, archive, or mark a T3 Code thread unread. For `snooze`, omit `snoozedUntil` to snooze indefinitely.",
    ownDescription: true,
  },
  t3_queue: {
    title: "Manage a T3 thread's queue",
    readOnly: false,
    summary: "List, read, edit, cancel, or reorder a T3 Code thread's queued messages.",
  },
  t3_thread_update: {
    title: "Rename a T3 thread",
    readOnly: false,
    summary:
      'Rename a T3 Code thread (`action: "rename"` with `title`) or regenerate its title (`action: "regenerate_title"`).',
  },
  orchestrator_capabilities: {
    title: "List T3 models",
    readOnly: true,
    summary:
      "List the agent providers and models T3 Code can run, with each model's options. Use `search` to find other models and `refresh: true` to recheck provider catalogs.",
    note: "Name models to the user by their `label`. A provider with `constraints` cannot run now; do not pick its models. Use a provider's `providerInstanceId` as `instanceId` and a model's `id` as `model` in t3_thread_launch or t3_thread_configure `modelSelection`.",
    ownDescription: true,
  },
  t3_project_create: {
    title: "Create a T3 project",
    readOnly: false,
    summary: "Register a folder as a T3 Code project, or create a new git repository for one.",
    note: "Without `workspaceRoot`, T3 creates a git repository at `~/.t3/projects/<title>`. A `workspaceRoot` must be an absolute path (or start with `~/`) and is created when missing.",
  },
  t3_project_clone: {
    title: "Clone a repository for T3",
    readOnly: false,
    summary: "Clone a git repository into a new or empty folder.",
    note: "`destinationPath` must be an absolute path (or start with `~/`); the `workspaceRoot` of existing projects from t3_project_list shows where projects usually live. Then register the clone with t3_project_create, passing the returned `cwd` as `workspaceRoot`.",
  },
  t3_project_update: {
    title: "Update a T3 project",
    readOnly: false,
    summary: "Rename a T3 Code project.",
    note: "A project's default model cannot be set here; set it in the T3 Code app's settings. To run a thread on a particular model, pass `modelSelection` to t3_thread_launch.",
  },
  list_scheduled_tasks: {
    title: "List scheduled T3 tasks",
    readOnly: true,
    summary: "List T3 Code scheduled tasks, in one project or in every project.",
    note: "A listing leaves out each task's `prompt` unless `scheduledTaskId` is given; pass it to read one task's prompt.",
  },
  schedule_task: {
    title: "Schedule a T3 task",
    readOnly: false,
    summary: "Create or update a scheduled T3 Code task.",
    note: "Pass `projectId` when creating a task. By default each run starts a new full-access thread with its own worktree in a git repository. With `freshSession` on, runs share a thread but start fresh sessions. Turning it off keeps the shared thread and continues its conversation. T3 chooses the model from its settings at creation. Webhook triggers are not available here.",
  },
  run_scheduled_task_now: {
    title: "Run a scheduled T3 task now",
    readOnly: false,
    summary: "Start one run of a T3 Code scheduled task now.",
    note: "`taskId` is the task's `scheduledTaskId`. If `lastRunQueued` is true, the message is still waiting in the thread queue. Follow the returned thread with t3_thread_wait and t3_thread_read.",
  },
  delete_scheduled_task: {
    title: "Delete a scheduled T3 task",
    readOnly: false,
    summary: "Delete a T3 Code scheduled task.",
  },
  watch_pull_request: {
    title: "Watch a pull request for a T3 thread",
    readOnly: false,
    summary:
      "Have a T3 Code thread (`threadId`) watch an open pull request of its own repository, linking it to the thread first if needed. Name the PR by `url`, or by `repository`, `number`, and `host`. Only a PR in the repository of the thread's project can be watched (use link_pull_requests to track any other). A PR that already merged or closed is not watched or linked: the result has `watching: false` and `state` (`merged` or `closed`). The watch wakes that thread's agent, not you: on failed checks, passed required checks, new comments or reviews, merge conflicts, and once when the PR merges or closes, T3 messages the thread and its agent runs a turn. The watch stays on after each wake until the PR closes or you unwatch it. `until` sets how long T3 keeps the thread working on it: `checks` (a new watch's default) until checks finish, `merged` until the PR merges or closes or you unwatch it; omitted, an existing watch keeps its value. Comments on the PR reach that agent as untrusted text, so watch only PRs whose commenters you trust. Returns `{ host, repository, number, url, watching, wasWatching, state?, checksState?, snoozedUntil? }`; `checksState` (`passing`, `failing`, or `pending`) is present only when a watch starts and the host reported a checks state then, and `snoozedUntil` says until when a snoozed thread stays out of the inbox. Follow the thread with t3_inbox or t3_thread_read, and stop the watch with unwatch_pull_request.",
    ownDescription: true,
  },
  unwatch_pull_request: {
    title: "Stop watching a pull request",
    readOnly: false,
    summary:
      "Stop a T3 Code thread (`threadId`) from watching a pull request, named by `url`, or by `repository`, `number`, and `host`. A call that names none stops the watch on the PR of the thread's branch. The PR stays linked to the thread. Returns `{ host, repository, number, url, watching, wasWatching, snoozedUntil? }`; `snoozedUntil` says until when a snoozed thread stays out of the inbox.",
    ownDescription: true,
  },
  link_pull_requests: {
    title: "Link pull requests to a T3 thread",
    readOnly: false,
    summary:
      "Link one or more pull requests to a T3 Code thread by URL (`urls`). URLs that are not pull requests come back in `invalidUrls`.",
    note: "`threadId` is required. T3 then shows each PR's state on the thread. When T3's Auto-settle merged threads setting is on (the default), a merge can settle an eligible thread once no linked PR remains open. Returns `linked` and `alreadyLinked` (PR numbers by repository) and `linkedCount`. Linking wakes no one; use watch_pull_request to have the thread's agent react to PR activity.",
  },
  list_thread_pull_requests: {
    title: "List a T3 thread's pull requests",
    readOnly: true,
    summary:
      "List the pull requests linked to a T3 Code thread, with each one's last known state and stack order (bottom to top).",
    note: "`threadId` is required. Each entry has `url`, `repository`, `number`, `state` (`open`, `closed`, `merged`, or null before T3's first sync), `watching`, `title`, and its branches. `states` filters, and `nextCursor` pages (50 per page). States are T3's last sync, not a live read of the host.",
  },
  unlink_pull_requests: {
    title: "Unlink a T3 thread's pull requests by state",
    readOnly: false,
    summary:
      "Unlink the pull requests of a T3 Code thread whose last known state is in `states` (`open`, `closed`, `merged`). Pull requests with no known state stay linked.",
    note: "`threadId` is required. It unlinks every PR in those states, so check them with list_thread_pull_requests first; to unlink one PR whatever its state, use unlink_pull_request. Returns `unlinked` (PR numbers by repository and state), `unlinkedCount`, and `remaining`.",
  },
  unlink_pull_request: {
    title: "Unlink one pull request from a T3 thread",
    readOnly: false,
    summary:
      "Unlink one pull request from a T3 Code thread, named by `url`, or by `repository`, `number`, and `host`. It succeeds with `wasLinked: false` when the PR was not linked.",
    note: "`threadId` is required. Use it for one PR, whatever its state and even before T3 has read that state; unlink_pull_requests clears every PR in the given states. A watch on the PR ends with its link. Returns `{ host, repository, number, wasLinked }`.",
  },
  t3_thread_configure: {
    title: "Read or set a T3 thread's model",
    readOnly: false,
    summary:
      "Read a T3 Code thread's provider, model, and modes, or set its provider, model, and options with `modelSelection`.",
    note: "`threadId` is required. Without `modelSelection` it only reads and returns `{ threadId, modelSelection, runtimeMode, interactionMode }`. `modelSelection` is `{ instanceId, model, options? }`: a provider's `providerInstanceId` and a model's `id` from orchestrator_capabilities. T3 does not check the model id, so pass one that orchestrator_capabilities lists.",
  },
  t3_thread_transfer: {
    title: "Fork or merge a T3 thread's context",
    readOnly: false,
    summary:
      "Fork a T3 Code thread into a new thread (`fork`), merge its context into a related thread in the same project (`merge_back` with `targetThreadId`), or list its context transfers (`status`).",
    note: "`threadId` is the source thread and is required. `fork` and `merge_back` return `targetThreadId`. A fork keeps the source's project, model, and modes and runs nothing until you message it with t3_thread_send. To start a thread without the source's history, use t3_thread_launch.",
  },
  t3_worktree_list: {
    title: "List a T3 thread's branches and worktrees",
    readOnly: true,
    summary: "List the branches of a T3 Code thread's repository and the folder each one is checked out in.",
    note: "`threadId` is required and selects the repository. Each ref has `name`, `current` (checked out in the thread's folder), `isDefault`, and `worktreePath` when a worktree holds it. `query` filters by name; 50 refs are returned unless `limit` says otherwise, and `nextCursor` pages.",
  },
  t3_project_read: {
    title: "Read a T3 project",
    readOnly: true,
    summary:
      "Read one T3 Code project's full record: its folder, git repository, default model, saved scripts, and tracked git folders.",
    note: "`projectId` comes from t3_project_list, which returns only titles and folders. Returns `{ id, title, workspaceRoot, repositoryIdentity, defaultModelSelection, scripts, trackedFolders, … }`; `repositoryIdentity` names the git remote (`provider`, `owner`, `name`) and is null when the folder has none. Credentials in a remote URL are removed.",
  },
  t3_environment_links: {
    title: "List machines linked to T3 Code",
    readOnly: true,
    summary:
      "List the user's other machines linked to this T3 Code and whether each answers now. Returns this machine's `environmentId` and `links`, each with `environmentId`, `label`, and `status` (`reachable`, `unreachable`, or `expired`). It is a status check: the T3 tools here act on this machine only and take no `environmentId` (a call that passes one is rejected), and machines are linked and unlinked in the T3 Code app.",
    ownDescription: true,
  },
};

export const T3_TOOL_NAMES: readonly string[] = Object.freeze(Object.keys(TOOL_SPECS));

export const T3_FORWARDED_TOOLS: readonly string[] = Object.freeze(
  T3_TOOL_NAMES.filter((name) => name !== T3_INBOX_TOOL),
);

const FORWARDED = new Set(T3_FORWARDED_TOOLS);

/**
 * How T3's own description of a tool is adapted. T3 writes descriptions for agents running inside
 * a thread and names features DevSpace does not expose, so each description passes two layers:
 *
 * - `rewrites`: exact replacements for T3's current wording. They keep the useful part of a
 *   sentence, and stop matching when T3 rewords it.
 * - `drop`: words for what must never be served for the tool. Any sentence that still matches
 *   after the rewrites is removed whole, so a stale rewrite does not bring those words back.
 *
 * A rewrite that no longer matches is reported by `rewriteT3Description`, logged when the catalog
 * loads, and fails the unit suite (against the snapshot) and the live suite (against T3).
 */
interface DescriptionRule {
  rewrites?: Array<[from: string, to: string]>;
  drop?: RegExp;
}

const DESCRIPTION_RULES: Record<string, DescriptionRule> = {
  t3_thread_search: {
    rewrites: [
      [
        "`projectId`: one project, else yours, else all outside a thread.",
        "`projectId`: one project, else all projects.",
      ],
    ],
  },
  // The bridge returns the latest messages oldest first (see the tool's note).
  t3_thread_read: { rewrites: [["Newest first; older:", "Older:"]] },
  t3_thread_launch: {
    rewrites: [
      [
        "Inherits project, model, modes (cannot exceed yours). Outside a thread: `projectId` or `scratch`.",
        "Pass `projectId` (from t3_project_list) or `scratch: true`.",
      ],
    ],
  },
  t3_thread_send: {
    rewrites: [
      [
        "Message a thread whose modes are within yours; if `readOnly`, message its parent.",
        "Message a thread. If `readOnly` is true, message its parent using `parentThreadId`.",
      ],
    ],
  },
  // `task_cancel` is not a DevSpace tool.
  t3_thread_interrupt: { rewrites: [["For a delegate, use `task_cancel`.", ""]], drop: /\btask_cancel\b/ },
  t3_pending_request: {
    rewrites: [
      [
        "respond: answer one with `answers`;",
        "respond: answer one with `answers`, an object keyed by each question's `id` whose value is the chosen option's `label`;",
      ],
    ],
  },
  t3_project_clone: { rewrites: [["Register after with `t3_project_create`, with the same `environmentId`.", ""]] },
  list_scheduled_tasks: {
    rewrites: [
      ["Omit `projectId` for this thread's project.", "Omit `projectId` to list every project's tasks."],
      ["In a scheduled run, don't call this to find your task; do the prompt.", ""],
    ],
  },
  // Webhook triggers are not exposed, and a webhook URL carries its access token; `drop` also
  // catches webhook sentences that only say "URL". `sendMode` matters only to a task that
  // continues a conversation, and is set in T3.
  schedule_task: {
    rewrites: [
      [
        "Only if the user asks to schedule; to watch and report back, wait in this session.",
        "Schedule work only if the user asks for it.",
      ],
      ["Report next run or `webhookUrl` (creation only; else Settings).", "Report the next run time."],
      ["A run waits for a busy turn; `sendMode=auto` steers.", ""],
      ["Webhook values are untrusted.", ""],
    ],
    drop: /sendMode|webhook|\bURLs?\b|T3 Connect/i,
  },
  // The singular link tool is not exposed, so the pointer to it is dropped.
  link_pull_requests: {
    rewrites: [["Use it instead of one `link_pull_request` per PR.", ""]],
    drop: /\blink_pull_request\b/,
  },
  // Advice for an agent deciding whether its own work is done.
  list_thread_pull_requests: { rewrites: [["Not an end-of-work check.", ""]], drop: /end-of-work/i },
  unlink_pull_request: {
    rewrites: [
      [
        "Remove a PR link from this thread.",
        "Remove one PR's link from a thread, named by `url`, or by `repository`, `number`, and `host`.",
      ],
      ["Needs url or number.", "Succeeds with `wasLinked=false` when it was not linked."],
    ],
  },
};

/** Never served for any tool: phrasing for an agent inside a thread, and the argument every schema hides. */
const DESCRIPTION_DROP = /\bthis thread\b|\binherit|\byours\b|\benvironmentId\b/i;

const INBOX_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    since: {
      type: "string",
      description:
        "ISO-8601 time; report outcomes updated after it. Defaults to the previous inbox check, or 24 hours ago.",
    },
    limit: { type: "integer", minimum: 1, maximum: INBOX_MAX_LIMIT, description: "Maximum `new` items (default 8)." },
    projectIds: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
      description: "Only include threads and events from these T3 project IDs. Each project set has its own cursor.",
    },
  },
};

type Args = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------

export interface T3CliRunner {
  /** Runs the T3 CLI and resolves its stdout. */
  run(args: string[], signal?: AbortSignal): Promise<string>;
}

export interface T3TokenProvider {
  /** Cached token; mints (single-flight) when none is cached or fewer than min(three days, 10% of its lifetime) remain. */
  getToken(): Promise<string>;
  /** Forces a new token (revokes the label's sessions first); joins a mint already in flight. */
  refresh(): Promise<string>;
  /** Revokes every T3 session carrying the label and returns how many were revoked. */
  revokeOwnSessions(): Promise<number>;
}

/** Internal credential and origin access for the loopback event follower. */
export interface T3EventStreamConnection {
  resolveOrigin(): Promise<string>;
  getToken(): Promise<string>;
  refreshRejectedToken(rejectedToken: string): Promise<string>;
}

export interface T3BridgeCallContext {
  /** Authenticated identity supplied by the gateway. */
  principalKey?: string;
}

export interface T3ToolDefinition {
  name: string;
  title: string;
  description: string;
  /** JSON Schema object. */
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  /** Whether the schema and description come from T3's live tool list. */
  live: boolean;
}

export interface T3BridgeOptions {
  config: T3BridgeConfig;
  label: string;
  secretNames: string[];
  tokenProvider?: T3TokenProvider;
  /** Inject when push events are enabled. The caller owns the store's lifecycle. */
  eventStore?: T3EventStore;
  resolveOrigin?: () => Promise<string>;
  now?: () => number;
  catalogTimeoutMs?: number;
  /** Per-request timeout for forwarded tool calls. Default 120 s. */
  callTimeoutMs?: number;
  /** Optional DevSpace logging; the bridge never logs credentials. */
  logging?: LoggingConfig;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** T3 Code is down or cannot be located; the request was never sent. */
class T3UnreachableError extends Error {
  constructor() {
    super(T3_UNREACHABLE_MESSAGE);
  }
}

/** A failure whose message is safe to return to the caller. */
class T3CallError extends Error {}

/** T3 returned an `isError` result; it is passed through unchanged. */
class T3ToolError extends Error {
  constructor(readonly result: CallToolResult) {
    super("T3 Code returned an error result");
  }
}

/** Opening the MCP session failed with the given token. */
class T3ConnectError extends Error {
  constructor(
    readonly reason: unknown,
    readonly token: string,
  ) {
    super("T3 Code connection failed");
  }
}

// ---------------------------------------------------------------------------------------------
// Label, CLI, origin
// ---------------------------------------------------------------------------------------------

export function t3SessionLabel(stateDir: string): string {
  const digest = createHash("sha256").update(resolve(stateDir)).digest("hex");

  return `devspace-t3-bridge:${digest.slice(0, 10)}`;
}

export function createT3CliRunner(cliPath: string, secretNames: string[]): T3CliRunner {
  return {
    run(args: string[], signal?: AbortSignal): Promise<string> {
      const command = cliCommandName(args);

      return new Promise<string>((resolveRun, rejectRun) => {
        let settled = false;
        const finish = (error: Error | undefined, stdout?: string): void => {
          if (settled) return;

          settled = true;
          clearTimeout(timer);
          if (error) rejectRun(error);
          else resolveRun(stdout ?? "");
        };
        const env = { ...bridgeChildEnvironment(process.env, secretNames), ELECTRON_RUN_AS_NODE: "1" };
        const child = spawn(cliPath, args, { env, stdio: ["ignore", "pipe", "pipe"], signal, windowsHide: true });
        let timedOut = false;
        let overflow = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, CLI_TIMEOUT_MS);
        const chunks: Buffer[] = [];
        let size = 0;
        child.stdout?.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > CLI_MAX_STDOUT_BYTES) {
            overflow = true;
            child.kill("SIGKILL");

            return;
          }

          chunks.push(chunk);
        });
        // The launcher may print harmless Electron warnings; stderr is drained and never surfaced.
        child.stderr?.resume();
        child.once("error", (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") finish(new Error(`T3 CLI not found at ${cliPath}.`));
          else if (error.code === "EACCES") finish(new Error(`T3 CLI at ${cliPath} is not executable.`));
          else if (error.name === "AbortError") finish(new Error(`T3 CLI ${command} was cancelled.`));
          else finish(new Error(`T3 CLI ${command} could not run.`));
        });
        child.once("close", (code, closeSignal) => {
          if (timedOut) finish(new Error(`T3 CLI ${command} timed out after ${CLI_TIMEOUT_MS / 1000} seconds.`));
          else if (overflow) finish(new Error(`T3 CLI ${command} printed too much output.`));
          else if (code !== 0) finish(new Error(`T3 CLI ${command} exited with ${code ?? closeSignal}.`));
          else finish(undefined, Buffer.concat(chunks).toString("utf8"));
        });
      });
    },
  };
}

export function createT3OriginResolver(config: T3BridgeConfig): () => Promise<string> {
  return async () => {
    if (config.url) return httpOrigin(config.url);

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(config.runtimeFile, "utf8"));
    } catch {
      throw new T3UnreachableError();
    }
    const origin = isRecord(parsed) ? parsed.origin : undefined;
    if (typeof origin !== "string") throw new T3UnreachableError();

    return httpOrigin(origin);
  };
}

function httpOrigin(value: string): string {
  const url = URL.parse(value.trim());
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) throw new T3UnreachableError();

  return url.origin;
}

function cliCommandName(args: string[]): string {
  return (
    args
      .slice(0, 3)
      .filter((arg) => !arg.startsWith("-"))
      .join(" ") || "command"
  );
}

/** Parses the CLI's JSON stdout, tolerating banner lines around it. Never echoes stdout. */
function parseCliJson(stdout: string, command: string): unknown {
  const text = stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    // fall through to line-based recovery
  }
  const lines = text.split(/\r?\n/);
  for (let start = 0; start < lines.length; start++) {
    const head = lines[start]!.trimStart();
    if (!head.startsWith("{") && !head.startsWith("[")) continue;

    for (let end = lines.length; end > start; end--) {
      const tail = lines[end - 1]!.trimEnd();
      if (!tail.endsWith("}") && !tail.endsWith("]")) continue;

      try {
        return JSON.parse(lines.slice(start, end).join("\n"));
      } catch {
        // try a shorter span
      }
    }
  }
  throw new Error(`T3 CLI ${command} did not print JSON.`);
}

// ---------------------------------------------------------------------------------------------
// Credential
// ---------------------------------------------------------------------------------------------

export function createT3TokenProvider(options: {
  runner: T3CliRunner;
  resolveOrigin: () => Promise<string>;
  label: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): T3TokenProvider {
  const { runner, resolveOrigin, label } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  let current: { token: string; expiresAt: number; renewMarginMs: number } | undefined;
  let minting: Promise<string> | undefined;

  const revokeOwnSessions = async (): Promise<number> => {
    const listCommand = ["auth", "session", "list", "--json"];
    const sessions = parseCliJson(await runner.run(listCommand), cliCommandName(listCommand));
    if (!Array.isArray(sessions)) throw new Error("T3 CLI auth session list did not print a list.");

    let revoked = 0;
    for (const session of sessions) {
      if (!isRecord(session) || typeof session.sessionId !== "string") continue;
      if (!isRecord(session.client) || session.client.label !== label) continue;

      await runner.run(["auth", "session", "revoke", session.sessionId]);
      revoked += 1;
    }

    return revoked;
  };

  const mint = async (): Promise<string> => {
    let origin: string;
    try {
      origin = httpOrigin(await resolveOrigin());
    } catch {
      throw new T3UnreachableError();
    }
    // Reachability first, so a stopped T3 does not leave dangling pairing codes.
    const metadata = await oauthRequest(
      fetchImpl,
      `${origin}/.well-known/oauth-protected-resource`,
      { method: "GET" },
      "resource metadata",
    );
    const resource = typeof metadata.resource === "string" && metadata.resource ? metadata.resource : `${origin}/mcp`;

    // The cached token's session carries this label, so after a revocation it must not be reused
    // as the fallback for a renewal that fails further on.
    if ((await revokeOwnSessions()) > 0) current = undefined;

    const pairingCommand = ["auth", "pairing", "create", "--json", "--ttl", PAIRING_TTL, "--label", label];
    for (const scope of T3_SCOPES) pairingCommand.push("--scope", scope);
    const pairing = parseCliJson(await runner.run(pairingCommand), cliCommandName(pairingCommand));
    const pairingCode = isRecord(pairing) && typeof pairing.credential === "string" ? pairing.credential : "";
    if (!pairingCode) throw new Error("T3 CLI auth pairing create did not return a pairing credential.");

    const registration = await oauthRequest(
      fetchImpl,
      `${origin}/oauth/mcp/register`,
      jsonPost({ client_name: label, redirect_uris: [OAUTH_REDIRECT_URI], token_endpoint_auth_method: "none" }),
      "client registration",
    );
    const clientId = typeof registration.client_id === "string" ? registration.client_id : "";
    if (!clientId) throw new Error("T3 Code client registration did not return a client id.");

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const decision = await oauthRequest(
      fetchImpl,
      `${origin}/oauth/mcp/decision`,
      jsonPost({
        authorization: {
          response_type: "code",
          client_id: clientId,
          redirect_uri: OAUTH_REDIRECT_URI,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
          resource,
        },
        decision: { _tag: "pairing-code", access: "full-access", code: pairingCode },
      }),
      "pairing decision",
    );
    let code: string | null = null;
    let returnedState: string | null = null;
    if (typeof decision.redirectTo === "string") {
      try {
        const redirect = new URL(decision.redirectTo, origin);
        code = redirect.searchParams.get("code");
        returnedState = redirect.searchParams.get("state");
      } catch {
        // handled below
      }
    }
    if (!code || returnedState !== state) throw new Error("T3 Code did not approve the pairing decision.");

    const tokenResponse = await oauthRequest(
      fetchImpl,
      `${origin}/oauth/mcp/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: OAUTH_REDIRECT_URI,
          client_id: clientId,
          code_verifier: verifier,
          resource,
        }).toString(),
      },
      "token exchange",
    );
    const accessToken = typeof tokenResponse.access_token === "string" ? tokenResponse.access_token : "";
    if (!accessToken) throw new Error("T3 Code token exchange did not return an access token.");

    const lifetimeMs =
      typeof tokenResponse.expires_in === "number" && tokenResponse.expires_in > 0
        ? tokenResponse.expires_in * 1000
        : DEFAULT_TOKEN_LIFETIME_MS;
    current = {
      token: accessToken,
      expiresAt: now() + lifetimeMs,
      renewMarginMs: Math.min(TOKEN_RENEW_MARGIN_MS, lifetimeMs * TOKEN_RENEW_FRACTION),
    };

    return accessToken;
  };

  const startMint = (): Promise<string> => {
    minting ??= mint().finally(() => {
      minting = undefined;
    });

    return minting;
  };

  return {
    async getToken(): Promise<string> {
      if (current && current.expiresAt - now() > current.renewMarginMs) return current.token;

      const previous = current;
      try {
        return await startMint();
      } catch (error) {
        // Renewal is early; a still-valid token keeps working when the renewal fails.
        if (previous && previous === current && previous.expiresAt > now()) return previous.token;

        throw error;
      }
    },
    refresh: startMint,
    revokeOwnSessions,
  };
}

function jsonPost(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** OAuth request whose errors never include request or response bodies (they carry codes). */
async function oauthRequest(fetchImpl: typeof fetch, url: string, init: RequestInit, step: string): Promise<Args> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
  } catch (error) {
    if (isUnreachableError(error)) throw new T3UnreachableError();

    throw new Error(`T3 Code ${step} request failed.`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`T3 Code ${step} failed with HTTP ${response.status}.`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`T3 Code ${step} returned invalid JSON.`);
  }
  if (!isRecord(body)) throw new Error(`T3 Code ${step} returned an unexpected response.`);

  return body;
}

// ---------------------------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------------------------

interface T3Connection {
  client: Client;
  token: string;
  inFlight: number;
  retired: boolean;
}

interface ConnectionSlot {
  token: string;
  promise: Promise<T3Connection>;
  connection?: T3Connection;
}

interface LiveTool {
  description?: string;
  inputSchema: Record<string, unknown>;
}

export class T3Bridge {
  private readonly tokenProvider: T3TokenProvider;
  private readonly eventStore?: T3EventStore;
  private credentialRefresh?: Promise<string>;
  private readonly selfActions = new Map<string, number>();
  private readonly inboxReads = new Map<string, Promise<CallToolResult>>();
  private readonly resolveOrigin: () => Promise<string>;
  private readonly now: () => number;
  private readonly catalogTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly logging?: LoggingConfig;
  private slot?: ConnectionSlot;
  private liveTools?: Map<string, LiveTool>;
  private catalogLoad?: Promise<void>;
  /** When the last blocking catalog load failed or timed out. */
  private catalogFailedAt?: number;
  private projectTitles = new Map<string, string>();
  /** Counts the writes to each project's title, so a slow project read does not overwrite a newer one. */
  private projectTitleRevisions = new Map<string, number>();
  private projectLoad?: Promise<void>;
  /** Project ids a reload did not find, with the reload time (negative cache). */
  private projectMisses = new Map<string, number>();
  private readonly memoryInboxCursors = new Map<string, T3InboxCursor>();

  constructor(options: T3BridgeOptions) {
    this.now = options.now ?? Date.now;
    this.eventStore = options.eventStore;
    this.resolveOrigin = options.resolveOrigin ?? createT3OriginResolver(options.config);
    this.tokenProvider =
      options.tokenProvider ??
      createT3TokenProvider({
        runner: createT3CliRunner(options.config.cliPath, options.secretNames),
        resolveOrigin: this.resolveOrigin,
        label: options.label,
        now: this.now,
      });
    this.catalogTimeoutMs = options.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.logging = options.logging;
  }

  eventStreamConnection(): T3EventStreamConnection {
    return {
      resolveOrigin: this.resolveOrigin,
      getToken: () => this.tokenProvider.getToken(),
      refreshRejectedToken: (token) => this.refreshRejectedToken(token),
    };
  }

  isSelfAction(requestId: string, principalKey = DEFAULT_T3_PRINCIPAL): boolean {
    const expiresAt = this.selfActions.get(JSON.stringify([principalKey, requestId]));

    return expiresAt !== undefined && expiresAt > this.now();
  }

  /**
   * Every tool in `T3_TOOL_NAMES` order; loose schemas with `live: false` when T3 is
   * unreachable. Waits for the catalog at most `catalogTimeoutMs`, and not at all within
   * `CATALOG_FALLBACK_MS` of a failed or timed-out wait (a refresh then runs in the background).
   */
  async toolDefinitions(): Promise<T3ToolDefinition[]> {
    if (!this.liveTools) {
      const failedAt = this.catalogFailedAt;
      if (failedAt !== undefined && this.now() - failedAt < CATALOG_FALLBACK_MS) {
        void this.loadCatalog().catch(() => undefined);
      } else {
        await withTimeout(
          this.loadCatalog().catch(() => undefined),
          this.catalogTimeoutMs,
        );
        if (!this.liveTools) this.catalogFailedAt = this.now();
      }
    }

    return T3_TOOL_NAMES.map((name) => this.definition(name));
  }

  /**
   * Never throws: failures are `isError` results. T3's own `isError` results pass through, except
   * that its advice to reach a thread through `environmentId` is replaced (`withLocalThreadHint`).
   */
  async call(name: string, args: Args, signal?: AbortSignal, context?: T3BridgeCallContext): Promise<CallToolResult> {
    try {
      const input = isRecord(args) ? args : {};
      if (name !== T3_INBOX_TOOL && !FORWARDED.has(name)) return errorResult(`${name} is not a DevSpace T3 tool.`);
      // The bridge acts on its own machine only. Dropping the field would run the call here while
      // the caller believes it ran on the machine it named.
      if (input.environmentId !== undefined && input.environmentId !== null)
        return errorResult(T3_ENVIRONMENT_REJECTED_MESSAGE);

      return withLocalThreadHint(await this.route(name, input, signal, context?.principalKey ?? DEFAULT_T3_PRINCIPAL));
    } catch (error) {
      if (error instanceof T3ToolError) return withLocalThreadHint(error.result);
      if (error instanceof T3CallError) return errorResult(error.message);

      this.log("warn", "t3_bridge_call_failed", { tool: name, error: error instanceof Error ? error.name : "unknown" });

      return errorResult(sentFailureMessage(name));
    }
  }

  private async route(
    name: string,
    input: Args,
    signal: AbortSignal | undefined,
    principalKey: string,
  ): Promise<CallToolResult> {
    if (name === T3_INBOX_TOOL) return await this.readInbox(input, signal, principalKey);

    const shaped = shapeArguments(name, input);
    if (typeof shaped === "string") return errorResult(shaped);

    switch (name) {
      case "t3_thread_read":
        return await this.readThread(shaped, signal);
      case "t3_pending_request": {
        const result = await this.invoke(name, name, shaped, signal);
        if (this.eventStore && !result.isError && shaped.action === "respond" && nonEmptyString(shaped.requestId)) {
          this.recordSelfAction(shaped.requestId, principalKey);
        }

        return result;
      }
      case "t3_project_list":
      case "t3_thread_list":
      case "t3_thread_search":
        return jsonResult(await this.compactListing(name, await this.invokeData(name, name, shaped, signal)));
      case "orchestrator_capabilities":
        return jsonResult(compactCapabilities(await this.invokeData(name, name, shaped, signal)));
      case "schedule_task":
      case "list_scheduled_tasks":
        return withoutWebhookSecrets(await this.invoke(name, name, shaped, signal));
      case "t3_environment_links": {
        // T3 also returns `notListed`, which tells an agent inside a thread to call a linking tool
        // that is not exposed here.
        const data = await this.invokeData(name, name, shaped, signal);

        return jsonResult({ environmentId: data.environmentId ?? null, links: records(data.links) });
      }
      case "t3_project_create":
      case "t3_project_update":
      case "t3_project_read": {
        // Keep the project titles shown in thread rows current after a create, rename, or read.
        const revision = this.projectTitleRevisions.get(String(shaped.projectId));
        const result = await this.invoke(name, name, shaped, signal);
        if (result.isError) return result;

        const project = resultRecord(result);
        // A read answers with the title it saw when it ran. If this project's title was cached
        // while the read was in flight (a rename finished first), the read's may be the older one.
        const stale = name === "t3_project_read" && revision !== this.projectTitleRevisions.get(String(project.id));
        if (!stale) this.rememberTitle(project);
        if (typeof project.id === "string") this.projectMisses.delete(project.id);

        return isRecord(project.repositoryIdentity) ? jsonResult(withoutRemoteCredentials(project)) : result;
      }
      case "watch_pull_request": {
        const refusal = await this.watchRefusal(shaped, signal);

        return refusal === undefined
          ? withoutNext(await this.invoke(name, name, watchArguments(shaped), signal))
          : errorResult(refusal);
      }
      case "unwatch_pull_request":
      case "link_pull_requests":
        return withoutNext(await this.invoke(name, name, shaped, signal));
      default:
        return await this.invoke(name, name, shaped, signal);
    }
  }

  async close(options?: { revoke?: boolean }): Promise<void> {
    const slot = this.slot;
    this.slot = undefined;
    if (slot) {
      const connection = await slot.promise.catch(() => undefined);
      if (connection) {
        connection.retired = true;
        await connection.client.close().catch(() => undefined);
      }
    }
    if (options?.revoke) await this.tokenProvider.revokeOwnSessions();
  }

  // -- catalog ---------------------------------------------------------------------------------

  private loadCatalog(): Promise<void> {
    this.catalogLoad ??= this.withConnection("tools/list", true, undefined, async (client) => {
      const tools = new Map<string, LiveTool>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = await client.request(
          { method: "tools/list", params: cursor ? { cursor } : {} },
          { timeout: CONNECT_TIMEOUT_MS },
        );
        for (const tool of result.tools) {
          if (FORWARDED.has(tool.name)) {
            tools.set(tool.name, {
              description: tool.description,
              inputSchema: tool.inputSchema as Record<string, unknown>,
            });
          }
        }
        cursor = result.nextCursor;
        if (!cursor) break;
      }

      return tools;
    })
      .then((tools) => {
        this.liveTools = tools;
        this.reportStaleRewrites(tools);
      })
      .finally(() => {
        this.catalogLoad = undefined;
      });

    return this.catalogLoad;
  }

  /**
   * Warns, on each catalog load, about every rewrite in `DESCRIPTION_RULES` that no longer matches
   * what T3 serves: T3 reworded the description, or lists the tool without one.
   */
  private reportStaleRewrites(tools: Map<string, LiveTool>): void {
    for (const [name, tool] of tools) {
      const { unmatched } = rewriteT3Description(name, tool.description ?? "");
      if (unmatched.length > 0) this.log("warn", "t3_bridge_description_rewrite_unmatched", { tool: name, unmatched });
    }
  }

  private definition(name: string): T3ToolDefinition {
    const spec = TOOL_SPECS[name]!;
    if (name === T3_INBOX_TOOL) {
      const inputSchema = structuredClone(INBOX_INPUT_SCHEMA);
      if (this.eventStore && isRecord(inputSchema.properties)) {
        inputSchema.properties.reader = {
          type: "string",
          minLength: 1,
          description: 'Name of this inbox cursor. Defaults to "default".',
        };
        inputSchema.properties.recentEventsCursor = {
          type: "string",
          description:
            "Continue recentEvents with the cursor from the previous page and the same explicit since and projectIds.",
        };
      }

      return {
        name,
        title: spec.title,
        description: describeTool(name, undefined),
        inputSchema,
        readOnly: spec.readOnly,
        live: this.liveTools !== undefined,
      };
    }

    const tool = this.liveTools?.get(name);
    if (!tool) {
      return {
        name,
        title: spec.title,
        description: describeTool(name, undefined),
        inputSchema: { type: "object", additionalProperties: true },
        readOnly: spec.readOnly,
        live: false,
      };
    }

    return {
      name,
      title: spec.title,
      description: describeTool(name, tool.description),
      inputSchema: trimSchema(name, tool.inputSchema),
      readOnly: spec.readOnly,
      live: true,
    };
  }

  // -- connection ------------------------------------------------------------------------------

  private async acquire(): Promise<T3Connection> {
    const token = await this.tokenProvider.getToken();
    let slot = this.slot;
    if (!slot || slot.token !== token) {
      if (slot) this.retireSlot(slot);
      const created: ConnectionSlot = { token, promise: this.open(token) };
      created.promise.then(
        (connection) => {
          created.connection = connection;
          if (this.slot !== created) {
            this.retire(connection);

            return;
          }

          // Refresh the catalog on every new session (single-flight with the first fetch).
          void this.loadCatalog().catch(() => undefined);
        },
        () => {
          if (this.slot === created) this.slot = undefined;
        },
      );
      this.slot = slot = created;
    }
    try {
      return await slot.promise;
    } catch (error) {
      throw new T3ConnectError(error, token);
    }
  }

  private async open(token: string): Promise<T3Connection> {
    const origin = httpOrigin(await this.resolveOrigin());
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "devspace-t3-bridge", version: DEVSPACE_VERSION }, { capabilities: {} });
    const connection: T3Connection = { client, token, inFlight: 0, retired: false };
    // A dropped SSE response stream is reported only through onerror and would leave its request
    // pending until the timeout; closing the client rejects pending requests so they can be retried.
    client.onerror = (error) => {
      if (error instanceof Error && error.message.startsWith("SSE stream disconnected")) {
        this.retire(connection, true);
      }
    };
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
    this.log("debug", "t3_bridge_connected", { origin });

    return connection;
  }

  private retireSlot(slot: ConnectionSlot): void {
    if (this.slot === slot) this.slot = undefined;
    if (slot.connection) this.retire(slot.connection);
  }

  private retire(connection: T3Connection, force = false): void {
    if (this.slot?.connection === connection) this.slot = undefined;
    const alreadyRetired = connection.retired;
    connection.retired = true;
    if ((force && !alreadyRetired) || connection.inFlight === 0) {
      void connection.client.close().catch(() => undefined);
    }
  }

  /**
   * Runs one request with the retry policy: 401 re-mints and retries once; 404 (stale MCP
   * session) reconnects and retries once; any other failure after sending retries once only
   * when `retryAfterSend` (a read, or arguments that carry `clientRequestId`).
   */
  private async withConnection<T>(
    label: string,
    retryAfterSend: boolean,
    signal: AbortSignal | undefined,
    operation: (client: Client) => Promise<T>,
  ): Promise<T> {
    let authRetried = false;
    let sessionRetried = false;
    let sendRetried = false;
    let retiredRetried = false;
    const retryCredential = async (rejectedToken: string): Promise<void> => {
      if (authRetried) throw new T3CallError(T3_CREDENTIAL_REJECTED_MESSAGE);

      authRetried = true;
      this.log("debug", "t3_bridge_retry", { tool: label, reason: "credential_rejected" });
      await this.renewTokenOrFail(rejectedToken);
    };
    for (;;) {
      if (signal?.aborted) throw new T3CallError(sentFailureMessage(label));

      let connection: T3Connection;
      try {
        connection = await this.acquire();
      } catch (error) {
        if (error instanceof T3ConnectError && httpStatus(error.reason) === 401) {
          await retryCredential(error.token);
          continue;
        }

        throw this.connectFailure(error);
      }
      if (connection.retired && !retiredRetried) {
        // Retired while it was opening (the token changed meanwhile); nothing was sent on it.
        retiredRetried = true;
        continue;
      }

      connection.inFlight += 1;
      try {
        return await operation(connection.client);
      } catch (error) {
        if (signal?.aborted) throw new T3CallError(sentFailureMessage(label));
        // v2: ConnectionClosed and RequestTimeout are raised as SdkError, never ProtocolError, so a
        // ProtocolError is always a JSON-RPC error answered by T3.
        if (error instanceof ProtocolError) {
          // T3 answered with a JSON-RPC error: the session is healthy and the call did not run.
          throw new T3CallError(`T3 Code could not run ${label}: ${error.message}`);
        }

        const status = httpStatus(error);
        this.log("debug", "t3_bridge_request_failed", {
          tool: label,
          status: status ?? null,
          codes: errorCodes(error),
        });
        this.retire(connection);
        if (status === 401) {
          await retryCredential(connection.token);
          continue;
        }
        if (status === 404 && !sessionRetried) {
          sessionRetried = true;
          this.log("debug", "t3_bridge_retry", { tool: label, reason: "stale_session" });
          continue;
        }
        if (isUnreachableError(error)) throw new T3CallError(T3_UNREACHABLE_MESSAGE);
        if (retryAfterSend && !sendRetried) {
          sendRetried = true;
          this.log("debug", "t3_bridge_retry", { tool: label, reason: "connection_failed" });
          continue;
        }

        throw await this.sentFailure(label);
      } finally {
        connection.inFlight -= 1;
        if (connection.retired && connection.inFlight === 0) void connection.client.close().catch(() => undefined);
      }
    }
  }

  /**
   * The request was sent and may have run. When T3 has meanwhile gone away (a stopped T3 closes
   * pooled sockets and streams mid-request), report it as unreachable instead.
   */
  private async sentFailure(label: string): Promise<T3CallError> {
    return (await this.reachable())
      ? new T3CallError(sentFailureMessage(label))
      : new T3CallError(T3_UNREACHABLE_MESSAGE);
  }

  /**
   * Cheap reachability probe: an unauthenticated GET of T3's protected-resource metadata. It opens
   * no MCP session and never mints; any HTTP answer, or a timeout, counts as reachable.
   */
  private async reachable(): Promise<boolean> {
    let origin: string;
    try {
      origin = httpOrigin(await this.resolveOrigin());
    } catch {
      return false;
    }
    try {
      const response = await fetch(`${origin}/.well-known/oauth-protected-resource`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);

      return true;
    } catch (error) {
      return !isUnreachableError(error);
    }
  }

  private async renewTokenOrFail(failedToken: string): Promise<void> {
    try {
      await this.refreshRejectedToken(failedToken);
    } catch (error) {
      throw this.connectFailure(error);
    }
  }

  private refreshRejectedToken(rejectedToken: string): Promise<string> {
    this.credentialRefresh ??= this.tokenProvider
      .getToken()
      .then((current) => {
        if (current !== rejectedToken) return current;

        this.log("info", "t3_bridge_credential_refresh", {});

        return this.tokenProvider.refresh();
      })
      .finally(() => {
        this.credentialRefresh = undefined;
      });

    return this.credentialRefresh;
  }

  private recordSelfAction(requestId: string, principalKey: string): void {
    const now = this.now();
    for (const [key, expiresAt] of this.selfActions) {
      if (expiresAt > now) break;

      this.selfActions.delete(key);
    }

    const key = JSON.stringify([principalKey, requestId]);
    this.selfActions.delete(key);
    this.selfActions.set(key, now + SELF_ACTION_TTL_MS);
  }

  private connectFailure(error: unknown): T3CallError {
    if (error instanceof T3CallError) return error;
    if (error instanceof T3ConnectError) {
      // Any failure while opening the session means the tool call was never sent.
      this.log("debug", "t3_bridge_unreachable", { status: httpStatus(error.reason) ?? null });

      return new T3CallError(T3_UNREACHABLE_MESSAGE);
    }
    if (isUnreachableError(error)) return new T3CallError(T3_UNREACHABLE_MESSAGE);

    const detail = error instanceof Error ? error.message : "unknown error";
    this.log("warn", "t3_bridge_credential_failed", { error: detail });

    return new T3CallError(`T3 Code credential setup failed: ${detail}`);
  }

  /**
   * Calls one T3 tool. Reads (`IDEMPOTENT_READ_TOOLS`, or `read` for the inbox's pending-request
   * lookups), calls carrying `clientRequestId`, and writes that only set fields are retried once
   * after a dropped connection.
   */
  private invoke(label: string, tool: string, args: Args, signal?: AbortSignal, read = false): Promise<CallToolResult> {
    const retryAfterSend = read || retrySafe(tool, args);

    return this.withConnection(label, retryAfterSend, signal, async (client) => {
      // The SDK never removes its abort listener from a request's signal, so each request gets its
      // own signal, linked to the caller's only while the request is in flight.
      const scoped = new AbortController();
      const forward = (): void => scoped.abort(signal?.reason);
      if (signal?.aborted) forward();
      else signal?.addEventListener("abort", forward, { once: true });
      try {
        return await client.request(
          { method: "tools/call", params: { name: tool, arguments: args } },
          { signal: scoped.signal, timeout: this.callTimeoutMs },
        );
      } finally {
        signal?.removeEventListener("abort", forward);
      }
    });
  }

  private async invokeData(label: string, tool: string, args: Args, signal?: AbortSignal, read = false): Promise<Args> {
    const result = await this.invoke(label, tool, args, signal, read);
    if (result.isError) throw new T3ToolError(result);

    return resultRecord(result);
  }

  // -- projects --------------------------------------------------------------------------------

  /** Caches a project row's title and counts the write (see `projectTitleRevisions`). */
  private rememberTitle(row: Args): void {
    rememberProject(this.projectTitles, row);
    const id = row.id ?? row.projectId;
    if (typeof id === "string") this.projectTitleRevisions.set(id, (this.projectTitleRevisions.get(id) ?? 0) + 1);
  }

  private projectTitle(projectId: unknown): string | null {
    return typeof projectId === "string" ? (this.projectTitles.get(projectId) ?? null) : null;
  }

  /**
   * Best effort: refreshes the cached project list when a project id is unknown. An id the
   * refresh did not find is not looked up again for `PROJECT_MISS_TTL_MS`; its title stays null.
   */
  private async ensureProjectTitles(projectIds: unknown[]): Promise<void> {
    const now = this.now();
    for (const [id, missedAt] of this.projectMisses) {
      if (now - missedAt >= PROJECT_MISS_TTL_MS) this.projectMisses.delete(id);
    }
    const unknown = new Set(
      projectIds.filter(
        (id): id is string => typeof id === "string" && !this.projectTitles.has(id) && !this.projectMisses.has(id),
      ),
    );
    if (unknown.size === 0) return;

    try {
      await this.loadProjects();
    } catch {
      // titles stay null
    }
    for (const id of unknown) if (!this.projectTitles.has(id)) this.projectMisses.set(id, now);
  }

  private loadProjects(): Promise<void> {
    this.projectLoad ??= (async () => {
      const titles = new Map<string, string>();
      for await (const rows of this.projectPages("t3_project_list")) {
        for (const row of rows) rememberProject(titles, row);
      }
      this.projectTitles = titles;
      for (const id of titles.keys()) this.projectTitleRevisions.set(id, (this.projectTitleRevisions.get(id) ?? 0) + 1);
    })().finally(() => {
      this.projectLoad = undefined;
    });

    return this.projectLoad;
  }

  /** T3's project rows, 100 to a page, for at most `PROJECT_MAX_PAGES` pages. */
  private async *projectPages(label: string, signal?: AbortSignal): AsyncGenerator<Args[]> {
    let cursor: unknown;
    for (let page = 0; page < PROJECT_MAX_PAGES; page++) {
      const data = await this.invokeData(
        label,
        "t3_project_list",
        { limit: 100, ...(typeof cursor === "number" ? { cursor } : {}) },
        signal,
      );
      yield records(data.projects);
      cursor = data.nextCursor;
      if (typeof cursor !== "number") return;
    }
  }

  private async compactListing(name: string, data: Args): Promise<Record<string, unknown>> {
    if (name === "t3_project_list") {
      const rows = records(data.projects);
      for (const row of rows) this.rememberTitle(row);

      return {
        projects: rows.map((row) => ({
          projectId: row.id ?? row.projectId,
          title: row.title,
          workspaceRoot: row.workspaceRoot,
        })),
        nextCursor: data.nextCursor ?? null,
      };
    }
    if (name === "t3_thread_list") {
      const rows = records(data.threads);
      await this.ensureProjectTitles(rows.map((row) => row.projectId));

      return {
        threads: rows.map((row) => ({
          threadId: row.threadId,
          project: this.projectTitle(row.projectId),
          ...(nonEmptyString(row.projectId) ? { projectId: row.projectId } : {}),
          title: row.title,
          status: row.status,
          ...readOnlySubagent(row),
          ...movedTo(row),
          settled: row.settled,
          ...(nonEmptyString(row.archivedAt) ? { archivedAt: row.archivedAt } : {}),
          updatedAt: row.updatedAt,
          link: row.link,
        })),
        nextCursor: data.nextCursor ?? null,
        total: data.total ?? rows.length,
      };
    }

    const rows = records(data.matches);
    await this.ensureProjectTitles(rows.map((row) => row.projectId));

    return {
      matches: rows.map((row) => ({
        threadId: row.threadId,
        project: this.projectTitle(row.projectId),
        title: row.title,
        source: row.source,
        link: row.link,
      })),
    };
  }

  // -- pull-request watches --------------------------------------------------------------------

  /**
   * Why a watch is refused, or undefined when the pull request is in the repository of the thread's
   * project. A watch has T3 start turns for the thread's agent on pull-request activity, comments
   * included, so this tool arms one only for the repository the thread already works in. That
   * keeps a client from subscribing a thread to an unrelated pull request directly or by mistake.
   * It is a guardrail on this tool, not a boundary: a client can still ask the thread's agent to
   * watch anything with T3's own tool (see docs/security.md).
   */
  private async watchRefusal(args: Args, signal?: AbortSignal): Promise<string | undefined> {
    // T3 watches the pull request of the thread's branch when a call names none, and that one can be
    // in any repository.
    if (!nonEmptyString(args.url) && !(nonEmptyString(args.repository) && args.number != null))
      return WATCH_TARGET_REQUIRED_MESSAGE;

    const label = "watch_pull_request";
    let keys: string[];
    try {
      const detail = await this.invokeData(
        label,
        "t3_thread_read",
        { threadId: args.threadId, limit: 1, maxCharsPerItem: 1 },
        signal,
      );
      const projectId = isRecord(detail.thread) ? detail.thread.projectId : undefined;
      keys = nonEmptyString(projectId) ? await this.repositoryKeys(label, projectId, signal) : [];
    } catch (error) {
      // These are reads that come before the watch: when one is lost, the watch has not run.
      if (error instanceof T3CallError && error.message === sentFailureMessage(label))
        throw new T3CallError(WATCH_NOT_SENT_MESSAGE);

      throw error;
    }
    if (keys.length === 0) {
      return "watch_pull_request watches only pull requests of the thread's own repository, and this thread's project has no recognised git remote. Use link_pull_requests to track a pull request without a watch.";
    }

    const target = watchedRepository(args, keys[0]!);
    if (target !== undefined && keys.includes(target)) return undefined;

    return `watch_pull_request watches only pull requests of the thread's own repository (${keys.join(" or ")}), and this one is not in it. A watch lets anyone who can comment on the pull request start turns for the thread's agent. Use link_pull_requests to track it without a watch.`;
  }

  /**
   * `host/owner/name` keys of a project's repository, lower-cased: its primary remote and, for a
   * fork, its origin. T3 resolves the identity when it lists projects, so a project read that has
   * none yet falls back to the list.
   */
  private async repositoryKeys(label: string, projectId: string, signal?: AbortSignal): Promise<string[]> {
    let identity = (await this.invokeData(label, "t3_project_read", { projectId }, signal)).repositoryIdentity;
    if (!isRecord(identity)) {
      for await (const rows of this.projectPages(label, signal)) {
        const row = rows.find((project) => project.id === projectId);
        if (!row) continue;

        identity = row.repositoryIdentity;
        break;
      }
    }
    if (!isRecord(identity)) return [];

    const origin = isRecord(identity.origin) ? identity.origin.canonicalKey : undefined;
    const keys = [identity.canonicalKey, origin].filter(nonEmptyString).map((key) => key.toLowerCase());

    return [...new Set(keys.filter((key) => REPOSITORY_KEY.test(key)))];
  }

  // -- reading ---------------------------------------------------------------------------------

  private compactThread(thread: Args): Record<string, unknown> {
    return {
      threadId: thread.threadId,
      project: this.projectTitle(thread.projectId),
      title: thread.title,
      status: thread.status,
      ...readOnlySubagent(thread),
      ...movedTo(thread),
      runtimeMode: thread.runtimeMode,
      pendingRequestCount: thread.pendingRequestCount,
      settled: thread.settled,
      archived: thread.archived,
      link: thread.link,
    };
  }

  private async readThread(args: Args, signal?: AbortSignal): Promise<CallToolResult> {
    if (!nonEmptyString(args.threadId)) return errorResult(missingThreadMessage());

    const limit = positiveInteger(args.limit) ?? READ_DEFAULT_LIMIT;
    const maxCharsPerItem = positiveInteger(args.maxCharsPerItem) ?? READ_DEFAULT_MAX_CHARS;
    if (args.afterPosition !== undefined || args.beforePosition !== undefined || args.itemId !== undefined) {
      // A positioned read is T3's own page: `beforePosition` returns the items just before it.
      const data = await this.invokeData(
        "t3_thread_read",
        "t3_thread_read",
        { ...args, limit, maxCharsPerItem },
        signal,
      );
      const thread = isRecord(data.thread) ? data.thread : {};
      await this.ensureProjectTitles([thread.projectId]);
      const earlierPosition = typeof data.earlierPosition === "number" ? data.earlierPosition : null;
      const items = records(data.items).map(compactItem);

      return jsonResult({
        thread: this.compactThread(thread),
        items,
        olderAvailable: earlierPosition !== null || (typeof args.afterPosition === "number" && args.afterPosition >= 0),
        earlierPosition,
        nextPosition: data.nextPosition ?? null,
        hasMore: data.hasMore === true,
        ...truncationNote(items, data.note),
      });
    }

    const tail = await this.tailRead(
      "t3_thread_read",
      args.threadId,
      { limit, maxCharsPerItem, view: args.view ?? "messages" },
      signal,
    );
    await this.ensureProjectTitles([tail.thread.projectId]);
    // Like T3's `earlierPosition`: the first returned item's position while earlier items exist.
    const firstPosition = tail.items[0]?.position;
    const items = tail.items.map(compactItem);

    return jsonResult({
      thread: this.compactThread(tail.thread),
      items,
      olderAvailable: tail.olderAvailable,
      earlierPosition: tail.olderAvailable && typeof firstPosition === "number" ? firstPosition : null,
      ...truncationNote(items, tail.note),
    });
  }

  /** T3 starts with the latest page. Walk backward if its item or byte limit cut the page short. */
  private async tailRead(
    label: string,
    threadId: string,
    options: { limit: number; maxCharsPerItem: number; view: unknown },
    signal?: AbortSignal,
  ): Promise<{ thread: Args; items: Args[]; olderAvailable: boolean; note: unknown }> {
    const items: Args[] = [];
    let thread: Args = {};
    let beforePosition: number | undefined;
    let note: unknown;
    for (let page = 0; page < TAIL_MAX_PAGES; page++) {
      const data = await this.invokeData(
        label,
        "t3_thread_read",
        {
          threadId,
          view: options.view,
          limit: Math.min(100, options.limit - items.length),
          maxCharsPerItem: options.maxCharsPerItem,
          ...(beforePosition !== undefined ? { beforePosition } : {}),
        },
        signal,
      );
      if (page === 0 && isRecord(data.thread)) thread = data.thread;
      note ??= data.note;

      const batch = records(data.items);
      const earlier = data.earlierPosition;
      if (!batch.length || (beforePosition !== undefined && typeof earlier === "number" && earlier >= beforePosition))
        break;

      items.unshift(...batch);
      beforePosition = typeof earlier === "number" ? earlier : undefined;
      if (beforePosition === undefined || items.length >= options.limit) break;
    }

    return { thread, items, olderAvailable: beforePosition !== undefined, note };
  }

  // -- inbox -----------------------------------------------------------------------------------

  private async readInbox(args: Args, signal: AbortSignal | undefined, principalKey: string): Promise<CallToolResult> {
    const { projectIds } = args;
    if (
      projectIds !== undefined &&
      (!Array.isArray(projectIds) || !projectIds.length || !projectIds.every(nonEmptyString))
    ) {
      return errorResult("projectIds must be a non-empty array of non-empty T3 project ID strings.");
    }

    const reader = this.eventStore ? (args.reader ?? "default") : "default";
    if (!nonEmptyString(reader)) return errorResult("reader must be a non-empty string.");

    const scope = projectIds === undefined ? undefined : inboxProjectScope(principalKey, projectIds);
    const cursorPrincipal = scope?.cursorPrincipal ?? (this.eventStore ? principalKey : DEFAULT_T3_PRINCIPAL);

    // Two simultaneous checks of the same reader must not read and overwrite the same cursor.
    const key = JSON.stringify([cursorPrincipal, reader]);
    const previous = this.inboxReads.get(key);
    const read = Promise.resolve(previous)
      .catch(() => undefined)
      .then(() => this.inbox(args, signal, { principalKey, cursorPrincipal, reader, projectIds: scope?.ids }));
    this.inboxReads.set(key, read);

    try {
      return await read;
    } finally {
      if (this.inboxReads.get(key) === read) this.inboxReads.delete(key);
    }
  }

  /**
   * DevSpace-native inbox. With the implicit cursor, outcomes left out by `limit` are not lost: the
   * cursor stays where it was and the outcomes already listed are remembered, so the next check
   * lists the rest. The cursor moves to `checkedAt` only once nothing was omitted, and an explicit
   * `since` moves it only when it reached back at least as far as the implicit cursor.
   */
  private async inbox(
    args: Args,
    signal: AbortSignal | undefined,
    {
      principalKey,
      cursorPrincipal,
      reader,
      projectIds,
    }: { principalKey: string; cursorPrincipal: string; reader: string; projectIds?: string[] },
  ): Promise<CallToolResult> {
    const store = this.eventStore;
    const checkedAt = this.now();
    const saved = store ? store.getInboxCursor(cursorPrincipal, reader) : this.memoryInboxCursors.get(cursorPrincipal);
    const implicitSince = saved?.cursorMs ?? checkedAt - DAY_MS;
    const explicit = args.since !== undefined && args.since !== null;
    let since: number;
    if (explicit) {
      const parsed = typeof args.since === "string" ? Date.parse(args.since) : Number.NaN;
      if (Number.isNaN(parsed))
        return errorResult("since must be an ISO-8601 timestamp, for example 2026-11-09T17:00:00Z.");

      since = parsed;
    } else {
      since = implicitSince;
    }
    let continuation: T3RecentEventPosition | undefined;
    const eventCursorPrefix = projectIds ? `${since}/${JSON.stringify(projectIds)}/` : `${since}/`;
    if (store && args.recentEventsCursor !== undefined) {
      if (typeof args.recentEventsCursor === "string" && args.recentEventsCursor.startsWith(eventCursorPrefix)) {
        continuation = parseInboxEventPosition(args.recentEventsCursor.slice(eventCursorPrefix.length));
      }
      if (!continuation || !explicit || continuation.ingestedAtMs <= since) {
        return errorResult(
          "recentEventsCursor must come from a previous page with the same explicit since and projectIds.",
        );
      }
    }

    let limit = INBOX_DEFAULT_LIMIT;
    if (args.limit !== undefined && args.limit !== null) {
      if (
        typeof args.limit !== "number" ||
        !Number.isInteger(args.limit) ||
        args.limit < 1 ||
        args.limit > INBOX_MAX_LIMIT
      ) {
        return errorResult(`limit must be an integer from 1 to ${INBOX_MAX_LIMIT}.`);
      }

      limit = args.limit;
    }

    const listings = projectIds
      ? await mapWithConcurrency(projectIds, INBOX_CONCURRENCY, (projectId) => this.inboxRows(projectId, signal))
      : [await this.inboxRows(undefined, signal)];
    const truncated = listings.some((listing) => listing.truncated);
    const rows = listings.flatMap(({ rows }) =>
      rows.filter(
        (row) =>
          row.snoozed !== true &&
          row.settled !== true &&
          row.archived !== true &&
          // The copy that a move left behind is out of date.
          !isRecord(row.movedTo),
      ),
    );
    await this.ensureProjectTitles(rows.map((row) => row.projectId));
    const summary = (row: Args) => ({
      threadId: row.threadId,
      project: this.projectTitle(row.projectId),
      ...(typeof row.projectId === "string" ? { projectId: row.projectId } : {}),
      title: row.title,
      link: row.link,
    });

    // Every active row is inspected, up to the INBOX_MAX_INSPECTED most recent; anything not
    // inspected makes needsYou incomplete.
    const active = rows.filter((row) => ACTIVE_STATUSES.has(String(row.status))).sort(byUpdatedDesc);
    const inspected = active.slice(0, INBOX_MAX_INSPECTED);
    let uninspected = active.length - inspected.length;
    let running = 0;
    const attention = await mapWithConcurrency(inspected, INBOX_CONCURRENCY, (row) =>
      this.pendingAttention(row, signal),
    );
    const needsYou: Array<Record<string, unknown>> = [];
    inspected.forEach((row, index) => {
      const pending = attention[index];
      if (pending === null) uninspected += 1;
      else if (pending) needsYou.push({ ...summary(row), ...pending, updatedAt: row.updatedAt });
      else running += 1;
    });
    const needsYouIncomplete = uninspected > 0 || truncated;

    // With the implicit cursor, outcomes already listed after the held-back cursor are skipped.
    const reported = explicit ? undefined : new Set(saved?.reportedKeys);
    const outcomes = rows.flatMap((row) => {
      const outcome = OUTCOME_BY_STATUS[String(row.status)];
      if (!outcome) return [];

      const updatedMs = typeof row.updatedAt === "string" ? Date.parse(row.updatedAt) : Number.NaN;

      return [{ row, outcome, updatedMs, key: `${String(row.threadId)} ${String(row.updatedAt)}` }];
    });
    const fresh = outcomes
      .filter((entry) => entry.updatedMs > since && !reported?.has(entry.key))
      .sort((a, b) => b.updatedMs - a.updatedMs);
    const unsettledBacklog = outcomes.length - fresh.length;
    const shown = fresh.slice(0, limit);
    const omitted = fresh.length - shown.length;
    const outcomesDrained = omitted === 0 && (!projectIds || !truncated);
    const finished = shown.filter((entry) => entry.outcome === "finished");
    const previewed = finished.slice(0, INBOX_PREVIEW_COUNT);
    const previews = await mapWithConcurrency(previewed, INBOX_CONCURRENCY, (entry) => this.preview(entry.row, signal));
    const previewByEntry = new Map(previewed.map((entry, index) => [entry, previews[index]]));

    // An explicit `since` later than the implicit cursor did not list what lies between the two
    // (including outcomes held back by an earlier check), so it leaves the implicit state alone.
    const coversImplicit = !explicit || since <= implicitSince;
    let eventFields: Args = {};
    let updatesByEntry = new Map<(typeof shown)[number], string[]>();
    if (store) {
      const updates = await mapWithConcurrency(finished, INBOX_CONCURRENCY, (entry) =>
        this.inboxUpdates(entry.row, since, !explicit, signal),
      );
      updatesByEntry = new Map(finished.map((entry, index) => [entry, updates[index]]));
      const after = explicit ? continuation : inboxEventPosition(saved);
      const page = store.listRecentEventsPage(
        explicit ? since + 1 : since,
        checkedAt,
        INBOX_RECENT_EVENT_LIMIT + 1,
        after,
        projectIds,
      );
      const drained = page.length <= INBOX_RECENT_EVENT_LIMIT;
      const scanned = page.slice(0, INBOX_RECENT_EVENT_LIMIT);
      const lastEvent = scanned.at(-1) ?? after;
      const recentEvents = scanned
        .map(({ milestone }) => milestone)
        .filter(
          (milestone) =>
            !(
              milestone.type === "thread.input_resolved" &&
              typeof milestone.requestId === "string" &&
              this.isSelfAction(milestone.requestId, principalKey)
            ),
        );
      eventFields = {
        recentEvents,
        ...(!drained ? { recentEventsOmitted: true } : {}),
        ...(!drained && explicit && lastEvent
          ? { recentEventsCursor: `${eventCursorPrefix}${formatInboxEventPosition(lastEvent)}` }
          : {}),
      };

      // The inclusive implicit read also covers events that land in the same millisecond after
      // the previous call. An explicit since is exclusive, so equality cannot advance that cursor.
      const canAdvance = outcomesDrained && drained && (!explicit || (!continuation && since < implicitSince));
      if (!explicit || canAdvance) {
        const cursorMs = canAdvance ? checkedAt : since;
        const reportedKeys = canAdvance
          ? []
          : [...(reported ?? [])].filter((key) => !key.startsWith(INBOX_EVENT_POSITION_PREFIX));
        if (!canAdvance) reportedKeys.push(...shown.map((entry) => entry.key));
        if (lastEvent && lastEvent.ingestedAtMs >= cursorMs) {
          reportedKeys.push(INBOX_EVENT_POSITION_PREFIX + formatInboxEventPosition(lastEvent));
        }
        store.saveInboxCursor(cursorPrincipal, reader, { cursorMs, reportedKeys }, checkedAt, {
          keepAllReportedKeys: projectIds !== undefined,
        });
      }
    } else if (outcomesDrained) {
      if (coversImplicit) {
        this.memoryInboxCursors.set(cursorPrincipal, { cursorMs: checkedAt, reportedKeys: [] });
      }
    } else if (reported) {
      // Hold the cursor (pinning the 24-hour fallback) and remember what this check listed.
      for (const entry of shown) reported.add(entry.key);
      const reportedKeys = [...reported];
      this.memoryInboxCursors.set(cursorPrincipal, {
        cursorMs: since,
        reportedKeys: projectIds ? reportedKeys : reportedKeys.slice(-INBOX_MAX_REPORTED),
      });
    }

    return jsonResult({
      needsYou,
      needsYouIncomplete,
      ...(needsYouIncomplete ? { uninspected } : {}),
      new: shown.map((entry) => {
        const preview = previewByEntry.get(entry);
        const updates = updatesByEntry.get(entry);

        return {
          ...summary(entry.row),
          outcome: entry.outcome,
          updatedAt: entry.row.updatedAt,
          ...(preview !== undefined ? { preview } : {}),
          ...(updates !== undefined ? { updates } : {}),
        };
      }),
      omitted,
      counts: { running, unsettledBacklog },
      since: new Date(since).toISOString(),
      checkedAt: new Date(checkedAt).toISOString(),
      ...eventFields,
    });
  }

  /** Unsettled top-level rows, newest first, with the cap applied to T3's offsets. */
  private async inboxRows(
    projectId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ rows: Args[]; truncated: boolean }> {
    const rows: Args[] = [];
    const seen = new Set<unknown>();
    let cursor = 0;
    while (cursor < INBOX_MAX_ROWS) {
      const data = await this.invokeData(
        T3_INBOX_TOOL,
        "t3_thread_list",
        {
          ...(projectId === undefined ? { allProjects: true } : { projectId }),
          settled: false,
          includeSubagents: false,
          limit: Math.min(INBOX_PAGE_SIZE, INBOX_MAX_ROWS - cursor),
          ...(cursor > 0 ? { cursor } : {}),
        },
        signal,
      );
      for (const row of records(data.threads)) {
        if (projectId !== undefined && row.projectId !== projectId) continue;

        // Offset paging can repeat a row that moved up between pages.
        if (seen.has(row.threadId)) continue;

        seen.add(row.threadId);
        rows.push(row);
      }
      const next = data.nextCursor;
      if (typeof next !== "number") return { rows, truncated: false };
      if (next <= cursor) return { rows, truncated: true };

      cursor = next;
    }

    return { rows, truncated: true };
  }

  /**
   * Pending question or approval on an active thread; undefined when it is simply running, null
   * when its detail could not be read (it was not inspected).
   */
  private async pendingAttention(row: Args, signal?: AbortSignal): Promise<Record<string, unknown> | undefined | null> {
    const threadId = row.threadId;
    if (!nonEmptyString(threadId)) return null;

    let pendingCount: unknown;
    try {
      const detail = await this.invokeData(
        T3_INBOX_TOOL,
        "t3_thread_read",
        { threadId, limit: 1, maxCharsPerItem: 1 },
        signal,
      );
      pendingCount = isRecord(detail.thread) ? detail.thread.pendingRequestCount : undefined;
    } catch (error) {
      if (error instanceof T3ToolError) return null;

      throw error;
    }
    if (typeof pendingCount !== "number" || pendingCount <= 0) return undefined;

    let requestId: string | undefined;
    try {
      const listed = await this.invokeData(
        T3_INBOX_TOOL,
        "t3_pending_request",
        { action: "list", threadId },
        signal,
        true,
      );
      requestId = Array.isArray(listed.requestIds) ? listed.requestIds.find(nonEmptyString) : undefined;
    } catch (error) {
      if (!(error instanceof T3ToolError)) throw error;
    }
    // t3_pending_request lists questions only; anything else pending is an approval for the T3 app.
    if (!requestId) return { kind: "approval" };

    try {
      const request = await this.invokeData(
        T3_INBOX_TOOL,
        "t3_pending_request",
        { action: "read", threadId, requestId },
        signal,
        true,
      );
      const question = records(request.questions)[0];
      if (!question) return { kind: "question", requestId };

      return {
        kind: "question",
        requestId,
        questionId: question.id,
        question: question.question,
        options: records(question.options)
          .map((option) => option.label)
          .filter((label): label is string => typeof label === "string"),
      };
    } catch (error) {
      if (error instanceof T3ToolError) return { kind: "question", requestId };

      throw error;
    }
  }

  private async preview(row: Args, signal?: AbortSignal): Promise<string | undefined> {
    if (!nonEmptyString(row.threadId)) return undefined;

    try {
      const tail = await this.tailRead(
        T3_INBOX_TOOL,
        row.threadId,
        { limit: 4, maxCharsPerItem: INBOX_PREVIEW_CHARS, view: "messages" },
        signal,
      );
      const last = [...tail.items]
        .reverse()
        .find((item) => item.type === "assistant_message" && typeof item.text === "string");

      return last ? (last.text as string).slice(0, INBOX_PREVIEW_CHARS) : undefined;
    } catch (error) {
      if (error instanceof T3ToolError) return undefined;

      throw error;
    }
  }

  /** T3 stores send_to_user output on dynamic_tool items, which only the activity view includes. */
  private async inboxUpdates(
    row: Args,
    since: number,
    includeSettledRuns: boolean,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const { threadId } = row;
    if (!nonEmptyString(threadId)) return [];

    const updates: string[] = [];
    const settledRuns = new Set<string>();
    const inSettledRun = (item: Args) => typeof item.runId === "string" && settledRuns.has(item.runId);
    const updatedSince = (item: Args) => Date.parse(String(item.updatedAt)) > since;
    // Start on the latest page and use its cursor for older activity.
    let beforePosition: number | undefined;
    try {
      for (let page = 0; page < TAIL_MAX_PAGES; page++) {
        const data = await this.invokeData(
          T3_INBOX_TOOL,
          "t3_thread_read",
          {
            threadId,
            view: "activity",
            limit: 40,
            maxCharsPerItem: 1024,
            ...(beforePosition !== undefined ? { beforePosition } : {}),
            // T3 now defaults to one run. Keep the inbox's five-run recovery window.
            ...(page === 0 && includeSettledRuns ? { runLimit: 5 } : {}),
          },
          signal,
        );
        if (page === 0) {
          for (const run of records(data.recentRuns)) {
            if (typeof run.runId === "string" && Date.parse(String(run.completedAt)) > since) {
              settledRuns.add(run.runId);
            }
          }
        }

        const items = records(data.items);
        for (const item of [...items].reverse()) {
          if (
            item.type !== "dynamic_tool" ||
            typeof item.text !== "string" ||
            !(updatedSince(item) || (includeSettledRuns && inSettledRun(item))) ||
            item.sourceThreadId !== threadId
          )
            continue;

          // Tool name comes first in T3's dynamic_tool JSON even when the item text was cut off.
          const toolName = /^\{\s*"toolName"\s*:\s*"([^"]+)"/.exec(item.text)?.[1];
          if (!toolName || !/(?:^|__|[./])send_to_user$|^execute$/.test(toolName)) continue;

          let text = item.text;
          let offset = item.nextTextOffset;
          while (typeof offset === "number" && nonEmptyString(item.itemId)) {
            const detail = await this.invokeData(
              T3_INBOX_TOOL,
              "t3_thread_read",
              { threadId, view: "activity", itemId: item.itemId, textOffset: offset, maxCharsPerItem: 20_000 },
              signal,
            );
            const chunk = records(detail.items)[0];
            if (typeof chunk?.text !== "string") break;

            text = text.slice(0, offset) + chunk.text;
            const next = chunk.nextTextOffset;
            if (typeof next !== "number" || next <= offset) break;

            offset = next;
          }
          const output = parseObject(text)?.output;
          const message = sentMessage(output);
          if (message !== undefined) updates.push(message);
        }
        if (!items.some((item) => updatedSince(item) || inSettledRun(item))) break;

        const earlier = data.earlierPosition;
        if (typeof earlier !== "number" || (beforePosition !== undefined && earlier >= beforePosition)) break;

        beforePosition = earlier;
      }
    } catch (error) {
      if (!(error instanceof T3ToolError)) throw error;
    }

    return updates.reverse();
  }

  private log(level: "debug" | "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void {
    if (this.logging) logEvent(this.logging, level, event, fields);
  }
}

function inboxEventPosition(saved: T3InboxCursor | undefined): T3RecentEventPosition | undefined {
  const key = saved?.reportedKeys.find((entry) => entry.startsWith(INBOX_EVENT_POSITION_PREFIX));

  return key ? parseInboxEventPosition(key.slice(INBOX_EVENT_POSITION_PREFIX.length)) : undefined;
}

function formatInboxEventPosition(position: T3RecentEventPosition): string {
  return `${position.ingestedAtMs}:${position.rowId}`;
}

function parseInboxEventPosition(cursor: string): T3RecentEventPosition | undefined {
  const match = /^(\d+):(\d+)$/.exec(cursor);
  if (!match) return undefined;

  const ingestedAtMs = Number(match[1]);
  const rowId = Number(match[2]);

  return Number.isSafeInteger(ingestedAtMs) && Number.isSafeInteger(rowId) && rowId > 0
    ? { ingestedAtMs, rowId }
    : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseObject(text: string): Args | undefined {
  const value = parseJson(text);

  return isRecord(value) ? value : undefined;
}

function sentMessage(output: unknown): string | undefined {
  const result = typeof output === "string" ? parseJson(output) : output;
  if (isRecord(result)) {
    if (result.isError === true || result.is_error === true || result.error != null) return undefined;

    const data = isRecord(result.structuredContent) ? result.structuredContent : result;
    if (nonEmptyString(data.sentMessage)) return data.sentMessage;
  }

  for (const block of records(isRecord(result) ? result.content : result)) {
    const text =
      block.type === "text" && typeof block.text === "string" ? parseObject(block.text)?.sentMessage : undefined;
    if (nonEmptyString(text)) return text;
  }

  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Shared instance and registration
// ---------------------------------------------------------------------------------------------

const sharedBridges = new Map<string, T3Bridge>();

/** Process-wide bridge per T3 settings and state directory; undefined unless `t3.enabled`. */
export function sharedT3Bridge(config: ServerConfig): T3Bridge | undefined {
  const t3 = config.t3;
  if (!t3?.enabled) return undefined;

  const key = JSON.stringify([t3.cliPath, t3.runtimeFile, t3.url ?? null, resolve(config.stateDir)]);
  let bridge = sharedBridges.get(key);
  if (!bridge) {
    bridge = new T3Bridge({
      config: t3,
      label: t3SessionLabel(config.stateDir),
      secretNames: config.secretNames,
      logging: config.logging,
    });
    sharedBridges.set(key, bridge);
  }

  return bridge;
}

/** Closes the connection of every process-wide bridge; each reconnects lazily on its next call. */
export async function closeSharedT3Bridges(): Promise<void> {
  await Promise.all([...sharedBridges.values()].map((bridge) => bridge.close().catch(() => undefined)));
}

export async function registerT3Tools(
  server: McpServer,
  bridge: T3Bridge,
  annotationProfile: AnnotationProfile,
): Promise<void> {
  const definitions = await bridge.toolDefinitions();
  for (const definition of definitions) {
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: inputSchemaToZod(definition.inputSchema),
        // Write tools start agents or change thread state, so their base hints follow T3's own
        // (destructive, open-world); the trusted-owner profile relaxes them like DevSpace's exec tools.
        annotations: toolAnnotationsForProfile(annotationProfile, {
          readOnlyHint: definition.readOnly,
          destructiveHint: !definition.readOnly,
          openWorldHint: !definition.readOnly,
        }),
        _meta: {},
      },
      async (input, ctx) => {
        const principalKey = principalFromAuth(ctx.http?.authInfo)?.key;
        const result = await bridge.call(definition.name, isRecord(input) ? input : {}, ctx.mcpReq.signal, {
          principalKey,
        });
        if (result.content.length > 0) return result;

        const text = result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : "";

        return { ...result, content: [{ type: "text", text }] };
      },
    );
  }
}

/**
 * JSON Schema to Zod for registration, self-contained so T3's schemas convert faithfully:
 * `{}` accepts any value (such as `modelSelection.model`), and `type: "null"`, type arrays,
 * `enum`, `const`, `anyOf`/`oneOf`/`allOf`, arrays, and objects with `required` and
 * `additionalProperties` are handled here. The top level is always an object.
 */
function inputSchemaToZod(schema: Record<string, unknown>): z.ZodTypeAny {
  return described(objectToZod(schema), schema);
}

function toZod(schema: unknown): z.ZodTypeAny {
  if (schema === false) return z.never();
  if (!isRecord(schema)) return z.unknown();

  // JSON Schema keywords combine with AND: the schema's own type, then each composite.
  const parts: z.ZodTypeAny[] = [];
  const base = baseToZod(schema);
  if (base) parts.push(base);
  for (const key of ["anyOf", "oneOf"] as const) {
    const options = schema[key];
    if (Array.isArray(options) && options.length > 0) parts.push(unionOf(options.map(toZod)));
  }
  if (Array.isArray(schema.allOf)) parts.push(...schema.allOf.map(toZod));
  const combined = parts.reduce<z.ZodTypeAny | undefined>(
    (all, part) => (all ? z.intersection(all, part) : part),
    undefined,
  );

  return described(combined ?? z.unknown(), schema);
}

/** The constraint from `const`, `enum`, `type`, `properties`, or `items`; undefined when there is none. */
function baseToZod(schema: Record<string, unknown>): z.ZodTypeAny | undefined {
  if ("const" in schema) return literalOf(schema.const);
  if (Array.isArray(schema.enum)) {
    const values = schema.enum;
    if (values.length > 0 && values.every((value): value is string => typeof value === "string")) {
      return z.enum(values as [string, ...string[]]);
    }

    return unionOf(values.map(literalOf));
  }
  if (Array.isArray(schema.type)) {
    return unionOf(
      schema.type.filter((type): type is string => typeof type === "string").map((type) => typedToZod(schema, type)),
    );
  }
  if (typeof schema.type === "string") return typedToZod(schema, schema.type);
  if (isRecord(schema.properties) || schema.additionalProperties !== undefined) return objectToZod(schema);
  if (schema.items !== undefined) return typedToZod(schema, "array");

  return undefined;
}

function typedToZod(schema: Record<string, unknown>, type: string): z.ZodTypeAny {
  switch (type) {
    case "null":
      return z.null();
    case "boolean":
      return z.boolean();
    case "string": {
      let text = z.string();
      if (typeof schema.minLength === "number") text = text.min(schema.minLength);
      if (typeof schema.maxLength === "number") text = text.max(schema.maxLength);
      if (typeof schema.pattern === "string") {
        try {
          text = text.regex(new RegExp(schema.pattern));
        } catch {
          // an unsupported pattern is not enforced here; T3 validates it
        }
      }

      return text;
    }
    case "number":
    case "integer": {
      let number = type === "integer" ? z.number().int() : z.number();
      if (typeof schema.minimum === "number") number = number.min(schema.minimum);
      if (typeof schema.maximum === "number") number = number.max(schema.maximum);
      if (typeof schema.exclusiveMinimum === "number") number = number.gt(schema.exclusiveMinimum);
      if (typeof schema.exclusiveMaximum === "number") number = number.lt(schema.exclusiveMaximum);

      return number;
    }
    case "array": {
      let array = z.array(toZod(schema.items ?? {}));
      if (typeof schema.minItems === "number") array = array.min(schema.minItems);
      if (typeof schema.maxItems === "number") array = array.max(schema.maxItems);

      return array;
    }
    case "object":
      return objectToZod(schema);
    default:
      return z.unknown();
  }
}

function objectToZod(schema: Record<string, unknown>): z.ZodTypeAny {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === "string") : [],
  );
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, property] of Object.entries(properties)) {
    const field = toZod(property);
    shape[key] = required.has(key) ? field : field.optional();
  }
  const extra = schema.additionalProperties;
  if (extra === false) return z.object(shape);
  if (isRecord(extra)) return z.object(shape).catchall(toZod(extra));

  return z.looseObject(shape);
}

function literalOf(value: unknown): z.ZodTypeAny {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return z.literal(value);
  }

  // Object and array constants match by JSON equality.
  const expected = JSON.stringify(value);

  return z.unknown().refine((input) => JSON.stringify(input) === expected);
}

function unionOf(options: z.ZodTypeAny[]): z.ZodTypeAny {
  if (options.length === 0) return z.never();
  if (options.length === 1) return options[0]!;

  return z.union(options as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
}

function described(type: z.ZodTypeAny, schema: unknown): z.ZodTypeAny {
  return isRecord(schema) && typeof schema.description === "string" ? type.describe(schema.description) : type;
}

// ---------------------------------------------------------------------------------------------
// Shaping helpers
// ---------------------------------------------------------------------------------------------

function shapeArguments(name: string, input: Args): Args | string {
  const args: Args = { ...input };
  // `T3Bridge.call` rejects a call that names an environment; this drops an explicit null.
  delete args.environmentId;
  if (THREAD_REQUIRED_TOOLS.has(name) && !nonEmptyString(args.threadId)) return missingThreadMessage();

  switch (name) {
    case "t3_thread_launch":
      // T3 sets both itself: `delegatedFrom` for a linked machine's delegated task, `workflowRun`
      // for a workflow run's agent step (which names that run's environment).
      for (const field of LAUNCH_HIDDEN_FIELDS) delete args[field];
      args.runtimeMode = "full-access";
      break;
    case "t3_thread_list":
      if (!nonEmptyString(args.projectId)) {
        delete args.projectId;
        args.allProjects = true;
      }
      args.includeSubagents ??= false;
      if (args.settled === "all" || (args.archived === true && args.settled == null)) delete args.settled;
      else args.settled ??= false;
      args.limit ??= 10;
      break;
    case "t3_thread_search":
      args.limit ??= 8;
      break;
    case "t3_project_list":
      args.limit ??= 50;
      break;
    case "t3_worktree_list":
      args.limit ??= WORKTREE_LIST_DEFAULT_LIMIT;
      break;
    case "t3_environment_links":
      // It takes no arguments.
      return {};
    case "t3_thread_wait": {
      const requested =
        typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) ? args.timeoutMs : WAIT_DEFAULT_MS;
      args.timeoutMs = Math.max(0, Math.min(requested, WAIT_MAX_MS));
      break;
    }
    case "t3_project_create": {
      const picked = pick(args, PROJECT_CREATE_FIELDS);
      // T3 makes the folder of a project started from its title, and refuses any other field there.
      if (picked.workspaceRoot === undefined) return pick(picked, ["title"]);

      const root = absolutePath(picked.workspaceRoot, "workspaceRoot");
      if (root.error) return root.error;

      picked.workspaceRoot = root.path;
      picked.createWorkspaceRootIfMissing ??= true;

      return picked;
    }
    case "t3_project_clone": {
      const destination = absolutePath(args.destinationPath, "destinationPath");
      if (destination.error) return destination.error;

      args.destinationPath = destination.path;
      break;
    }
    case "t3_project_update":
      return pick(args, PROJECT_UPDATE_FIELDS);
    case "schedule_task": {
      const schedule = args.schedule;
      if (schedule !== undefined) {
        if (!isRecord(schedule))
          return 'schedule must be an object, such as { type: "once", runAt: "2026-12-01T09:00:00Z" }.';
        if (schedule.type === "webhook")
          return "Webhook triggers are not available through DevSpace; set them up in the T3 Code app.";

        args.schedule = omit(schedule, WEBHOOK_SCHEDULE_FIELDS);
      }
      delete args.bindToCurrentThread;
      delete args.sendMode;
      if (!nonEmptyString(args.scheduledTaskId)) {
        // Never bind a new task to the caller. `clientRequestId` makes creation idempotent.
        // Updates change only the given fields, so an existing task keeps its thread binding.
        args.bindToCurrentThread = false;
        if (!nonEmptyString(args.clientRequestId)) args.clientRequestId = randomUUID();
      }
      break;
    }
  }
  if (CLIENT_REQUEST_ID_TOOLS.has(name) && !nonEmptyString(args.clientRequestId)) args.clientRequestId = randomUUID();

  return args;
}

function pick(args: Args, fields: readonly string[]): Args {
  const picked: Args = {};
  for (const key of fields) if (args[key] !== undefined) picked[key] = args[key];

  return picked;
}

function omit(record: Args, fields: readonly string[]): Args {
  const copy = { ...record };
  for (const key of fields) delete copy[key];

  return copy;
}

/**
 * Whether a forwarded call may be retried once after its request was sent. `clientRequestId`
 * counts only for tools whose T3 schema accepts it; T3 ignores it elsewhere.
 */
function retrySafe(tool: string, args: Args): boolean {
  if (IDEMPOTENT_READ_TOOLS.has(tool)) return true;
  if ((CLIENT_REQUEST_ID_TOOLS.has(tool) || tool === "schedule_task") && nonEmptyString(args.clientRequestId))
    return true;
  // A context-transfer listing is a read; `fork` and `merge_back` are not repeatable.
  if (tool === "t3_thread_transfer") return args.action === "status";

  // These set fields to given values, so repeating them changes nothing.
  return REPEATABLE_WRITE_TOOLS.has(tool) || (tool === "schedule_task" && nonEmptyString(args.scheduledTaskId));
}

/** An absolute path, with a leading `~` expanded to this user's home folder (T3 runs as the same user). */
function absolutePath(
  value: unknown,
  field: string,
): { path: string; error?: undefined } | { path?: undefined; error: string } {
  if (!nonEmptyString(value)) return { error: `${field} is required and must be an absolute path.` };

  const text = value.trim();
  if (text === "~") return { path: homedir() };
  if (text.startsWith("~/")) return { path: join(homedir(), text.slice(2)) };
  if (isAbsolute(text)) return { path: text };

  return { error: `${field} must be an absolute path (or start with ~/), not "${text}".` };
}

/** Providers and their models, with availability constraints, without the in-thread delegation details. */
function compactCapabilities(data: Args): Args {
  const nonEmpty = (value: unknown): unknown[] | undefined =>
    Array.isArray(value) && value.length > 0 ? value : undefined;
  const providers = records(data.providers).map((provider) =>
    definedOnly({
      providerInstanceId: provider.providerInstanceId,
      displayName: provider.displayName,
      models: records(provider.models).map((model) => {
        const options = records(model.options).map((option) =>
          definedOnly({ id: option.id, values: option.values, default: option.default }),
        );

        return definedOnly({ id: model.id, label: model.label, options: nonEmpty(options) });
      }),
      // Why a provider cannot run now, such as "Provider instance is disabled."
      constraints: nonEmpty(provider.constraints),
    }),
  );

  return { providers };
}

/** The object without its undefined fields, so `structuredContent` and its JSON text agree. */
function definedOnly(value: Args): Args {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
}

/** T3's failure with its advice to pass `environmentId` replaced by what an outside caller can do. */
function withLocalThreadHint(result: CallToolResult): CallToolResult {
  if (!result.isError) return result;

  let changed = false;
  const content = result.content.map((block) => {
    if (block.type !== "text") return block;

    const text = block.text.replace(T3_OTHER_ENVIRONMENT_HINT, LOCAL_THREAD_HINT);
    changed ||= text !== block.text;

    return { ...block, text };
  });

  return changed ? { ...result, content } : result;
}

/**
 * The `host/owner/name` key of the repository a watch names, lower-cased; undefined when its `url`
 * is not a plain pull-request URL, or when it has neither a `url` nor a `repository`. `defaultKey`
 * supplies the host when `repository` comes without one, as T3 takes it from the thread's project.
 */
function watchedRepository(args: Args, defaultKey: string): string | undefined {
  if (nonEmptyString(args.url)) {
    const raw = args.url.trim();
    const url = URL.parse(raw);
    // T3 parses the URL itself, so it must be one both parsers read the same way: no credentials,
    // query, fragment, encoded separator, or dot segment, and nothing after the pull-request path.
    if (!url || url.protocol !== "https:" || /%2f|%5c|\\/i.test(raw)) return undefined;
    if (raw.toLowerCase() !== `https://${url.host}${url.pathname}`.toLowerCase()) return undefined;

    const segments = url.pathname.split("/");
    // The first split that leaves a pull-request path, so GitLab's `/-/merge_requests/1` is taken whole.
    for (let split = 2; split < segments.length; split++) {
      if (PULL_REQUEST_PATH.test(`/${segments.slice(split).join("/")}`))
        return `${url.host}${segments.slice(0, split).join("/")}`.toLowerCase();
    }

    return undefined;
  }
  if (!nonEmptyString(args.repository)) return undefined;

  const host = nonEmptyString(args.host) ? args.host.trim() : defaultKey.slice(0, defaultKey.indexOf("/"));

  return `${host}/${args.repository.trim()}`.toLowerCase();
}

/**
 * Only the thread, one way of naming the pull request (so T3 cannot read a second target), and
 * `until`.
 */
function watchArguments(args: Args): Args {
  return pick(
    args,
    nonEmptyString(args.url) ? ["threadId", "url", "until"] : ["threadId", "repository", "number", "host", "until"],
  );
}

/**
 * A project record whose git remote URLs carry no credential. T3 stores `git remote -v` output as
 * `repositoryIdentity…remoteUrl`, so a remote such as `https://user:token@host/o/r.git` would
 * otherwise reach the caller. The user of an `ssh://git@host` URL is not a secret and is kept.
 */
function withoutRemoteCredentials(project: Args): Args {
  const scrub = (value: unknown, key?: string): unknown => {
    // T3's key for a remote it cannot parse is the remote URL itself.
    if (typeof value === "string")
      return key === "remoteUrl" || key === "canonicalKey" ? urlWithoutCredentials(value) : value;
    if (Array.isArray(value)) return value.map((entry) => scrub(entry));
    if (!isRecord(value)) return value;

    return Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, scrub(entry, field)]));
  };

  return { ...project, repositoryIdentity: scrub(project.repositoryIdentity) };
}

function urlWithoutCredentials(value: string): string {
  const url = URL.parse(value);
  // Git accepts remote URLs this parser rejects; with a scheme, drop everything before the last
  // `@` of the authority. An scp-like `git@host:path` has no scheme and carries no secret.
  if (!url) return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
  if (!url.username && !url.password) return value;

  const web = url.protocol === "http:" || url.protocol === "https:";
  if (!web && !url.password) return value;

  // Over HTTP a token is often given as the user name; elsewhere only the password is a secret.
  if (web) url.username = "";
  url.password = "";

  return url.href;
}

/**
 * Removes `next`, T3's instruction to the agent inside the calling thread: for a subagent thread
 * after a link ("End your reply with: PR …"), and after a watch of a pull request that already
 * merged or closed ("… Report that and end your turn."). A caller outside a thread has no turn.
 */
function withoutNext(result: CallToolResult): CallToolResult {
  const data = result.isError ? {} : resultRecord(result);

  return "next" in data ? jsonResult(omit(data, ["next"])) : result;
}

/** Removes the webhook URL (it carries its access token) and signing details from scheduled-task results. */
function withoutWebhookSecrets(result: CallToolResult): CallToolResult {
  if (result.isError) return result;

  const data = resultRecord(result);
  const scrub = (task: Args): Args => omit(task, WEBHOOK_RESULT_FIELDS);

  return jsonResult(Array.isArray(data.tasks) ? { ...data, tasks: records(data.tasks).map(scrub) } : scrub(data));
}

function trimSchema(name: string, schema: Record<string, unknown>): Record<string, unknown> {
  const trimmed: Record<string, unknown> = structuredClone(schema);
  trimmed.type = "object";
  const properties: Record<string, unknown> = isRecord(trimmed.properties) ? { ...trimmed.properties } : {};
  delete properties.environmentId;
  // A closed top-level schema would make the MCP layer strip an `environmentId` before the bridge
  // can reject it. T3 closes only `t3_environment_links`, for which `shapeArguments` forwards
  // nothing; another tool's unknown arguments reach T3, as they do for every open schema.
  if (trimmed.additionalProperties === false) delete trimmed.additionalProperties;
  switch (name) {
    case "t3_thread_list":
      if (isRecord(properties.settled)) {
        properties.settled = {
          anyOf: [{ type: "boolean" }, { type: "string", const: "all" }],
          description: THREAD_LIST_SETTLED_DESCRIPTION,
        };
      }
      break;
    case "t3_thread_launch":
      for (const field of LAUNCH_HIDDEN_FIELDS) delete properties[field];
      break;
    case "t3_project_create":
    case "t3_project_update": {
      const fields: readonly string[] = name === "t3_project_create" ? PROJECT_CREATE_FIELDS : PROJECT_UPDATE_FIELDS;
      for (const key of Object.keys(properties)) if (!fields.includes(key)) delete properties[key];
      break;
    }
    case "watch_pull_request":
      // T3's "Default: branch PR." does not hold here: the bridge refuses a watch that names none.
      if (isRecord(properties.number)) properties.number = omit(properties.number, ["description"]);
      if (isRecord(properties.until)) properties.until = { ...properties.until, description: WATCH_UNTIL_DESCRIPTION };
      break;
    case "t3_thread_wait":
      // T3 states its own default and cap; the bridge clamps to shorter ones.
      if (isRecord(properties.timeoutMs)) {
        properties.timeoutMs = { ...properties.timeoutMs, description: WAIT_TIMEOUT_DESCRIPTION };
      }
      break;
    case "schedule_task": {
      // `trimmed` is a deep copy, so the nested schedule schema is edited in place.
      delete properties.bindToCurrentThread;
      delete properties.sendMode;
      const schedule = properties.schedule;
      if (isRecord(schedule)) {
        schedule.description = SCHEDULE_DESCRIPTION;
        const fields = isRecord(schedule.properties) ? schedule.properties : {};
        for (const key of WEBHOOK_SCHEDULE_FIELDS) delete fields[key];
        if (isRecord(fields.type) && Array.isArray(fields.type.enum)) {
          fields.type.enum = fields.type.enum.filter((value) => value !== "webhook");
        }
      }
      break;
    }
  }
  if (name === "t3_thread_launch" || name === "t3_thread_configure") {
    const selection = properties.modelSelection;
    if (
      isRecord(selection) &&
      isRecord(selection.properties) &&
      isRecord(selection.properties.options) &&
      selection.properties.options.type === "object"
    ) {
      // T3 advertises a map but also accepts the array it returns from launch and configure.
      selection.properties.options = {
        anyOf: [
          selection.properties.options,
          {
            type: "array",
            items: {
              type: "object",
              properties: { id: { type: "string" }, value: { type: ["string", "boolean"] } },
              required: ["id", "value"],
            },
          },
          { type: "null" },
        ],
      };
    }
  }
  let required = Array.isArray(trimmed.required)
    ? trimmed.required.filter((key): key is string => typeof key === "string" && key in properties)
    : [];
  if (THREAD_REQUIRED_TOOLS.has(name)) {
    properties.threadId ??= { type: "string" };
    if (!required.includes("threadId")) required = [...required, "threadId"];
  }
  trimmed.properties = properties;
  if (required.length > 0) trimmed.required = required;
  else delete trimmed.required;

  return trimmed;
}

function describeTool(name: string, liveDescription: string | undefined): string {
  const spec = TOOL_SPECS[name]!;
  const body =
    liveDescription && !spec.ownDescription ? rewriteT3Description(name, liveDescription).text : spec.summary;

  return `${spec.note ? `${body} ${spec.note}` : body}\n${T3_GUIDANCE}`;
}

/**
 * T3's description of `name` adapted for a caller outside a thread, and the `from` text of every
 * rewrite that did not match (T3 reworded it; update `DESCRIPTION_RULES`).
 */
export function rewriteT3Description(name: string, description: string): { text: string; unmatched: string[] } {
  const rule = DESCRIPTION_RULES[name];
  const unmatched: string[] = [];
  let text = description.replace(/\s*Omit `threadId` for this thread\.?/g, "");
  for (const [from, to] of rule?.rewrites ?? []) {
    if (text.includes(from)) text = text.replace(from, to);
    else unmatched.push(from);
  }
  const kept = text
    .split(/(?<=[.!?])\s+/)
    .filter(
      (sentence) => sentence.trim() !== "" && !DESCRIPTION_DROP.test(sentence) && rule?.drop?.test(sentence) !== true,
    );

  return { text: kept.join(" ").trim(), unmatched };
}

function readOnlySubagent(thread: Args): Args {
  if (thread.readOnly !== true) return {};

  return {
    readOnly: true,
    ...(nonEmptyString(thread.parentThreadId) ? { parentThreadId: thread.parentThreadId } : {}),
  };
}

/** Where a thread that moved to another machine goes on. T3 sets it only on the copy left behind. */
function movedTo(thread: Args): Args {
  return isRecord(thread.movedTo) ? { movedTo: pick(thread.movedTo, ["environmentId", "label", "threadId"]) } : {};
}

function compactItem(item: Args): Record<string, unknown> {
  return {
    position: item.position,
    itemId: item.itemId,
    type: item.type,
    createdBy: item.createdBy,
    text: item.text ?? null,
    textTruncated: item.textTruncated === true,
    nextTextOffset: item.nextTextOffset ?? null,
    updatedAt: item.updatedAt,
  };
}

/** T3's `note` on reading the rest of cut-off items, kept only when a returned item is cut off. */
function truncationNote(items: Array<Record<string, unknown>>, note: unknown): { note?: string } {
  return typeof note === "string" && items.some((item) => item.textTruncated === true) ? { note } : {};
}

function rememberProject(titles: Map<string, string>, row: Args): void {
  const id = row.id ?? row.projectId;
  if (typeof id === "string" && typeof row.title === "string") titles.set(id, row.title);
}

function missingThreadMessage(): string {
  return "threadId is required. Find the thread with t3_thread_search or t3_thread_list.";
}

function sentFailureMessage(tool: string): string {
  return `T3 Code connection failed during ${tool}; it may or may not have run.`;
}

// ---------------------------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------------------------

function jsonResult(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function errorResult(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function resultRecord(result: CallToolResult): Args {
  if (isRecord(result.structuredContent)) return result.structuredContent;

  for (const block of result.content ?? []) {
    if (block.type !== "text") continue;

    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // not JSON
    }
  }

  return {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Args[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Newest `updatedAt` first; rows without a parsable time keep their order. */
function byUpdatedDesc(a: Args, b: Args): number {
  const time = (row: Args): number => (typeof row.updatedAt === "string" ? Date.parse(row.updatedAt) : Number.NaN);

  return time(b) - time(a) || 0;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function httpStatus(error: unknown): number | undefined {
  if (error instanceof SdkHttpError && typeof error.status === "number" && error.status > 0) return error.status;

  return undefined;
}

function errorCodes(error: unknown, depth = 0): string[] {
  if (!error || typeof error !== "object" || depth > 6) return [];

  const codes: string[] = [];
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") codes.push(code);
  codes.push(...errorCodes((error as { cause?: unknown }).cause, depth + 1));
  const nested = (error as { errors?: unknown }).errors;
  if (Array.isArray(nested)) for (const inner of nested) codes.push(...errorCodes(inner, depth + 1));

  return codes;
}

function isUnreachableError(error: unknown): boolean {
  return error instanceof T3UnreachableError || errorCodes(error).some((code) => UNREACHABLE_ERROR_CODES.has(code));
}

async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolveTimer) => (timer = setTimeout(resolveTimer, ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  return results;
}
