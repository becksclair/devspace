import assert from "node:assert/strict";
import test from "node:test";
import { workspaceActivityLabel, workspaceActivityDetail } from "./workspace-activity.js";
import { CANONICAL_TOOL_NAMES } from "./tool-contract.js";
import type { ToolResponse } from "./pi-tools.js";

test("workspace-activity covers all canonical tool names", () => {
  for (const name of CANONICAL_TOOL_NAMES) {
    const label = workspaceActivityLabel(name, {});
    assert.strictEqual(typeof label, "string");
    assert.ok(label.length > 0, `label for ${name} must be non-empty`);
  }
});

test("workspace-activity label handles args", () => {
  assert.ok(workspaceActivityLabel("read_file", { path: "/a/b" }).includes("/a/b"));
  assert.ok(workspaceActivityLabel("run_shell", { command: "echo hi" }).includes("echo hi"));
  assert.ok(workspaceActivityLabel("multi_read", {}).includes("batch"));
});

test("workspace-activity detail handles error results", () => {
  const errorResult: ToolResponse = { isError: true, content: [{ type: "text", text: "bad" }], details: undefined };
  assert.strictEqual(workspaceActivityDetail("read_file", errorResult), "failed");
});

test("workspace-activity detail handles all tool names", () => {
  const result: ToolResponse = {
    isError: false,
    content: [{ type: "text", text: "ok" }],
    structuredContent: {},
    details: undefined,
  };
  for (const name of CANONICAL_TOOL_NAMES) {
    const detail = workspaceActivityDetail(name, result);
    assert.strictEqual(typeof detail, "string", `detail for ${name} must be string`);
  }
});
