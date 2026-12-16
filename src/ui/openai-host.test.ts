import assert from "node:assert/strict";
import {
  getOpenAiHost,
  hasOpenAiResultUpdate,
  openAiSafeAreaInsets,
  openAiTheme,
  toolResultFromOpenAiGlobals,
} from "./openai-host.js";
import { cardFromToolResult, initialWidgetState, widgetReducer } from "./widget-state.js";

assert.equal(getOpenAiHost(), null);
assert.equal(hasOpenAiResultUpdate(undefined), false);
assert.equal(hasOpenAiResultUpdate({ theme: "dark" }), false);
assert.equal(hasOpenAiResultUpdate({ toolOutput: null }), true);
assert.equal(hasOpenAiResultUpdate({ toolResponseMetadata: { tool: "read" } }), true);

assert.equal(toolResultFromOpenAiGlobals(undefined), null);
assert.equal(toolResultFromOpenAiGlobals({ theme: "light", toolOutput: null, toolResponseMetadata: null }), null);

const result = toolResultFromOpenAiGlobals({
  toolOutput: { workspaceId: "ws-1", root: "/repo" },
  toolResponseMetadata: {
    tool: "open_workspace",
    card: { workspaceId: "ws-1", root: "/repo", summary: { agentsFiles: 1, skills: 2 } },
  },
});
assert.ok(result);

const card = cardFromToolResult(result);
assert.equal(card?.tool, "open_workspace");
assert.equal(card?.workspaceId, "ws-1");
assert.equal(card?.root, "/repo");

// ChatGPT Apps SDK envelope shape: toolResponseMetadata wraps the full MCP result under
// `mcp_tool_result` or `call_tool_result`, preserving `_meta`, `content`, and `isError`.
const wrappedResult = toolResultFromOpenAiGlobals({
  toolOutput: { result: "export const x = 1;" },
  toolResponseMetadata: {
    status: "completed",
    mcp_tool_result: {
      content: [{ type: "text", text: "export const x = 1;" }],
      structuredContent: { result: "export const x = 1;" },
      _meta: {
        tool: "read_file",
        card: {
          path: "src/index.ts",
          summary: { lines: 1 },
          payload: { content: [{ type: "text", text: "export const x = 1;" }] },
        },
      },
    },
  },
});
assert.ok(wrappedResult);

const wrappedCard = cardFromToolResult(wrappedResult);
assert.equal(wrappedCard?.tool, "read_file");
assert.equal(wrappedCard?.path, "src/index.ts");

const wrappedError = toolResultFromOpenAiGlobals({
  toolOutput: { result: "exit 3" },
  toolResponseMetadata: {
    call_tool_result: {
      isError: true,
      content: [{ type: "text", text: "fatal: simulated failure" }],
      structuredContent: { result: "fatal: simulated failure" },
      _meta: {
        tool: "run_shell",
        card: {
          summary: { command: "exit 3", lines: 1 },
          payload: { content: [{ type: "text", text: "fatal: simulated failure" }] },
        },
      },
    },
  },
});
assert.equal(wrappedError?.isError, true);
assert.equal(cardFromToolResult(wrappedError!)?.isError, true);

// An empty or unrecognised window.openai update must not clobber a card already rendered via MCP Apps.
const withCard = widgetReducer(initialWidgetState, { type: "toolResult", result: wrappedResult });
assert.equal(withCard.card?.tool, "read_file");

const afterEmptyOpenAi = widgetReducer(withCard, {
  type: "toolResult",
  result: { content: [], _meta: { status: "completed" } },
  preserveCardIfMissing: true,
});
assert.equal(afterEmptyOpenAi.card?.tool, "read_file");
assert.equal(afterEmptyOpenAi.errorMessage, null);

const errorResult = toolResultFromOpenAiGlobals({
  toolOutput: { result: "exit 3" },
  toolResponseMetadata: {
    tool: "run_shell",
    card: { isError: true, summary: { command: "exit 3" } },
  },
});
assert.equal(errorResult?.isError, true);

assert.equal(openAiTheme({ theme: "light" }), "light");
assert.equal(openAiTheme({ theme: "dark" }), "dark");
assert.equal(openAiTheme({}), undefined);

assert.deepEqual(openAiSafeAreaInsets({ safeArea: { insets: { top: 8, bottom: 12 } } }), {
  top: 8,
  right: 0,
  bottom: 12,
  left: 0,
});
assert.equal(openAiSafeAreaInsets({}), undefined);

console.log("openai-host tests passed");
