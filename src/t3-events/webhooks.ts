import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { inboxProjectScope } from "./principal.js";
import type { T3EventStore, T3Milestone, T3Webhook, T3WebhookEventName } from "./store.js";
import { pinnedLookup, resolveWebhookTarget, type ResolveAll, type WebhookUrlPolicy } from "./url.js";

/** Most response bytes read from a callback; the rest is discarded. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Delays before each retry of a 429, 5xx, or network failure. One initial attempt plus one retry per entry. */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];
/** Milestones kept per coalesced delivery; more are counted but not listed. */
const MAX_COALESCED_ENTRIES = 1_000;
const MIN_WHSEC_BYTES = 24;
const MAX_WHSEC_BYTES = 64;
const MIN_RAW_SECRET_LENGTH = 32;
const MAX_RAW_SECRET_LENGTH = 128;

// ---------------------------------------------------------------------------------------------
// Signing and secrets
// ---------------------------------------------------------------------------------------------

export interface SignInput {
  webhookId: string;
  timestampSec: number;
  body: string;
  secret: string;
  subscriptionId: string;
}

/**
 * Watercooler v2's signature: a `whsec_` secret signs Standard Webhooks (`Webhook-Signature`) with
 * its base64-decoded key; any other secret is a raw UTF-8 key for `Stripe-Signature`.
 */
export function signWebhook(input: SignInput): Record<string, string> {
  const ts = String(Math.floor(input.timestampSec));
  const headers = {
    "Webhook-Id": input.webhookId,
    "Webhook-Timestamp": ts,
    "X-MCP-Subscription-Id": input.subscriptionId,
  };
  if (input.secret.startsWith("whsec_")) {
    const key = Buffer.from(input.secret.slice("whsec_".length), "base64");
    const hmac = createHmac("sha256", key).update(`${input.webhookId}.${ts}.${input.body}`);

    return { ...headers, "Webhook-Signature": `v1,${hmac.digest("base64")}` };
  }

  const hmac = createHmac("sha256", Buffer.from(input.secret, "utf8")).update(`${ts}.${input.body}`);

  return { ...headers, "Stripe-Signature": `t=${ts},v1=${hmac.digest("hex")}` };
}

/**
 * Why a webhook secret is unusable, or undefined when it is fine. A `whsec_` secret must be strict
 * base64 of 24 to 64 bytes. With `allowRaw`, any other secret is a Stripe-style key of 32 to 128
 * printable ASCII characters without spaces.
 */
export function webhookSecretProblem(secret: string, allowRaw: boolean): string | undefined {
  if (secret.startsWith("whsec_")) {
    const encoded = secret.slice("whsec_".length);
    const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ? Buffer.from(encoded, "base64") : undefined;
    if (!bytes || bytes.toString("base64") !== encoded) return "A whsec_ secret must be strict base64 after whsec_.";
    if (bytes.length < MIN_WHSEC_BYTES || bytes.length > MAX_WHSEC_BYTES) {
      return `A whsec_ secret must decode to ${MIN_WHSEC_BYTES} to ${MAX_WHSEC_BYTES} bytes.`;
    }

    return undefined;
  }
  if (!allowRaw) return "The secret must be a whsec_ Standard Webhooks secret.";
  if (
    secret.length < MIN_RAW_SECRET_LENGTH ||
    secret.length > MAX_RAW_SECRET_LENGTH ||
    !/^[\x21-\x7e]+$/.test(secret)
  ) {
    return `A Stripe-Signature secret must be ${MIN_RAW_SECRET_LENGTH} to ${MAX_RAW_SECRET_LENGTH} printable characters without spaces, such as 64 hex characters.`;
  }

  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Pinned POST
// ---------------------------------------------------------------------------------------------

export interface WebhookPostOptions {
  policy: WebhookUrlPolicy;
  /** One deadline over DNS, connect, and the response. */
  timeoutMs: number;
  signal?: AbortSignal;
  resolveAll?: ResolveAll;
}

export interface WebhookResponse {
  status: number;
  /** At most 64 KiB of the response body. */
  body: string;
}

/**
 * POSTs `body` to the callback over a fresh socket that may only connect to the addresses
 * `resolveWebhookTarget` validated. Redirects are never followed. Throws on a refused URL, a network
 * failure, or the deadline; any HTTP status resolves.
 */
export async function postWebhook(
  url: string,
  body: string,
  headers: Record<string, string>,
  options: WebhookPostOptions,
): Promise<WebhookResponse> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const target = new URL(url);
  const addresses = await untilAborted(resolveWebhookTarget(target, options.policy, options.resolveAll), signal);
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const secure = target.protocol === "https:";

  return await new Promise<WebhookResponse>((resolve, reject) => {
    const request = (secure ? httpsRequest : httpRequest)(
      target,
      {
        method: "POST",
        agent: false,
        lookup: pinnedLookup(addresses),
        // Node warns when SNI carries an IP address, so only a hostname is sent.
        ...(secure && isIP(hostname) === 0 ? { servername: hostname } : {}),
        signal,
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          "user-agent": "DevSpace-Webhooks/1",
        },
      },
      (response) => readCapped(response).then(resolve, reject),
    );
    request.once("error", reject);
    request.end(body);
  });
}

function readCapped(response: IncomingMessage): Promise<WebhookResponse> {
  const status = response.statusCode ?? 0;

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") });
    response.on("data", (chunk: Buffer) => {
      const room = MAX_RESPONSE_BYTES - size;
      chunks.push(chunk.subarray(0, room));
      size += Math.min(chunk.length, room);
      if (size < MAX_RESPONSE_BYTES) return;

      response.destroy();
      finish();
    });
    response.once("end", finish);
    response.once("error", reject);
  });
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });

  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/**
 * The native `events/subscribe` handshake: POSTs a signed `{ type: "verification", challenge }` and
 * requires a 2xx answer that echoes the challenge.
 */
export async function sendVerificationEcho(
  url: string,
  subscriptionId: string,
  secret: string,
  policy: WebhookUrlPolicy,
  timeoutMs: number,
): Promise<void> {
  const challenge = randomBytes(24).toString("hex");
  const body = JSON.stringify({ type: "verification", challenge });
  const headers = signWebhook({
    webhookId: `msg_verification_${randomUUID()}`,
    timestampSec: Date.now() / 1000,
    body,
    secret,
    subscriptionId,
  });
  const response = await postWebhook(url, body, headers, { policy, timeoutMs });
  const echoed = parseJson(response.body);
  if (response.status < 200 || response.status >= 300 || !isRecord(echoed) || echoed.challenge !== challenge) {
    throw new Error(`Callback verification failed (HTTP ${response.status}).`);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------------------------

/** What a coalesced delivery lists for one milestone. */
interface CoalescedEntry {
  kind: string;
  /** Set on a thread subscription's `thread.input_resolved`, checked for self-actions when it fires. */
  requestId?: string;
}

/**
 * One subscription's pending delivery. `firstAtMs` starts the window and `lastAtMs` is the last
 * arrival; the timer fires at `min(max(lastAtMs, firstAtMs) + quiet, firstAtMs + max)`. A milestone
 * that arrives while a delivery is in flight sets `dirty`, and a new window opens when it completes.
 */
interface Coalescer {
  subscriptionId: string;
  principalKey: string;
  firstAtMs: number;
  lastAtMs: number;
  entries: CoalescedEntry[];
  /** Milestones past `MAX_COALESCED_ENTRIES`, counted but not listed. */
  overflow: number;
  truncated: boolean;
  timer?: unknown;
  inFlight: boolean;
  dirty: boolean;
}

interface Batch {
  entries: CoalescedEntry[];
  overflow: number;
  truncated: boolean;
  lastAtMs: number;
}

export interface DispatcherClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Posts one signed delivery. The default is the pinned `postWebhook`. */
export type WebhookPoster = (
  url: string,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<{ status: number }>;

export interface T3WebhookDispatcherOptions {
  store: T3EventStore;
  /** Whether `principalKey` itself answered `requestId` (its resolution must not wake it). */
  isSelfAction: (requestId: string, principalKey: string) => boolean;
  /** Whether the subscription's OAuth grant chain or static key is still valid. */
  isPrincipalLive: (webhook: T3Webhook, nowMs: number) => boolean;
  policy: WebhookUrlPolicy;
  quietWindowMs: number;
  maxCoalesceMs: number;
  timeoutMs: number;
  retryDelaysMs?: readonly number[];
  clock?: DispatcherClock;
  post?: WebhookPoster;
  log?: (level: "info" | "warn", event: string, fields: Record<string, unknown>) => void;
}

type AttemptOutcome = "accepted" | "gone" | "retry" | "drop";

/** Milestone types that wake `t3.inbox_activity`; resolutions are only logged for `t3_inbox`. */
const INBOX_WAKE_TYPES = new Set(["thread.run_settled", "thread.needs_input", "thread.guest_request", "pr.watch_wake"]);

/** Which milestones each event delivers. A gap matches every subscription. */
const SUBSCRIPTION_MATCHES: Record<T3WebhookEventName, (webhook: T3Webhook, milestone: T3Milestone) => boolean> = {
  "t3.inbox_activity": ({ filter }, milestone) =>
    INBOX_WAKE_TYPES.has(milestone.type) &&
    (!filter.projectIds ||
      (typeof milestone.projectId === "string" && filter.projectIds.includes(milestone.projectId))),
  "t3.thread_activity": ({ filter }, milestone) =>
    typeof milestone.threadId === "string" && (filter.threadIds?.includes(milestone.threadId) ?? false),
};

const NEXT_STEP: Record<T3WebhookEventName, string> = {
  "t3.inbox_activity": "Call t3_inbox.",
  "t3.thread_activity": "Call t3_thread_read.",
};

const SYSTEM_CLOCK: DispatcherClock = {
  now: Date.now,
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Coalesces milestones per subscription in memory and delivers each batch as one signed pointer
 * webhook. Subscriptions live in SQLite; a delivery re-reads its row before every attempt, so an
 * unsubscribe, expiry, secret change, or revoked grant takes effect before the next POST.
 */
export class T3WebhookDispatcher {
  private readonly coalescers = new Map<string, Coalescer>();
  private readonly shutdown = new AbortController();
  private readonly clock: DispatcherClock;
  private readonly retryDelaysMs: readonly number[];
  private readonly post: WebhookPoster;

  constructor(private readonly options: T3WebhookDispatcherOptions) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.post =
      options.post ??
      ((url, body, headers, signal) =>
        postWebhook(url, body, headers, { policy: options.policy, timeoutMs: options.timeoutMs, signal }));
  }

  onMilestone(milestone: T3Milestone): void {
    if (this.shutdown.signal.aborted) return;

    const kind = milestoneKind(milestone.type);
    const requestId =
      milestone.type === "thread.input_resolved" && typeof milestone.requestId === "string"
        ? milestone.requestId
        : undefined;
    for (const webhook of this.options.store.listActiveWebhooks(this.clock.now())) {
      if (!SUBSCRIPTION_MATCHES[webhook.eventName](webhook, milestone)) continue;

      const entry = webhook.eventName === "t3.thread_activity" && requestId ? { kind, requestId } : { kind };
      this.enqueue(webhook, (coalescer) => {
        if (coalescer.entries.length < MAX_COALESCED_ENTRIES) coalescer.entries.push(entry);
        else coalescer.overflow += 1;
      });
    }
  }

  /** An upstream gap may have hidden anything, so every subscription gets a `truncated` wake. */
  onGap(): void {
    if (this.shutdown.signal.aborted) return;

    for (const webhook of this.options.store.listActiveWebhooks(this.clock.now())) {
      this.enqueue(webhook, (coalescer) => {
        coalescer.truncated = true;
      });
    }
  }

  /** Drops the subscription's pending batch. A delivery in flight stops before its next attempt. */
  cancel(subscriptionId: string): void {
    const coalescer = this.coalescers.get(subscriptionId);
    if (!coalescer) return;

    this.clock.clearTimeout(coalescer.timer);
    this.coalescers.delete(subscriptionId);
  }

  pendingCount(): number {
    return this.coalescers.size;
  }

  close(): void {
    this.shutdown.abort();
    for (const coalescer of this.coalescers.values()) this.clock.clearTimeout(coalescer.timer);
    this.coalescers.clear();
  }

  private enqueue(webhook: T3Webhook, add: (coalescer: Coalescer) => void): void {
    const now = this.clock.now();
    let coalescer = this.coalescers.get(webhook.id);
    if (!coalescer) {
      coalescer = {
        subscriptionId: webhook.id,
        principalKey: webhook.principalKey,
        firstAtMs: now,
        lastAtMs: now,
        entries: [],
        overflow: 0,
        truncated: false,
        inFlight: false,
        dirty: false,
      };
      this.coalescers.set(webhook.id, coalescer);
    } else if (!coalescer.inFlight && !hasPending(coalescer)) {
      coalescer.firstAtMs = now;
    }

    add(coalescer);
    coalescer.lastAtMs = now;
    if (coalescer.inFlight) {
      coalescer.dirty = true;

      return;
    }

    this.arm(coalescer);
  }

  private arm(coalescer: Coalescer): void {
    const { quietWindowMs, maxCoalesceMs } = this.options;
    const dueAtMs = Math.min(
      Math.max(coalescer.lastAtMs, coalescer.firstAtMs) + quietWindowMs,
      coalescer.firstAtMs + maxCoalesceMs,
    );
    this.clock.clearTimeout(coalescer.timer);
    coalescer.timer = this.clock.setTimeout(() => void this.fire(coalescer), Math.max(0, dueAtMs - this.clock.now()));
  }

  private async fire(coalescer: Coalescer): Promise<void> {
    if (this.coalescers.get(coalescer.subscriptionId) !== coalescer) return;

    const batch: Batch = {
      entries: coalescer.entries.filter(
        (entry) => !entry.requestId || !this.options.isSelfAction(entry.requestId, coalescer.principalKey),
      ),
      overflow: coalescer.overflow,
      truncated: coalescer.truncated,
      lastAtMs: coalescer.lastAtMs,
    };
    coalescer.timer = undefined;
    coalescer.entries = [];
    coalescer.overflow = 0;
    coalescer.truncated = false;
    coalescer.inFlight = true;
    coalescer.dirty = false;

    try {
      if (batch.entries.length > 0 || batch.overflow > 0 || batch.truncated) await this.deliver(coalescer, batch);
    } catch (error) {
      this.options.log?.("warn", "t3_webhook_delivery_error", {
        subscriptionId: coalescer.subscriptionId,
        error: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      coalescer.inFlight = false;
      if (this.coalescers.get(coalescer.subscriptionId) === coalescer) {
        if (coalescer.dirty && !this.shutdown.signal.aborted) {
          coalescer.firstAtMs = this.clock.now();
          this.arm(coalescer);
        } else {
          this.coalescers.delete(coalescer.subscriptionId);
        }
      }
    }
  }

  private async deliver(coalescer: Coalescer, batch: Batch): Promise<void> {
    const { store } = this.options;
    const eventId = `evt_${randomUUID()}`;
    let body: string | undefined;

    for (let attempt = 0; ; attempt += 1) {
      if (this.shutdown.signal.aborted || this.coalescers.get(coalescer.subscriptionId) !== coalescer) return;

      // Re-read every attempt: an unsubscribe, a refreshed secret, an expiry, or a revoked grant
      // since the last attempt applies now.
      const webhook = store.getWebhook(coalescer.subscriptionId);
      if (!webhook) return;

      const now = this.clock.now();
      if ((webhook.expiresAtMs ?? Infinity) <= now || !this.options.isPrincipalLive(webhook, now)) {
        store.deleteWebhookById(webhook.id);
        this.log("info", "t3_webhook_removed", webhook, { reason: "authorization_ended" });

        return;
      }

      if (attempt === 0 && webhook.eventName === "t3.inbox_activity") {
        const allProjects = store.getInboxCursor(webhook.principalKey, "webhook");
        if (allProjects && allProjects.cursorMs >= batch.lastAtMs) return;

        if (webhook.filter.projectIds) {
          const scope = inboxProjectScope(webhook.principalKey, webhook.filter.projectIds);
          const scopedRead = store.getInboxCursor(scope.cursorPrincipal, "webhook");
          if (scopedRead && scopedRead.cursorMs >= batch.lastAtMs) return;
        }
      }

      body ??= JSON.stringify(deliveryPayload(webhook, eventId, batch, now));
      const headers = signWebhook({
        webhookId: eventId,
        timestampSec: now / 1000,
        body,
        secret: webhook.secret,
        subscriptionId: webhook.id,
      });
      const outcome = await this.attempt(webhook.url, body, headers);
      if (outcome === "accepted" || outcome === "drop") {
        store.recordDelivery(webhook.id, {
          outcome: outcome === "accepted" ? "accepted" : "failed",
          eventId,
          atMs: now,
        });
        this.log("info", "t3_webhook_delivered", webhook, { outcome, attempt: attempt + 1 });

        return;
      }
      if (outcome === "gone") {
        store.deleteWebhookById(webhook.id);
        this.log("info", "t3_webhook_removed", webhook, { reason: "gone" });

        return;
      }

      const delayMs = this.retryDelaysMs[attempt];
      if (delayMs === undefined) {
        store.recordDelivery(webhook.id, { outcome: "failed", eventId, atMs: now });
        this.log("warn", "t3_webhook_delivered", webhook, { outcome: "failed", attempt: attempt + 1 });

        return;
      }

      await this.sleep(delayMs);
    }
  }

  private async attempt(url: string, body: string, headers: Record<string, string>): Promise<AttemptOutcome> {
    let status: number;
    try {
      status = (await this.post(url, body, headers, this.shutdown.signal)).status;
    } catch {
      return "retry";
    }

    if (status >= 200 && status < 300) return "accepted";
    if (status === 410) return "gone";
    if (status === 429 || status >= 500) return "retry";

    return "drop";
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.shutdown.signal;
      if (signal.aborted) {
        resolve();

        return;
      }

      const handle = this.clock.setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, ms);
      const stop = () => {
        this.clock.clearTimeout(handle);
        resolve();
      };
      signal.addEventListener("abort", stop, { once: true });
    });
  }

  private log(level: "info" | "warn", event: string, webhook: T3Webhook, fields: Record<string, unknown>): void {
    this.options.log?.(level, event, { subscriptionId: webhook.id, host: callbackHost(webhook.url), ...fields });
  }
}

function hasPending(coalescer: Coalescer): boolean {
  return coalescer.entries.length > 0 || coalescer.overflow > 0 || coalescer.truncated;
}

/** `thread.run_settled` → `run_settled`, `pr.watch_wake` → `pr_watch_wake`. */
function milestoneKind(type: string): string {
  return type.startsWith("thread.") ? type.slice("thread.".length) : type.replaceAll(".", "_");
}

/** Pointer only: kinds and counts, never thread content. */
function deliveryPayload(webhook: T3Webhook, eventId: string, batch: Batch, nowMs: number): Record<string, unknown> {
  const threadIds = webhook.eventName === "t3.thread_activity" ? { threadIds: webhook.filter.threadIds ?? [] } : {};

  return {
    eventId,
    name: webhook.eventName,
    timestamp: new Date(nowMs).toISOString(),
    data: {
      kinds: [...new Set(batch.entries.map((entry) => entry.kind))],
      count: batch.entries.length + batch.overflow,
      truncated: batch.truncated,
      next: NEXT_STEP[webhook.eventName],
      ...threadIds,
    },
    cursor: null,
  };
}

/** The callback's host, for logs and listings; never its path or query. */
function callbackHost(url: string): string {
  return URL.parse(url)?.host ?? "invalid";
}
