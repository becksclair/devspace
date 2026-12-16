// End-to-end test for `scripts/dev.ts` (`just dev`) backed by `@heliasar/mcp-kit/dev-host`.
// Verifies ephemeral Ed25519 JWKS auth enforcement (valid scope accepted, empty scope refused
// with HTTP 403), separate sandbox origin, and prepared DevSpace scenarios.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolveDelay) => setTimeout(() => resolveDelay(true), 5_000).unref()),
  ]);
  if (timedOut && child.exitCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

test("dev host signs Ed25519 JWTs, enforces scopes, and prepares DevSpace scenarios", async (t) => {
  const child = spawn(
    "bun",
    ["scripts/dev.ts", "--widgets", "changes", "--connector", "ts", "--no-open", "--no-watch"],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8_000);
  });
  t.after(() => stopChild(child));

  const lines = createInterface({ input: child.stdout });
  const first = await lines[Symbol.asyncIterator]().next();
  assert.ok(first.value, `scripts/dev.ts exited before printing its URL:\n${stderr}`);

  const hostUrl = new URL(first.value.trim());
  const stateResponse = await fetch(new URL("/api/state", hostUrl));
  assert.equal(stateResponse.status, 200);

  const state = await stateResponse.json();
  assert.equal(state.connected, true);
  assert.equal(state.issuer, "https://auth.heliasar.com");
  assert.deepEqual(state.scopes, ["devspace"]);
  assert.notEqual(new URL(state.sandboxUrl).origin, hostUrl.origin, "sandbox runs on its own origin");

  const scenarioIds = state.scenarios.map((entry) => entry.id);
  for (const required of ["open_workspace", "show_changes", "show_changes_large", "show_changes_clean"]) {
    assert.ok(scenarioIds.includes(required), `expected prepared scenario ${required} in ${scenarioIds.join(", ")}`);
  }

  // Ephemeral Ed25519 JWKS is published at /keys.
  const jwksResponse = await fetch(new URL("/keys", hostUrl));
  assert.equal(jwksResponse.status, 200);

  const jwks = await jwksResponse.json();
  assert.ok(Array.isArray(jwks.keys) && jwks.keys.length >= 1);
  assert.equal(jwks.keys[0].crv, "Ed25519");

  // Sandbox proxy page is served on its separate origin with both dialect hooks.
  const sandboxResponse = await fetch(state.sandboxUrl);
  assert.equal(sandboxResponse.status, 200);

  const sandboxHtml = await sandboxResponse.text();
  assert.match(sandboxHtml, /ui\/notifications\/sandbox-proxy-ready/);
  assert.match(sandboxHtml, /openai:set_globals/);

  // Real signed call with the `devspace` scope succeeds.
  const apiMcp = new URL("/api/mcp", hostUrl);
  const allowed = await fetch(apiMcp, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "tools/list", params: {}, scopes: ["devspace"] }),
  });
  assert.equal(allowed.status, 200);

  const allowedBody = await allowed.json();
  assert.ok(Array.isArray(allowedBody.result?.tools) && allowedBody.result.tools.length > 0);

  // Calling without the `devspace` scope is refused by the connector's real bearer verifier (403).
  const refused = await fetch(apiMcp, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "tools/list", params: {}, scopes: [] }),
  });
  const refusedBody = await refused.json();
  assert.equal(refusedBody.error?.status, 403);
});
