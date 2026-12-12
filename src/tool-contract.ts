import { createHash } from "node:crypto";
import * as z from "zod/v4";

/** Internal names are deliberately independent of the public short/legacy names. */
export const CANONICAL_TOOL_NAMES = [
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
] as const;
export type ToolName = (typeof CANONICAL_TOOL_NAMES)[number];

const workspaceId = z.string().describe("Workspace identifier returned by open_workspace.");

export const TOOL_SCHEMAS = {
  open_workspace: z.object({
    path: z
      .string()
      .describe(
        "Absolute path, or a leading-tilde home path such as ~/project, to a local project directory inside an allowed root.",
      ),
    mode: z
      .enum(["checkout", "worktree", "isolated"])
      .optional()
      .describe(
        "Defaults to checkout. Use worktree to require a managed Git worktree. Use isolated to create a writable worktree or independent clone automatically.",
      ),
    baseRef: z
      .string()
      .optional()
      .describe('Git ref to base a worktree on. Only used with mode="worktree". Defaults to HEAD.'),
    create: z
      .boolean()
      .optional()
      .describe("Defaults to false. Set true only when the requested checkout directory should be created explicitly."),
    fresh: z
      .boolean()
      .optional()
      .describe(
        "Checkout mode only. Set true to force a separate workspace session and review baseline instead of reusing an active checkout.",
      ),
  }),
  workspace_status: z.object({
    workspaceId,
  }),
  close_workspace: z.object({ workspaceId }),
  read_file: z.object({
    workspaceId,
    path: z.string(),
    offset: z.number().int().positive().optional().describe("1-indexed line number to start reading from."),
    limit: z.number().int().positive().optional().describe("Maximum number of lines to read."),
  }),
  multi_read: z.object({
    workspaceId,
    reads: z
      .array(
        z.object({
          path: z.string().describe("File path to read, relative to the workspace root."),
          offset: z.number().int().positive().optional().describe("1-indexed line number to start reading from."),
          limit: z.number().int().positive().optional().describe("Maximum number of lines to read."),
        }),
      )
      .min(1)
      .max(20)
      .describe("Files to read (1-20). Each supports offset/limit."),
    maxBytesPerFile: z
      .number()
      .int()
      .positive()
      .max(2_000_000)
      .optional()
      .describe("Max bytes per file before truncation (default 256000)."),
    maxTotalBytes: z
      .number()
      .int()
      .positive()
      .max(10_000_000)
      .optional()
      .describe("Max total bytes across all files (default 1000000)."),
  }),
  write_file: z.object({
    workspaceId,
    path: z.string().describe("File path to write, relative to the workspace root."),
    content: z.string().describe("Complete new file content."),
  }),
  edit_file: z.object({
    workspaceId,
    path: z.string().describe("File path to edit, relative to the workspace root."),
    edits: z.array(
      z.object({
        oldText: z.string().describe("Exact text to replace. Must match uniquely in the original file."),
        newText: z.string().describe("Replacement text."),
      }),
    ),
  }),
  grep_files: z.object({
    workspaceId,
    pattern: z.string().describe("Search pattern."),
    path: z.string().optional().describe("Optional path or glob scope relative to the workspace root."),
    include: z.string().optional().describe("Optional include glob."),
  }),
  find_files: z.object({
    workspaceId,
    pattern: z.string().describe("File glob pattern."),
    path: z.string().optional().describe("Optional path scope relative to the workspace root."),
  }),
  list_directory: z.object({
    workspaceId,
    path: z.string().describe("Directory path to list, relative to the workspace root."),
  }),
  run_shell: z.object({
    workspaceId,
    command: z.string().describe("Bash command to execute directly on the DevSpace host."),
    workingDirectory: z
      .string()
      .optional()
      .describe(
        "Starting directory relative to the workspace root. Defaults to the workspace root; it does not confine the command to that directory.",
      ),
    timeout: z.number().positive().max(300).optional().describe("Timeout in seconds. Defaults to 30, max 300."),
  }),
  terminal_start: z.object({
    workspaceId: z.string(),
    command: z.string().min(1),
    workingDirectory: z.string().optional(),
    cols: z.number().int().min(40).max(400).optional(),
    rows: z.number().int().min(10).max(200).optional(),
    shellMode: z.enum(["service", "login"]).optional(),
    retainOnWorkspaceClose: z.boolean().optional(),
  }),
  terminal_read: z.object({
    workspaceId: z.string(),
    terminalId: z.string(),
    mode: z.enum(["screen", "history"]).optional(),
    lines: z.number().int().min(1).max(2000).optional(),
  }),
  terminal_write: z.object({
    workspaceId: z.string(),
    terminalId: z.string(),
    text: z.string().optional(),
    keys: z.array(z.string()).max(32).optional(),
    submit: z.boolean().optional(),
  }),
  terminal_resize: z.object({
    workspaceId: z.string(),
    terminalId: z.string(),
    cols: z.number().int().min(40).max(400),
    rows: z.number().int().min(10).max(200),
  }),
  terminal_status: z.object({ workspaceId: z.string(), terminalId: z.string().optional() }),
  terminal_close: z.object({ workspaceId: z.string(), terminalId: z.string(), force: z.boolean().optional() }),
  show_changes: z.object({
    workspaceId,
    since: z
      .enum(["last_shown", "workspace_open"])
      .optional()
      .describe("Defaults to last_shown. Use workspace_open to compare against the initial open_workspace checkpoint."),
    markReviewed: z
      .boolean()
      .optional()
      .describe("Defaults to true. When true, advances the last shown checkpoint to the current workspace state."),
  }),
} as const satisfies Record<ToolName, z.ZodType>;

export type ToolArguments<N extends ToolName = ToolName> = z.infer<(typeof TOOL_SCHEMAS)[N]>;

// Stable derivation: this is a hand-maintained, ordered description of the wire contract.
// Do not hash Zod's private _def; it is not guaranteed stable across library releases.
const CONTRACT_DESCRIPTION = CANONICAL_TOOL_NAMES.map((name) => ({
  name,
  fields: {
    open_workspace: [
      "path:string",
      "mode?:checkout|worktree|isolated",
      "baseRef?:string",
      "create?:boolean",
      "fresh?:boolean",
    ],
    workspace_status: ["workspaceId:string"],
    close_workspace: ["workspaceId:string"],
    read_file: ["workspaceId:string", "path:string", "offset?:positive-int", "limit?:positive-int"],
    multi_read: [
      "workspaceId:string",
      "reads:array<{path:string,offset?:positive-int,limit?:positive-int}>",
      "maxBytesPerFile?:positive-int",
      "maxTotalBytes?:positive-int",
    ],
    write_file: ["workspaceId:string", "path:string", "content:string"],
    edit_file: ["workspaceId:string", "path:string", "edits:array<{oldText:string,newText:string}>"],
    grep_files: ["workspaceId:string", "pattern:string", "path?:string", "include?:string"],
    find_files: ["workspaceId:string", "pattern:string", "path?:string"],
    list_directory: ["workspaceId:string", "path:string"],
    run_shell: ["workspaceId:string", "command:string", "workingDirectory?:string", "timeout?:positive-number<=300"],
    terminal_start: [
      "workspaceId:string",
      "command:string",
      "workingDirectory?:string",
      "cols?:int40-400",
      "rows?:int10-200",
      "shellMode?:service|login",
      "retainOnWorkspaceClose?:boolean",
    ],
    terminal_read: ["workspaceId:string", "terminalId:string", "mode?:screen|history", "lines?:int1-2000"],
    terminal_write: ["workspaceId:string", "terminalId:string", "text?:string", "keys?:string[]", "submit?:boolean"],
    terminal_resize: ["workspaceId:string", "terminalId:string", "cols:int40-400", "rows:int10-200"],
    terminal_status: ["workspaceId:string", "terminalId?:string"],
    terminal_close: ["workspaceId:string", "terminalId:string", "force?:boolean"],
    show_changes: ["workspaceId:string", "since?:last_shown|workspace_open", "markReviewed?:boolean"],
  }[name],
}));
export function canonicalToolContract(): string {
  return JSON.stringify(CONTRACT_DESCRIPTION);
}
export const TOOL_CONTRACT_HASH = `sha256:${createHash("sha256").update(canonicalToolContract(), "utf8").digest("hex")}`;

export function parseToolArguments<N extends ToolName>(name: N, value: unknown): ToolArguments<N> {
  return TOOL_SCHEMAS[name].parse(value) as ToolArguments<N>;
}
