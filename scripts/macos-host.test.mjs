import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const script = join(import.meta.dirname, "macos-host.mjs");

function refusal(args, identity) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...(identity && { DEVSPACE_MACOS_SIGNING_IDENTITY: identity }) },
  });
  assert.equal(result.status, 1);

  return result.stderr;
}

test("installation refuses unusable input before it builds anything", () => {
  const fingerprint = "0".repeat(40);
  const launcher = ["--launcher", process.execPath];
  const free = ["--app", "/opt/Host.app"];

  for (const path of ["launcher", "/opt/missing-launcher"]) {
    assert.match(refusal(["--launcher", path, ...free], fingerprint), /--launcher must be/);
  }
  assert.match(refusal([...launcher, "--app", "/opt/host"], fingerprint), /--app must be/);

  for (const identity of [undefined, "-"]) assert.match(refusal([...launcher, ...free], identity), /fingerprint/);

  const app = mkdtempSync(join(tmpdir(), "devspace-host-")) + "/Host.app";
  mkdirSync(app);
  try {
    assert.match(refusal([...launcher, "--app", app], fingerprint), /already installed/);
  } finally {
    rmSync(dirname(app), { recursive: true, force: true });
  }
});
