#!/usr/bin/env node
// Start the built `devspace serve` against a throwaway root and call it over /mcp the way a
// host does: open a workspace, read a file inside the root, then read one outside it.
//
// Usage:
//   node scripts/smoke-mcp.mjs [--binary <path>]   # default: target/debug/devspace (Rust)
//   node scripts/smoke-mcp.mjs --ts                # legacy TypeScript dist/cli.js oracle
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    binary: { type: "string" },
    ts: { type: "boolean", default: false },
  },
  strict: true,
});

if (values.ts && values.binary) {
  throw new Error("Cannot combine --ts with --binary");
}

const useTs = values.ts;
const target = useTs
  ? { command: process.execPath, prefixArgs: [resolve(REPO_ROOT, "dist/cli.js")], label: "dist/cli.js" }
  : (() => {
      const binary = resolve(values.binary ?? join(REPO_ROOT, "target/debug/devspace"));
      if (!existsSync(binary)) {
        throw new Error(
          `Rust devspace binary not found at ${binary}. Run \`just build\` (or \`bun run build:rust\`), or pass --ts for the legacy TypeScript oracle.`,
        );
      }

      return { command: binary, prefixArgs: [], label: binary };
    })();

const work = mkdtempSync(join(tmpdir(), "devspace-smoke-"));
const project = join(work, "project");
mkdirSync(project);
mkdirSync(join(work, "outside"));
writeFileSync(join(project, "note.txt"), "hello from the project\n");
writeFileSync(join(work, "outside", "secret.txt"), "outside the root\n");

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;

// Only what the server needs: the developer's own DEVSPACE_* settings and secrets stay out.
// HOME is the throwaway directory and the optional bridges are off, so the run reads nothing
// from the developer's home and starts no helper processes.
const env = {
  PATH: process.env.PATH,
  HOME: work,
  TMPDIR: process.env.TMPDIR,
  DISABLED_CAPABILITIES: "sky-cua,node_repl,t3",
  PORT: String(port),
  DEVSPACE_PUBLIC_BASE_URL: baseUrl,
  DEVSPACE_ROOTS: JSON.stringify([{ path: project, access: "read-write" }]),
  DEVSPACE_CONFIG_DIR: join(work, "config"),
  DEVSPACE_STATE_DIR: join(work, "state"),
  DEVSPACE_WORKTREE_ROOT: join(work, "worktrees"),
  DEVSPACE_AGENT_DIR: join(work, "agent"),
  DEVSPACE_GLOBAL_INSTRUCTIONS_FILE: join(work, "no-global-instructions.md"),
  DEVSPACE_WIDGETS: "off",
  ...(useTs
    ? { DEVSPACE_OAUTH_OWNER_TOKEN: "smoke-owner-token-that-is-long-enough" }
    : { DEVSPACE_AUTH_ISSUER: "https://issuer.invalid" }),
};

let server;
try {
  const key = mintKey();
  server = spawn(target.command, [...target.prefixArgs, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let serverOutput = "";
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (chunk) => (serverOutput += chunk));
  await waitForHealth(server, () => serverOutput);

  const mcp = await connect(key);
  const opened = await mcp.callTool("open_workspace", { path: project });
  const workspaceId = opened.structuredContent?.workspaceId;
  if (!workspaceId) throw new Error(`open_workspace returned no workspaceId: ${JSON.stringify(opened)}`);

  const inside = await mcp.callTool("read", { workspaceId, path: "note.txt" });
  const insideText = textOf(inside);
  if (inside.isError || insideText !== "hello from the project\n") {
    throw new Error(`reading inside the root failed: ${JSON.stringify(inside)}`);
  }

  console.log(`read note.txt: ${insideText.trim()}`);

  const outside = await mcp.callTool("read", { workspaceId, path: "../outside/secret.txt" });
  const outsideText = textOf(outside);
  if (!outside.isError || outsideText.includes("outside the root")) {
    throw new Error(`reading outside the root was not refused: ${JSON.stringify(outside)}`);
  }

  console.log(`read ../outside/secret.txt: refused (${outsideText})`);
  console.log(`smoke passed (${target.label})`);
} finally {
  if (server) await stopServer(server);
  rmSync(work, { recursive: true, force: true });
}

/** SIGTERM, then SIGKILL after five seconds, so a stuck server can neither hang the run nor outlive it. */
async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const stuck = await Promise.race([exited.then(() => false), delay(5_000, true, { ref: false })]);
  if (!stuck) return;

  child.kill("SIGKILL");
  await exited;
}

function mintKey() {
  const minted = spawnSync(target.command, [...target.prefixArgs, "auth", "mint-key", "--json"], {
    env,
    encoding: "utf8",
  });
  if (minted.status !== 0) throw new Error(`auth mint-key failed:\n${minted.stderr}`);

  return JSON.parse(minted.stdout).raw_key;
}

async function connect(key) {
  let sessionId;
  let nextId = 0;

  async function post(message) {
    // The signal also bounds reading the body, so a stalled response cannot hold up the run.
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(message),
    });
    if (!response.ok) throw new Error(`POST /mcp ${response.status}: ${await response.text()}`);

    sessionId ??= response.headers.get("mcp-session-id") ?? undefined;
    const body = await response.text();
    if (message.id === undefined) return undefined;

    const payload = body.startsWith("{")
      ? body
      : body
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6);
    const reply = JSON.parse(payload ?? "null");
    if (reply?.error) throw new Error(`${message.method}: ${reply.error.message}`);

    return reply?.result;
  }

  await post({
    jsonrpc: "2.0",
    id: nextId++,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "devspace-smoke", version: "1" } },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
    callTool: (name, args) =>
      post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
  };
}

function textOf(result) {
  return result.content
    .filter((entry) => entry.type === "text")
    .map((entry) => entry.text)
    .join("\n");
}

async function waitForHealth(child, output) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`devspace serve exited with ${child.exitCode}:\n${output()}`);

    try {
      const remaining = Math.max(1, deadline - Date.now());
      if ((await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(remaining) })).ok) return;
    } catch {
      // Not listening yet, or the attempt ran past the deadline.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }

  throw new Error(`devspace serve did not become healthy:\n${output()}`);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port: chosen } = probe.address();
      probe.close(() => resolvePort(chosen));
    });
  });
}
