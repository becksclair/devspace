// Runs the built `devspace` executable against throwaway folders and speaks MCP to it. Uses only
// Node's own modules, so it runs under both Node and Bun.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export type Json = Record<string, any>;

export async function until<T>(label: string, check: () => T | Promise<T>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<NonNullable<T>, false>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);

    await delay(25);
  }
}

export async function freePort(): Promise<number> {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address() as AddressInfo;
  socket.close();
  await once(socket, "close");

  return port;
}

/** A home folder with one project in it. Nothing outside it is read or written. */
export class Home {
  readonly path = realpathSync(mkdtempSync(join(tmpdir(), "devspace-gateway-")));
  readonly project = join(this.path, "project");
  readonly state = join(this.path, "gateway");

  constructor() {
    for (const folder of [this.project, this.state]) mkdirSync(folder);
    writeFileSync(join(this.project, "note.txt"), "alpha\n");
  }

  write(name: string, content: string | Json, mode?: number): string {
    const path = join(this.path, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), { mode });

    return path;
  }

  /** An environment that inherits nothing from the developer's own DevSpace. */
  env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      HOME: this.path,
      TMPDIR: this.path,
      PATH: [dirname(process.execPath), process.env.PATH].join(":"),
      GIT_CONFIG_NOSYSTEM: "1",
      DEVSPACE_CONFIG_DIR: join(this.path, "config"),
      DEVSPACE_NODE_REPL_CWD: this.path,
      ...extra,
    };
  }

  localMachine(extra: Json = {}): Json {
    return {
      id: "local",
      displayName: "Local",
      aliases: ["here"],
      kind: "local",
      canonical: true,
      roots: [{ path: this.project, access: "read-write" }],
      stateDir: join(this.path, "executor"),
      worktreeRoot: join(this.path, "trees"),
      shell: { path: "/bin/bash", mode: "service" },
      terminals: { useUserSystemd: false },
      ...extra,
    };
  }

  remove(): void {
    rmSync(this.path, { recursive: true, force: true });
  }
}

export interface Running {
  child: ChildProcess;
  firstLine: string;
  /** Everything written to stdout and stderr so far. */
  output(): string;
  /** Asks the server to stop and returns its exit code, or kills it after ten seconds. */
  stop(): Promise<number | null>;
}

/** Starts a server and waits for the line that says it accepts connections. */
export async function start(binary: string, args: string[], home: Home, env: Record<string, string>): Promise<Running> {
  const child = spawn(binary, args, { cwd: home.path, env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let output = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => (output += `${line}\n`));
  const firstLine = await Promise.race([
    once(lines, "line").then(([line]) => String(line)),
    exited.then(([code]) => Promise.reject(new Error(`The server exited with ${code}: ${output}`))),
    delay(20_000, undefined, { ref: false }).then(() =>
      Promise.reject(new Error(`The server did not start: ${output}`)),
    ),
  ]).catch((error) => {
    child.kill("SIGKILL");
    throw error;
  });

  return {
    child,
    firstLine,
    output: () => output,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;

      child.kill("SIGTERM");
      const code = await Promise.race([exited.then(([code]) => code), delay(10_000, "late", { ref: false })]);
      if (code !== "late") return code;

      child.kill("SIGKILL");
      await exited;

      return null;
    },
  };
}

export interface Reply {
  status: number;
  headers: Headers;
  body: Json;
  result?: any;
  error?: { code: number; message: string };
}

export interface Options {
  headers?: Record<string, string>;
  query?: string;
  signal?: AbortSignal;
  id?: number | string | null;
}

/** Every JSON-RPC message in a response, streamed or not. */
export async function messages(response: Response): Promise<Json[]> {
  const text = await response.text();
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) {
    try {
      return text ? [JSON.parse(text)] : [];
    } catch {
      return [{ text }];
    }
  }

  return text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** One caller's connection, with a session once `initialize` has been called. */
export class Client {
  session?: string;
  version = "2025-11-25";
  private lastId = 0;

  constructor(
    readonly origin: string,
    readonly token?: string,
  ) {}

  fetch(body: unknown, options: Options = {}, method = "POST"): Promise<Response> {
    return fetch(`${this.origin}/mcp${options.query ?? ""}`, {
      method,
      signal: options.signal ?? AbortSignal.timeout(30_000),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(this.token && { authorization: `Bearer ${this.token}` }),
        ...(this.session && { "mcp-session-id": this.session, "mcp-protocol-version": this.version }),
        ...options.headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  nextId(): number {
    return ++this.lastId;
  }

  async send(method: string, params: Json = {}, options: Options = {}): Promise<Reply> {
    const id = options.id === undefined ? this.nextId() : options.id;
    const response = await this.fetch({ jsonrpc: "2.0", ...(id !== null && { id }), method, params }, options);
    const replies = await messages(response);
    const body = replies.find((message) => id !== null && message.id === id) ?? replies[0] ?? {};

    return { status: response.status, headers: response.headers, body, result: body.result, error: body.error };
  }

  async request(method: string, params?: Json, options?: Options): Promise<any> {
    const reply = await this.send(method, params, options);
    assert.ok(reply.result, `${method}: ${reply.status} ${JSON.stringify(reply.body)}`);

    return reply.result;
  }

  async initialize(options: Options = {}, params: Json = {}): Promise<any> {
    const reply = await this.send(
      "initialize",
      { protocolVersion: this.version, capabilities: {}, clientInfo: { name: "check", version: "1" }, ...params },
      options,
    );
    assert.equal(reply.status, 200, JSON.stringify(reply.body));

    this.session = reply.headers.get("mcp-session-id") ?? undefined;
    assert.ok(this.session, "initialize returns a session");

    this.version = reply.result.protocolVersion;
    assert.equal((await this.send("notifications/initialized", {}, { id: null })).status, 202);

    return reply.result;
  }

  tool(name: string, args: Json = {}, options?: Options): Promise<any> {
    return this.request("tools/call", { name, arguments: args }, options);
  }

  /** Calls a tool that must succeed and returns its structured result. */
  async ok(name: string, args: Json = {}, options?: Options): Promise<any> {
    const result = await this.tool(name, args, options);
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);

    return result.structuredContent ?? result;
  }

  async tools(): Promise<Json[]> {
    return (await this.request("tools/list")).tools;
  }
}

export const text = (result: Json): string => result.content.map((part: Json) => part.text ?? "").join("\n");
