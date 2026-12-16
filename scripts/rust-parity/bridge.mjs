#!/usr/bin/env node
// Synthetic stdio peers. No desktop access or code evaluation.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { skyTools } from "./sky.mjs";

const sky = process.argv[2] === "mcp";
const tools = sky
  ? skyTools
  : ["js", "js_reset", "js_add_node_module_dir"].map((name) => ({ name, inputSchema: { type: "object" } }));

let calls = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;

  let result;
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    };
  } else if (method === "ping") {
    result = {};
  } else if (method === "tools/list") {
    result = { tools };
  } else if (method === "tools/call" && tools.some((tool) => tool.name === params.name)) {
    if (process.env.PARITY_CALLS) appendFileSync(process.env.PARITY_CALLS, params.name + "\n");
    if (params.name === "js_reset") calls = 0;
    const structuredContent = sky ? { request: params.arguments } : { calls: params.name === "js" ? ++calls : calls };
    result = { content: [{ type: "text", text: sky ? "fixture devices" : String(calls) }], structuredContent };
  } else {
    throw new Error("Unexpected bridge call");
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
