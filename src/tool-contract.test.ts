import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import type { JSONSchema } from "zod/v4/core";
import {
  CANONICAL_TOOL_NAMES,
  TOOL_CONTRACT_HASH,
  TOOL_SCHEMAS,
  canonicalToolContract,
  parseToolArguments,
} from "./tool-contract.js";

test("internal tool contract has fixed names and deterministic lowercase hash", () => {
  assert.deepEqual(CANONICAL_TOOL_NAMES, [
    "open_workspace",
    "workspace_status",
    "close_workspace",
    "read_file",
    "multi_read",
    "write_file",
    "edit_file",
    "grep_files",
    "find_files",
    "list_directory",
    "run_shell",
    "terminal_start",
    "terminal_read",
    "terminal_write",
    "terminal_resize",
    "terminal_status",
    "terminal_close",
    "show_changes",
  ]);
  assert.match(TOOL_CONTRACT_HASH, /^sha256:[0-9a-f]{64}$/);
  assert.equal(TOOL_CONTRACT_HASH, `sha256:${createHash("sha256").update(canonicalToolContract()).digest("hex")}`);
  assert.equal(parseToolArguments("open_workspace", { path: "/tmp", create: true, fresh: true }).fresh, true);
  assert.equal(parseToolArguments("workspace_status", { workspaceId: "w" }).workspaceId, "w");
  assert.equal(
    parseToolArguments("terminal_resize", { workspaceId: "w", terminalId: "t", cols: 120, rows: 40 }).cols,
    120,
  );
  assert.throws(() => parseToolArguments("show_changes", { workspaceId: "x", since: "bad" }));
  assert.equal(Object.keys(TOOL_SCHEMAS).length, CANONICAL_TOOL_NAMES.length);
});

// Compare public Zod JSON Schema, never private internals, to the independently versioned wire description.
type Schema = JSONSchema.JSONSchema;

// These validation bounds predate the hash format. Pin them here so a change cannot
// silently retain the old hash. New bounds must be represented in the contract.
const legacyBounds: Record<string, Record<string, number>> = {
  "multi_read.reads": { minItems: 1, maxItems: 20 },
  "multi_read.maxBytesPerFile": { maximum: 2_000_000 },
  "multi_read.maxTotalBytes": { maximum: 10_000_000 },
  "terminal_start.command": { minLength: 1 },
  "terminal_write.keys": { maxItems: 32 },
};

function contractFields(schema: Schema, path: string): string[] {
  assert.equal(schema.type, "object");
  assert.ok(schema.properties);

  return Object.entries(schema.properties).map(([name, field]) => {
    assert.ok(typeof field === "object");

    const optional = schema.required?.includes(name) ? "" : "?";

    return `${name}${optional}:${contractType(field, `${path}.${name}`)}`;
  });
}

function contractType({ description: _description, type, ...field }: Schema, path: string): string {
  const bounds = legacyBounds[path] ?? {};
  if (field.enum) {
    assert.equal(type, "string");
    assert.deepEqual(field, { enum: field.enum }, path);

    return field.enum.join("|");
  }

  switch (type) {
    case "string":
    case "boolean":
      assert.deepEqual(field, bounds, path);

      return type;
    case "integer":
      if (field.exclusiveMinimum === 0) {
        assert.deepEqual(field, { exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER, ...bounds }, path);

        return "positive-int";
      }

      assert.deepEqual(field, { minimum: field.minimum, maximum: field.maximum }, path);

      return `int${field.minimum}-${field.maximum}`;
    case "number":
      assert.deepEqual(field, { exclusiveMinimum: 0, maximum: field.maximum }, path);

      return `positive-number<=${field.maximum}`;
    case "array":
      assert.ok(typeof field.items === "object" && !Array.isArray(field.items));
      assert.deepEqual(field, { items: field.items, ...bounds }, path);

      if (field.items.type === "string") return `${contractType(field.items, path + "[]")}[]`;

      return `array<{${contractFields(field.items, path).join(",")}}>`;
    default:
      assert.fail(`Unrepresented contract type ${type}`);
  }
}

test("the hashed description covers every input field, including nested array items", () => {
  const expected = CANONICAL_TOOL_NAMES.map((name) => ({
    name,
    fields: contractFields(TOOL_SCHEMAS[name].toJSONSchema({ io: "input" }), name),
  }));
  assert.deepEqual(JSON.parse(canonicalToolContract()), expected);
});
