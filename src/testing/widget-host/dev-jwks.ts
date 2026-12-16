// Loopback-only Ed25519 JWKS bearer verifier for the local dev-host harness.
//
// Verifies the real EdDSA JWTs minted by `@heliasar/mcp-kit/dev-host` against its ephemeral
// loopback `/keys` JWKS, matching the Rust gateway's `MCP_DEV_JWKS_URL` dev-profile auth contract
// without adding runtime dependencies or bypassing bearer verification.

import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { AuthInfo, OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { OAuthErrorCode, OAuthHttpError } from "../../oauth/errors.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const JWKS_FETCH_TIMEOUT_MS = 5_000;

export interface DevJwksVerifierOptions {
  jwksUrl: string;
  issuer: string;
  audience: string;
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface JwtClaims {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  scope?: unknown;
}

function assertLoopbackJwksUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TypeError(`MCP_DEV_JWKS_URL must be a valid URL (got ${JSON.stringify(raw)})`);
  }

  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password) {
    throw new TypeError(`MCP_DEV_JWKS_URL must be a plain http:// loopback URL (got ${raw})`);
  }

  return url;
}

function decodeBase64UrlJson<T>(segment: string, label: string): T {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
  } catch {
    throw new OAuthHttpError(OAuthErrorCode.InvalidToken, `Malformed JWT ${label}`);
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.some((entry) => entry === expected);

  return false;
}

export function createDevJwksVerifier(options: DevJwksVerifierOptions): OAuthTokenVerifier {
  const jwksUrl = assertLoopbackJwksUrl(options.jwksUrl);
  const { issuer, audience } = options;
  if (!issuer) throw new TypeError("DevJwksVerifier requires a non-empty issuer");
  if (!audience) throw new TypeError("DevJwksVerifier requires a non-empty audience");

  let cachedKeys = new Map<string, KeyObject>();

  async function fetchKeys(): Promise<Map<string, KeyObject>> {
    const response = await fetch(jwksUrl, { signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new OAuthHttpError(OAuthErrorCode.InvalidToken, `Dev JWKS fetch failed (HTTP ${response.status})`);
    }

    const body = (await response.json()) as { keys?: unknown };
    const entries = Array.isArray(body.keys) ? body.keys : [];
    const next = new Map<string, KeyObject>();
    for (const rawKey of entries) {
      if (!rawKey || typeof rawKey !== "object") continue;

      const jwk = rawKey as { kty?: unknown; crv?: unknown; kid?: unknown; x?: unknown };
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.kid !== "string" || !jwk.kid) continue;

      try {
        next.set(jwk.kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }));
      } catch {
        // Ignore malformed entries.
      }
    }
    cachedKeys = next;

    return next;
  }

  async function keyFor(kid: string): Promise<KeyObject | undefined> {
    const existing = cachedKeys.get(kid);
    if (existing) return existing;

    return (await fetchKeys()).get(kid);
  }

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const parts = token.split(".");
      if (parts.length !== 3) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "Malformed bearer JWT");
      }

      const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
      const header = decodeBase64UrlJson<JwtHeader>(headerPart, "header");
      if (header.alg !== "EdDSA" || typeof header.kid !== "string" || !header.kid) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT must use EdDSA with a kid");
      }

      const publicKey = await keyFor(header.kid);
      if (!publicKey) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, `Unknown JWT kid ${header.kid}`);
      }

      const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, "ascii");
      const signature = Buffer.from(signaturePart, "base64url");
      if (!verify(null, signingInput, publicKey, signature)) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "Invalid JWT signature");
      }

      const claims = decodeBase64UrlJson<JwtClaims>(payloadPart, "payload");
      if (claims.iss !== issuer) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT issuer mismatch");
      }
      if (!audienceMatches(claims.aud, audience)) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT audience mismatch");
      }
      if (typeof claims.sub !== "string" || claims.sub.trim() === "") {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT missing subject");
      }

      const now = Math.floor(Date.now() / 1000);
      if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT has expired");
      }
      if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf) && claims.nbf > now) {
        throw new OAuthHttpError(OAuthErrorCode.InvalidToken, "JWT is not active yet");
      }

      const scopes =
        typeof claims.scope === "string"
          ? claims.scope
              .split(/\s+/)
              .map((scope) => scope.trim())
              .filter(Boolean)
          : [];

      return {
        token,
        clientId: `dev-jwt:${claims.sub}`,
        scopes,
        expiresAt: Math.floor(claims.exp),
        resource: new URL(audience),
        extra: { subject: claims.sub, authMethod: "dev-jwks" },
      };
    },
  };
}
