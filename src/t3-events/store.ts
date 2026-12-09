import { randomUUID } from "node:crypto";
import { and, asc, count, eq, gt, gte, isNull, lt, lte, or, sql } from "drizzle-orm";
import { openDatabase, type DatabaseHandle } from "../db/client.js";
import {
  t3InboxCursors,
  t3RecentEvents,
  t3UpstreamCursors,
  t3Webhooks,
  type T3RecentEventRow,
  type T3WebhookRow,
} from "../db/schema.js";

/** Recent events, idle inbox cursors, and expired webhooks older than this are pruned. */
export const T3_EVENTS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Most reported-outcome keys an inbox cursor keeps; the oldest are dropped first. */
export const MAX_INBOX_REPORTED_KEYS = 500;

export type T3WebhookEventName = "t3.inbox_activity" | "t3.thread_activity";
export type T3WebhookOrigin = "mcp" | "tool";
export type T3DeliveryOutcome = "accepted" | "failed";

export interface T3WebhookFilter {
  projectIds?: string[];
  threadIds?: string[];
}

export interface T3WebhookDelivery {
  outcome: T3DeliveryOutcome;
  eventId: string;
  atMs: number;
}

export interface T3Webhook {
  id: string;
  principalKey: string;
  eventName: T3WebhookEventName;
  url: string;
  secret: string;
  origin: T3WebhookOrigin;
  filter: T3WebhookFilter;
  oauthChainId?: string;
  /** Absent means the subscription lasts as long as its principal's authorization. */
  expiresAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  lastDelivery?: T3WebhookDelivery;
}

export type T3WebhookInput = Pick<
  T3Webhook,
  "principalKey" | "eventName" | "url" | "secret" | "origin" | "filter" | "oauthChainId" | "expiresAtMs"
> & {
  /** The id a new subscription gets, such as one already sent in a verification echo. An existing one keeps its id. */
  id?: string;
};

export type UpsertWebhookResult =
  | { ok: true; webhook: T3Webhook; created: boolean }
  | { ok: false; reason: "limit_reached" };

/** The fields of a T3 milestone the store reads; the whole milestone is kept as its payload. */
export interface T3Milestone {
  id: string;
  type: string;
  occurredAt: string;
  projectId?: string | null;
  threadId?: string | null;
  [field: string]: unknown;
}

export interface T3RecentEvent {
  milestone: T3Milestone;
  ingestedAtMs: number;
}

export interface T3RecentEventPosition {
  ingestedAtMs: number;
  rowId: number;
}

export interface T3InboxCursor {
  cursorMs: number;
  reportedKeys: string[];
}

/**
 * The T3 push event tables in `devspace.sqlite`. Every time is epoch milliseconds (`*Ms`), except a
 * milestone's own ISO `occurredAt`.
 */
export class T3EventStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
    this.migrate();
  }

  /**
   * Records a milestone and advances its stream's cursor in one `BEGIN IMMEDIATE` transaction. The
   * cursor advances even for a milestone already seen. Returns whether the milestone was new.
   */
  ingestMilestone(streamName: string, cursor: string, milestone: T3Milestone, nowMs: number): boolean {
    return this.database.sqlite
      .transaction(() => {
        const inserted = this.database.db
          .insert(t3RecentEvents)
          .values({
            milestoneId: milestone.id,
            eventType: milestone.type,
            projectId: milestone.projectId ?? null,
            threadId: milestone.threadId ?? null,
            occurredAt: milestone.occurredAt,
            ingestedAtMs: nowMs,
            payload: JSON.stringify(milestone),
          })
          .onConflictDoNothing()
          .run();
        this.saveUpstreamCursor(streamName, cursor, nowMs);

        return inserted.changes > 0;
      })
      .immediate();
  }

  /**
   * Records a `truncated` gap at `cursor` and advances the stream's cursor. Returns true only for the
   * first stream to report a gap in that T3 epoch, so one T3 restart is one gap across all streams.
   */
  recordGap(streamName: string, cursor: string, nowMs: number): boolean {
    const epoch = cursorEpoch(cursor);

    return this.database.sqlite
      .transaction(() => {
        const seen = this.database.db
          .select({ streamName: t3UpstreamCursors.streamName })
          .from(t3UpstreamCursors)
          .where(eq(t3UpstreamCursors.lastGapEpoch, epoch))
          .get();
        this.database.db
          .insert(t3UpstreamCursors)
          .values({ streamName, cursor, lastGapEpoch: epoch, updatedAtMs: nowMs })
          .onConflictDoUpdate({
            target: t3UpstreamCursors.streamName,
            set: { cursor, lastGapEpoch: epoch, updatedAtMs: nowMs },
          })
          .run();

        return seen === undefined;
      })
      .immediate();
  }

  getUpstreamCursor(streamName: string): string | undefined {
    return this.database.db
      .select({ cursor: t3UpstreamCursors.cursor })
      .from(t3UpstreamCursors)
      .where(eq(t3UpstreamCursors.streamName, streamName))
      .get()?.cursor;
  }

  /** Checkpoints an acknowledged stream position without manufacturing a milestone or a gap. */
  saveUpstreamCursor(streamName: string, cursor: string, nowMs: number): void {
    this.database.db
      .insert(t3UpstreamCursors)
      .values({ streamName, cursor, updatedAtMs: nowMs })
      .onConflictDoUpdate({ target: t3UpstreamCursors.streamName, set: { cursor, updatedAtMs: nowMs } })
      .run();
  }

  /** Milestones ingested after `sinceMs`, oldest first. */
  listRecentEvents(sinceMs: number, limit: number): T3RecentEvent[] {
    return this.database.db
      .select()
      .from(t3RecentEvents)
      .where(gt(t3RecentEvents.ingestedAtMs, sinceMs))
      .orderBy(asc(t3RecentEvents.ingestedAtMs), asc(t3RecentEvents.milestoneId))
      .limit(limit)
      .all()
      .map(rowToRecentEvent);
  }

  /** Inclusive time window, with ties ordered by insertion so later writes at the boundary can be read. */
  listRecentEventsPage(
    sinceMs: number,
    throughMs: number,
    limit: number,
    after?: T3RecentEventPosition,
    projectIds?: readonly string[],
  ): (T3RecentEvent & T3RecentEventPosition)[] {
    const time = t3RecentEvents.ingestedAtMs;
    const rowId = sql<number>`${t3RecentEvents}.rowid`;

    return this.database.db
      .select({ payload: t3RecentEvents.payload, ingestedAtMs: time, rowId })
      .from(t3RecentEvents)
      .where(
        and(
          gte(time, sinceMs),
          lte(time, throughMs),
          projectIds &&
            sql`${t3RecentEvents.projectId} in (select value from json_each(${JSON.stringify(projectIds)}))`,
          after && or(gt(time, after.ingestedAtMs), and(eq(time, after.ingestedAtMs), gt(rowId, after.rowId))),
        ),
      )
      .orderBy(asc(time), asc(rowId))
      .limit(limit)
      .all()
      .map((row) => ({ ...rowToRecentEvent(row), rowId: row.rowId }));
  }

  /**
   * Creates the subscription, or updates the one with the same `(principalKey, eventName, url)`,
   * keeping its `id` and `createdAtMs` and replacing its secret, filter, chain, and expiry. A new or
   * expired subscription is refused when the principal already holds `maxPerPrincipal` active ones.
   */
  upsertWebhook(input: T3WebhookInput, nowMs: number, maxPerPrincipal: number): UpsertWebhookResult {
    return this.database.sqlite
      .transaction((): UpsertWebhookResult => {
        const existing = this.getWebhookByTuple(input.principalKey, input.eventName, input.url);
        const refreshesActive = existing !== undefined && (existing.expiresAtMs ?? Infinity) > nowMs;
        if (!refreshesActive && this.countActiveWebhooks(input.principalKey, nowMs) >= maxPerPrincipal) {
          return { ok: false, reason: "limit_reached" };
        }

        const fields = {
          secret: input.secret,
          origin: input.origin,
          filter: JSON.stringify(input.filter),
          oauthChainId: input.oauthChainId ?? null,
          expiresAtMs: input.expiresAtMs ?? null,
          updatedAtMs: nowMs,
        };
        const row = this.database.db
          .insert(t3Webhooks)
          .values({
            id: input.id ?? `whk_${randomUUID()}`,
            principalKey: input.principalKey,
            eventName: input.eventName,
            url: input.url,
            createdAtMs: nowMs,
            ...fields,
          })
          .onConflictDoUpdate({ target: [t3Webhooks.principalKey, t3Webhooks.eventName, t3Webhooks.url], set: fields })
          .returning()
          .get();

        return { ok: true, webhook: rowToWebhook(row), created: !existing };
      })
      .immediate();
  }

  getWebhook(id: string): T3Webhook | undefined {
    const row = this.database.db.select().from(t3Webhooks).where(eq(t3Webhooks.id, id)).get();

    return row ? rowToWebhook(row) : undefined;
  }

  getWebhookByTuple(principalKey: string, eventName: T3WebhookEventName, url: string): T3Webhook | undefined {
    const row = this.database.db
      .select()
      .from(t3Webhooks)
      .where(
        and(eq(t3Webhooks.principalKey, principalKey), eq(t3Webhooks.eventName, eventName), eq(t3Webhooks.url, url)),
      )
      .get();

    return row ? rowToWebhook(row) : undefined;
  }

  /** The principal's subscriptions, expired ones included, oldest first. */
  listWebhooks(principalKey: string): T3Webhook[] {
    return this.database.db
      .select()
      .from(t3Webhooks)
      .where(eq(t3Webhooks.principalKey, principalKey))
      .orderBy(asc(t3Webhooks.createdAtMs), asc(t3Webhooks.id))
      .all()
      .map(rowToWebhook);
  }

  /** Every principal's subscriptions that have not expired at `nowMs`. */
  listActiveWebhooks(nowMs: number): T3Webhook[] {
    return this.database.db
      .select()
      .from(t3Webhooks)
      .where(or(isNull(t3Webhooks.expiresAtMs), gt(t3Webhooks.expiresAtMs, nowMs)))
      .orderBy(asc(t3Webhooks.createdAtMs), asc(t3Webhooks.id))
      .all()
      .map(rowToWebhook);
  }

  /** Deletes the principal's subscription `id`; another principal's subscription is left alone. */
  deleteWebhook(principalKey: string, id: string): boolean {
    return (
      this.database.db
        .delete(t3Webhooks)
        .where(and(eq(t3Webhooks.principalKey, principalKey), eq(t3Webhooks.id, id)))
        .run().changes > 0
    );
  }

  /** Deletes every subscription of the principal to `url`, whatever its event name. Returns how many. */
  deleteWebhooksByUrl(principalKey: string, url: string): number {
    return this.database.db
      .delete(t3Webhooks)
      .where(and(eq(t3Webhooks.principalKey, principalKey), eq(t3Webhooks.url, url)))
      .run().changes;
  }

  deleteWebhookByTuple(principalKey: string, eventName: T3WebhookEventName, url: string): boolean {
    return (
      this.database.db
        .delete(t3Webhooks)
        .where(
          and(eq(t3Webhooks.principalKey, principalKey), eq(t3Webhooks.eventName, eventName), eq(t3Webhooks.url, url)),
        )
        .run().changes > 0
    );
  }

  /** Deletes a subscription whatever its principal, as on a `410 Gone` from its endpoint. */
  deleteWebhookById(id: string): boolean {
    return this.database.db.delete(t3Webhooks).where(eq(t3Webhooks.id, id)).run().changes > 0;
  }

  /** Deletes every subscription made under the OAuth grant chain. Returns how many. */
  deleteWebhooksByChain(chainId: string): number {
    return this.database.db.delete(t3Webhooks).where(eq(t3Webhooks.oauthChainId, chainId)).run().changes;
  }

  recordDelivery(id: string, delivery: T3WebhookDelivery): void {
    this.database.db
      .update(t3Webhooks)
      .set({
        lastDeliveryOutcome: delivery.outcome,
        lastDeliveryEventId: delivery.eventId,
        lastDeliveryAtMs: delivery.atMs,
      })
      .where(eq(t3Webhooks.id, id))
      .run();
  }

  getInboxCursor(principalKey: string, reader: string): T3InboxCursor | undefined {
    const row = this.database.db
      .select()
      .from(t3InboxCursors)
      .where(and(eq(t3InboxCursors.principalKey, principalKey), eq(t3InboxCursors.reader, reader)))
      .get();

    return row ? { cursorMs: row.cursorMs, reportedKeys: JSON.parse(row.reportedKeys) as string[] } : undefined;
  }

  /** Scoped reads retain their reported keys until the cursor can advance. */
  saveInboxCursor(
    principalKey: string,
    reader: string,
    cursor: T3InboxCursor,
    nowMs: number,
    { keepAllReportedKeys = false }: { keepAllReportedKeys?: boolean } = {},
  ): void {
    const fields = {
      cursorMs: cursor.cursorMs,
      reportedKeys: JSON.stringify(
        keepAllReportedKeys ? cursor.reportedKeys : cursor.reportedKeys.slice(-MAX_INBOX_REPORTED_KEYS),
      ),
      updatedAtMs: nowMs,
    };
    this.database.db
      .insert(t3InboxCursors)
      .values({ principalKey, reader, ...fields })
      .onConflictDoUpdate({ target: [t3InboxCursors.principalKey, t3InboxCursors.reader], set: fields })
      .run();
  }

  /**
   * Deletes recent events ingested and inbox cursors last saved more than `T3_EVENTS_RETENTION_MS`
   * before `nowMs`, and subscriptions expired at `nowMs`. Returns how many rows of each went.
   */
  prune(nowMs: number): { recentEvents: number; inboxCursors: number; webhooks: number } {
    const cutoffMs = nowMs - T3_EVENTS_RETENTION_MS;

    return this.database.sqlite.transaction(() => ({
      recentEvents: this.database.db.delete(t3RecentEvents).where(lt(t3RecentEvents.ingestedAtMs, cutoffMs)).run()
        .changes,
      inboxCursors: this.database.db.delete(t3InboxCursors).where(lt(t3InboxCursors.updatedAtMs, cutoffMs)).run()
        .changes,
      webhooks: this.database.db.delete(t3Webhooks).where(lte(t3Webhooks.expiresAtMs, nowMs)).run().changes,
    }))();
  }

  close(): void {
    this.database.close();
  }

  private countActiveWebhooks(principalKey: string, nowMs: number): number {
    return (
      this.database.db
        .select({ value: count() })
        .from(t3Webhooks)
        .where(
          and(
            eq(t3Webhooks.principalKey, principalKey),
            or(isNull(t3Webhooks.expiresAtMs), gt(t3Webhooks.expiresAtMs, nowMs)),
          ),
        )
        .get()?.value ?? 0
    );
  }

  private migrate(): void {
    this.database.sqlite.exec(`
      create table if not exists t3_upstream_cursors (
        stream_name text primary key,
        cursor text not null,
        last_gap_epoch text,
        updated_at_ms integer not null
      );

      create table if not exists t3_recent_events (
        milestone_id text primary key,
        event_type text not null,
        project_id text,
        thread_id text,
        occurred_at text not null,
        ingested_at_ms integer not null,
        payload text not null
      );

      create index if not exists t3_recent_events_ingested_idx
        on t3_recent_events(ingested_at_ms);

      create table if not exists t3_webhooks (
        id text primary key,
        principal_key text not null,
        event_name text not null,
        url text not null,
        secret text not null,
        origin text not null,
        filter text not null,
        oauth_chain_id text,
        expires_at_ms integer,
        created_at_ms integer not null,
        updated_at_ms integer not null,
        last_delivery_outcome text,
        last_delivery_event_id text,
        last_delivery_at_ms integer
      );

      create unique index if not exists t3_webhooks_tuple_idx
        on t3_webhooks(principal_key, event_name, url);

      create index if not exists t3_webhooks_chain_idx
        on t3_webhooks(oauth_chain_id);

      create table if not exists t3_inbox_cursors (
        principal_key text not null,
        reader text not null,
        cursor_ms integer not null,
        reported_keys text not null,
        updated_at_ms integer not null,
        primary key (principal_key, reader)
      );
    `);
  }
}

/** The epoch of a T3 milestone cursor (`<epoch>.<seq>`). */
function cursorEpoch(cursor: string): string {
  const dot = cursor.indexOf(".");

  return dot === -1 ? cursor : cursor.slice(0, dot);
}

function rowToRecentEvent(row: Pick<T3RecentEventRow, "payload" | "ingestedAtMs">): T3RecentEvent {
  return { milestone: JSON.parse(row.payload) as T3Milestone, ingestedAtMs: row.ingestedAtMs };
}

function rowToWebhook(row: T3WebhookRow): T3Webhook {
  return {
    id: row.id,
    principalKey: row.principalKey,
    eventName: row.eventName === "t3.thread_activity" ? "t3.thread_activity" : "t3.inbox_activity",
    url: row.url,
    secret: row.secret,
    origin: row.origin === "mcp" ? "mcp" : "tool",
    filter: JSON.parse(row.filter) as T3WebhookFilter,
    ...(row.oauthChainId ? { oauthChainId: row.oauthChainId } : {}),
    ...(row.expiresAtMs !== null ? { expiresAtMs: row.expiresAtMs } : {}),
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
    ...(row.lastDeliveryOutcome && row.lastDeliveryEventId && row.lastDeliveryAtMs !== null
      ? {
          lastDelivery: {
            outcome: row.lastDeliveryOutcome === "accepted" ? "accepted" : "failed",
            eventId: row.lastDeliveryEventId,
            atMs: row.lastDeliveryAtMs,
          },
        }
      : {}),
  };
}
