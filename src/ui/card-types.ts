import type { App } from "@modelcontextprotocol/ext-apps";
import type { ToolName as CanonicalToolName } from "../tool-contract.js";

type ShortToolName = "read" | "write" | "edit" | "grep" | "glob" | "ls" | "bash";

export type ToolName = CanonicalToolName | ShortToolName;

export type HostContext = NonNullable<ReturnType<App["getHostContext"]>>;

export interface ToolResultCard {
  tool: ToolName;
  /** The tool result's `isError`; set by the widget from the result, not sent in the card. */
  isError?: boolean;
  machine?: {
    id?: string;
    displayName?: string;
  };
  workspaceId?: string;
  path?: string;
  root?: string;
  canonicalRoot?: string;
  capabilities?: Record<string, unknown>;
  worktree?: Record<string, unknown>;
  terminal?: Record<string, unknown>;
  terminals?: Array<Record<string, unknown>>;
  terminalOutput?: string;
  truncated?: boolean;
  status?: string;
  summary?: Record<string, unknown>;
  files?: Array<{
    path?: string;
    previousPath?: string;
    type?: string;
    additions?: number;
    removals?: number;
  }>;
  payload?: ToolPayload;
  agentsFiles?: Array<{
    path?: string;
    content?: string;
  }>;
  availableAgentsFiles?: Array<{
    path?: string;
  }>;
  skills?: Array<{
    name?: string;
    description?: string;
    path?: string;
  }>;
  skillDiagnostics?: unknown[];
  instruction?: string;
}

/** Returns the configured machine name when it is present and displayable. */
export function machineDisplayName(card: { machine?: ToolResultCard["machine"] }): string | undefined {
  const displayName = card.machine?.displayName?.trim();

  return displayName || undefined;
}

export interface ToolContent {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface ToolPayload {
  content?: ToolContent[];
  diff?: string;
  patch?: string;
}

const KNOWN_TOOL_NAMES: Record<ToolName, true> = {
  open_workspace: true,
  workspace_status: true,
  close_workspace: true,
  read_file: true,
  multi_read: true,
  write_file: true,
  edit_file: true,
  grep_files: true,
  find_files: true,
  list_directory: true,
  run_shell: true,
  terminal_start: true,
  terminal_read: true,
  terminal_write: true,
  terminal_resize: true,
  terminal_status: true,
  terminal_close: true,
  show_changes: true,
  read: true,
  write: true,
  edit: true,
  grep: true,
  glob: true,
  ls: true,
  bash: true,
};

export function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && Object.hasOwn(KNOWN_TOOL_NAMES, value);
}

export function isReadTool(tool: ToolName): boolean {
  return tool === "read_file" || tool === "read";
}

export function isWriteTool(tool: ToolName): boolean {
  return tool === "write_file" || tool === "write";
}

export function isEditTool(tool: ToolName): boolean {
  return tool === "edit_file" || tool === "edit";
}

export function isSearchTool(tool: ToolName): boolean {
  return tool === "grep_files" || tool === "find_files" || tool === "grep" || tool === "glob";
}

export function isTerminalTool(tool: ToolName): boolean {
  return tool.startsWith("terminal_");
}

export function isShellTool(tool: ToolName): boolean {
  return tool === "run_shell" || tool === "bash" || isTerminalTool(tool);
}

export function isReviewTool(tool: ToolName): boolean {
  return tool === "show_changes";
}

export function isToolResultCard(value: unknown): value is Omit<ToolResultCard, "tool"> {
  return Boolean(value && typeof value === "object");
}

export function payloadText(payload: ToolPayload | undefined): string {
  return (
    payload?.content
      ?.map((item) => {
        if (item.type === "text") return item.text ?? "";

        return `[${item.mimeType ?? "image"} image payload]`;
      })
      .filter(Boolean)
      .join("\n\n") ?? ""
  );
}

export function summaryNumber(summary: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = summary?.[key];

  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function isExpandableCard(card: ToolResultCard): boolean {
  // A failed call expands to its error message, whatever the tool.
  if (card.isError) return true;

  if (card.tool === "open_workspace") {
    return (
      Number(card.summary?.agentsFiles ?? 0) > 0 ||
      Number(card.summary?.skills ?? 0) > 0 ||
      Number(card.summary?.skillDiagnostics ?? 0) > 0 ||
      Boolean(card.agentsFiles?.length) ||
      Boolean(card.availableAgentsFiles?.length) ||
      Boolean(card.skills?.length) ||
      Boolean(card.skillDiagnostics?.length)
    );
  }

  if (isReviewTool(card.tool)) return Boolean(card.files?.length || card.payload?.patch);
  if (isTerminalTool(card.tool)) return Boolean(card.terminalOutput || card.terminals?.length || card.terminal);

  return Boolean(card.payload);
}
