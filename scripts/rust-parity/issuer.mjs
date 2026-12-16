import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Only the public key crosses the loopback connection. Each run has its own issuer and audience.
export async function startIssuer(origin) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const header = { alg: "EdDSA", kid: randomUUID(), typ: "JWT" };
  const jwks = JSON.stringify({
    keys: [{ ...publicKey.export({ format: "jwk" }), alg: header.alg, kid: header.kid, use: "sig" }],
  });
  const server = createServer((req, res) => {
    if (req.url === "/keys") res.writeHead(200, { "content-type": "application/json" }).end(jwks);
    else res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const issuer = `http://127.0.0.1:${server.address().port}`;
  function issue(claims = {}, signingKey = privateKey) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      aud: origin + "/mcp",
      sub: "fixture",
      scope: "devspace",
      iat: now,
      exp: now + 300,
      client_id: "sample",
      grant_id: "grant-a",
      jti: randomUUID(),
      ...claims,
    };
    const input = [header, payload].map((value) => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");

    return input + "." + sign(null, Buffer.from(input), signingKey).toString("base64url");
  }

  return { issuer, issue, close: () => server.close() };
}
