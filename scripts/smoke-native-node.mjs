// Probe the installed executable without the build environment, a checkout or an existing workspace.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2]);
const commit = process.argv[3];
const host = "127.0.0.1";
const listener = createServer().listen(0, host);
await once(listener, "listening");
const { port } = listener.address();
await new Promise((done) => listener.close(done));

const home = mkdtempSync(join(tmpdir(), "devspace-native-"));
const token = randomBytes(32).toString("hex");
const config = join(home, "node.json");
const url = `http://${host}:${port}/internal/v1/hello`;
try {
  writeFileSync(
    config,
    JSON.stringify({
      host,
      port,
      role: "node",
      machineId: "smoke",
      nodeTokenEnv: "SMOKE_NODE_TOKEN",
      stateDir: join(home, "state"),
      worktreeRoot: join(home, "worktrees"),
      allowedRoots: [home],
    }),
  );
  const child = spawn(binary, ["node", "--config", config], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH, DEVSPACE_CONFIG_DIR: join(home, "config"), SMOKE_NODE_TOKEN: token },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = new Promise((done) => child.once("close", done));
  try {
    await once(child, "spawn");
    const hello = await probe(child);
    if (
      hello.machineId !== "smoke" ||
      hello.sourceCommit !== commit ||
      hello.protocolMajor !== 1 ||
      !/^sha256:[a-f0-9]{64}$/.test(hello.toolContractHash)
    ) {
      throw new Error("unexpected native node identity or contract");
    }

    const denied = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2000) });
    if (denied.status !== 401) throw new Error("private node must reject unauthenticated hello");

    process.stdout.write(hello.toolContractHash);
  } finally {
    if (child.pid && child.exitCode === null) child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    await closed;
    clearTimeout(timeout);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}

async function probe(child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(url, {
        headers: { "X-DevSpace-Node-Token": token },
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error(`native hello failed with HTTP ${response.status}`);

      return await response.json();
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;

      await delay(100);
    }
  }

  throw new Error("native node failed to start");
}
