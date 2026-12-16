// Integration test for the DevSpace widget harness (src/testing/widget-host), without a browser.
//
// Starts a real DevSpace server in standalone and gateway modes, runs every DevSpace multi-step
// scenario against freshly seeded Git fixtures, and checks each display result against the
// widget's own card validators (src/ui/card-types.ts). With a built widget bundle (dist/ui) it
// also checks both CSP dialects, cache-safe earlier-build resource URIs, stale entry asset
// remapping, @heliasar/mcp-ui-kit notice files, and zero WebAssembly compilation in widget chunks.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { CANONICAL_TOOL_NAMES, TOOL_SCHEMAS, type ToolName } from "./tool-contract.js";
import {
  startHarness,
  widgetBundleExists,
  type HarnessOptions,
  type RunningHarness,
} from "./testing/widget-host/harness-server.js";
import { McpHttpClient } from "./testing/widget-host/mcp-http-client.js";
import {
  SCENARIOS,
  ToolCatalog,
  canonicalToolName,
  checkDisplayResult,
  createScenarioContext,
  scenarioUnavailableReason,
  toolResourceUri,
  toolVisibility,
  type HarnessTransport,
  type Scenario,
} from "./testing/widget-host/scenarios.js";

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

  for (const notice of ["LICENSE.liquid-glass", "THIRD-PARTY-NOTICES.txt"]) {
    const noticePath = new URL(`../dist/ui/${notice}`, import.meta.url);
    assert.ok(existsSync(noticePath), `dist/ui must ship ${notice}`);
    assert.ok(readFileSync(noticePath, "utf8").trim().length > 0, `dist/ui/${notice} must be non-empty`);
  }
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

function createDirectTransport(harness: RunningHarness, client: McpHttpClient): HarnessTransport {
  return {
    rpc: (method, params) => client.request(method, params),
    createFixture: () => harness.createFixture(),
  };
}

// Count setup and teardown calls too. Only successful calls trigger the SDK's output validation.
function trackedTransport(harness: RunningHarness, client: McpHttpClient): HarnessTransport {
  const transport = createDirectTransport(harness, client);
  const rpc: typeof transport.rpc = async (method, params) => {
    const outcome = await transport.rpc(method, params);
    if (method === "tools/call" && "result" in outcome && !outcome.result.isError && outcome.result.structuredContent) {
      successes.add(canonicalToolName(String(params?.name)));
    }

    return outcome;
  };

  return { ...transport, rpc };
}

async function checkWidgetResource(
  harness: RunningHarness,
  client: McpHttpClient,
  catalog: ToolCatalog,
): Promise<void> {
  const transport = createDirectTransport(harness, client);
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

  // Both CSP dialects must be present and allow only the public origin.
  const meta = content._meta as
    | {
        ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } };
        "openai/widgetCSP"?: { resource_domains?: string[]; connect_domains?: string[] };
      }
    | undefined;
  assert.deepEqual(meta?.ui?.csp?.resourceDomains, [harness.devspaceOrigin]);
  assert.deepEqual(meta?.ui?.csp?.connectDomains, [harness.devspaceOrigin]);
  assert.deepEqual(meta?.["openai/widgetCSP"]?.resource_domains, [harness.devspaceOrigin]);
  assert.deepEqual(meta?.["openai/widgetCSP"]?.connect_domains, [harness.devspaceOrigin]);

  // Cache-safe old-resource handling: an earlier build's resource URI answers with the current card.
  const staleUri = "ui://devspace/workspace-app-000000000000.html";
  const staleOutcome = await transport.rpc("resources/read", { uri: staleUri });
  assert.ok("result" in staleOutcome, "earlier-build resource URI resolves to the current bundle");

  const staleContents = staleOutcome.result.contents as Array<Record<string, unknown>>;
  assert.equal(staleContents[0]?.uri, staleUri);
  assert.equal(staleContents[0]?.text, html);

  // Every asset the widget HTML references is reachable cross-origin, as the sandboxed frame needs.
  const assetUrls = Array.from(html.matchAll(/(?:src|href)="([^"]+)"/g), (match) => match[1]);
  assert.ok(assetUrls.length >= 2, "entry script and stylesheet are referenced");

  for (const assetUrl of assetUrls) {
    assert.ok(
      assetUrl.startsWith(`${harness.devspaceOrigin}/mcp-app-assets/`),
      `asset ${assetUrl} is under the declared resource domain`,
    );

    const asset = await fetch(assetUrl, { headers: { Origin: "http://127.0.0.1:1" } });
    assert.equal(asset.status, 200, `asset ${assetUrl}`);
    assert.equal(asset.headers.get("access-control-allow-origin"), "*");

    await asset.body?.cancel();
  }

  // Stale entry asset names remap to the current build with Cache-Control: no-cache.
  for (const staleAsset of ["assets/workspace-app-00000000.js", "assets/workspace-app-00000000.css"]) {
    const response = await fetch(`${harness.devspaceOrigin}/mcp-app-assets/${staleAsset}`, {
      headers: { Origin: "http://127.0.0.1:1" },
    });
    assert.equal(response.status, 200, `stale asset ${staleAsset} remaps to current entry`);
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");

    await response.body?.cancel();
  }
}

async function runScenario(
  harness: RunningHarness,
  client: McpHttpClient,
  catalog: ToolCatalog,
  scenario: Scenario,
): Promise<void> {
  const transport = trackedTransport(harness, client);
  const ctx = createScenarioContext(transport, catalog);
  const prepared = await scenario.prepare(ctx);
  const result = await ctx.call(prepared.display.tool, prepared.display.arguments);
  const failure = checkDisplayResult(scenario, catalog, result);
  assert.equal(failure, undefined, `${scenario.id}: ${failure}`);

  if (scenario.expect === "error-card" || scenario.expect === "tool-error") {
    const metaCard = (result._meta as { card?: { isError?: unknown } } | undefined)?.card;
    assert.equal(metaCard?.isError, true, `${scenario.id}: _meta.card.isError must be true for window.openai`);
  }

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
    assert.ok(harness.bearerToken, "static-key harness exposes a bearer token");

    const client = new McpHttpClient({ endpoint: new URL(harness.mcpUrl), bearerToken: harness.bearerToken });
    try {
      const transport = createDirectTransport(harness, client);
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
        await checkWidgetResource(harness, client, catalog);
        for (const tool of catalog.tools) {
          if (toolResourceUri(tool)) assert.ok(toolVisibility(tool).includes("model"), `${tool.name} is model-visible`);
        }
      }
      for (const scenario of SCENARIOS) {
        if (covered.has(scenario.id)) continue;
        if (scenarioUnavailableReason(scenario, catalog, { requireWidget })) continue;

        await runScenario(harness, client, catalog, scenario);
        covered.add(scenario.id);
        console.log(`ok - ${scenario.id} (${run.label})`);
      }
    } finally {
      await client.close();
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
