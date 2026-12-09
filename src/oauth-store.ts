import { and, eq, gte, isNull } from "drizzle-orm";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/server";
import { OAuthClientInformationFullSchema } from "@modelcontextprotocol/core";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import { oauthClients, oauthTokens, type OAuthClientRow, type OAuthTokenRow } from "./db/schema.js";

export type OAuthTokenType = "access" | "refresh";

export interface StoredOAuthToken {
  tokenHash: string;
  tokenType: OAuthTokenType;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  resource?: URL;
  /** The grant chain the token belongs to; absent on tokens issued before chains existed. */
  chainId?: string;
}

export type ChainRevokedListener = (chainId: string) => void;

export interface OAuthStateStore {
  getClient(clientId: string): OAuthClientInformationFull | undefined;
  saveClient(client: OAuthClientInformationFull): void;
  saveClientIfBelowLimit(client: OAuthClientInformationFull, maxClients: number): boolean;
  getToken(tokenHash: string, tokenType: OAuthTokenType): StoredOAuthToken | undefined;
  saveToken(token: StoredOAuthToken): void;
  deleteToken(tokenHash: string, tokenType: OAuthTokenType): void;
  /** The token with this hash, whatever its type. */
  findToken(tokenHash: string): StoredOAuthToken | undefined;
  /**
   * Revokes `chainId` (when given) and deletes the refresh token and every access token of
   * `clientId`, atomically, then notifies the `onChainRevoked` listeners if the chain was revoked.
   */
  revokeRefreshToken(tokenHash: string, clientId: string, chainId: string | undefined, nowIso: string): void;
  /**
   * Marks every unrevoked token of the chain revoked, so lookups no longer find them, and then
   * notifies the `onChainRevoked` listeners. Returns whether any token was revoked.
   */
  revokeChain(chainId: string, nowIso: string): boolean;
  /** Whether the chain still holds an unrevoked refresh token that has not expired at `nowSeconds`. */
  hasActiveRefreshChain(chainId: string, nowSeconds: number): boolean;
  /** Registers a listener called after each `revokeChain` that revoked something. Returns its removal. */
  onChainRevoked(listener: ChainRevokedListener): () => void;
  close?(): void;
}

/** Calls each listener, so one that throws neither stops the others nor fails the revocation. */
function notifyChainRevoked(listeners: Set<ChainRevokedListener>, chainId: string): void {
  for (const listener of listeners) {
    try {
      listener(chainId);
    } catch {
      // A listener's cleanup failure must not turn a completed revocation into an error.
    }
  }
}

function addListener(listeners: Set<ChainRevokedListener>, listener: ChainRevokedListener): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

export class InMemoryOAuthStateStore implements OAuthStateStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly tokens = new Map<string, StoredOAuthToken>();
  private readonly revokedTokenHashes = new Set<string>();
  private readonly chainRevokedListeners = new Set<ChainRevokedListener>();

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return this.clients.get(clientId);
  }

  saveClient(client: OAuthClientInformationFull): void {
    this.clients.set(client.client_id, client);
  }

  saveClientIfBelowLimit(client: OAuthClientInformationFull, maxClients: number): boolean {
    if (!this.clients.has(client.client_id) && this.clients.size >= maxClients) return false;

    this.saveClient(client);

    return true;
  }

  getToken(tokenHash: string, tokenType: OAuthTokenType): StoredOAuthToken | undefined {
    const token = this.findToken(tokenHash);

    return token?.tokenType === tokenType ? token : undefined;
  }

  saveToken(token: StoredOAuthToken): void {
    this.tokens.set(token.tokenHash, token);
  }

  deleteToken(tokenHash: string, tokenType: OAuthTokenType): void {
    const token = this.tokens.get(tokenHash);
    if (token?.tokenType === tokenType) this.tokens.delete(tokenHash);
  }

  findToken(tokenHash: string): StoredOAuthToken | undefined {
    if (this.revokedTokenHashes.has(tokenHash)) return undefined;

    return this.tokens.get(tokenHash);
  }

  revokeRefreshToken(tokenHash: string, clientId: string, chainId: string | undefined, _nowIso: string): void {
    const revoked = chainId !== undefined && this.markChainRevoked(chainId);
    this.deleteToken(tokenHash, "refresh");
    for (const [hash, token] of this.tokens) {
      if (token.tokenType === "access" && token.clientId === clientId) this.tokens.delete(hash);
    }
    if (revoked) notifyChainRevoked(this.chainRevokedListeners, chainId);
  }

  revokeChain(chainId: string, _nowIso: string): boolean {
    const revoked = this.markChainRevoked(chainId);
    if (revoked) notifyChainRevoked(this.chainRevokedListeners, chainId);

    return revoked;
  }

  hasActiveRefreshChain(chainId: string, nowSeconds: number): boolean {
    for (const [hash, token] of this.tokens) {
      if (
        token.chainId === chainId &&
        token.tokenType === "refresh" &&
        token.expiresAt >= nowSeconds &&
        !this.revokedTokenHashes.has(hash)
      ) {
        return true;
      }
    }

    return false;
  }

  onChainRevoked(listener: ChainRevokedListener): () => void {
    return addListener(this.chainRevokedListeners, listener);
  }

  private markChainRevoked(chainId: string): boolean {
    let revoked = false;
    for (const [hash, token] of this.tokens) {
      if (token.chainId !== chainId || this.revokedTokenHashes.has(hash)) continue;

      this.revokedTokenHashes.add(hash);
      revoked = true;
    }

    return revoked;
  }
}

export class SqliteOAuthStateStore implements OAuthStateStore {
  private readonly database: DatabaseHandle;
  private readonly chainRevokedListeners = new Set<ChainRevokedListener>();

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
    this.migrate();
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.database.db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).get();

    return row ? rowToOAuthClient(row) : undefined;
  }

  saveClient(client: OAuthClientInformationFull): void {
    const now = new Date().toISOString();
    this.database.db
      .insert(oauthClients)
      .values({
        clientId: client.client_id,
        clientInfo: JSON.stringify(client),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: oauthClients.clientId,
        set: {
          clientInfo: JSON.stringify(client),
          updatedAt: now,
        },
      })
      .run();
  }

  saveClientIfBelowLimit(client: OAuthClientInformationFull, maxClients: number): boolean {
    return this.database.sqlite.transaction(() => {
      const existing = this.database.sqlite
        .prepare("select 1 from oauth_clients where client_id = ?")
        .get(client.client_id);
      if (!existing) {
        const count = this.database.sqlite.prepare("select count(*) as count from oauth_clients").get() as {
          count: number;
        };
        if (count.count >= maxClients) return false;
      }
      this.saveClient(client);

      return true;
    })();
  }

  getToken(tokenHash: string, tokenType: OAuthTokenType): StoredOAuthToken | undefined {
    const row = this.database.db
      .select()
      .from(oauthTokens)
      .where(
        and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.tokenType, tokenType), isNull(oauthTokens.revokedAt)),
      )
      .get();

    return row ? rowToOAuthToken(row) : undefined;
  }

  saveToken(token: StoredOAuthToken): void {
    this.database.db
      .insert(oauthTokens)
      .values({
        tokenHash: token.tokenHash,
        tokenType: token.tokenType,
        clientId: token.clientId,
        scopes: JSON.stringify(token.scopes),
        expiresAt: token.expiresAt,
        resource: token.resource?.href ?? null,
        createdAt: new Date().toISOString(),
        chainId: token.chainId ?? null,
      })
      .run();
  }

  deleteToken(tokenHash: string, tokenType: OAuthTokenType): void {
    this.database.db
      .delete(oauthTokens)
      .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.tokenType, tokenType)))
      .run();
  }

  findToken(tokenHash: string): StoredOAuthToken | undefined {
    const row = this.database.db
      .select()
      .from(oauthTokens)
      .where(and(eq(oauthTokens.tokenHash, tokenHash), isNull(oauthTokens.revokedAt)))
      .get();

    return row ? rowToOAuthToken(row) : undefined;
  }

  revokeRefreshToken(tokenHash: string, clientId: string, chainId: string | undefined, nowIso: string): void {
    const revoked = this.database.sqlite.transaction(() => {
      const chainRevoked = chainId !== undefined && this.markChainRevoked(chainId, nowIso);
      this.deleteToken(tokenHash, "refresh");
      this.database.db
        .delete(oauthTokens)
        .where(and(eq(oauthTokens.clientId, clientId), eq(oauthTokens.tokenType, "access")))
        .run();

      return chainRevoked;
    })();
    if (revoked && chainId) notifyChainRevoked(this.chainRevokedListeners, chainId);
  }

  revokeChain(chainId: string, nowIso: string): boolean {
    const revoked = this.markChainRevoked(chainId, nowIso);
    if (revoked) notifyChainRevoked(this.chainRevokedListeners, chainId);

    return revoked;
  }

  hasActiveRefreshChain(chainId: string, nowSeconds: number): boolean {
    const row = this.database.db
      .select({ tokenHash: oauthTokens.tokenHash })
      .from(oauthTokens)
      .where(
        and(
          eq(oauthTokens.chainId, chainId),
          eq(oauthTokens.tokenType, "refresh"),
          gte(oauthTokens.expiresAt, nowSeconds),
          isNull(oauthTokens.revokedAt),
        ),
      )
      .get();

    return row !== undefined;
  }

  onChainRevoked(listener: ChainRevokedListener): () => void {
    return addListener(this.chainRevokedListeners, listener);
  }

  close(): void {
    this.database.close();
  }

  private markChainRevoked(chainId: string, nowIso: string): boolean {
    const result = this.database.db
      .update(oauthTokens)
      .set({ revokedAt: nowIso })
      .where(and(eq(oauthTokens.chainId, chainId), isNull(oauthTokens.revokedAt)))
      .run();

    return result.changes > 0;
  }

  private migrate(): void {
    this.database.sqlite.exec(`
      create table if not exists oauth_clients (
        client_id text primary key,
        client_info text not null,
        created_at text not null,
        updated_at text not null
      );

      create table if not exists oauth_tokens (
        token_hash text primary key,
        token_type text not null,
        client_id text not null,
        scopes text not null,
        expires_at integer not null,
        resource text,
        created_at text not null
      );

      create index if not exists oauth_tokens_client_idx
        on oauth_tokens(client_id);

      create index if not exists oauth_tokens_type_expires_idx
        on oauth_tokens(token_type, expires_at);
    `);

    // Databases created before grant chains lack these columns, and SQLite has no ADD COLUMN IF NOT EXISTS.
    const columns = new Set(
      (this.database.sqlite.prepare("pragma table_info(oauth_tokens)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has("chain_id")) this.database.sqlite.exec("alter table oauth_tokens add column chain_id text");
    if (!columns.has("revoked_at")) this.database.sqlite.exec("alter table oauth_tokens add column revoked_at text");
    this.database.sqlite.exec("create index if not exists oauth_tokens_chain_idx on oauth_tokens(chain_id)");
  }
}

export function createOAuthStateStore(stateDir: string): OAuthStateStore {
  return new SqliteOAuthStateStore(stateDir);
}

function rowToOAuthClient(row: OAuthClientRow): OAuthClientInformationFull {
  return OAuthClientInformationFullSchema.parse(JSON.parse(row.clientInfo));
}

function rowToOAuthToken(row: OAuthTokenRow): StoredOAuthToken {
  const tokenType = row.tokenType === "refresh" ? "refresh" : "access";

  return {
    tokenHash: row.tokenHash,
    tokenType,
    clientId: row.clientId,
    scopes: JSON.parse(row.scopes) as string[],
    expiresAt: row.expiresAt,
    resource: row.resource ? new URL(row.resource) : undefined,
    ...(row.chainId ? { chainId: row.chainId } : {}),
  };
}
