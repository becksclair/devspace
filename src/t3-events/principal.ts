import type { AuthInfo } from "@modelcontextprotocol/server";
import type { OAuthStateStore } from "../oauth-store.js";
import type { StaticKeyStore } from "../static-key-provider.js";
import type { T3Webhook } from "./store.js";

/**
 * The authenticated caller behind a request. Inbox cursors, self-actions, and webhooks are scoped by
 * `key`. Derive it per request from the bearer token: an MCP session id is not bound to a token.
 */
export type T3Principal =
  | { kind: "static-key"; key: string; keyId: string }
  | { kind: "oauth-chain"; key: string; oauthChainId: string }
  /** An OAuth token issued before grant chains existed; its webhooks could never be checked for revocation. */
  | { kind: "oauth-client"; key: string };

const STATIC_KEY_CLIENT_PREFIX = "static-key:";
const STATIC_KEY_PRINCIPAL_PREFIX = "key:";

export const CHAINLESS_WEBHOOK_REFUSAL =
  "This OAuth grant predates revocation tracking, so DevSpace cannot stop its webhooks when access ends. Reconnect DevSpace to authorize again, then subscribe.";

export function inboxProjectScope(principalKey: string, projectIds: readonly string[]) {
  const ids = [...new Set(projectIds.map((id) => id.trim()))].sort();

  // Keep the storage namespace distinct from authenticated principals and leave reader names free-form.
  return { ids, cursorPrincipal: `project-inbox:${JSON.stringify([principalKey, ids])}` };
}

export function principalFromAuth(authInfo: AuthInfo | undefined): T3Principal | undefined {
  if (!authInfo) return undefined;

  const extra = authInfo.extra ?? {};
  if (extra.authMethod === "static-key" && authInfo.clientId.startsWith(STATIC_KEY_CLIENT_PREFIX)) {
    const keyId = authInfo.clientId.slice(STATIC_KEY_CLIENT_PREFIX.length);

    return { kind: "static-key", key: `${STATIC_KEY_PRINCIPAL_PREFIX}${keyId}`, keyId };
  }
  if (typeof extra.chainId === "string" && extra.chainId) {
    return { kind: "oauth-chain", key: `oauth:${extra.chainId}`, oauthChainId: extra.chainId };
  }

  return { kind: "oauth-client", key: `client:${authInfo.clientId}` };
}

/**
 * Whether a subscription's authorization still holds: its OAuth grant chain keeps an unrevoked,
 * unexpired refresh token, or its static key exists and has not expired. Anything else is dead.
 */
export function principalLiveness(stores: {
  oauth: Pick<OAuthStateStore, "hasActiveRefreshChain">;
  staticKeys: Pick<StaticKeyStore, "findById">;
}): (webhook: Pick<T3Webhook, "principalKey" | "oauthChainId">, nowMs: number) => boolean {
  return (webhook, nowMs) => {
    const nowSeconds = Math.floor(nowMs / 1000);
    if (webhook.oauthChainId) return stores.oauth.hasActiveRefreshChain(webhook.oauthChainId, nowSeconds);
    if (!webhook.principalKey.startsWith(STATIC_KEY_PRINCIPAL_PREFIX)) return false;

    const record = stores.staticKeys.findById(webhook.principalKey.slice(STATIC_KEY_PRINCIPAL_PREFIX.length));

    return record !== undefined && record.expiresAt >= nowSeconds;
  };
}
