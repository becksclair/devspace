import assert from "node:assert/strict";
import { refreshAuthorization } from "@modelcontextprotocol/client";
import { OAuthMetadataSchema } from "@modelcontextprotocol/core";
import { SingleUserOAuthProvider } from "../../../src/oauth-provider.ts";
import { SqliteOAuthStateStore } from "../../../src/oauth-store.ts";

const [, , stateDir, address] = process.argv;
assert.match(address, /^127\.0\.0\.1:\d+$/);

const origin = "https://service.example";
const resource = new URL("/mcp", origin);
const local = `http://${address}`;
const discovery = await (await fetch(`${local}/.well-known/oauth-protected-resource/mcp`)).json();
assert.deepEqual(discovery.authorization_servers, ["https://issuer.example"]);

const metadata = OAuthMetadataSchema.parse(
  await (await fetch(`${local}/.well-known/oauth-authorization-server`)).json(),
);
const store = new SqliteOAuthStateStore(stateDir);
const client = store.getClient("saved");
assert.ok(client);

const config = {
  ownerToken: "fixture",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 86400,
  scopes: ["devspace"],
  allowedRedirectHosts: [],
};
const provider = new SingleUserOAuthProvider(config, resource, store);
const ts = await provider.exchangeRefreshToken(client, "first", ["devspace"], resource);
store.close();

// The SDK sees its saved HTTPS issuer. All network traffic stays on loopback.
const rust = await refreshAuthorization(origin, {
  metadata,
  clientInformation: client,
  refreshToken: ts.refresh_token,
  resource,
  fetchFn: (url, options) => {
    assert.equal(String(url), `${origin}/token`);

    return fetch(`${local}/token`, options);
  },
});

const accessStatus = async (token) =>
  (await fetch(`${local}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` } })).status;
assert.equal(await accessStatus(rust.access_token), 200);

// Roll back to the same file, verifying the spent TS token stays spent.
const reopened = new SqliteOAuthStateStore(stateDir);
const rolledBack = new SingleUserOAuthProvider(config, resource, reopened);
assert.deepEqual(reopened.getClient("saved"), client);
assert.equal((await rolledBack.verifyAccessToken(rust.access_token)).extra.chainId, "shared");
await assert.rejects(rolledBack.exchangeRefreshToken(client, ts.refresh_token), /Invalid refresh token/);

const rotated = await rolledBack.exchangeRefreshToken(client, rust.refresh_token);
assert.equal(rotated.scope, "devspace");

reopened.close();

const revoke = await fetch(`${local}/revoke`, {
  method: "POST",
  body: new URLSearchParams({ client_id: client.client_id, token: rotated.refresh_token }),
});
assert.equal(revoke.status, 200);
assert.equal(await accessStatus(rust.access_token), 401);

const after = new SqliteOAuthStateStore(stateDir);
assert.equal(after.hasActiveRefreshChain("shared", Math.floor(Date.now() / 1000)), false);

const finalProvider = new SingleUserOAuthProvider(config, resource, after);
await assert.rejects(finalProvider.verifyAccessToken(rotated.access_token), /Invalid or expired/);
await assert.rejects(finalProvider.exchangeRefreshToken(client, rotated.refresh_token), /Invalid refresh token/);

after.close();
