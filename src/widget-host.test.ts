// Smoke test for the developer widget host (src/testing/widget-host), without a browser.
//
// Starts the harness's server pieces, runs every scenario's tool calls through the same /api
// proxy the host page uses, and checks each display result against the widget's own card
// validators (src/ui/card-types.ts). With a built widget bundle (dist/ui) it also checks the
// widget resource (MIME type, CSP metadata, asset reachability); without one, as in CI before the
// build, it runs the servers with widgets off and skips those checks.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { CANONICAL_TOOL_NAMES, TOOL_SCHEMAS, type ToolName } from "./tool-contract.js";
import {
  startHarness,
  widgetBundleExists,
  type HarnessOptions,
  type RunningHarness,
} from "./testing/widget-host/harness-server.js";
import {
  SCENARIOS,
  ToolCatalog,
  canonicalToolName,
  checkDisplayResult,
  createScenarioContext,
  scenarioUnavailableReason,
  toolResourceUri,
  toolVisibility,
  type Scenario,
} from "./testing/widget-host/scenarios.js";
import { widgetContentSecurityPolicy } from "./testing/widget-host/sandbox-proxy.js";
import { createProxyTransport } from "./testing/widget-host/transport.js";

const bundle = widgetBundleExists();
const runs: Array<HarnessOptions & { label: string }> = bundle
  ? [
      { label: "standalone, widgets full", widgets: "full" },
      { label: "standalone, widgets changes, legacy names", widgets: "changes", toolNaming: "legacy" },
      { label: "gateway, widgets workspace", widgets: "workspace" },
    ]
  : [
      { label: "standalone, widgets off", widgets: "off" },
      { label: "gateway, widgets off", widgets: "off", gateway: true },
    ];

if (!bundle) {
  console.log(
    "widget-host: dist/ui is absent; skipping widget resource checks (run `bun run build:check` to include them).",
  );
}

assert.equal(
  widgetContentSecurityPolicy({ resourceDomains: ["http://a.test"], connectDomains: ["http://b.test"] }),
  "default-src 'none'; script-src 'self' 'unsafe-inline' http://a.test; style-src 'self' 'unsafe-inline' http://a.test; " +
    "connect-src 'self' http://b.test; img-src 'self' data: http://a.test; font-src 'self' http://a.test; " +
    "media-src 'self' data: http://a.test; frame-src 'none'; object-src 'none'; base-uri 'self'",
);
assert.match(widgetContentSecurityPolicy(undefined, true), /script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';/);

/**
 * MCP hosts frame the widget under a CSP without 'wasm-unsafe-eval', so a shipped chunk that
 * compiles WebAssembly either fails at load (blocking every renderer that imports it) or is dead
 * weight. The widget uses the shiki-js highlighter; vite.config.ts stubs the WebAssembly ones.
 */
function wasmCompilingChunks(assetsDir: URL): string[] {
  const compile =
    /\bWebAssembly\s*\.\s*(?:Module|Instance|compile|compileStreaming|instantiate|instantiateStreaming)\s*\(/;

  return readdirSync(assetsDir)
    .filter((file) => file.endsWith(".js"))
    .filter((file) => compile.test(readFileSync(new URL(file, assetsDir), "utf8")));
}

if (bundle) {
  assert.deepEqual(
    wasmCompilingChunks(new URL("../dist/ui/assets/", import.meta.url)),
    [],
    "no widget chunk compiles WebAssembly (the hosts' CSP blocks it)",
  );
}

const covered = new Set<string>();
const successes = new Set<string>();
const structured = new Set<string>(CANONICAL_TOOL_NAMES);

function checkPublicInput(name: ToolName, input: unknown): void {
  const expected = TOOL_SCHEMAS[name].toJSONSchema({ io: "input" });
  assert.ok(expected.properties);

  // The gateway consumes machine. The public API also rejects empty edit batches.
  if (name === "open_workspace") expected.properties.machine = { type: "string" };
  if (name === "edit_file") {
    const edits = expected.properties.edits;
    assert.ok(typeof edits === "object");

    edits.minItems = 1;
  }
  const shape = (schema: unknown) =>
    JSON.parse(JSON.stringify(schema, (key, value) => (key === "description" ? undefined : value)));
  assert.deepEqual(shape(input), shape(expected), `${name} public input differs from the executor contract`);
}

// Count setup and teardown calls too. Only successful calls trigger the SDK's output validation.
function trackedTransport(harness: RunningHarness) {
  const transport = createProxyTransport(`${harness.hostUrl}api`);
  const rpc: typeof transport.rpc = async (method, params) => {
    const outcome = await transport.rpc(method, params);
    if (method === "tools/call" && "result" in outcome && !outcome.result.isError && outcome.result.structuredContent) {
      successes.add(canonicalToolName(String(params?.name)));
    }

    return outcome;
  };

  return { ...transport, rpc };
}

async function checkProxyBoundaries(harness: RunningHarness): Promise<void> {
  const api = `${harness.hostUrl}api`;
  const rejectedMethod = await fetch(`${api}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method: "initialize", params: {} }),
  });
  assert.equal(rejectedMethod.status, 400, "proxy rejects methods outside its allowlist");

  const crossOrigin = await fetch(`${api}/info`, { headers: { Origin: "https://example.com" } });
  assert.equal(crossOrigin.status, 403, "proxy rejects cross-origin requests");

  const info = (await (await fetch(`${api}/info`)).json()) as Record<string, unknown>;
  assert.equal(info.widgets, harness.widgets);
  assert.equal(JSON.stringify(info).includes("obsk_"), false, "info never carries the static key");

  const sandbox = await fetch(`${harness.sandboxOrigin}/sandbox.html`);
  assert.equal(sandbox.status, 200);

  const sandboxHtml = await sandbox.text();
  assert.match(sandboxHtml, /ui\/notifications\/sandbox-proxy-ready/);
  assert.ok(
    sandboxHtml.includes(JSON.stringify(new URL(harness.hostUrl).origin)),
    "sandbox only talks to the host origin",
  );
  assert.notEqual(
    new URL(harness.sandboxOrigin).origin,
    new URL(harness.hostUrl).origin,
    "sandbox and host origins differ",
  );
}

async function checkWidgetResource(harness: RunningHarness, catalog: ToolCatalog): Promise<void> {
  const transport = createProxyTransport(`${harness.hostUrl}api`);
  const uris = catalog.resourceUris();
  assert.equal(uris.length, 1, "one widget resource is advertised");

  const outcome = await transport.rpc("resources/read", { uri: uris[0] });
  assert.ok("result" in outcome, "resources/read succeeds");

  const contents = outcome.result.contents as Array<Record<string, unknown>>;
  assert.equal(contents.length, 1);

  const [content] = contents;
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.equal(typeof content.text, "string");

  const html = content.text as string;
  assert.match(html, /<script type="module"/);

  const csp = (
    content._meta as { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } } | undefined
  )?.ui?.csp;
  assert.deepEqual(csp?.resourceDomains, [harness.devspaceOrigin]);
  assert.deepEqual(csp?.connectDomains, [harness.devspaceOrigin]);

  // Every asset the widget HTML references is reachable cross-origin, as the sandboxed frame needs.
  const assetUrls = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), (match) => match[1]);
  assert.ok(assetUrls.length >= 1);

  for (const assetUrl of assetUrls) {
    assert.ok(
      assetUrl.startsWith(`${harness.devspaceOrigin}/mcp-app-assets/`),
      `asset ${assetUrl} is under the declared resource domain`,
    );

    const asset = await fetch(assetUrl, { headers: { Origin: harness.sandboxOrigin } });
    assert.equal(asset.status, 200, `asset ${assetUrl}`);
    assert.equal(asset.headers.get("access-control-allow-origin"), "*");

    await asset.body?.cancel();
  }
}

async function runScenario(harness: RunningHarness, catalog: ToolCatalog, scenario: Scenario): Promise<void> {
  const transport = trackedTransport(harness);
  const ctx = createScenarioContext(transport, catalog);
  const prepared = await scenario.prepare(ctx);
  const result = await ctx.call(prepared.display.tool, prepared.display.arguments);
  const failure = checkDisplayResult(scenario, catalog, result);
  assert.equal(failure, undefined, `${scenario.id}: ${failure}`);

  if (scenario.id === "terminal") {
    const { workspaceId, terminalId } = prepared.display.arguments;
    for (const [name, args] of [
      ["terminal_status", {}],
      ["terminal_resize", { cols: 110, rows: 24 }],
      ["terminal_write", { text: "test" }],
    ] as const) {
      const outcome = await transport.rpc("tools/call", { name, arguments: { workspaceId, terminalId, ...args } });
      assert.ok("result" in outcome && !outcome.result.isError, `${name}: ${JSON.stringify(outcome)}`);
    }
  }
  const after = await prepared.afterResult?.(result);
  if (scenario.id === "activity_feed") {
    // The widget renders the feed only when the app-only tool returns a page it accepts.
    const tool = catalog.definition("workspace_activity");
    assert.deepEqual(toolVisibility(tool), ["app"], "workspace_activity is app-only");
    assert.ok(
      (after?.activityOperations ?? 0) >= 5,
      `activity feed recorded the follow-up calls (${after?.activityOperations})`,
    );

    const workspaceId = result.structuredContent?.workspaceId;
    const page = await ctx.call("workspace_activity", { workspaceId, afterSeq: 0, limit: 200, waitMs: 0 });
    const events = page.structuredContent?.events as Array<Record<string, unknown>> | undefined;
    assert.ok(Array.isArray(events) && events.length >= 5);

    for (const event of events) {
      assert.equal(typeof event.seq, "number");
      assert.equal(typeof event.operationId, "string");
      assert.equal(typeof event.label, "string");
      assert.ok(["running", "success", "error"].includes(event.status as string));
    }
    assert.ok(
      events.some((event) => event.status === "error"),
      "the failing shell call shows as an error event",
    );
  }
}

try {
  for (const run of runs) {
    const harness = await startHarness(run);
    try {
      await checkProxyBoundaries(harness);
      const transport = createProxyTransport(`${harness.hostUrl}api`);
      const catalog = await ToolCatalog.load(transport);
      for (const tool of catalog.tools) {
        const name = canonicalToolName(tool.name);
        const canonical = CANONICAL_TOOL_NAMES.find((key) => key === name);
        if (canonical) checkPublicInput(canonical, tool.inputSchema);
        if (structured.has(name)) assert.ok(tool.outputSchema, `${name} must declare its output schema`);
        if (!tool.outputSchema) continue;

        structured.add(name);
        const invalid = await transport.rpc("tools/call", {
          name: tool.name,
          arguments: { workspaceId: null, path: null },
        });
        assert.ok("error" in invalid || invalid.result.isError, `${name} accepted invalid arguments`);
      }
      const requireWidget = run.widgets !== "off";
      if (bundle) {
        await checkWidgetResource(harness, catalog);
        for (const tool of catalog.tools) {
          if (toolResourceUri(tool)) assert.ok(toolVisibility(tool).includes("model"), `${tool.name} is model-visible`);
        }
      }
      for (const scenario of SCENARIOS) {
        if (covered.has(scenario.id)) continue;
        if (scenarioUnavailableReason(scenario, catalog, { requireWidget })) continue;

        await runScenario(harness, catalog, scenario);
        covered.add(scenario.id);
        console.log(`ok - ${scenario.id} (${run.label})`);
      }
    } finally {
      await harness.close();
    }
  }

  assert.deepEqual(
    [...structured].filter((name) => !successes.has(name)),
    [],
    "MCP tools missing successful structured calls",
  );

  const uncovered = SCENARIOS.map((scenario) => scenario.id).filter((id) => !covered.has(id));
  if (bundle) {
    assert.deepEqual(uncovered, [], "every scenario ran in some widget mode");
  } else {
    assert.deepEqual(uncovered, ["activity_feed"], "only the widget-dependent activity feed is skipped");

    console.log("widget-host: skipped activity_feed (needs the workspace widget, which needs dist/ui).");
  }
  console.log(`widget-host: ${covered.size} scenarios passed`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
