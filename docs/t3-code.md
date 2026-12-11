# T3 Code orchestration

The T3 bridge lets an MCP host, typically ChatGPT in voice mode on a phone, orchestrate T3 Code on the DevSpace machine through the existing DevSpace connector. The host finds projects and threads by name, starts threads in full-access mode, steers, interrupts, and reads them, answers agent questions, checks an inbox of threads that need you or have finished, and settles threads it has handled. It can also rename threads, create, clone, and rename projects, and schedule tasks that start new threads later. For orchestrator agents that drive T3 through DevSpace (Hermes, Grok Bot, and other MCP clients), it also links pull requests to threads and has a thread's agent watch them, reads and sets a thread's model, forks a thread, and reads a project, a thread's branches and worktrees, and the machines linked to T3. T3 Code's agents do the coding in their own threads; the host stays the orchestrator.

```text
ChatGPT (voice) → devspace-saga.heliasar.com/mcp → Svartal DevSpace gateway
               → T3 bridge → http://127.0.0.1:3773/mcp (T3 Code on Svartal)
```

The bridge is off by default. Design record: [Plan 015](../plans/015-t3-voice-orchestrator-bridge.md).

## How it works

### Credential

The bridge mints its own T3 credential through the local T3 CLI, with no browser step:

1. `t3 auth pairing create` issues a single-use pairing code with a two-minute lifetime and the scopes `orchestration:read`, `orchestration:operate`, `settings:write`, and `source-control:write`.
2. The bridge registers an OAuth client with T3 (`/oauth/mcp/register`, loopback redirect URI, no listener), redeems the pairing code for a `full-access` authorization code (`/oauth/mcp/decision`), and exchanges that code with PKCE for an access token (`/oauth/mcp/token`).

The token is valid for 30 days and has no refresh token. It is kept in memory only, so a restarted DevSpace mints a new one on first use. The bridge also mints again after an HTTP 401 and when fewer than three days remain (or 10% of the token's lifetime, if that is shorter). Minting is single-flight.

Each DevSpace instance labels its T3 sessions `devspace-t3-bridge:<first 10 hex characters of sha256(state directory)>`. Before minting, the bridge revokes every T3 session carrying its label, so restarts leave at most one live session per instance. Pairing codes, authorization codes, and tokens are never logged or returned in tool results.

### Connection and retries

One bridge per DevSpace process serves every MCP session. It connects lazily over Streamable HTTP with a bearer token. T3's origin comes from `t3.url` when set, otherwise from the `origin` field of T3's runtime file, which is re-read on every reconnect.

| Condition | Behavior |
| --- | --- |
| HTTP 401 | Mint a new credential, reconnect, and retry once. A second 401 returns `T3 Code rejected DevSpace's credential.` |
| HTTP 404 on the MCP session (T3 restarted) | Reconnect and retry once. |
| Connection refused, or runtime file missing | Return `T3 Code is not reachable on this machine.` The next call tries again; DevSpace does not need a restart. |
| Any other failure after the request was sent | Reconnect and retry once when the call is a read (`t3_project_list`, `t3_thread_search`, `t3_thread_list`, `t3_thread_read`, `t3_thread_wait`, `list_scheduled_tasks`, `orchestrator_capabilities`, `list_thread_pull_requests`, `t3_worktree_list`, `t3_project_read`, `t3_environment_links`, `t3_thread_transfer` with `status`, and the inbox's own reads), carries `clientRequestId` (launch, send, interrupt, `t3_thread_update`, and scheduled-task creation always do), or sets a thread or project to the given values and answers a repeat as it answered the first attempt (`t3_project_update`, `schedule_task` with `scheduledTaskId`, and `t3_thread_configure`). Repeating such a write leaves the same state only when no other session changed it between the two attempts, which are a reconnect apart. Five tools that also set a value are not retried. `link_pull_requests` and `unlink_pull_request` report what the call changed (`linked` or `alreadyLinked`, `wasLinked`), so a repeat would answer that nothing changed although the first attempt did it. `watch_pull_request` and `unwatch_pull_request` control a trigger that starts agent turns, and a repeat could restore one that another session removed in between. A lost read that DevSpace makes before a watch is reported as `… the watch was not sent.` `t3_pending_request`, `t3_thread_organize`, `t3_queue`, `t3_project_create`, `t3_project_clone`, `run_scheduled_task_now`, `delete_scheduled_task`, `unlink_pull_requests`, and `t3_thread_transfer` with `fork` or `merge_back` are never retried either; they return `T3 Code connection failed during <tool>; it may or may not have run.`, or the unreachable error when an unauthenticated probe of T3's protected-resource metadata (two-second timeout) gets no connection. |

Tool names are fixed. Input schemas come from T3's live `tools/list`, trimmed as described in the tool reference, and the catalog is cached per process and refreshed on every new connection to T3; the first fetch has a three-second budget. When T3 is unreachable, the same 32 names register with loose schemas, so ChatGPT's cached tool list stays stable. After a failed or timed-out fetch, MCP sessions opened during the next 60 seconds get those loose schemas at once, without waiting, while the catalog keeps loading in the background. Once T3 is back, the catalog reloads, and MCP sessions opened after that get the live schemas without a DevSpace restart.

### Full access

Every thread the bridge launches runs in T3's `full-access` runtime mode, the most permissive of `approval-required`, `auto-accept-edits`, `auto`, and `full-access`. The bridge forces `runtimeMode: "full-access"` on every launch and removes `runtimeMode` and `delegatedFrom` from the exposed launch schema, so a caller cannot choose another mode. It also removes and drops `workflowRun` (added in T3 Code `v0.1.12-nightly.20261123.5124`), which T3 sets only on the thread that is a workflow run's agent step. Tool descriptions state that threads you launch always run in full-access mode. Scheduled-task runs are started by T3, also in `full-access` mode (see [Scheduled tasks](#scheduled-tasks)). A fork made with `t3_thread_transfer` keeps its source thread's modes, so a fork of a thread started in the T3 app with another mode keeps that mode. `t3_thread_configure` changes a thread's model and never its modes.

### Inbox

T3 lists threads but keeps no per-caller inbox, so `t3_inbox` is a DevSpace tool. It reads unsettled, unarchived top-level threads, newest first, and drops snoozed threads. DevSpace scans up to 1,000 threads across all projects by default, or up to 1,000 per selected project when you pass `projectIds`.

- **Needs you.** Active threads (`preparing`, `queued`, `starting`, `running`, `waiting`) with a pending request (`pendingRequestCount > 0`). T3 keeps a waiting thread `running`, so the inbox reads the detail of active threads, four at a time. A `question` carries its text and option labels and is answered with `t3_pending_request`. An `approval` can only be granted in the T3 app. Waiting items appear on every call, regardless of the cursor. DevSpace inspects up to the 60 most recent active threads. `needsYouIncomplete` is `true` when a scan hits its cap or some active threads could not be inspected. `uninspected` counts the known active threads left unchecked.
- **New.** Outcomes updated after the cursor, newest first, up to `limit`: `finished` (`completed`), `failed` (`failed`, `rolled_back`), and `stopped` (`interrupted`, `cancelled`). `omitted` counts the outcomes left out by `limit`. The five newest `finished` items carry `preview`, the last assistant message cut to 300 characters. `idle` threads are ignored.
- **Counts.** `running` threads (inspected, nothing pending), and `unsettledBacklog`: unsettled outcomes at or before the cursor, or already listed while the cursor is held back.

Pass `projectIds` to restrict the inbox to a non-empty array of IDs from `t3_project_list`. DevSpace trims whitespace around IDs and ignores duplicates and ordering. The filter applies to `needsYou`, `new`, counts, and `recentEvents` before thread detail reads and result limits. Both row lists include the T3 `projectId` when available, alongside the `project` display name. If a selected project's scan is incomplete, DevSpace holds the scoped cursor so older outcomes can still be found when they enter the scan. A scoped cursor keeps every reported outcome until it can advance.

The cursor is `since` when given, otherwise this process's implicit cursor, otherwise 24 hours ago. A check without `since` moves the implicit cursor to its `checkedAt` once nothing was omitted. When `limit` leaves outcomes out, DevSpace holds the cursor and remembers the outcomes it listed by thread and `updatedAt`. The process-wide, all-project cursor can remember up to 1,000 outcomes. A check with `since` lists outcomes after that time, including ones already listed. It can advance the implicit cursor only when the check covers its full range and leaves no outcomes to page through. To acknowledge a thread, settle it with `t3_thread_organize`. Settling also clears the thread from the T3 app's inbox. Archiving also settles.

```text
{ "needsYou": [{ "threadId", "project", "projectId?", "title", "link", "kind", "requestId?", "questionId?", "question?", "options?", "updatedAt" }],
  "needsYouIncomplete", "uninspected?",
  "new": [{ "threadId", "project", "projectId?", "title", "link", "outcome", "updatedAt", "preview?" }], "omitted",
  "counts": { "running", "unsettledBacklog" }, "since", "checkedAt" }
```

With [push events](#push-events) on (`t3.events.enabled`), the inbox changes in three ways:

- **Cursors per caller, reader, and project set.** DevSpace stores the cursor and previously listed outcomes in `devspace.sqlite` for each authenticated caller, `reader` (default `"default"`), and `projectIds` set. Omitting `projectIds` uses the caller's all-project cursor. Webhook routines use `reader: "webhook"` to keep their reads separate from interactive chats. Cursors survive DevSpace restarts.
- **`recentEvents`.** T3 milestones DevSpace recorded since the cursor, oldest first, up to 100 per call: `pr.watch_wake` (with its `summary`, `pullRequests`, `outcome`, and `watchEnded`), `thread.input_resolved` (with `resolution`), and the other thread milestones. A question the caller answered itself is left out. `recentEventsOmitted: true` means more events are waiting. For an explicit `since`, pass the returned `recentEventsCursor` with the same `since` and project set to read the next page.
- **`updates`.** Each `finished` item carries `updates`, the messages its agent sent with `send_to_user` during the run, since the cursor, so progress posted mid-turn is not lost once the thread finishes.

With push events off, DevSpace keeps the all-project cursor in process memory and tracks filtered cursors by caller and project set. `recentEvents` and `updates` require push events.

### Thread links

Thread list rows, search matches, read results, inbox items, and launch and send results carry `link`, of the form `https://app.t3.codes/threads/<environmentId>/<threadId>`. Every tool description tells the model to find threads with `t3_thread_search` or `t3_thread_list` instead of asking for IDs, to refer to threads by title and project, and to give the link when you may want to open the thread in the T3 app.

### Scheduled tasks

T3 runs scheduled tasks itself; the bridge creates, updates, lists, runs, and deletes them. Creating a task needs a `projectId`; without it T3 returns `target_required`.

As of T3 Code 0.1.11 the project needs no default model of its own and no git repository (0.1.8 refused a project without a default model, and failed the run in a folder that was not a repository):

- **Model.** `schedule_task` has no model argument. T3 fixes the task's model when the task is created, from its own settings: the project's default model there, otherwise T3's default model. DevSpace cannot set a project's default model (see [Not exposed](#not-exposed)). Expect a scheduled run to cost what T3's own default model costs. When T3's settings hold no default model for the project and none of their own, T3 still refuses the task (see [Troubleshooting](#troubleshooting)).
- **Folder.** In a git repository each run gets its own worktree under `~/.t3/worktrees/<folder>/`. In any other folder the run works in the project folder itself.

Each run of a task created through DevSpace starts a new thread (unless the task sets `freshSession`, when runs share the thread the first run made) in `full-access` mode. Tasks created through DevSpace are never bound to a calling thread, and their creation carries a `clientRequestId`, so a retried creation returns the same `scheduledTaskId`. An update (`scheduledTaskId` given) changes only the fields it names. `run_scheduled_task_now` also runs a disabled task. A task created in the T3 app keeps its own thread binding, runtime mode, and model when DevSpace updates it.

### Threads from outside T3

T3 writes its tools for an agent running inside a thread, where "this thread" is the caller. A DevSpace client is outside every thread: T3 gives it the `orchestration`, `worktree`, and `pull-requests` capabilities and no calling thread. Three rules follow.

- **`threadId` is required** wherever T3 would default to the calling thread: `t3_pending_request`, `t3_thread_organize`, `t3_queue`, `t3_thread_update`, the six pull-request tools, `t3_thread_configure`, `t3_thread_transfer`, and `t3_worktree_list`. DevSpace marks it required in each schema and answers `threadId is required. Find the thread with t3_thread_search or t3_thread_list.` without contacting T3.
- **Tools that act as the calling thread are not exposed.** T3 does not serve them to a client outside a thread (see [Not exposed](#not-exposed)).
- **This machine only.** DevSpace removes `environmentId` from every tool's schema and refuses any call that passes a non-null one anyway, before anything reaches T3, with `environmentId is not supported: these tools act only on the T3 Code of the machine DevSpace runs on, so a thread cannot be started or reached on another machine through them. t3_environment_links only lists linked machines. To act on this machine instead, call the tool again without environmentId.` A dropped field would let a thread start on this machine while the caller believes it started on the machine it named. An explicit `null` names no machine and is accepted. `t3_environment_links` reports the links as a status check.

### Pull requests

`link_pull_requests` attaches pull requests to a thread by URL. T3 then shows each one's state on the thread. When T3's **Auto-settle merged threads** setting is on (the default), a merge can settle an eligible thread once no linked pull request remains open; with it off, a merge leaves the thread active. T3 Code `v0.1.15-nightly.20261207.5864` stopped promising settle-on-merge unconditionally in its own tool copy for that reason. `list_thread_pull_requests` returns T3's last known state of each (`open`, `closed`, `merged`, or `null` for the few seconds before T3 first reads it from the host), `unlink_pull_requests` removes every one in the given states, and `unlink_pull_request` removes one by URL (or by repository, number, and host) whatever its state, including one T3 has not read yet. Unlinking a watched pull request ends its watch.

`watch_pull_request` does not notify the caller. It has the thread's own agent watch the pull request: when checks fail, required checks pass, a comment or review arrives, or a merge conflict appears, and once when the pull request merges or closes (since `v0.1.12`, unless the thread's agent merged or closed it with the CLI), T3 sends the thread a message and its agent runs a turn. The watch stays on until `unwatch_pull_request` or until the pull request closes. `until` sets how long T3 keeps the thread working on the watch: `checks` (a new watch's default) until the checks finish, `merged` until the pull request merges or closes or the watch is removed. The watch keeps waking the thread either way. Omitted, an existing watch keeps its value. T3 also ends it after ten wakes in a row that carried only comments (in `v0.1.11`) or after repeated failures to read the pull request, and tells the thread's agent that it can watch again. A pull request that already merged or closed is neither watched nor linked: the call succeeds with `watching: false` and `state` (`merged` or `closed`), and DevSpace removes T3's `next`, which tells the agent in a thread to end its turn (before `v0.1.12`, T3 refused only a merged pull request, and watched a closed one). T3 also refuses a watch from a settled or archived thread (see [Troubleshooting](#troubleshooting)). Follow what the agent did with `t3_inbox` and `t3_thread_read`.

Through DevSpace's `watch_pull_request`, a thread can watch only pull requests of its own repository: the repository of its project's primary git remote, or of its `origin` remote when the project is a fork. The reason is who gets to start turns. A watch delivers pull-request activity, comments included, to the thread's agent, and a bridge-launched thread is full-access. Through this tool, a client can only arm a watch for the commenters of the repository the thread already works in, so it cannot, directly or by mistake, subscribe a thread that works on something else to an unrelated pull request. It is a guardrail on the tool, not a boundary: a client can still ask a thread's agent to watch any pull request with T3's own tool, change a checkout's remotes, or start a thread in a clone of a public repository, and comments are untrusted input in every case (see [Security Model](security.md#t3-code-bridge)). DevSpace refuses every other watch before it reaches T3:

- **Another repository:** `watch_pull_request watches only pull requests of the thread's own repository (<host/owner/name>), and this one is not in it. …`
- **No repository** (a scratch thread, or a project folder without a git remote T3 recognises): `watch_pull_request watches only pull requests of the thread's own repository, and this thread's project has no recognised git remote. …`

Such a pull request can still be linked, listed, and unlinked; only the watch is refused, and `unwatch_pull_request` is never restricted. To decide, DevSpace reads the thread and its project before each watch (two extra T3 reads; a third when T3 has not resolved a newly registered project's repository yet). A `url` must be the pull request's plain `https` address: one with a query, a fragment, credentials, an encoded slash, a dot segment, or anything after the pull-request number is refused, so that DevSpace and T3 cannot read two different pull requests out of it. When `url` is given, `repository`, `number`, and `host` are not forwarded. A watch on an unknown thread fails in that first read, with T3's failure JSON for the thread rather than the pull-request tools' plain text.

## Setup

### Requirements

- T3 Code running on the same machine as the DevSpace process that serves the tools. In gateway mode that is the gateway host; remote nodes are not involved.
- The T3 CLI at `~/.t3/bin/t3`. The defaults assume DevSpace runs as the OS user that runs T3 Code.
- Verified against T3 Code `v0.1.16-nightly.20261210.6030` with Claude Haiku. T3 Code ships nightly; run the live suite after T3 updates that touch MCP or auth.

### Settings

Add a `t3` block to `config.json` in the DevSpace configuration directory (`~/.devspace/config.json` by default):

```json
{
  "t3": {
    "enabled": true,
    "cliPath": "~/.t3/bin/t3",
    "runtimeFile": "~/.t3/userdata/server-runtime.json"
  }
}
```

`enabled` defaults to `false`. `cliPath` and `runtimeFile` are shown at their defaults and can be omitted. `url` has no default; set it (for example `"http://127.0.0.1:3773"`) to pin T3's origin, in which case `runtimeFile` is ignored. Settings are read at startup, and invalid values stop DevSpace from starting; see the [Configuration Reference](configuration.md#t3-code-bridge).

[Push events](#push-events) are off until `"events": { "enabled": true }` is added inside the `t3` block. The other `t3.events` keys (coalescing windows, webhook timeout, subscription cap, callback host allowlist) are in the [Configuration Reference](configuration.md#t3-push-events).

### Enable on Svartal

The gateway reads `config.json` from `<stateDir>/role-config-source/`, which on Svartal links to `~/.devspace/config.json`. Add the block there and restart the gateway:

```bash
launchctl kickstart -k gui/$(id -u)/com.rclair.devspace-gateway
```

Deployment, verification, and rollback steps are in [Svartal gateway](svartal-gateway.md#t3-code-bridge). For a standalone `devspace serve`, edit its `config.json` and restart the server.

### Refresh the connector in ChatGPT

DevSpace registers the T3 tools when an MCP session starts, and ChatGPT caches the tool list. After enabling or disabling the bridge, or updating DevSpace to a version that changes the T3 tools, refresh the DevSpace connector in ChatGPT's settings. Refreshing opens a new MCP session without re-authorizing, and the 32 T3 tools appear, plus the three webhook tools when push events are on. ChatGPT reads `server/discover` and `events/list` during the same refresh.

### Disable

- Set `t3.enabled` to `false` and restart DevSpace. The tools disappear and DevSpace no longer contacts T3.
- Or keep the setting and hide the tools with the `t3` capability: `DISABLED_CAPABILITIES=t3` for the instance, `X-Disabled-Capabilities: t3` for one MCP session, or `t3` in the gateway's local machine `disabledCapabilities`. See [Configuration Reference](configuration.md#t3-code-bridge).

After disabling, the bridge's last T3 session may stay listed in T3 until it expires. Find it with `~/.t3/bin/t3 auth session list --json` (label `devspace-t3-bridge:…`) and revoke it with `~/.t3/bin/t3 auth session revoke <sessionId>` if it should go immediately.

## Usage

Talk about threads by project and title. The orchestrator resolves names to IDs itself.

| You say | The orchestrator uses |
| --- | --- |
| "What's going on?" / "Anything new?" | `t3_inbox` |
| "Start a thread in devspace to fix the CI flake" | `t3_project_list` to find the project, then `t3_thread_launch` |
| "Start a scratch thread to try the new parser" | `t3_thread_launch` with `scratch` |
| "Find the thread about the OAuth refactor" | `t3_thread_search`, then `t3_thread_read` |
| "What's running in devspace?" | `t3_thread_list` |
| "How's it going?" | `t3_thread_read`, or `t3_thread_wait` for a short wait |
| "Tell it to also update the changelog" | `t3_thread_send` |
| "Have it give me the answer as data" | `t3_thread_launch` or `t3_thread_send` with `outputSchema`, then `t3_thread_wait` with `untilOutput` |
| "What's queued on it?" | `t3_queue` |
| "Stop it" | `t3_thread_interrupt` |
| "Answer red" | `t3_pending_request` (`read`, then `respond`) |
| "Mark it done" | `t3_thread_organize` with `settle` |
| "Snooze it until tomorrow" | `t3_thread_organize` with `snooze` |
| "Rename it to parser spike" / "Give it a better title" | `t3_thread_update` with `rename` / `regenerate_title` |
| "Which models can I use?" | `orchestrator_capabilities` |
| "Start the same fix in devspace and in t3-bridge" | `t3_thread_launch` once per thread, each with its own project and model |
| "Make a new project called notes" | `t3_project_create` without `workspaceRoot` (T3 creates a git repository) |
| "Add ~/code/website as a project" | `t3_project_create` with `workspaceRoot` |
| "Clone this repository and make it a project" | `t3_project_clone`, then `t3_project_create` with the clone's folder |
| "Rename the notes project to journal" | `t3_project_update` with `title` |
| "Start it on Haiku" | `orchestrator_capabilities`, then `t3_thread_launch` with `modelSelection` (a project's default model is set in the T3 Code app) |
| "Every weekday at nine, have devspace check for dependency updates" | `schedule_task` |
| "What's scheduled?" | `list_scheduled_tasks` |
| "Run the dependency check now" | `list_scheduled_tasks`, then `run_scheduled_task_now` |
| "Pause it" / "Delete it" | `schedule_task` with `enabled: false` / `delete_scheduled_task` |
| "Attach this PR to the parser thread" | `link_pull_requests` with the thread and the PR URL |
| "Which PRs does it have, and are they merged?" | `list_thread_pull_requests` |
| "Have it babysit its PR" | `watch_pull_request` for a PR of the thread's own repository (T3 wakes the thread's agent on PR activity), later `unwatch_pull_request` |
| "Drop the merged PRs from it" | `unlink_pull_requests` with `states: ["merged"]` |
| "Take that one PR off it" | `unlink_pull_request` with the PR URL |
| "Which model is it on?" / "Switch it to Opus" | `t3_thread_configure`, with `modelSelection` from `orchestrator_capabilities` to change it |
| "Fork it and try the other approach" | `t3_thread_transfer` with `fork`, then `t3_thread_send` to the fork |
| "Which branch and folder is it working in?" | `t3_worktree_list` |
| "What's that project's repository and default model?" | `t3_project_read` |
| "Is my other machine reachable?" | `t3_environment_links` |

### Taking over in the T3 app

Open a returned thread link to continue in the T3 Code mobile app. Thread state lives in T3, so replies, approvals, and settling done in the app are what the orchestrator sees on its next read or inbox check. Approvals can only be granted there.

### Push events

With `t3.events.enabled`, DevSpace follows T3 Code's own event streams over loopback and posts a signed webhook when a thread needs attention, so a remote orchestrator no longer has to poll. T3's milestones carry no thread content, so the webhook is a pointer: it says what kinds of activity happened and which tool to call. Within a turn, `t3_thread_wait` still waits at most 25 seconds.

There are two events:

- **`t3.inbox_activity`** fires when a thread finishes, needs input, or gets a guest request, when a pull-request watch wakes, and after an upstream gap. Answering a question (`thread.input_resolved`, `thread.guest_request_resolved`) does not wake it. Call `t3_inbox({ reader: "webhook" })` with the same `projectIds` if you scoped the subscription.
- **`t3.thread_activity`** fires on any milestone of the threads in `threadIds`, except the resolution of a question the subscriber answered itself. The next step is `t3_thread_read`.

Activity is coalesced per subscription: a delivery goes out 1.5 seconds after the last milestone, and at most 5 seconds after the first, so five threads finishing together are one webhook. A milestone that arrives while a delivery is in flight starts a new window when it completes. DevSpace skips a `t3.inbox_activity` delivery when the caller's all-project `webhook` cursor already covers the latest milestone in the batch. For a project-scoped subscription, the `webhook` cursor for that same project set can also suppress the delivery.

```json
{
  "eventId": "evt_…",
  "name": "t3.inbox_activity",
  "timestamp": "2026-12-09T15:00:00.000Z",
  "data": { "kinds": ["run_settled", "needs_input"], "count": 2, "truncated": false, "next": "Call t3_inbox." },
  "cursor": null
}
```

`kinds` names the milestones (`run_settled`, `needs_input`, `input_resolved`, `guest_request`, `guest_request_resolved`, `pr_watch_wake`), `count` counts them, and `truncated: true` means T3 restarted or DevSpace fell behind, so activity may have been missed and the next read should be a full `t3_inbox`. A `t3.thread_activity` delivery adds `threadIds`. Every delivery carries `Webhook-Id` (stable across retries), `Webhook-Timestamp`, and `X-MCP-Subscription-Id`, and is signed:

- A `whsec_` secret signs [Standard Webhooks](https://www.standardwebhooks.com/): `Webhook-Signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, keyed by the secret's base64-decoded bytes.
- Any other secret signs `Stripe-Signature: t=<timestamp>,v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`, keyed by the secret's UTF-8 bytes.

A delivery is answered by any 2xx. A 429, a 5xx, or a network failure or timeout is retried after 5 seconds, 30 seconds, and 2 minutes (four attempts in all). HTTP `410 Gone` deletes the subscription at once. Any other status, and every redirect, drops that delivery. Retries in flight are lost when DevSpace restarts; subscriptions and the inbox cursors are not, and `t3_inbox` recovers anything missed.

#### ChatGPT: native MCP Events

ChatGPT subscribes through MCP's `2026-07-28` Events extension. DevSpace answers session-less `2026-07-28` requests on `/mcp` alongside ordinary `2025-11-25` sessions:

- `server/discover` advertises `supportedVersions` (`2026-07-28` first), `capabilities.tools`, `capabilities.events`, and `capabilities.extensions["io.modelcontextprotocol/events"]`.
- `events/list` lists the two events, both with `delivery: ["webhook"]`.
- `events/subscribe` takes `name`, `arguments` (`projectIds` or `threadIds`), `delivery: { mode: "webhook", url, secret }`, and `ttlMs`. The secret must be `whsec_` with 24 to 64 decoded bytes. DevSpace first posts a signed `{ "type": "verification", "challenge" }` to the URL and requires a 2xx reply that echoes `challenge`. The lease is clamped to 60 seconds to 7 days (default 24 hours) and returned as `refreshBefore`. Subscribing again with the same event and URL refreshes the lease and keeps the `id`; overlapping calls for the same subscription run one at a time.
- `events/unsubscribe` takes `name` and `delivery.url` and deletes that subscription.
- Errors: `-32043` when the `Mcp-Name` header differs from `name`, `-32602` for an unsupported event, bad arguments, a bad secret, or a refused URL, and `-32044` when the verification echo fails.
- Any other session-less `2026-07-28` request, such as `tools/list` or `tools/call`, runs as one stateless request, answered as JSON or as SSE according to its `Accept` header. A session-less `GET` answers `405` with `Allow: POST`.

#### Grok Bot: webhook tools

Grok Bot routines cannot echo a verification challenge, so DevSpace also offers three tools that activate a subscription immediately: `t3_subscribe_webhook`, `t3_unsubscribe_webhook`, and `t3_list_webhooks` (see the [tool reference](#tool-reference)). To set one up:

1. Create a Grok webhook routine. Tell it to call `t3_inbox({ reader: "webhook" })` when `t3.inbox_activity` arrives.
2. Generate a 64-character hex secret locally with `openssl rand -hex 32`. In a separate routine configuration step, set `signatureHeader` to `Stripe-Signature` and set that secret.
3. Call `t3_subscribe_webhook({ url: "<routine callback URL>", secret: "<the same secret>" })`. If you pass `project_ids` on the subscription, configure the routine to pass the same IDs as `projectIds` to `t3_inbox`.

A tool subscription lasts as long as the caller's authorization unless you set `ttl_ms`. `t3_list_webhooks` shows the creation time in `created_at` and the last recorded delivery time in `last_delivery_at`, both in ISO 8601. Before a delivery is recorded, `last_delivery_at` is `null`.

#### Limits

- Each caller can hold 10 active subscriptions (`t3.events.maxSubscriptionsPerPrincipal`).
- A subscription belongs to the caller that made it. Before every delivery attempt DevSpace checks that the caller's OAuth grant is still active or its static API key still exists. When it is not, the subscription is deleted and nothing is sent. Revoking an OAuth grant deletes its subscriptions at once.
- An OAuth token issued before DevSpace tracked grant chains cannot be checked that way, so it cannot subscribe. Reconnecting the connector issues a new grant that can.
- Callback URLs must be public `https` URLs; see [Security Model](security.md#t3-push-events).

## Tool reference

`readOnlyHint` is as listed. Under the `trusted-owner` annotation profile (Svartal's) every tool advertises `destructiveHint: false` and `openWorldHint: false`, so ChatGPT asks for no confirmations; under `standard`, write tools advertise `destructiveHint: true` and `openWorldHint: true`, as T3 itself does. No other T3 tool is reachable through DevSpace. Every tool drops `environmentId` from its schema and refuses a call that passes a non-null one (see [Threads from outside T3](#threads-from-outside-t3)); forwarded tools pass T3's result through unchanged unless noted. Results carry `structuredContent` and the same JSON as text; no tool declares an output schema. T3 failures are `isError` results whose text is `{"_tag":"OrchestratorMcpFailure","code":…,"message":…}`, or plain text for the pull-request tools. They pass through with one change: where T3 tells the caller to reach a thread on a linked machine by passing its `environmentId`, which every tool here refuses, DevSpace replaces that sentence with `These tools reach only the T3 Code of the machine DevSpace runs on; find the thread with t3_thread_search or t3_thread_list.`

Descriptions are T3's own, adapted for a caller outside a thread (`DESCRIPTION_RULES` in `src/t3-bridge.ts`). Exact rewrites replace the sentences T3 words for an in-thread agent, and a second pass removes any sentence that still contains a word for what a tool must not offer here: `this thread`, `inherit`, `yours`, and `environmentId` for every tool, `webhook`, `URL`, and `T3 Connect` for `schedule_task`, and `task_cancel` for `t3_thread_interrupt`. The second pass matches those words, not T3's sentences, so a rewrite that stopped matching does not bring them back; it is logged as `t3_bridge_description_rewrite_unmatched` (see [Troubleshooting](#troubleshooting)). A rewording that avoids every one of those words is not caught at runtime, and input-schema property descriptions are served as T3 wrote them apart from the fields the bridge removes and the descriptions it replaces (`watch_pull_request` `until`, `t3_thread_wait` `timeoutMs`, and `schedule_task` `schedule`); the unit and live suites check the served `schedule_task` description and schema for webhook text.

| Tool | Read-only | Purpose, defaults, and shaping |
| --- | --- | --- |
| `t3_project_list` | yes | Projects by name and path, oldest first. `limit` 50. Returns `{ projects: [{ projectId, title, workspaceRoot }], nextCursor }`; a project created recently can be on a later page, so follow `nextCursor` to find one by name. |
| `t3_thread_search` | yes | Find threads by title, branch, pull request, project, then message text; skips subagent threads. `limit` 8. Returns `{ matches: [{ threadId, project, title, source, link }] }`. |
| `t3_thread_list` | yes | Recent threads, newest first. All projects unless `projectId` is given; no subagent threads; `limit` 10. Returns `{ threads: [{ threadId, project, title, status, settled, updatedAt, link }], nextCursor, total }`. T3's other row fields are not forwarded, including the sidebar `group` (`{ id, name }`, present only on a grouped thread; added in `v0.1.16-nightly.20261208.5941`, also on `t3_thread_read`): it is T3 app organisation, not something an orchestrator acts on. Nor is `waitingForInput` (nullable boolean, added in `v0.1.16-nightly.20261210.6030`): `t3_inbox` finds threads that need you from each active thread's `pendingRequestCount`. |
| `t3_thread_read` | yes | Without `afterPosition`, `beforePosition`, or `itemId`, the latest `limit` (6) messages, oldest first, `maxCharsPerItem` 1500. Returns `{ thread, items, olderAvailable, earlierPosition }`; `thread` includes `status`, `runtimeMode`, `pendingRequestCount`, `settled`, `archived`, and `link`, and `earlierPosition` is the first returned item's position while earlier items exist, otherwise `null`. With `afterPosition` (exclusive; `-1` starts at the first item), `beforePosition` (the `limit` items just before it; pass `earlierPosition` to page back), or `itemId`, the read is T3's own page with the same defaults and also returns `nextPosition` and `hasMore`. When a returned item is cut off (`textTruncated`), the result also carries T3's `note` on reading the rest: raise `maxCharsPerItem`, or read again with that `itemId` and `textOffset` set to the item's `nextTextOffset`. T3's other `thread` fields are not forwarded, including `pendingQuestionRequestIds` (added in `v0.1.16-nightly.20261210.5992`); `t3_pending_request` lists a thread's questions. |
| `t3_thread_wait` | yes | Wait for a run to finish. `timeoutMs` 20000, at most 25000; DevSpace replaces T3's own `timeoutMs` description (30000, at most 45000 since `v0.1.14-nightly.20261203.5651`) with these values. `untilOutput: true` also waits for the result a run started with `outputSchema` still owes. Returns `{ threadId, runId, status, timedOut, output? }`; `output` is that result, present once the run's agent has submitted it. |
| `t3_inbox` | yes | DevSpace-native inbox (see [Inbox](#inbox)). `since` (ISO-8601), `limit` 1 to 20 (default 8), and optional `projectIds` (non-empty array of project IDs). Rows include `projectId` when available. `omitted` counts outcomes left out by `limit`. With push events on, also `reader` (default `"default"`) and `recentEventsCursor`, and the result adds `recentEvents` and per-item `updates`. |
| `t3_subscribe_webhook` | no | Push events only. Create or update a webhook subscription, active at once. `url` (public `https`), `secret` (`whsec_` with 24 to 64 decoded bytes, or 32 to 128 printable characters for `Stripe-Signature`), optional `project_ids` (`t3.inbox_activity`) or `thread_ids` (`t3.thread_activity`), optional `ttl_ms` (60000 to one year; omitted, it lasts as long as the caller's authorization). The same `url` and event again keeps the `id`. Returns `{ subscription, created }`. DevSpace's own tool. |
| `t3_unsubscribe_webhook` | no | Push events only. Remove the caller's subscription by `id`, or every one to a `url`. Returns `{ removed, ids }`. DevSpace's own tool. |
| `t3_list_webhooks` | yes | Push events only. Returns the caller's active subscriptions as `{ webhooks: [{ id, event_name, origin, url, project_ids?, thread_ids?, created_at, expires_at, last_delivery_outcome, last_delivery_event_id, last_delivery_at }] }`. The URL shows the scheme and host. |
| `t3_thread_launch` | no | Start a thread in a project (`projectId`) or a scratch folder (`scratch`). Always `full-access`; `clientRequestId` added when absent, so the bridge's own retry cannot create a second thread. `outputSchema` (a JSON Schema, with `message`) asks the turn for a result returned as data, read as `output` from `t3_thread_wait`. T3's other launch fields, such as `generateTitle` and `workspaceStrategy.repositories` (which of the project's tracked git folders get a worktree), are forwarded unchanged; `runtimeMode`, `delegatedFrom`, and `workflowRun` are removed. |
| `t3_thread_send` | no | Message a thread. `mode`: `auto` (start, steer, or queue as fits), `queue`, `steer`, `restart`. `clientRequestId` added when absent. `outputSchema` as for `t3_thread_launch`. |
| `t3_thread_interrupt` | no | Stop the running turn; the thread ends `cancelled`. Returns `status: "interrupt_requested"` or `"no_active_run"`. `clientRequestId` added when absent. |
| `t3_pending_request` | no | `list`, `read`, and `respond` to an agent's questions. `threadId` required. `answers` is keyed by question `id` with the chosen option label. Cannot grant approvals. |
| `t3_thread_organize` | no | `settle`, `unsettle`, `snooze` (with `snoozedUntil`), `unsnooze`, `pin`, `unpin`, `archive`, `unarchive`, `mark_unread`. `threadId` required. |
| `t3_queue` | no | A thread's queued messages: `list`, `read`, `edit`, `cancel`, `reorder`, `promote_to_steer`. `reorder` moves a message before `beforeRunId`, or to the end with `beforeRunId: null` (typed nullable since `v0.1.16-nightly.20261208.5941`); `beforeRunId` must be given for `reorder`, a target that is not another queued message fails, and a reorder that changes no queue position fails with `orchestration_error` ("Command produced no domain events."). `threadId` required. |
| `t3_thread_update` | no | Rename a thread (`action: "rename"` with `title`) or regenerate its title (`regenerate_title`). `threadId` required; `clientRequestId` added when absent. |
| `orchestrator_capabilities` | yes | Providers and models T3 can run; the list is short, and `search` finds other models. DevSpace's own description. Returns `{ providers: [{ providerInstanceId, displayName, models: [{ id, label?, options? }], constraints? }] }`; each option has `id`, `values`, and `default`, and `constraints` (kept only when present) says why a provider cannot run now, such as a disabled provider. T3's `favorite: true` on models the user starred in the T3 app (first seen in `v0.1.14-nightly.20261128.5372`) is not forwarded: the compact list keeps what a caller needs to pick and name a model, and surfacing T3's favorites to DevSpace callers is a product decision, not a contract-sync change. |
| `t3_project_create` | no | Register a folder as a project, or, without `workspaceRoot`, have T3 create a git repository at `~/.t3/projects/<title>`. `workspaceRoot` must be absolute or start with `~/` (expanded to the DevSpace user's home folder); `createWorkspaceRootIfMissing` defaults to `true` when it is given, and without it only `title` is forwarded (T3 refuses any other field there). Only `title`, `workspaceRoot`, and `createWorkspaceRootIfMissing` are exposed and forwarded: T3 refuses a default model at creation, and project scripts stay out. |
| `t3_project_clone` | no | Clone a repository into a new or empty folder. `destinationPath` is required, with the same path rule. Register the clone with `t3_project_create`, passing the returned `cwd` as `workspaceRoot`. |
| `t3_project_update` | no | Rename a project. Only `projectId` and `title` are exposed and forwarded; a default model cannot be set (see [Not exposed](#not-exposed)). |
| `list_scheduled_tasks` | yes | Scheduled tasks in one project (`projectId`) or in every project, or one task by `scheduledTaskId`. Since `v0.1.16-nightly.20261210.6030` T3 leaves each task's `prompt` out of a listing unless `scheduledTaskId` is given; read one task to see its prompt. `webhookUrl` and `webhookSignature` are removed from results. |
| `schedule_task` | no | Create a task (no `scheduledTaskId`; see [Scheduled tasks](#scheduled-tasks)) or update one. `schedule.type`: `interval` (`everyMs`, at least 60000), `fixed_time` (`timeOfDay`, optional `weekdays`), or `once` (`runAt`). Creation forces `bindToCurrentThread: false` and adds `clientRequestId` when absent. Webhook triggers are removed from the schema and rejected; `webhookUrl` and `webhookSignature` are removed from results. |
| `run_scheduled_task_now` | no | Start one run now; `taskId` is the task's `scheduledTaskId`. Follow the returned thread with `t3_thread_wait` and `t3_thread_read`. |
| `delete_scheduled_task` | no | Delete a task by `scheduledTaskId`. A missing task returns `task_not_found`. |
| `watch_pull_request` | no | Have a thread's agent watch a pull request of the thread's own repository; any other is refused (see [Pull requests](#pull-requests)). `threadId` required. Name the PR by its plain `https` `url`, or by `repository` and `number` (`host` defaults to the project's). `until`: `checks` or `merged` (see [Pull requests](#pull-requests)). Links the PR first when needed. Never retried. DevSpace's own description. Returns `{ host, repository, number, url, watching, wasWatching, state?, checksState?, snoozedUntil? }`; `snoozedUntil` (since `v0.1.16-nightly.20261210.6030`) says until when a snoozed thread stays out of the inbox, and `checksState` (`passing`, `failing`, or `pending`, since `v0.1.12-nightly.20261123.5124`) is present only when a watch starts and the host reported a checks state then. A PR that already merged or closed is neither watched nor linked; the result then has `watching: false` and `state` (`merged` or `closed`), and T3's `next` (an instruction to end the calling agent's turn) is removed. |
| `unwatch_pull_request` | no | Stop a thread's watch; the PR stays linked. `threadId` required; the PR is named by `url`, or by `repository`, `number`, and `host`, in any repository. A review URL of a forge T3 does not recognise is accepted when `repository` and `number` are also given (since `v0.1.15-nightly.20261207.5864`); T3 keys it by the URL's host. Never retried. DevSpace's own description. Same result shape, without `checksState`; a PR that was never watched returns `wasWatching: false`. |
| `link_pull_requests` | no | Link one or more PRs to a thread by `urls`. `threadId` required. Returns `{ linked, alreadyLinked, linkedCount, invalidUrls? }`; `linked` and `alreadyLinked` group PR numbers by `host` and lower-cased `repository`, and `invalidUrls` lists URLs that are not pull requests. T3's `next` (an instruction to the agent inside a subagent thread) is removed. |
| `list_thread_pull_requests` | yes | A thread's linked PRs. `threadId` required; `states` filters; 50 per page, `cursor` from `nextCursor`. Returns `{ pullRequests: [{ host, repository, number, url, source, watching, state, title, headBranch, baseBranch, isDraft, stack }], chains, nextCursor }`. `state` is T3's last sync, not a live read of the host. |
| `unlink_pull_requests` | no | Unlink a thread's PRs whose last known state is in `states`. `threadId` required. PRs with no known state stay linked; unlink one of those, or any single PR, with `unlink_pull_request`. Returns `{ unlinked: [{ host, repository, state, numbers }], unlinkedCount, remaining }`. |
| `unlink_pull_request` | no | Unlink one PR from a thread, named by `url`, or by `repository`, `number`, and `host`, whatever its state. A review URL of a forge T3 does not recognise is accepted when `repository` and `number` are also given (since `v0.1.15-nightly.20261207.5864`); T3 keys it by the URL's host. `threadId` required. Returns `{ host, repository, number, wasLinked }`; a PR that was not linked returns `wasLinked: false`. A watch on the PR ends with its link. Use `unlink_pull_requests` to clear every PR in given states. |
| `t3_thread_configure` | no | Without `modelSelection`, read `{ threadId, modelSelection, runtimeMode, interactionMode }`. With `modelSelection` (`{ instanceId, model, options? }` from `orchestrator_capabilities`), set the thread's provider, model, and options and return `{ sequence }`. `threadId` required. T3 rejects an unknown provider and accepts any model id, so pass one that `orchestrator_capabilities` lists. |
| `t3_thread_transfer` | no | `fork`: copy a thread into a new idle thread with the same project, model, and modes; `merge_back`: merge its context into a related thread in the same project (`targetThreadId`); both return `{ sequence, targetThreadId }`. `status`: `{ transfers: [{ id, sourceThreadId, targetThreadId, status }] }` for the thread as source or target. `threadId` (the source) required. A fork runs nothing until it gets a message with `t3_thread_send`. |
| `t3_worktree_list` | yes | Branches of a thread's repository and where each is checked out. `threadId` required; `limit` 50 (at most 200); `query` filters by name. Returns `{ refs: [{ name, isRemote, current, isDefault, worktreePath }], isRepo, hasPrimaryRemote, nextCursor, totalCount }`; a folder that is not a repository returns `isRepo: false` and no refs. |
| `t3_project_read` | yes | One project's full record by `projectId`: `{ id, title, workspaceRoot, repositoryIdentity, defaultModelSelection, scripts, trackedFolders, … }`; `trackedFolders` lists the project's extra git folders, including the nested repositories T3 discovered (`discovered: true`). `t3_project_list` returns only titles and folders. Credentials in the remote URLs under `repositoryIdentity` are removed (also from `t3_project_create` and `t3_project_update` results). |
| `t3_environment_links` | yes | The machines linked to this T3 Code: `{ environmentId, links: [{ environmentId, label, status, access, expiresAt, lastError }] }`, with `status` `reachable`, `unreachable`, or `expired`. DevSpace's own description; T3's `notListed` hint (it names a linking tool that is not exposed) is removed. |

Since T3 Code `v0.1.16-nightly.20261210.6030`, `modelSelection` on `t3_thread_launch` and `t3_thread_configure` (and T3's `defaultModelSelection`, which DevSpace does not forward) requires a string `instanceId` alongside `model`, and the untyped `provider` field is gone. An MCP session opened against T3's live catalog refuses a selection without `instanceId` before it reaches T3 (one opened while T3 was unreachable has the loose schemas, and T3 refuses it); pass a provider's `providerInstanceId` from `orchestrator_capabilities`. T3 Code `v0.1.14-nightly.20261130.5479` advertises an object for `modelSelection.options` on `t3_thread_launch` and `t3_thread_configure`. Both handlers also accept the `[{ id, value }]` array returned by T3, or `null` to omit or clear options. DevSpace accepts all three so the model selection returned by a read can be passed back to either tool. When replaying a launch, T3 returns the existing thread's model selection. Thread rename keeps the first nonblank line, and a `t3_thread_read` text offset inside a surrogate pair backs up to the start of that character.

### Not exposed

- **Batch launch (`create_threads`).** T3 serves it only to agents inside a thread; a client outside one is told the tool does not exist. Start several threads with repeated `t3_thread_launch` calls.
- **Project deletion (`t3_project_delete`).** Kept out of the voice surface; delete projects in the T3 Code app.
- **Webhook triggers for scheduled tasks.** A webhook URL accepts requests from anyone who holds it and starts full-access agents with each request's content. DevSpace callers can already start threads directly, so a webhook would add only a persistent outside trigger. Set webhooks up in the T3 Code app.
- **A project's default model.** T3 refuses one at creation. From `v0.1.11-nightly.20261119.4954` T3 stored one given to `t3_project_update` on the project record, which it no longer read once project settings had moved into its server settings (as on Svartal), so the update changed nothing and DevSpace stopped exposing the field. Since `v0.1.12-nightly.20261124.5204` (T3 #42297) T3 saves it in its server settings again and applies it. The field stays out: re-exposing it would let DevSpace clients change the model that threads and scheduled tasks later created in the project without an explicit model inherit, which [Security Model](security.md#t3-code-bridge) says they cannot, so it is a decision for the operator, not a contract-sync change. Set the default model in the T3 Code app, or pass `modelSelection` to `t3_thread_launch`. The bridge drops the field before forwarding, and the unit suite checks that only `projectId` and `title` reach T3; the live suite checks that T3 saves the field and reports it in the update result and `t3_project_read`.
- **Other project settings** (scripts, tracked folders, workspace root, icon, archiving, and the like). `t3_project_create` takes only a title and a folder, and `t3_project_update` only the title; change the rest in the T3 Code app. `t3_project_read` shows them. `trackedFolders` (added to both tools in T3 Code `v0.1.12-nightly.20261121.5064`) stays out with them: it points a project's future worktrees at other folders, which is project configuration like the workspace root.
- **Single pull-request link (`link_pull_request`).** `link_pull_requests` links one as well as several.
- **Pull-request and CI actions of the calling thread** (`pull_request_create`, `pull_request_list`, `pull_request_read`, `pull_request_update`, `pull_request_respond`, `pull_request_review`, `pull_request_merge`, `ci_logs`, `ci_rerun`; added in T3 Code `v0.1.11-nightly.20261119.4954`). They act on the calling thread's branch or repository, take no `threadId`, and T3 refuses them from a client outside a thread with `Pass threadId: …`, so DevSpace has no thread to name. A thread's own agent uses them; ask it with `t3_thread_send`. The live suite fails if one starts taking `threadId`.
- **Workflow runs (`t3_workflow`; added in T3 Code `v0.1.12-nightly.20261123.5124`).** It starts, signals, resumes, and cancels T3's durable workflow runs, answers their questions, writes their store, and lists their hooks, the URL paths that start runs from outside. That is a kind of authority the bridge does not grant today: hooks are persistent outside triggers like the excluded webhook triggers, and a workflow's agent steps can run on a linked machine (each step carries an `environmentId`). Exposing it is a decision for the operator, not a contract-sync change. Start threads with `t3_thread_launch`, or run workflows in the T3 Code app.
- **Tools that act as the calling thread** (`t3_worktree_status`, `t3_worktree_handoff`, `delegate_task`, `task_status`, `task_cancel`, and the like). T3 does not serve them to a client outside a thread.
- **Other machines.** `environmentId` is removed from every tool and refused when passed with a value, and `t3_environment_link` and `t3_environment_unlink` are not exposed; link machines in the T3 Code app.
- **Force stop (`t3_thread_force_stop`; added in T3 Code `v0.1.16-nightly.20261208.5941`).** It force-stops a thread's run after it ignores a stop by terminating the thread's agent process; a provider session that other working threads share is detached from the thread rather than killed, and the result names those threads (`outcome` `killed`, `released`, `releasing`, or `shared`, with `sharedWithThreadIds`). Terminating an agent process goes beyond the start, steer, and interrupt authority in [Security Model](security.md#t3-code-bridge), so exposing it is a decision for the operator, not a contract-sync change. Stop a turn with `t3_thread_interrupt`, and force-stop a stuck run in the T3 Code app.
- **Thread groups (`t3_thread_group`; added in T3 Code `v0.1.16-nightly.20261210.5992`).** It puts a thread in a T3 app sidebar group (`{ id, name }`, shared across projects and machines) or takes it out. That is T3 app organisation, not something an orchestrator acts on, and the bridge does not forward a thread's `group` either.
- **Thread handoff (`t3_thread_handoff`).** T3 lists it to outside clients but requires a calling thread to propose moving it to a linked machine.
- **Thread import (`t3_thread_import`).** T3 serves the receiving half of handoff only to linked environments.
- **Read MCP servers (`t3_mcp_servers_read`).** Literal environment values, headers, and URLs can carry credentials.
- **Update MCP servers (`t3_mcp_server_update`).** Changes which commands and servers T3 gives future agents, so manage these settings in T3.

## Verification

| Suite | Command | Chain under test |
| --- | --- | --- |
| Unit | `bunx tsx src/t3-bridge.test.ts` | Bridge module against the fake T3: credential, retries, shaping, inbox, secret hygiene |
| End-to-end | `bunx tsx src/t3-e2e.test.ts` | MCP SDK client → DevSpace `/mcp` in serve and gateway modes → bridge → fake T3 over HTTP with its OAuth and a fake CLI process |
| Push events, unit | `bunx tsx src/t3-events-webhooks.test.ts` | Signing golden vectors, pinned POST, verification echo, and the dispatcher's coalescing, retries, and deletions under a manual clock |
| Push events, end-to-end | `bunx tsx src/t3-events-e2e.test.ts` | Fake T3 event streams → DevSpace in serve and gateway modes → signed webhooks to loopback ChatGPT and Grok Bot receivers, with real OAuth grants |
| Live | `bun run test:t3-live` | MCP SDK client → in-process DevSpace → bridge → real T3 Code and real CLI on this machine |
| Deployed | `bun run test:t3-deployed` | MCP SDK client → public DevSpace URL → Svartal gateway → real T3 Code |

The live and deployed suites default to the Claude Haiku model. To run their direct test turns on a different model, set both `DEVSPACE_T3_TEST_PROVIDER` and `DEVSPACE_T3_TEST_MODEL` to the provider instance ID and model ID from T3. The scheduled-task scenario uses T3's own default for the test project.

```bash
DEVSPACE_T3_TEST_PROVIDER=codex DEVSPACE_T3_TEST_MODEL=gpt-6.2-sol bun run test:t3-live
```

`bun run test` includes the unit, end-to-end, and push events suites. The fake T3 serves the captured `tools/list` and result shapes in `src/testing/`. The unit suite fails when a description rewrite no longer matches the captured `tools/list`, and the live suite fails when one no longer matches real T3. The live suite also asserts that real T3 still matches the fake's contract (tool names and properties, error codes, HTTP failure modes, list and read fields and paging, CLI output) and fails on any mismatch; run it before merging bridge changes and after T3 updates. Run the deployed suite after each deployment; it reads `publicBaseUrl` from `config.json` and the owner token from `auth.json` in the DevSpace configuration directory (`DEVSPACE_CONFIG_DIR`, default `~/.devspace`; `DEVSPACE_PUBLIC_BASE_URL` and `DEVSPACE_OAUTH_OWNER_TOKEN` override them). DevSpace keeps at most 500 registered OAuth clients and refuses registration beyond that, so the suite reuses one client: it caches the client, its refresh token, and the OAuth metadata in `~/.local/state/devspace/t3-deployed-check.json` (directory `0700`, file `0600`, never printed), obtains each run's access token with the refresh-token grant (storing the rotated refresh token), and registers a new client through DevSpace's public OAuth flow with the owner token only when the cache is missing, belongs to another `publicBaseUrl`, or its refresh fails. At the end it revokes the access token and keeps the refresh token. It prints whether the client was reused or newly minted, and the refresh token's expiry when DevSpace reports it.

The live and deployed suites start real agent turns, which use provider credits. Their threads are titled `DevSpace bridge check <stamp> …` and are settled and archived at the end. They also clone a small public repository into a temporary folder, register it as a project, and schedule and run a task in it; at the end they delete the task, remove the project through their own T3 client (project deletion is not exposed through DevSpace), and delete its folder and the run worktrees. The deployed suite can do this because it runs on the gateway's machine. The suites revoke every T3 session they created, fail if any remain, and fail loudly when T3 is unreachable. They schedule a task in a project that has no default model of its own, so T3's settings must hold a default model; without one that check fails with `Project … has no default model`, which is a setup failure and not contract drift.

## Troubleshooting

**`T3 Code is not reachable on this machine.`** T3 Code is not running, or its runtime file is missing or names a stale origin. Start T3 Code, check `origin` in `~/.t3/userdata/server-runtime.json`, or set `t3.url`. The next call retries without a DevSpace restart.

**`T3 Code rejected DevSpace's credential.`** T3 refused a freshly minted credential. As the DevSpace user, check that the CLI works and lists the bridge's session (label `devspace-t3-bridge:…`):

```bash
~/.t3/bin/t3 --version
~/.t3/bin/t3 auth session list --json
```

An Electron `CompileAndCall` warning on stderr is harmless. If the launcher reports that T3 Code has moved, open the T3 Code app once to rewrite it. Restarting DevSpace forces a fresh mint on the next call. If T3 changed its auth model, the live suite fails at the credential step.

**`T3 Code credential setup failed: …`** Minting a credential failed before anything was sent to T3. The rest of the message names the step, for example `T3 CLI not found at <path>.`, `T3 CLI auth pairing create exited with 1.`, `T3 CLI auth session list timed out after 30 seconds.`, or `T3 Code token exchange failed with HTTP 400.` Check `t3.cliPath` and run the CLI commands above as the DevSpace user. The next call tries again.

**`T3 Code connection failed during <tool>; it may or may not have run.`** The connection failed after the request was sent, and the call is not one the bridge retries (see [Connection and retries](#connection-and-retries)), or its one retry failed too. Check the result with `t3_thread_read`, `t3_project_list`, `list_scheduled_tasks`, or, for a watch, the `watching` flag in `list_thread_pull_requests`, before repeating the call.

**`Project … has no default model, so this caller cannot pick one for it.`** `schedule_task` found no default model for the project in T3's settings and no default model for T3 itself. Set a default model in the T3 Code app's settings and create the task again.

**`workspaceRoot must be an absolute path (or start with ~/), not "…".`** T3 resolves a relative path against its own working directory, the home folder, so DevSpace rejects relative `workspaceRoot` and `destinationPath` values. Pass an absolute path or one starting with `~/`.

**`Pass threadId: this MCP client is not running inside a T3 thread.`** T3's own refusal for a tool that needs a thread. DevSpace requires `threadId` before forwarding, so this appears only when a tool reached T3 without one; update DevSpace if T3 added a thread-bound tool.

**`Thread … was not found. These tools reach only the T3 Code of the machine DevSpace runs on; …`** The thread does not exist on this machine. T3's own text ends with advice to pass an `environmentId`, which DevSpace refuses, so DevSpace replaces it. Find the thread with `t3_thread_search`; if it lives on another machine, use a DevSpace that runs there.

**`watch_pull_request watches only pull requests of the thread's own repository …`** The pull request is in another repository, or the thread's project has no git remote that T3 recognises (see [Pull requests](#pull-requests)). Start the watch from a thread whose project is a checkout of that repository, or link the pull request with `link_pull_requests` and follow it with `list_thread_pull_requests`. If the URL is right and still refused, pass it in its plain form, `https://<host>/<owner>/<name>/pull/<number>`.

**`Could not change whether the pull request is watched.`** from `watch_pull_request`. T3 refuses a watch from a thread that is settled or archived. Unsettle the thread with `t3_thread_organize` first; archiving also settles a thread, so an archived one needs `unarchive` and then `unsettle`. Or watch from a thread that is still in use.

**`environmentId is not supported: …`** The call named a machine. DevSpace's T3 tools act only on the T3 Code of the machine DevSpace runs on, and nothing was sent to T3. To act on this machine, repeat the call without `environmentId`; to work on another machine, connect to a DevSpace that runs there.

**A linked pull request shows `state: null`, or `unlink_pull_requests` leaves it linked.** T3 has not read the pull request from its host yet. It normally does within a few seconds of linking; it cannot when T3 Code has no access to the pull request's host.

**ChatGPT does not show the T3 tools, or shows an old list.** Refresh the DevSpace connector in ChatGPT. If they are still missing, check that `t3.enabled` is `true` in the `config.json` DevSpace actually reads, that DevSpace was restarted after the change, and that `t3` is not a disabled capability for the instance, the session, or the gateway's local machine.

**A bridge-launched thread is not `full-access`.** This should not happen: the bridge forces the mode on every launch. Disable the bridge, report it with the thread link, and run `bun run test:t3-live`.

**A `t3_bridge_description_rewrite_unmatched` warning in the log.** T3 reworded a tool description that the bridge rewrites; the entry names the tool and the rewrites that no longer match. The tool still works. Sentences that contain the words listed under [Tool reference](#tool-reference) are still removed, so the description may have lost a useful sentence; a reworded sentence that avoids those words is served as T3 wrote it, so read the description DevSpace now serves for instructions it does not support. Run `bun run test:t3-live`, then update `DESCRIPTION_RULES` in `src/t3-bridge.ts` and refresh `src/testing/t3-tools.snapshot.json`.

**Logs.** DevSpace's request log records the tool name of every call. On Svartal the logs are `~/.local/state/devspace-svartal/gateway.log` and `gateway.err.log`; a standalone server writes to its standard output and error streams as configured by `DEVSPACE_LOG_*`. T3 credential values never appear in them.

## Security

Enabling the bridge lets any authenticated DevSpace client start full-access coding agents on this machine, at once or on a schedule, which is equivalent to DevSpace's shell authority. See [Security Model](security.md#t3-code-bridge). Push events add outbound webhooks to URLs callers choose; see [Security Model](security.md#t3-push-events).
