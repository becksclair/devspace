import assert from "node:assert/strict";

const version = "2025-06-18";
export function client(origin, token) {
  let session;
  let nextId = 0;
  async function send(method, params = {}, { headers, query = "", notification = false, http = "POST", signal } = {}) {
    const id = notification ? undefined : ++nextId;
    const response = await fetch(origin + "/mcp" + query, {
      method: http,
      redirect: "error",
      signal: signal ?? AbortSignal.timeout(15000),
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(session && { "mcp-session-id": session, "mcp-protocol-version": version }),
        ...headers,
      },
      body: http === "POST" ? JSON.stringify({ jsonrpc: "2.0", id, method, params }) : undefined,
    });
    const text = await response.text();
    const messages = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? text
          .split(/\r?\n\r?\n/)
          .map((frame) =>
            frame
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5))
              .join("\n")
              .trim(),
          )
          .filter(Boolean)
          .map((data) => JSON.parse(data))
      : text
        ? [JSON.parse(text)]
        : [];
    const reply = messages.find((message) => message.id === id) ?? messages[0];
    if (reply) {
      assert.equal(reply.jsonrpc, "2.0");

      if (response.ok && !notification) assert.equal(reply.id, id, method);
    }
    if (method === "initialize" && response.ok) {
      session = response.headers.get("mcp-session-id");
      assert.ok(session);
    }

    return { status: response.status, result: reply?.result, error: reply?.error };
  }
  async function request(method, params, options) {
    const reply = await send(method, params, options);
    assert.equal(reply.status, 200, method);
    assert.ok(reply.result, `${method} failed (${reply.error?.code})`);

    return reply.result;
  }
  async function initialize(options, meta = {}) {
    const result = await request(
      "initialize",
      { protocolVersion: version, clientInfo: { name: "parity", version: "1" }, capabilities: {}, _meta: meta },
      options,
    );
    assert.equal(result.protocolVersion, version);
    assert.equal((await send("notifications/initialized", {}, { notification: true })).status, 202);

    return result;
  }
  async function cancel(name, args, started, stopped) {
    const controller = new AbortController();
    const pending = send("tools/call", { name, arguments: args }, { signal: controller.signal }).catch(
      (error) => error,
    );
    const requestId = nextId;
    try {
      await started();
      assert.equal(
        (await send("notifications/cancelled", { requestId, reason: "parity" }, { notification: true })).status,
        202,
      );

      await stopped();
    } finally {
      controller.abort();
      await pending;
    }
  }

  return {
    send,
    request,
    initialize,
    cancel,
    get session() {
      return session;
    },
  };
}

export async function assertOwner(origin, owner, otherToken, renewedToken) {
  const headers = { "mcp-session-id": owner.session, "mcp-protocol-version": version };
  const other = client(origin, otherToken);
  for (const http of ["GET", "POST", "DELETE"]) {
    const reply = await other.send("tools/list", {}, { http, headers });
    assert.equal(reply.status, 404, http);
    assert.deepEqual(reply.error, { code: -32000, message: "Unknown MCP session" }, http);
  }
  await owner.request("ping");
  if (renewedToken) await client(origin, renewedToken).request("ping", {}, { headers });
}

export async function holdStream(origin, token) {
  const active = client(origin, token);
  await active.initialize();
  const response = await fetch(origin + "/mcp", {
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      accept: "text/event-stream",
      authorization: "Bearer " + token,
      "mcp-session-id": active.session,
      "mcp-protocol-version": version,
    },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);

  return { active, stream: response.body };
}
