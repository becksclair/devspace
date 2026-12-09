import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { T3Milestone } from "../t3-events/store.js";

const VERSION = "2026-07-28";
const EVENT_NAMES = [
  "thread.run_settled",
  "thread.needs_input",
  "thread.input_resolved",
  "thread.guest_request",
  "thread.guest_request_resolved",
  "pr.watch_wake",
  "workflow.run_started",
  "workflow.needs_input",
  "workflow.input_resolved",
  "workflow.run_paused",
  "workflow.run_resumed",
  "workflow.run_ended",
];
const RING_SIZE = 256;

type Json = Record<string, unknown>;
type Entry = { seq: number; milestone: T3Milestone };
interface Subscription {
  response: ServerResponse;
  id: unknown;
  name: string;
  epoch: number;
  position: string;
  matches: (entry: Entry) => boolean;
}

export class FakeT3Events {
  private epoch = Date.now();
  private seq = 0;
  private ring: Entry[] = [];
  private readonly streams = new Set<Subscription>();
  readonly openings: { name: string; cursor: string | null; truncated: boolean }[] = [];
  unauthorizedStreams = 0;

  cursor(): string {
    return this.cursorAt(this.seq);
  }

  connectedCount(): number {
    return this.streams.size;
  }

  publish(milestone: T3Milestone): void {
    const entry = { seq: ++this.seq, milestone };
    this.ring.push(entry);
    if (this.ring.length > RING_SIZE) this.ring.shift();

    for (const stream of this.streams) {
      if (stream.epoch !== this.epoch) continue;

      stream.position = this.cursorAt(entry.seq);
      if (stream.matches(entry)) this.notify(stream, "event", { ...occurrence(milestone), cursor: stream.position });
    }
  }

  restart(keepStream?: string): void {
    this.epoch = Math.max(this.epoch + 1, Date.now());
    this.seq = 0;
    this.ring = [];
    for (const stream of this.streams) {
      if (stream.name !== keepStream) stream.response.destroy();
    }
  }

  disconnect(): void {
    for (const stream of this.streams) stream.response.destroy();
  }

  /** Flush frames from the connection of this name, then close it. */
  finishStream(name: string, frames: { method: string; params: Json }[]): void {
    const stream = [...this.streams].find((candidate) => candidate.name === name);
    if (!stream) throw new Error(`No fake T3 event stream for ${name}`);

    for (const { method, params } of frames) this.notify(stream, method, params);
    stream.response.end();
  }

  handle(req: IncomingMessage, res: ServerResponse, body: unknown): boolean {
    if (req.method !== "POST" || req.headers["mcp-protocol-version"] !== VERSION) return false;

    const request = record(body);
    const params = record(request.params);
    const respond = (status: number, content: Json) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, ...content }));

      return true;
    };
    if (request.method !== req.headers["mcp-method"]) {
      return respond(400, { error: { code: -32600, message: "Mcp-Method mismatch" } });
    }

    const serverInfo = { name: "t3-code", version: "fake" };
    if (request.method === "server/discover") {
      return respond(200, {
        result: {
          protocolVersion: VERSION,
          serverInfo,
          capabilities: { events: {}, extensions: { "io.modelcontextprotocol/events": {} } },
        },
      });
    }
    if (request.method === "events/list") {
      return respond(200, {
        result: {
          events: EVENT_NAMES.map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object" },
            payloadSchema: { type: "object" },
            delivery: ["poll", "push", "webhook"],
          })),
        },
      });
    }
    if (request.method !== "events/poll" && request.method !== "events/stream") {
      return respond(200, { error: { code: -32601, message: "Method not found" } });
    }

    const { name } = params;
    if (typeof name !== "string" || name !== req.headers["mcp-name"] || !EVENT_NAMES.includes(name)) {
      return respond(400, { error: { code: -32020, message: "Unknown event or mismatched Mcp-Name" } });
    }

    const cursor = typeof params.cursor === "string" ? params.cursor : null;
    const match = cursor === null ? null : /^([a-z0-9]+)\.(\d+)$/.exec(cursor);
    const position = Number(match?.[2]);
    const valid = match?.[1] === this.epoch.toString(36) && position <= this.seq;
    const since = valid ? position : 0;
    let truncated = cursor !== null && (!valid || since < (this.ring[0]?.seq ?? 1) - 1);
    const args = record(params.arguments);
    const matches = ({ milestone }: Entry) =>
      milestone.type === name &&
      (!milestone.isSubagentChild || args.includeSubagentChildren === true) &&
      (!Array.isArray(args.projectIds) || args.projectIds.includes(milestone.projectId)) &&
      (!Array.isArray(args.threadIds) || args.threadIds.includes(milestone.threadId));
    const from = cursor === null ? [] : this.ring.filter((entry) => entry.seq > since);
    const minAge = typeof params.maxAgeMs === "number" ? Date.now() - params.maxAgeMs : -Infinity;
    const young = from.filter((entry) => Date.parse(entry.milestone.occurredAt) >= minAge);
    truncated ||= young.length < from.length;
    const replay = young.filter(matches);

    if (request.method === "events/poll") {
      const limit = typeof params.maxEvents === "number" ? params.maxEvents : 50;
      const page = replay.slice(0, limit);
      const hasMore = page.length < replay.length;

      return respond(200, {
        result: {
          events: page.map(({ milestone }) => occurrence(milestone)),
          cursor: hasMore ? this.cursorAt(page.at(-1)!.seq) : this.cursor(),
          truncated,
          hasMore,
          nextPollMs: 1_000,
        },
      });
    }

    this.openings.push({ name, cursor, truncated });
    const first = replay[0];
    const heartbeatMs = typeof params.heartbeatMs === "number" ? Math.max(5_000, params.heartbeatMs) : 30_000;
    const stream: Subscription = {
      response: res,
      id: request.id,
      name,
      epoch: this.epoch,
      position: this.cursor(),
      matches,
    };
    this.streams.add(stream);
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    this.notify(stream, "active", {
      cursor: first ? this.cursorAt(first.seq - 1) : stream.position,
      truncated,
      heartbeatMs,
    });
    for (const { seq, milestone } of replay)
      this.notify(stream, "event", { ...occurrence(milestone), cursor: this.cursorAt(seq) });

    const timer = setInterval(() => this.notify(stream, "heartbeat", { cursor: stream.position }), heartbeatMs);
    timer.unref();
    res.once("close", () => {
      clearInterval(timer);
      this.streams.delete(stream);
    });

    return true;
  }

  private cursorAt(seq: number): string {
    return `${this.epoch.toString(36)}.${seq}`;
  }

  private notify(stream: Subscription, method: string, params: Json): void {
    const message = {
      jsonrpc: "2.0",
      method: `notifications/events/${method}`,
      params: { ...params, _meta: { "io.modelcontextprotocol/subscriptionId": stream.id } },
    };
    // Exercise CRLF and multi-line data framing on the same connection as normal events.
    stream.response.write(`event: message\r\ndata: {\r\ndata: ${JSON.stringify(message).slice(1)}\r\n\r\n`);
  }
}

function occurrence(milestone: T3Milestone): Json {
  return {
    eventId: `evt_${createHash("sha256").update(milestone.id).digest("base64url").slice(0, 22)}`,
    timestamp: milestone.occurredAt,
    name: milestone.type,
    data: milestone,
  };
}

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}
