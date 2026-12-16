# Retiring local DevSpace grants

This crate serves only clients that already have local tokens. It has no registration,
consent or authorization-code flow. The gateway advertises Sky Auth for new
authorizations. The old issuer document exists for saved clients that still need
`/token` and `/revoke`. Its required authorization URL only returns a refusal.

## Gateway contract

- Open the existing state directory with the original public URL, MCP resource,
  scopes and token lifetimes. No database or neither OAuth table means no local
  routes. An incomplete store is an error. Supply the trusted client IP as an
  `IpAddr` request extension or serve with `ConnectInfo<SocketAddr>`.
- Apply the required MCP scope in the gateway. Use `can_refresh_locally` only
  for 401 discovery. A known access token, even expired or revoked, points to
  the saved issuer only while that client has a live refresh. A database error
  should yield 503. Never forward a local bearer, refresh or chain to Sky Auth.
- Strip `devspace-legacy-chain:` from the verified `token_id` before building
  the existing `oauth:<chain>` principal or passing the bare chain ID to
  `grant_status`. Revocation callbacks already supply the bare chain ID.
  Unchained access has no webhook identity. Its first successful refresh
  acquires a chain. Rotation preserves that identity, narrows scopes only on
  request and uses the original rolling TTL policy.
- Register `on_chain_revoked` to cancel the chain's subscriptions after commit.
  Recheck `grant_status` before delivery, including after a missed callback.
  Defer with bounded backoff on `Unknown`. Only `Inactive` establishes loss of
  the grant. Subscription deadlines remain independent. Allow only the same
  owner to renew or unsubscribe. Never transfer ownership by matching a URL.

## Proof and rollback

From the repository root with Node and Bun installed, run

```sh
bun install --frozen-lockfile
cargo test --locked -p devspace-legacy-auth -- --include-ignored
cargo clippy --locked -p devspace-legacy-auth --all-targets -- -D warnings
```

The opt-in test uses temporary SQLite state, a loopback Rust server and the
repository's TypeScript provider and MCP SDK. It tests refresh in both directions
and verifies that rollback cannot resurrect spent or revoked tokens.

Stop the active writer before switching binaries. Keep a verified SQLite backup
for disaster recovery. For a normal rollback start TypeScript on the **current**
database with the same configuration. The only schema changes are the nullable
chain and revocation columns and chain index already understood by TypeScript.
Restoring a pre-cutover snapshot could undo rotations, revocations and
unsubscribes. Check retained subscriptions and their live chains before resuming
delivery. Keep new Sky Auth subscriptions separate.

## Removal gate

Observe aggregate counts on the current database in read-only mode. Repeat
after client migration and again immediately before removal. A failed query
is an unknown result. If events were never enabled and SQLite's schema
confirms that `t3_webhooks` is absent, skip the last query and count zero
subscriptions. Do not copy token rows, client records or webhook data.

```sql
SELECT count(DISTINCT chain_id) AS active_chains,
       count(*) FILTER (WHERE chain_id IS NULL) AS unchained_grants
FROM oauth_tokens
WHERE token_type = 'refresh' AND revoked_at IS NULL AND expires_at >= unixepoch();

SELECT count(*) AS unexpired_access
FROM oauth_tokens
WHERE token_type = 'access' AND revoked_at IS NULL AND expires_at > unixepoch();

SELECT count(*) AS legacy_subscriptions
FROM t3_webhooks
WHERE oauth_chain_id IS NOT NULL
  AND (expires_at_ms IS NULL OR expires_at_ms > unixepoch() * 1000);
```

Retire only when all counts are zero, saved clients have been observed using
Sky Auth, and CLI and headless consumers no longer rely on local OAuth bundles
or local minting. Confirm each existing subscription has migrated and delivers
under its new owner or has been deliberately retired. Wait for in-flight work
to drain. Remove the gateway wiring, routes and crate together. Do not delete
the original tables or revoke users automatically.
