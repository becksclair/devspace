# T3 Code push events design

This document explains why DevSpace acts as the push event hub for T3 Code threads, why it delivers coalesced pointer webhooks instead of raw milestone streams, and how it adapts Watercooler v2's compact webhook and MCP `2026-07-28` design while preserving DevSpace's remote-access security invariants. For phased implementation and live verification, read [Plan 024](../plans/024-t3-push-events.md).

## Problem and context

DevSpace already bridges 32 T3 Code orchestration tools and a DevSpace-native `t3_inbox` tool over `/mcp` (see [docs/t3-code.md](t3-code.md)). Remote orchestrators such as ChatGPT and Grok Bot currently have to poll `t3_inbox` or `t3_thread_read` manually to learn when threads finish or ask for input.

A live probe of T3 Code `0.1.16-nightly.20261208.5941` on `http://127.0.0.1:3773/mcp` on 2026-12-09 confirmed that T3 Code implements MCP Events (`2026-07-28`, SEP-3415) for external clients with a read-only `orchestration:read` token. T3 advertises both `capabilities.extensions["io.modelcontextprotocol/events"]` and top-level `capabilities.events`, lists 12 event types (6 thread and PR events plus 6 workflow events when Workflows is enabled), and supports `events/poll`, `events/stream` (SSE), and `events/subscribe` (Standard Webhooks).

Connecting ChatGPT and Grok Bot directly to T3 Code still fails five operational requirements.

1. **Grok Bot cannot subscribe directly to T3 Code.** T3 rejects Stripe-style hex secrets, and Grok Bot routines cannot echo T3's synchronous `{ challenge }` verification handshake. Grok Bot needs an authenticated MCP tool that registers a webhook directly and signs deliveries with `Stripe-Signature`.
2. **T3 Code keeps webhook subscriptions and milestones in memory.** In T3's patched Effect runtime, webhook leases cap at 60 minutes (`DEFAULT_TTL_MS = 15m`, `MAX_TTL_MS = 60m`), and every T3 restart wipes all active subscriptions and the 1,000-milestone ring buffer.
3. **T3 Code OAuth grants expire at 30 days with no refresh token.** An idle subscriber silently stops receiving events at day 30 until a human re-authorizes it.
4. **T3 Code does not delete subscriptions on HTTP 410.** A deleted webhook endpoint stops retrying one delivery, while the subscription stays active until its lease ends.
5. **Direct T3 access bypasses DevSpace's tool allowlist.** Exposing T3 directly opens `t3_project_delete`, `t3_thread_force_stop`, `t3_workflow`, cross-machine `environmentId` calls, and raw tool annotations.

## Architecture

DevSpace consumes T3 Code's local `events/stream` SSE endpoints over loopback using the OAuth token `T3Bridge` already mints, stores subscriptions and cursors in `devspace.sqlite`, coalesces bursts briefly in memory, and delivers signed outbound webhooks to both ChatGPT and Grok Bot from DevSpace's existing `/mcp` endpoint.

```text
T3 Code (127.0.0.1:3773/mcp)
  |  loopback 2026-07-28 events/stream (6 thread and PR streams, persisted cursors)
  v
DevSpace Gateway (/mcp + devspace.sqlite)
  |-- T3EventStreamFollower   atomic ingest, dedup, gap detection, recent_events log
  |-- T3EventStore            4 SQLite tables (webhooks, cursors, recent_events, inbox_cursors)
  |-- T3WebhookDispatcher     in-memory 1.5s/5s coalescer, SSRF-pinned POST, retries, 410 + OAuth cleanup
  |
  |-- ChatGPT                 native 2026-07-28 MCP Events (whsec_, sync challenge, <=7d TTL)
  `-- Grok Bot                flat webhook tools (whsec_ or Stripe-Signature, immediate activation)
```

DevSpace keeps one upstream stream set per gateway process (six thread and PR `events/stream` streams shared across all downstream subscribers). No changes to T3 Code are required.

## Alignment with Watercooler v2

Watercooler v2 (commit `10cb6f2`, `plans/006-first-principles-redesign.md`) replaced a 2,643-line event and webhook subsystem with a 154-line `src/webhooks.ts`, ~180 lines of MCP `2026-07-28` routing in `src/mcp.ts`, and one `webhooks` SQLite table. DevSpace adopts those simplifications directly where they fit, and keeps only the extra guards required by DevSpace's remote-execution security model.

| Design area | Adopted from Watercooler v2 | Intentional divergence for DevSpace |
|---|---|---|
| Signing | One 18-line `signWebhook` (`whsec_` for Standard Webhooks, any other secret as raw UTF-8 key for `Stripe-Signature`), pinned to Watercooler v2's two golden test vectors. | Require a non-empty secret on every subscription so outbound webhooks are always signed. |
| Grok Bot tools | Flat immediate activation (`t3_subscribe_webhook`, `t3_unsubscribe_webhook`, plus read-only `t3_list_webhooks`). No `pending` state, no confirmation code round trip, no `t3.subscription_verification` event, and no Day-25 renewal nudge machinery. | DevSpace callers already pass real OAuth 2.1 or static API key authentication before calling any tool. |
| Subscription table | One unified `t3_webhooks` table with `UNIQUE(principal_key, event_name, url)` and per-tuple `serialize(key, fn)` lock on `events/subscribe` and `events/unsubscribe`. | Store `oauth_chain_id`, filter JSON (`projectIds` / `threadIds`), and redacted last-delivery status for diagnostics. |
| Delivery and retry | Lightweight in-memory retry loop (3 attempts, exponential backoff, stable `Webhook-Id`, `redirect: "manual"`), dropping in-flight retries on process restart because `t3_inbox` recovers state. | Add a 1.5-second in-memory coalescing window (5-second cap) for parallel T3 bursts, delete subscriptions immediately on HTTP `410 Gone`, verify OAuth chain liveness before each POST, and pin outbound sockets against SSRF. |
| OAuth | Real `2026-07-28` stateless request forwarding on `/mcp`. | Keep DevSpace's real OAuth 2.1 (`SingleUserOAuthProvider`) with `chain_id` and `revoked_at` tracking instead of `--dummy-oauth`. |
| Inbox cursors | Per-reader named cursors (`reader`, defaulting to `"default"`) so an ephemeral webhook run reading `t3_inbox({ reader: "webhook" })` never hides completed threads from an interactive chat thread. | Scope cursors by `(principal_key, reader)` so ChatGPT and Grok Bot stay isolated from each other as well. |

### Handling the 30-day idle OAuth window

Watercooler v2 sets `expires_at = NULL` by default on tool-created webhooks, removing sliding TTLs and renewal nudges. DevSpace follows that default (`ttl_ms` is optional on `t3_subscribe_webhook`), while still verifying before delivery that the subscription's `oauth_chain_id` has not been revoked or expired (`DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS` is 30 days in `src/config.ts`). If a Grok Bot is completely idle for more than 30 days, its OAuth grant expires and requires normal re-authorization. Avoiding a Day-25 nudge state machine eliminates persistent nudge counters, special-case delivery branches, and multi-rule routine prompts for an edge case that rarely occurs on an active machine.

## Decision: coalesced pointers over granular pass-through

An arena prototype in `/tmp/arena-t3-mcp-events/synthesized/` tested Direct T3 (A), DevSpace granular pass-through (B1), and DevSpace coalesced pointers (B2) over loopback HTTP, SSE, HMAC-SHA256, and SQLite against simulated ChatGPT and Grok Bot clients (248/248 checks passed in 4.8 seconds).

| Metric (measured in prototype) | Direct T3 (A) | DevSpace granular (B1) | DevSpace coalesced (B2, 1.5 s window) |
|---|---|---|---|
| ChatGPT setup | 6 protocol calls, 4 subs | 7 protocol calls, 5 subs | 3 protocol calls, 1 sub |
| Grok Bot push | Unsupported | Works (1 tool sub) | Works (1 tool sub, 1 routine) |
| 5-thread finish burst in 1.2 s | 5 wakes, 5 tools, 10.1 KB | 5 wakes, 5 tools, 10.4 KB | 1 wake, 1 tool, 4.8 KB, 2 s avg latency |
| Single thread completion | 1 wake, 1 tool, 2.1 KB | 1 wake, 1 tool, 2.2 KB | 1 wake, 1 tool, 1.5 KB, 2 s latency |
| T3 restart + hub offline gap | 2/4 outcomes learned | 4/4 (3/4 without gap sub) | 4/4 with 1 subscription |
| 410 Gone cleanup | 3 more hits, 4 subs left | 1 hit, 4 sibling subs left | 1 hit, 0 subs left |

B2 wins on client efficiency and operational simplicity for three reasons.

1. **T3 milestones contain no thread content.** Even on a single `thread.run_settled`, a granular webhook carries only IDs and outcome, so the woken agent still calls `t3_thread_read`. Granular forwarding saves zero tool calls on single completions while multiplying burst wakeups and LLM turns by N.
2. **One subscription per client simplifies setup, refresh, and cleanup.** ChatGPT manages one `t3.inbox_activity` subscription instead of five and leaves zero orphan sibling subscriptions after a `410 Gone`.
3. **Coalesced pointers absorb bursts, gaps, and future milestone types.** A 1.5-second quiet window (capped at 5 seconds from first arrival) collapses parallel thread completions into one webhook and one `t3_inbox` call. A `truncated: true` gap after a T3 restart folds into the same pointer and resolves through a state read of `t3_inbox`.

### Closing the two B2 blind spots found during prototyping

A snapshot-only `t3_inbox` loses two categories of information that granular webhooks carry.

1. **Event-only milestones.** T3's `pr.watch_wake` carries `pullRequests`, `outcome`, `summary`, and `watchEnded`, and `thread.input_resolved` carries `resolution`. Neither appears in `t3_thread_list` after the moment passes. DevSpace records ingested milestones in a bounded SQLite `t3_recent_events` table and returns event-only entries in `t3_inbox.recentEvents`.
2. **Mid-turn `send_to_user` messages.** Today `t3_inbox` returns only a 300-character preview of the final assistant message on settled threads. Expanding `t3_inbox` to include recent mid-turn assistant updates since the caller's cursor ensures nothing posted mid-turn vanishes once the thread finishes.

T3 Code still emits no milestone while a mid-turn `send_to_user` message is sent. Live mid-turn push requires an upstream milestone in T3 Code; once T3 adds one, DevSpace can include it inside `t3.inbox_activity` without changing client subscriptions.

## Event contract

### Native MCP Events (`2026-07-28`) for ChatGPT

DevSpace's `/mcp` route handles `server/discover`, `events/list`, `events/subscribe`, `events/unsubscribe`, and stateless `2026-07-28` requests alongside existing stateful `2025-11-25` sessions, matching Watercooler v2's routing pattern (`src/mcp.ts:371-432`).

`server/discover` advertises `supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]`, `capabilities.tools: {}`, `capabilities.events: {}`, and `capabilities.extensions["io.modelcontextprotocol/events"]: {}`.

`events/list` returns two event types, both with `delivery: ["webhook"]`.

1. **`t3.inbox_activity`** (default). Fires when actionable T3 activity arrives (`thread.run_settled`, `thread.needs_input`, `thread.guest_request`, `pr.watch_wake`, or a `truncated` upstream gap). Accepts optional `projectIds` (array of T3 project IDs) so a watch or QA run can scope itself to one project. Passive resolutions (`thread.input_resolved`, `thread.guest_request_resolved`) are logged in `t3_recent_events` without firing a standalone wake.
2. **`t3.thread_activity`** (focused watch). Requires `threadIds` (non-empty array). Fires on any non-self-caused milestone for those threads and tells the caller to run `t3_thread_read`.

Webhook payload for `t3.inbox_activity`:

```json
{
	"eventId": "evt_<uuid>",
	"name": "t3.inbox_activity",
	"timestamp": "2026-12-09T15:00:00.000Z",
	"data": {
		"kinds": ["run_settled", "needs_input"],
		"count": 2,
		"truncated": false,
		"next": "Call t3_inbox."
	},
	"cursor": null
}
```

Native subscriptions require a `whsec_` Standard Webhooks secret (24 to 64 decoded bytes in strict base64), pass a synchronous `{ type: "verification", challenge }` echo handshake, serialize concurrent subscribe and unsubscribe calls per `(principalKey, eventName, url)` tuple, reuse the existing `id` on refresh, check `Mcp-Name` mismatch (`-32043`) and verification failure (`-32044`), and clamp TTL between 60 seconds and 7 days (default 24 hours).

### Webhook tools for Grok Bot

When `t3.events.enabled` is true and the `t3` capability is active, DevSpace registers three flat T3 tools modeled on Watercooler v2's `subscribe_webhook` and `unsubscribe_webhook`.

1. **`t3_subscribe_webhook`**: creates or updates an active webhook subscription immediately (upsert by `(principalKey, eventName, url)` reusing the existing `id`). Accepts `url`, `secret` (`whsec_...` for Standard Webhooks or any 32 to 128 character non-empty string such as Grok's 64-character hex secret for `Stripe-Signature`), optional `project_ids`, optional `thread_ids` (selecting `t3.thread_activity` when provided, otherwise `t3.inbox_activity`), and optional `ttl_ms` (omitted means no webhook-level expiry while the OAuth grant remains valid).
2. **`t3_unsubscribe_webhook`**: removes a webhook subscription by `id` or `url`.
3. **`t3_list_webhooks`**: read-only inspection of the caller's active subscriptions, returning `id`, `event_name`, `origin`, filters, `expires_at`, `last_delivery_outcome` (`accepted`, `failed`, or `null`), and `last_delivery_event_id`. Never returns secrets or full callback paths.

## Data model and multi-principal isolation

### OAuth grant chain tracking

DevSpace's `oauth_tokens` table stores `client_id` without a grant chain ID. Because ChatGPT's client metadata document shares one `client_id` (`https://chatgpt.com/oauth/client.json`) across grants, revoking one OAuth session must not disturb unrelated grants of the same `client_id`.

DevSpace adds nullable `chain_id` and `revoked_at` columns to `oauth_tokens` (migrated idempotently via `ALTER TABLE` if missing). Each authorization code exchange generates a UUID `chain_id` and copies it across refresh rotations. `verifyAccessToken` attaches `extra: { chainId }` on `AuthInfo`, and `revokeToken` revokes the entire `chain_id` and deletes matching rows from `t3_webhooks`.

### Principal identity and per-reader `t3_inbox` cursors

Today `T3Bridge` keeps `inboxCursor` and `inboxReported` in process memory shared across all callers. With both ChatGPT and Grok Bot waking on T3 activity, plus interactive chat threads running alongside ephemeral webhook turns, one caller's `t3_inbox` read must not hide updates from another caller or another thread.

Each authenticated request maps to a stable `principalKey`:

- OAuth token with `chainId`: `oauth:<chainId>`
- Legacy OAuth token without `chainId`: `client:<clientId>`
- Static API key: `key:<keyId>`

`t3_inbox` accepts an optional `reader` string (default `"default"`, with `"webhook"` for webhook routines) and reads and updates `t3_inbox_cursors` keyed by `(principal_key, reader)` in SQLite. A read with `projectIds` uses a storage key derived from the caller and the sorted, deduplicated project IDs. Quiet-window suppression consults the all-project cursor and, for a scoped subscription, the cursor for that exact set of projects. When `t3_pending_request` responds to a pending question, an in-memory 10-minute TTL map records `(requestId, principalKey)` so the immediate `thread.input_resolved` milestone from T3 does not clutter that principal's `recentEvents` or trigger a `t3.thread_activity` self-echo.

### SQLite tables (4 tables inside existing `devspace.sqlite`)

| Table | Purpose |
|---|---|
| `t3_upstream_cursors` | Last processed T3 `epoch.seq` cursor and `last_gap_epoch` per upstream stream (6 rows max). |
| `t3_recent_events` | Bounded log of ingested upstream milestones keyed by `milestone_id PRIMARY KEY` (pruned after 7 days). Serves both restart-safe deduplication (`INSERT OR IGNORE`) and `t3_inbox.recentEvents` (`pr.watch_wake`, resolutions). |
| `t3_webhooks` | Unified native (`origin = 'mcp'`) and tool (`origin = 'tool'`) subscriptions with `UNIQUE(principal_key, event_name, url)`, filter JSON, `oauth_chain_id`, optional `expires_at`, and redacted last-delivery telemetry. |
| `t3_inbox_cursors` | Per-`(principal_key, reader)` `cursor_ms` and reported-key JSON. All-project keys are capped at 500. Project-scoped reads retain their keys until the cursor advances. |

Every upstream milestone ingest runs inside one `better-sqlite3` `IMMEDIATE` transaction inserting into `t3_recent_events` (`INSERT OR IGNORE`) and updating `t3_upstream_cursors`. Coalescing timers (`1.5 s` quiet, `5 s` max, with an in-flight `dirty` flag) and 3-attempt exponential retries stay in memory inside `T3WebhookDispatcher`. On graceful shutdown, open coalesced timers flush or drop cleanly, while subscriptions and cursors survive every restart in SQLite and `t3_inbox` reconciles missed wakes.

## Security invariants

1. **Opt-in configuration gate.** Push events are off by default. Enablement requires both `t3.enabled: true` and `t3.events.enabled: true` in `config.json`. Disabling the `t3` capability hides all T3 event methods and webhook tools.
2. **SSRF protection and DNS pinning.** Every outbound webhook POST (verification echo and event delivery) validates the URL before connecting: HTTPS only, no credentials or fragments, rejects DevSpace's own `publicBaseUrl` hostname, rejects all non-global IPv4 and IPv6 ranges (including IPv4-mapped IPv6), pins DNS lookup to validated addresses on the socket, refuses redirects (`3xx` drops immediately), caps response reads at 64 KiB, and enforces a strict per-request timeout. Optional `t3.events.allowedWebhookHosts` restricts callback hostnames further when configured. Loopback HTTP is allowed only under explicit test flags.
3. **Pointer-only payloads.** Outbound webhooks never carry thread transcripts, prompts, code diffs, or secrets. Woken agents fetch content through authenticated MCP tools.
4. **Secret hygiene.** Webhook secrets live only in `devspace.sqlite` (mode `0600` state dir), never appear in `t3_list_webhooks` responses, and are never written to logs.
5. **Authorization coupling.** Before every delivery, the dispatcher verifies that the subscription's `oauth_chain_id` still has an active unrevoked grant (or active static key). Revoked or expired grants delete their subscriptions immediately with zero outbound requests.
6. **Bounded resources.** Per-principal subscription cap (default 10), at most one in-memory coalescing timer per subscription, 3 bounded retry attempts (`5s`, `30s`, `2m`) keeping `Webhook-Id` stable, and immediate SQLite deletion on HTTP `410 Gone`.
7. **No `TOOL_CONTRACT_HASH` drift.** T3 tools and T3 webhook tools run strictly on the gateway host (never across remote nodes), so `src/tool-contract.ts` stays unchanged.

## Configuration

Optional `events` block under `t3` in `~/.devspace/config.json`:

```json
{
	"t3": {
		"enabled": true,
		"events": {
			"enabled": true,
			"quietWindowMs": 1500,
			"maxCoalesceMs": 5000,
			"webhookTimeoutMs": 8000,
			"maxSubscriptionsPerPrincipal": 10
		}
	}
}
```

All fields under `t3.events` default to safe values when omitted (`enabled: false`, `quietWindowMs: 1500`, `maxCoalesceMs: 5000`, `webhookTimeoutMs: 8000`, `maxSubscriptionsPerPrincipal: 10`, optional `allowedWebhookHosts`).

For Grok Bot OAuth through DevSpace, `DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS` must include `grok.com` and `console.x.ai` alongside `chatgpt.com`.
