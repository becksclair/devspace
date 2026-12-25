/**
 * Fake T3 Code server and CLI for tests (plan 015, "Fake T3").
 *
 * Mirrors the real T3 Code behavior captured in `t3-tools.snapshot.json` and
 * `t3-contract-samples.json`: the headless OAuth flow, the `/mcp` bearer and
 * session failure modes, the Phase 1 orchestration tools, the Phase 2 project,
 * thread-update, capability, and scheduled-task tools, and the `t3 auth` CLI
 * commands DevSpace uses. Project folders, clones, and worktrees are plain
 * directories under `home` (a `.git` directory marks a repository; git never
 * runs). Excluded from the build; tests only.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Server, isInitializeRequest, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { serveApp, type AppAnswer } from "./fake-t3-app.js";
import { FakeT3Events } from "./fake-t3-events.js";

export interface FakeT3Options {
  /** Milliseconds per second of a scripted `time.sleep(n)` turn. Default 20. */
  sleepScaleMs?: number;
  /** Delay before a scripted turn replies. Default 30. */
  completionDelayMs?: number;
  /** Access-token lifetime (`expires_in`). Default 2592000 (30 days), like T3. */
  tokenTtlSeconds?: number;
}

type JsonObject = Record<string, unknown>;

interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
}

interface SnapshotTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
}

type RunStatus =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";
type ThreadStatus = "idle" | RunStatus;
type ItemStatus = "idle" | "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "interrupted";
type CreatedBy = "user" | "agent" | "system";
type CreationSource = "web" | "mobile" | "mcp" | "provider" | "server";

interface ProjectRecord {
  id: string;
  title: string;
  workspaceRoot: string;
  faviconPath: string | null;
  projectIcon: JsonObject | null;
  /**
   * The project's default model as T3 reports it: the one its server settings hold for the
   * project (set in the T3 Code app, which `addProject` stands in for, or by `t3_project_update`).
   * `{instanceId, model}` plus `options` when set; T3 drops `provider`.
   */
  defaultModelSelection: JsonObject | null;
  defaultThreadEnvMode: string | null;
  autoPull: boolean;
  scripts: JsonObject[];
  /** Extra git folders of the project (T3 also lists nested repositories it discovers); none here. */
  trackedFolders: JsonObject[];
  pinnedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Local branches besides `main`, for `t3_worktree_list` in a project that is a repository. */
  branches: string[];
  /** `git remote -v` URL of the primary remote, exactly as T3 stores it (credentials included). */
  remoteUrl: string | null;
  /** The fork's own remote when the primary remote is its upstream. */
  originUrl: string | null;
  /** T3 resolves a project's repository identity when it lists projects; a read before that has none. */
  identityResolved: boolean;
  unparsedRemote: boolean;
}

type PullRequestState = "open" | "closed" | "merged";

type PullRequestChecksState = "passing" | "failing" | "pending";

/** What T3 knows about a pull request once it has read it from its host. */
interface PullRequestFacts {
  state: PullRequestState | null;
  title: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  isDraft: boolean | null;
}

interface PullRequestTarget {
  host: string;
  /** Lower-cased `owner/name`, as T3 stores it. */
  repository: string;
  number: number;
  /** As given by the caller; T3 keeps its casing. */
  url: string;
}

interface PullRequestLink extends PullRequestTarget {
  watchStartedAt: string | null;
  /** Link order, for the listing. */
  linked: number;
}

interface ContextTransferRecord {
  id: string;
  sourceThreadId: string;
  targetThreadId: string;
  status: "pending" | "ready" | "failed" | "superseded";
}

interface EnvironmentLinkRecord {
  environmentId: string;
  label: string;
  status: "reachable" | "unreachable" | "expired";
  access: string;
  expiresAt: string;
  lastError: string | null;
  /** The T3 Code that answers a call with this `environmentId`. */
  peer: FakeT3 | null;
}

/** What `t3_environment_read` reports of a machine, in the units of real T3. */
interface MachineLoad {
  cpuCount: number;
  cpuUsedPercent: number | null;
  memoryAvailableGb: number;
  memoryTotalGb: number;
}

type ScheduledRunStatus = "never" | "running" | "succeeded" | "failed";

interface ScheduledTaskRecord {
  scheduledTaskId: string;
  title: string;
  prompt: string;
  enabled: boolean;
  projectId: string;
  freshSession: boolean;
  /** Stored (normalized) schedule, as `list_scheduled_tasks` returns it. */
  schedule: JsonObject;
  nextRunAt: string | null;
  lastRunStatus: ScheduledRunStatus;
  runCount: number;
  /** Webhook tasks only. */
  webhookUrl: string | null;
  webhookSignature: "none" | "set" | null;
  /** Creation order, for newest-first listing. */
  created: number;
}

interface ItemRecord {
  position: number;
  itemId: string;
  runId: string | null;
  messageId: string | null;
  createdBy: CreatedBy | null;
  creationSource: CreationSource | null;
  type: string;
  status: ItemStatus;
  title: string | null;
  text: string;
  updatedAt: string;
}

interface QuestionRecord {
  requestId: string;
  id: string;
  header: string;
  question: string;
  options: string[];
}

type RunScript =
  | { kind: "reply"; word: string }
  | { kind: "sleep"; durationMs: number; command: string; word: string }
  | { kind: "ask"; question: string; options: string[] }
  | { kind: "static" };

interface RunRecord {
  runId: string;
  ordinal: number;
  status: RunStatus;
  providerInstanceId: string;
  model: string;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  message: string | null;
  messageId: string | null;
  script: RunScript;
  questions: QuestionRecord[];
  approvals: number;
  interruptRequested: boolean;
  commandItem: ItemRecord | null;
  timers: Set<NodeJS.Timeout>;
  /** JSON Schema for a result the turn returns as data (`outputSchema` on launch or send). */
  outputSchema?: JsonObject;
  /** The submitted result; `t3_thread_wait` returns it as `output`. */
  output?: JsonObject;
}

interface ThreadRecord {
  threadId: string;
  projectId: string;
  title: string;
  createdBy: CreatedBy;
  creationSource: CreationSource;
  modelSelection: JsonObject;
  providerInstanceId: string;
  model: string;
  runtimeMode: string;
  interactionMode: string;
  branch: string | null;
  worktreePath: string | null;
  parentThreadId: string | null;
  relationshipToParent: "fork" | "subagent" | null;
  archivedAt: string | null;
  settled: boolean;
  settledAt: string | null;
  snoozedUntil: string | null;
  pinnedAt: string | null;
  unread: boolean;
  /** `{requestId, startedAt}` while a `regenerate_title` is in flight. */
  titleRegeneration: JsonObject | null;
  pullRequests: PullRequestLink[];
  createdAt: string;
  updatedAt: string;
  touched: number;
  runs: RunRecord[];
  /** Run ids waiting behind the active run, in dispatch order. */
  queue: string[];
  items: ItemRecord[];
  nextOrdinal: number;
  /** The thread's move to another machine, as T3's app shows it. */
  handoff: JsonObject | null;
  /** The pull request T3 found for the thread's branch. */
  branchPullRequest: PullRequestTarget | null;
}

interface OAuthClient {
  clientId: string;
  clientName: string | undefined;
  redirectUris: string[];
}

interface PairingRecord {
  id: string;
  credential: string;
  label: string;
  scopes: string[];
  expiresAt: number;
  consumed: boolean;
}

interface AuthorizationCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | undefined;
  scopes: string[];
  label: string;
  expiresAt: number;
  used: boolean;
}

interface AuthSession {
  sessionId: string;
  token: string;
  clientId: string;
  label: string;
  scopes: string[];
  userAgent: string;
  issuedAt: number;
  expiresAt: number;
  lastConnectedAt: string | null;
  revoked: boolean;
}

interface McpSessionEntry {
  transport: NodeStreamableHTTPServerTransport;
  server: Server;
  authSessionId: string;
}

interface CallContext {
  clientId: string;
  signal: AbortSignal;
}

const SERVER_INFO = { name: "T3 Code", version: "0.1.16-nightly.20261210.6030" };
const FULL_ACCESS_SCOPES = ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"];
const SUPPORTED_SCOPES = ["orchestration:read", "orchestration:operate"];
const TOKEN_TTL_SECONDS = 2_592_000;
const AUTHORIZATION_CODE_TTL_MS = 5 * 60_000;
const CREDENTIAL_ERROR_BODY = JSON.stringify({
  error: "invalid_mcp_credential",
  message: "A valid T3 Code MCP credential is required.",
});
const THREAD_READ_TRUNCATED_NOTE =
  "Some items are cut off (`textTruncated`). For the rest, raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset=nextTextOffset`.";
const STALE_SESSION_MESSAGE =
  "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new session";
const NOT_IN_THREAD = "this MCP client is not running inside a T3 thread.";
const OTHER_ENVIRONMENT_HINT =
  " Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";
const peerFailure = (message: string): CallToolResult => failure("environment_unavailable", message);
const LINKS_NOT_LISTED = "Not listed: not linked yet. Call t3_environment_link with a hint from the user's words.";
const PULL_REQUEST_PAGE_SIZE = 50;
const PULL_REQUEST_URL = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/;
const DEFAULT_MODEL_SELECTION = { instanceId: "claudeAgent", model: "claude-haiku-5-5" };
const WEBHOOK_URL_PREFIX = "https://connect.example.invalid/hooks/";
const REGENERATED_TITLE_FALLBACK = "Regenerated title";
const CAPABILITY_FEATURES = {
  appOwnedSubagents: true,
  asyncPolling: true,
  cancellation: true,
  batchThreadCreation: true,
  threadManagement: true,
  incrementalThreadRead: true,
  scheduledTasks: true,
  maxBatchThreads: 20,
};
const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max", "ultrathink"];
const REASONING_VALUES = ["low", "medium", "high", "xhigh", "max", "ultra"];
/** A trimmed copy of a real `orchestrator_capabilities` provider list, with the real keys and options. */
const CAPABILITY_PROVIDERS: JsonObject[] = [
  {
    providerInstanceId: "codex",
    driverKind: "codex",
    displayName: "Codex",
    models: [
      { id: "gpt-6.1-sol", options: [{ id: "reasoningEffort", values: REASONING_VALUES, default: "low" }] },
      { id: "gpt-6-astra", options: [{ id: "reasoningEffort", values: REASONING_VALUES, default: "medium" }] },
    ],
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
  },
  {
    providerInstanceId: "claudeAgent",
    driverKind: "claudeAgent",
    displayName: "Claude",
    models: [
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        options: [
          { id: "effort", values: EFFORT_VALUES, default: "medium" },
          { id: "ultracode", values: [false, true] },
          { id: "fastMode", values: [false, true] },
        ],
        // T3 marks a model the user starred in the T3 app; other models omit the key.
        favorite: true,
      },
      {
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        options: [
          { id: "effort", values: EFFORT_VALUES, default: "high" },
          { id: "ultracode", values: [false, true] },
        ],
      },
      {
        id: "claude-haiku-5-5",
        label: "Claude Haiku 5.5",
        options: [
          { id: "effort", values: EFFORT_VALUES, default: "medium" },
          { id: "ultracode", values: [false, true] },
        ],
      },
    ],
    omittedModels: 9,
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
  },
  {
    providerInstanceId: "cursor",
    driverKind: "cursor",
    displayName: "Cursor",
    models: [],
    canRunChildTask: false,
    canRunCrossProviderChildTask: false,
    constraints: ["Provider instance is disabled."],
  },
  {
    providerInstanceId: "grok",
    driverKind: "grok",
    displayName: "Grok",
    models: [{ id: "grok-build", label: "Grok Build" }],
    runtimeModes: ["approval-required", "auto", "full-access"],
    canRunChildTask: false,
    canRunCrossProviderChildTask: false,
    constraints: ["Provider instance is disabled."],
  },
];
const STEP_MS = 2;
const CLOSE_SETTLE_MS = 25;
const MAX_BODY_BYTES = 1_048_576;
const ACTIVE_RUN_STATUSES = new Set<RunStatus>(["preparing", "starting", "running", "waiting"]);
const STEERABLE_RUN_STATUSES = new Set<RunStatus>(["running", "waiting"]);
const TERMINAL_RUN_STATUSES = new Set<RunStatus>(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const THREAD_STATUSES = new Set<ThreadStatus>([
  "idle",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const SNAPSHOT_PATH = fileURLToPath(new URL("./t3-tools.snapshot.json", import.meta.url));
const CLI_SCRIPT_PATH = fileURLToPath(new URL("./fake-t3-cli.mjs", import.meta.url));

/** A tool-level failure, returned as an `isError` result with T3's failure JSON. */
class ToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A failure T3 returns as plain text, as its pull-request tools do. */
class TextFailure extends Error {}

/** A JSON-RPC error whose wire message carries no extra "MCP error" prefix, like T3's. */
function rpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const nowIso = (): string => new Date().toISOString();
const secret = (bytes = 32): string => randomBytes(bytes).toString("base64url");
const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const optString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const optInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
const slug = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "thread";

function ok(value: JsonObject): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function failure(code: string, message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message }) }],
  };
}

/**
 * Top-level keys keep the fake's established wording; below the top level a base-type mismatch
 * reads like T3's captured `Expected number\n  at ["schedule"]["weekdays"][0]`, with no actual value.
 */
function checkValue(schema: JsonSchema, value: unknown, nested = false): string | undefined {
  const actual = JSON.stringify(value);
  const expected = (type: string) => (nested ? `Expected ${type}` : `Expected ${type}, actual ${actual}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `Expected ${schema.enum.map((option) => JSON.stringify(option)).join(" | ")}, actual ${actual}`;
  }

  switch (schema.type) {
    case "string":
      return typeof value === "string" ? undefined : expected("string");
    case "boolean":
      return typeof value === "boolean" ? undefined : expected("boolean");
    case "object":
      return isRecord(value) ? undefined : expected("object");
    case "array":
      return Array.isArray(value) ? undefined : expected("array");
    case "number":
    case "integer": {
      if (nested && (typeof value !== "number" || !Number.isFinite(value))) return expected("number");
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (schema.type === "integer" && !Number.isInteger(value))
      ) {
        return `Expected ${schema.type === "integer" ? "an integer" : "a number"}, actual ${actual}`;
      }
      if (schema.minimum !== undefined && value < schema.minimum) {
        return `Expected a number greater than or equal to ${schema.minimum}, actual ${actual}`;
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        return `Expected a number less than or equal to ${schema.maximum}, actual ${actual}`;
      }

      return undefined;
    }
    default:
      return undefined;
  }
}

/** Required keys, types, and enums of one object level, recursing into nested objects and array items. */
function checkObject(schema: JsonSchema, value: JsonObject, path: string): string | undefined {
  for (const key of schema.required ?? []) {
    if (value[key] === undefined) return `Missing key\n  at ${path}["${key}"]`;
  }
  for (const [key, child] of Object.entries(value)) {
    const childSchema = schema.properties?.[key];
    if (!childSchema || child === undefined || (child === null && !schema.required?.includes(key))) continue;

    const problem = checkTree(childSchema, child, `${path}["${key}"]`, path !== "");
    if (problem) return problem;
  }

  return undefined;
}

function checkTree(schema: JsonSchema, value: unknown, path: string, nested: boolean): string | undefined {
  const problem = checkValue(schema, value, nested);
  if (problem) return `${problem}\n  at ${path}`;
  if (schema.type === "object" && isRecord(value)) return checkObject(schema, value, path);

  if (schema.type === "array" && Array.isArray(value) && schema.items) {
    for (const [index, item] of value.entries()) {
      const itemProblem = checkTree(schema.items, item, `${path}[${index}]`, true);
      if (itemProblem) return itemProblem;
    }
  }

  return undefined;
}

/**
 * Mirrors T3's argument decoding: required keys, types, and enums, recursively through nested
 * objects and array items. Unknown keys are ignored, and `null` on an optional key is accepted.
 * `anyOf` is not checked, so `t3_queue`'s nullable `beforeRunId` takes any value here; DevSpace's
 * own schema refuses a wrong type before a call reaches T3.
 */
function validateArguments(tool: SnapshotTool, args: JsonObject): string | undefined {
  const selection = args.modelSelection;
  // The raw T3 schema advertises a map but the launch and configure handlers also accept pairs.
  if (
    (tool.name === "t3_thread_launch" || tool.name === "t3_thread_configure") &&
    isRecord(selection) &&
    Array.isArray(selection.options)
  ) {
    const invalid = selection.options.findIndex((entry) => !isModelOptionPair(entry));
    if (invalid >= 0) return `Expected a model option pair\n  at ["modelSelection"]["options"][${invalid}]`;

    return checkObject(tool.inputSchema, { ...args, modelSelection: { ...selection, options: undefined } }, "");
  }

  return checkObject(tool.inputSchema, args, "");
}

function isModelOptionPair(entry: unknown): entry is { id: string; value: string | boolean } {
  return (
    isRecord(entry) &&
    typeof entry.id === "string" &&
    entry.id.trim().length > 0 &&
    (typeof entry.value === "boolean" || (typeof entry.value === "string" && entry.value.trim().length > 0))
  );
}

/** T3 returns model options as pairs and omits absent or cleared options. */
function normalizedThreadOptions(options: unknown): JsonObject {
  const entries = Array.isArray(options)
    ? options
    : isRecord(options)
      ? Object.entries(options).map(([id, value]) => ({ id, value }))
      : undefined;
  if (!entries) return {};

  return {
    options: entries.filter(isModelOptionPair).map(({ id, value }) => ({
      id: id.trim(),
      value: typeof value === "string" ? value.trim() : value,
    })),
  };
}

function invalidParams(tool: string, problem: string): Error {
  return rpcError(ProtocolErrorCode.InvalidParams, `Invalid parameters for tool '${tool}': ${problem}`);
}

/**
 * T3 requires a string `instanceId` in `defaultModelSelection` even though the published schema
 * leaves it untyped; the stored selection keeps `instanceId`, `model`, and `options` only.
 */
function storedModelSelection(tool: string, value: unknown): JsonObject | null | undefined {
  if (value === undefined || value === null) return value;

  const selection = value as JsonObject;
  if (typeof selection.instanceId !== "string") {
    throw invalidParams(tool, `Expected string\n  at ["defaultModelSelection"]["instanceId"]`);
  }

  return {
    instanceId: selection.instanceId,
    model: String(selection.model),
    ...(selection.options !== undefined ? { options: structuredClone(selection.options) } : {}),
  };
}

/** The next UTC `HH:MM` on an allowed weekday (every day when `weekdays` is absent or empty). */
function nextFixedTime(timeOfDay: string, weekdays: unknown): string | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  if (!match) return null;

  const allowed = Array.isArray(weekdays) && weekdays.length > 0 ? new Set(weekdays) : undefined;
  const now = Date.now();
  for (let day = 0; day <= 7; day++) {
    const candidate = new Date(now);
    candidate.setUTCDate(candidate.getUTCDate() + day);
    candidate.setUTCHours(Number(match[1]), Number(match[2]), 0, 0);
    if (candidate.getTime() > now && (!allowed || allowed.has(candidate.getUTCDay()))) return candidate.toISOString();
  }

  return null;
}

/** The stored form of a `schedule_task` schedule; webhook tasks never keep a signing secret. */
function normalizeSchedule(schedule: JsonObject): JsonObject {
  switch (schedule.type) {
    case "interval":
      if (typeof schedule.everyMs !== "number")
        throw new ToolFailure("invalid_request", "An interval schedule needs everyMs.");

      return { type: "interval", everyMs: schedule.everyMs };
    case "fixed_time":
      if (typeof schedule.timeOfDay !== "string")
        throw new ToolFailure("invalid_request", "A fixed_time schedule needs timeOfDay.");

      return {
        type: "fixed_time",
        timeOfDay: schedule.timeOfDay,
        ...(schedule.weekdays !== undefined ? { weekdays: structuredClone(schedule.weekdays) } : {}),
      };
    case "once":
      if (typeof schedule.runAt !== "string" || Number.isNaN(Date.parse(schedule.runAt))) {
        throw new ToolFailure("invalid_request", "A once schedule needs an ISO-8601 runAt.");
      }

      return { type: "once", runAt: schedule.runAt };
    default: {
      const signature = isRecord(schedule.signature)
        ? {
            header: schedule.signature.header,
            encoding: schedule.signature.encoding,
            prefix: schedule.signature.prefix,
          }
        : null;

      return {
        type: "webhook",
        signature,
        maxDeliveryAgeMinutes:
          typeof schedule.maxDeliveryAgeMinutes === "number" ? schedule.maxDeliveryAgeMinutes : null,
        ...(isRecord(schedule.dedupe) ? { dedupe: structuredClone(schedule.dedupe) } : {}),
        ...(Array.isArray(schedule.filters) ? { filters: structuredClone(schedule.filters) } : {}),
      };
    }
  }
}

function nextRunAt(task: Pick<ScheduledTaskRecord, "enabled" | "schedule">): string | null {
  if (!task.enabled) return null;

  const schedule = task.schedule;
  switch (schedule.type) {
    case "interval":
      return new Date(Date.now() + Number(schedule.everyMs)).toISOString();
    case "fixed_time":
      return nextFixedTime(String(schedule.timeOfDay), schedule.weekdays);
    case "once":
      return String(schedule.runAt);
    default:
      return null;
  }
}

/** Is `path` missing, or an empty directory? */
function isEmptyOrMissing(path: string): boolean {
  if (!existsSync(path)) return true;

  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** Scripted agent behavior, keyed off the same prompts the live suite uses. */
function scriptFor(message: string, sleepScaleMs: number): RunScript {
  const ask = /ask me exactly one question, '([^']*)', with exactly two options: '([^']*)' and '([^']*)'/i.exec(
    message,
  );
  if (ask) return { kind: "ask", question: ask[1], options: [ask[2], ask[3]] };

  const word = /reply with exactly\s+['"`]?([^\s'"`.,;!?]+)/i.exec(message)?.[1] ?? "OK";
  const sleep = /python3 -c 'import time; time\.sleep\((\d+(?:\.\d+)?)\)'/.exec(message);
  if (sleep) return { kind: "sleep", durationMs: Number(sleep[1]) * sleepScaleMs, command: sleep[0], word };

  return { kind: "reply", word };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body too large");

    chunks.push(buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** The `owner/name` of a git remote URL. */
function ownerAndName(url: string): string {
  return url
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .slice(-2)
    .join("/");
}

/**
 * T3's identity of a GitHub checkout: the remote URL is stored as `git remote -v` prints it and
 * the key is lower-cased. With `originUrl` the primary remote is the upstream of a fork.
 */
function repositoryIdentity(remoteUrl: string, rootPath: string, originUrl: string | null = null): JsonObject {
  const [owner = "owner", name = "repository"] = ownerAndName(remoteUrl).split("/");

  return {
    canonicalKey: `github.com/${owner}/${name}`.toLowerCase(),
    locator: { source: "git-remote", remoteName: originUrl === null ? "origin" : "upstream", remoteUrl },
    rootPath,
    displayName: `${owner}/${name}`,
    provider: "github",
    owner,
    name,
    ...(originUrl === null
      ? {}
      : {
          origin: {
            canonicalKey: `github.com/${ownerAndName(originUrl)}`.toLowerCase(),
            remoteUrl: originUrl,
            displayName: ownerAndName(originUrl),
          },
        }),
  };
}

function parsePullRequestUrl(url: string): PullRequestTarget | undefined {
  const match = PULL_REQUEST_URL.exec(url.trim());
  if (!match) return undefined;

  return {
    host: match[1]!.toLowerCase(),
    repository: match[2]!.toLowerCase(),
    number: Number(match[3]),
    url: url.trim(),
  };
}

function pullRequestKey(target: Pick<PullRequestTarget, "host" | "repository" | "number">): string {
  return `${target.host}/${target.repository}#${target.number}`;
}

function numbersByRepository(targets: PullRequestTarget[]): JsonObject[] {
  const groups = new Map<string, { host: string; repository: string; numbers: number[] }>();
  for (const target of targets) {
    const key = `${target.host}/${target.repository}`;
    const group = groups.get(key) ?? { host: target.host, repository: target.repository, numbers: [] };
    group.numbers.push(target.number);
    groups.set(key, group);
  }

  return [...groups.values()];
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function listen(server: HttpServer, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function isActive(run: RunRecord): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status);
}

function activeRun(thread: ThreadRecord): RunRecord | undefined {
  return thread.runs.find(isActive);
}

/** The newest run that is not waiting in the queue behind another run. */
function latestRun(thread: ThreadRecord): RunRecord | undefined {
  for (let index = thread.runs.length - 1; index >= 0; index--) {
    const run = thread.runs[index];
    if (!thread.queue.includes(run.runId)) return run;
  }

  return undefined;
}

function isReadOnlySubagent(thread: ThreadRecord): boolean {
  return thread.relationshipToParent === "subagent" && thread.creationSource === "provider";
}

function threadStatus(thread: ThreadRecord): ThreadStatus {
  return activeRun(thread)?.status ?? latestRun(thread)?.status ?? "idle";
}

function pendingRequestCount(thread: ThreadRecord): number {
  return thread.runs.reduce((count, run) => count + run.questions.length + run.approvals, 0);
}

function byUpdatedDesc(a: ThreadRecord, b: ThreadRecord): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;

  return b.touched - a.touched;
}

export class FakeT3 {
  readonly events = new FakeT3Events();
  readonly origin: string;
  readonly runtimeFile: string;
  /**
   * Executable wrapper for the fake CLI. The CLI talks to this in-process server, so run it
   * asynchronously: `execFileSync` blocks the event loop that must answer it and deadlocks.
   */
  readonly cliPath: string;
  /**
   * The fake's home directory: relative `t3_project_create` and `t3_project_clone` paths resolve
   * against it, generated projects land in `<home>/.t3/projects/<title>`, and scheduled runs make
   * worktrees under `<home>/.t3/worktrees/`.
   */
  readonly home: string;
  readonly calls: Array<{ tool: string; args: Record<string, unknown>; label: string }> = [];
  /** Tools whose in-flight call was cancelled by the client (its request signal aborted while running). */
  readonly cancelledCalls: string[] = [];
  /** The app API's calls, which only a session of T3's own API may make. */
  readonly appCalls: Array<{ method: string; payload: JsonObject; label: string }> = [];
  readonly cliInvocations: Array<{ args: string[]; envNames: string[] }> = [];

  private readonly port: number;
  private readonly tempDir: string;
  private readonly resource: string;
  private readonly adminPrefix: string;
  private readonly sleepScaleMs: number;
  private readonly completionDelayMs: number;
  private readonly tokenTtlSeconds: number;
  readonly environmentId = randomUUID();
  private readonly toolsList: SnapshotTool[];
  private readonly toolsByName: Map<string, SnapshotTool>;
  private readonly secrets: string[] = [];
  private readonly clients = new Map<string, OAuthClient>();
  private readonly pairings = new Map<string, PairingRecord>();
  private readonly authorizationCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly sessions = new Map<string, AuthSession>();
  private readonly sessionsByToken = new Map<string, string>();
  /** Tokens that T3's app API takes. It refuses an MCP client's. */
  private readonly appSessions = new Set<string>();
  private readonly mcpSessions = new Map<string, McpSessionEntry>();
  private readonly requestSockets = new Map<string, Socket>();
  private readonly drops = new Map<string, number>();
  private readonly holds = new Map<string, Promise<void>>();
  /** Folders `t3_project_clone` filled, with the remote each was cloned from. */
  private readonly clones = new Map<string, string>();
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly missingThreadListShells = new Set<string>();
  /** Threads removed with their project; reading one is `thread_not_found`. */
  private readonly deletedThreads = new Set<string>();
  private readonly tasks = new Map<string, ScheduledTaskRecord>();
  private readonly pullRequestFacts = new Map<string, PullRequestFacts>();
  /** The checks state T3 reads from the host when a watch starts; not part of the link's entry. */
  private readonly pullRequestChecks = new Map<string, PullRequestChecksState>();
  private readonly contextTransfers: ContextTransferRecord[] = [];
  private readonly environmentLinks: EnvironmentLinkRecord[] = [];
  private machineLabel = "fixture";
  private machineLoad: MachineLoad = {
    cpuCount: 8,
    cpuUsedPercent: 20,
    memoryAvailableGb: 16,
    memoryTotalGb: 32,
  };
  private readonly lostPeerReplies = new Set<string>();
  private nextMove: "lose_reply" | "fail" | "interrupt" | undefined;
  private linkCounter = 0;
  private readonly idempotent = new Map<string, JsonObject>();
  private readonly waiters = new Set<() => void>();
  /** Timers not owned by a run (title regeneration). */
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly scratchProjectId: string;
  private httpServer: HttpServer | undefined;
  private sequence = 1000;
  private touchCounter = 0;
  private taskCounter = 0;
  private stopped = false;
  private rejectingCredentials = false;
  private webhookUrlEverywhere = false;

  private constructor(tempDir: string, httpServer: HttpServer, port: number, options: FakeT3Options) {
    this.tempDir = tempDir;
    this.httpServer = httpServer;
    this.port = port;
    this.origin = `http://127.0.0.1:${port}`;
    this.resource = `${this.origin}/mcp`;
    this.adminPrefix = `/__fake/${secret(16)}/`;
    this.sleepScaleMs = options.sleepScaleMs ?? 20;
    this.completionDelayMs = options.completionDelayMs ?? 30;
    this.tokenTtlSeconds = options.tokenTtlSeconds ?? TOKEN_TTL_SECONDS;
    this.toolsList = (JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as { tools: SnapshotTool[] }).tools;
    this.toolsByName = new Map(this.toolsList.map((tool) => [tool.name, tool]));

    this.home = join(tempDir, "home");
    mkdirSync(this.home, { recursive: true });
    this.runtimeFile = join(tempDir, "server-runtime.json");
    writeFileSync(
      this.runtimeFile,
      `${JSON.stringify({
        pid: process.pid,
        host: "127.0.0.1",
        port,
        origin: this.origin,
        startedAt: nowIso(),
        serverVersion: SERVER_INFO.version,
      })}\n`,
    );
    this.cliPath = join(tempDir, "t3");
    writeFileSync(
      this.cliPath,
      `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(CLI_SCRIPT_PATH)} --admin ${shellQuote(`${this.origin}${this.adminPrefix.slice(0, -1)}`)} "$@"\n`,
      { mode: 0o755 },
    );

    this.scratchProjectId = randomUUID();
    this.projects.set(this.scratchProjectId, {
      ...this.newProject(this.scratchProjectId, "No project", join(tempDir, "scratch")),
      projectIcon: { kind: "lucide", name: "message-square-dashed", color: "gray" },
    });
    httpServer.on("request", this.onRequest).on("upgrade", this.onUpgrade);
  }

  static async start(options: FakeT3Options = {}): Promise<FakeT3> {
    const tempDir = mkdtempSync(join(tmpdir(), "fake-t3-"));
    const httpServer = createServer();
    try {
      const port = await listen(httpServer, 0);

      return new FakeT3(tempDir, httpServer, port, options);
    } catch (error) {
      httpServer.close();
      rmSync(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Control API
  // ---------------------------------------------------------------------------

  /** Every access token, pairing credential, and authorization code issued so far. */
  issuedSecrets(): string[] {
    return [...this.secrets];
  }

  /** Unrevoked, unexpired auth sessions whose client label is `label`. */
  liveSessions(label: string): number {
    return [...this.sessions.values()].filter((session) => session.label === label && this.isLive(session)).length;
  }

  /**
   * Registers a project. `defaultModelSelection` defaults to none; `git: true` creates
   * `<workspaceRoot>/.git` (and the root), making the project a repository, so a scheduled run
   * gets a worktree instead of running in place.
   */
  addProject(input: {
    title: string;
    workspaceRoot?: string;
    defaultModelSelection?: { instanceId: string; model: string } | null;
    git?: boolean;
    /** Local branches besides `main`; only listed when the project is a repository. */
    branches?: string[];
    /** Primary remote URL for `repositoryIdentity`; T3 keeps it as git prints it, credentials included. */
    remoteUrl?: string;
    /** With `remoteUrl` as the upstream: the fork's own remote (`repositoryIdentity.origin`). */
    originUrl?: string;
    /** A remote T3 cannot parse: its `canonicalKey` is then the lower-cased remote URL itself. */
    unparsedRemote?: boolean;
  }): { projectId: string } {
    const id = randomUUID();
    const project = this.newProject(
      id,
      input.title,
      input.workspaceRoot ?? join(this.tempDir, "projects", slug(input.title)),
    );
    project.defaultModelSelection = input.defaultModelSelection ? { ...input.defaultModelSelection } : null;
    project.branches = [...(input.branches ?? [])];
    project.remoteUrl = input.remoteUrl ?? null;
    project.originUrl = input.originUrl ?? null;
    project.unparsedRemote = input.unparsedRemote === true;
    project.identityResolved = true;
    if (input.git) mkdirSync(join(project.workspaceRoot, ".git"), { recursive: true });
    this.projects.set(id, project);

    return { projectId: id };
  }

  /** Drops a project from `t3_project_list`; its threads keep the now-unknown `projectId`. */
  removeProject(projectId: string): void {
    if (!this.projects.delete(projectId)) throw new Error(`FakeT3.removeProject: unknown project ${projectId}`);
  }

  /** Renames a project the way the T3 app would, without a call the bridge could see. */
  renameProject(projectId: string, title: string): void {
    const project = this.projects.get(projectId);
    if (!project) throw new Error(`FakeT3.renameProject: unknown project ${projectId}`);

    project.title = title;
  }

  /** T3 can find a list candidate whose shell is absent from the subsequent snapshot. */
  omitThreadListShell(threadId: string): void {
    this.missingThreadListShells.add(threadId);
  }

  /** Makes T3 fail to read a project's git remote, as when git times out, until given one again. */
  setProjectRemote(projectId: string, remoteUrl: string | null): void {
    const project = this.projects.get(projectId);
    if (!project) throw new Error(`FakeT3.setProjectRemote: unknown project ${projectId}`);

    project.remoteUrl = remoteUrl;
  }

  /** Archives or restores a project in the T3 app, which DevSpace's own tools do not offer. */
  archiveProject(projectId: string, archived = true): void {
    const project = this.projects.get(projectId);
    if (!project) throw new Error(`FakeT3.archiveProject: unknown project ${projectId}`);

    project.archivedAt = archived ? nowIso() : null;
  }

  /** The project row exactly as `t3_project_list` shows it, or `undefined` once removed or deleted. */
  project(projectId: string): Record<string, unknown> | undefined {
    const project = this.projects.get(projectId);

    return project ? this.projectRow(project, null, true) : undefined;
  }

  /** Every scheduled task, newest first, as `schedule_task` returned it on creation (`webhookUrl` included). */
  scheduledTasks(): Array<Record<string, unknown>> {
    return this.sortedTasks().map((task) => this.taskView(task, true));
  }

  /**
   * Makes update and listing results carry `webhookUrl` too, as T3 did before 0.1.11. DevSpace
   * must remove the URL wherever T3 returns it.
   */
  returnWebhookUrlEverywhere(enabled: boolean): void {
    this.webhookUrlEverywhere = enabled;
  }

  /** Replaces the description `tools/list` serves for `tool`, as a T3 release that rewords it would. */
  setToolDescription(tool: string, description: string): void {
    const entry = this.toolsByName.get(tool);
    if (!entry) throw new Error(`fake T3 has no tool named ${tool}`);

    entry.description = description;
  }

  /**
   * Seeds a scheduled task without going through `schedule_task`. A webhook
   * schedule gets a `webhookUrl` under `https://connect.example.invalid/hooks/`, as T3 Connect would.
   */
  addScheduledTask(input: {
    projectId: string;
    title: string;
    prompt: string;
    schedule: Record<string, unknown>;
    enabled?: boolean;
  }): { scheduledTaskId: string } {
    if (!this.projects.has(input.projectId))
      throw new Error(`FakeT3.addScheduledTask: unknown project ${input.projectId}`);

    const task = this.insertTask(`scheduled-task:${randomUUID()}`, {
      title: input.title,
      prompt: input.prompt,
      projectId: input.projectId,
      schedule: input.schedule,
      enabled: input.enabled ?? true,
      freshSession: false,
    });

    return { scheduledTaskId: task.scheduledTaskId };
  }

  addThread(input: {
    projectId?: string;
    title: string;
    status?: string;
    settled?: boolean;
    snoozed?: boolean;
    subagent?: boolean;
    updatedAt?: string;
    messages?: Array<{ role: "user" | "assistant"; text: string }>;
  }): { threadId: string } {
    const projectId = input.projectId ?? this.scratchProjectId;
    if (!this.projects.has(projectId)) throw new Error(`FakeT3.addThread: unknown project ${projectId}`);

    const messages = input.messages ?? [];
    const status = input.status ?? (messages.length > 0 ? "completed" : "idle");
    if (!THREAD_STATUSES.has(status as ThreadStatus)) throw new Error(`FakeT3.addThread: unknown status ${status}`);

    const at = input.updatedAt ?? nowIso();
    const thread = this.createThread({
      threadId: randomUUID(),
      projectId,
      title: input.title,
      createdBy: input.subagent ? "agent" : "user",
      creationSource: input.subagent ? "provider" : "web",
      modelSelection: { ...DEFAULT_MODEL_SELECTION },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: null,
      createdAt: at,
    });
    if (input.subagent) {
      thread.parentThreadId = randomUUID();
      thread.relationshipToParent = "subagent";
    }
    if (input.settled) {
      thread.settled = true;
      thread.settledAt = at;
    }
    if (input.snoozed) thread.snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();

    let run: RunRecord | undefined;
    if (status !== "idle") {
      run = this.newRun(thread, status as RunStatus, null, null);
      run.requestedAt = at;
      run.startedAt = status === "queued" || status === "preparing" ? null : at;
      run.completedAt = TERMINAL_RUN_STATUSES.has(run.status) ? at : null;
    }
    for (const message of messages) {
      if (message.role === "user") {
        const messageId = randomUUID();
        this.addItem(
          thread,
          {
            itemId: `turn-item:message:${messageId}`,
            runId: run?.runId ?? null,
            messageId,
            createdBy: "user",
            creationSource: "web",
            type: "user_message",
            status: "completed",
            title: null,
            text: message.text,
          },
          at,
        );
      } else {
        this.addReasoningItem(thread, run?.runId ?? null, at);
        this.addAssistantItem(thread, run?.runId ?? null, message.text, at);
      }
    }
    thread.updatedAt = at;

    return { threadId: thread.threadId };
  }

  /**
   * What T3 has read about a pull request from its host. An unseeded pull request reads as open;
   * `state: null` is one T3 has not read yet (real T3 fills it in a few seconds after linking).
   */
  setPullRequest(
    url: string,
    facts: { state: "open" | "closed" | "merged" | null; title?: string; checksState?: PullRequestChecksState },
  ): void {
    const target = parsePullRequestUrl(url);
    if (!target) throw new Error(`FakeT3.setPullRequest: not a pull request URL: ${url}`);

    if (facts.checksState) this.pullRequestChecks.set(pullRequestKey(target), facts.checksState);
    else this.pullRequestChecks.delete(pullRequestKey(target));
    this.pullRequestFacts.set(pullRequestKey(target), {
      state: facts.state,
      title: facts.state === null ? null : (facts.title ?? `Pull request ${target.number}`),
      headBranch: facts.state === null ? null : `patch-${target.number}`,
      baseBranch: facts.state === null ? null : "main",
      isDraft: facts.state === null ? null : false,
    });
  }

  /** The thread's pull-request links as `list_thread_pull_requests` shows them. */
  pullRequests(threadId: string): Array<Record<string, unknown>> {
    return this.sortedLinks(this.controlThread(threadId)).map((link) => this.pullRequestEntry(link));
  }

  /**
   * Adds a linked environment (another machine) to `t3_environment_links`. With `peer`, calls that
   * name it run on that fake, as T3 forwards them.
   */
  addEnvironmentLink(input: { label: string; status?: EnvironmentLinkRecord["status"]; peer?: FakeT3 }): {
    environmentId: string;
  } {
    const link: EnvironmentLinkRecord = {
      environmentId: input.peer?.environmentId ?? randomUUID(),
      label: input.label,
      status: input.status ?? "reachable",
      access: "full-access",
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      lastError: input.status === "unreachable" ? "The linked environment did not answer." : null,
      peer: input.peer ?? null,
    };
    this.environmentLinks.push(link);

    return { environmentId: link.environmentId };
  }

  setLinkStatus(environmentId: string, status: EnvironmentLinkRecord["status"]): void {
    const link = this.environmentLinks.find((candidate) => candidate.environmentId === environmentId);
    if (!link) throw new Error(`FakeT3.setLinkStatus: unknown environment ${environmentId}`);

    link.status = status;
  }

  setMachine(input: { label?: string } & Partial<MachineLoad>): void {
    const { label, ...load } = input;
    this.machineLabel = label ?? this.machineLabel;
    this.machineLoad = { ...this.machineLoad, ...load };
  }

  /**
   * Makes the next move of a thread lose its reply once it is done, fail and leave the thread here,
   * or be cut off by a T3 that shuts down and moves the thread at its next start.
   */
  disturbNextMove(how: "lose_reply" | "fail" | "interrupt"): void {
    this.nextMove = how;
  }

  /** Puts a thread in the middle of a move, as one that takes long or waits for its turn to end. */
  setMove(threadId: string, state: "pending" | "departing", environmentId: string): void {
    this.controlThread(threadId).handoff = this.moveTo(environmentId, state);
  }

  /** Makes a thread the copy that a finished move left behind. */
  setMoved(threadId: string, environmentId: string, movedThreadId: string): void {
    this.controlThread(threadId).handoff = { ...this.moveTo(environmentId, "departed"), threadId: movedThreadId };
  }

  /** The pull request T3 found for the thread's branch, which can be in any repository. */
  setBranchPullRequest(threadId: string, url: string): void {
    this.controlThread(threadId).branchPullRequest = this.pullRequestTarget({ url });
  }

  /** A session of the app's own API, as `t3 auth session issue` gives. Returns its token. */
  issueAppSession(input: { label: string; scopes?: string[]; ttlMs?: number }): JsonObject & { token: string } {
    const session: AuthSession = {
      sessionId: randomUUID(),
      token: `${secret(16)}.${secret()}`,
      clientId: "cli",
      label: input.label,
      scopes: input.scopes ?? ["orchestration:read", "orchestration:operate"],
      userAgent: "node",
      issuedAt: Date.now(),
      expiresAt: Date.now() + (input.ttlMs ?? TOKEN_TTL_SECONDS * 1000),
      lastConnectedAt: null,
      revoked: false,
    };
    this.secrets.push(session.token);
    this.sessions.set(session.sessionId, session);
    this.appSessions.add(session.token);

    return {
      sessionId: session.sessionId,
      token: session.token,
      method: "bearer-access-token",
      scopes: session.scopes,
      subject: "cli-issued-session",
      client: { label: session.label, deviceType: "bot" },
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
  }

  /** Runs the next forwarded `tool` call on its machine, then loses the reply between the two T3s. */
  loseNextPeerReply(tool: string): void {
    this.lostPeerReplies.add(tool);
  }

  /** Adds a pending user question to the thread's active run (starting a running turn if there is none). */
  addQuestion(threadId: string, question: { question: string; options: string[] }): { requestId: string } {
    const thread = this.controlThread(threadId);
    const run = this.ensureActiveRun(thread);
    const record = this.makeQuestion(run, question.question, question.options);
    run.questions.push(record);
    this.touch(thread);
    this.publishThreadEvent(thread, "thread.needs_input", { requestId: record.requestId, kind: "user_input" });

    return { requestId: record.requestId };
  }

  sendToUser(
    threadId: string,
    message: string,
    at = nowIso(),
    output: unknown = { sentMessage: message, message: "Shown to the user. Don't repeat it." },
  ): void {
    const thread = this.controlThread(threadId);
    const run = this.ensureActiveRun(thread);
    this.addItem(
      thread,
      {
        itemId: `turn-item:send-to-user:${randomUUID()}`,
        runId: run.runId,
        messageId: null,
        createdBy: null,
        creationSource: null,
        type: "dynamic_tool",
        status: "completed",
        title: "send_to_user",
        text: JSON.stringify(
          {
            toolName: "mcp__t3-code__send_to_user",
            input: { message },
            output,
          },
          null,
          2,
        ),
      },
      at,
    );
    this.touch(thread);
  }

  completeTurn(threadId: string, reply: string): void {
    const thread = this.controlThread(threadId);
    this.completeWithReply(thread, this.ensureActiveRun(thread), reply);
  }

  publishPrWake(
    threadId: string,
    details: {
      summary: string;
      pullRequests: Array<{ host: string; repository: string; number: number }>;
      outcome: string;
      watchEnded: boolean;
    },
  ): void {
    this.publishThreadEvent(this.controlThread(threadId), "pr.watch_wake", details);
  }

  /** Adds a pending approval: counted in `pendingRequestCount`, never listed by `t3_pending_request`. */
  addApproval(threadId: string): void {
    const thread = this.controlThread(threadId);
    this.ensureActiveRun(thread).approvals += 1;
    this.touch(thread);
  }

  revokeAllSessions(): void {
    for (const session of this.sessions.values()) session.revoked = true;
  }

  expireSessions(): void {
    const past = Date.now() - 1000;
    for (const session of this.sessions.values()) session.expiresAt = Math.min(session.expiresAt, past);
  }

  /** While `true`, `/mcp` rejects every bearer token with the invalid-token 401, including freshly minted ones. */
  rejectCredentials(reject: boolean): void {
    this.rejectingCredentials = reject;
  }

  /** `false` closes the listener, so connections are refused; MCP sessions are dropped as on a real shutdown. */
  async setAvailable(available: boolean): Promise<void> {
    if (this.stopped) throw new Error("FakeT3 is stopped");

    if (available && !this.httpServer) await this.openListener();
    else if (!available && this.httpServer) await this.closeListener();
  }

  /** Restarts on the same port: MCP sessions are dropped, auth sessions are kept. */
  async restart(): Promise<void> {
    if (this.stopped) throw new Error("FakeT3 is stopped");

    this.events.restart();
    await this.closeListener();
    await this.openListener();
  }

  /** The next call to `tool` is processed, then its socket is destroyed before the response is written. */
  dropNextResponse(tool: string): void {
    this.drops.set(tool, (this.drops.get(tool) ?? 0) + 1);
  }

  /** Holds the next response of `tool` back, after the tool has run, until the returned function is called. */
  holdNextResponse(tool: string): () => void {
    let release!: () => void;
    this.holds.set(tool, new Promise<void>((resolve) => (release = resolve)));

    return release;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;

    this.stopped = true;
    this.notify();
    for (const thread of this.threads.values()) {
      for (const run of thread.runs) this.clearTimers(run);
    }
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.closeListener();
    rmSync(this.tempDir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------

  private readonly onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    this.route(req, res).catch((error: unknown) => {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, 500, {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        });
      } else {
        res.destroy();
      }
    });
  };

  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex): void => {
    const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const session = [...this.sessions.values()].find((candidate) => candidate.token === token);
    const authorized = session !== undefined && this.appSessions.has(token) && this.isLive(session);
    serveApp(req, socket, authorized, async (method, payload) => {
      this.appCalls.push({ method, payload: structuredClone(payload), label: session?.label ?? "" });
      if (method === "orchestration.getThreadFamily") {
        const thread = this.threads.get(String(payload.threadId));

        return {
          value: { threads: thread ? [{ id: thread.threadId, title: thread.title, handoff: thread.handoff }] : [] },
        };
      }

      return this.startMove(payload);
    });
  };

  private moveTo(environmentId: string, state: string): JsonObject {
    const label = this.environmentLinks.find((link) => link.environmentId === environmentId)?.label ?? "";

    return { state, handoffId: randomUUID().replaceAll("-", ""), environmentId, label };
  }

  /** `threadHandoff.start` of T3's `ThreadHandoff.ts`, with its order of checks and its messages. */
  private startMove(payload: JsonObject): AppAnswer {
    const refuse = (reason: string, message: string): AppAnswer => ({
      error: { _tag: "ThreadHandoffError", reason, message },
    });
    const thread = this.threads.get(String(payload.threadId));
    if (!thread) return refuse("not_found", "The thread was not found.");
    if (thread.archivedAt !== null) return refuse("refused", "Unarchive the thread to move it.");

    const current = thread.handoff?.state;
    if (current !== undefined && current !== "failed")
      return refuse("refused", `This thread's move is already ${String(current)}.`);

    const environmentId = String(payload.environmentId);
    const peer = this.environmentLinks.find((link) => link.environmentId === environmentId)?.peer;
    if (!peer) return refuse("refused", "That environment is not linked.");

    const remoteUrl = this.projects.get(thread.projectId)?.remoteUrl ?? null;
    const copies = [...peer.projects.values()].filter((row) => remoteUrl !== null && row.remoteUrl === remoteUrl);
    const projectId = optString(payload.projectId) ?? (copies.length === 1 ? copies[0].id : undefined);
    if (projectId === undefined)
      return refuse(
        "project_required",
        copies.length === 0
          ? `No project there has this repository (${remoteUrl}). Add it there first.`
          : `Several projects there have this repository; pick one: ${copies.map((row) => row.title).join(", ")}.`,
      );
    if (activeRun(thread)) return refuse("refused", "The thread is running a turn. Stop it, then move it.");

    const disturbance = this.nextMove;
    this.nextMove = undefined;
    if (disturbance === "fail") {
      thread.handoff = { ...this.moveTo(environmentId, "failed"), lastError: "The branch could not be sent." };

      return refuse("failed", "The branch could not be sent.");
    }
    if (disturbance === "interrupt") {
      thread.handoff = this.moveTo(environmentId, "departing");

      return { interrupted: true };
    }

    const moved = peer.addThread({ projectId, title: thread.title, status: "running" });
    thread.handoff = { ...this.moveTo(environmentId, "departed"), threadId: moved.threadId };

    return disturbance === "lose_reply" ? { drop: true } : { value: thread.handoff };
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", this.origin).pathname;
    if (path.startsWith(this.adminPrefix)) return this.handleAdmin(path.slice(this.adminPrefix.length), req, res);
    if (path === "/mcp") return this.handleMcp(req, res);
    if (
      req.method === "GET" &&
      (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")
    ) {
      sendJson(res, 200, {
        resource: this.resource,
        authorization_servers: [this.origin],
        scopes_supported: SUPPORTED_SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "T3 Code",
      });

      return;
    }
    if (req.method === "POST" && path === "/oauth/mcp/register") return this.handleRegister(req, res);
    if (req.method === "POST" && path === "/oauth/mcp/decision") return this.handleDecision(req, res);
    if (req.method === "POST" && path === "/oauth/mcp/token") return this.handleToken(req, res);

    sendJson(res, 404, { error: "not_found", message: "Not found." });
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req);
    const invalid = (error: string, description: string) =>
      sendJson(res, 400, { error, error_description: description });
    if (!isRecord(body)) return invalid("invalid_client_metadata", "Expected a JSON object.");

    const redirectUris = body.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      !redirectUris.every((uri) => typeof uri === "string")
    ) {
      return invalid("invalid_redirect_uri", "redirect_uris must be a non-empty array of strings.");
    }

    for (const uri of redirectUris as string[]) {
      let url: URL;
      try {
        url = new URL(uri);
      } catch {
        return invalid("invalid_redirect_uri", `Invalid redirect URI: ${uri}`);
      }
      const allowed = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
      if (!allowed)
        return invalid("invalid_redirect_uri", `Redirect URIs must use https, or http on a loopback host: ${uri}`);
    }
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") {
      return invalid("invalid_client_metadata", "Only token_endpoint_auth_method 'none' is supported.");
    }

    const client: OAuthClient = {
      clientId: randomUUID(),
      clientName: optString(body.client_name),
      redirectUris: redirectUris as string[],
    };
    this.clients.set(client.clientId, client);
    sendJson(res, 201, {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(client.clientName !== undefined ? { client_name: client.clientName } : {}),
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  }

  private async handleDecision(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.readJson(req);
    const invalid = (error: string, message: string, status = 400) => sendJson(res, status, { error, message });
    if (!isRecord(body) || !isRecord(body.authorization) || !isRecord(body.decision)) {
      return invalid("invalid_request", "Expected authorization and decision objects.");
    }

    const authorization = body.authorization;
    const decision = body.decision;
    const client = this.clients.get(optString(authorization.client_id) ?? "");
    if (!client) return invalid("invalid_client", "Unknown client_id.");

    const redirectUri = optString(authorization.redirect_uri);
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      return invalid("invalid_request", "redirect_uri is not registered for this client.");
    }
    if (authorization.response_type !== "code")
      return invalid("unsupported_response_type", "response_type must be 'code'.");

    const codeChallenge = optString(authorization.code_challenge);
    if (!codeChallenge || authorization.code_challenge_method !== "S256") {
      return invalid("invalid_request", "A S256 code_challenge is required.");
    }

    const resource = optString(authorization.resource);
    if (resource !== undefined && resource !== this.resource) return invalid("invalid_target", "Unknown resource.");
    if (decision._tag !== "pairing-code") return invalid("invalid_request", "Unsupported decision.");

    const pairing = this.pairings.get(optString(decision.code) ?? "");
    if (!pairing || pairing.consumed || pairing.expiresAt <= Date.now()) {
      return invalid("invalid_pairing_code", "The pairing code is invalid or expired.");
    }

    pairing.consumed = true;
    let scopes: string[];
    if (decision.access === "full-access") {
      if (!FULL_ACCESS_SCOPES.every((scope) => pairing.scopes.includes(scope))) {
        return invalid("insufficient_scope", "The pairing code does not grant full access.", 403);
      }

      scopes = [...FULL_ACCESS_SCOPES];
    } else {
      scopes = pairing.scopes.filter((scope) => SUPPORTED_SCOPES.includes(scope));
    }

    const code = secret();
    this.secrets.push(code);
    this.authorizationCodes.set(code, {
      clientId: client.clientId,
      redirectUri,
      codeChallenge,
      resource,
      scopes,
      label: client.clientName ?? pairing.label,
      expiresAt: Date.now() + AUTHORIZATION_CODE_TTL_MS,
      used: false,
    });
    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    const state = optString(authorization.state);
    if (state !== undefined) redirect.searchParams.set("state", state);
    sendJson(res, 200, { redirectTo: redirect.toString() });
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await readBody(req));
    const invalid = (error: string, description: string) =>
      sendJson(res, 400, { error, error_description: description }, { "cache-control": "no-store" });
    if (form.get("grant_type") !== "authorization_code") {
      return invalid("unsupported_grant_type", "Only authorization_code is supported.");
    }

    const record = this.authorizationCodes.get(form.get("code") ?? "");
    if (!record || record.used || record.expiresAt <= Date.now()) {
      return invalid("invalid_grant", "The authorization code is invalid or expired.");
    }

    record.used = true;
    if (form.get("client_id") !== record.clientId || form.get("redirect_uri") !== record.redirectUri) {
      return invalid("invalid_grant", "client_id or redirect_uri does not match the authorization.");
    }

    const verifier = form.get("code_verifier") ?? "";
    if (createHash("sha256").update(verifier).digest("base64url") !== record.codeChallenge) {
      return invalid("invalid_grant", "PKCE verification failed.");
    }

    const resource = form.get("resource");
    if ((resource ?? record.resource) !== undefined && (resource ?? record.resource) !== this.resource) {
      return invalid("invalid_target", "Unknown resource.");
    }

    // Real MCP client tokens contain a dot; T3 uses that to decide whether a 401 offers OAuth metadata.
    const token = `${secret(16)}.${secret()}`;
    this.secrets.push(token);
    const issuedAt = Date.now();
    const session: AuthSession = {
      sessionId: randomUUID(),
      token,
      clientId: record.clientId,
      label: record.label,
      scopes: record.scopes,
      userAgent: req.headers["user-agent"] ?? "node",
      issuedAt,
      expiresAt: issuedAt + this.tokenTtlSeconds * 1000,
      lastConnectedAt: null,
      revoked: false,
    };
    this.sessions.set(session.sessionId, session);
    this.sessionsByToken.set(token, session.sessionId);
    sendJson(
      res,
      200,
      { access_token: token, token_type: "Bearer", expires_in: this.tokenTtlSeconds, scope: record.scopes.join(" ") },
      { "cache-control": "no-store" },
    );
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const header = req.headers.authorization ?? "";
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    const session = match ? this.sessions.get(this.sessionsByToken.get(match[1]) ?? "") : undefined;
    if (!session || !this.isLive(session) || this.rejectingCredentials) {
      if (req.headers["mcp-method"] === "events/stream") this.events.unauthorizedStreams += 1;

      // Mirrors T3's unauthorized(): OAuth metadata is offered unless the presented token looks like a
      // provider token (non-empty without a dot); `error="invalid_token"` appears whenever one was presented.
      const presented = match?.[1] ?? "";
      const offerOAuth = !(presented.length > 0 && !presented.includes("."));
      const parts = [
        ...(offerOAuth ? [`resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"`] : []),
        ...(presented.length > 0 ? ['error="invalid_token"'] : []),
      ];
      res.writeHead(401, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "www-authenticate": ["Bearer", parts.join(", ")].filter((part) => part.length > 0).join(" "),
      });
      res.end(CREDENTIAL_ERROR_BODY);

      return;
    }

    session.lastConnectedAt = nowIso();

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });

        return;
      }
    }

    if (this.events.handle(req, res, body)) return;

    // T3 serves no standalone SSE stream, so GET is refused before the session is looked up.
    if (req.method === "GET") {
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();

      return;
    }

    const sessionHeader = req.headers["mcp-session-id"];
    const mcpSessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
    if (mcpSessionId) {
      const entry = this.mcpSessions.get(mcpSessionId);
      if (!entry) {
        // Like T3: a JSON-RPC error that echoes the id of a single request, otherwise null.
        const id = isRecord(body) && (typeof body.id === "string" || typeof body.id === "number") ? body.id : null;
        sendJson(res, 404, {
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: STALE_SESSION_MESSAGE },
        });

        return;
      }

      entry.authSessionId = session.sessionId;
      const keys = this.trackToolCallSockets(mcpSessionId, body, req.socket);
      res.once("close", () => {
        for (const key of keys) this.requestSockets.delete(key);
      });
      await entry.transport.handleRequest(req, res, body);

      return;
    }

    if (req.method === "POST" && (Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body))) {
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (newSessionId) => {
          this.mcpSessions.set(newSessionId, entry);
        },
      });
      const server = this.createMcpServer();
      const entry: McpSessionEntry = { transport, server, authSessionId: session.sessionId };
      transport.onclose = () => {
        if (transport.sessionId) this.mcpSessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, body);

      return;
    }

    sendJson(res, 400, {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
      id: null,
    });
  }

  private trackToolCallSockets(mcpSessionId: string, body: unknown, socket: Socket): string[] {
    const keys: string[] = [];
    for (const message of Array.isArray(body) ? body : [body]) {
      if (
        isRecord(message) &&
        message.method === "tools/call" &&
        (typeof message.id === "string" || typeof message.id === "number")
      ) {
        const key = `${mcpSessionId}:${String(message.id)}`;
        this.requestSockets.set(key, socket);
        keys.push(key);
      }
    }

    return keys;
  }

  private async handleAdmin(path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Close admin connections so the CLI process exits without waiting on keep-alive sockets.
    const reply = (status: number, body: unknown) => sendJson(res, status, body, { connection: "close" });
    if (req.method === "POST" && path === "cli/invocation") {
      const body = await this.readJson(req);
      if (isRecord(body) && Array.isArray(body.args) && Array.isArray(body.envNames)) {
        this.cliInvocations.push({ args: body.args.map(String), envNames: body.envNames.map(String) });
      }

      return reply(200, {});
    }
    if (req.method === "POST" && path === "cli/pairing") {
      const body = await this.readJson(req);
      if (!isRecord(body)) return reply(400, { error: "invalid_request" });

      const ttlMs = optInt(body.ttlMs) ?? 5 * 60_000;
      const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [...SUPPORTED_SCOPES];
      const pairing: PairingRecord = {
        id: randomUUID(),
        credential: secret(18),
        label: optString(body.label) ?? "",
        scopes,
        // T3 reports pairing expiry with whole seconds.
        expiresAt: Math.floor((Date.now() + ttlMs) / 1000) * 1000,
        consumed: false,
      };
      this.secrets.push(pairing.credential);
      this.pairings.set(pairing.credential, pairing);

      return reply(200, {
        id: pairing.id,
        credential: pairing.credential,
        label: pairing.label,
        scopes: pairing.scopes,
        expiresAt: new Date(pairing.expiresAt).toISOString(),
      });
    }
    if (req.method === "POST" && path === "cli/sessions/issue") {
      const body = await this.readJson(req);
      if (!isRecord(body)) return reply(400, { error: "invalid_request" });

      return reply(
        200,
        this.issueAppSession({
          label: optString(body.label) ?? "",
          scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
          ttlMs: optInt(body.ttlMs),
        }),
      );
    }
    if (req.method === "GET" && path === "cli/sessions") {
      const connected = new Set([...this.mcpSessions.values()].map((entry) => entry.authSessionId));

      return reply(
        200,
        [...this.sessions.values()]
          .filter((session) => this.isLive(session))
          .map((session) => ({
            sessionId: session.sessionId,
            method: "bearer-access-token",
            scopes: session.scopes,
            subject: "mcp-client",
            client: { label: session.label, ipAddress: "127.0.0.1", userAgent: session.userAgent, deviceType: "bot" },
            connected: connected.has(session.sessionId),
            issuedAt: new Date(session.issuedAt).toISOString(),
            expiresAt: new Date(session.expiresAt).toISOString(),
            lastConnectedAt: session.lastConnectedAt,
          })),
      );
    }
    if (req.method === "POST" && path === "cli/sessions/revoke") {
      const body = await this.readJson(req);
      const session = isRecord(body) ? this.sessions.get(optString(body.sessionId) ?? "") : undefined;
      if (!session || session.revoked) return reply(404, { error: "not_found" });

      session.revoked = true;

      return reply(200, { sessionId: session.sessionId });
    }

    reply(404, { error: "not_found" });
  }

  private async readJson(req: IncomingMessage): Promise<unknown> {
    try {
      return JSON.parse(await readBody(req));
    } catch {
      return undefined;
    }
  }

  private isLive(session: AuthSession): boolean {
    return !session.revoked && session.expiresAt > Date.now();
  }

  private async openListener(): Promise<void> {
    const server = createServer(this.onRequest).on("upgrade", this.onUpgrade);
    await listen(server, this.port);
    this.httpServer = server;
  }

  private async closeListener(): Promise<void> {
    const server = this.httpServer;
    if (!server) return;

    this.httpServer = undefined;
    const entries = [...this.mcpSessions.values()];
    this.mcpSessions.clear();
    await Promise.all(entries.map((entry) => entry.server.close().catch(() => undefined)));
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    // Clients usually share this event loop; let them observe the closed keep-alive sockets
    // before the next request, as they would across a real T3 shutdown, instead of reusing one
    // and failing with ECONNRESET.
    await new Promise<void>((resolve) => setTimeout(resolve, CLOSE_SETTLE_MS));
  }

  // ---------------------------------------------------------------------------
  // MCP
  // ---------------------------------------------------------------------------

  private createMcpServer(): Server {
    const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
    server.setRequestHandler("tools/list", async () => ({ tools: this.toolsList as unknown as Tool[] }));
    server.setRequestHandler("tools/call", async (request, ctx) => {
      const name = request.params.name;
      const args: JsonObject = isRecord(request.params.arguments) ? request.params.arguments : {};
      const entry = ctx.sessionId ? this.mcpSessions.get(ctx.sessionId) : undefined;
      const session = entry ? this.sessions.get(entry.authSessionId) : undefined;
      this.calls.push({ tool: name, args: structuredClone(args), label: session?.label ?? "" });

      const runner = name === "t3_environment_links" ? this : this.runnerFor(args);
      if ("refusal" in runner) return peerFailure(runner.refusal);

      if (runner !== this) runner.calls.push({ tool: name, args: structuredClone(args), label: "peer" });
      if (name === "t3_environment_read") return ok(runner.environmentRead());

      const tool = this.toolsByName.get(name);
      if (!tool) throw rpcError(ProtocolErrorCode.InvalidParams, `Tool '${name}' not found`);

      const problem = validateArguments(tool, args);
      if (problem) throw rpcError(ProtocolErrorCode.InvalidParams, `Invalid parameters for tool '${name}': ${problem}`);

      let result: CallToolResult;
      const onCancelled = (): void => {
        this.cancelledCalls.push(name);
      };
      ctx.mcpReq.signal.addEventListener("abort", onCancelled, { once: true });
      try {
        const answer = await runner.callTool(name, args, {
          clientId: session?.clientId ?? "unknown",
          signal: ctx.mcpReq.signal,
        });
        result = ok(runner === this ? answer : runner.forPeer(name, answer));
      } catch (error) {
        if (error instanceof TextFailure) result = { isError: true, content: [{ type: "text", text: error.message }] };
        else if (error instanceof ToolFailure) result = failure(error.code, error.message);
        else throw error;
      } finally {
        ctx.mcpReq.signal.removeEventListener("abort", onCancelled);
      }

      if (runner !== this && this.lostPeerReplies.delete(name)) {
        return peerFailure(
          "The connection to the linked environment dropped before its reply arrived. The call may still have run there. Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown.",
        );
      }

      const hold = this.holds.get(name);
      if (hold) {
        this.holds.delete(name);
        await hold;
      }
      const pendingDrops = this.drops.get(name) ?? 0;
      const socket = this.requestSockets.get(`${ctx.sessionId}:${String(ctx.mcpReq.id)}`);
      if (pendingDrops > 0 && socket) {
        this.drops.set(name, pendingDrops - 1);
        socket.destroy();
      }

      return result;
    });

    return server;
  }

  /** The T3 Code that `environmentId` names, as T3 forwards a call. Removes it from `args`. */
  private runnerFor(args: JsonObject): FakeT3 | { refusal: string } {
    const target = optString(args.environmentId);
    delete args.environmentId;
    if (target === undefined || target === this.environmentId) return this;

    const link = this.environmentLinks.find((candidate) => candidate.environmentId === target);
    if (!link?.peer)
      return { refusal: `This environment is not linked to ${target}. t3_environment_links lists the linked ones.` };
    if (link.status === "expired") {
      const { label } = link;

      return { refusal: `The link to ${label} expired. Link it again with a new pairing code from ${label}.` };
    }
    if (link.status === "unreachable")
      return { refusal: `${link.label} did not answer at https://${link.label}.example.invalid.` };

    return link.peer;
  }

  /** An answer as T3 gives it to a linked T3: thread links are Markdown chips with the ID unescaped. */
  private forPeer<T>(tool: string, answer: T): T {
    const prefix = this.link("");
    const chip = (key: string, value: unknown) => {
      if (key !== "link" || typeof value !== "string" || !value.startsWith(prefix)) return value;

      const id = decodeURIComponent(value.slice(prefix.length));

      const href = `t3-thread://v2/${this.environmentId}/${id}`;

      // T3 leaves the title out of some answers.
      return tool === "run_scheduled_task_now" ? `<${href}>` : `[${this.threads.get(id)?.title ?? ""}](${href})`;
    };

    return JSON.parse(JSON.stringify(answer, chip)) as T;
  }

  private environmentRead(): JsonObject {
    return {
      environmentId: this.environmentId,
      label: this.machineLabel,
      serverVersion: SERVER_INFO.version,
      platform: { os: "linux", arch: "x64" },
      preferences: {},
      machine: {
        pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
        ...this.machineLoad,
        diskFreeGb: 100,
      },
    };
  }

  private async callTool(name: string, args: JsonObject, context: CallContext): Promise<JsonObject> {
    switch (name) {
      case "t3_project_list":
        return this.projectList(args);
      case "t3_thread_search":
        return this.threadSearch(args);
      case "t3_thread_list":
        return this.threadList(args, context);
      case "t3_thread_read":
        return this.threadRead(args);
      case "t3_thread_wait":
        return this.threadWait(args, context);
      case "t3_thread_launch":
        return this.threadLaunch(args, context);
      case "t3_thread_send":
        return this.threadSend(args, context);
      case "t3_thread_interrupt":
        return this.threadInterrupt(args, context);
      case "t3_pending_request":
        return this.pendingRequest(args);
      case "t3_thread_organize":
        return this.threadOrganize(args);
      case "t3_queue":
        return this.queue(args);
      case "t3_thread_update":
        return this.threadUpdate(args, context);
      case "t3_project_create":
        return this.projectCreate(args);
      case "t3_project_update":
        return this.projectUpdate(args);
      case "t3_project_delete":
        return this.projectDelete(args);
      case "t3_project_clone":
        return this.projectClone(args);
      case "orchestrator_capabilities":
        return this.capabilities(args);
      case "schedule_task":
        return this.scheduleTask(args, context);
      case "list_scheduled_tasks":
        return this.listScheduledTasks(args);
      case "delete_scheduled_task":
        return this.deleteScheduledTask(args);
      case "run_scheduled_task_now":
        return this.runScheduledTaskNow(args);
      case "link_pull_requests":
        return this.linkPullRequests(args);
      case "list_thread_pull_requests":
        return this.listThreadPullRequests(args);
      case "unlink_pull_requests":
        return this.unlinkPullRequests(args);
      case "unlink_pull_request":
        return this.unlinkPullRequest(args);
      case "watch_pull_request":
        return this.setWatching(args, true);
      case "unwatch_pull_request":
        return this.setWatching(args, false);
      case "t3_thread_configure":
        return this.threadConfigure(args);
      case "t3_thread_transfer":
        return this.threadTransfer(args);
      case "t3_worktree_list":
        return this.worktreeList(args);
      case "t3_project_read":
        return this.projectRead(args);
      case "t3_environment_links":
        return {
          environmentId: this.environmentId,
          links: this.environmentLinks.map(({ peer: _peer, ...link }) => link),
          notListed: LINKS_NOT_LISTED,
        };
      default:
        throw new ToolFailure("not_implemented", `${name} is not implemented in fake T3.`);
    }
  }

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  private projectList(args: JsonObject): JsonObject {
    const projects = [...this.projects.values()];
    const cursor = optInt(args.cursor) ?? 0;
    const limit = clamp(optInt(args.limit) ?? 50, 1, 100);
    const page = projects.slice(cursor, cursor + limit);
    for (const project of page) project.identityResolved = true;

    return {
      projects: page.map((project) => this.projectRow(project, null, true)),
      nextCursor: cursor + limit < projects.length ? cursor + limit : null,
    };
  }

  /**
   * Real T3 refuses a default model here. Without `workspaceRoot` it takes only a title and makes
   * `<home>/.t3/projects/<title>` with a README and a git repository; with one, the folder must
   * exist unless `createWorkspaceRootIfMissing` is true.
   */
  private projectCreate(args: JsonObject): JsonObject {
    storedModelSelection("t3_project_create", args.defaultModelSelection);
    const title = String(args.title);
    const given = optString(args.workspaceRoot);
    if (
      given === undefined &&
      (args.scripts !== undefined ||
        args.createWorkspaceRootIfMissing !== undefined ||
        args.defaultModelSelection !== undefined)
    ) {
      throw new ToolFailure(
        "invalid_request",
        "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
      );
    }
    if (given !== undefined && args.defaultModelSelection !== undefined && args.defaultModelSelection !== null) {
      throw new ToolFailure(
        "invalid_request",
        "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
      );
    }

    const root = given !== undefined ? resolve(this.home, given) : join(this.home, ".t3", "projects", title);
    if ([...this.projects.values()].some((project) => project.workspaceRoot === root)) {
      throw new ToolFailure("invalid_request", "The workspace is already registered to a project.");
    }

    let id: string;
    if (given === undefined) {
      id = randomUUID();
      mkdirSync(join(root, ".git"), { recursive: true });
      if (!existsSync(join(root, "README.md"))) writeFileSync(join(root, "README.md"), `# ${title}\n`);
    } else {
      id = `mcp:${randomUUID()}`;
      if (!existsSync(root)) {
        if (args.createWorkspaceRootIfMissing !== true) {
          throw new ToolFailure("orchestration_error", "The operation could not be completed.");
        }

        mkdirSync(root, { recursive: true });
      }
    }
    const project = this.newProject(id, title, root);
    project.remoteUrl = this.clones.get(root) ?? null;
    if (Array.isArray(args.scripts)) project.scripts = structuredClone(args.scripts) as JsonObject[];
    this.projects.set(id, project);

    return this.projectRow(project);
  }

  /**
   * Real T3 validates `defaultModelSelection` and, since v0.1.12-nightly.20261124.5204, saves it in
   * its server settings, where it resolves the project's default model, so the reported default
   * model changes; `null` clears it (T3 deletes the settings entry; not probed live).
   */
  private projectUpdate(args: JsonObject): JsonObject {
    const project = this.requireProject(args.projectId);
    const selection = storedModelSelection("t3_project_update", args.defaultModelSelection);
    const at = nowIso();
    if (selection !== undefined) project.defaultModelSelection = selection;
    if (typeof args.title === "string") project.title = args.title;
    if (typeof args.workspaceRoot === "string") project.workspaceRoot = resolve(this.home, args.workspaceRoot);
    if (typeof args.autoPull === "boolean") project.autoPull = args.autoPull;
    if (args.projectIcon !== undefined)
      project.projectIcon = isRecord(args.projectIcon) ? { ...args.projectIcon } : null;
    if (args.faviconPath !== undefined) project.faviconPath = optString(args.faviconPath) ?? null;
    if (args.defaultThreadEnvMode !== undefined)
      project.defaultThreadEnvMode = optString(args.defaultThreadEnvMode) ?? null;
    if (Array.isArray(args.scripts)) project.scripts = structuredClone(args.scripts) as JsonObject[];
    if (typeof args.pinned === "boolean") project.pinnedAt = args.pinned ? (project.pinnedAt ?? at) : null;
    if (typeof args.archived === "boolean") project.archivedAt = args.archived ? (project.archivedAt ?? at) : null;
    project.updatedAt = at;

    return this.projectRow(project);
  }

  /** Removes the project and its threads; the folder on disk stays. */
  private projectDelete(args: JsonObject): JsonObject {
    const project = this.requireProject(args.projectId);
    const threads = [...this.threads.values()].filter((thread) => thread.projectId === project.id);
    if (threads.length > 0 && args.force !== true) {
      throw new ToolFailure("invalid_request", "The project has threads; pass force: true to delete it.");
    }

    for (const thread of threads) {
      for (const run of thread.runs) this.finishRun(thread, run, "cancelled", false);
      this.threads.delete(thread.threadId);
      this.deletedThreads.add(thread.threadId);
    }
    this.projects.delete(project.id);
    project.updatedAt = nowIso();
    this.notify();

    return this.projectRow(project, project.updatedAt);
  }

  /** A clone is a `.git` marker and a README in the destination; nothing touches the network. */
  private projectClone(args: JsonObject): JsonObject {
    const cwd = resolve(this.home, String(args.destinationPath));
    if (!isEmptyOrMissing(cwd))
      throw new ToolFailure("orchestration_error", "Destination path already exists and is not empty.");

    const remoteUrl = optString(args.remoteUrl);
    const nameWithOwner = optString(args.repository);
    let result: JsonObject;
    if (remoteUrl !== undefined) {
      result = { cwd, remoteUrl, repository: null };
    } else if (args.provider === "github" && nameWithOwner !== undefined && /^[^/\s]+\/[^/\s]+$/.test(nameWithOwner)) {
      const url = `https://github.com/${nameWithOwner}`;
      const sshUrl = `git@github.com:${nameWithOwner}.git`;
      result = {
        cwd,
        remoteUrl: args.protocol === "ssh" ? sshUrl : url,
        repository: { provider: "github", nameWithOwner, url, sshUrl },
      };
    } else {
      throw new ToolFailure("invalid_request", "Pass remoteUrl, or provider 'github' with repository 'owner/name'.");
    }
    mkdirSync(join(cwd, ".git"), { recursive: true });
    writeFileSync(join(cwd, "README"), `Cloned from ${String(result.remoteUrl)}\n`);
    this.clones.set(cwd, String(result.remoteUrl));

    return result;
  }

  /** A trimmed copy of a real catalog for an outside caller; `search` filters models by id or label. */
  private capabilities(args: JsonObject): JsonObject {
    const search = optString(args.search)?.trim().toLowerCase();
    const providers = CAPABILITY_PROVIDERS.map((provider) => structuredClone(provider)).flatMap((provider) => {
      if (!search) return [provider];

      const models = (provider.models as JsonObject[]).filter((model) =>
        [model.id, model.label].some((value) => typeof value === "string" && value.toLowerCase().includes(search)),
      );

      return models.length > 0 ? [{ ...provider, models }] : [];
    });

    return {
      parentThreadId: null,
      inheritedProviderInstanceId: null,
      inheritedModel: null,
      inheritedOptions: [],
      runtimeMode: "full-access",
      interactionMode: "default",
      providers,
      features: { ...CAPABILITY_FEATURES },
    };
  }

  private threadUpdate(args: JsonObject, context: CallContext): JsonObject {
    const action = String(args.action);
    const title = optString(args.title);
    if ((action === "rename") !== (title !== undefined)) {
      throw invalidParams("t3_thread_update", "rename requires title; regenerate_title does not accept one.");
    }
    if (typeof args.threadId !== "string") throw new ToolFailure("target_required", `Pass threadId: ${NOT_IN_THREAD}`);

    const thread = this.requireThread(args.threadId);
    const commandId = `command:mcp:${encodeURIComponent(`client:${context.clientId}`)}:thread-update:${encodeURIComponent(thread.threadId)}:${action}:${optString(args.clientRequestId) ?? randomUUID()}`;
    const previous = this.idempotent.get(commandId);
    if (previous) return previous;

    this.touch(thread);
    if (title !== undefined) {
      thread.title =
        title
          .split(/[\r\n\u2028\u2029]/)
          .map((line) => line.trim())
          .find(Boolean) ?? title;
    } else {
      thread.titleRegeneration = { requestId: commandId, startedAt: thread.updatedAt };
      this.later(this.completionDelayMs, () => {
        if (this.threads.get(thread.threadId) !== thread || thread.titleRegeneration?.requestId !== commandId) return;

        const firstMessage = thread.items.find((item) => item.type === "user_message")?.text.trim();
        thread.title = firstMessage ? firstMessage.slice(0, 40) : REGENERATED_TITLE_FALLBACK;
        thread.titleRegeneration = null;
        this.touch(thread);
        this.notify();
      });
    }
    const result = {
      threadId: thread.threadId,
      action,
      commandId,
      sequence: this.nextSequence(),
      title: thread.title,
      titleRegeneration: thread.titleRegeneration ? { ...thread.titleRegeneration } : null,
      linkedPullRequest: null,
      updatedAt: thread.updatedAt,
    };
    this.idempotent.set(commandId, result);

    return result;
  }

  /**
   * Create (no `scheduledTaskId`) or update. Outside callers are never bound to a thread, so
   * `boundThreadId` is always `null`; `clientRequestId` makes creation idempotent.
   */
  private scheduleTask(args: JsonObject, context: CallContext): JsonObject {
    const scheduledTaskId = optString(args.scheduledTaskId);
    if (scheduledTaskId !== undefined) return this.updateScheduledTask(scheduledTaskId, args);

    const projectId = optString(args.projectId);
    if (projectId === undefined) throw new ToolFailure("target_required", `Pass projectId: ${NOT_IN_THREAD}`);

    // The project needs no default model of its own: T3 falls back to the default model in its
    // settings, which this fake always has. (Real T3 without one fails with `invalid_request`.)
    const project = this.requireProject(projectId);
    const clientRequestId = optString(args.clientRequestId);
    const id =
      clientRequestId !== undefined
        ? `scheduled-task:command:mcp:${encodeURIComponent(`client:${context.clientId}`)}:schedule-task:${clientRequestId}`
        : `scheduled-task:${randomUUID()}`;
    const existing = this.tasks.get(id);
    if (existing) return this.taskView(existing, true);

    const prompt = optString(args.prompt);
    if (prompt === undefined || !isRecord(args.schedule)) {
      throw new ToolFailure("invalid_request", "Pass prompt and schedule to create a scheduled task.");
    }

    return this.taskView(
      this.insertTask(id, {
        title: optString(args.title) ?? prompt.slice(0, 80),
        prompt,
        projectId: project.id,
        schedule: args.schedule,
        enabled: args.enabled !== false,
        freshSession: args.freshSession === true,
      }),
      true,
    );
  }

  private updateScheduledTask(scheduledTaskId: string, args: JsonObject): JsonObject {
    const task = this.requireTask(scheduledTaskId);
    if (typeof args.projectId === "string") task.projectId = this.requireProject(args.projectId).id;
    if (typeof args.title === "string") task.title = args.title;
    if (typeof args.prompt === "string") task.prompt = args.prompt;
    if (typeof args.freshSession === "boolean") task.freshSession = args.freshSession;
    const scheduleChanged = isRecord(args.schedule);
    const enabledChanged = typeof args.enabled === "boolean" && args.enabled !== task.enabled;
    if (isRecord(args.schedule)) this.applySchedule(task, args.schedule);
    if (typeof args.enabled === "boolean") task.enabled = args.enabled;
    if (scheduleChanged || enabledChanged) task.nextRunAt = nextRunAt(task);

    return this.taskView(task);
  }

  private listScheduledTasks(args: JsonObject): JsonObject {
    const projectId = optString(args.projectId);
    const scheduledTaskId = optString(args.scheduledTaskId);

    return {
      tasks: this.sortedTasks()
        .filter((task) => projectId === undefined || task.projectId === projectId)
        .filter((task) => scheduledTaskId === undefined || task.scheduledTaskId === scheduledTaskId)
        .map((task) => {
          const view = this.taskView(task);
          // Since v0.1.16-nightly.20261210.6030 a listing carries `prompt` only when filtered by `scheduledTaskId`.
          if (scheduledTaskId === undefined) delete view.prompt;

          return view;
        }),
    };
  }

  private deleteScheduledTask(args: JsonObject): JsonObject {
    const task = this.requireTask(String(args.scheduledTaskId));
    this.tasks.delete(task.scheduledTaskId);

    return { scheduledTaskId: task.scheduledTaskId, deleted: true };
  }

  /**
   * Starts a new thread in the task's project, even for a disabled task, and runs the prompt
   * through the scripted agent. A project with a `.git` gets a worktree directory; any other runs
   * in place (`worktreePath` null). The run's model here is always the fake's default model; the
   * project's `defaultModelSelection` is not consulted. "succeeded" means started.
   */
  private runScheduledTaskNow(args: JsonObject): JsonObject {
    const task = this.tasks.get(String(args.taskId));
    if (!task) throw new ToolFailure("invalid_request", "The scheduled task was not found.");

    const project = this.requireProject(task.projectId);
    const repository = existsSync(join(project.workspaceRoot, ".git"));
    let worktreePath: string | null = null;
    let branch: string | null = null;
    if (repository) {
      const short = randomBytes(4).toString("hex");
      worktreePath = join(
        this.home,
        ".t3",
        "worktrees",
        basename(project.workspaceRoot),
        `t3-${short}-${randomBytes(8).toString("hex")}`,
      );
      mkdirSync(worktreePath, { recursive: true });
      branch = `t3/${short}`;
    }
    const thread = this.createThread({
      threadId: `thread:project:${encodeURIComponent(project.id)}:${randomUUID()}`,
      projectId: project.id,
      title: task.title,
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection: { ...DEFAULT_MODEL_SELECTION },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath,
      createdAt: nowIso(),
    });
    thread.branch = branch;
    const messageId = `scheduled-task-message:${task.scheduledTaskId}:${Date.now()}:manual`;
    const run = this.newRun(thread, "preparing", task.prompt, messageId);
    this.beginRun(thread, run, "launch", messageId);
    task.lastRunStatus = "succeeded";
    task.runCount += 1;

    return {
      taskId: task.scheduledTaskId,
      threadId: thread.threadId,
      link: this.link(thread.threadId),
      lastRunStatus: task.lastRunStatus,
      lastRunError: null,
      runCount: task.runCount,
      nextRunAt: task.nextRunAt,
    };
  }

  private threadList(args: JsonObject, context: CallContext): JsonObject {
    const projectId = optString(args.projectId);
    if (projectId === undefined && args.allProjects !== true) {
      throw new ToolFailure(
        "target_required",
        "Pass projectId, or allProjects: true for every project. This MCP client is not running inside a T3 thread.",
      );
    }

    const statuses = Array.isArray(args.statuses) ? new Set(args.statuses) : undefined;
    const titleContains = optString(args.titleContains)?.toLowerCase();
    const requestId = optString(args.clientRequestId);
    const launch = requestId === undefined ? undefined : this.idempotent.get(`${context.clientId}:launch:${requestId}`);
    const rows = [...this.threads.values()]
      .filter((thread) => (thread.archivedAt !== null) === (args.archived === true))
      .filter((thread) => requestId === undefined || thread.threadId === launch?.threadId)
      .filter((thread) => projectId === undefined || thread.projectId === projectId)
      .filter((thread) => args.includeSubagents !== false || thread.relationshipToParent !== "subagent")
      .filter((thread) => typeof args.settled !== "boolean" || thread.settled === args.settled)
      .filter((thread) => typeof args.snoozed !== "boolean" || this.isSnoozed(thread) === args.snoozed)
      .filter((thread) => !statuses || statuses.has(threadStatus(thread)))
      .filter((thread) => titleContains === undefined || thread.title.toLowerCase().includes(titleContains))
      .sort(byUpdatedDesc);
    const cursor = optInt(args.cursor) ?? 0;
    const limit = clamp(optInt(args.limit) ?? 50, 1, 100);
    const empty = {
      projectId: projectId ?? null,
      currentThreadId: null,
      threads: [],
      nextCursor: rows.length,
      total: rows.length,
    };
    const threads: JsonObject[] = [];
    let bytes = Buffer.byteLength(JSON.stringify(empty));
    let next = cursor;
    for (const candidate of rows.slice(cursor, cursor + limit)) {
      if (!this.missingThreadListShells.has(candidate.threadId)) {
        const row = this.threadRow(candidate);
        bytes += Buffer.byteLength(JSON.stringify(row)) + (threads.length > 0 ? 1 : 0);
        if (threads.length > 0 && bytes > 30_000) break;

        threads.push(row);
      }
      next++;
    }

    return { ...empty, threads, nextCursor: next < rows.length ? next : null };
  }

  private threadSearch(args: JsonObject): JsonObject {
    const query = String(args.query).trim().toLowerCase();
    const limit = clamp(optInt(args.limit) ?? 50, 1, 50);
    const projectId = optString(args.projectId);
    if (!query) return { currentThreadId: null, matches: [] };

    const candidates = [...this.threads.values()]
      .filter((thread) => thread.archivedAt === null && thread.relationshipToParent !== "subagent")
      .filter((thread) => projectId === undefined || thread.projectId === projectId)
      .sort(byUpdatedDesc);
    const titleMatches = candidates
      .filter((thread) => thread.title.toLowerCase().includes(query))
      .map((thread) => ({
        threadId: thread.threadId,
        projectId: thread.projectId,
        title: thread.title,
        link: this.link(thread.threadId),
        source: "title",
      }));
    const titled = new Set(titleMatches.map((match) => match.threadId));
    const messageMatches: Array<JsonObject & { messageCreatedAt: string }> = [];
    for (const thread of candidates) {
      if (titled.has(thread.threadId)) continue;

      const item = [...thread.items]
        .reverse()
        .find(
          (candidate) =>
            (candidate.type === "user_message" || candidate.type === "assistant_message") &&
            candidate.text.toLowerCase().includes(query),
        );
      if (!item) continue;

      const start = Math.max(0, item.text.toLowerCase().indexOf(query) - 80);
      messageMatches.push({
        threadId: thread.threadId,
        projectId: thread.projectId,
        title: thread.title,
        link: this.link(thread.threadId),
        source: item.type === "user_message" ? "user" : "assistant",
        snippet: item.text.slice(start, start + 240),
        messageCreatedAt: item.updatedAt,
      });
    }
    messageMatches.sort((a, b) =>
      a.messageCreatedAt < b.messageCreatedAt ? 1 : a.messageCreatedAt > b.messageCreatedAt ? -1 : 0,
    );

    return { currentThreadId: null, matches: [...titleMatches, ...messageMatches].slice(0, limit) };
  }

  private threadRead(args: JsonObject): JsonObject {
    const thread = this.requireThread(args.threadId, true);
    const view = args.view === "activity" ? "activity" : "messages";
    const limit = clamp(optInt(args.limit) ?? 10, 1, 100);
    const latest =
      args.afterPosition === undefined &&
      args.itemId === undefined &&
      (args.beforePosition === undefined || Number(args.beforePosition) >= thread.items.length);
    const runLimit = clamp(optInt(args.runLimit) ?? (latest ? 1 : 0), 0, 50);
    const maxChars = clamp(optInt(args.maxCharsPerItem) ?? 500, 1, 20_000);
    const visible = thread.items.filter(
      (item) => view === "activity" || item.type === "user_message" || item.type === "assistant_message",
    );
    const itemId = optString(args.itemId);
    let page: Array<{ item: ItemRecord; offset: number }>;
    let hasMore: boolean;
    if (itemId !== undefined) {
      const item = thread.items.find((candidate) => candidate.itemId === itemId);
      if (!item) throw new ToolFailure("not_found", `Item ${itemId} was not found in thread ${thread.threadId}.`);

      page = [{ item, offset: optInt(args.textOffset) ?? 0 }];
      hasMore = visible.some((candidate) => candidate.position > item.position);
    } else {
      // `afterPosition` (exclusive, -1 for the start) pages forward; `beforePosition` alone returns
      // the `limit` items just before it. With neither, take the latest page, oldest first.
      const afterPosition = optInt(args.afterPosition);
      const beforePosition = optInt(args.beforePosition);
      const range = visible.filter(
        (item) =>
          (afterPosition === undefined || item.position > afterPosition) &&
          (beforePosition === undefined || item.position < beforePosition),
      );
      const selected = afterPosition === undefined ? range.slice(-limit) : range.slice(0, limit);
      page = selected.map((item) => ({ item, offset: 0 }));
      // Whether items follow the page; an empty page before `beforePosition` still has that item on.
      const end = selected.at(-1)?.position ?? (beforePosition !== undefined ? beforePosition - 1 : undefined);
      hasMore = end !== undefined && visible.some((item) => item.position > end);
    }
    const first = page[0]?.item.position;
    const last = page.at(-1)?.item.position;
    const items = page.map(({ item, offset }) => this.renderItem(thread, item, offset, maxChars));

    return {
      thread: this.threadDetail(thread, latest),
      recentRuns: [...thread.runs]
        .reverse()
        .slice(0, runLimit)
        .map((run) => ({
          runId: run.runId,
          ordinal: run.ordinal,
          status: run.status,
          providerInstanceId: run.providerInstanceId,
          model: run.model,
          executedModel: run.model,
          requestedAt: run.requestedAt,
          startedAt: run.startedAt,
          completedAt: run.completedAt,
        })),
      items,
      nextPosition: last ?? null,
      hasMore,
      // The first returned position while earlier items exist; pass it as `beforePosition`.
      ...(first !== undefined && visible.some((item) => item.position < first) ? { earlierPosition: first } : {}),
      ...(items.some((item) => item.textTruncated === true) ? { note: THREAD_READ_TRUNCATED_NOTE } : {}),
    };
  }

  private async threadWait(args: JsonObject, context: CallContext): Promise<JsonObject> {
    const thread = this.requireThread(args.threadId);
    const runId = optString(args.runId);
    // Without `runId`, T3 waits on the run with the highest ordinal, a queued one included.
    const run = runId !== undefined ? thread.runs.find((candidate) => candidate.runId === runId) : thread.runs.at(-1);
    if (runId !== undefined && !run) throw new ToolFailure("not_found", `Run ${runId} was not found.`);
    if (!run) return { threadId: thread.threadId, runId: null, status: "idle", timedOut: false };

    // T3 caps waits at 45 seconds (MAX_WAIT_TIMEOUT_MS).
    const timeoutMs = clamp(typeof args.timeoutMs === "number" ? args.timeoutMs : 30_000, 0, 45_000);
    const timedOut = await this.waitForRun(run, timeoutMs, context.signal);

    // `untilOutput` also waits for the output a run owes; the fake submits it as the run completes.
    return {
      threadId: thread.threadId,
      runId: run.runId,
      status: run.status,
      timedOut,
      ...(run.output ? { output: run.output } : {}),
    };
  }

  private threadLaunch(args: JsonObject, context: CallContext): JsonObject {
    const scratch = args.scratch === true;
    const projectId = optString(args.projectId);
    if (scratch && (projectId !== undefined || args.workspaceStrategy !== undefined)) {
      throw new ToolFailure("invalid_request", "`scratch` cannot be combined with `projectId` or `workspaceStrategy`.");
    }
    if (!scratch && projectId === undefined) {
      throw new ToolFailure("target_required", `Pass projectId or scratch: ${NOT_IN_THREAD}`);
    }

    const clientRequestId = optString(args.clientRequestId);
    const key = clientRequestId !== undefined ? `${context.clientId}:launch:${clientRequestId}` : undefined;
    const previous = key !== undefined ? this.idempotent.get(key) : undefined;
    if (previous) return this.launchResult(this.threads.get(String(previous.threadId)));

    const project = this.projects.get(scratch ? this.scratchProjectId : (projectId ?? ""));
    if (!project) throw new ToolFailure("not_found", `Project ${projectId} was not found.`);

    const threadId =
      clientRequestId !== undefined
        ? `mcp:launch:${sha256Hex(`client:${context.clientId}:${clientRequestId}`)}`
        : `mcp:${randomUUID()}`;
    const message = optString(args.message);
    const selection: JsonObject = isRecord(args.modelSelection) ? args.modelSelection : DEFAULT_MODEL_SELECTION;
    const { options, ...model } = selection;
    const thread = this.createThread({
      threadId,
      projectId: project.id,
      title: String(args.title),
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection: { ...model, ...normalizedThreadOptions(options) },
      runtimeMode: optString(args.runtimeMode) ?? "full-access",
      interactionMode: optString(args.interactionMode) ?? "default",
      worktreePath: scratch
        ? join(
            project.workspaceRoot,
            `${nowIso().slice(0, 10)}-${slug(message ?? String(args.title))}-${sha256Hex(threadId).slice(-8)}`,
          )
        : null,
      createdAt: nowIso(),
    });
    if (message) {
      const run = this.newRun(
        thread,
        "preparing",
        message,
        threadId,
        isRecord(args.outputSchema) ? args.outputSchema : undefined,
      );
      this.beginRun(thread, run, "launch");
    }
    if (key !== undefined) this.idempotent.set(key, { threadId });

    return this.launchResult(thread);
  }

  private launchResult(thread: ThreadRecord | undefined): JsonObject {
    if (!thread) throw new ToolFailure("not_found", "Thread was not found.");

    const run = thread.runs[0];

    return {
      threadId: thread.threadId,
      link: this.link(thread.threadId),
      projectId: thread.projectId,
      modelSelection: thread.modelSelection,
      runId: run?.runId ?? null,
      status: run?.status ?? null,
    };
  }

  private threadSend(args: JsonObject, context: CallContext): JsonObject {
    const thread = this.requireThread(args.threadId);
    if (isReadOnlySubagent(thread)) {
      const hint = thread.parentThreadId
        ? ` To change its work, message its parent thread ${thread.parentThreadId}.`
        : "";
      throw new ToolFailure(
        "thread_not_sendable",
        `Nothing was sent: thread ${thread.threadId} is a subagent its provider runs, so it is read-only. Do not send to it again. t3_thread_read shows its work.${hint}`,
      );
    }

    const message = String(args.message);
    const clientRequestId = optString(args.clientRequestId);
    const key =
      clientRequestId !== undefined ? `${context.clientId}:send:${thread.threadId}:${clientRequestId}` : undefined;
    const previous = key !== undefined ? this.idempotent.get(key) : undefined;
    if (previous) {
      const run = thread.runs.find((candidate) => candidate.runId === previous.runId);

      return { ...previous, status: run?.status ?? previous.status };
    }

    const messageId = `message:mcp:${encodeURIComponent(`client:${context.clientId}`)}:thread-send:${clientRequestId ?? randomUUID()}`;
    const outputSchema = isRecord(args.outputSchema) ? args.outputSchema : undefined;
    const requestedMode = optString(args.mode) ?? "auto";
    // A send that asks for `outputSchema` never steers: T3 queues a steer or restart instead.
    const mode = outputSchema && (requestedMode === "steer" || requestedMode === "restart") ? "queue" : requestedMode;
    const active = activeRun(thread);
    let run: RunRecord;
    let delivery: "started" | "queued" | "steered" | "restarted";
    if (mode === "steer" || (mode === "auto" && !outputSchema && active && STEERABLE_RUN_STATUSES.has(active.status))) {
      if (!active || !STEERABLE_RUN_STATUSES.has(active.status)) {
        throw new ToolFailure(
          "thread_not_sendable",
          `Thread ${thread.threadId} has no running turn that can be steered. Send with mode: "auto" or "queue" to start a new turn there.`,
        );
      }

      this.addUserItem(thread, active.runId, messageId, message);
      this.touch(thread);
      run = active;
      delivery = "steered";
    } else if ((mode === "queue" || mode === "auto") && active) {
      run = this.newRun(thread, "queued", message, messageId, outputSchema);
      thread.queue.push(run.runId);
      this.touch(thread);
      delivery = "queued";
    } else {
      if (mode === "restart" && active) this.finishRun(thread, active, "cancelled", false);
      run = this.newRun(thread, "starting", message, messageId, outputSchema);
      this.beginRun(thread, run, "send");
      delivery = mode === "restart" && active ? "restarted" : "started";
    }
    const result = {
      threadId: thread.threadId,
      link: this.link(thread.threadId),
      messageId,
      runId: run.runId,
      status: run.status,
      delivery,
      ...(delivery === "steered" ? { read: false } : {}),
    };
    if (key !== undefined) this.idempotent.set(key, result);

    return result;
  }

  private threadInterrupt(args: JsonObject, context: CallContext): JsonObject {
    const thread = this.requireThread(args.threadId);
    const clientRequestId = optString(args.clientRequestId);
    const key =
      clientRequestId !== undefined ? `${context.clientId}:interrupt:${thread.threadId}:${clientRequestId}` : undefined;
    const previous = key !== undefined ? this.idempotent.get(key) : undefined;
    if (previous) return previous;

    if (args.stop === true) {
      for (const queuedRunId of thread.queue) this.removeQueued(thread, queuedRunId);
    }
    const runId = optString(args.runId);
    const run = runId !== undefined ? thread.runs.find((candidate) => candidate.runId === runId) : activeRun(thread);
    if (runId !== undefined && !run) throw new ToolFailure("not_found", `Run ${runId} was not found.`);

    let result: JsonObject;
    if (!run) {
      result = { threadId: thread.threadId, runId: null, status: "no_active_run" };
    } else if (TERMINAL_RUN_STATUSES.has(run.status)) {
      result = { threadId: thread.threadId, runId: run.runId, status: run.status };
    } else if (thread.queue.includes(run.runId)) {
      this.removeQueued(thread, run.runId);
      result = { threadId: thread.threadId, runId: run.runId, status: "interrupt_requested" };
    } else {
      if (!run.interruptRequested) {
        run.interruptRequested = true;
        this.clearTimers(run);
        this.after(run, Math.max(STEP_MS, this.completionDelayMs), () => this.finishRun(thread, run, "cancelled"));
      }
      result = { threadId: thread.threadId, runId: run.runId, status: "interrupt_requested" };
    }
    if (result.status === "interrupt_requested") this.touch(thread);
    if (key !== undefined) this.idempotent.set(key, result);

    return result;
  }

  private pendingRequest(args: JsonObject): JsonObject {
    const thread = this.requireTargetThread(args.threadId);
    const questions = thread.runs.flatMap((run) => run.questions.map((question) => ({ run, question })));
    if (args.action === "list") return { requestIds: questions.map(({ question }) => question.requestId) };

    const requestId = optString(args.requestId);
    if (requestId === undefined) throw new ToolFailure("invalid_request", "Pass requestId.");

    const found = questions.find(({ question }) => question.requestId === requestId);
    if (!found) throw new ToolFailure("not_found", `Pending request ${requestId} was not found.`);

    const { run, question } = found;
    if (args.action === "read") {
      return {
        requestId: question.requestId,
        questions: [
          {
            id: question.id,
            header: question.header,
            question: question.question,
            options: question.options.map((label) => ({ label, description: `Pick ${label}` })),
            multiSelect: false,
          },
        ],
      };
    }

    const answers = args.answers;
    if (!isRecord(answers)) throw new ToolFailure("invalid_request", "Pass answers keyed by question id.");

    const answer = answers[question.id];
    const text =
      typeof answer === "string"
        ? answer
        : Array.isArray(answer) && answer.every((value) => typeof value === "string")
          ? answer.join(", ")
          : undefined;
    if (text === undefined)
      throw new ToolFailure("invalid_request", `Missing an answer for question ${JSON.stringify(question.id)}.`);

    run.questions = run.questions.filter((candidate) => candidate !== question);
    if (run.questions.length === 0 && (run.script.kind === "ask" || run.script.kind === "static")) {
      this.after(run, this.completionDelayMs, () => this.completeWithReply(thread, run, text));
    }
    this.touch(thread);

    this.publishThreadEvent(thread, "thread.input_resolved", {
      requestId,
      kind: "user_input",
      resolution: "resolved",
    });

    return { sequence: this.nextSequence() };
  }

  private threadOrganize(args: JsonObject): JsonObject {
    const thread = this.requireTargetThread(args.threadId);
    const at = nowIso();
    switch (args.action) {
      case "pin":
        thread.pinnedAt = at;
        break;
      case "unpin":
        thread.pinnedAt = null;
        break;
      case "snooze": {
        const until = optString(args.snoozedUntil) ?? "9999-12-31T23:59:59.000Z";
        if (Number.isNaN(Date.parse(until))) {
          throw new ToolFailure("invalid_request", "Pass an ISO-8601 `snoozedUntil`.");
        }

        thread.snoozedUntil = new Date(until).toISOString();
        break;
      }
      case "unsnooze":
        thread.snoozedUntil = null;
        break;
      case "settle":
        thread.settled = true;
        thread.settledAt = at;
        break;
      case "unsettle":
        thread.settled = false;
        thread.settledAt = null;
        break;
      case "archive":
        thread.archivedAt ??= at;
        if (!thread.settled) {
          thread.settled = true;
          thread.settledAt = at;
        }
        break;
      case "unarchive":
        thread.archivedAt = null;
        break;
      case "mark_unread":
        thread.unread = true;
        break;
    }
    this.touch(thread);

    return { sequence: this.nextSequence() };
  }

  private queue(args: JsonObject): JsonObject {
    const thread = this.requireTargetThread(args.threadId);
    const queued = thread.queue
      .map((runId) => thread.runs.find((run) => run.runId === runId))
      .filter((run): run is RunRecord => run !== undefined);
    const view = (run: RunRecord, maxChars: number) => ({
      queuedRunId: run.runId,
      text: (run.message ?? "").slice(0, maxChars),
      truncated: (run.message ?? "").length > maxChars,
    });
    if (args.action === "list") {
      const cursor = optInt(args.cursor) ?? 0;
      const limit = clamp(optInt(args.limit) ?? 50, 1, 100);

      return {
        items: queued.slice(cursor, cursor + limit).map((run) => view(run, 1000)),
        nextCursor: cursor + limit < queued.length ? cursor + limit : null,
      };
    }

    const queuedRunId = optString(args.queuedRunId);
    if (queuedRunId === undefined) throw new ToolFailure("invalid_request", "Pass queuedRunId.");

    const run = queued.find((candidate) => candidate.runId === queuedRunId);
    if (!run) throw new ToolFailure("not_found", `Run ${queuedRunId} is not queued.`);

    switch (args.action) {
      case "read":
        return view(run, 16_000);
      case "edit": {
        const text = optString(args.text);
        if (text === undefined) throw new ToolFailure("invalid_request", "Pass text.");

        run.message = text;
        run.script = scriptFor(text, this.sleepScaleMs);
        break;
      }
      case "cancel":
        this.removeQueued(thread, run.runId);
        break;
      case "reorder": {
        // Like T3: the key is required, `null` means the end, and any other target must be another
        // queued message. Nothing changes when the call is refused.
        if (args.beforeRunId === undefined)
          throw new ToolFailure("invalid_request", "This action needs `beforeRunId`.");

        const before = args.beforeRunId;
        const others = thread.queue.filter((runId) => runId !== run.runId);
        const index = before === null ? others.length : typeof before === "string" ? others.indexOf(before) : -1;
        if (index < 0) throw new ToolFailure("orchestration_error", `Queue target ${String(before)} is not queued.`);

        const reordered = [...others.slice(0, index), run.runId, ...others.slice(index)];
        // T3 refuses a reorder that changes no queue position.
        if (reordered.every((runId, position) => runId === thread.queue[position]))
          throw new ToolFailure("orchestration_error", "Command produced no domain events.");

        thread.queue = reordered;
        break;
      }
      case "promote_to_steer": {
        const active = activeRun(thread);
        const target = optString(args.targetRunId);
        if (
          !active ||
          !STEERABLE_RUN_STATUSES.has(active.status) ||
          (target !== undefined && target !== active.runId)
        ) {
          throw new ToolFailure(
            "thread_not_sendable",
            `Thread ${thread.threadId} has no running turn that can be steered.`,
          );
        }

        this.removeQueued(thread, run.runId);
        this.addUserItem(thread, active.runId, run.messageId ?? randomUUID(), run.message ?? "");
        break;
      }
    }
    this.touch(thread);

    return { sequence: this.nextSequence() };
  }

  // ---------------------------------------------------------------------------
  // Project and scheduled-task model
  // ---------------------------------------------------------------------------

  // -- pull requests ---------------------------------------------------------

  /** T3's pull-request tools answer in plain text, not with its failure JSON. */
  private pullRequestThread(threadId: unknown): ThreadRecord {
    if (typeof threadId !== "string") throw new TextFailure(`Pass threadId: ${NOT_IN_THREAD}`);

    const thread = this.threads.get(threadId);
    if (!thread) throw new TextFailure(`Thread ${threadId} was not found.${OTHER_ENVIRONMENT_HINT}`);

    return thread;
  }

  /**
   * A pull request named by `url`, or by `repository` and `number` with `host`. Without `host` the
   * fake answers `github.com` for any project with a remote: like `repositoryIdentity`, it models
   * GitHub remotes only.
   */
  private pullRequestTarget(args: JsonObject, thread?: ThreadRecord): PullRequestTarget {
    const url = optString(args.url);
    const repository = optString(args.repository);
    const number = optInt(args.number);
    if (url !== undefined) {
      const target = parsePullRequestUrl(url);
      if (target) return target;

      // Since v0.1.15 T3 keeps a review URL of a forge it does not know, keyed by the URL's host and
      // the explicit repository and number. A known forge's URLs all parse, so one that does not is
      // refused; the fake models GitHub as the only known forge, as `repositoryIdentity` does.
      const parsed = URL.parse(url);
      if (
        parsed === null ||
        (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
        parsed.host.toLowerCase() === "github.com" ||
        repository === undefined ||
        number === undefined
      )
        throw new TextFailure(
          "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.",
        );

      return { host: parsed.host.toLowerCase(), repository: repository.toLowerCase(), number, url };
    }

    const remote = thread ? this.projects.get(thread.projectId)?.remoteUrl : null;
    // A number alone means one in the project's own repository, unless `host` names another server.
    const askedHost = optString(args.host);
    const onProjectHost = askedHost === undefined || URL.parse(`https://${askedHost}`)?.hostname === "github.com";
    const named = repository ?? (remote && onProjectHost ? ownerAndName(remote) : undefined);
    if (named === undefined || number === undefined)
      throw new TextFailure("Pass url, or number and repository (default: this project's).");

    // T3 keys a link by its lower-cased host, as `parsePullRequestUrl` does for a URL.
    const host = (askedHost ?? (remote ? "github.com" : undefined))?.toLowerCase();
    if (host === undefined) throw new TextFailure("This thread's project has no recognised remote. Pass host or url.");

    return { host, repository: named.toLowerCase(), number, url: `https://${host}/${named}/pull/${number}` };
  }

  private factsOf(target: PullRequestTarget): PullRequestFacts {
    return (
      this.pullRequestFacts.get(pullRequestKey(target)) ?? {
        state: "open",
        title: `Pull request ${target.number}`,
        headBranch: `patch-${target.number}`,
        baseBranch: "main",
        isDraft: false,
      }
    );
  }

  private sortedLinks(thread: ThreadRecord): PullRequestLink[] {
    return [...thread.pullRequests].sort((a, b) => a.linked - b.linked);
  }

  private pullRequestEntry(link: PullRequestLink): JsonObject {
    return {
      host: link.host,
      repository: link.repository,
      number: link.number,
      url: link.url,
      source: "agent",
      watching: link.watchStartedAt !== null,
      ...this.factsOf(link),
      stack: null,
    };
  }

  private threadPullRequestEntry(link: PullRequestLink): JsonObject {
    return {
      host: link.host,
      repository: link.repository,
      number: link.number,
      url: link.url,
      source: "agent",
      state: this.factsOf(link).state,
      watching: link.watchStartedAt !== null,
      watchStartedAt: link.watchStartedAt,
    };
  }

  private linkPullRequests(args: JsonObject): JsonObject {
    const thread = this.pullRequestThread(args.threadId);
    const targets: PullRequestTarget[] = [];
    const invalidUrls: string[] = [];
    for (const url of Array.isArray(args.urls) ? args.urls : []) {
      const target = typeof url === "string" ? parsePullRequestUrl(url) : undefined;
      if (!target) invalidUrls.push(String(url));
      else if (!targets.some((seen) => pullRequestKey(seen) === pullRequestKey(target))) targets.push(target);
    }
    const isLinked = (target: PullRequestTarget): boolean =>
      thread.pullRequests.some((link) => pullRequestKey(link) === pullRequestKey(target));
    const alreadyLinked = targets.filter(isLinked);
    const fresh = targets.filter((target) => !isLinked(target));
    for (const target of fresh)
      thread.pullRequests.push({ ...target, watchStartedAt: null, linked: ++this.linkCounter });

    return {
      linked: numbersByRepository(fresh),
      alreadyLinked: numbersByRepository(alreadyLinked),
      linkedCount: targets.length,
      ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      // What T3 tells a delegated child to report to its parent.
      ...(thread.relationshipToParent === "subagent"
        ? { next: "End your reply with: PR <full URL>, head <SHA>, checks and reviews <state>." }
        : {}),
    };
  }

  private listThreadPullRequests(args: JsonObject): JsonObject {
    const thread = this.pullRequestThread(args.threadId);
    const states = Array.isArray(args.states) ? args.states : undefined;
    const cursor = optString(args.cursor);
    // T3 lists a pull request it has not read yet as open for the `states` filter.
    const after = this.sortedLinks(thread)
      .filter((link) => states === undefined || states.includes(this.factsOf(link).state ?? "open"))
      .filter((link) => cursor === undefined || link.linked > Number(cursor));
    const page = after.slice(0, PULL_REQUEST_PAGE_SIZE);

    return {
      pullRequests: page.map((link) => this.pullRequestEntry(link)),
      chains: page.map((link) => ({ kind: "derived", numbers: [link.number] })),
      nextCursor: after.length > page.length ? String(page.at(-1)!.linked) : null,
    };
  }

  private unlinkPullRequests(args: JsonObject): JsonObject {
    const thread = this.pullRequestThread(args.threadId);
    const states = Array.isArray(args.states) ? args.states : [];
    const matching = this.sortedLinks(thread).flatMap((link) => {
      const state = this.factsOf(link).state;

      return state !== null && states.includes(state) ? [{ link, state }] : [];
    });
    const removed = new Set(matching.map(({ link }) => link));
    const before = thread.pullRequests.length;
    thread.pullRequests = thread.pullRequests.filter((link) => !removed.has(link));
    const groups = new Map<string, { host: string; repository: string; state: PullRequestState; numbers: number[] }>();
    for (const { link, state } of matching) {
      const key = `${link.host}/${link.repository}/${state}`;
      const group = groups.get(key) ?? { host: link.host, repository: link.repository, state, numbers: [] };
      group.numbers.push(link.number);
      groups.set(key, group);
    }

    return { unlinked: [...groups.values()], unlinkedCount: matching.length, remaining: before - matching.length };
  }

  /** Unlinks one pull request whatever its state; its watch goes with the link. */
  private unlinkPullRequest(args: JsonObject): JsonObject {
    const thread = this.pullRequestThread(args.threadId);
    const target = this.pullRequestTarget(args, thread);
    const remaining = thread.pullRequests.filter((link) => pullRequestKey(link) !== pullRequestKey(target));
    const wasLinked = remaining.length < thread.pullRequests.length;
    thread.pullRequests = remaining;

    return { host: target.host, repository: target.repository, number: target.number, wasLinked };
  }

  /**
   * Watching links the pull request first. One that already merged or closed is neither watched
   * nor linked: T3 answers `watching: false` with its `state` and a `next` that tells the agent to
   * end its turn. T3 checks a merged state it knows of on every watch, but reads the pull request
   * for a closed one only when it is not watched yet. Unwatching never links. A watch that starts
   * (one not watched yet) also reports the checks state T3 read then, as `checksState`, when the
   * host has one (since v0.1.12-nightly.20261123.5124). A snoozed thread also gets `snoozedUntil`.
   */
  private setWatching(args: JsonObject, watching: boolean): JsonObject {
    const thread = this.pullRequestThread(args.threadId);
    // Since v0.1.18-nightly.20261224.6746 a call that names no pull request means the branch's.
    const named = ["url", "repository", "number", "host"].some((key) => args[key] !== undefined);
    const target = named ? this.pullRequestTarget(args, thread) : thread.branchPullRequest;
    if (!target)
      throw new TextFailure("This thread's branch has no known PR. Pass number, or open one with pull_request_create.");
    if (watching && thread.relationshipToParent === "subagent") {
      throw new TextFailure(
        "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.",
      );
    }

    let link = thread.pullRequests.find((entry) => pullRequestKey(entry) === pullRequestKey(target));
    const wasWatching = link?.watchStartedAt != null;
    if (watching) {
      const { state } = this.factsOf(target);
      if (state === "merged" || (state === "closed" && !wasWatching)) {
        return {
          host: target.host,
          repository: target.repository,
          number: target.number,
          url: target.url,
          watching: false,
          wasWatching,
          state,
          next: `This PR is already ${state}, so there is nothing to watch. Report that and end your turn.`,
        };
      }

      if (!link) {
        link = { ...target, watchStartedAt: null, linked: ++this.linkCounter };
        thread.pullRequests.push(link);
      }
    }
    if (link) link.watchStartedAt = watching ? (link.watchStartedAt ?? nowIso()) : null;
    const checksState = watching && !wasWatching ? this.pullRequestChecks.get(pullRequestKey(target)) : undefined;

    return {
      host: target.host,
      repository: target.repository,
      number: target.number,
      url: target.url,
      watching: link?.watchStartedAt != null,
      wasWatching,
      ...(checksState ? { checksState } : {}),
      // Since v0.1.16-nightly.20261210.6030, so a caller knows the thread is not back in the inbox yet.
      ...(this.isSnoozed(thread) ? { snoozedUntil: thread.snoozedUntil } : {}),
    };
  }

  // -- thread configuration and context transfer -----------------------------

  /** T3 checks the provider instance but not the model id. */
  private threadConfigure(args: JsonObject): JsonObject {
    const thread = this.requireTargetThread(args.threadId);
    if (args.modelSelection === undefined) {
      return {
        threadId: thread.threadId,
        modelSelection: structuredClone(thread.modelSelection),
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
      };
    }

    const selection = args.modelSelection as JsonObject;
    const instanceId = selection.instanceId ?? selection.provider ?? thread.providerInstanceId;
    if (!CAPABILITY_PROVIDERS.some((provider) => provider.providerInstanceId === instanceId)) {
      throw new ToolFailure("orchestration_error", "The operation could not be completed.");
    }

    thread.modelSelection = {
      instanceId,
      model: String(selection.model),
      ...normalizedThreadOptions(selection.options),
    };
    thread.providerInstanceId = String(instanceId);
    thread.model = String(selection.model);
    this.touch(thread);

    return { sequence: this.nextSequence() };
  }

  private threadTransfer(args: JsonObject): JsonObject {
    const source = this.requireTargetThread(args.threadId);
    if (args.action === "status") {
      return {
        transfers: this.contextTransfers
          .filter(
            (transfer) => transfer.sourceThreadId === source.threadId || transfer.targetThreadId === source.threadId,
          )
          .map((transfer) => ({ ...transfer })),
      };
    }

    const record = (type: "fork" | "merge_back", targetThreadId: string): void => {
      const part = (id: string): string => encodeURIComponent(id);
      this.contextTransfers.push({
        id: `context-transfer:type:${type}:source-thread:${part(source.threadId)}:target-thread:${part(targetThreadId)}:${randomUUID()}`,
        sourceThreadId: source.threadId,
        targetThreadId,
        status: "pending",
      });
    };
    if (args.action === "merge_back") {
      const targetThreadId = optString(args.targetThreadId);
      if (targetThreadId === undefined) throw new ToolFailure("invalid_request", "This action needs `targetThreadId`.");

      const target = this.threads.get(targetThreadId);
      if (!target) throw new ToolFailure("thread_not_found", `The thread was not found.${OTHER_ENVIRONMENT_HINT}`);
      if (!source.runs.some((run) => TERMINAL_RUN_STATUSES.has(run.status))) {
        throw new ToolFailure(
          "orchestration_error",
          "No stable source run was found for merge-back source latest_stable.",
        );
      }
      if (target.projectId !== source.projectId)
        throw new ToolFailure("orchestration_error", "The operation could not be completed.");

      record("merge_back", target.threadId);
      this.touch(target);

      return { sequence: this.nextSequence(), targetThreadId: target.threadId };
    }

    const sourcePoint = isRecord(args.sourcePoint) ? args.sourcePoint.type : undefined;
    if (
      (sourcePoint === undefined || sourcePoint === "latest_stable") &&
      !source.runs.some((run) => run.status === "completed")
    ) {
      throw new ToolFailure("orchestration_error", "No stable source run was found for fork source latest_stable.");
    }

    // A fork copies the source's history and setup; it is idle until it gets a message.
    const fork = this.createThread({
      threadId: `mcp:${randomUUID()}:fork`,
      projectId: source.projectId,
      title: optString(args.title) ?? source.title,
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection: structuredClone(source.modelSelection),
      runtimeMode: source.runtimeMode,
      interactionMode: source.interactionMode,
      worktreePath: source.worktreePath,
      createdAt: nowIso(),
    });
    fork.branch = source.branch;
    fork.parentThreadId = source.threadId;
    fork.relationshipToParent = "fork";
    fork.items = source.items.map((item) => ({ ...item, runId: null }));
    record("fork", fork.threadId);

    return { sequence: this.nextSequence(), targetThreadId: fork.threadId };
  }

  // -- worktrees and projects ------------------------------------------------

  private worktreeList(args: JsonObject): JsonObject {
    const thread = this.requireTargetThread(args.threadId);
    const project = this.projects.get(thread.projectId);
    if (!project) throw new ToolFailure("invalid_request", "The project was not found.");
    if (!existsSync(join(project.workspaceRoot, ".git"))) {
      return { refs: [], isRepo: false, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 };
    }

    const names = [...new Set(["main", ...project.branches, ...(thread.branch ? [thread.branch] : [])])];
    const query = optString(args.query)?.toLowerCase();
    const refs = names
      .filter((name) => query === undefined || name.toLowerCase().includes(query))
      .map((name) => {
        const own = name === thread.branch;
        const current = own || (thread.branch === null && name === "main");

        return {
          name,
          isRemote: false,
          current,
          isDefault: name === "main",
          worktreePath: own ? thread.worktreePath : name === "main" ? project.workspaceRoot : null,
        };
      });
    const cursor = optInt(args.cursor) ?? 0;
    const limit = clamp(optInt(args.limit) ?? 100, 1, 200);

    return {
      isAtRepositoryRoot: true,
      refs: refs.slice(cursor, cursor + limit),
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: cursor + limit < refs.length ? cursor + limit : null,
      totalCount: refs.length,
    };
  }

  private projectRead(args: JsonObject): JsonObject {
    const project = this.projects.get(String(args.projectId));
    if (!project) throw new ToolFailure("invalid_request", "The project was not found.");

    return this.projectRow(project);
  }

  private newProject(id: string, title: string, workspaceRoot: string): ProjectRecord {
    const at = nowIso();

    return {
      id,
      title,
      workspaceRoot,
      faviconPath: null,
      projectIcon: null,
      defaultModelSelection: null,
      defaultThreadEnvMode: null,
      autoPull: false,
      scripts: [],
      trackedFolders: [],
      pinnedAt: null,
      archivedAt: null,
      createdAt: at,
      updatedAt: at,
      branches: [],
      remoteUrl: null,
      originUrl: null,
      identityResolved: false,
      unparsedRemote: false,
    };
  }

  /** `listed`: the row of a project listing, which carries the resolved repository identity. */
  private projectRow(project: ProjectRecord, deletedAt: string | null = null, listed = false): JsonObject {
    const identified = project.remoteUrl !== null && (listed || project.identityResolved);

    return {
      id: project.id,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: identified
        ? {
            ...repositoryIdentity(project.remoteUrl!, project.workspaceRoot, project.originUrl),
            ...(project.unparsedRemote
              ? { canonicalKey: project.remoteUrl!.toLowerCase().replace(/\.git$/, ""), provider: "unknown" }
              : {}),
          }
        : null,
      faviconPath: project.faviconPath,
      projectIcon: project.projectIcon ? { ...project.projectIcon } : null,
      defaultModelSelection: project.defaultModelSelection ? structuredClone(project.defaultModelSelection) : null,
      defaultThreadEnvMode: project.defaultThreadEnvMode,
      autoPull: project.autoPull,
      scripts: structuredClone(project.scripts),
      trackedFolders: structuredClone(project.trackedFolders),
      pinnedAt: project.pinnedAt,
      archivedAt: project.archivedAt,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      deletedAt,
    };
  }

  private requireProject(projectId: unknown): ProjectRecord {
    const project = this.projects.get(String(projectId));
    if (!project) throw new ToolFailure("invalid_request", `Project ${String(projectId)} was not found.`);

    return project;
  }

  private insertTask(
    scheduledTaskId: string,
    input: {
      title: string;
      prompt: string;
      projectId: string;
      schedule: JsonObject;
      enabled: boolean;
      freshSession: boolean;
    },
  ): ScheduledTaskRecord {
    const task: ScheduledTaskRecord = {
      scheduledTaskId,
      title: input.title,
      prompt: input.prompt,
      enabled: input.enabled,
      projectId: input.projectId,
      freshSession: input.freshSession,
      schedule: {},
      nextRunAt: null,
      lastRunStatus: "never",
      runCount: 0,
      webhookUrl: null,
      webhookSignature: null,
      created: ++this.taskCounter,
    };
    this.applySchedule(task, input.schedule);
    task.nextRunAt = nextRunAt(task);
    this.tasks.set(scheduledTaskId, task);

    return task;
  }

  /** Stores a normalized schedule; webhook tasks keep (or get) their URL, others drop it. */
  private applySchedule(task: ScheduledTaskRecord, schedule: JsonObject): void {
    task.schedule = normalizeSchedule(schedule);
    if (task.schedule.type === "webhook") {
      task.webhookUrl ??= `${WEBHOOK_URL_PREFIX}${secret(24)}`;
      task.webhookSignature = task.schedule.signature ? "set" : "none";
    } else {
      task.webhookUrl = null;
      task.webhookSignature = null;
    }
  }

  /**
   * Only the creation result carries `webhookUrl` (it holds the access token); updates and
   * listings carry `webhookSignature` alone, unless `returnWebhookUrlEverywhere` is on.
   */
  private taskView(task: ScheduledTaskRecord, withWebhookUrl = this.webhookUrlEverywhere): JsonObject {
    return {
      scheduledTaskId: task.scheduledTaskId,
      title: task.title,
      prompt: task.prompt,
      enabled: task.enabled,
      projectId: task.projectId,
      boundThreadId: null,
      freshSession: task.freshSession,
      // The fake creates only unbound tasks, which always queue.
      sendMode: "queue",
      schedule: structuredClone(task.schedule),
      nextRunAt: task.nextRunAt,
      lastRunStatus: task.lastRunStatus,
      ...(task.schedule.type === "webhook"
        ? { ...(withWebhookUrl ? { webhookUrl: task.webhookUrl } : {}), webhookSignature: task.webhookSignature }
        : {}),
    };
  }

  private sortedTasks(): ScheduledTaskRecord[] {
    return [...this.tasks.values()].sort((a, b) => b.created - a.created);
  }

  private requireTask(scheduledTaskId: string): ScheduledTaskRecord {
    const task = this.tasks.get(scheduledTaskId);
    if (!task) throw new ToolFailure("task_not_found", `Scheduled task ${scheduledTaskId} was not found.`);

    return task;
  }

  // ---------------------------------------------------------------------------
  // Thread model
  // ---------------------------------------------------------------------------

  private createThread(input: {
    threadId: string;
    projectId: string;
    title: string;
    createdBy: CreatedBy;
    creationSource: CreationSource;
    modelSelection: JsonObject;
    runtimeMode: string;
    interactionMode: string;
    worktreePath: string | null;
    createdAt: string;
  }): ThreadRecord {
    const selection = input.modelSelection;
    const thread: ThreadRecord = {
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.title,
      createdBy: input.createdBy,
      creationSource: input.creationSource,
      modelSelection: selection,
      providerInstanceId: String(selection.instanceId ?? selection.provider ?? DEFAULT_MODEL_SELECTION.instanceId),
      model: String(selection.model ?? DEFAULT_MODEL_SELECTION.model),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
      branch: null,
      worktreePath: input.worktreePath,
      parentThreadId: null,
      relationshipToParent: null,
      archivedAt: null,
      settled: false,
      settledAt: null,
      snoozedUntil: null,
      pinnedAt: null,
      unread: false,
      titleRegeneration: null,
      pullRequests: [],
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      touched: ++this.touchCounter,
      runs: [],
      queue: [],
      items: [],
      nextOrdinal: 1,
      handoff: null,
      branchPullRequest: null,
    };
    this.threads.set(thread.threadId, thread);

    return thread;
  }

  private newRun(
    thread: ThreadRecord,
    status: RunStatus,
    message: string | null,
    messageId: string | null,
    outputSchema?: JsonObject,
  ): RunRecord {
    const ordinal = thread.nextOrdinal++;
    const run: RunRecord = {
      runId: `run:thread:${encodeURIComponent(thread.threadId)}:ordinal:${ordinal}`,
      ordinal,
      status,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
      requestedAt: nowIso(),
      startedAt: null,
      completedAt: null,
      message,
      messageId,
      script: message === null ? { kind: "static" } : scriptFor(message, this.sleepScaleMs),
      questions: [],
      approvals: 0,
      interruptRequested: false,
      commandItem: null,
      timers: new Set(),
      ...(outputSchema ? { outputSchema } : {}),
    };
    thread.runs.push(run);

    return run;
  }

  /**
   * Starts a run created as `preparing` (launch or scheduled run) or `starting` (send or dequeue).
   * A launch keys its user item by thread id unless `userItemKey` says otherwise.
   */
  private beginRun(thread: ThreadRecord, run: RunRecord, phase: "launch" | "send", userItemKey?: string): void {
    thread.settled = false;
    thread.settledAt = null;
    if (run.message !== null) {
      const messageId = run.messageId ?? randomUUID();
      this.addUserItem(
        thread,
        run.runId,
        messageId,
        run.message,
        userItemKey ?? (phase === "launch" ? thread.threadId : undefined),
      );
    }
    this.touch(thread);
    this.notify();
    if (phase === "launch") {
      this.after(run, STEP_MS, () => {
        run.status = "starting";
        this.addItem(thread, {
          itemId: `turn-item:provider:${run.providerInstanceId}:native-item:${encodeURIComponent(`workspace-preparation:${run.runId}`)}`,
          runId: run.runId,
          messageId: null,
          createdBy: null,
          creationSource: null,
          type: "command_execution",
          status: "completed",
          title: "Workspace ready",
          text: "$ Preparing workspace\nWorkspace preparation completed.",
        });
        this.touch(thread);
        this.notify();
      });
      this.after(run, 2 * STEP_MS, () => this.runScript(thread, run));
    } else {
      this.after(run, STEP_MS, () => this.runScript(thread, run));
    }
  }

  private runScript(thread: ThreadRecord, run: RunRecord): void {
    run.status = "running";
    run.startedAt = nowIso();
    this.addReasoningItem(thread, run.runId);
    this.touch(thread);
    this.notify();
    const script = run.script;
    switch (script.kind) {
      case "reply":
        this.after(run, this.completionDelayMs, () => this.completeWithReply(thread, run, script.word));
        break;
      case "sleep":
        run.commandItem = this.addItem(thread, {
          itemId: `turn-item:provider:${run.providerInstanceId}:native-item:${randomUUID()}`,
          runId: run.runId,
          messageId: null,
          createdBy: null,
          creationSource: null,
          type: "command_execution",
          status: "running",
          title: "Run command",
          text: `$ ${script.command}`,
        });
        this.after(run, script.durationMs, () => {
          if (run.commandItem) {
            run.commandItem.status = "completed";
            run.commandItem.updatedAt = nowIso();
          }
          this.completeWithReply(thread, run, script.word);
        });
        break;
      case "ask":
        run.questions.push(this.makeQuestion(run, script.question, script.options));
        break;
      case "static":
        break;
    }
  }

  /** A run asked for an `outputSchema` submits `{ answer: <reply> }` before it completes. */
  private completeWithReply(thread: ThreadRecord, run: RunRecord, text: string): void {
    if (!isActive(run)) return;

    if (run.outputSchema) run.output = { answer: text };
    this.addAssistantItem(thread, run.runId, text);
    this.finishRun(thread, run, "completed");
  }

  private finishRun(thread: ThreadRecord, run: RunRecord, status: RunStatus, dispatch = true): void {
    if (TERMINAL_RUN_STATUSES.has(run.status)) return;

    this.clearTimers(run);
    run.status = status;
    run.completedAt = nowIso();
    run.questions = [];
    run.approvals = 0;
    if (run.commandItem?.status === "running") {
      run.commandItem.status = status === "completed" ? "completed" : "interrupted";
      run.commandItem.updatedAt = run.completedAt;
    }
    this.touch(thread);
    this.notify();
    this.publishThreadEvent(thread, "thread.run_settled", { runId: run.runId, outcome: status });
    if (dispatch) this.dispatchQueue(thread);
  }

  private publishThreadEvent(thread: ThreadRecord, type: string, details: JsonObject): void {
    this.events.publish({
      id: randomUUID(),
      type,
      occurredAt: nowIso(),
      projectId: thread.projectId,
      threadId: thread.threadId,
      parentThreadId: thread.parentThreadId,
      actor: { type: "system" },
      isSubagentChild: thread.relationshipToParent === "subagent",
      ...details,
    });
  }

  private dispatchQueue(thread: ThreadRecord): void {
    if (activeRun(thread)) return;

    const runId = thread.queue.shift();
    const run = runId === undefined ? undefined : thread.runs.find((candidate) => candidate.runId === runId);
    if (!run) return;

    run.status = "starting";
    this.beginRun(thread, run, "send");
  }

  /** Drops a queued run; it never ran, so it leaves the thread's run list. */
  private removeQueued(thread: ThreadRecord, runId: string): void {
    const run = thread.runs.find((candidate) => candidate.runId === runId);
    if (run) run.status = "cancelled";
    thread.queue = thread.queue.filter((candidate) => candidate !== runId);
    thread.runs = thread.runs.filter((candidate) => candidate.runId !== runId);
    this.notify();
  }

  private ensureActiveRun(thread: ThreadRecord): RunRecord {
    const existing = activeRun(thread);
    if (existing) return existing;

    const run = this.newRun(thread, "running", null, null);
    run.startedAt = run.requestedAt;
    thread.settled = false;
    thread.settledAt = null;
    this.notify();

    return run;
  }

  private makeQuestion(run: RunRecord, question: string, options: string[]): QuestionRecord {
    const turn = `provider-turn:provider:${run.providerInstanceId}:native-turn:${encodeURIComponent(`turn:run-attempt:${run.runId}:attempt:1`)}`;

    return {
      requestId: `runtime-request:provider:${run.providerInstanceId}:provider-turn:${encodeURIComponent(turn)}:native-request:toolu_${randomBytes(12).toString("hex")}:${randomUUID()}`,
      id: question,
      header: "Question",
      question,
      options: [...options],
    };
  }

  private addItem(
    thread: ThreadRecord,
    item: Omit<ItemRecord, "position" | "updatedAt">,
    updatedAt: string = nowIso(),
  ): ItemRecord {
    const record: ItemRecord = { ...item, position: thread.items.length, updatedAt };
    thread.items.push(record);

    return record;
  }

  private addUserItem(thread: ThreadRecord, runId: string, messageId: string, text: string, itemKey?: string): void {
    this.addItem(thread, {
      itemId: `turn-item:message:${encodeURIComponent(itemKey ?? messageId)}`,
      runId,
      messageId,
      createdBy: "agent",
      creationSource: "mcp",
      type: "user_message",
      status: "completed",
      title: null,
      text,
    });
  }

  private addReasoningItem(thread: ThreadRecord, runId: string | null, at?: string): void {
    const instance = thread.providerInstanceId;
    this.addItem(
      thread,
      {
        itemId: `turn-item:provider:${instance}:native-item:msg_${randomBytes(12).toString("hex")}%3Athinking%3A0`,
        runId,
        messageId: null,
        createdBy: null,
        creationSource: null,
        type: "reasoning",
        status: "completed",
        title: "Thinking",
        text: "Working out the reply.",
      },
      at,
    );
  }

  private addAssistantItem(thread: ThreadRecord, runId: string | null, text: string, at?: string): void {
    const native = `${thread.providerInstanceId}:native-item:${randomUUID()}`;
    this.addItem(
      thread,
      {
        itemId: `turn-item:provider:${native}`,
        runId,
        messageId: `message:provider:${native}`,
        createdBy: "agent",
        creationSource: "provider",
        type: "assistant_message",
        status: "completed",
        title: null,
        text,
      },
      at,
    );
  }

  private renderItem(thread: ThreadRecord, item: ItemRecord, offset: number, maxChars: number): JsonObject {
    const splitsPair = (index: number) => /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(item.text.slice(index - 1, index + 1));
    const start = offset > 0 && splitsPair(offset) ? offset - 1 : offset;
    const boundary = start + maxChars;
    const end = splitsPair(boundary) ? (boundary - 1 > start ? boundary - 1 : boundary + 1) : boundary;
    const truncated = end < item.text.length;

    return {
      position: item.position,
      visibility: "local",
      sourceThreadId: thread.threadId,
      itemId: item.itemId,
      runId: item.runId,
      messageId: item.messageId,
      createdBy: item.createdBy,
      creationSource: item.creationSource,
      type: item.type,
      status: item.status,
      title: item.title,
      text: item.text.slice(start, end),
      textTruncated: truncated,
      ...(truncated ? { nextTextOffset: end } : {}),
      updatedAt: item.updatedAt,
    };
  }

  private threadRow(thread: ThreadRecord): JsonObject {
    return {
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      link: this.link(thread.threadId),
      createdBy: thread.createdBy,
      creationSource: thread.creationSource,
      status: threadStatus(thread),
      latestRunId: latestRun(thread)?.runId ?? null,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      linkedPullRequest: null,
      pullRequests: [],
      pullRequestCount: 0,
      openPullRequestCount: 0,
      settled: thread.settled,
      settledAt: thread.settledAt,
      ...(thread.archivedAt === null ? {} : { archivedAt: thread.archivedAt }),
      snoozed: this.isSnoozed(thread),
      snoozedUntil: this.isSnoozed(thread) ? thread.snoozedUntil : null,
      pinned: thread.pinnedAt !== null,
      waitingForInput: pendingRequestCount(thread) > 0,
      blockedOnThreadWait: false,
      pendingBackgroundTasks: [],
      parentThreadId: thread.parentThreadId,
      relationshipToParent: thread.relationshipToParent,
      ...(isReadOnlySubagent(thread) ? { readOnly: true } : {}),
      ...this.movedTo(thread),
      itemCount: thread.items.length,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
  }

  private threadDetail(thread: ThreadRecord, latest: boolean): JsonObject {
    const links = this.sortedLinks(thread);
    const open = latest
      ? links.filter((link) => {
          const { state } = this.factsOf(link);

          return state !== "merged" && state !== "closed";
        })
      : [];

    return {
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      link: this.link(thread.threadId),
      createdBy: thread.createdBy,
      creationSource: thread.creationSource,
      status: threadStatus(thread),
      latestRunId: latestRun(thread)?.runId ?? null,
      activeRunId: activeRun(thread)?.runId ?? null,
      providerInstanceId: thread.providerInstanceId,
      model: thread.model,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      linkedPullRequest: null,
      ...(links.length ? { pullRequestCount: links.length } : {}),
      ...(open.length
        ? {
            openPullRequestCount: open.length,
            pullRequests: open.slice(0, 5).map((link) => this.threadPullRequestEntry(link)),
          }
        : {}),
      titleRegeneration: thread.titleRegeneration ? { ...thread.titleRegeneration } : null,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      parentThreadId: thread.parentThreadId,
      relationshipToParent: thread.relationshipToParent,
      ...(isReadOnlySubagent(thread) ? { readOnly: true } : {}),
      ...this.movedTo(thread),
      runCount: thread.runs.length,
      itemCount: thread.items.length,
      pendingRequestCount: pendingRequestCount(thread),
      archived: thread.archivedAt !== null,
      settled: thread.settled,
      settledAt: thread.settledAt,
      snoozed: this.isSnoozed(thread),
      snoozedUntil: this.isSnoozed(thread) ? thread.snoozedUntil : null,
      ...(thread.pinnedAt !== null ? { pinned: true } : {}),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };
  }

  /** Since v0.1.18-nightly.20261224.6746, on the copy a finished move left behind. */
  private movedTo(thread: ThreadRecord): JsonObject {
    if (thread.handoff?.state !== "departed") return {};

    const { environmentId, label, threadId } = thread.handoff;

    return { movedTo: { environmentId, label, threadId } };
  }

  private isSnoozed(thread: ThreadRecord): boolean {
    return thread.snoozedUntil !== null && Date.parse(thread.snoozedUntil) > Date.now();
  }

  private link(threadId: string): string {
    return `https://app.t3.codes/threads/${this.environmentId}/${encodeURIComponent(threadId)}`;
  }

  /**
   * T3 0.1.11 answers a thread it does not have with `thread_not_found` and its hint about linked
   * environments, in three wordings: `t3_thread_read` says the thread "is no longer available"
   * (`gone`), the tools that name the thread say "Thread <id> was not found", and the tools that
   * default to the calling thread say "The thread was not found" (`requireTargetThread`).
   */
  private requireThread(threadId: unknown, gone = false): ThreadRecord {
    const thread = this.threads.get(String(threadId));
    if (thread) return thread;

    const what = gone || this.deletedThreads.has(String(threadId)) ? "is no longer available" : "was not found";
    throw new ToolFailure("thread_not_found", `Thread ${String(threadId)} ${what}.${OTHER_ENVIRONMENT_HINT}`);
  }

  /** Tools whose `threadId` is optional inside T3 refuse outside callers without it. */
  private requireTargetThread(threadId: unknown): ThreadRecord {
    if (typeof threadId !== "string") throw new ToolFailure("target_required", `Pass threadId: ${NOT_IN_THREAD}`);

    const thread = this.threads.get(threadId);
    if (!thread) throw new ToolFailure("thread_not_found", `The thread was not found.${OTHER_ENVIRONMENT_HINT}`);

    return thread;
  }

  private controlThread(threadId: string): ThreadRecord {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`FakeT3: unknown thread ${threadId}`);

    return thread;
  }

  private touch(thread: ThreadRecord): void {
    thread.updatedAt = nowIso();
    thread.touched = ++this.touchCounter;
  }

  private nextSequence(): number {
    this.sequence += 1;

    return this.sequence;
  }

  private after(run: RunRecord, ms: number, action: () => void): void {
    const timer = setTimeout(() => {
      run.timers.delete(timer);
      if (!this.stopped) action();
    }, ms);
    timer.unref();
    run.timers.add(timer);
  }

  /** Like `after`, for work no run owns; cleared on `stop`. */
  private later(ms: number, action: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) action();
    }, ms);
    timer.unref();
    this.timers.add(timer);
  }

  private clearTimers(run: RunRecord): void {
    for (const timer of run.timers) clearTimeout(timer);
    run.timers.clear();
  }

  private notify(): void {
    // oxlint-disable-next-line unicorn/no-useless-spread -- a waiter added during notify must wait for the next one
    for (const waiter of [...this.waiters]) waiter();
  }

  /** Resolves `true` on timeout (or stop/abort), `false` once the run is terminal. */
  private waitForRun(run: RunRecord, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    if (TERMINAL_RUN_STATUSES.has(run.status)) return Promise.resolve(false);

    return new Promise((resolve) => {
      const finish = (timedOut: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        signal.removeEventListener("abort", onAbort);
        resolve(timedOut);
      };
      const check = () => {
        if (TERMINAL_RUN_STATUSES.has(run.status)) finish(false);
        else if (this.stopped) finish(true);
      };
      const onAbort = () => finish(true);
      const timer = setTimeout(() => finish(true), timeoutMs);
      timer.unref();
      this.waiters.add(check);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
