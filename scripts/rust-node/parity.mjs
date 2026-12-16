// Real TypeScript MCP gateway, remote client and both node implementations.
// Only the synthetic host's transport address changes. All bytes go over HTTP.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  existsSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { createGatewayServer } from "../../src/server.ts";
import { SqliteOAuthStateStore } from "../../src/oauth-store.ts";
import { RemoteNodeClient } from "../../src/remote-node-client.ts";
import { CANONICAL_TOOL_NAMES, TOOL_CONTRACT_HASH } from "../../src/tool-contract.ts";
import "./contract.mjs";

const host = "127.0.0.1";
async function freePort() {
  const probe = createServer().listen(0, host);
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  return port;
}

const root = realpathSync(mkdtempSync("/tmp/devspace-parity-"));
const project = join(root, "repo");
const readonly = join(root, "readonly");
const stateDir = join(root, "state");
const worktreeRoot = join(root, "trees");
const runtimeDir = join(root, "tmux");
const binary = resolve(process.argv[2] ?? "target/release/devspace");
const port = await freePort();
const base = "http://" + host + ":" + port;
const fake = "http://fixture.ts.net";
const token = randomUUID();
const headers = { "content-type": "application/json", "X-DevSpace-Node-Token": token };
const machineId = "fixture";
const configFile = join(root, "role.json");
const role = {
  role: "node",
  host,
  port,
  machineId,
  nodeTokenEnv: "FIXTURE_TOKEN",
  stateDir,
  worktreeRoot,
  roots: [
    { path: project, access: "read-write", aliases: [join(root, "alias")] },
    { path: readonly, access: "read-only" },
  ],
  shell: { mode: "service", environment: { FIXTURE_TOKEN: "filtered", VISIBLE: "yes" } },
  terminals: { runtimeDir, useUserSystemd: false },
};
const env = {
  HOME: root,
  PATH: process.env.PATH,
  DEVSPACE_AGENT_DIR: join(root, "agent"),
  DEVSPACE_GLOBAL_INSTRUCTIONS_FILE: join(root, "global.md"),
  DEVSPACE_SKY_CUA_PROJECT_ROOT: join(root, "empty"),
  FIXTURE_TOKEN: token,
  DEVSPACE_INFRA_SECRET_NAMES: "CONTROL",
  CONTROL: "filtered",
  DEVSPACE_OAUTH_OWNER_TOKEN: randomUUID(),
  DEVSPACE_WIDGETS: "off",
  DEVSPACE_LOG_LEVEL: "silent",
  DEVSPACE_TOOL_NAMING: "legacy",
  DISABLED_CAPABILITIES: "sky-cua",
  GIT_CONFIG_NOSYSTEM: "1",
};
Object.assign(process.env, env);
const skill = join(env.DEVSPACE_AGENT_DIR, "skills", "fixture");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const originalFetch = globalThis.fetch;
let child, hello, server, gateway, session, url;
let fault;
let sequence = 0;
const calls = new Set();
const toolLogs = [];
const access = randomUUID();
const protocolVersion = "2025-03-26";

async function eventually(fn) {
  for (let n = 0; n < 200; n++) {
    const result = await fn();
    if (result) return result;

    await delay(50);
  }
  throw new Error("Fixture did not become ready");
}

async function stop() {
  if (!child) return;

  if (child.exitCode === null && child.signalCode === null) {
    const done = once(child, "exit");
    child.kill("SIGTERM");
    await done;
  }
  child = undefined;
}

async function start(ts = false) {
  await stop();
  child = spawn(
    ts ? process.execPath : binary,
    [...(ts ? ["--import", "tsx", "src/cli.ts"] : []), "node", "--config", configFile],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let log = "";
  if (!ts) {
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (line.startsWith("{")) {
        const entry = JSON.parse(line);
        if (entry.event === "tool_call") toolLogs.push(entry);
      }
    });
  }
  child.stderr.on("data", (chunk) => {
    log = (log + chunk).slice(-2000);
  });
  hello = await eventually(async () => {
    assert.equal(child.exitCode, null, log);

    const r = await originalFetch(base + "/internal/v1/hello", { headers }).catch(() => null);
    if (r?.ok) return r.json();
  });
  assert.equal(hello.machineId, machineId);
  assert.equal(hello.toolContractHash, TOOL_CONTRACT_HASH);
  assert.equal(hello.protocolMajor, 1);
  assert.match(hello.packageVersion, /^\d+\.\d+\.\d+/);
  assert.equal(hello.resumableCalls, true);
  assert.ok(hello.nodeInstanceId);

  if (!ts && process.env.DEVSPACE_SOURCE_COMMIT) assert.equal(hello.sourceCommit, process.env.DEVSPACE_SOURCE_COMMIT);
}

function envelope(tool, args) {
  return {
    tool,
    arguments: args,
    requestId: randomUUID(),
    nodeInstanceId: hello.nodeInstanceId,
    machineId,
    protocolMajor: 1,
    toolContractHash: TOOL_CONTRACT_HASH,
    resumable: true,
  };
}

async function post(body, route = "call") {
  const res = await originalFetch(base + "/internal/v1/" + route, {
    headers,
    method: "POST",
    body: JSON.stringify(body),
  });

  return res.json();
}

async function direct(tool, args) {
  const r = await post(envelope(tool, args));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.ok(!r.result.isError, JSON.stringify(r.result.content));

  return r.result.structuredContent ?? r.result.content[0].text;
}

async function rpc(method, params) {
  const r = await originalFetch(url + "/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: "Bearer " + access,
      "content-type": "application/json",
      ...(session ? { "mcp-session-id": session, "mcp-protocol-version": protocolVersion } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method,
      params,
      ...(method.startsWith("notifications/") ? {} : { id: ++sequence }),
    }),
  });
  const data = await r.text();
  assert.ok(r.ok, data);

  session ??= r.headers.get("mcp-session-id");
  if (!data) return;

  const payload = JSON.parse(
    data
      .split("\n")
      .findLast((line) => line.startsWith("data: "))
      ?.slice(6) ?? data,
  );
  assert.ok(!payload.error, JSON.stringify(payload.error));

  return payload.result;
}

async function call(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  assert.ok(!result.isError, name + " failed " + JSON.stringify(result.content).slice(0, 500));

  calls.add(name);

  return result.structuredContent;
}

async function startGateway() {
  const port = await freePort();
  url = "http://" + host + ":" + port;
  const stateDir = join(root, "gateway");
  const store = new SqliteOAuthStateStore(stateDir);
  store.saveToken({
    tokenHash: createHash("sha256").update(access).digest("base64url"),
    tokenType: "access",
    clientId: "fixture",
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    resource: new URL(url + "/mcp"),
  });
  store.close();
  globalThis.fetch = async (input, init) => {
    const target = new URL(input);
    if (target.origin !== fake) return originalFetch(input, init);

    const r = await originalFetch(base + target.pathname, init);
    if (fault && target.pathname.endsWith("/call")) {
      const action = fault;
      fault = undefined;
      await r.arrayBuffer();
      await action();
      throw new TypeError("Simulated lost reply");
    }

    return r;
  };
  gateway = createGatewayServer({
    role: "gateway",
    host,
    port,
    stateDir,
    publicBaseUrl: url,
    machines: [
      {
        id: machineId,
        displayName: "Fixture",
        canonical: true,
        kind: "remote",
        url: fake,
        nodeTokenEnv: role.nodeTokenEnv,
      },
    ],
  });
  server = gateway.app.listen(port, host);
  await once(server, "listening");
  await rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "parity", version: "1" } });
  await rpc("notifications/initialized", {});
  const tools = await rpc("tools/list", {});
  for (const name of CANONICAL_TOOL_NAMES)
    assert.ok(
      tools.tools.some((t) => t.name === name),
      name,
    );
}

function setup() {
  mkdirSync(join(project, "sub"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: fixture\ndescription: Fixture skill\n---\nSkill body");
  writeFileSync(join(skill, "reference.md"), "Unlocked");
  writeFileSync(env.DEVSPACE_GLOBAL_INSTRUCTIONS_FILE, "Global");
  writeFileSync(join(project, "AGENTS.md"), "Project");
  writeFileSync(join(project, "sub", "CLAUDE.md"), "Nested");
  writeFileSync(join(project, "note.txt"), "original\n");
  git(project, "init", "-q");
  git(project, "add", ".");
  git(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
  git(root, "clone", "--quiet", project, readonly);
  symlinkSync(project, join(root, "alias"));
  symlinkSync(readonly, join(project, "external"));
  symlinkSync(join(root, "missing"), join(project, "dangling"));
  writeFileSync(
    configFile,
    JSON.stringify({
      ...role,
      port: String(port),
      terminals: { ...role.terminals, maxPerWorkspace: "4", maxTotal: "12", idleTtlSeconds: "28800" },
    }),
  );
}

async function wireTests(workspaceId) {
  assert.equal(
    (await originalFetch(base + "/internal/v1/hello", { headers: { authorization: "Bearer " + access } })).status,
    401,
  );

  toolLogs.length = 0;
  const op = envelope("run_shell", { workspaceId, command: "printf x >> executions; sleep 0.2; printf done" });
  for (const [patch, code] of [
    [{ machineId: "wrong" }, "identity_mismatch"],
    [{ toolContractHash: "bad" }, "protocol_mismatch"],
    [{ tool: "no_tool" }, "invalid_request"],
    [{ arguments: {} }, "invalid_arguments"],
    [{ nodeInstanceId: "old" }, "operation_epoch_mismatch"],
  ]) {
    assert.equal((await post({ ...op, ...patch })).error.code, code);
  }
  assert.equal((await post(op, "cancel")).error.code, "unknown_operation");

  const [one, two] = await Promise.all([post(op), post({ ...op, arguments: { extra: 1, ...op.arguments } })]);
  assert.equal(one.ok, true);
  assert.deepEqual(one, two);
  assert.deepEqual(await post(op), one);
  assert.equal(readFileSync(join(project, "executions"), "utf8"), "x");
  assert.equal((await post({ ...op, arguments: { workspaceId, command: "false" } })).error.code, "request_id_conflict");
  assert.equal((await post(op, "cancel")).state, "completed");

  await post(envelope("read_file", { workspaceId: "ws_log-payload", path: join(root, "missing") }));
  const command = "printf log-payload; exit 7";
  const failed = await post(envelope("run_shell", { workspaceId, command }));
  assert.equal(failed.result.isError, true);

  await eventually(() => toolLogs.some((entry) => entry.tool === "run_shell" && !entry.success));
  const shellLogs = toolLogs.filter((entry) => entry.tool === "run_shell");
  for (const success of [true, false]) {
    const entry = shellLogs.find((row) => row.success === success);
    assert.ok(entry);
    assert.equal(entry.workspaceId, workspaceId);
    assert.equal(entry.level, success ? "info" : "warn");
    assert.equal(new Date(entry.ts).toISOString(), entry.ts);
    assert.ok(entry.durationMs >= 0);

    if (!success) {
      assert.equal(entry.error, "tool_error");
      assert.equal(entry.commandLength, command.length);
    }
  }
  const rejected = toolLogs.find((entry) => entry.tool === "read_file" && entry.error === "execution_error");
  assert.ok(rejected);
  assert.equal(rejected.workspaceId, undefined);

  const logs = JSON.stringify(toolLogs);
  for (const value of [root, token, "log-payload", "printf"]) assert.ok(!logs.includes(value));

  const slow = envelope("run_shell", { workspaceId, command: "touch running; sleep 1; touch leaked" });
  const pending = post(slow);
  await eventually(() => existsSync(join(project, "running")));
  assert.equal((await direct("close_workspace", { workspaceId })).workspace.closed, false);
  assert.equal((await post(slow, "cancel")).state, "cancelling");
  assert.equal((await pending).result.isError, true);

  const timed = await post(envelope("run_shell", { workspaceId, command: "sleep 2; touch leaked", timeout: 0.1 }));
  assert.match(timed.result.content[0].text, /timed out/);

  const remote = new RemoteNodeClient({ machineId, url: fake, nodeToken: token });
  const execute = (command) =>
    remote.execute(
      "run_shell",
      { workspaceId, command },
      { requestId: "client", signal: new AbortController().signal },
    );
  fault = async () => {};
  await execute("printf y >> executions");
  fault = async () => start();
  await assert.rejects(execute("printf z >> executions"), /instance changed/);
  assert.equal(readFileSync(join(project, "executions"), "utf8"), "xyz");
  assert.equal((await post(op)).error.code, "operation_epoch_mismatch");

  const interrupted = post(envelope("run_shell", { workspaceId, command: "touch stopping; sleep 2; touch leaked" }));
  await eventually(() => existsSync(join(project, "stopping")));
  await stop();
  assert.equal((await interrupted).result.isError, true);

  await start();

  const large = join(project, "big.txt");
  writeFileSync(large, "x".repeat(1100000));
  const oversized = await post(
    envelope("multi_read", {
      workspaceId,
      reads: [{ path: "big.txt" }],
      maxBytesPerFile: 1200000,
      maxTotalBytes: 1200000,
    }),
  );
  assert.equal(oversized.error.code, "response_too_large");

  rmSync(large);
}

async function verifyBurstRecovery(ids) {
  const started = Date.now();
  await Promise.all(
    Array.from({ length: 32 }, (_, i) => direct("read_file", { workspaceId: ids[i % ids.length], path: "note.txt" })),
  );

  // Every acknowledged read must have committed its session update already.
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  assert.deepEqual(await exit, [null, "SIGKILL"]);

  await start();
  const db = new Database(join(stateDir, "devspace.sqlite"), { readonly: true });
  try {
    const lastUsed = db.prepare("SELECT last_used_at FROM workspace_sessions WHERE id=?").pluck();
    for (const id of ids) assert.ok(Date.parse(lastUsed.get(id)) >= started);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  } finally {
    db.close();
  }
}

async function presentation(workspace, skillDiagnostics) {
  const path = "presentation.txt";
  const missing = await post(envelope("read_file", { ...workspace, path }));
  assert.ok(missing.result.isError);

  const edits = [];
  for (const before of ["alpha\n", "a\nb\nc\nd\ne\nalpha\nf\ng\nh\ni\nj\n", "alpha"]) {
    writeFileSync(join(project, path), before);
    const edited = await post(
      envelope("edit_file", { ...workspace, path, edits: [{ oldText: "alpha", newText: "beta" }] }),
    );
    edits.push(edited.result.details);
  }
  rmSync(join(project, path));

  return { missing: missing.result.content, edits, skillDiagnostics };
}

async function main() {
  setup();
  await start(true);
  const ts = await direct("open_workspace", { path: project });
  const prior = { workspaceId: ts.workspaceId };
  const expected = await presentation(prior, ts.skillDiagnostics);
  const tree = await direct("open_workspace", { path: project, mode: "worktree" });
  const retained = (await direct("terminal_start", { ...prior, command: "cat", retainOnWorkspaceClose: true }))
    .terminal;
  const initial = await direct("read_file", { ...prior, path: "note.txt" });
  writeFileSync(join(project, "note.txt"), "seeded\n");
  await direct("show_changes", prior);
  const index = git(project, "write-tree");
  await start();
  writeFileSync(configFile, JSON.stringify(role));
  const reopened = await direct("open_workspace", { path: project });
  assert.equal(reopened.workspaceId, prior.workspaceId);
  assert.deepEqual(await presentation(prior, reopened.skillDiagnostics), expected);
  assert.equal((await direct("workspace_status", { workspaceId: tree.workspaceId })).root, tree.root);
  assert.equal(
    (await direct("terminal_status", { ...prior, terminalId: retained.terminalId })).terminals[0].status,
    "active",
  );
  assert.equal((await direct("show_changes", prior)).summary.files, 0);
  assert.match(
    (await direct("show_changes", { ...prior, since: "workspace_open", markReviewed: false })).patch,
    /-original/,
  );

  console.log("TS -> Rust checkout, worktree, review refs and live terminal passed");
  await startGateway();
  const open = await call("open_workspace", { path: project });
  const w = { workspaceId: open.workspaceId };
  assert.notEqual(w.workspaceId, prior.workspaceId);
  assert.ok(open.agentsFiles.some((f) => f.content === "Project"));
  assert.ok(open.availableAgentsFiles.some((f) => f.path === "sub/CLAUDE.md"));
  assert.ok(open.skills.some((s) => s.name === "fixture"));
  assert.equal((await call("workspace_status", w)).review.initialized, true);
  assert.equal((await call("read_file", { ...w, path: "external/note.txt" })).result, initial);

  for (const path of ["external/denied", "dangling", "../denied"]) {
    assert.ok((await rpc("tools/call", { name: "write_file", arguments: { ...w, path, content: "fail" } })).isError);
  }
  assert.ok(!existsSync(join(root, "missing")));

  const reference = join(skill, "reference.md");
  assert.ok((await rpc("tools/call", { name: "read_file", arguments: { ...w, path: reference } })).isError);

  await call("read_file", { ...w, path: join(skill, "SKILL.md") });
  assert.equal((await call("read_file", { ...w, path: reference })).result, "Unlocked");

  mkdirSync(join(project, "sub", "deep"));
  writeFileSync(join(project, "sub", "server.ts"), "nestedMatch");
  writeFileSync(join(project, "sub", "deep", "package.json"), "{}");
  writeFileSync(join(project, "sub", "server.test.ts"), "nestedMatch");
  for (const [pattern, expected] of [
    ["server.ts", "sub/server.ts"],
    ["deep/*.json", "sub/deep/package.json"],
    ["deep", "sub/deep/"],
  ]) {
    assert.equal((await call("find_files", { ...w, pattern })).result, expected);
  }
  for (const include of ["server.ts", "!*.test.ts"]) {
    assert.equal(
      (await call("grep_files", { ...w, pattern: "nestedMatch", include })).result,
      "sub/server.ts:1: nestedMatch",
    );
  }

  await call("write_file", { ...w, path: "new.txt", content: "hello\nworld\n" });
  await call("edit_file", { ...w, path: "new.txt", edits: [{ oldText: "hello", newText: "updated" }] });
  assert.match((await call("read_file", { ...w, path: "new.txt", limit: 1 })).result, /updated.*more lines/s);
  assert.match((await call("grep_files", { ...w, pattern: "updated", include: "*.txt" })).result, /new.txt:1: updated/);
  assert.match((await call("find_files", { ...w, pattern: "*.txt" })).result, /new.txt/);
  assert.match((await call("list_directory", { ...w, path: "." })).result, /sub\//);

  const batch = await call("multi_read", { ...w, reads: [{ path: "new.txt" }, { path: "../denied" }] });
  assert.equal(batch.results[0].content, "updated\nworld\n");
  assert.equal(batch.results[1].error.code, "access_denied");
  assert.match((await call("show_changes", w)).patch, /\+updated/);
  assert.equal((await call("show_changes", w)).summary.files, 0);
  assert.equal(git(project, "write-tree"), index);

  const shell = await call("run_shell", {
    ...w,
    command: 'test -z "$FIXTURE_TOKEN$CONTROL$DEVSPACE_OAUTH_OWNER_TOKEN" && printf "$VISIBLE"',
  });
  assert.equal(shell.result, "yes");

  const terminal = (await call("terminal_start", { ...w, command: "cat", retainOnWorkspaceClose: true })).terminal;
  const t = { ...w, terminalId: terminal.terminalId };
  await call("terminal_write", { ...t, text: "persistent", submit: true });
  assert.equal((await call("terminal_resize", { ...t, cols: 100, rows: 30 })).terminal.cols, 100);

  await start();
  assert.equal((await call("terminal_status", t)).terminals[0].terminalId, t.terminalId);
  assert.match((await call("terminal_read", { ...t, mode: "history" })).output, /persistent/);
  assert.equal((await call("close_workspace", w)).workspace.closed, false);

  await call("terminal_close", { ...w, terminalId: retained.terminalId, force: true });
  assert.deepEqual([...calls].sort(), [...CANONICAL_TOOL_NAMES].sort());

  console.log("18/18 tools through unchanged TS MCP gateway and Rust restart passed");
  const clone = await call("open_workspace", { path: readonly, mode: "isolated" });
  assert.equal(clone.worktree.strategy, "clone");
  assert.equal((await call("close_workspace", { workspaceId: clone.workspaceId })).workspace.removed, true);

  const dirty = await call("open_workspace", { path: project, mode: "isolated" });
  assert.equal(dirty.worktree.strategy, "worktree");

  writeFileSync(join(dirty.root, "kept"), "local");
  assert.equal((await call("close_workspace", { workspaceId: dirty.workspaceId })).workspace.retainedPath, dirty.root);
  assert.equal(readFileSync(join(dirty.root, "kept"), "utf8"), "local");

  const vanished = join(project, "vanished");
  const missing = await direct("open_workspace", { path: vanished, create: true });
  const owner = { workspaceId: missing.workspaceId };
  const held = (await direct("terminal_start", { ...owner, command: "cat", retainOnWorkspaceClose: true })).terminal;
  rmSync(vanished, { recursive: true });
  await direct("terminal_close", { ...owner, terminalId: held.terminalId, force: true });
  assert.equal((await direct("close_workspace", owner)).workspace.closed, true);

  await wireTests(prior.workspaceId);
  console.log("Dedup, lost reply, ambiguous restart, cancellation, timeout, size and policy checks passed");
  const rust = await direct("open_workspace", { path: project, mode: "worktree" });
  await verifyBurstRecovery([prior.workspaceId, rust.workspaceId]);
  const latencies = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    await direct("read_file", { ...prior, path: "note.txt" });
    latencies.push(performance.now() - start);
  }
  const rss = execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).trim();
  console.log(
    "Binary bytes",
    statSync(binary).size,
    "warm RSS KiB",
    rss,
    "loopback read p50 ms",
    latencies.sort((a, b) => a - b)[10].toFixed(2),
  );
  // Sequential requests should share the WAL until the last connection closes.
  const wal = join(stateDir, "devspace.sqlite-wal");
  assert.ok(existsSync(wal), "WAL disappeared between calls");

  const node = child;
  await stop();
  assert.equal(node.exitCode, 0);
  assert.ok(!existsSync(wal), "WAL still present after graceful shutdown");

  await start(true);
  assert.equal((await direct("workspace_status", { workspaceId: rust.workspaceId })).root, rust.root);
  assert.equal((await direct("close_workspace", { workspaceId: rust.workspaceId })).workspace.removed, true);
  assert.equal(
    (await direct("terminal_read", { ...prior, terminalId: t.terminalId })).output.includes("persistent"),
    true,
  );

  await direct("terminal_close", { ...prior, terminalId: t.terminalId, force: true });
  const rollback = await direct("show_changes", { ...prior, markReviewed: false });
  assert.ok(!rollback.files.some((f) => f.path === "new.txt"));
  assert.match(
    (await direct("show_changes", { ...prior, since: "workspace_open", markReviewed: false })).patch,
    /\+updated/,
  );
  assert.equal((await direct("close_workspace", prior)).workspace.closed, true);
  assert.ok(!existsSync(join(project, "leaked")));

  const db = new Database(join(stateDir, "devspace.sqlite"), { readonly: true });
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");

  db.close();
  console.log("Rust -> TS rollback, baseline and DB integrity passed");
}

try {
  await main();
} finally {
  globalThis.fetch = originalFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
  await gateway?.close();
  await stop();
  spawnSync("tmux", ["-S", join(runtimeDir, "tmux.sock"), "kill-server"], { env });
  rmSync(root, { recursive: true, force: true });
}
