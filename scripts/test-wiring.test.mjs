import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TEST_ROOTS = ["src", "scripts", "tools"];
const TEST_FILE_PATTERN = /\.test\.(?:ts|tsx|mjs)$/;

/**
 * Tests intentionally omitted from `scripts.test` because they drive live external services or
 * spend provider credits (run via `test:t3-live` / `test:t3-deployed` instead).
 */
export const EXPLICITLY_EXCLUDED_TESTS = new Set(["src/t3-live.test.ts"]);

function discoverTestFiles(repoRoot) {
  const found = [];
  const walk = (absDir, relDir) => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;

      const relPath = relDir ? posix.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        walk(join(absDir, entry.name), relPath);
      } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        found.push(relPath);
      }
    }
  };

  for (const root of TEST_ROOTS) walk(join(repoRoot, root), root);

  return found.sort();
}

export function parseWiredTests(testScript) {
  const wired = [];
  const runnerMismatch = [];

  for (const rawCommand of testScript.split("&&")) {
    const tokens = rawCommand.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    if (tokens[0] === "node" && tokens[1] === "--test") {
      for (const token of tokens.slice(2)) {
        if (!TEST_FILE_PATTERN.test(token)) continue;

        wired.push(token);
        if (!token.endsWith(".mjs")) runnerMismatch.push(`${token} (expected tsx, found under node --test)`);
      }
    } else if (tokens[0] === "tsx") {
      const testFlagIndex = tokens.indexOf("--test");
      if (testFlagIndex >= 0) {
        for (const token of tokens.slice(testFlagIndex + 1)) {
          if (!TEST_FILE_PATTERN.test(token)) continue;

          wired.push(token);
          if (token.endsWith(".mjs")) runnerMismatch.push(`${token} (expected node --test, found under tsx)`);
        }
      } else {
        // Without --test, tsx executes only the first script argument; later *.test.* tokens are argv.
        const scriptTokens = tokens.slice(1).filter((token) => TEST_FILE_PATTERN.test(token));
        if (scriptTokens.length === 0) continue;

        const [script, ...extras] = scriptTokens;
        wired.push(script);
        if (script.endsWith(".mjs")) runnerMismatch.push(`${script} (expected node --test, found under tsx)`);
        for (const extra of extras) {
          runnerMismatch.push(
            `${extra} (tsx without --test only runs the first script; wire it as its own \`tsx\` command)`,
          );
        }
      }
    }
  }

  return { wired, runnerMismatch };
}

export function checkTestWiring(testScript, diskFiles, excluded = EXPLICITLY_EXCLUDED_TESTS) {
  const { wired, runnerMismatch } = parseWiredTests(testScript);
  const diskSet = new Set(diskFiles);
  const seen = new Set();
  const duplicates = [];

  for (const file of wired) {
    if (seen.has(file)) duplicates.push(file);
    seen.add(file);
  }

  const missing = diskFiles.filter((file) => !seen.has(file) && !excluded.has(file));
  const stale = [...seen].filter((file) => !diskSet.has(file));
  const staleExcluded = [...excluded].filter((file) => !diskSet.has(file));
  const redundantExcluded = [...excluded].filter((file) => seen.has(file));

  return { missing, stale, duplicates, runnerMismatch, staleExcluded, redundantExcluded };
}

test("every test file on disk is wired into package.json scripts.test", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const testScript = pkg.scripts?.test;
  assert.equal(typeof testScript, "string", "package.json scripts.test must be a string");

  const diskFiles = discoverTestFiles(REPO_ROOT);
  const result = checkTestWiring(testScript, diskFiles);

  assert.deepEqual(
    result.missing,
    [],
    `Unwired test files found. Add them to scripts.test in package.json (or EXPLICITLY_EXCLUDED_TESTS in scripts/test-wiring.test.mjs if live-only): ${result.missing.join(", ")}`,
  );
  assert.deepEqual(
    result.stale,
    [],
    `scripts.test references missing files. Remove them from package.json: ${result.stale.join(", ")}`,
  );
  assert.deepEqual(result.duplicates, [], `scripts.test lists duplicate test files: ${result.duplicates.join(", ")}`);
  assert.deepEqual(result.runnerMismatch, [], `Mismatched test runners: ${result.runnerMismatch.join(", ")}`);
  assert.deepEqual(
    result.staleExcluded,
    [],
    `EXPLICITLY_EXCLUDED_TESTS references missing files: ${result.staleExcluded.join(", ")}`,
  );
  assert.deepEqual(
    result.redundantExcluded,
    [],
    `EXPLICITLY_EXCLUDED_TESTS lists files already in scripts.test: ${result.redundantExcluded.join(", ")}`,
  );
});

test("checkTestWiring flags unwired, stale, duplicate, and mismatched runner entries", () => {
  const script = "node --test scripts/a.test.mjs && tsx src/b.test.ts && tsx src/b.test.ts && tsx src/gone.test.ts";
  const disk = ["scripts/a.test.mjs", "src/b.test.ts", "src/orphan.test.ts", "src/live.test.ts"];
  const result = checkTestWiring(script, disk, new Set(["src/live.test.ts"]));

  assert.deepEqual(result.missing, ["src/orphan.test.ts"]);
  assert.deepEqual(result.stale, ["src/gone.test.ts"]);
  assert.deepEqual(result.duplicates, ["src/b.test.ts"]);
  assert.deepEqual(result.runnerMismatch, []);
});

test("tsx without --test only counts the first script as wired", () => {
  const script = "tsx src/a.test.ts src/b.test.ts && tsx --test src/c.test.ts src/d.test.ts";
  const disk = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts"];
  const result = checkTestWiring(script, disk);

  assert.deepEqual(result.missing, ["src/b.test.ts"]);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.duplicates, []);
  assert.deepEqual(result.runnerMismatch, [
    "src/b.test.ts (tsx without --test only runs the first script; wire it as its own `tsx` command)",
  ]);
  assert.ok(parseWiredTests(script).wired.includes("src/a.test.ts"));
  assert.ok(parseWiredTests(script).wired.includes("src/c.test.ts"));
  assert.ok(parseWiredTests(script).wired.includes("src/d.test.ts"));
  assert.equal(parseWiredTests(script).wired.includes("src/b.test.ts"), false);
});
