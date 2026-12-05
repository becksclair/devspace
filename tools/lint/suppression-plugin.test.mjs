import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const oxlint = join(here, "../../node_modules/.bin/oxlint");
const pluginPath = join(here, "suppression-plugin.mjs");

function lintSnippet(source, extraArgs = []) {
  const directory = mkdtempSync(join(tmpdir(), "suppression-plugin-"));
  const configPath = join(directory, ".oxlintrc.json");
  const filePath = join(directory, "sample.ts");
  try {
    writeFileSync(
      configPath,
      JSON.stringify({
        jsPlugins: [pluginPath],
        rules: {
          "suppression/require-scoped-reason": "error",
        },
      }),
    );
    writeFileSync(filePath, source);

    return spawnSync(oxlint, ["-c", configPath, "--deny-warnings", ...extraArgs, filePath], { encoding: "utf8" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("allows single-line oxlint-disable-next-line with rule name and reason", () => {
  const result = lintSnippet(
    [
      "// oxlint-disable-next-line no-control-regex -- the control characters are what this strips",
      'export const trimmed = "a".replace(/^[\\u0000-\\u0020]+/, "");',
      "",
    ].join("\n"),
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("rejects legacy eslint-disable-next-line directives", () => {
  const result = lintSnippet(
    ["// eslint-disable-next-line no-template-curly-in-string", 'export const cmd = "${HOME}";', ""].join("\n"),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /suppression\(require-scoped-reason\)/);
  assert.match(result.stdout, /eslint-disable/);
});

test("rejects oxlint-disable-next-line without a -- reason", () => {
  const result = lintSnippet(
    ["// oxlint-disable-next-line no-control-regex", 'export const trimmed = "a".replace(/\\u0000/, "");', ""].join(
      "\n",
    ),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /suppression\(require-scoped-reason\)/);
  assert.match(result.stdout, /-- <reason>/);
});

test("rejects oxlint-disable-next-line without a rule name", () => {
  const result = lintSnippet(["// oxlint-disable-next-line -- blanket disable", "export const x = 1;", ""].join("\n"));
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /suppression\(require-scoped-reason\)/);
  assert.match(result.stdout, /Specify the lint rule name/);
});

test("rejects whole-file / block oxlint-disable (named or blanket)", () => {
  const named = lintSnippet(["/* oxlint-disable no-control-regex */", "export const re = /\\u0000/;", ""].join("\n"));
  assert.notEqual(named.status, 0);
  assert.match(named.stdout, /suppression\(require-scoped-reason\)/);
  assert.match(named.stdout, /whole-file or block/);

  const blanket = lintSnippet(["/* oxlint-disable */", "export const x = 1;", ""].join("\n"));
  assert.notEqual(blanket.status, 0);
  assert.match(blanket.stdout, /suppression\(require-scoped-reason\)/);
  assert.match(blanket.stdout, /whole-file or block/);
});

test("flags unused disable directives when --report-unused-disable-directives is passed", () => {
  const result = lintSnippet(
    ["// oxlint-disable-next-line no-control-regex -- no longer needed", "export const x = 1;", ""].join("\n"),
    ["--report-unused-disable-directives"],
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /Unused oxlint-disable directive/i);
});
