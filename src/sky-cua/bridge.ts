import { existsSync } from "node:fs";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client } from "@modelcontextprotocol/client";
import * as z from "zod/v4";
import type { SkyCuaConfig } from "../config.js";
import { jsonSchemaToZod, normalizeAnnotations } from "../mcp-bridge-utils.js";
import { bridgeChildEnvironment } from "../shell-environment.js";

export interface SkyToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: z.ZodTypeAny;
  outputSchema?: z.ZodTypeAny;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export interface SkyBridge {
  tools: SkyToolDef[];
  rawTools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    outputSchema?: unknown;
    annotations?: unknown;
  }>;
  healthy: boolean;
  error?: string;
  close(): Promise<void>;
  callTool(
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{ content: unknown[]; structuredContent?: unknown; isError?: boolean }>;
}

export function skyBridgeEnvironment(
  baseEnvironment: NodeJS.ProcessEnv,
  secretNames: string[],
  platform = process.platform,
): Record<string, string> {
  const env = bridgeChildEnvironment(baseEnvironment, secretNames);
  // Linux system services can lack XDG_RUNTIME_DIR. Elsewhere Sky CUA resolves
  // its own service and browser sockets from the native environment.
  if (platform !== "linux") return env;

  if (!env.XDG_RUNTIME_DIR) {
    try {
      env.XDG_RUNTIME_DIR = `/run/user/${process.getuid?.() ?? 1000}`;
    } catch {
      env.XDG_RUNTIME_DIR = "/run/user/1000";
    }
  }
  if (!env.SKY_CUA_SERVICE_SOCKET_PATH) {
    env.SKY_CUA_SERVICE_SOCKET_PATH = `${env.XDG_RUNTIME_DIR}/sky-cua/service.sock`;
  }

  return env;
}

export async function createSkyBridge(config: SkyCuaConfig, secretNames: string[]): Promise<SkyBridge> {
  const binPath = config.binPath;
  if (!existsSync(binPath)) {
    return {
      tools: [],
      rawTools: [],
      healthy: false,
      error: `sky-cua binary not found at ${binPath} (projectRoot ${config.projectRoot})`,
      async close() {},
      async callTool() {
        return { content: [{ type: "text", text: `sky-cua binary not found at ${binPath}` }], isError: true };
      },
    };
  }

  const transport = new StdioClientTransport({
    command: binPath,
    args: ["mcp"],
    env: skyBridgeEnvironment(process.env, secretNames),
    stderr: "inherit",
  });

  const client = new Client({ name: "devspace-sky-cua-bridge", version: "1.0.0" }, { capabilities: {} });

  try {
    await client.connect(transport);
  } catch (e) {
    return {
      tools: [],
      rawTools: [],
      healthy: false,
      error: `failed to connect to sky-cua mcp: ${e instanceof Error ? e.message : String(e)}`,
      async close() {
        try {
          await client.close();
        } catch {}
      },
      async callTool() {
        const msg = e instanceof Error ? e.message : String(e);

        return { content: [{ type: "text", text: `sky-cua mcp connect failed: ${msg}` }], isError: true };
      },
    };
  }

  let rawTools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    outputSchema?: unknown;
    annotations?: unknown;
  }> = [];
  try {
    const res = await client.listTools();
    rawTools = (res.tools ?? []) as typeof rawTools;
  } catch (e) {
    await client.close().catch(() => undefined);

    return {
      tools: [],
      rawTools: [],
      healthy: false,
      error: `sky-cua listTools failed: ${e instanceof Error ? e.message : String(e)}`,
      async close() {},
      async callTool() {
        return { content: [{ type: "text", text: `sky-cua unavailable` }], isError: true };
      },
    };
  }

  const tools: SkyToolDef[] = rawTools.map((t) => {
    const inputSchema = t.inputSchema ? jsonSchemaToZod(t.inputSchema) : z.looseObject({}).passthrough();
    const outputSchema = t.outputSchema ? jsonSchemaToZod(t.outputSchema) : undefined;

    return {
      name: t.name,
      title: (t as { title?: string }).title,
      description: t.description,
      inputSchema: inputSchema as z.ZodTypeAny,
      outputSchema: outputSchema as z.ZodTypeAny | undefined,
      annotations: normalizeAnnotations(t.annotations),
    };
  });

  return {
    tools,
    rawTools,
    healthy: true,
    async close() {
      try {
        await client.close();
      } catch {}
    },
    async callTool(name, args, signal) {
      try {
        const res = await client.callTool({ name, arguments: args as Record<string, unknown> }, { signal });
        // normalize SDK result shape
        const content = (res as { content?: unknown[] }).content ?? [];
        const structuredContent = (res as { structuredContent?: unknown }).structuredContent;
        const isError = (res as { isError?: boolean }).isError;

        return { content: content as unknown[], structuredContent, isError };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);

        // surface SKY_CUA error codes transparently
        return { content: [{ type: "text", text: msg }], isError: true };
      }
    },
  };
}
