import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { skyTools } from "./sky.mjs";
import { client } from "./wire.mjs";

export async function discovery({ origin, tokens, issuer }, report) {
  const metadataUrl = origin + "/.well-known/oauth-protected-resource/mcp";
  for (const headers of [{}, { authorization: "Bearer invalid-fixture-token" }]) {
    const response = await fetch(origin + "/mcp", { headers, redirect: "error", signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 401);
    assert.ok(response.headers.get("www-authenticate")?.includes(metadataUrl));

    await response.body?.cancel();
  }
  const metadata = await fetch(metadataUrl, { redirect: "error", signal: AbortSignal.timeout(3000) });
  assert.equal(metadata.status, 200);

  const { authorization_servers, ...resource } = await metadata.json();
  assert.deepEqual(authorization_servers, [issuer]);
  assert.equal(resource.resource, origin + "/mcp");
  assert.deepEqual(resource.scopes_supported, ["devspace"]);

  report.resource = resource;

  const api = client(origin, tokens[0]);
  const stateless = (method, headers = {}) =>
    api.send(method, {}, { headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...headers } });
  report.discover = await stateless("server/discover");
  assert.equal(report.discover.result.cacheScope, "private");

  report.events = await stateless("events/list");
  assert.deepEqual(report.events.result.events.map((event) => event.name).sort(), [
    "t3.inbox_activity",
    "t3.thread_activity",
  ]);

  report.hidden = await stateless("server/discover", { "x-disabled-capabilities": "t3" });
  assert.equal(report.hidden.status, 400);

  const mismatch = await api.send(
    "events/subscribe",
    { name: "t3.inbox_activity" },
    {
      headers: {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "events/subscribe",
        "mcp-name": "t3.thread_activity",
      },
    },
  );
  assert.deepEqual([mismatch.status, mismatch.error.code], issuer === origin + "/" ? [200, -32043] : [400, -32020]);

  report.noSession = await api.send("tools/list");
  assert.equal(report.noSession.status, 400);

  report.unknownSession = await api.send("tools/list", {}, { headers: { "mcp-session-id": "unknown" } });
  assert.equal(report.unknownSession.status, 404);

  const statelessTools = await stateless("tools/list");
  assert.equal(statelessTools.status, 200);

  report.tools = index(statelessTools.result);
  report.initialize = await api.initialize();
  report.unknownTool = await api.send("tools/call", { name: "missing", arguments: {} });
  assert.equal(report.unknownTool.error.code, -32602);

  report.invalidInput = await api.request("tools/call", { name: "read", arguments: {} });
  assert.equal(report.invalidInput.isError, true);

  return api;
}

function index({ tools }) {
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.equal(Object.keys(byName).length, tools.length, "duplicate tool");

  return byName;
}

export async function catalog({ origin, tokens }, api, report) {
  const tools = index(await api.request("tools/list"));
  assert.deepEqual(report.tools, tools);

  for (const tool of Object.values(tools)) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["devspace"] }], tool.name);
    assert.equal(tool.annotations.destructiveHint, false, tool.name);
    assert.equal(tool.annotations.openWorldHint, false, tool.name);
  }
  assert.equal(tools.write.annotations.idempotentHint, true);
  assert.deepEqual(tools.workspace_activity._meta.ui.visibility, ["app"]);
  assert.ok(tools.js && tools.list_resources && tools.t3_inbox && tools.t3_list_webhooks);
  assert.equal(Object.keys(tools).length, 98);
  assert.equal(skyTools.length, 41);

  for (const tool of skyTools)
    assert.equal(tools[tool.name].annotations.readOnlyHint, tool.annotations.readOnlyHint, tool.name);
  const disabled = client(origin, tokens[0]);
  report.disabled = await disabled.initialize(
    { headers: { "x-disabled-capabilities": "sky-cua" }, query: "?disabled_capabilities=t3" },
    { disabledCapabilities: ["node_repl"] },
  );
  assert.notEqual(disabled.session, api.session);

  report.core = index(await disabled.request("tools/list"));
  assert.equal(Object.keys(report.core).length, 19);

  for (const name of ["js", "list_resources", "t3_inbox", "t3_list_webhooks"]) assert.ok(!report.core[name], name);
  const sky = skyTools.map((tool) => tool.name);
  const repl = ["js", "js_reset", "js_add_node_module_dir"];
  const t3 = Object.keys(tools).filter((name) => !report.core[name] && !sky.includes(name) && !repl.includes(name));
  assert.equal(t3.length, 35);

  for (const [capability, hidden] of [
    ["sky-cua", sky],
    ["node_repl", repl],
    ["t3", t3],
  ]) {
    const restricted = client(origin, tokens[0]);
    await restricted.initialize({ headers: { "x-devspace-disabled-capabilities": capability } });
    const expected = Object.fromEntries(Object.entries(tools).filter(([name]) => !hidden.includes(name)));
    assert.deepEqual(index(await restricted.request("tools/list")), expected, capability);
  }
  report.disabledCall = await disabled.send("tools/call", {
    name: "list_resources",
    arguments: { surface: "phone", resource: "devices" },
  });
  assert.equal(report.disabledCall.error.code, -32602);
  assert.deepEqual(index(await api.request("tools/list")), tools);

  report.deleted = await disabled.send("ping", {}, { http: "DELETE" });
  assert.equal(report.deleted.status, 200);

  report.afterDelete = await disabled.send("ping");
  assert.equal(report.afterDelete.status, 404);

  console.log(`  ${Object.keys(tools).length} tools, ${Object.keys(report.core).length} restricted`);
}

export async function widget({ origin }, api, report) {
  report.templates = await api.request("resources/templates/list");
  assert.deepEqual(
    report.templates.resourceTemplates.map((item) => item.uriTemplate),
    ["ui://devspace/workspace-app-{build}.html"],
  );

  report.resources = await api.request("resources/list");
  const { resources } = report.resources;
  assert.equal(resources.length, 1);

  const [{ uri, mimeType, _meta }] = resources;
  assert.match(uri, /^ui:\/\/devspace\/workspace-app-[a-f0-9]{12}\.html$/);
  assert.equal(mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(_meta.ui.csp, { connectDomains: [origin], resourceDomains: [origin] });
  assert.deepEqual(_meta["openai/widgetCSP"], { connect_domains: [origin], resource_domains: [origin] });

  const descriptor = report.tools.open_workspace._meta;
  assert.equal(descriptor.ui.resourceUri, uri);
  assert.equal(descriptor["openai/outputTemplate"], uri);

  const read = async (address) => {
    const { contents } = await api.request("resources/read", { uri: address });
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, address);
    assert.equal(contents[0].mimeType, mimeType);
    assert.deepEqual(contents[0]._meta, _meta);

    return contents[0].text;
  };
  const html = await read(uri);
  const stale = "ui://devspace/workspace-app-000000000000.html";
  assert.notEqual(stale, uri);
  assert.equal(await read(stale), html);

  report.badWidget = await api.send("resources/read", { uri: "ui://devspace/workspace-app-stale.html" });
  assert.equal(report.badWidget.error.code, -32602);

  assert.ok(html.includes('<main id="app" class="shell">'));

  const files = [];
  for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const asset = new URL(url);
    assert.equal(asset.origin, origin);
    assert.match(asset.pathname, /^\/mcp-app-assets\/assets\/workspace-app-[\w-]{8}\.(js|css)$/);

    const download = async (url, policy) => {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), "*");
      assert.match(response.headers.get("cache-control"), policy);

      const body = await response.arrayBuffer();
      assert.ok(body.byteLength > 0);

      return createHash("sha256").update(new Uint8Array(body)).digest("hex");
    };
    const previous = url.replace(/workspace-app-[\w-]{8}\./, "workspace-app-previous.");
    assert.notEqual(previous, url);
    assert.equal(await download(previous, /no-cache/), await download(url, /immutable/));

    files.push(asset.pathname.slice("/mcp-app-assets/".length));
  }
  assert.ok(files[0]?.endsWith(".js") && files.some((file) => file.endsWith(".css")));

  const hash = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 12);
  assert.equal(uri, `ui://devspace/workspace-app-${hash}.html`);

  report.html = html.replaceAll(/workspace-app-[\w-]{8}\./g, "workspace-app-<build>.");
}

export async function widgetModes({ origin, tokens, restart }, report) {
  for (const mode of ["changes", "off"]) {
    await restart(mode);
    const api = client(origin, tokens[0]);
    await api.initialize();
    const tools = index(await api.request("tools/list"));
    const resources = await api.send("resources/list");
    assert.equal(Object.keys(tools).length, 18);
    assert.ok(!tools.workspace_activity);

    if (mode === "changes") {
      assert.equal(tools.show_changes._meta.ui.resourceUri, report.resources.resources[0].uri);
      assert.deepEqual(resources.result, report.resources);
    } else {
      assert.ok(Object.values(tools).every((tool) => !tool._meta.ui));
      assert.equal(resources.error.code, -32601);
    }
    report[mode] = { tools, resources };
    if (mode === "off") {
      // One second idle TTL and one second sweep. Polling would keep the session alive.
      await delay(2500);
      report.evicted = await api.send("ping");
      assert.equal(report.evicted.status, 404);

      const replacement = client(origin, tokens[0]);
      await replacement.initialize();
      assert.deepEqual(index(await replacement.request("tools/list")), tools);
    }
  }
}
