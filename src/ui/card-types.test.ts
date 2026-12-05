import assert from "node:assert/strict";
import test from "node:test";
import { isExpandableCard, isTerminalTool, isToolName, machineDisplayName, type ToolResultCard } from "./card-types.js";
import { CANONICAL_TOOL_NAMES } from "../tool-contract.js";

test("machineDisplayName returns the configured display name", () => {
  const card = {
    tool: "read_file",
    machine: { id: "orion", displayName: "Orion" },
  } satisfies ToolResultCard;

  assert.equal(machineDisplayName(card), "Orion");
});

test("terminal tools are recognized and expandable", () => {
  assert.equal(isToolName("terminal_read"), true);
  assert.equal(isTerminalTool("terminal_read"), true);
  assert.equal(isTerminalTool("run_shell"), false);
  assert.equal(isExpandableCard({ tool: "terminal_read", terminalOutput: "hello" }), true);
});

test("machineDisplayName preserves standalone cards without a machine", () => {
  assert.equal(machineDisplayName({ tool: "read_file" } as ToolResultCard), undefined);
  assert.equal(
    machineDisplayName({ tool: "read_file", machine: { id: "orion", displayName: "  " } } as ToolResultCard),
    undefined,
  );
});

test("every canonical tool name is a known card tool", () => {
  for (const name of CANONICAL_TOOL_NAMES) assert.equal(isToolName(name), true, name);
});

test("isToolName rejects unknown strings and Object.prototype keys", () => {
  assert.equal(isToolName("unknown_tool"), false);
  assert.equal(isToolName("toString"), false);
  assert.equal(isToolName("constructor"), false);
  assert.equal(isToolName("__proto__"), false);
  assert.equal(isToolName(null), false);
});
