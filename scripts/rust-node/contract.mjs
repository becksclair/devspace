import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { CANONICAL_TOOL_NAMES, TOOL_CONTRACT_HASH, TOOL_SCHEMAS } from "../../src/tool-contract.ts";

// Keep Cargo builds independent of Node. CI checks the snapshot against Zod.
const file = new URL("../../crates/devspace-executor/contract.json", import.meta.url);
const schemas = Object.fromEntries(
  CANONICAL_TOOL_NAMES.map((name) => [name, TOOL_SCHEMAS[name].toJSONSchema({ io: "input" })]),
);
const snapshot = { hash: TOOL_CONTRACT_HASH, names: CANONICAL_TOOL_NAMES, schemas };
const serialized = JSON.stringify(
  snapshot,
  (key, value) => (["description", "$schema"].includes(key) ? undefined : value),
  2,
);
if (process.argv.includes("--write")) {
  writeFileSync(file, serialized + "\n");
} else {
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), JSON.parse(serialized));
}
