import assert from "node:assert/strict";
import { test } from "node:test";
import { skyBridgeEnvironment } from "./sky-cua/bridge.js";
import { bridgeChildEnvironment } from "./shell-environment.js";

const base = {
  PATH: "/usr/bin",
  HOME: "/home/u",
  DEVSPACE_OAUTH_OWNER_TOKEN: "owner",
  GH_TOKEN: "gh",
  GITHUB_TOKEN: "ghub",
  SAGA_NODE_TOKEN: "node",
  CLOUDFLARE_TUNNEL_TOKEN: "infra",
  ASGARD_BEARER: "custom-node-bearer",
  UNDEFINED_VALUE: undefined,
};
const env = bridgeChildEnvironment(base, ["DEVSPACE_OAUTH_OWNER_TOKEN", "CLOUDFLARE_TUNNEL_TOKEN", "ASGARD_BEARER"]);
assert.equal(env.PATH, "/usr/bin");
assert.equal(env.HOME, "/home/u");

for (const name of [
  "DEVSPACE_OAUTH_OWNER_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "SAGA_NODE_TOKEN",
  "CLOUDFLARE_TUNNEL_TOKEN",
  "ASGARD_BEARER",
  "UNDEFINED_VALUE",
]) {
  assert.equal(Object.hasOwn(env, name), false, `${name} must not reach bridge children`);
}
assert.throws(() => bridgeChildEnvironment(base, ["BAD-NAME"]), /Invalid DevSpace infrastructure secret name/);

test("macOS leaves service and browser socket defaults to Sky CUA", () => {
  const parent = { HOME: "/Users/example", XDG_CACHE_HOME: "/custom/cache" };
  assert.deepEqual(skyBridgeEnvironment(parent, [], "darwin"), parent);
});

test("Linux services without a runtime directory use the user socket", () => {
  const runtime = `/run/user/${process.getuid?.() ?? 1000}`;
  assert.deepEqual(skyBridgeEnvironment({}, [], "linux"), {
    XDG_RUNTIME_DIR: runtime,
    SKY_CUA_SERVICE_SOCKET_PATH: `${runtime}/sky-cua/service.sock`,
  });
});

test("Sky CUA honors explicit runtime and socket overrides", () => {
  const runtime = { XDG_RUNTIME_DIR: "/custom/runtime" };
  const socket = { SKY_CUA_SERVICE_SOCKET_PATH: "/other/service.sock" };
  const both = { ...runtime, ...socket };

  assert.deepEqual(skyBridgeEnvironment(runtime, [], "darwin"), runtime);
  assert.deepEqual(skyBridgeEnvironment(runtime, [], "linux"), {
    ...runtime,
    SKY_CUA_SERVICE_SOCKET_PATH: "/custom/runtime/sky-cua/service.sock",
  });

  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(
      skyBridgeEnvironment(socket, [], platform).SKY_CUA_SERVICE_SOCKET_PATH,
      socket.SKY_CUA_SERVICE_SOCKET_PATH,
    );
    assert.deepEqual(skyBridgeEnvironment(both, [], platform), both);
  }
});
