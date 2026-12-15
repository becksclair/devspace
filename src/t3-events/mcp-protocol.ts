import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { DEVSPACE_VERSION } from "../version.js";
import { CHAINLESS_WEBHOOK_REFUSAL, type T3Principal } from "./principal.js";
import type { T3EventStore, T3Webhook, T3WebhookEventName, T3WebhookFilter } from "./store.js";
import type { T3SubscriptionLock } from "./tools.js";
import { validateWebhookUrl, WebhookUrlError, type WebhookUrlPolicy } from "./url.js";
import { sendVerificationEcho, webhookSecretProblem, type T3WebhookDispatcher } from "./webhooks.js";

/** The MCP revision whose stateless requests and Events extension DevSpace serves on `/mcp`. */
const EVENTS_PROTOCOL_VERSION = "2026-07-28";

const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_FILTER_IDS = 100;
const MAX_ID_LENGTH = 200;

const RPC_INVALID_PARAMS = -32602;
const RPC_SERVER_ERROR = -32000;
const RPC_NAME_MISMATCH = -32043;
const RPC_VERIFICATION_FAILED = -32044;

export interface T3EventsProtocolDeps {
  hasResources: boolean;
  store: T3EventStore;
  dispatcher: Pick<T3WebhookDispatcher, "cancel">;
  policy: WebhookUrlPolicy;
  webhookTimeoutMs: number;
  maxSubscriptionsPerPrincipal: number;
  now: () => number;
  lock: T3SubscriptionLock;
  isPrincipalLive: (owner: Pick<T3Webhook, "principalKey" | "oauthChainId">, nowMs: number) => boolean;
}

/** Answers a stateless `/mcp` request: an event method here, anything else through `forward`. */
export type T3EventsProtocolHandler = (
  req: Request,
  res: Response,
  principal: T3Principal | undefined,
  forward: () => Promise<void>,
) => Promise<void>;

interface EventParams {
  name?: unknown;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown };
  ttlMs?: unknown;
}

/** A principal whose subscriptions can be checked for revocation before each delivery. */
type WebhookOwner = Exclude<T3Principal, { kind: "oauth-client" }>;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** The filter argument each event accepts; `required` must be present and non-empty. */
const EVENT_ARGUMENTS: Record<T3WebhookEventName, { key: keyof T3WebhookFilter; required: boolean }> = {
  "t3.inbox_activity": { key: "projectIds", required: false },
  "t3.thread_activity": { key: "threadIds", required: true },
};

const idListSchema = (description: string) => ({
  type: "array",
  items: { type: "string", minLength: 1, maxLength: MAX_ID_LENGTH },
  minItems: 1,
  maxItems: MAX_FILTER_IDS,
  description,
});

const payloadProperties = {
  kinds: {
    type: "array",
    items: { type: "string" },
    description: "Milestone kinds in this batch, such as run_settled, needs_input, guest_request, pr_watch_wake.",
  },
  count: { type: "integer", description: "Milestones coalesced into this delivery." },
  truncated: { type: "boolean", description: "True when an upstream gap may have hidden activity." },
  next: { type: "string", description: "The tool to call to read what changed." },
};

const EVENTS_LIST_RESULT = {
  events: [
    {
      name: "t3.inbox_activity",
      description:
        'T3 Code threads finished, need input, got a guest request, or a PR watch woke. The event combines activity into one notification. Read what changed with t3_inbox({ reader: "webhook" }). If you subscribed with projectIds, pass the same projectIds to t3_inbox.',
      delivery: ["webhook"],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { projectIds: idListSchema("Only activity in these T3 projects.") },
      },
      payloadSchema: {
        type: "object",
        required: ["kinds", "count", "truncated", "next"],
        properties: payloadProperties,
      },
    },
    {
      name: "t3.thread_activity",
      description: "Any activity on the listed T3 Code threads. Call t3_thread_read to read it.",
      delivery: ["webhook"],
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["threadIds"],
        properties: { threadIds: idListSchema("The T3 threads to watch.") },
      },
      payloadSchema: {
        type: "object",
        required: ["kinds", "count", "truncated", "next", "threadIds"],
        properties: { ...payloadProperties, threadIds: { type: "array", items: { type: "string" } } },
      },
    },
  ],
};

const DISCOVER_RESULT = {
  resultType: "complete",
  supportedVersions: [EVENTS_PROTOCOL_VERSION, "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
  ttlMs: 3_600_000,
  cacheScope: "private",
  capabilities: { tools: {}, events: {}, extensions: { "io.modelcontextprotocol/events": {} } },
  instructions:
    "DevSpace works in local development workspaces and orchestrates T3 Code threads. Subscribe to t3.inbox_activity (or t3.thread_activity for specific threads) to receive signed webhook pointers, then call t3_inbox or t3_thread_read to see what changed.",
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "devspace", version: DEVSPACE_VERSION } },
};

/** Whether a request without an MCP session belongs to the stateless `2026-07-28` surface. */
export function isStatelessEventsRequest(req: Request): boolean {
  return (
    req.header("mcp-protocol-version")?.trim() === EVENTS_PROTOCOL_VERSION ||
    (isRecord(req.body) && req.body.method === "server/discover")
  );
}

export function createT3EventsProtocol(deps: T3EventsProtocolDeps): T3EventsProtocolHandler {
  async function subscribe(req: Request, params: EventParams, principal: T3Principal | undefined) {
    const { eventName, url, owner } = eventTarget(req, params, principal, deps.policy);
    const filter = eventFilter(eventName, params.arguments);
    const secret = params.delivery?.secret;
    if (params.delivery?.mode !== "webhook" || typeof secret !== "string") {
      throw new RpcError(RPC_INVALID_PARAMS, 'delivery requires mode "webhook", url, and secret.');
    }

    const secretProblem = webhookSecretProblem(secret, false);
    if (secretProblem) throw new RpcError(RPC_INVALID_PARAMS, secretProblem);

    const ttl = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) ? params.ttlMs : DEFAULT_TTL_MS;
    const ttlMs = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttl));

    return deps.lock({ principalKey: owner.key, eventName, url }, async () => {
      const existing = deps.store.getWebhookByTuple(owner.key, eventName, url);
      const id = existing?.id ?? `whk_${randomUUID()}`;
      await sendVerificationEcho(url, id, secret, deps.policy, deps.webhookTimeoutMs).catch((error: unknown) => {
        if (error instanceof WebhookUrlError) throw new RpcError(RPC_INVALID_PARAMS, error.message);

        throw new RpcError(
          RPC_VERIFICATION_FAILED,
          error instanceof Error && error.message.startsWith("Callback verification failed")
            ? error.message
            : "Callback verification failed: the callback could not be reached.",
        );
      });

      const now = deps.now();
      // The grant or key may have been revoked while the echo was in flight.
      if (
        !deps.isPrincipalLive(
          { principalKey: owner.key, oauthChainId: owner.kind === "oauth-chain" ? owner.oauthChainId : undefined },
          now,
        )
      ) {
        throw new RpcError(
          RPC_INVALID_PARAMS,
          "Your authorization ended before the subscription was saved. Reconnect DevSpace and subscribe again.",
        );
      }

      const result = deps.store.upsertWebhook(
        {
          id,
          principalKey: owner.key,
          eventName,
          url,
          secret,
          origin: "mcp",
          filter,
          ...(owner.kind === "oauth-chain" ? { oauthChainId: owner.oauthChainId } : {}),
          expiresAtMs: now + ttlMs,
        },
        now,
        deps.maxSubscriptionsPerPrincipal,
      );
      if (!result.ok) {
        throw new RpcError(
          RPC_SERVER_ERROR,
          `This client already has ${deps.maxSubscriptionsPerPrincipal} active subscriptions.`,
        );
      }

      return {
        resultType: "complete",
        id: result.webhook.id,
        refreshBefore: new Date(now + ttlMs).toISOString(),
        cursor: null,
        truncated: false,
      };
    });
  }

  async function unsubscribe(req: Request, params: EventParams, principal: T3Principal | undefined) {
    const { eventName, url, owner } = eventTarget(req, params, principal, deps.policy);

    return deps.lock({ principalKey: owner.key, eventName, url }, async () => {
      const existing = deps.store.getWebhookByTuple(owner.key, eventName, url);
      if (existing && deps.store.deleteWebhookByTuple(owner.key, eventName, url)) {
        deps.dispatcher.cancel(existing.id);
      }

      return {};
    });
  }

  const methods: Record<
    string,
    (req: Request, params: EventParams, principal: T3Principal | undefined) => unknown | Promise<unknown>
  > = {
    "server/discover": () => ({
      ...DISCOVER_RESULT,
      capabilities: { ...DISCOVER_RESULT.capabilities, ...(deps.hasResources && { resources: {} }) },
    }),
    "events/list": () => EVENTS_LIST_RESULT,
    "events/subscribe": subscribe,
    "events/unsubscribe": unsubscribe,
  };

  return async (req, res, principal, forward) => {
    if (req.method !== "POST") {
      res
        .set("Allow", "POST")
        .status(405)
        .json({ jsonrpc: "2.0", id: null, error: { code: RPC_SERVER_ERROR, message: "Method not allowed." } });

      return;
    }

    const rpc = isRecord(req.body) ? req.body : {};
    const method =
      typeof rpc.method === "string" && Object.hasOwn(methods, rpc.method) ? methods[rpc.method] : undefined;
    if (!method) {
      await forward();

      return;
    }

    const id = rpc.id ?? null;
    try {
      const params = isRecord(rpc.params) ? (rpc.params as EventParams) : {};
      res.json({ jsonrpc: "2.0", id, result: await method(req, params, principal) });
    } catch (error) {
      const { code, message } =
        error instanceof RpcError ? error : new RpcError(RPC_SERVER_ERROR, "The event request failed.");
      res.json({ jsonrpc: "2.0", id, error: { code, message } });
    }
  };
}

/** The `(principal, event, url)` tuple an event request names, validated. */
function eventTarget(
  req: Request,
  params: EventParams,
  principal: T3Principal | undefined,
  policy: WebhookUrlPolicy,
): { eventName: T3WebhookEventName; url: string; owner: WebhookOwner } {
  const header = req.header("mcp-name");
  if (header !== undefined && header !== params.name) {
    throw new RpcError(RPC_NAME_MISMATCH, "Mcp-Name header does not match the event name.");
  }
  if (params.name !== "t3.inbox_activity" && params.name !== "t3.thread_activity") {
    throw new RpcError(RPC_INVALID_PARAMS, `Unsupported event: ${String(params.name).slice(0, 100)}`);
  }
  if (!principal) throw new RpcError(RPC_INVALID_PARAMS, "Event subscriptions need an authenticated request.");
  if (principal.kind === "oauth-client") throw new RpcError(RPC_INVALID_PARAMS, CHAINLESS_WEBHOOK_REFUSAL);

  const raw = params.delivery?.url;
  if (typeof raw !== "string") throw new RpcError(RPC_INVALID_PARAMS, "delivery.url must be a URL.");

  let url: string;
  try {
    url = validateWebhookUrl(raw, policy).href;
  } catch (error) {
    throw new RpcError(RPC_INVALID_PARAMS, error instanceof WebhookUrlError ? error.message : "Invalid delivery.url.");
  }

  return { eventName: params.name, url, owner: principal };
}

function eventFilter(eventName: T3WebhookEventName, args: unknown): T3WebhookFilter {
  if (args !== undefined && args !== null && !isRecord(args)) {
    throw new RpcError(RPC_INVALID_PARAMS, "arguments must be an object.");
  }

  const record = isRecord(args) ? args : {};
  const { key, required } = EVENT_ARGUMENTS[eventName];
  const unknown = Object.keys(record).find((name) => name !== key);
  if (unknown !== undefined) {
    throw new RpcError(RPC_INVALID_PARAMS, `${eventName} does not accept the argument ${unknown.slice(0, 100)}.`);
  }

  const ids = record[key];
  if (ids === undefined && !required) return {};
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_FILTER_IDS ||
    !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH)
  ) {
    throw new RpcError(
      RPC_INVALID_PARAMS,
      `arguments.${key} must be a non-empty array of up to ${MAX_FILTER_IDS} T3 ids.`,
    );
  }

  return { [key]: ids as string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
