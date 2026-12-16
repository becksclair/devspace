// Checks one built `devspace` executable before it ships: that it is the expected commit, starts as a
// gateway, refuses strangers, and serves tools and the card to a static key.
//
//   bun scripts/rust-gateway/smoke.ts --binary <absolute path> --expect-commit <full sha> [--expect-protocol 1]
//
// Exit code 0 means every check passed, 1 that one failed or timed out, and 2 that the arguments are
// wrong. The last line on stdout is a JSON summary. It uses a throwaway home folder and contacts nobody.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { Client, freePort, Home, start, text, type Json, type Running } from "./harness.js";

const TIMEOUT_MS = 60_000;

function refuse(message: string): never {
  console.error(message);
  console.error("Usage: smoke.ts --binary <absolute path> --expect-commit <full sha> [--expect-protocol 1]");
  process.exit(2);
}

function options() {
  const string = { type: "string" } as const;
  try {
    const { values } = parseArgs({
      options: { binary: string, "expect-commit": string, "expect-protocol": { ...string, default: "1" } },
    });

    return values;
  } catch (error) {
    return refuse((error as Error).message);
  }
}

const { binary = "", "expect-commit": commit = "", "expect-protocol": protocol } = options();
if (!isAbsolute(binary)) refuse("--binary must be an absolute path");
if (!/^[0-9a-f]{40}$/.test(commit)) refuse("--expect-commit must be a full commit hash");
if (!/^[1-9]\d*$/.test(protocol)) refuse("--expect-protocol must be a positive number");
try {
  accessSync(binary, constants.X_OK);
} catch {
  refuse(`${binary} is not an executable file`);
}

const passed: string[] = [];
const home = new Home();
let server: Running | undefined;

async function check(name: string, run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`);
  }
  passed.push(name);
}

async function smoke(): Promise<void> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = home.env({
    DISABLED_CAPABILITIES: "sky-cua,node_repl,t3",
    DEVSPACE_AUTH_ISSUER: "https://issuer.invalid",
    DEVSPACE_STATE_DIR: home.state,
    DEVSPACE_PUBLIC_BASE_URL: origin,
  });
  const config = home.write("role.json", {
    role: "gateway",
    host: "127.0.0.1",
    port,
    publicBaseUrl: origin,
    stateDir: home.state,
    machines: [home.localMachine()],
  });

  let key = "";
  await check("a static key can be made", () => {
    const output = execFileSync(binary, ["auth", "mint-key", "--json"], { cwd: home.path, env, encoding: "utf8" });
    key = (JSON.parse(output) as Json).raw_key;
    assert.ok(key);
  });

  await check("the gateway starts", async () => {
    server = await start(binary, ["gateway", "--config", config], home, env);
    assert.equal(server.firstLine, `devspace gateway listening on ${origin}`);
  });

  await check("health names the expected build", async () => {
    const response = await fetch(`${origin}/healthz`);
    assert.equal(response.status, 200);

    const health = (await response.json()) as Json;
    assert.deepEqual([health.ok, health.role], [true, "gateway"]);
    assert.equal(health.sourceCommit, commit);
    assert.equal(health.protocolMajor, Number(protocol));
  });

  await check("a caller without a credential is refused", async () => {
    const reply = await new Client(origin).send("initialize");
    assert.equal(reply.status, 401);
    assert.match(String(reply.headers.get("www-authenticate")), /resource_metadata=/);
  });

  const client = new Client(origin, key);
  await check("a static key starts a session", () => client.initialize());

  await check("the tools are listed", async () => {
    const names = (await client.tools()).map(({ name }) => name);
    for (const name of ["open_workspace", "read", "bash"]) assert.ok(names.includes(name), `${name} is missing`);
  });

  await check("the card and its assets load", async () => {
    const [resource] = (await client.request("resources/list")).resources;
    const [card] = (await client.request("resources/read", { uri: resource.uri })).contents;
    const assets = [...String(card.text).matchAll(/(?:src|href)="([^"]+)"/g)].map(([, url]) => url);
    assert.ok(assets.length > 0, "the card links to no assets");

    for (const url of assets) {
      const response = await fetch(url);
      assert.equal(response.status, 200, url);

      await response.arrayBuffer();
    }
  });

  await check("a workspace opens and reads a file", async () => {
    const { workspaceId } = await client.ok("open_workspace", { path: home.project });
    assert.match(text(await client.tool("read", { workspaceId, path: "note.txt" })), /alpha/);
  });

  await check("the gateway stops cleanly", async () => assert.equal(await server?.stop(), 0));
}

let failure: string | undefined;
let timer: NodeJS.Timeout | undefined;
const expired = new Promise<never>((_, reject) => {
  timer = setTimeout(() => reject(new Error(`Timed out after ${TIMEOUT_MS / 1000} seconds`)), TIMEOUT_MS);
});
try {
  await Promise.race([smoke(), expired]);
} catch (error) {
  failure = (error as Error).message;
  console.error(failure);
  if (server) console.error(server.output());
} finally {
  clearTimeout(timer);
  await server?.stop();
  home.remove();
}

console.log(JSON.stringify({ ok: !failure, commit, checks: passed, ...(failure && { failure }) }));
process.exit(failure ? 1 : 0);
