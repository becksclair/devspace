import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { OAuthErrorCode, OAuthHttpError } from "../../oauth/errors.js";
import { createDevJwksVerifier } from "./dev-jwks.js";

function mintJwt(privateKey: KeyObject, header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign(null, Buffer.from(`${headerB64}.${payloadB64}`, "ascii"), privateKey).toString("base64url");

  return `${headerB64}.${payloadB64}.${signature}`;
}

test("createDevJwksVerifier refuses non-loopback JWKS URLs", () => {
  assert.throws(
    () =>
      createDevJwksVerifier({
        jwksUrl: "https://example.com/keys",
        issuer: "https://auth.heliasar.com",
        audience: "http://127.0.0.1:1234/mcp",
      }),
    /plain http:\/\/ loopback URL/,
  );
});

test("createDevJwksVerifier verifies EdDSA tokens and rejects invalid claims or signatures", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { privateKey: otherKey } = generateKeyPairSync("ed25519");
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "dev-key-1", use: "sig", alg: "EdDSA" };

  const jwksServer = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [publicJwk] }));
  });
  await new Promise<void>((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    jwksServer.closeAllConnections();
    await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
  });

  const { port } = jwksServer.address() as AddressInfo;
  const issuer = "https://auth.heliasar.com";
  const audience = "http://127.0.0.1:43210/mcp";
  const verifier = createDevJwksVerifier({
    jwksUrl: `http://127.0.0.1:${port}/keys`,
    issuer,
    audience,
  });

  const now = Math.floor(Date.now() / 1000);
  const valid = mintJwt(
    privateKey,
    { alg: "EdDSA", kid: "dev-key-1", typ: "JWT" },
    { iss: issuer, sub: "devspace-dev", aud: audience, scope: "devspace extra", exp: now + 60 },
  );
  const auth = await verifier.verifyAccessToken(valid);
  assert.equal(auth.clientId, "dev-jwt:devspace-dev");
  assert.deepEqual(auth.scopes, ["devspace", "extra"]);
  assert.equal(auth.resource?.href, audience);

  const cases: Array<[string, string, RegExp]> = [
    [
      "bad signature",
      mintJwt(
        otherKey,
        { alg: "EdDSA", kid: "dev-key-1" },
        { iss: issuer, sub: "dev", aud: audience, scope: "devspace", exp: now + 60 },
      ),
      /Invalid JWT signature/,
    ],
    [
      "wrong issuer",
      mintJwt(
        privateKey,
        { alg: "EdDSA", kid: "dev-key-1" },
        { iss: "https://other.invalid", sub: "dev", aud: audience, scope: "devspace", exp: now + 60 },
      ),
      /issuer mismatch/,
    ],
    [
      "wrong audience",
      mintJwt(
        privateKey,
        { alg: "EdDSA", kid: "dev-key-1" },
        { iss: issuer, sub: "dev", aud: "http://127.0.0.1:9999/mcp", scope: "devspace", exp: now + 60 },
      ),
      /audience mismatch/,
    ],
    [
      "expired",
      mintJwt(
        privateKey,
        { alg: "EdDSA", kid: "dev-key-1" },
        { iss: issuer, sub: "dev", aud: audience, scope: "devspace", exp: now - 10 },
      ),
      /expired/,
    ],
    [
      "unknown kid",
      mintJwt(
        privateKey,
        { alg: "EdDSA", kid: "missing-kid" },
        { iss: issuer, sub: "dev", aud: audience, scope: "devspace", exp: now + 60 },
      ),
      /Unknown JWT kid/,
    ],
  ];

  for (const [label, token, pattern] of cases) {
    await assert.rejects(
      () => verifier.verifyAccessToken(token),
      (error: unknown) =>
        error instanceof OAuthHttpError && error.code === OAuthErrorCode.InvalidToken && pattern.test(error.message),
      label,
    );
  }
});
