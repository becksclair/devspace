#!/usr/bin/env node
// A stand-in for both stdio programs the gateway starts: Sky CUA (`mcp`) and the JavaScript REPL.
// It touches nothing on this computer.
import { createInterface } from "node:readline";

const sky = process.argv[2] === "mcp";
const object = (properties = {}) => ({ type: "object", properties });
const tools = sky
  ? [
      { name: "status", description: "Report status", inputSchema: object(), annotations: { readOnlyHint: true } },
      {
        name: "phone_pointer",
        description: "Tap the phone",
        inputSchema: object({ device_id: { type: "string" }, operation: { type: "string" }, x: { type: "number" } }),
      },
      {
        name: "list_resources",
        description: "List what a surface holds",
        inputSchema: {
          ...object({
            surface: { type: "string", enum: ["phone", "browser"] },
            resource: { type: "string" },
            limit: { type: "integer", minimum: 1 },
            urls: { type: "array", items: { type: "string" } },
            full: { type: "boolean" },
            point: object({ x: { type: "number" } }),
          }),
          required: ["surface", "resource"],
        },
      },
    ]
  : ["js", "js_reset", "js_add_node_module_dir"].map((name) => ({ name, inputSchema: object() }));

const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
let calls = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/cancelled") console.error(`bridge cancelled ${params.requestId}`);
  if (id === undefined) continue;

  if (method === "initialize") {
    const { protocolVersion } = params;
    reply(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  } else if (method === "tools/list") {
    reply(id, { tools });
  } else if (method === "tools/call") {
    if (params.arguments?.code === "wait") {
      console.error(`bridge waiting ${id}`);
      continue;
    }

    const structuredContent = {
      calls: ++calls,
      pid: process.pid,
      name: params.name,
      arguments: params.arguments,
      environment: Object.keys(process.env),
    };
    reply(id, { content: [{ type: "text", text: "done" }], structuredContent });
  } else {
    reply(id, {});
  }
}
