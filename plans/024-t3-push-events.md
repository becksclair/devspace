# Plan 024: T3 Code push events in DevSpace for ChatGPT and Grok Bot

> **Executor instructions**: Execute phases 1 through 4 in order. Do not start the next phase until the current phase's verification commands pass. Honor all STOP conditions. Keep changes strictly within the files listed under each phase's ownership table.
>
> **Drift check (run first)**:
>
> ```bash
> git diff --stat 01843d3..HEAD -- src/server.ts src/t3-bridge.ts src/oauth-provider.ts src/oauth-store.ts src/db/schema.ts src/config.ts
> ELECTRON_RUN_AS_NODE=1 ~/.t3/bin/t3 --version
> ```
>
> Live T3 MCP Events behavior was verified against `v0.1.16-nightly.20261208.5941` on 2026-12-09 (`server/discover`, 12 events in `events/list`, `events/poll`, and live `events/stream` SSE).

## Status

- **State**: DONE (merged across PR #40 `db0efc1`, PR #41 `4ee7ef2`, and PR #42 `2f94d62`; deployed to Svartal and verified live on ChatGPT and Grok Bot on 2026-12-09)
- **Priority**: P1
- **Effort**: M (4 verifiable phases)
- **Risk**: MEDIUM (adds outbound webhook delivery, stateless `2026-07-28` MCP routing, OAuth grant chain tracking, and 4 SQLite tables on the public Svartal gateway)
- **Depends on**: Plan 015 (T3 Code bridge)
- **Category**: feature
- **Design doc**: [docs/t3-events-design.md](../docs/t3-events-design.md)
- **Throwaway prototype reference**: `/tmp/arena-t3-mcp-events/synthesized/` (248/248 checks passed on 2026-12-09)
- **Watercooler v2 reference implementation**: `/Users/rclair/projects/watercooler` commit `10cb6f2` (`src/webhooks.ts`, `src/mcp.ts`, `src/store.ts`, `plans/006-first-principles-redesign.md`)
- **Planned at**: commit `01843d3`, 2026-12-09

## Goal

Deliver real-time T3 Code thread notifications (`thread.run_settled`, `thread.needs_input`, `thread.guest_request`, `pr.watch_wake`) through DevSpace to both ChatGPT (native `2026-07-28` MCP Events) and Grok Bot (flat Watercooler v2 webhook tools), backed by 4 SQLite tables in `devspace.sqlite`, and prove both work live with `$mcp-connector-qa` using a disposable Grok Bot and an isolated scratchpad T3 project.

## Implementation contract

### New and modified modules

| File | Owner / Role |
|---|---|
| `src/db/schema.ts` | Add `chainId` and `revokedAt` columns to `oauthTokens`; define Drizzle tables for `t3_upstream_cursors`, `t3_recent_events`, `t3_webhooks`, and `t3_inbox_cursors`. |
| `src/oauth-store.ts`, `src/oauth-provider.ts` | Persist `chain_id` and `revoked_at` on OAuth token rows; expose `chainId` on `AuthInfo.extra`; add `revokeChain(chainId, nowIso)` and `hasActiveRefreshChain(chainId, nowSeconds)` with an `onChainRevoked` callback. |
| `src/config.ts` | Add `T3EventsConfig` under `T3BridgeConfig.events` (`enabled`, `quietWindowMs`, `maxCoalesceMs`, `webhookTimeoutMs`, `maxSubscriptionsPerPrincipal`, optional `allowedWebhookHosts`). |
| `src/t3-events/url.ts` | Pure callback URL syntax validation (HTTPS, non-global IPv4/IPv6 + IPv4-mapped IPv6 blocklist, own-hostname rejection, optional host allowlist) and DNS resolution helper. |
| `src/t3-events/store.ts` | SQLite repository on `devspace.sqlite` for the 4 `t3_*` tables: atomic `BEGIN IMMEDIATE` ingest (`t3_recent_events` + `t3_upstream_cursors`), unified `t3_webhooks` CRUD (upsert by `(principal_key, event_name, url)` reusing `id`), and per-`(principal_key, reader)` `t3_inbox_cursors`. |
| `src/t3-events/webhooks.ts` | Watercooler v2-style unified `signWebhook` (`whsec_` Standard Webhooks and raw UTF-8 `Stripe-Signature`, pinned to both golden vectors), SSRF-pinned HTTPS POST helper, `sendVerificationEcho`, and `T3WebhookDispatcher` (in-memory 1.5 s/5 s coalescer with in-flight `dirty` flag, 3-attempt exponential retry keeping `Webhook-Id` stable, immediate SQLite delete on `410 Gone`, and OAuth chain / static key liveness check before every POST). |
| `src/t3-events/stream-follower.ts` | Upstream loopback follower opening T3 `events/stream` SSE connections for the 6 thread and PR event types using `T3Bridge`'s token provider, with cursor resume, 401 re-mint, exponential reconnect backoff, and `last_gap_epoch` gap dedup on `t3_upstream_cursors`. |
| `src/t3-events/mcp-protocol.ts` | Stateless `2026-07-28` MCP Events handler (`server/discover`, `events/list`, `events/subscribe` with per-tuple `serialize(key, fn)` lock, `events/unsubscribe`) and stateless `2026-07-28` request forwarding on `/mcp`, matching Watercooler v2's `src/mcp.ts`. |
| `src/t3-events/tools.ts` | Registers `t3_subscribe_webhook`, `t3_unsubscribe_webhook`, and `t3_list_webhooks` on the DevSpace `McpServer`. |
| `src/t3-bridge.ts` | Expose token accessor; upgrade `t3_inbox` to per-`(principalKey, reader)` SQLite cursors plus `recentEvents` and `finished[].updates`; track short-lived in-memory `selfActions` on `t3_pending_request` respond to suppress self-caused resolution echoes. |
| `src/server.ts` | Wire `T3EventStore`, `T3WebhookDispatcher`, and `T3EventStreamFollower` lifecycle; route `2026-07-28` `server/discover` and `events/*` requests on `/mcp`; pass authenticated `principalKey` and `oauthChainId` into T3 tools and `t3_inbox`; expose non-sensitive event counts on `/healthz`. |
| `src/testing/` (existing fake T3 server) | Add `2026-07-28` `server/discover`, `events/list`, `events/poll`, and `events/stream` SSE + simulated restart to the fake T3 test double. |
| `package.json` | Wire every new `src/*.test.ts` file into the `"test"` script (`scripts/test-wiring.test.mjs` enforces this). |
| `docs/t3-code.md`, `docs/configuration.md`, `docs/security.md`, `docs/svartal-gateway.md` | Document `t3.events`, remove the stale "DevSpace cannot alert you" paragraph in `docs/t3-code.md`, and add rollout/verification steps. |

### Non-goals and boundaries

- Do not modify `src/tool-contract.ts` (`TOOL_CONTRACT_HASH` must not change; T3 events run on the gateway host only).
- Do not add `process.env` reads outside `src/config.ts` or copy `process.env` into child processes (`child-env/require-filtered` lint rule).
- Do not modify `/Users/rclair/projects/t3code` or `/Users/rclair/projects/watercooler`.
- Do not touch any live T3 project during automated or manual QA; isolate all live tests inside a dedicated scratchpad T3 project and a disposable Grok Bot.

---

## Phase 1: OAuth grant chains, URL/SSRF guard, signing, and 4-table SQLite store

**Goal:** Build OAuth `chainId` persistence, pure SSRF/signing helpers, and the 4-table SQLite store with zero runtime behavior change on `/mcp`.

### Tasks

1. Update `src/db/schema.ts` and `src/oauth-store.ts` to add `chain_id` and `revoked_at` columns to `oauth_tokens` (idempotent `ALTER TABLE` migration for existing `devspace.sqlite` files), plus `revokeChain` and `hasActiveRefreshChain` on both `InMemoryOAuthStateStore` and `SqliteOAuthStateStore`.
2. Update `src/oauth-provider.ts` to assign a UUID `chainId` on authorization code exchange, preserve it on refresh token rotation, attach `extra: { chainId }` in `verifyAccessToken`, and call `revokeChain` on refresh revocation. Preserve existing `src/server-oauth-http.test.ts` wire output byte for byte.
3. Add `T3EventsConfig` parsing and validation to `src/config.ts` (`t3.events`, defaulting `enabled: false`).
4. Implement pure `src/t3-events/url.ts` (HTTPS-only, credential/fragment rejection, own-hostname rejection, non-global IPv4/IPv6 + IPv4-mapped IPv6 blocklist, optional `allowedWebhookHosts`, DNS pinning resolver).
5. Implement `src/t3-events/store.ts` with idempotent SQLite migrations for the 4 tables (`t3_upstream_cursors`, `t3_recent_events`, `t3_webhooks`, `t3_inbox_cursors`), atomic `ingestMilestone` (`BEGIN IMMEDIATE` inserting `OR IGNORE` into `t3_recent_events` and advancing `t3_upstream_cursors`), unified `upsertWebhook` reusing `id` on `(principal_key, event_name, url)`, and per-`(principal_key, reader)` inbox cursor helpers.
6. Add `src/t3-events-store.test.ts` covering URL/SSRF rejection (private IPv4, IPv6, IPv4-mapped IPv6, own hostname, host allowlist), atomic ingest + dedup, webhook upsert reusing `id` while refreshing secret and expiry, per-reader inbox cursor isolation, OAuth chain revocation, and config parsing. Wire into `package.json`.

### Verification gate (Phase 1)

```bash
bun run format
bunx tsx src/oauth-provider.test.ts
bunx tsx src/server-oauth-http.test.ts
bunx tsx src/config.test.ts
bunx tsx src/t3-events-store.test.ts
bun run lint && bun run typecheck
```

**STOP condition:** If `src/server-oauth-http.test.ts` changes any OAuth wire response, fix the regression before proceeding.

---

## Phase 2: Upstream T3 `events/stream` follower and multi-reader `t3_inbox`

**Goal:** Connect DevSpace upstream to T3 Code's local `events/stream` over loopback and upgrade `t3_inbox` to per-`(principalKey, reader)` SQLite cursors with `recentEvents` and mid-turn `updates`.

### Tasks

1. Extend the fake T3 server in `src/testing/` to serve `2026-07-28` `server/discover`, `events/list`, `events/poll`, and `events/stream` SSE with `notifications/events/active`, `notifications/events/event`, `notifications/events/heartbeat`, simulated restart (wiping ring buffer and changing epoch so stale cursors return `truncated: true`), and `pr.watch_wake` / `send_to_user` helpers.
2. Implement `src/t3-events/stream-follower.ts`:
   - Opens 6 loopback `events/stream` POST connections (`thread.run_settled`, `thread.needs_input`, `thread.input_resolved`, `thread.guest_request`, `thread.guest_request_resolved`, `pr.watch_wake`) with `mcp-protocol-version: 2026-07-28`, `mcp-method: events/stream`, and `mcp-name: <event>`.
   - Uses `T3Bridge`'s existing token provider; on HTTP `401`, forces a single-flight token re-mint and reconnects.
   - Calls `store.ingestMilestone` atomically on every event frame and notifies the dispatcher when newly inserted.
   - Deduplicates `truncated: true` gaps per stream via `t3_upstream_cursors.last_gap_epoch` and triggers a coalesced gap notification on active subscriptions.
   - Reconnects with bounded exponential backoff (`250ms` to `15s`) and aborts all streams cleanly on `stop()`.
3. Upgrade `T3Bridge` in `src/t3-bridge.ts`:
   - Accept optional `principalKey` on `t3_inbox` and `t3_pending_request` calls, plus optional `reader` string (default `"default"`) on `t3_inbox`.
   - Move `t3_inbox` implicit cursor and reported keys into `T3EventStore` (`t3_inbox_cursors`) when `t3.events.enabled` is true (keeping exact legacy in-memory behavior when disabled).
   - Add `recentEvents` (from `t3_recent_events` since caller's `since`, excluding that principal's short-lived in-memory `selfActions`) and `updates` (mid-turn assistant messages since `since`) to `t3_inbox` responses.
   - Record `(requestId, principalKey)` in a 10-minute in-memory TTL map when `t3_pending_request` succeeds with `action: "respond"`.
4. Add `src/t3-events-stream.test.ts` verifying live SSE ingest, restart + `truncated: true` gap dedup across hub restart, 401 re-mint, two independent principals reading `t3_inbox` without colliding cursors, two readers of the same principal (`reader: "webhook"` vs default) staying isolated, self-caused resolution suppression, PR wake summary preservation in `t3_inbox.recentEvents`, and mid-turn `send_to_user` updates on settle. Wire into `package.json`.

### Verification gate (Phase 2)

```bash
bun run format
bunx tsx src/t3-bridge.test.ts
bunx tsx src/t3-e2e.test.ts
bunx tsx src/t3-events-stream.test.ts
bun run lint && bun run typecheck
```

**STOP condition:** If existing `src/t3-bridge.test.ts` or `src/t3-e2e.test.ts` behavior changes when `t3.events.enabled` is `false`, restore exact backwards behavior before proceeding.

---

## Phase 3: Unified webhook dispatcher, `2026-07-28` MCP Events, and flat webhook tools

**Goal:** Deliver signed coalesced webhooks to ChatGPT and Grok Bot over `/mcp` with SSRF pinning, 410 and OAuth cleanup, and end-to-end tests.

### Tasks

1. Implement `src/t3-events/webhooks.ts` (modeled on Watercooler v2's `src/webhooks.ts`, plus DevSpace coalescing and SSRF pinning):
   - Export `signWebhook` pinned to Watercooler v2's two exact golden vectors (`whsec_` Standard Webhooks and raw UTF-8 `Stripe-Signature`).
   - Implement SSRF-pinned HTTPS POST (`keepAlive: false`, pinned DNS `lookup`, TLS SNI `servername`, `redirect: "manual"`, 64 KiB response cap, single timeout deadline).
   - Export `sendVerificationEcho` for native `2026-07-28` `events/subscribe`.
   - Implement `T3WebhookDispatcher`:
     - In-memory coalescing timer per subscription (`1.5 s` quiet window, `5 s` max cap, `dirty` flag for milestones arriving mid-delivery).
     - Skips firing `t3.inbox_activity` if that principal's webhook reader already called `t3_inbox` after the latest buffered milestone.
     - Verifies OAuth `chainId` (or static key) liveness before every POST; deletes revoked or expired subscriptions from SQLite with zero HTTP calls.
     - Retries `429`, `5xx`, and network/timeout errors up to 3 attempts (`5s`, `30s`, `2m`, configurable to milliseconds in tests) keeping `Webhook-Id` stable; drops on other `4xx` or `3xx`; deletes subscription immediately on HTTP `410 Gone`.
     - Records `last_delivery_outcome` and `last_delivery_event_id` on `t3_webhooks`.
2. Implement `src/t3-events/mcp-protocol.ts` (modeled on Watercooler v2's `src/mcp.ts:290-432`):
   - Intercepts `server/discover`, `events/list`, `events/subscribe`, and `events/unsubscribe` on `/mcp` when `t3.events.enabled` is true and the `t3` capability is active.
   - Uses per-tuple `serialize(key, fn)` lock so overlapping initial `events/subscribe` calls never verify conflicting IDs; looks up existing tuple before `sendVerificationEcho` so refreshes reuse `id`.
   - Enforces `Mcp-Name` mismatch (`-32043`), `whsec_` validation (`-32602`), SSRF URL validation (`-32602`), and verification echo failure (`-32044`).
   - Forwards stateless `2026-07-28` non-event requests (`tools/list`, `tools/call`, `resources/*`) through a per-request stateless transport (rewriting `mcp-protocol-version` to `2025-11-25` and honoring `Accept`, returning `405` + `Allow: POST` on stateless `GET /mcp`), keeping stateful `2025-11-25` sessions untouched.
   - Advertises `t3.inbox_activity` (optional `projectIds`) and `t3.thread_activity` (required `threadIds`), with `capabilities.tools`, `capabilities.events`, and `capabilities.extensions["io.modelcontextprotocol/events"]`.
3. Implement `src/t3-events/tools.ts`:
   - Registers `t3_subscribe_webhook`, `t3_unsubscribe_webhook`, and `t3_list_webhooks` with explicit `outputSchema` definitions (and MCP-level success-path tests per `AGENTS.md`).
   - Tool descriptions include concise Grok Bot guidance: generate a 64-character hex secret locally, create a routine with `signatureHeader: "Stripe-Signature"`, call `t3_subscribe_webhook`, and call `t3_inbox({ reader: "webhook" })` when `t3.inbox_activity` arrives so interactive threads keep their own cursor.
   - Follows `toolAnnotationsForProfile` (`trusted-owner` vs `standard`).
4. Wire everything in `src/server.ts` (both `serve` and `gateway` modes):
   - Instantiate `T3EventStore`, `T3WebhookDispatcher`, and `T3EventStreamFollower` only when `config.t3?.enabled && config.t3.events?.enabled` and `t3` is not disabled.
   - Hook `oauthStore`'s `onChainRevoked` callback to purge that chain's rows from `t3_webhooks` and abort pending timers immediately.
   - Close follower, dispatcher, and store cleanly inside `server.close()`.
   - Add non-sensitive counts (`t3EventsActiveSubscriptions`, `t3EventsPendingCoalescers`, `t3EventsUpstreamConnected`) to `/healthz`.
5. Add `src/t3-events-e2e.test.ts` testing full HTTP + OAuth + fake T3 + loopback ChatGPT and Grok Bot receivers:
   - Exact golden signature vectors for both `whsec_` and `Stripe-Signature`.
   - ChatGPT `2026-07-28` discover, list, challenge echo, concurrent duplicate subscribe reusing one `id`, single completion, 5-thread burst coalescing to 1 wake, `t3.thread_activity` filter, `410 Gone` auto-delete, `events/unsubscribe`, and stateless `2026-07-28` `tools/call`.
   - Grok Bot immediate `t3_subscribe_webhook` flow with both `Stripe-Signature` (64-char hex) and `whsec_` secrets, burst coalescing, `t3_list_webhooks` outputSchema validation (redacting secrets and paths), `t3_unsubscribe_webhook`, and OAuth chain revocation stopping delivery with zero outbound HTTP calls.
   - Restart recovery (T3 restart + `truncated: true`, DevSpace restart preserving SQLite `t3_webhooks` and `t3_upstream_cursors`).
   - Wire into `package.json`.

### Verification gate (Phase 3)

```bash
bun run format
bun run verify
```

**STOP condition:** `bun run verify` (oxfmt check, oxlint, typecheck, `build:check`, full test suite including `test-wiring`, and `smoke`) must exit `0` with zero warnings and zero unwired tests.

---

## Phase 4: Docs, Svartal release deploy, and live `$mcp-connector-qa` proof

**Goal:** Update repository documentation, deploy to Svartal, and prove live end-to-end push delivery for both ChatGPT and a disposable Grok Bot against an isolated scratchpad T3 project, followed by complete teardown.

### Step 4.1: Update documentation and run local live T3 check

1. Update [docs/t3-code.md](../docs/t3-code.md) to document the 3 webhook tools, native `2026-07-28` MCP Events, per-reader `t3_inbox` (`reader`, `recentEvents`, `updates`), and replace the outdated Notifications section.
2. Update [docs/configuration.md](../docs/configuration.md), [docs/security.md](../docs/security.md), and [docs/svartal-gateway.md](../docs/svartal-gateway.md) with `t3.events`, SSRF/callback rules, and Svartal rollout notes.
3. Re-run `bun run format && bun run verify`.
4. With user approval (or standing grant), run `bun run test:t3-live` against local T3 Code to confirm real T3 `events/stream` connectivity and zero contract regressions.

### Step 4.2: Svartal configuration and release deploy

> **PAUSE / APPROVAL GATE:** Deploying to Svartal (`release:activate` and restarting `com.rclair.devspace-gateway`) and editing `~/.devspace/config.json` or LaunchAgent env vars is a production deploy. Confirm with the user before activating unless already authorized in the executing session.

1. Confirm Svartal's `DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS` includes `chatgpt.com`, `grok.com`, and `console.x.ai`.
2. Add `"events": { "enabled": true }` under `"t3"` in Svartal's `config.json` (`<stateDir>/role-config-source/`).
3. Prepare and activate the release following [docs/svartal-gateway.md](../docs/svartal-gateway.md):
   ```bash
   bun run release:prepare --node <node24-path>
   bun run release:activate <release-dir>
   ```
4. Run `$mcp-connector-qa` Step 1 preflight against Svartal:
   - Loopback `/healthz` confirms `t3EventsUpstreamConnected: 6`, `t3EventsActiveSubscriptions: 0`, `t3EventsPendingCoalescers: 0`.
   - Public `/healthz` remains private or behaves per tunnel policy.
   - Unauthenticated `POST https://devspace-saga.heliasar.com/mcp` returns `401` with `WWW-Authenticate` `resource_metadata`, and both discovery documents return `200`.

### Step 4.3: Create isolated scratchpad T3 project

Never test against live projects (`devspace`, `watercooler`, `brave-core`, or any daily workspace).

1. Generate a unique run tag: `RUN_ID=$(date +%Y%m%d-%H%M%S)` and tag `[QA-DISPOSABLE-<RUN_ID>]`.
2. Create an empty temporary git repository for scratchpad testing:
   ```bash
   mkdir -p /tmp/t3-events-qa-scratchpad
   git -C /tmp/t3-events-qa-scratchpad init
   printf '# Scratchpad QA %s\n' "$RUN_ID" > /tmp/t3-events-qa-scratchpad/README.md
   git -C /tmp/t3-events-qa-scratchpad add README.md
   git -C /tmp/t3-events-qa-scratchpad commit -m "init scratchpad"
   ```
3. Register `/tmp/t3-events-qa-scratchpad` in T3 Code via `t3_project_create` (title `t3-events-qa-scratchpad`) and record its `SCRATCHPAD_PROJECT_ID`.
4. Scope **every** ChatGPT and Grok Bot subscription in Steps 4.4 and 4.5 to `projectIds: [SCRATCHPAD_PROJECT_ID]` (or `project_ids: [SCRATCHPAD_PROJECT_ID]`) so live projects cannot wake QA bots and QA threads stay isolated.

### Step 4.4: Live ChatGPT `$mcp-connector-qa` proof

Follow `/Users/rclair/.agents/skills/mcp-connector-qa/SKILL.md` and `references/platforms.md` using **T3 Preview (`preview_*`)**:

1. Open `https://chatgpt.com/settings/plugins-settings`, open the DevSpace plugin, and click **Refresh tools**.
2. Confirm in Svartal logs that `openai-mcp/1.0.0` sent `POST /mcp` (`server/discover`, `events/list`, `tools/list`) returning `200`.
3. Open a dedicated disposable ChatGPT chat or Dot tagged `[QA-DISPOSABLE-<RUN_ID>]` with DevSpace enabled and ask it to subscribe to `t3.inbox_activity` filtered to `projectIds: ["<SCRATCHPAD_PROJECT_ID>"]`.
4. Verify in `devspace.sqlite` (`t3_webhooks`) that one `origin = 'mcp'` row exists for `t3.inbox_activity` scoped to `SCRATCHPAD_PROJECT_ID`.
5. Run live event checks against the scratchpad project (starting cheap Haiku threads tagged `[QA-DISPOSABLE-<RUN_ID>]`):
   - **Check C1 (single completion):** Launch 1 thread in `SCRATCHPAD_PROJECT_ID` that prints one line and finishes. Verify Svartal logs one signed `2xx` delivery, ChatGPT wakes without user intervention, calls `t3_inbox`, and reports the completion.
   - **Check C2 (needs input):** Launch 1 thread that asks a single-choice question (`AskUserQuestion`). Verify ChatGPT wakes, calls `t3_inbox`, answers via `t3_pending_request`, and does not trigger a wasted wake on its own resolution.
   - **Check C3 (3-thread burst):** Launch 3 fast threads in `SCRATCHPAD_PROJECT_ID` together. Verify the coalescer sends 1 outbound webhook delivery and 1 ChatGPT wake that reads all 3 outcomes in one `t3_inbox` call.
   - **Check C4 (unsubscribe):** Pause or delete the ChatGPT watch and confirm `events/unsubscribe` deletes the `t3_webhooks` row in `devspace.sqlite`.
6. Collect candid retro feedback from the ChatGPT session on `t3.inbox_activity`, `t3_inbox` output fields, and any friction.

### Step 4.5: Live Grok Bot `$mcp-connector-qa` proof (disposable bot)

Follow `/Users/rclair/.agents/skills/mcp-connector-qa/SKILL.md` and `references/platforms.md` using **Brave (`browse` MCP)** for Grok's `window.open` OAuth popup:

1. Create a disposable Grok Bot named `DevSpace Events QA [<RUN_ID>]` and attach the DevSpace connector (`https://devspace-saga.heliasar.com/mcp`) via Brave (`browse` MCP), completing the OAuth popup cleanly without printing secrets or callback URLs into transcripts.
2. Verify in Svartal logs that `grok-connectors-manager/0.1.0` completed `tools/list` (`200`) and the disposable bot sees `t3_subscribe_webhook`, `t3_unsubscribe_webhook`, `t3_list_webhooks`, and `t3_inbox`.
3. Send the disposable Grok Bot a short setup brief:
   - Generate a 64-character hex secret locally (not a platform `whsec_` secret, avoiding Grok DLP blocks).
   - Register a webhook routine with `signatureHeader: "Stripe-Signature"` pointing at its webhook callback URL, instructed to call `t3_inbox({ reader: "webhook" })` on `t3.inbox_activity` and summarize `[QA-DISPOSABLE-<RUN_ID>]` items.
   - Call `t3_subscribe_webhook({ url, secret, project_ids: ["<SCRATCHPAD_PROJECT_ID>"] })` (activates immediately in one call).
4. Verify in `devspace.sqlite` that one `origin = 'tool'` row exists in `t3_webhooks` scoped to `SCRATCHPAD_PROJECT_ID`.
5. Run live event checks against the scratchpad project:
   - **Check G1 (single completion):** Launch 1 thread tagged `[QA-DISPOSABLE-<RUN_ID>]` in `SCRATCHPAD_PROJECT_ID`. Verify signed `Stripe-Signature` `2xx` delivery, routine wakeup, `t3_inbox({ reader: "webhook" })` read, and accurate `t3_list_webhooks` (`last_delivery_outcome: "accepted"`, `last_delivery_event_id` set).
   - **Check G2 (needs input):** Launch 1 question thread in `SCRATCHPAD_PROJECT_ID`. Verify Grok Bot wakes, calls `t3_inbox`, and answers via `t3_pending_request`.
   - **Check G3 (3-thread burst):** Launch 3 fast threads in `SCRATCHPAD_PROJECT_ID` together. Verify 1 coalesced webhook delivery and 1 routine wakeup covering all 3 threads.
   - **Check G4 (reader isolation):** In the interactive Grok Bot chat (not the webhook routine), call `t3_inbox()` with default reader `"default"` and verify the threads read by `reader: "webhook"` are still visible.
   - **Check G5 (unsubscribe):** Ask the disposable bot to call `t3_unsubscribe_webhook({ id })`. Verify row deletion in `devspace.sqlite`.
6. Collect candid retro feedback from the disposable Grok Bot on tool names, schema descriptions, error messages, and `t3_list_webhooks` clarity. Triage feedback from both ChatGPT and Grok Bot against security invariants; fix any genuine defects, add regression tests, redeploy, refresh schemas, and re-verify until both report `NO MAJOR PROBLEMS`.

### Step 4.6: Full disposable teardown and clean-state proof

1. Delete the disposable Grok Bot (`DevSpace Events QA [<RUN_ID>]`) and its webhook routine, and remove the disposable ChatGPT watch or chat.
2. Settle and archive every `[QA-DISPOSABLE-<RUN_ID>]` thread in T3 Code, remove the `t3-events-qa-scratchpad` project from T3 Code, and `rm -rf /tmp/t3-events-qa-scratchpad`.
3. Verify in Svartal's `devspace.sqlite`:
   - Zero rows left in `t3_webhooks` for the disposable QA runs.
   - Revoke any disposable QA OAuth token chain created only for the disposable Grok Bot.
   - `PRAGMA integrity_check;` returns `ok`.
4. Close all temporary T3 Preview and Brave tabs, and clear the macOS clipboard (`pbcopy < /dev/null`) if used.

### Done criteria

- All 4 phases pass `bun run format` and `bun run verify`.
- Live ChatGPT checks C1 through C4 pass against the scratchpad T3 project with server-side SQLite and log confirmation.
- Live disposable Grok Bot checks G1 through G5 pass against the scratchpad T3 project with server-side SQLite and log confirmation.
- Both platform agents report `NO MAJOR PROBLEMS` after retro triage.
- Teardown leaves zero disposable bots, zero scratchpad threads or projects, zero stray subscriptions, `PRAGMA integrity_check;` equal to `ok`, and zero live projects touched.
