import { setTimeout as delay } from "node:timers/promises";
import type { T3EventStreamConnection } from "../t3-bridge.js";
import type { T3EventStore, T3Milestone } from "./store.js";

export const T3_EVENT_STREAM_NAMES = [
  "thread.run_settled",
  "thread.needs_input",
  "thread.input_resolved",
  "thread.guest_request",
  "thread.guest_request_resolved",
  "pr.watch_wake",
] as const;

export type T3EventStreamName = (typeof T3_EVENT_STREAM_NAMES)[number];

export interface T3EventStreamGap {
  streamName: T3EventStreamName;
  cursor: string;
}

export interface T3EventStreamFollowerOptions {
  connection: T3EventStreamConnection;
  store: T3EventStore;
  onMilestone?: (milestone: T3Milestone) => void;
  onGap?: (gap: T3EventStreamGap) => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

const PROTOCOL_VERSION = "2026-07-28";
const CONNECT_TIMEOUT_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const MAX_FRAME_CHARS = 1024 * 1024;

interface StreamPosition {
  cursor: string;
  epoch: number;
  seq: number;
}

/** One stateless subscription per upstream event name, sharing the bridge's credential. */
export class T3EventStreamFollower {
  private readonly now: () => number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly positions = new Map<T3EventStreamName, StreamPosition>();
  private readonly connected = new Set<T3EventStreamName>();
  private epoch = -1;
  private run?: { controller: AbortController; done: Promise<void[]> };

  constructor(private readonly options: T3EventStreamFollowerOptions) {
    this.now = options.now ?? Date.now;
    this.initialBackoffMs = options.initialBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 15_000;
  }

  start(): void {
    if (this.run) return;

    for (const name of T3_EVENT_STREAM_NAMES) {
      const position = streamPosition(this.options.store.getUpstreamCursor(name));
      if (!position || this.positions.has(name)) continue;

      this.positions.set(name, position);
      this.epoch = Math.max(this.epoch, position.epoch);
    }

    const controller = new AbortController();
    const done = Promise.all(T3_EVENT_STREAM_NAMES.map((name) => this.follow(name, controller.signal)));
    this.run = { controller, done };
  }

  async stop(): Promise<void> {
    const run = this.run;
    if (!run) return;

    run.controller.abort();
    await run.done;
    if (this.run === run) this.run = undefined;
  }

  /** Streams acknowledged by the current T3 hub. */
  connectedCount(): number {
    return this.connected.size;
  }

  private async follow(name: T3EventStreamName, signal: AbortSignal): Promise<void> {
    let backoff = this.initialBackoffMs;
    while (!signal.aborted) {
      try {
        await this.connect(name, signal);
      } catch {
        // HTTP failures, EOF and bad frames all reconnect from the last accepted position.
      } finally {
        if (this.connected.delete(name)) backoff = this.initialBackoffMs;
      }
      if (signal.aborted) break;

      await delay(backoff, undefined, { signal }).catch(() => undefined);
      backoff = Math.min(backoff * 2, this.maxBackoffMs);
    }
  }

  private async connect(name: T3EventStreamName, shutdown: AbortSignal): Promise<void> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([shutdown, attempt.signal]);
    let timeout = setTimeout(() => attempt.abort(), CONNECT_TIMEOUT_MS);

    try {
      const { connection } = this.options;
      const origin = await untilAborted(connection.resolveOrigin(), signal);
      const endpoint = loopbackEndpoint(origin);
      const token = await untilAborted(connection.getToken(), signal);
      const cursor = this.positions.get(name)?.cursor ?? null;
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-protocol-version": PROTOCOL_VERSION,
          "mcp-method": "events/stream",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events/stream",
          params: {
            name,
            arguments: {},
            cursor,
            heartbeatMs: HEARTBEAT_MS,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
              "io.modelcontextprotocol/clientInfo": { name: "devspace", version: "1" },
            },
          },
        }),
        signal,
      });

      const isSse = response.headers.get("content-type")?.split(";", 1)[0] === "text/event-stream";
      if (!response.ok || !response.body || !isSse) {
        await response.body?.cancel();
        if (response.status === 401) await untilAborted(connection.refreshRejectedToken(token), signal);

        return;
      }

      for await (const data of readSse(response.body)) {
        signal.throwIfAborted();
        clearTimeout(timeout);
        timeout = setTimeout(() => attempt.abort(), HEARTBEAT_MS * 3);
        if (!this.acceptFrame(name, JSON.parse(data))) break;
      }
    } finally {
      clearTimeout(timeout);
      attempt.abort();
    }
  }

  private acceptFrame(name: T3EventStreamName, message: unknown): boolean {
    if (!isRecord(message)) return true;
    if (message.error || message.method === "notifications/events/terminated") return false;

    const params = message.params;
    if (!isRecord(params)) return true;

    const position = streamPosition(params.cursor);
    if (!position) return true;
    if (position.epoch < this.epoch) return false;

    const active = message.method === "notifications/events/active";
    if (position.epoch > this.epoch) {
      if (!active) return true;

      this.epoch = position.epoch;
      this.connected.clear();
    }
    const previous = this.positions.get(name);
    if (previous?.epoch === position.epoch && previous.seq > position.seq) return true;

    if (active) this.connected.add(name);
    if (!this.connected.has(name)) return true;

    const { store, onMilestone, onGap } = this.options;
    if (active && params.truncated === true) {
      if (store.recordGap(name, position.cursor, this.now())) {
        onGap?.({ streamName: name, cursor: position.cursor });
      }
    } else if (active || message.method === "notifications/events/heartbeat") {
      if (previous?.cursor !== position.cursor) store.saveUpstreamCursor(name, position.cursor, this.now());
    } else if (message.method === "notifications/events/event") {
      const milestone = params.data;
      if (!isMilestone(milestone, name)) return false;

      if (store.ingestMilestone(name, position.cursor, milestone, this.now())) onMilestone?.(milestone);
    } else {
      return true;
    }

    this.positions.set(name, position);

    return true;
  }
}

function streamPosition(cursor: unknown): StreamPosition | undefined {
  if (typeof cursor !== "string") return undefined;

  const match = /^([0-9a-z]+)\.(\d+)$/.exec(cursor);
  if (!match) return undefined;

  // T3's epoch is its hub startup timestamp in base 36. A slow old socket can
  // still deliver frames after a different socket has connected to the new hub.
  const epoch = Number.parseInt(match[1], 36);
  const seq = Number(match[2]);

  return Number.isSafeInteger(epoch) && Number.isSafeInteger(seq) ? { cursor, epoch, seq } : undefined;
}

function loopbackEndpoint(origin: string): URL {
  const url = new URL("/mcp", origin);
  const loopback =
    url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (!loopback || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("T3 events require a loopback HTTP origin.");
  }

  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMilestone(value: unknown, name: T3EventStreamName): value is T3Milestone {
  return isRecord(value) && value.type === name && typeof value.id === "string" && typeof value.occurredAt === "string";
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

/** Decode the POST response's SSE frames, including split UTF-8 chunks and multiple data lines. */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;

      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      for (;;) {
        const end = buffer.indexOf("\n", start);
        if (end < 0) break;

        const line = buffer.slice(start, end).replace(/\r$/, "");
        start = end + 1;
        if (!line && data) {
          yield data.slice(0, -1);
          data = "";
        } else if (line.startsWith("data:")) {
          data += line.slice(5).replace(/^ /, "") + "\n";
          if (data.length > MAX_FRAME_CHARS) throw new Error("T3 SSE frame is too large.");
        }
      }
      buffer = buffer.slice(start);
      if (buffer.length > MAX_FRAME_CHARS) throw new Error("T3 SSE line is too large.");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
