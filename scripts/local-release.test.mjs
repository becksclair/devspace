import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  activateRelease,
  assertReleaseNodeVersion,
  buildMetadataSource,
  currentRelease,
  defaultAppRoot,
  healthReportsCommit,
  parseNodeMajor,
  linkedRelease,
  pointLink,
  prepareRelease,
  releaseChildEnvironment,
  releaseEnvironment,
  removeStaleStages,
  resolveActivationCommit,
} from "./local-release.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function appRootWith(...releases) {
  const appRoot = mkdtempSync(join(tmpdir(), "devspace-local-release-test-"));
  for (const name of releases) {
    mkdirSync(join(appRoot, "releases", name, "dist"), { recursive: true });
    writeFileSync(join(appRoot, "releases", name, "dist", "cli.js"), "");
  }

  return appRoot;
}

function recorder(healthy = () => true) {
  const calls = { restart: 0, probes: [] };

  return {
    calls,
    restart: async () => {
      calls.restart += 1;
    },
    probe: async (commit) => {
      calls.probes.push(commit);

      return healthy(commit);
    },
  };
}

test("first activation points current at the release without a previous link", async (t) => {
  const appRoot = appRootWith("a");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  const fake = recorder();
  const result = await activateRelease({ appRoot, commit: "a", restart: fake.restart, probe: fake.probe });
  assert.deepEqual(result, { commit: "a", previous: undefined });
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
  assert.equal(currentRelease(appRoot, "previous"), undefined);
  assert.equal(fake.calls.restart, 1);
  assert.deepEqual(fake.calls.probes, ["a"]);
});

test("second activation moves current forward and records previous", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  const fake = recorder();
  const result = await activateRelease({ appRoot, commit: "b", restart: fake.restart, probe: fake.probe });
  assert.deepEqual(result, { commit: "b", previous: "a" });
  assert.equal(currentRelease(appRoot), "b");
  assert.equal(currentRelease(appRoot, "previous"), "a");
});

test("a failed health check restores the previous release", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  const fake = recorder((commit) => commit !== "b");
  await assert.rejects(
    activateRelease({ appRoot, commit: "b", restart: fake.restart, probe: fake.probe }),
    /did not become healthy; restored a/,
  );
  assert.equal(currentRelease(appRoot), "a");
  assert.equal(currentRelease(appRoot, "previous"), undefined);
  assert.equal(fake.calls.restart, 2);
  assert.deepEqual(fake.calls.probes, ["b", "a"]);
  assert.deepEqual(readdirSync(join(appRoot, "releases")).sort(), ["a", "b"]);
});

test("a failed restart is treated like a failed health check", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  let restarts = 0;
  await assert.rejects(
    activateRelease({
      appRoot,
      commit: "b",
      restart: async () => {
        restarts += 1;
        if (restarts === 1) throw new Error("kickstart failed");
      },
      probe: async () => true,
    }),
    /did not become healthy \(kickstart failed\); restored a/,
  );
  assert.equal(currentRelease(appRoot), "a");
  assert.equal(restarts, 2);
});

test("activation prunes releases other than current and previous", async (t) => {
  const appRoot = appRootWith("a", "b", "c", "d");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, "releases", ".stage-1"));
  pointLink(appRoot, "current", "b");
  pointLink(appRoot, "previous", "a");
  const fake = recorder();
  await activateRelease({ appRoot, commit: "d", restart: fake.restart, probe: fake.probe });
  assert.equal(currentRelease(appRoot), "d");
  assert.equal(currentRelease(appRoot, "previous"), "b");
  assert.deepEqual(readdirSync(join(appRoot, "releases")).sort(), [".stage-1", "b", "d"]);
});

test("activating an unprepared release changes nothing", async (t) => {
  const appRoot = appRootWith("a");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  const fake = recorder();
  await assert.rejects(
    activateRelease({ appRoot, commit: "missing", restart: fake.restart, probe: fake.probe }),
    /release missing is not prepared/,
  );
  assert.equal(currentRelease(appRoot), "a");
  assert.equal(fake.calls.restart, 0);
  assert.deepEqual(readdirSync(appRoot).sort(), ["current", "releases"]);
});

test("a dangling current is not a rollback target and does not displace previous", async (t) => {
  const appRoot = appRootWith("a", "c");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "previous", "a");
  pointLink(appRoot, "current", "gone");
  assert.equal(linkedRelease(appRoot, "current"), undefined);

  const fake = recorder();
  const result = await activateRelease({ appRoot, commit: "c", restart: fake.restart, probe: fake.probe });
  assert.deepEqual(result, { commit: "c", previous: undefined });
  assert.equal(readlinkSync(join(appRoot, "previous")), join("releases", "a"));
  assert.deepEqual(readdirSync(join(appRoot, "releases")).sort(), ["a", "c"]);
});

test("a failed activation over a dangling current restores the recorded previous release", async (t) => {
  const appRoot = appRootWith("a", "c");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "previous", "a");
  pointLink(appRoot, "current", "gone");
  const fake = recorder((commit) => commit === "a");
  await assert.rejects(
    activateRelease({ appRoot, commit: "c", restart: fake.restart, probe: fake.probe }),
    /did not become healthy; restored a$/,
  );
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
});

test("a current link that leaves the releases directory is not a rollback target", async (t) => {
  const appRoot = appRootWith("c");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  mkdirSync(join(appRoot, "elsewhere", "c", "dist"), { recursive: true });
  writeFileSync(join(appRoot, "elsewhere", "c", "dist", "cli.js"), "");
  symlinkSync(join("elsewhere", "c"), join(appRoot, "current"));
  assert.equal(linkedRelease(appRoot, "current"), undefined);

  const fake = recorder(() => false);
  await assert.rejects(
    activateRelease({ appRoot, commit: "c", restart: fake.restart, probe: fake.probe }),
    /no previous release to restore; current still points at c$/,
  );
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "c"));
  assert.equal(fake.calls.restart, 1);
});

test("an absolute current link into the releases directory is a rollback target", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  symlinkSync(`${join(appRoot, "releases", "a")}/`, join(appRoot, "current"));
  assert.equal(linkedRelease(appRoot, "current"), "a");

  const fake = recorder((commit) => commit === "a");
  await assert.rejects(
    activateRelease({ appRoot, commit: "b", restart: fake.restart, probe: fake.probe }),
    /release b did not become healthy; restored a$/,
  );
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
});

test(
  "a prune failure after a healthy switch is reported without failing the activation",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const appRoot = appRootWith("a", "b", "c");
    const stuck = join(appRoot, "releases", "a", "dist");
    t.after(() => {
      chmodSync(stuck, 0o755);
      rmSync(appRoot, { recursive: true, force: true });
    });
    pointLink(appRoot, "current", "b");
    // Entries of a read-only directory cannot be unlinked, so pruning `a` fails.
    chmodSync(stuck, 0o555);
    const fake = recorder();
    const result = await activateRelease({ appRoot, commit: "c", restart: fake.restart, probe: fake.probe });
    assert.equal(result.commit, "c");
    assert.equal(result.previous, "b");
    assert.ok(result.pruneFailure, "expected the prune failure to be reported");
    assert.equal(currentRelease(appRoot), "c");
    assert.equal(currentRelease(appRoot, "previous"), "b");
    assert.equal(fake.calls.restart, 1);
  },
);

test("re-activating the current release falls back to previous when it fails", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "previous", "a");
  pointLink(appRoot, "current", "b");
  const fake = recorder((commit) => commit === "a");
  await assert.rejects(
    activateRelease({ appRoot, commit: "b", restart: fake.restart, probe: fake.probe }),
    /release b did not become healthy; restored a$/,
  );
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
  assert.deepEqual(readdirSync(join(appRoot, "releases")).sort(), ["a", "b"]);
});

test("a rollback whose restart fails still reports whether the old release is serving", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  const probes = [];
  const options = {
    appRoot,
    commit: "b",
    restart: async () => {
      throw new Error("kickstart failed");
    },
    probe: async (commit) => {
      probes.push(commit);

      return commit === "a";
    },
  };
  // No restart went through in either direction, so the old process is still serving `a`.
  await assert.rejects(
    activateRelease(options),
    /did not become healthy \(kickstart failed\); restored a; the rollback restart failed \(kickstart failed\)$/,
  );
  assert.deepEqual(probes, ["a"]);
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
});

test("a rollback that does not become healthy says where current points", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  const fake = recorder(() => false);
  await assert.rejects(
    activateRelease({ appRoot, commit: "b", restart: fake.restart, probe: fake.probe }),
    /restoring a also failed: current points at a, but it does not report healthy$/,
  );
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "a"));
  assert.equal(fake.calls.restart, 2);
  // A failed activation never prunes.
  assert.deepEqual(readdirSync(join(appRoot, "releases")).sort(), ["a", "b"]);
});

test("a prepared release named by its full commit activates without a git lookup", (t) => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const appRoot = appRootWith(commit);
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  // appRoot is not a git repository, so consulting git would throw.
  assert.equal(resolveActivationCommit(appRoot, commit, appRoot), commit);
  assert.throws(() => resolveActivationCommit(appRoot, "f".repeat(40), appRoot));
});

test("prepare removes stages left by runs that are no longer alive", (t) => {
  const appRoot = appRootWith("a");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  mkdirSync(join(appRoot, "releases", `.stage-${dead}`));
  mkdirSync(join(appRoot, "releases", `.stage-${process.pid}`));
  mkdirSync(join(appRoot, "releases", ".stage-notes"));
  removeStaleStages(appRoot);
  assert.deepEqual(
    readdirSync(join(appRoot, "releases")).sort(),
    [".stage-notes", `.stage-${process.pid}`, "a"].sort(),
  );
});

test("child environments drop DevSpace control-plane secrets", () => {
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/op",
    GH_TOKEN: "development credential, kept",
    DEVSPACE_OAUTH_OWNER_TOKEN: "owner",
    DEVSPACE_GRANT_STATUS_SECRET_FILE: "/private/path",
    SVARTAL_NODE_TOKEN: "node bearer",
    DEVSPACE_INFRA_SECRET_NAMES: "TUNNEL_TOKEN, EXTRA_SECRET",
    TUNNEL_TOKEN: "tunnel",
    EXTRA_SECRET: "extra",
  };
  assert.deepEqual(releaseChildEnvironment(env), {
    PATH: "/usr/bin",
    HOME: "/home/op",
    GH_TOKEN: "development credential, kept",
    DEVSPACE_INFRA_SECRET_NAMES: "TUNNEL_TOKEN, EXTRA_SECRET",
  });

  const pinned = releaseEnvironment("/pinned/bin", env);
  assert.equal(pinned.PATH, ["/pinned/bin", "/usr/bin"].join(delimiter));
  assert.equal("DEVSPACE_OAUTH_OWNER_TOKEN" in pinned, false);
  assert.equal("TUNNEL_TOKEN" in pinned, false);
});

test("an activation refuses to overlap another one for the same app root", async (t) => {
  const appRoot = appRootWith("a", "b");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  pointLink(appRoot, "current", "a");
  let overlapping;
  const fake = recorder();
  const result = await activateRelease({
    appRoot,
    commit: "b",
    restart: async () => {
      // A second activation starts while the first is between its switch and its health check.
      overlapping = activateRelease({ appRoot, commit: "a", restart: fake.restart, probe: fake.probe });
      overlapping.catch(() => {});
    },
    probe: fake.probe,
  });
  await assert.rejects(overlapping, /another activation \(pid \d+\) is running/);
  assert.equal(result.commit, "b");
  assert.equal(fake.calls.restart, 0);
  assert.equal(readlinkSync(join(appRoot, "current")), join("releases", "b"));
  assert.equal(existsSync(join(appRoot, ".activate-lock")), false);
});

test("an activation replaces a lock left by a dead process and releases its own on failure", async (t) => {
  const appRoot = appRootWith("a");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  mkdirSync(join(appRoot, ".activate-lock"));
  writeFileSync(join(appRoot, ".activate-lock", "pid"), `${dead}\n`);
  const failing = recorder(() => false);
  await assert.rejects(
    activateRelease({ appRoot, commit: "a", restart: failing.restart, probe: failing.probe }),
    /did not become healthy/,
  );
  assert.equal(existsSync(join(appRoot, ".activate-lock")), false);

  const fake = recorder();
  await activateRelease({ appRoot, commit: "a", restart: fake.restart, probe: fake.probe });
  assert.equal(existsSync(join(appRoot, ".activate-lock")), false);
});

test("replacing a stale lock is exclusive", async (t) => {
  const appRoot = appRootWith("a");
  t.after(() => rmSync(appRoot, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  mkdirSync(join(appRoot, ".activate-lock"));
  writeFileSync(join(appRoot, ".activate-lock", "pid"), `${dead}\n`);
  // Another activation is already replacing the stale lock.
  mkdirSync(join(appRoot, ".activate-lock-recovery"));
  const fake = recorder();
  await assert.rejects(
    activateRelease({ appRoot, commit: "a", restart: fake.restart, probe: fake.probe }),
    /another activation is replacing a stale lock/,
  );
  assert.equal(fake.calls.restart, 0);
  assert.equal(currentRelease(appRoot), undefined);
  // The stale lock was left for the activation that is replacing it.
  assert.equal(existsSync(join(appRoot, ".activate-lock")), true);
});

test("release Node must be the launcher's major version", () => {
  assert.equal(parseNodeMajor("v24.22.2"), 24);
  assert.equal(parseNodeMajor("26.13.1"), 26);
  assert.equal(parseNodeMajor("v24"), undefined);
  assert.equal(parseNodeMajor(""), undefined);
  assert.equal(parseNodeMajor(undefined), undefined);
  assert.doesNotThrow(() => assertReleaseNodeVersion("v24.0.0", "/opt/node24/bin/node"));
  assert.throws(
    () => assertReleaseNodeVersion("v26.13.1", "/usr/local/bin/node"),
    /\/usr\/local\/bin\/node is Node v26\.13\.1.*--node/,
  );
  assert.throws(() => assertReleaseNodeVersion("v22.14.0", "node"), /Node 24/);
  assert.throws(() => assertReleaseNodeVersion("", "node"), /<unknown version>/);
});

test("release environment resolves node from the pinned directory first", () => {
  assert.equal(releaseEnvironment("/pinned/bin", { PATH: "/usr/bin" }).PATH, `/pinned/bin${delimiter}/usr/bin`);
  assert.equal(releaseEnvironment("/pinned/bin", {}).PATH, "/pinned/bin");
  assert.equal(releaseEnvironment("/pinned/bin", { PATH: "/usr/bin", KEEP: "1" }).KEEP, "1");
});

test("default app root honors DEVSPACE_APP_ROOT", () => {
  assert.equal(defaultAppRoot({ DEVSPACE_APP_ROOT: "/srv/devspace" }), "/srv/devspace");
  assert.match(defaultAppRoot({}), /\/\.local\/opt\/devspace$/);
});

test("health check requires ok and the expected commit", () => {
  assert.equal(healthReportsCommit({ ok: true, sourceCommit: "abc" }, "abc"), true);
  assert.equal(healthReportsCommit({ ok: true, sourceCommit: "def" }, "abc"), false);
  assert.equal(healthReportsCommit({ ok: false, sourceCommit: "abc" }, "abc"), false);
  assert.equal(healthReportsCommit(undefined, "abc"), false);
});

test("baked build metadata exports everything src imports from build-metadata", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "devspace-local-release-metadata-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const hash = `sha256:${"a".repeat(64)}`;
  const file = join(dir, "build-metadata.mjs");
  writeFileSync(file, buildMetadataSource({ commit, packageVersion: "9.9.9", toolContractHash: hash }));
  const baked = await import(pathToFileURL(file).href);
  assert.deepEqual(baked.getBuildMetadata("gateway"), {
    protocolMajor: 1,
    packageVersion: "9.9.9",
    sourceCommit: commit,
    toolContractHash: hash,
    role: "gateway",
  });

  const imported = new Set();
  for (const name of readdirSync(join(repoRoot, "src"), { recursive: true })) {
    if (!String(name).endsWith(".ts") || String(name).endsWith(".test.ts")) continue;

    const source = readFileSync(join(repoRoot, "src", String(name)), "utf8");
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.{1,2}\/(?:[\w-]+\/)*build-metadata\.js"/g)) {
      for (const specifier of match[1].split(",")) {
        const binding = specifier.trim();
        if (!binding || binding.startsWith("type ")) continue;

        imported.add(binding.split(/\s+as\s+/)[0].trim());
      }
    }
  }
  assert.ok(imported.size > 0, "expected src to import from build-metadata.js");

  for (const name of imported) assert.ok(name in baked, `baked build-metadata.js does not export ${name}`);
});

test("an empty --app-root is a usage error rather than the default root", () => {
  // The missing Node binary stops `prepare` before it builds anything if the check ever regresses.
  for (const command of [
    ["prepare", "--node", "/nonexistent/node"],
    ["activate", "HEAD", "--label", "test.label", "--health-url", "http://127.0.0.1:9/healthz"],
  ]) {
    const result = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts/local-release.mjs"), ...command, "--app-root", ""],
      {
        encoding: "utf8",
        env: { ...process.env, DEVSPACE_APP_ROOT: join(tmpdir(), "devspace-local-release-unused") },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[devspace:release\] --app-root must not be empty/);
  }
});

test("activate without a label or health URL exits with usage and does nothing", () => {
  const appRoot = mkdtempSync(join(tmpdir(), "devspace-local-release-cli-"));
  try {
    const result = spawnSync(process.execPath, [join(repoRoot, "scripts/local-release.mjs"), "activate", "HEAD"], {
      encoding: "utf8",
      env: { ...process.env, DEVSPACE_APP_ROOT: appRoot },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[devspace:release\] activate requires --label/);
    assert.match(result.stderr, /usage:/);
    assert.deepEqual(readdirSync(appRoot), []);
    assert.equal(existsSync(join(appRoot, "current")), false);
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

const nativeCommit = "b".repeat(40);
const nativeHash = `sha256:${"f".repeat(64)}`;

function nativeFixture(t, roles = ["node", "gateway"]) {
  const root = appRootWith("old", "older");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  pointLink(root, "current", "old");
  pointLink(root, "previous", "older");
  const stage = join(root, "releases", nativeCommit);
  mkdirSync(stage);
  writeFileSync(join(stage, "devspace"), "binary", { mode: 0o700 });
  const manifest = {
    schema_version: "devspace-native/v1",
    source_commit: nativeCommit,
    platform: `${process.platform}-${process.arch}`,
    binary_sha256: "sha256:9a3a45d01531a20e89ac6ae10b0b0beb0492acd7216a368aa062d1a5fecaf9cd",
    protocol_major: 1,
    tool_contract_hash: nativeHash,
    roles,
  };
  writeFileSync(join(stage, "artifact.json"), JSON.stringify(manifest));
  writeFileSync(join(root, "current", "artifact.json"), JSON.stringify({ tool_contract_hash: nativeHash }));

  return root;
}

test("native gateway activation retains the old binaries and rolls back through the same links", async (t) => {
  const appRoot = nativeFixture(t);
  const fake = recorder();
  const activate = (commit, from) => activateRelease({ appRoot, commit, from, ...fake });
  await activate(nativeCommit, "old");
  assert.equal(linkedRelease(appRoot, "current"), nativeCommit);
  assert.equal(currentRelease(appRoot, "previous"), "old");
  assert.equal(resolveActivationCommit(appRoot, nativeCommit, "/nonexistent"), nativeCommit);

  await activate("old", nativeCommit);
  assert.equal(linkedRelease(appRoot, "current"), "old");
  assert.equal(linkedRelease(appRoot, "previous"), nativeCommit);
  assert.ok(existsSync(join(appRoot, "releases", "older")));
});

test("a failed native probe restores the original launch target and keeps both rollback links", async (t) => {
  const appRoot = nativeFixture(t);
  const fake = recorder((sha) => sha === "old");
  await assert.rejects(activateRelease({ appRoot, commit: nativeCommit, from: "old", ...fake }), /restored old/);
  assert.deepEqual(fake.calls.probes, [nativeCommit, "old"]);
  assert.equal(currentRelease(appRoot), "old");
  assert.equal(currentRelease(appRoot, "previous"), "older");
});

test("native switch rejects drift, node-only builds and damaged artifacts before restarting", async (t) => {
  const appRoot = nativeFixture(t);
  const fake = recorder();
  const switchTo = (root, from) => activateRelease({ appRoot: root, commit: nativeCommit, from, ...fake });
  await assert.rejects(switchTo(appRoot, "older"), /current release changed/);
  await assert.rejects(switchTo(appRoot), /--from/);
  await assert.rejects(switchTo(nativeFixture(t, ["node"]), "old"), /gateway/);

  writeFileSync(join(appRoot, "current", "artifact.json"), JSON.stringify({ tool_contract_hash: "different" }));
  await assert.rejects(switchTo(appRoot, "old"), /contract/);

  writeFileSync(join(appRoot, "releases", nativeCommit, "devspace"), "damaged");
  await assert.rejects(switchTo(appRoot, "old"), /digest/);
  assert.equal(fake.calls.restart, 0);
  assert.equal(currentRelease(appRoot), "old");
});

test("native node smoke uses isolated settings, checks baked identity and requires private hello", (t) => {
  const root = appRootWith();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, "devspace");
  const smoke = (denied, expected = nativeCommit) => {
    writeFileSync(
      binary,
      `#!/usr/bin/env node
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[4],"utf8"));
if (process.env.DEVSPACE_SOURCE_COMMIT || process.env.DEVSPACE_GRANT_STATUS_SECRET_FILE ||
    !config.stateDir.startsWith(process.env.HOME + "/") || config.host !== "127.0.0.1") process.exit(1);
require("node:http").createServer((req,res) => {
  if(req.headers["x-devspace-node-token"] !== process.env[config.nodeTokenEnv]) {
    res.writeHead(${denied}).end();
  } else {
    res.end(JSON.stringify({sourceCommit:"${nativeCommit}",machineId:config.machineId,protocolMajor:1,toolContractHash:"${nativeHash}"}));
  }
}).listen(config.port,config.host);
`,
      { mode: 0o700 },
    );

    return spawnSync(process.execPath, [join(repoRoot, "scripts/smoke-native-node.mjs"), binary, expected], {
      env: {
        PATH: process.env.PATH,
        DEVSPACE_SOURCE_COMMIT: "overridden",
        DEVSPACE_GRANT_STATUS_SECRET_FILE: "private",
      },
      encoding: "utf8",
      timeout: 20000,
    });
  };
  const passed = smoke(401);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, nativeHash);
  assert.match(smoke(401, "other").stderr, /unexpected native node identity/);
  assert.match(smoke(200).stderr, /reject unauthenticated/);
});

test("scheduled prepares fail closed if the active executable goes missing", (t) => {
  const appRoot = nativeFixture(t);
  pointLink(appRoot, "current", nativeCommit);
  rmSync(join(appRoot, "current", "devspace"));
  assert.throws(() => prepareRelease({ appRoot, nodePath: "/nonexistent/node" }), /active release is incomplete/);
});

test("rechecking the same native release cannot fall back to a legacy runtime", async (t) => {
  const appRoot = nativeFixture(t);
  pointLink(appRoot, "current", nativeCommit);
  pointLink(appRoot, "previous", "old");
  const fake = recorder(() => false);
  await assert.rejects(activateRelease({ appRoot, commit: nativeCommit, ...fake }), /already current/);
  assert.equal(currentRelease(appRoot), nativeCommit);
  assert.equal(fake.calls.restart, 0);
});

test("coordinated native contract changes require the preflighted current commit", async (t) => {
  const appRoot = nativeFixture(t);
  const old = join(appRoot, "current");
  const target = join(appRoot, "releases", nativeCommit);
  rmSync(join(old, "dist", "cli.js"));
  writeFileSync(join(old, "devspace"), "binary", { mode: 0o700 });
  const prior = JSON.parse(readFileSync(join(target, "artifact.json"), "utf8"));
  prior.source_commit = "old";
  prior.tool_contract_hash = `sha256:${"a".repeat(64)}`;
  writeFileSync(join(old, "artifact.json"), JSON.stringify(prior));
  const options = { appRoot, commit: nativeCommit, ...recorder() };
  await assert.rejects(activateRelease(options), /contract/);

  await activateRelease({ ...options, from: "old" });
  assert.equal(currentRelease(appRoot), nativeCommit);
  assert.equal(currentRelease(appRoot, "previous"), "old");
});

test("restarting legacy after rollback never retries the rejected native release", async (t) => {
  const appRoot = nativeFixture(t);
  await activateRelease({ appRoot, commit: nativeCommit, from: "old", ...recorder() });
  await activateRelease({ appRoot, commit: "old", from: nativeCommit, ...recorder() });
  const fake = recorder(() => false);
  await assert.rejects(activateRelease({ appRoot, commit: "old", ...fake }), /no previous release/);
  assert.equal(currentRelease(appRoot), "old");
  assert.deepEqual(fake.calls.probes, ["old"]);
});

test("a damaged native rollback target blocks the switch before either link or service changes", async (t) => {
  const appRoot = nativeFixture(t);
  pointLink(appRoot, "current", nativeCommit);
  pointLink(appRoot, "previous", "old");
  const active = join(appRoot, "releases", nativeCommit, "devspace");
  const fake = recorder((sha) => sha === nativeCommit);
  const activate = () => activateRelease({ appRoot, commit: "old", from: nativeCommit, ...fake });
  chmodSync(active, 0o600);
  await assert.rejects(activate(), /digest/);
  assert.equal(currentRelease(appRoot), nativeCommit);
  assert.equal(currentRelease(appRoot, "previous"), "old");
  assert.equal(fake.calls.restart, 0);

  chmodSync(active, 0o700);
  writeFileSync(active, "damaged");
  await assert.rejects(activate(), /digest/);
  assert.equal(fake.calls.restart, 0);

  writeFileSync(active, "binary");
  await assert.rejects(activate(), new RegExp(`restored ${nativeCommit}`));
  assert.deepEqual(fake.calls.probes, ["old", nativeCommit]);
  assert.equal(fake.calls.restart, 2);
  assert.equal(currentRelease(appRoot), nativeCommit);
  assert.equal(currentRelease(appRoot, "previous"), "old");
});
