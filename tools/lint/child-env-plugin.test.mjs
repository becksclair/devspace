import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const oxlint = join(here, "../../node_modules/.bin/oxlint");
const pluginPath = join(here, "child-env-plugin.mjs");

function lintSource(source) {
  const directory = mkdtempSync(join(tmpdir(), "child-env-plugin-"));
  const configPath = join(directory, "oxlintrc.json");
  const file = join(directory, "sample.ts");
  try {
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: [pluginPath],
        rules: { "child-env/require-filtered": "error" },
      }),
    );
    writeFileSync(file, source);

    return spawnSync(oxlint, ["-c", configPath, file], { encoding: "utf8" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const lines = (...rows) => `${rows.join("\n")}\n`;

test("rejects child_process calls that omit env", () => {
  const source = lines(
    'import { execFile, execFileSync, spawn } from "node:child_process";',
    'import { promisify } from "node:util";',
    "const execFileAsync = promisify(execFile);",
    'await execFileAsync("git", ["status"], { cwd: "." });',
    'execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });',
    'spawn("git", ["status"]);',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.equal((result.stdout.match(/child-env\(require-filtered\)/g) ?? []).length, 3);
});

test("rejects require('node:child_process') calls that omit env", () => {
  const source = lines(
    'const { execFileSync } = require("node:child_process") as typeof import("node:child_process");',
    'execFileSync("git", ["--version"], { encoding: "utf8" });',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Pass an explicit filtered `env`/);
});

test("rejects require('node:child_process').member calls that omit env", () => {
  const direct = lines('require("node:child_process").execFileSync("git", ["--version"], { encoding: "utf8" });');
  const bound = lines(
    'const execFileSync = require("node:child_process").execFileSync;',
    'execFileSync("git", ["--version"], { encoding: "utf8" });',
  );

  assert.notEqual(lintSource(direct).status, 0);
  assert.notEqual(lintSource(bound).status, 0);
  assert.match(lintSource(direct).stdout, /Pass an explicit filtered `env`/);
});

test("rejects passing or spreading raw process.env into child options", () => {
  const source = lines(
    'import { execFile } from "node:child_process";',
    'import { promisify } from "node:util";',
    "const execFileAsync = promisify(execFile);",
    "const options: { env?: Record<string, string> } = {};",
    'await execFileAsync("git", ["status"], { env: options.env ? { ...process.env, ...options.env } : process.env });',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Do not pass or copy raw process\.env/);
});

test("rejects StdioClientTransport without env or with raw process.env", () => {
  const missing = lines(
    'import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";',
    'new StdioClientTransport({ command: "bin", args: [] });',
  );
  const raw = lines(
    'import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";',
    'new StdioClientTransport({ command: "bin", args: [], env: { ...process.env } });',
  );

  assert.notEqual(lintSource(missing).status, 0);
  assert.notEqual(lintSource(raw).status, 0);
});

test("rejects direct Object.entries/keys/values/assign on process.env", () => {
  const source = lines(
    "const env: Record<string, string> = {};",
    "for (const [k, v] of Object.entries(process.env)) {",
    '  if (typeof v === "string") env[k] = v;',
    "}",
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Do not copy or enumerate process\.env directly/);
});

test("rejects raw process.env bindings passed as child env", () => {
  const alias = lines(
    'import { spawn } from "node:child_process";',
    "const env = process.env;",
    'spawn("git", ["status"], { env });',
  );
  const spread = lines(
    'import { spawn } from "node:child_process";',
    "const env = { ...process.env };",
    'spawn("git", ["status"], { env });',
  );
  const aliasSpread = lines(
    'import { spawn } from "node:child_process";',
    "const raw = process.env;",
    "const env = { ...raw };",
    'spawn("git", ["status"], { env });',
  );
  const inlineAliasSpread = lines(
    'import { spawn } from "node:child_process";',
    "const raw = process.env;",
    'spawn("git", ["status"], { env: { ...raw } });',
  );
  const copied = lines(
    "const raw = process.env;",
    "for (const [k, v] of Object.entries(raw)) {",
    "  void k;",
    "  void v;",
    "}",
  );

  assert.notEqual(lintSource(alias).status, 0);
  assert.notEqual(lintSource(spread).status, 0);
  assert.notEqual(lintSource(aliasSpread).status, 0);
  assert.notEqual(lintSource(inlineAliasSpread).status, 0);
  assert.notEqual(lintSource(copied).status, 0);
  assert.match(lintSource(alias).stdout, /Do not pass or copy raw process\.env/);
});

test("rejects nullish env values that would inherit process.env", () => {
  const withNull = lines('import { spawn } from "node:child_process";', 'spawn("git", ["status"], { env: null });');
  const withUndefined = lines(
    'import { spawn } from "node:child_process";',
    'spawn("git", ["status"], { env: undefined });',
  );

  assert.notEqual(lintSource(withNull).status, 0);
  assert.notEqual(lintSource(withUndefined).status, 0);
  assert.match(lintSource(withNull).stdout, /Pass an explicit filtered `env`/);
});

test("allows filtered environments from src/shell-environment.ts", () => {
  const source = lines(
    'import { execFile, execFileSync, spawn } from "node:child_process";',
    'import { promisify } from "node:util";',
    'import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";',
    'import { bridgeChildEnvironment, currentShellEnvironment, gitChildEnvironment } from "./shell-environment.js";',
    "const execFileAsync = promisify(execFile);",
    "const filtered = bridgeChildEnvironment(process.env, []);",
    'const withFlag = { ...bridgeChildEnvironment(process.env, []), ELECTRON_RUN_AS_NODE: "1" };',
    'await execFileAsync("git", ["status"], { cwd: ".", env: gitChildEnvironment() });',
    'execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: gitChildEnvironment() });',
    'spawn("t3", [], { env: { ...bridgeChildEnvironment(process.env, []), ELECTRON_RUN_AS_NODE: "1" } });',
    'spawn("t3", [], { env: withFlag });',
    'new StdioClientTransport({ command: "bin", args: [], env: bridgeChildEnvironment(process.env, []) });',
    'new StdioClientTransport({ command: "bin", args: [], cwd: ".", env: filtered, stderr: "inherit" });',
    'await execFileAsync("tmux", ["list-sessions"], { env: currentShellEnvironment(runtime) });',
  );

  const result = lintSource(source);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("allows a filtered env binding that shadows an outer raw alias", () => {
  const source = lines(
    'import { spawn } from "node:child_process";',
    'import { bridgeChildEnvironment } from "./shell-environment.js";',
    "const env = process.env;",
    "function launch() {",
    "  const env = bridgeChildEnvironment(process.env, []);",
    '  spawn("git", ["status"], { env });',
    "}",
    "launch();",
  );

  const result = lintSource(source);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("loop bindings do not clear an outer raw env alias", () => {
  const source = lines(
    'import { spawn } from "node:child_process";',
    'import { bridgeChildEnvironment } from "./shell-environment.js";',
    "const env = process.env;",
    "for (const env of [bridgeChildEnvironment(process.env, [])]) {",
    '  spawn("git", ["status"], { env });',
    "}",
    'spawn("git", ["status"], { env });',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Do not pass or copy raw process\.env/);
});

test("var loop bindings remain visible after the loop", () => {
  const source = lines(
    'import { spawn } from "node:child_process";',
    "for (var env = process.env; false; ) {}",
    'spawn("git", ["status"], { env });',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Do not pass or copy raw process\.env/);
});

test("conditional filtered var does not clear an earlier raw var", () => {
  const source = lines(
    'import { spawn } from "node:child_process";',
    'import { bridgeChildEnvironment } from "./shell-environment.js";',
    "var env = process.env;",
    "if (Math.random() > 1) {",
    "  var env = bridgeChildEnvironment(process.env, []);",
    "}",
    'spawn("git", ["status"], { env });',
  );

  const result = lintSource(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /Do not pass or copy raw process\.env/);
});

test("static-block var does not leak into outer env aliases", () => {
  const source = lines(
    'import { spawn } from "node:child_process";',
    'import { bridgeChildEnvironment } from "./shell-environment.js";',
    "const env = bridgeChildEnvironment(process.env, []);",
    "class C {",
    "  static {",
    "    var env = process.env;",
    "    void env;",
    "  }",
    "}",
    'spawn("git", ["status"], { env });',
  );

  const result = lintSource(source);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
