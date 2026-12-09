import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { AnnotationProfile } from "../config.js";
import { toolAnnotationsForProfile } from "../mcp-bridge-utils.js";
import { CHAINLESS_WEBHOOK_REFUSAL, principalFromAuth } from "./principal.js";
import type { T3EventStore, T3Webhook, T3WebhookEventName, T3WebhookFilter } from "./store.js";
import { validateWebhookUrl, WebhookUrlError, type WebhookUrlPolicy } from "./url.js";
import { webhookSecretProblem, type T3WebhookDispatcher } from "./webhooks.js";

const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const EVENT_NAMES: readonly T3WebhookEventName[] = ["t3.inbox_activity", "t3.thread_activity"];

/** Runs `fn` after every earlier call with the same subscription tuple has settled. */
export type T3SubscriptionLock = <T>(
  tuple: { principalKey: string; eventName: T3WebhookEventName; url: string },
  fn: () => Promise<T>,
) => Promise<T>;

export interface T3WebhookToolDeps {
  store: T3EventStore;
  dispatcher: Pick<T3WebhookDispatcher, "cancel">;
  policy: WebhookUrlPolicy;
  maxSubscriptionsPerPrincipal: number;
  now: () => number;
  /** Shared by the tools and native events/subscribe, so one tuple never gets two ids. */
  lock: T3SubscriptionLock;
  /** Whether the grant chain or static key behind a subscription still holds. */
  isPrincipalLive: (owner: Pick<T3Webhook, "principalKey" | "oauthChainId">, nowMs: number) => boolean;
}

export function createSubscriptionLock(): T3SubscriptionLock {
  const tails = new Map<string, Promise<unknown>>();

  return (tuple, fn) => {
    const key = JSON.stringify([tuple.principalKey, tuple.eventName, tuple.url]);
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    void tail.then(() => tails.get(key) === tail && tails.delete(key));

    return run;
  };
}

const idList = (what: string) =>
  z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(100)
    .describe(`${what} T3 ids, as t3_thread_list and t3_project_list report them.`);

const subscriptionShape = z.object({
  id: z.string(),
  event_name: z.enum(["t3.inbox_activity", "t3.thread_activity"]),
  origin: z.enum(["tool", "mcp"]).describe("tool: t3_subscribe_webhook. mcp: a native events/subscribe."),
  url: z.string().describe("The callback's scheme and host only; the path is never shown."),
  project_ids: z.array(z.string()).optional(),
  thread_ids: z.array(z.string()).optional(),
  created_at: z.iso.datetime().describe("ISO time the subscription was created."),
  expires_at: z.string().nullable().describe("ISO time, or null while your authorization lasts."),
  last_delivery_outcome: z.enum(["accepted", "failed"]).nullable(),
  last_delivery_event_id: z.string().nullable(),
  last_delivery_at: z.iso.datetime().nullable().describe("ISO time of the last recorded delivery, or null."),
});

const subscribeOutput = z.object({ subscription: subscriptionShape, created: z.boolean() });
const unsubscribeOutput = z.object({ removed: z.number().int(), ids: z.array(z.string()) });
const listOutput = z.object({ webhooks: z.array(subscriptionShape) });

const SUBSCRIBE_DESCRIPTION = [
  "Push T3 Code activity to your webhook instead of polling. It is active at once, with no handshake.",
  "Without thread_ids it subscribes to t3.inbox_activity: one signed, coalesced notice when threads finish, need input, get a guest request, or a PR watch wakes (project_ids narrows it).",
  "With thread_ids it subscribes to t3.thread_activity for those threads.",
  "Calling again with the same url replaces the secret, filters, and expiry and keeps the id.",
  'On t3.inbox_activity call t3_inbox({ reader: "webhook" }). If the subscription uses project_ids, pass the same IDs as projectIds to t3_inbox. On t3.thread_activity call t3_thread_read.',
  'For Grok Bot, first create the webhook routine. In a separate step, set its signature header to "Stripe-Signature" and set a locally generated 64-character hex secret. Then call this tool with the routine callback URL and that same secret.',
  "A whsec_ secret signs Standard Webhooks (Webhook-Signature) instead.",
].join(" ");

/** The three flat webhook tools (Grok Bot's path; ChatGPT uses native events/subscribe). */
export function registerT3WebhookTools(
  server: McpServer,
  deps: T3WebhookToolDeps,
  annotationProfile: AnnotationProfile,
): void {
  server.registerTool(
    "t3_subscribe_webhook",
    {
      title: "Subscribe a T3 webhook",
      description: SUBSCRIBE_DESCRIPTION,
      inputSchema: z.object({
        url: z
          .string()
          .min(1)
          .max(2048)
          .describe("HTTPS callback URL. Private, loopback, and DevSpace's own addresses are refused."),
        secret: z
          .string()
          .min(1)
          .max(200)
          .describe(
            "Signing secret: 32 to 128 characters for Stripe-Signature (64 hex characters recommended), or whsec_ plus base64 of 24 to 64 bytes for Webhook-Signature.",
          ),
        project_ids: idList("Only these projects'").optional(),
        thread_ids: idList("Watch only these threads (t3.thread_activity):").optional(),
        ttl_ms: z
          .number()
          .int()
          .min(MIN_TTL_MS)
          .max(MAX_TTL_MS)
          .optional()
          .describe("Lifetime in ms. Omitted, the subscription lasts as long as your authorization."),
      }),
      outputSchema: subscribeOutput,
      annotations: toolAnnotationsForProfile(annotationProfile, {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      }),
      _meta: {},
    },
    async (input, ctx) => {
      const principal = principalFromAuth(ctx.http?.authInfo);
      if (!principal) return failure("This tool needs an authenticated request.");
      if (principal.kind === "oauth-client") return failure(CHAINLESS_WEBHOOK_REFUSAL);
      if (input.project_ids && input.thread_ids) return failure("Pass project_ids or thread_ids, not both.");

      const secretProblem = webhookSecretProblem(input.secret, true);
      if (secretProblem) return failure(secretProblem);

      let url: URL;
      try {
        url = validateWebhookUrl(input.url, deps.policy);
      } catch (error) {
        if (error instanceof WebhookUrlError) return failure(error.message);

        throw error;
      }

      const filter: T3WebhookFilter = input.thread_ids
        ? { threadIds: input.thread_ids }
        : input.project_ids
          ? { projectIds: input.project_ids }
          : {};
      const tuple = {
        principalKey: principal.key,
        eventName: input.thread_ids ? ("t3.thread_activity" as const) : ("t3.inbox_activity" as const),
        url: url.href,
      };
      const result = await deps.lock(tuple, async () => {
        const now = deps.now();
        // The grant or key may have been revoked while this call waited on the lock.
        const owner = {
          principalKey: principal.key,
          oauthChainId: principal.kind === "oauth-chain" ? principal.oauthChainId : undefined,
        };
        if (!deps.isPrincipalLive(owner, now)) return "revoked" as const;

        return deps.store.upsertWebhook(
          {
            ...tuple,
            secret: input.secret,
            origin: "tool",
            filter,
            ...(principal.kind === "oauth-chain" ? { oauthChainId: principal.oauthChainId } : {}),
            ...(input.ttl_ms !== undefined ? { expiresAtMs: now + input.ttl_ms } : {}),
          },
          now,
          deps.maxSubscriptionsPerPrincipal,
        );
      });
      if (result === "revoked")
        return failure(
          "Your authorization ended before the subscription was saved. Reconnect DevSpace and subscribe again.",
        );
      if (!result.ok) {
        return failure(
          `You already have ${deps.maxSubscriptionsPerPrincipal} active webhook subscriptions. Remove one with t3_unsubscribe_webhook first.`,
        );
      }

      return success({ subscription: summarize(result.webhook), created: result.created });
    },
  );

  server.registerTool(
    "t3_unsubscribe_webhook",
    {
      title: "Unsubscribe a T3 webhook",
      description:
        "Stop a T3 webhook subscription, made by t3_subscribe_webhook or a native events/subscribe. Pass its id, or its url to remove every one of your subscriptions to that URL. Only your own subscriptions are touched.",
      inputSchema: z.object({
        id: z.string().min(1).max(200).optional().describe("Subscription id from t3_list_webhooks."),
        url: z.string().min(1).max(2048).optional().describe("Callback URL the subscription posts to."),
      }),
      outputSchema: unsubscribeOutput,
      annotations: toolAnnotationsForProfile(annotationProfile, {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      }),
      _meta: {},
    },
    async (input, ctx) => {
      const principal = principalFromAuth(ctx.http?.authInfo);
      if (!principal) return failure("This tool needs an authenticated request.");
      if ((input.id === undefined) === (input.url === undefined)) return failure("Pass exactly one of id or url.");

      const { store, dispatcher } = deps;
      const url = input.id === undefined ? (URL.parse(input.url ?? "")?.href ?? input.url ?? "") : undefined;
      const target = input.id === undefined ? undefined : store.getWebhook(input.id);
      // Take the same tuple locks as the subscribe paths, so a subscribe already in flight
      // finishes first and this removal wins instead of being undone by it.
      const tuples =
        url !== undefined
          ? EVENT_NAMES.map((eventName) => ({ principalKey: principal.key, eventName, url }))
          : target && target.principalKey === principal.key
            ? [{ principalKey: principal.key, eventName: target.eventName, url: target.url }]
            : [];
      const remove = async (): Promise<string[]> => {
        if (url !== undefined) {
          const ids = store
            .listWebhooks(principal.key)
            .filter((webhook) => webhook.url === url)
            .map((webhook) => webhook.id);
          store.deleteWebhooksByUrl(principal.key, url);

          return ids;
        }

        return input.id !== undefined && store.deleteWebhook(principal.key, input.id) ? [input.id] : [];
      };
      const ids = await tuples.reduceRight<() => Promise<string[]>>(
        (inner, tuple) => () => deps.lock(tuple, inner),
        remove,
      )();
      for (const id of ids) dispatcher.cancel(id);

      return success({ removed: ids.length, ids });
    },
  );

  server.registerTool(
    "t3_list_webhooks",
    {
      title: "List T3 webhooks",
      description:
        "List your active T3 webhook subscriptions with their event, filters, creation time, expiry, and last recorded delivery. Secrets and callback paths are never shown.",
      inputSchema: z.object({}),
      outputSchema: listOutput,
      annotations: toolAnnotationsForProfile(annotationProfile, {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      _meta: {},
    },
    async (_input, ctx) => {
      const principal = principalFromAuth(ctx.http?.authInfo);
      if (!principal) return failure("This tool needs an authenticated request.");

      const now = deps.now();
      const webhooks = deps.store
        .listWebhooks(principal.key)
        .filter((webhook) => (webhook.expiresAtMs ?? Infinity) > now)
        .map(summarize);

      return success({ webhooks });
    },
  );
}

function summarize(webhook: T3Webhook): z.infer<typeof subscriptionShape> {
  const url = URL.parse(webhook.url);

  return {
    id: webhook.id,
    event_name: webhook.eventName,
    origin: webhook.origin,
    url: url ? `${url.protocol}//${url.host}/…` : "invalid",
    ...(webhook.filter.projectIds ? { project_ids: webhook.filter.projectIds } : {}),
    ...(webhook.filter.threadIds ? { thread_ids: webhook.filter.threadIds } : {}),
    created_at: new Date(webhook.createdAtMs).toISOString(),
    expires_at: webhook.expiresAtMs === undefined ? null : new Date(webhook.expiresAtMs).toISOString(),
    last_delivery_outcome: webhook.lastDelivery?.outcome ?? null,
    last_delivery_event_id: webhook.lastDelivery?.eventId ?? null,
    last_delivery_at: webhook.lastDelivery ? new Date(webhook.lastDelivery.atMs).toISOString() : null,
  };
}

function success(structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
