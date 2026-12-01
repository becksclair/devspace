import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const oxlint = join(here, "../../node_modules/.bin/oxlint");
const formatConfig = join(here, "format.oxlintrc.json");

/** Lint `source` with the layout-only config that `bun run format` uses; return the run and the file after it. */
function runOxlint(source, extraArgs = []) {
  const directory = mkdtempSync(join(tmpdir(), "spacing-plugin-"));
  const file = join(directory, "sample.ts");
  try {
    writeFileSync(file, source);
    const result = spawnSync(oxlint, ["-c", formatConfig, ...extraArgs, file], { encoding: "utf8" });

    return { result, after: readFileSync(file, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const fix = (source) => runOxlint(source, ["--fix"]).after;
const check = (source) => runOxlint(source).result;

const lines = (...rows) => `${rows.join("\n")}\n`;

test("separates a guard from the work it protects", () => {
  const source = lines("function f(a) {", "  if (!a) throw new Error();", "  use(a);", "}");

  const result = check(source);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /spacing\(guard\)/);

  assert.equal(fix(source), lines("function f(a) {", "  if (!a) throw new Error();", "", "  use(a);", "}"));
});

test("keeps consecutive guards together and leaves a final guard alone", () => {
  const source = lines(
    "function f(a, b) {",
    "  if (!a) return;",
    "  if (!b) {",
    "    throw new Error();",
    "  }",
    "  use(a, b);",
    "  if (done()) return;",
    "}",
  );

  assert.equal(
    fix(source),
    lines(
      "function f(a, b) {",
      "  if (!a) return;",
      "  if (!b) {",
      "    throw new Error();",
      "  }",
      "",
      "  use(a, b);",
      "  if (done()) return;",
      "}",
    ),
  );
});

test("keeps a same-line comment with the guard and a leading comment with the next statement", () => {
  const source = lines(
    "function f(a) {",
    "  if (!a) return; // nothing to do",
    "  // a is present from here on",
    "  use(a);",
    "}",
  );

  assert.equal(
    fix(source),
    lines(
      "function f(a) {",
      "  if (!a) return; // nothing to do",
      "",
      "  // a is present from here on",
      "  use(a);",
      "}",
    ),
  );
});

test("checks guards inside switch cases", () => {
  const source = lines(
    "function f(kind, a) {",
    "  switch (kind) {",
    "    case 1:",
    "      if (!a) break;",
    "      use(a);",
    "  }",
    "}",
  );

  assert.match(fix(source), /if \(!a\) break;\n\n {6}use\(a\);/);
});

test("ignores an if that does not exit and an if with an else", () => {
  const source = lines(
    "function f(a) {",
    "  if (a) {",
    "    use(a);",
    "  }",
    "  if (!a) throw new Error();",
    "  else use(a);",
    "  use(a);",
    "}",
  );

  assert.equal(fix(source), source);
});

test("inserts one blank line between a guard and a following return", () => {
  const source = lines("function f(a) {", "  if (!a) return 0;", "  return a;", "}");
  const expected = lines("function f(a) {", "  if (!a) return 0;", "", "  return a;", "}");

  assert.equal(fix(source), expected);
  assert.equal(fix(expected), expected);
});

test("separates a run of assertions from the next step", () => {
  const source = lines(
    'import assert from "node:assert/strict";',
    "const first = run();",
    "assert.equal(first, 1);",
    "assert.ok(first);",
    "const second = run();",
    "await assert.rejects(() => fail());",
  );

  assert.equal(
    fix(source),
    lines(
      'import assert from "node:assert/strict";',
      "const first = run();",
      "assert.equal(first, 1);",
      "assert.ok(first);",
      "",
      "const second = run();",
      "await assert.rejects(() => fail());",
    ),
  );
});

test("inserts one blank line between assertions and a following return", () => {
  const source = lines('import assert from "node:assert";', "function f(a) {", "  assert.ok(a);", "  return a;", "}");
  const expected = lines(
    'import assert from "node:assert";',
    "function f(a) {",
    "  assert.ok(a);",
    "",
    "  return a;",
    "}",
  );

  assert.equal(fix(source), expected);
  assert.equal(fix(expected), expected);
});

test("matches assertions by their node:assert binding, not by name", () => {
  const unrelated = lines("const assert = { ok() {} };", "assert.ok(true);", "next();");
  const renamed = lines('import check from "node:assert";', "check(value);", "next();");

  assert.equal(fix(unrelated), unrelated);
  assert.equal(fix(renamed), lines('import check from "node:assert";', "check(value);", "", "next();"));
});

test("keeps blank lines the author chose", () => {
  const source = lines("function f(a) {", "  const b = a + 1;", "", "  use(b);", "  use(a);", "}");

  assert.equal(fix(source), source);
});
