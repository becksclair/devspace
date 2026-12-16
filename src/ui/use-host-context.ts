import { useEffect, useState } from "react";
import { useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import type { HostContext } from "./card-types.js";
import { openAiSafeAreaInsets, openAiTheme, subscribeOpenAiGlobals, type OpenAiHost } from "./openai-host.js";
import type { ThemeType } from "./payload-fallback.js";

function systemTheme(): ThemeType {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }

  return "dark";
}

/**
 * Tracks the host context across MCP Apps and window.openai dialects and applies it to the
 * document: theme (`data-theme` on `<html>`), MCP Apps style variables/fonts, and safe-area insets
 * as body padding.
 */
export function useHostContext(
  app: App | null,
  openai: OpenAiHost | null = null,
): { hostContext: HostContext | undefined; themeType: ThemeType } {
  const [hostContext, setHostContext] = useState<HostContext | undefined>(undefined);
  const [openaiThemeState, setOpenaiThemeState] = useState<ThemeType | undefined>(() =>
    openAiTheme(openai ?? undefined),
  );
  const [openaiInsets, setOpenaiInsets] = useState(() => openAiSafeAreaInsets(openai ?? undefined));

  // In MCP Apps mode, apply host-provided CSS variables and fonts. In window.openai mode, avoid
  // locking in initial-only MCP Apps inline CSS variables so live openai:set_globals theme updates
  // take effect cleanly via `:root[data-theme]`.
  useHostStyles(openai ? null : app, openai ? undefined : app?.getHostContext());

  useEffect(() => {
    if (!app) return;

    // oxlint-disable-next-line react/set-state-in-effect -- the host context lives in the App, an external system
    setHostContext(app.getHostContext());
    const onChange = (changed: Partial<HostContext>) => {
      setHostContext((previous) => ({ ...previous, ...changed }) as HostContext);
    };
    app.addEventListener("hostcontextchanged", onChange);

    return () => app.removeEventListener("hostcontextchanged", onChange);
  }, [app]);

  useEffect(() => {
    if (!openai) return;

    return subscribeOpenAiGlobals((globals) => {
      const nextTheme = openAiTheme(globals);
      if (nextTheme) setOpenaiThemeState(nextTheme);

      const nextInsets = openAiSafeAreaInsets(globals);
      if (nextInsets) setOpenaiInsets(nextInsets);
    });
  }, [openai]);

  const themeType: ThemeType =
    (openai ? openaiThemeState : undefined) ??
    (hostContext?.theme === "light" || hostContext?.theme === "dark" ? hostContext.theme : undefined) ??
    systemTheme();

  useEffect(() => {
    document.documentElement.dataset.theme = themeType;
  }, [themeType]);

  const insets = (openai ? openaiInsets : undefined) ?? hostContext?.safeAreaInsets;
  useEffect(() => {
    if (!insets) return;

    document.body.style.padding = `${insets.top}px ${insets.right}px ${insets.bottom}px ${insets.left}px`;
    // oxlint-disable-next-line react/exhaustive-deps -- compare the inset values; the host sends a new object each time
  }, [insets?.top, insets?.right, insets?.bottom, insets?.left]);

  return { hostContext, themeType };
}
