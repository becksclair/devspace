import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startIssuer } from "./issuer.mjs";

export async function until(label, check, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;

    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");

  return port;
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;

  const exit = once(child, "exit");
  child.kill();
  if (await Promise.race([exit.then(() => false), delay(3000, true, { ref: false })])) {
    child.kill("SIGKILL");
    await exit;
  }
}

export async function withGateway(reference, binary, run) {
  const cli = join(reference, "dist/cli.js");
  const { tsImport } = createRequire(cli)("tsx/esm/api");
  const { FakeT3 } = await tsImport(join(reference, "src/testing/fake-t3.ts"), import.meta.url);
  const port = await freePort();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "devspace-parity-")));
  const project = join(home, "project");
  const stateDir = join(home, "gateway");
  const config = join(home, "role.json");
  const bridge = join(import.meta.dirname, "bridge.mjs");
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    HOME: home,
    PARITY_CALLS: join(home, "bridge.calls"),
    TMPDIR: home,
    XDG_RUNTIME_DIR: home,
    PATH: [dirname(process.execPath), process.env.PATH].join(":"),
    GIT_CONFIG_NOSYSTEM: "1",
    DEVSPACE_CONFIG_DIR: join(stateDir, "role-config-source"),
    DEVSPACE_STATE_DIR: stateDir,
    DEVSPACE_PUBLIC_BASE_URL: origin,
    DEVSPACE_OAUTH_OWNER_TOKEN: randomBytes(32).toString("hex"),
    DEVSPACE_ANNOTATION_PROFILE: "trusted-owner",
    DEVSPACE_SKY_CUA_BIN: bridge,
    DEVSPACE_NODE_REPL_BIN: bridge,
    DEVSPACE_NODE_REPL_CWD: home,
  };
  const options = { cwd: home, env, encoding: "utf8" };
  let auth;
  let fake;
  let child;
  async function restart(widgets = "workspace") {
    await stop(child);
    const profile =
      widgets === "workspace"
        ? {}
        : {
            DISABLED_CAPABILITIES: "sky-cua,t3,node_repl",
            DEVSPACE_SESSION_IDLE_TTL_SECONDS: "1",
            DEVSPACE_SESSION_SWEEP_INTERVAL_SECONDS: "1",
          };
    const args = ["gateway", "--config", config];
    child = spawn(binary ?? process.execPath, binary ? args : [cli, ...args], {
      cwd: home,
      env: { ...env, ...profile, DEVSPACE_WIDGETS: widgets },
      stdio: "ignore",
    });
    await once(child, "spawn");
    await until("gateway health", async () => {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`gateway exited: ${child.exitCode ?? child.signalCode}`);

      const response = await fetch(origin + "/healthz", { signal: AbortSignal.timeout(1000), redirect: "error" }).catch(
        () => null,
      );

      return response?.ok && (await response.json()).ok;
    });
  }
  try {
    mkdirSync(project);
    writeFileSync(join(home, "outside.txt"), "outside fixture contents");
    writeFileSync(join(project, "note.txt"), "alpha\n");
    writeFileSync(join(project, "AGENTS.md"), "Use synthetic data only.\n");
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: project,
        env: { ...env, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" },
      });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture");

    fake = await FakeT3.start();
    const settings = env.DEVSPACE_CONFIG_DIR;
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "config.json"),
      JSON.stringify({
        t3: { enabled: true, cliPath: fake.cliPath, runtimeFile: fake.runtimeFile, events: { enabled: true } },
      }),
    );
    const machine = {
      id: "local",
      displayName: "Local",
      aliases: ["here"],
      kind: "local",
      canonical: true,
      roots: [{ path: project, access: "read-write" }],
      stateDir: join(home, "executor"),
      worktreeRoot: join(home, "trees"),
      shell: { path: "/bin/bash", mode: "service" },
      terminals: { useUserSystemd: false },
    };
    writeFileSync(
      config,
      JSON.stringify({
        role: "gateway",
        host: "127.0.0.1",
        port,
        publicBaseUrl: origin,
        stateDir,
        machines: [machine],
      }),
    );
    const mint = () => JSON.parse(execFileSync(process.execPath, [cli, "auth", "mint-key", "--json"], options)).raw_key;
    const tokens = [mint(), mint()];
    if (binary) {
      auth = await startIssuer(origin);
      env.MCP_DEV_JWKS_URL = auth.issuer + "/keys";
      env.DEVSPACE_AUTH_ISSUER = auth.issuer;
    }
    await restart();

    return await run({
      origin,
      home,
      project,
      bridgeCalls: env.PARITY_CALLS,
      fake,
      tokens,
      restart,
      issuer: auth?.issuer ?? origin + "/",
      issue: auth?.issue,
    });
  } finally {
    await stop(child);
    auth?.close();
    await fake?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}
