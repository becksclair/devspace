import { useCallback, useEffect, useReducer } from "react";
import { flushSync } from "react-dom";
import { useApp, type App } from "@modelcontextprotocol/ext-apps/react";
import {
  getOpenAiHost,
  hasOpenAiResultUpdate,
  subscribeOpenAiGlobals,
  toolResultFromOpenAiGlobals,
  type OpenAiHost,
} from "./openai-host.js";
import { useActivityFeed } from "./use-activity-feed.js";
import { useHostContext } from "./use-host-context.js";
import { initialWidgetState, widgetReducer, type WidgetAction } from "./widget-state.js";
import { WidgetErrorBoundary, WorkspaceView } from "./workspace-view.js";

const APP_INFO = { name: "devspace-tool-cards", version: "0.4.0" };

/** Connects to the host (MCP Apps or window.openai), holds widget state, and renders the card. */
export function WorkspaceApp() {
  const [state, dispatch] = useReducer(widgetReducer, initialWidgetState);
  const openai = getOpenAiHost();

  // Handlers must be registered before connect() so the first tool result is not missed.
  // useApp calls onAppCreated once, and `dispatch` is stable.
  const onAppCreated = useCallback((created: App) => registerHandlers(created, dispatch), []);
  const { app, isConnected, error } = useApp({ appInfo: APP_INFO, capabilities: {}, onAppCreated });

  useOpenAiToolResults(openai, dispatch);

  const { themeType } = useHostContext(app, openai);
  const feed = useActivityFeed(app, state.card, state.cardVersion, !state.tornDown, openai);

  return (
    <WidgetErrorBoundary resetKey={state.cardVersion}>
      <WorkspaceView
        connected={isConnected || Boolean(openai)}
        connectionError={openai ? null : error ? error.message : null}
        state={state}
        feed={feed}
        themeType={themeType}
        onToggleExpanded={() => dispatch({ type: "toggleExpanded" })}
        onShowAllReviewFiles={() => dispatch({ type: "showAllReviewFiles" })}
        onToggleActivityExpanded={() => dispatch({ type: "toggleActivityExpanded" })}
      />
    </WidgetErrorBoundary>
  );
}

function useOpenAiToolResults(openai: OpenAiHost | null, dispatch: (action: WidgetAction) => void): void {
  useEffect(() => {
    if (!openai) return;

    const initial = toolResultFromOpenAiGlobals(openai);
    if (initial) dispatch({ type: "toolResult", result: initial, preserveCardIfMissing: true });

    return subscribeOpenAiGlobals((globals) => {
      if (!hasOpenAiResultUpdate(globals)) return;

      const updated = toolResultFromOpenAiGlobals({
        toolOutput: "toolOutput" in globals ? globals.toolOutput : openai.toolOutput,
        toolResponseMetadata:
          "toolResponseMetadata" in globals ? globals.toolResponseMetadata : openai.toolResponseMetadata,
      });
      if (updated) dispatch({ type: "toolResult", result: updated, preserveCardIfMissing: true });
    });
  }, [openai, dispatch]);
}

function registerHandlers(app: App, dispatch: (action: WidgetAction) => void): void {
  app.addEventListener("toolresult", (result) => dispatch({ type: "toolResult", result }));
  // Teardown is a request with a result, so it has no addEventListener form. Committing it
  // synchronously runs the poller's cleanup, which cancels an in-flight poll before the response.
  app.onteardown = () => {
    flushSync(() => dispatch({ type: "teardown" }));

    return {};
  };
}
