import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  configuredLogicalRoots,
  expandHomePath,
  normalizeRootPolicies,
  rootPoliciesFromStrings,
  type NormalizedRootPolicy,
  type RootPolicy,
} from "./roots.js";
import type { LoggingConfig, LogFormat, LogLevel } from "./logger.js";
import type { OAuthConfig } from "./oauth-provider.js";
import { loadDevspaceFiles } from "./user-config.js";

export type ToolNamingMode = "legacy" | "short";
export type WidgetMode = "off" | "changes" | "workspace" | "full";
export type AnnotationProfile = "standard" | "trusted-owner";
const DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface SkyCuaConfig {
  projectRoot: string;
  binPath: string;
  serviceSocketPath?: string;
}

export interface NodeReplConfig {
  binPath: string;
  cwd: string;
  maxPerHost: number;
}

/** T3 Code orchestration bridge settings, read only from the `t3` block of config.json. */
export interface T3BridgeConfig {
  enabled: boolean;
  /** T3 CLI used to mint the bridge's credential. */
  cliPath: string;
  /** T3 server runtime file whose `origin` locates the server; re-read on reconnect. */
  runtimeFile: string;
  /** Fixed T3 origin (for example `http://127.0.0.1:3773`); when set, `runtimeFile` is ignored. */
  url?: string;
  /** Push events; absent means `DEFAULT_T3_EVENTS_CONFIG`, which is disabled. */
  events?: T3EventsConfig;
}

/** T3 push event settings, read only from the `t3.events` block of config.json. */
export interface T3EventsConfig {
  enabled: boolean;
  /** Quiet time after the last milestone before a coalesced webhook goes out. */
  quietWindowMs: number;
  /** Longest a coalesced webhook waits after its first milestone. */
  maxCoalesceMs: number;
  webhookTimeoutMs: number;
  maxSubscriptionsPerPrincipal: number;
  /** When set, the only callback hostnames accepted (lowercase, exact match). */
  allowedWebhookHosts?: string[];
}

export const DEFAULT_T3_EVENTS_CONFIG: Readonly<T3EventsConfig> = Object.freeze({
  enabled: false,
  quietWindowMs: 1500,
  maxCoalesceMs: 5000,
  webhookTimeoutMs: 8000,
  maxSubscriptionsPerPrincipal: 10,
});

export interface ServerConfig {
  host: string;
  port: number;
  oauth: OAuthConfig;
  allowedRoots: string[];
  rootPolicies: NormalizedRootPolicy[];
  allowedHosts: string[];
  publicBaseUrl: string;
  minimalTools: boolean;
  toolNaming: ToolNamingMode;
  widgets: WidgetMode;
  annotationProfile: AnnotationProfile;
  stateDir: string;
  worktreeRoot: string;
  skillsEnabled: boolean;
  skillPaths: string[];
  autoLoadSkills?: string[];
  agentDir: string;
  globalInstructionsFile: string;
  logging: LoggingConfig;
  shell: ShellConfig;
  secretNames: string[];
  terminals: TerminalConfig;
  maintenance: MaintenanceConfig;
  sessions: SessionConfig;
  disabledCapabilities?: Set<string>;
  skyCua?: SkyCuaConfig;
  nodeRepl?: NodeReplConfig;
  /** Absent or `enabled: false` means the T3 tools are not exposed. */
  t3?: T3BridgeConfig;
}

export interface ShellConfig {
  path?: string;
  mode: "service" | "login";
  environment?: Record<string, string>;
}

export interface TerminalConfig {
  backend: "tmux";
  runtimeDir: string;
  maxPerWorkspace: number;
  maxTotal: number;
  idleTtlSeconds: number;
  useUserSystemd: boolean;
}

export interface MaintenanceConfig {
  intervalSeconds: number;
  closedSessionTtlSeconds: number;
  checkoutIdleTtlSeconds: number;
  isolatedIdleTtlSeconds: number;
}

export interface SessionConfig {
  idleTtlSeconds: number;
  sweepIntervalSeconds: number;
}

/** Publicly exported parser helpers used by role-specific configuration. */
export { parsePort, parseAllowedRoots, parsePublicBaseUrl, localPublicBaseUrl };

function parsePort(value: string | number | undefined): number {
  if (value === undefined || value === "") return 7676;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${value}`);
  }

  return port;
}

function parseAllowedRoots(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    const roots = value.map((entry) => entry.trim()).filter(Boolean);

    return (roots.length > 0 ? roots : [process.cwd()]).map((root) => resolve(expandHomePath(root)));
  }

  const rawRoots =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  const roots = rawRoots.length > 0 ? rawRoots : [process.cwd()];

  return roots.map((root) => resolve(expandHomePath(root)));
}

function parseRootPolicies(
  files: { roots?: RootPolicy[]; allowedRoots?: string[] },
  env: NodeJS.ProcessEnv,
): NormalizedRootPolicy[] {
  const envPolicies = Boolean(env.DEVSPACE_ROOTS);
  const envLegacy = Boolean(env.DEVSPACE_ALLOWED_ROOTS);
  const filePolicies = Boolean(files.roots);
  const fileLegacy = Boolean(files.allowedRoots);
  if (
    (envPolicies && envLegacy) ||
    (filePolicies && fileLegacy) ||
    (envPolicies && fileLegacy) ||
    (envLegacy && filePolicies)
  ) {
    throw new Error("Root configuration cannot mix policy roots with legacy allowedRoots");
  }
  if (env.DEVSPACE_ROOTS) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.DEVSPACE_ROOTS);
    } catch (error) {
      throw new Error("DEVSPACE_ROOTS must be valid JSON", { cause: error });
    }
    if (!Array.isArray(parsed)) throw new Error("DEVSPACE_ROOTS must be a JSON array");

    return normalizeRootPolicies(parsed as RootPolicy[]);
  }
  if (env.DEVSPACE_ALLOWED_ROOTS) {
    return normalizeRootPolicies(rootPoliciesFromStrings(parseAllowedRoots(env.DEVSPACE_ALLOWED_ROOTS)));
  }
  if (files.roots) return normalizeRootPolicies(files.roots);

  return normalizeRootPolicies(rootPoliciesFromStrings(parseAllowedRoots(files.allowedRoots)));
}

function parseAllowedHosts(value: string | string[] | undefined, derivedHosts: string[]): string[] {
  if (Array.isArray(value)) {
    return normalizeAllowedHosts(value, derivedHosts);
  }

  const rawHosts =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  return normalizeAllowedHosts(rawHosts, derivedHosts);
}

function normalizeAllowedHosts(rawHosts: string[], derivedHosts: string[]): string[] {
  const hosts = rawHosts.length > 0 ? rawHosts : derivedHosts;
  if (hosts.includes("*")) return ["*"];

  return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)));
}

function parseBoolean(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.toLowerCase() ?? "");
}

function parseMinimalTools(env: NodeJS.ProcessEnv): boolean {
  if (env.DEVSPACE_TOOL_MODE === "minimal") return true;
  if (env.DEVSPACE_TOOL_MODE === "full") return false;
  if (env.DEVSPACE_TOOL_MODE) {
    throw new Error(`Invalid DEVSPACE_TOOL_MODE: ${env.DEVSPACE_TOOL_MODE}`);
  }
  if (env.DEVSPACE_MINIMAL_TOOLS !== undefined) return parseBoolean(env.DEVSPACE_MINIMAL_TOOLS);

  return true;
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (!value || value === "info") return "info";
  if (["silent", "error", "warn", "debug"].includes(value)) return value as LogLevel;

  throw new Error(`Invalid DEVSPACE_LOG_LEVEL: ${value}`);
}

function parseLogFormat(value: string | undefined): LogFormat {
  if (!value || value === "json") return "json";
  if (value === "pretty") return "pretty";

  throw new Error(`Invalid DEVSPACE_LOG_FORMAT: ${value}`);
}

function configStringList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`Invalid ${name} in config.json: expected an array of strings`);
  }

  return value;
}

function parsePathList(value: string | undefined): string[] {
  return (
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => resolve(expandHomePath(entry))) ?? []
  );
}

function parseStringList(value: string | undefined, fallback: string[]): string[] {
  const entries = value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return entries && entries.length > 0 ? entries : fallback;
}

function stringValue(value: number | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (!value) return fallback;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name}: ${value}`);
  }

  return parsed;
}

function parseShellMode(value: string | undefined): ShellConfig["mode"] {
  if (!value || value === "service") return "service";
  if (value === "login") return "login";

  throw new Error(`Invalid DEVSPACE_SHELL_MODE: ${value}`);
}

function parseToolNaming(value: string | undefined): ToolNamingMode {
  if (!value || value === "short") return "short";
  if (value === "legacy") return "legacy";

  throw new Error(`Invalid DEVSPACE_TOOL_NAMING: ${value}`);
}

function parseAnnotationProfile(value: string | undefined): AnnotationProfile {
  if (!value || value === "standard") return "standard";
  if (value === "trusted-owner") return "trusted-owner";

  throw new Error(`Invalid DEVSPACE_ANNOTATION_PROFILE: ${value}`);
}

function parseLoggingConfig(env: NodeJS.ProcessEnv, host: string): LoggingConfig {
  return {
    level: parseLogLevel(env.DEVSPACE_LOG_LEVEL),
    format: parseLogFormat(env.DEVSPACE_LOG_FORMAT),
    requests: env.DEVSPACE_LOG_REQUESTS === undefined ? true : parseBoolean(env.DEVSPACE_LOG_REQUESTS),
    assets: parseBoolean(env.DEVSPACE_LOG_ASSETS),
    toolCalls: env.DEVSPACE_LOG_TOOL_CALLS === undefined ? true : parseBoolean(env.DEVSPACE_LOG_TOOL_CALLS),
    shellCommands: parseBoolean(env.DEVSPACE_LOG_SHELL_COMMANDS),
    trustProxy: parseTrustProxy(env.DEVSPACE_TRUST_PROXY, host),
  };
}

function parseTrustProxy(value: string | undefined, host: string): boolean | "loopback" {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "") return isLoopbackHost(host) ? "loopback" : false;
  if (normalized === "loopback") return "loopback";

  return parseBoolean(normalized);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();

  return normalized === "localhost" || normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

function parseTerminalBackend(value: string | undefined): TerminalConfig["backend"] {
  if (!value || value === "tmux") return "tmux";

  throw new Error(`Invalid DEVSPACE_TERMINAL_BACKEND: ${value}`);
}

function parseWidgetMode(value: string | undefined): WidgetMode {
  if (!value || value === "full") return "full";
  if (value === "off" || value === "changes" || value === "workspace") return value;

  throw new Error(`Invalid DEVSPACE_WIDGETS: ${value}`);
}

export function parseDisabledCapabilities(value: string | undefined): Set<string> {
  const raw =
    value
      ?.split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean) ?? [];

  return new Set(raw);
}

export function isCapabilityDisabled(disabled: Set<string>, capability: string): boolean {
  return disabled.has(capability.toLowerCase());
}

export function parseSkyCuaConfig(env: NodeJS.ProcessEnv): SkyCuaConfig {
  const projectRoot = resolve(expandHomePath(env.DEVSPACE_SKY_CUA_PROJECT_ROOT?.trim() || "~/projects/sky-cua"));
  const binPath = env.DEVSPACE_SKY_CUA_BIN?.trim()
    ? resolve(expandHomePath(env.DEVSPACE_SKY_CUA_BIN.trim()))
    : join(projectRoot, "bin/sky-cua-client");
  const serviceSocketPath = env.SKY_CUA_SERVICE_SOCKET_PATH?.trim() || undefined;

  return { projectRoot, binPath, serviceSocketPath };
}

export function parseNodeReplConfig(env: NodeJS.ProcessEnv): NodeReplConfig {
  const binPath = env.DEVSPACE_NODE_REPL_BIN?.trim()
    ? resolve(expandHomePath(env.DEVSPACE_NODE_REPL_BIN.trim()))
    : env.NODE_REPL_BIN?.trim()
      ? resolve(expandHomePath(env.NODE_REPL_BIN.trim()))
      : existsSync(resolve(expandHomePath("~/.local/share/sky-cua/bin/node_repl")))
        ? resolve(expandHomePath("~/.local/share/sky-cua/bin/node_repl"))
        : join(resolve(expandHomePath("~/projects/sky-cua")), "bin/node_repl");
  const cwd = resolve(expandHomePath(env.DEVSPACE_NODE_REPL_CWD?.trim() || "~/.local/share/sky-cua"));
  const maxPerHost = parsePositiveInteger(env.DEVSPACE_NODE_REPL_MAX_PER_HOST, 12, "DEVSPACE_NODE_REPL_MAX_PER_HOST");

  return { binPath, cwd, maxPerHost };
}

function parseRequiredSecret(value: string | undefined, name: string): string {
  const secret = value?.trim();
  if (!secret) {
    throw new Error(`${name} is required for DevSpace OAuth. Run: devspace init`);
  }
  if (secret.length < 16) {
    throw new Error(`${name} must be at least 16 characters long.`);
  }

  return secret;
}

function parseOAuthConfig(env: NodeJS.ProcessEnv, ownerToken: string | undefined): OAuthConfig {
  return {
    ownerToken: parseRequiredSecret(env.DEVSPACE_OAUTH_OWNER_TOKEN ?? ownerToken, "DEVSPACE_OAUTH_OWNER_TOKEN"),
    accessTokenTtlSeconds: parsePositiveInteger(
      env.DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      "DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS",
    ),
    refreshTokenTtlSeconds: parsePositiveInteger(
      env.DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      "DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS",
    ),
    scopes: parseStringList(env.DEVSPACE_OAUTH_SCOPES, ["devspace"]),
    allowedRedirectHosts: parseStringList(env.DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS, [
      "chatgpt.com",
      "localhost",
      "127.0.0.1",
    ]),
  };
}

function defaultStateDir(): string {
  return join(homedir(), ".local", "share", "devspace");
}

function defaultWorktreeRoot(): string {
  return join(homedir(), ".devspace", "worktrees");
}

function defaultAgentDir(): string {
  return join(homedir(), ".codex");
}

function defaultGlobalInstructionsFile(): string {
  return join(homedir(), ".devspace", "AGENTS.md");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const files = loadDevspaceFiles(env);
  const host = env.HOST ?? files.config.host ?? "127.0.0.1";
  const port = parsePort(env.PORT ?? files.config.port);
  const publicBaseUrl = parsePublicBaseUrl(
    env.DEVSPACE_PUBLIC_BASE_URL ?? files.config.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );
  const derivedAllowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...(files.config.allowedHosts ?? []),
  ];

  const rootPolicies = parseRootPolicies(files.config, env);
  const stateDir = resolve(expandHomePath(env.DEVSPACE_STATE_DIR ?? files.config.stateDir ?? defaultStateDir()));
  const disabledCapabilities = parseDisabledCapabilities(env.DISABLED_CAPABILITIES);
  const skyCua = parseSkyCuaConfig(env);
  const nodeRepl = parseNodeReplConfig(env);
  const baseSkillPaths =
    env.DEVSPACE_SKILL_PATHS !== undefined
      ? parsePathList(env.DEVSPACE_SKILL_PATHS)
      : configStringList(files.config.skillPaths, "skillPaths").map((path) => resolve(expandHomePath(path)));
  const autoLoadSkills = Array.from(
    new Set(
      (env.DEVSPACE_AUTOLOAD_SKILLS !== undefined
        ? env.DEVSPACE_AUTOLOAD_SKILLS.split(",")
        : configStringList(files.config.autoLoadSkills, "autoLoadSkills")
      )
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  );
  // Always wire sky-cua skills; per-session filtering via effectiveDisabled (global + X-Disabled-Capabilities header) decides visibility.
  const skillPaths = [...baseSkillPaths, join(skyCua.projectRoot, "skills")];

  return {
    host,
    port,
    oauth: parseOAuthConfig(env, files.auth.ownerToken),
    allowedRoots: configuredLogicalRoots(rootPolicies),
    rootPolicies,
    allowedHosts: parseAllowedHosts(env.DEVSPACE_ALLOWED_HOSTS, derivedAllowedHosts),
    publicBaseUrl,
    minimalTools: parseMinimalTools(env),
    toolNaming: parseToolNaming(env.DEVSPACE_TOOL_NAMING),
    widgets: parseWidgetMode(env.DEVSPACE_WIDGETS),
    annotationProfile: parseAnnotationProfile(env.DEVSPACE_ANNOTATION_PROFILE ?? files.config.annotationProfile),
    stateDir,
    worktreeRoot: resolve(
      expandHomePath(env.DEVSPACE_WORKTREE_ROOT ?? files.config.worktreeRoot ?? defaultWorktreeRoot()),
    ),
    skillsEnabled: env.DEVSPACE_SKILLS === undefined ? true : parseBoolean(env.DEVSPACE_SKILLS),
    skillPaths,
    autoLoadSkills,
    agentDir: resolve(expandHomePath(env.DEVSPACE_AGENT_DIR ?? files.config.agentDir ?? defaultAgentDir())),
    globalInstructionsFile: resolve(
      expandHomePath(
        env.DEVSPACE_GLOBAL_INSTRUCTIONS_FILE ?? files.config.globalInstructionsFile ?? defaultGlobalInstructionsFile(),
      ),
    ),
    logging: parseLoggingConfig(env, host),
    shell: {
      path: env.DEVSPACE_SHELL_PATH ?? files.config.shell?.path,
      mode: parseShellMode(env.DEVSPACE_SHELL_MODE ?? files.config.shell?.mode),
      environment: files.config.shell?.environment,
    },
    secretNames: Array.from(
      new Set([
        "DEVSPACE_OAUTH_OWNER_TOKEN",
        ...(env.DEVSPACE_INFRA_SECRET_NAMES ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
      ]),
    ),
    terminals: {
      backend: parseTerminalBackend(env.DEVSPACE_TERMINAL_BACKEND ?? files.config.terminals?.backend),
      runtimeDir: resolve(
        expandHomePath(
          env.DEVSPACE_TERMINAL_RUNTIME_DIR ?? files.config.terminals?.runtimeDir ?? join(stateDir, "terminal-runtime"),
        ),
      ),
      maxPerWorkspace: parsePositiveInteger(
        env.DEVSPACE_TERMINAL_MAX_PER_WORKSPACE ?? stringValue(files.config.terminals?.maxPerWorkspace),
        4,
        "DEVSPACE_TERMINAL_MAX_PER_WORKSPACE",
      ),
      maxTotal: parsePositiveInteger(
        env.DEVSPACE_TERMINAL_MAX_TOTAL ?? stringValue(files.config.terminals?.maxTotal),
        12,
        "DEVSPACE_TERMINAL_MAX_TOTAL",
      ),
      idleTtlSeconds: parsePositiveInteger(
        env.DEVSPACE_TERMINAL_IDLE_TTL_SECONDS ?? stringValue(files.config.terminals?.idleTtlSeconds),
        8 * 60 * 60,
        "DEVSPACE_TERMINAL_IDLE_TTL_SECONDS",
      ),
      useUserSystemd:
        env.DEVSPACE_TERMINAL_USER_SYSTEMD === undefined
          ? (files.config.terminals?.useUserSystemd ?? true)
          : parseBoolean(env.DEVSPACE_TERMINAL_USER_SYSTEMD),
    },
    maintenance: {
      intervalSeconds: parsePositiveInteger(
        env.DEVSPACE_MAINTENANCE_INTERVAL_SECONDS ?? stringValue(files.config.maintenance?.intervalSeconds),
        3600,
        "DEVSPACE_MAINTENANCE_INTERVAL_SECONDS",
      ),
      closedSessionTtlSeconds: parsePositiveInteger(
        env.DEVSPACE_CLOSED_SESSION_TTL_SECONDS ?? stringValue(files.config.maintenance?.closedSessionTtlSeconds),
        7 * 24 * 60 * 60,
        "DEVSPACE_CLOSED_SESSION_TTL_SECONDS",
      ),
      checkoutIdleTtlSeconds: parsePositiveInteger(
        env.DEVSPACE_CHECKOUT_IDLE_TTL_SECONDS ?? stringValue(files.config.maintenance?.checkoutIdleTtlSeconds),
        30 * 24 * 60 * 60,
        "DEVSPACE_CHECKOUT_IDLE_TTL_SECONDS",
      ),
      isolatedIdleTtlSeconds: parsePositiveInteger(
        env.DEVSPACE_ISOLATED_IDLE_TTL_SECONDS ?? stringValue(files.config.maintenance?.isolatedIdleTtlSeconds),
        7 * 24 * 60 * 60,
        "DEVSPACE_ISOLATED_IDLE_TTL_SECONDS",
      ),
    },
    sessions: {
      idleTtlSeconds: parsePositiveInteger(
        env.DEVSPACE_SESSION_IDLE_TTL_SECONDS ?? stringValue(files.config.sessions?.idleTtlSeconds),
        30 * 60,
        "DEVSPACE_SESSION_IDLE_TTL_SECONDS",
      ),
      sweepIntervalSeconds: parsePositiveInteger(
        env.DEVSPACE_SESSION_SWEEP_INTERVAL_SECONDS ?? stringValue(files.config.sessions?.sweepIntervalSeconds),
        60,
        "DEVSPACE_SESSION_SWEEP_INTERVAL_SECONDS",
      ),
    },
    disabledCapabilities,
    skyCua,
    nodeRepl,
    t3: parseT3BridgeConfig(files.config.t3),
  };
}

export function parseT3BridgeConfig(value: unknown): T3BridgeConfig {
  const defaults: T3BridgeConfig = {
    enabled: false,
    cliPath: resolve(expandHomePath("~/.t3/bin/t3")),
    runtimeFile: resolve(expandHomePath("~/.t3/userdata/server-runtime.json")),
  };
  if (value === undefined || value === null) return defaults;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid t3 in config.json: expected an object");
  }

  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!["enabled", "cliPath", "runtimeFile", "url", "events"].includes(key)) {
      throw new Error(`Invalid t3.${key} in config.json: unknown setting`);
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error("Invalid t3.enabled in config.json: expected a boolean");
  }

  const path = (key: "cliPath" | "runtimeFile"): string => {
    const entry = raw[key];
    if (entry === undefined) return defaults[key];
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`Invalid t3.${key} in config.json: expected a non-empty path`);
    }

    return resolve(expandHomePath(entry.trim()));
  };
  let url: string | undefined;
  if (raw.url !== undefined && raw.url !== null) {
    const parsed = typeof raw.url === "string" ? URL.parse(raw.url.trim()) : null;
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new Error("Invalid t3.url in config.json: expected an http(s) URL");
    }

    url = parsed.origin;
  }

  return {
    enabled: raw.enabled === true,
    cliPath: path("cliPath"),
    runtimeFile: path("runtimeFile"),
    ...(url ? { url } : {}),
    ...(raw.events !== undefined && raw.events !== null ? { events: parseT3EventsConfig(raw.events) } : {}),
  };
}

const T3_EVENTS_INTEGER_BOUNDS = {
  quietWindowMs: [100, 60_000],
  maxCoalesceMs: [100, 300_000],
  webhookTimeoutMs: [1000, 60_000],
  maxSubscriptionsPerPrincipal: [1, 1000],
} as const;

type T3EventsIntegerKey = keyof typeof T3_EVENTS_INTEGER_BOUNDS;

export function parseT3EventsConfig(value: unknown): T3EventsConfig {
  if (value === undefined || value === null) return { ...DEFAULT_T3_EVENTS_CONFIG };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid t3.events in config.json: expected an object");
  }

  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "allowedWebhookHosts" && !(key in T3_EVENTS_INTEGER_BOUNDS)) {
      throw new Error(`Invalid t3.events.${key} in config.json: unknown setting`);
    }
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error("Invalid t3.events.enabled in config.json: expected a boolean");
  }

  const integer = (key: T3EventsIntegerKey): number => {
    const entry = raw[key];
    if (entry === undefined) return DEFAULT_T3_EVENTS_CONFIG[key];

    const [min, max] = T3_EVENTS_INTEGER_BOUNDS[key];
    if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < min || entry > max) {
      throw new Error(`Invalid t3.events.${key} in config.json: expected an integer from ${min} to ${max}`);
    }

    return entry;
  };
  const quietWindowMs = integer("quietWindowMs");
  const maxCoalesceMs = integer("maxCoalesceMs");
  if (maxCoalesceMs < quietWindowMs) {
    throw new Error("Invalid t3.events.maxCoalesceMs in config.json: must be at least t3.events.quietWindowMs");
  }

  const allowedWebhookHosts = parseAllowedWebhookHosts(raw.allowedWebhookHosts);

  return {
    enabled: raw.enabled === true,
    quietWindowMs,
    maxCoalesceMs,
    webhookTimeoutMs: integer("webhookTimeoutMs"),
    maxSubscriptionsPerPrincipal: integer("maxSubscriptionsPerPrincipal"),
    ...(allowedWebhookHosts ? { allowedWebhookHosts } : {}),
  };
}

/** Bare hostnames, lowercased without a trailing dot. An empty list would refuse every callback, so it is an error. */
function parseAllowedWebhookHosts(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Invalid t3.events.allowedWebhookHosts in config.json: expected a non-empty array of hostnames");
  }

  return value.map((entry) => {
    const host = typeof entry === "string" ? entry.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!host || URL.parse(`https://${host}/`)?.hostname !== host) {
      throw new Error(`Invalid t3.events.allowedWebhookHosts entry in config.json: ${JSON.stringify(entry)}`);
    }

    return host;
  });
}

function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");

  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[") ? `[${publicHost}]` : publicHost;

  return `http://${formattedHost}:${port}`;
}
