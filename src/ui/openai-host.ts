// Helpers for the `window.openai` host dialect (ChatGPT Skybridge and @heliasar/mcp-kit/dev-host
// `?dialect=openai`). Kept free of DOM globals at import time so Node unit tests can import it.

import type { CallToolResult } from "@modelcontextprotocol/client";

export interface OpenAiSafeArea {
  insets?: {
    top?: number;
    right?: number;
    bottom?: number;
    left?: number;
  };
}

export interface OpenAiGlobals {
  theme?: "light" | "dark";
  toolInput?: Record<string, unknown>;
  toolOutput?: Record<string, unknown> | null;
  toolResponseMetadata?: Record<string, unknown> | null;
  safeArea?: OpenAiSafeArea;
  displayMode?: string;
}

export interface OpenAiHost extends OpenAiGlobals {
  callTool?: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  notifyIntrinsicHeight?: (height: number) => Promise<unknown> | void;
}

export const OPENAI_SET_GLOBALS_EVENT = "openai:set_globals";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function getOpenAiHost(): OpenAiHost | null {
  if (typeof window === "undefined") return null;

  const candidate = (window as Window & { openai?: unknown }).openai;

  return candidate && typeof candidate === "object" ? (candidate as OpenAiHost) : null;
}

export function hasOpenAiResultUpdate(globals: Partial<OpenAiGlobals> | undefined): boolean {
  if (!globals) return false;

  return "toolOutput" in globals || "toolResponseMetadata" in globals;
}

/**
 * Converts `window.openai` tool globals into the MCP `CallToolResult` shape consumed by
 * `cardFromToolResult`. Supports both ChatGPT's wrapped `mcp_tool_result`/`call_tool_result`
 * envelope and the flat `_meta` shape used by `@heliasar/mcp-kit/dev-host`. Returns null when
 * neither `toolOutput` nor `toolResponseMetadata` holds an object yet.
 */
export function toolResultFromOpenAiGlobals(globals: Partial<OpenAiGlobals> | undefined): CallToolResult | null {
  if (!globals) return null;

  const topStructured = asRecord(globals.toolOutput);
  const topMeta = asRecord(globals.toolResponseMetadata);
  if (!topStructured && !topMeta) return null;

  const envelope = asRecord(topMeta?.mcp_tool_result) ?? asRecord(topMeta?.call_tool_result);
  if (envelope) {
    const content = Array.isArray(envelope.content) ? (envelope.content as CallToolResult["content"]) : [];
    const structuredContent = asRecord(envelope.structuredContent) ?? topStructured;
    const meta = asRecord(envelope._meta);
    const isError = envelope.isError === true || meta?.isError === true || asRecord(meta?.card)?.isError === true;

    return {
      content,
      ...(structuredContent ? { structuredContent } : {}),
      ...(meta ? { _meta: meta } : {}),
      ...(isError ? { isError: true } : {}),
    };
  }

  const isError = topMeta?.isError === true || asRecord(topMeta?.card)?.isError === true;

  return {
    content: [],
    ...(topStructured ? { structuredContent: topStructured } : {}),
    ...(topMeta ? { _meta: topMeta } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

export function openAiTheme(globals: Partial<OpenAiGlobals> | undefined): "light" | "dark" | undefined {
  return globals?.theme === "light" || globals?.theme === "dark" ? globals.theme : undefined;
}

export function openAiSafeAreaInsets(
  globals: Partial<OpenAiGlobals> | undefined,
): { top: number; right: number; bottom: number; left: number } | undefined {
  const insets = globals?.safeArea?.insets;
  if (!insets) return undefined;

  return {
    top: typeof insets.top === "number" ? insets.top : 0,
    right: typeof insets.right === "number" ? insets.right : 0,
    bottom: typeof insets.bottom === "number" ? insets.bottom : 0,
    left: typeof insets.left === "number" ? insets.left : 0,
  };
}

export function subscribeOpenAiGlobals(onGlobals: (globals: Partial<OpenAiGlobals>) => void): () => void {
  if (typeof window === "undefined") return () => undefined;

  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ globals?: unknown }>).detail;
    const globals = asRecord(detail?.globals);
    if (globals) onGlobals(globals as Partial<OpenAiGlobals>);
  };
  window.addEventListener(OPENAI_SET_GLOBALS_EVENT, listener);

  return () => window.removeEventListener(OPENAI_SET_GLOBALS_EVENT, listener);
}
