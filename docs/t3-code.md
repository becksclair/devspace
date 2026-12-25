# T3 Code orchestration

The T3 bridge lets an MCP host, typically ChatGPT in voice mode on a phone, orchestrate T3 Code on the DevSpace machine through the existing DevSpace connector. The host finds projects and threads by name, starts threads in full-access mode, steers, interrupts, and reads them, answers agent questions, checks an inbox of threads that need you or have finished, and settles threads it has handled. It can also rename threads, create, clone, and rename projects, and schedule tasks that start new threads later. For orchestrator agents that drive T3 through DevSpace (Hermes, Grok Bot, and other MCP clients), it also links pull requests to threads and has a thread's agent watch them, reads and sets a thread's model, forks a thread, and reads a project, a thread's branches and worktrees, and the machines linked to T3. T3 Code's agents do the coding in their own threads; the host stays the orchestrator.

```text
ChatGPT (voice) → devspace-saga.heliasar.com/mcp → Svartal DevSpace gateway
               → T3 bridge → http://127.0.0.1:3773/mcp (T3 Code on Svartal)
```

The bridge is off by default. Enabling it gives authenticated clients
full access to this machine through T3. See [Security](#security).

## Setup

### Requirements

- T3 Code running on the same machine as the DevSpace process that serves the tools. In gateway mode that is the gateway host; remote nodes are not involved.
- The T3 CLI at `~/.t3/bin/t3`. The defaults assume DevSpace runs as the OS user that runs T3 Code.
- Verified against T3 Code `v0.1.18-nightly.20261224.6746` with Claude Haiku. T3 Code ships nightly; run the live suite after T3 updates that touch MCP or auth.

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

[Push events](#push-events) are off until `"events": { "enabled": true }` is added inside the `t3` block. `t3.environments` adds [linked machines](#linked-machines). The other `t3.events` keys (coalescing windows, webhook timeout, subscription cap, callback host allowlist) are in the [Configuration Reference](configuration.md#t3-push-events).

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

## Using the bridge

Check `tools/list` for operations and inputs. If an initial scan shows empty inputs while T3 is starting, refresh the connector once the live schemas load.
A caller outside a T3 thread needs an explicit thread ID. The bridge controls the local T3 instance and, when `t3.environments` is set, the [linked machines](#linked-machines) it lists.
Manage project deletion, machine links, workflow administration and MCP credentials in T3 itself.

### Sending messages and following runs

`t3_thread_list` defaults to unsettled, non-subagent threads across all projects (`settled: false`,
`includeSubagents: false`, `limit: 10`), and each row includes `projectId` alongside `project` when available.
Pass `settled: true` for settled threads, `settled: "all"` for both, and `includeSubagents: true` to include
subagents. When a provider runs a subagent directly,
the list row and `t3_thread_read` detail carry `readOnly: true`. T3 refuses messages to that thread with
`thread_not_sendable`. Use its `parentThreadId` when available to message the parent instead.
A list row or `t3_thread_read` detail with `movedTo` is the copy that a move to another machine left behind. The thread
continues there under `movedTo.threadId`, and the status and settled state of the old copy are out of date.
Pass `archived: true` to list archived threads with their `archivedAt` timestamps. The settled-state
filter defaults to both states for this query.
Pass the launch's `clientRequestId` to `t3_thread_list` to find an active launch after a lost reply.
The usual list filters still apply. A miss can mean the launch is still in flight. With linked machines,
the lookup follows the usual project and machine filters.
Advance with `nextCursor` when present, including after a short or empty page. T3 limits the bytes in a page and can skip a thread whose details are unavailable.

When `t3_thread_send` steers a running turn, `read` says whether the agent has read the message yet.
Other deliveries omit the flag. To follow a launched thread, use `t3_thread_wait` or `t3_inbox`.
DevSpace omits `notifyOnCompletion` from `t3_thread_launch` because only a calling T3 thread can receive the wake.
DevSpace omits `reviewPullRequest` because dedicated review threads have their own PR-driven settlement behavior.
Use the existing PR link and watch tools when orchestrating a review thread through DevSpace.

For `t3_thread_organize` with `action: "snooze"`, omit `snoozedUntil` to snooze indefinitely.

Use `orchestrator_capabilities` with `refresh: true` to recheck the provider catalogs before choosing a model.
When launching a new worktree, omit `workspaceStrategy.baseRef` to use the project's default branch.
For a specific base, name it explicitly and set `startFromOrigin: true` for a remote branch.

### Reading messages

By default, `t3_thread_read` returns the latest six messages in chronological order. For older messages,
pass `earlierPosition` as `beforePosition`. To start at the beginning, pass `afterPosition: -1` and
continue with `afterPosition` set to `nextPosition` while `hasMore` is true. T3 now omits unused
`earlierPosition` and `nextTextOffset` fields. DevSpace keeps both as `null` when absent.

### Connection and retries

After an ambiguous failure, check the thread or project before repeating a change.
A disconnected client can leave a running agent behind.

### Inbox

The inbox excludes settled, archived and snoozed threads, and the copy that a move to another machine left behind. Use a separate reader
for webhook processing so automatic checks do not consume updates intended for a person.

### Linked machines

One DevSpace connection can work with T3 Code on several machines. DevSpace connects only to the local T3 Code, which forwards calls over its own environment links. T3 links are separate from DevSpace nodes: a node is never contacted for T3 because it is a node.

1. Link the other machine in T3 Code on the DevSpace machine, with full access. A link with less access can read that machine's threads, but it can change only the threads it started.
2. List the machine under `t3.environments` by its environment ID, the UUID in its thread links:

   ```json
   {
     "t3": {
       "enabled": true,
       "environments": {
         "0c8a7b7e-2f0d-4c55-9d53-3b5f6f0f1a11": { "label": "build server", "weight": 50 }
       }
     }
   }
   ```

3. Restart DevSpace, refresh the connector, and call `t3_environment_links` to check each machine's status.

DevSpace uses only listed machines. It never contacts another machine linked in T3 Code, and refuses a call that names one. `label` is a name callers may use besides the machine's own. `weight`, from 0 to 100, works like the weights in T3's load balancing settings; 0 means the machine takes work only when a call names it. An entry for the DevSpace machine itself sets only its weight. Without `t3.environments` the tools act on this machine alone and refuse `environmentId`.

| To | Call |
| --- | --- |
| See what runs on every machine | `t3_thread_list({})`; each row has `machine` and `environmentId` |
| Look at one machine | `t3_thread_list({ environmentId: "build server" })` |
| Open a thread from its link | `t3_thread_read({ threadId: "https://app.t3.codes/threads/<environment>/<thread>" })` |
| Start work where there is room | `t3_thread_launch({ projectId, title, message })` |
| Start work on one machine | `t3_thread_launch({ projectId, title, message, environmentId: "build server" })` |
| Move a thread to another machine | `t3_thread_move({ threadId, toEnvironmentId: "build server" })` |

**Identity.** A thread link works wherever a `threadId` does. A bare ID means this machine first. If this machine does not have it, DevSpace asks the others and uses the only one that does. If two have it, or a machine does not answer, the call fails and asks for `environmentId`.

**Shared projects.** Projects on different machines are one shared project when they have the same git remote (`origin`, when there is one) and the same folder inside the repository, as with T3's "repository" grouping. `t3_project_list` shows this as `repository`. Any copy's `projectId` works in lists, launches and the inbox.

**Placement.** Without `environmentId`, a shared project starts on the machine with the highest score, which T3's app also uses: `weight × CPU cores × idle CPU share × free memory share`. Machines above 95% CPU, below 5% free memory, without a load reading, with weight 0, or whose provider cannot run the chosen model are passed over. If none is left, nothing starts. `placement` in the result shows the candidates. T3's app also prefers machines marked as always on; T3 does not report that to DevSpace, so use weights instead. Scratch threads, and launches with attachments, an existing worktree or extra repositories, stay on the project's own machine.

**Pinned work.** A launch with `environmentId` starts there or fails. It is never moved.

**Retries.** Repeat a launch whose result was lost with the same `clientRequestId`, `projectId` and `environmentId`. DevSpace remembers where it sent an automatic launch and sends the retry there. This memory, like T3's own for request IDs, ends when DevSpace restarts, so after a restart look for the thread first.

**Moving a thread.** `t3_thread_move` does what moving a thread in T3's app does, and needs no confirmation there. T3 sends the conversation, the branch and the uncommitted changes, and the thread goes on under a new ID on the other machine, where **its agent continues at once and can spend credits**. The thread left behind only reads, and a subscription to its ID does not follow the move. The result's `state` is `moved`, `moving` when T3 needs longer than 40 seconds, or `waiting` when a move accepted in T3's app starts once the running turn ends. Repeating the call is safe and shows where the thread is. T3 starts a second attempt only when the first one failed, and `earlierFailure` then gives the reason.

T3 refuses to move a thread that is archived, is running a turn, or is not in a git repository with a commit. Both machines must be linked to each other for moves in both directions, and the project's repository must be on both. Pass `projectId` when the other machine has several projects for it.

T3 offers moves only through its app API, which takes a session of the machine the thread leaves. For the DevSpace machine, DevSpace issues one for each move and revokes it afterwards. For a linked machine, issue one there and store it on the DevSpace machine:

1. On the linked machine, issue a session with the `t3` that matches its running server. It prints only the token, and only once:

   ```bash
   t3 auth session issue --ttl 365d --label devspace-move --scope orchestration:read --scope orchestration:operate --token-only
   ```

2. On the DevSpace machine, save the token to a file with mode 0600.
3. Add the file and the address of the linked machine's T3 to its entry, then restart DevSpace:

   ```json
   { "session": { "url": "https://build-server.example.ts.net:3773", "tokenFile": "~/.config/devspace/build-server-session" } }
   ```

DevSpace reads the file on every move, so a replaced token needs no restart. Use an `https` address, or a private path such as an SSH tunnel or a tailnet, because the token travels with the request. Without `session`, threads can move to that machine but not away from it.

**Machines that do not answer.** Combined results carry `partial: true` and list the machine in `unavailable` with its status. The inbox keeps that machine's place, so outcomes from its absence appear once it answers again. A combined read waits at most 8 seconds for a linked machine.

### Scheduled tasks

T3 runs scheduled tasks itself; the bridge creates, updates, lists, runs, and deletes them. Creating a task needs a `projectId`; without it T3 returns `target_required`.

- **Model.** `schedule_task` has no model argument. T3 fixes the task's model when the task is created, from its own settings: the project's default model there, otherwise T3's default model. DevSpace cannot set a project's default model. Expect a scheduled run to cost what T3's own default model costs. When T3's settings hold no default model for the project and none of their own, T3 still refuses the task (see [Troubleshooting](#troubleshooting)).
- **Folder.** In a git repository each new thread gets its own worktree under `~/.t3/worktrees/<folder>/`. Runs that share a thread reuse its worktree. Outside a git repository, runs use the project folder itself.

Tasks created through DevSpace run in `full-access` mode. By default, each run starts a new thread.
With `freshSession` on, each run starts a fresh session in the thread created by the first run.
Turning it off keeps the shared thread and continues its conversation.

Tasks created through DevSpace are never bound to a calling thread, and their creation carries a `clientRequestId`, so a retried creation returns the same `scheduledTaskId`. An update (`scheduledTaskId` given) changes only the fields it names. `run_scheduled_task_now` also runs a disabled task. A task created in the T3 app keeps its own thread binding, runtime mode, and model when DevSpace updates it.

Task results show the effective `sendMode`. New threads and fresh sessions always use `queue`.
Only tasks that continue a conversation can use `auto` to steer a busy turn. Configure that in T3.
DevSpace leaves the stored mode alone on updates. When `lastRunQueued` is true, the message is
still waiting in the thread queue, even if `lastRunStatus` says `running`.

### Pull requests

`watch_pull_request` wakes the thread's own agent and may spend credits. Watches require a pull request in the thread's repository. A link alone does not start a watch.
Name the pull request with `url`, or with `repository` and `number`. T3 would otherwise watch the pull request of the
thread's branch, which can be in another repository, so DevSpace refuses a watch that names none.

### Taking over in the T3 app

Open a returned thread link to continue in the T3 Code mobile app. Thread state lives in T3, so replies, approvals, and settling done in the app are what the orchestrator sees on its next read or inbox check. Approvals can only be granted there.

### Push events

With `t3.events.enabled`, DevSpace follows T3 Code's own event streams over loopback and posts a signed webhook when a thread needs attention, so a remote orchestrator no longer has to poll. T3's milestones carry no thread content, so the webhook is a pointer: it says what kinds of activity happened and which tool to call. Within a turn, `t3_thread_wait` still waits at most 25 seconds.

There are two events:

- **`t3.inbox_activity`** fires when a thread finishes, needs input, or gets a guest request, when a pull-request watch wakes, and after an upstream gap. Answering a question (`thread.input_resolved`, `thread.guest_request_resolved`) does not wake it. Call `t3_inbox({ reader: "webhook" })` with the same `projectIds` if you scoped the subscription.
- **`t3.thread_activity`** fires on any milestone of the threads in `threadIds`, except the resolution of a question the subscriber answered itself. The next step is `t3_thread_read`.

With [linked machines](#linked-machines), both events also cover those machines, a project filter includes the project's copies, and `threadIds` accepts thread links. T3 streams events only for its own threads, so DevSpace checks a linked machine every 15 seconds while a subscription is active. It reports `run_settled` and `needs_input` from there. It cannot see answered questions, guest requests or pull-request wakes on a linked machine.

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

#### ChatGPT

ChatGPT uses native MCP Events. For a new subscription the receiver must
echo the verification challenge. See [push event security](security.md#t3-push-events).

#### Grok Bot: webhook tools

Grok Bot routines cannot echo a verification challenge, so DevSpace also offers three tools that activate a subscription immediately: `t3_subscribe_webhook`, `t3_unsubscribe_webhook`, and `t3_list_webhooks`. To set one up:

1. Create a Grok webhook routine. Tell it to call `t3_inbox({ reader: "webhook" })` when `t3.inbox_activity` arrives.
2. Generate a 64-character hex secret locally with `openssl rand -hex 32`. In a separate routine configuration step, set `signatureHeader` to `Stripe-Signature` and set that secret.
3. Call `t3_subscribe_webhook({ url: "<routine callback URL>", secret: "<the same secret>" })`. If you pass `project_ids` on the subscription, configure the routine to pass the same IDs as `projectIds` to `t3_inbox`.

A tool subscription lasts as long as the caller's authorization unless you set `ttl_ms`. `t3_list_webhooks` shows the creation time in `created_at` and the last recorded delivery time in `last_delivery_at`, both in ISO 8601. Before a delivery is recorded, `last_delivery_at` is `null`.

#### Limits

- Each caller can hold 10 active subscriptions (`t3.events.maxSubscriptionsPerPrincipal`).
- A subscription belongs to the caller that made it. Before creating or delivering a webhook, DevSpace checks grant liveness: Sky Auth grants require `DEVSPACE_GRANT_STATUS_SECRET_FILE` so the issuer's grant-status endpoint can confirm the grant is active (without it, liveness is `Unknown` and Sky Auth subscriptions are blocked), legacy local OAuth grants verify an unrevoked refresh token, and static API keys verify the key still exists. When a grant is inactive (`{"active":false}` or revoked), the subscription is deleted and nothing is sent. Revoking a legacy local OAuth grant deletes its subscriptions immediately; Sky Auth revocations take effect via the grant-status check before delivery. Legacy local subscriptions and Sky Auth subscriptions stay isolated by owner.
- An OAuth token issued before DevSpace tracked grant chains cannot be checked that way, so it cannot subscribe until refreshed or reconnected.
- Callback URLs must be public `https` URLs; see [Security Model](security.md#t3-push-events).

## Offline contract and daily sync verification

The Rust bridge (`crates/devspace-t3`) reuses the checked-in TypeScript snapshots (`src/testing/t3-tools.snapshot.json` and `src/testing/t3-contract-samples.json`) and shared FakeT3 scenarios so daily T3 syncs verify both implementations without running a live T3 server or spending credits:

```bash
bun install --frozen-lockfile
cargo test --locked -p devspace-t3
cargo clippy --locked -p devspace-t3 --all-targets -- -D warnings
bun run tsx scripts/rust-t3/check.ts
```

Any newly added upstream tool fails the Rust snapshot test until explicitly classified in `crates/devspace-t3/src/specs.rs` and `src/t3-bridge.ts`. `.github/workflows/rust-node.yml` runs `scripts/rust-t3/check.ts` in CI on Linux and macOS alongside `cargo test --workspace --locked`. See `scripts/rust-t3/README.md` for the full daily sync procedure.

T3 Code v0.1.18 adds `t3_feedback`. DevSpace keeps it out of the bridge because sending reports to T3 is outside workspace orchestration and may include conversation context.

## Live verification

| Suite | Command | Chain under test |
| --- | --- | --- |
| Live | `bun run test:t3-live` | MCP SDK client → in-process DevSpace → bridge → real T3 Code and real CLI on this machine |
| Deployed | `bun run test:t3-deployed` | MCP SDK client → public DevSpace URL → Svartal gateway → real T3 Code |

The live and deployed suites default to the Claude Haiku model. To run their direct test turns on a different model, set both `DEVSPACE_T3_TEST_PROVIDER` and `DEVSPACE_T3_TEST_MODEL` to the provider instance ID and model ID from T3. The scheduled-task scenario uses T3's own default for the test project.

```bash
DEVSPACE_T3_TEST_PROVIDER=codex DEVSPACE_T3_TEST_MODEL=gpt-6.2-sol bun run test:t3-live
```

The live and deployed suites start real agent turns, which use provider credits. Their threads are titled `DevSpace bridge check <stamp> …` and are settled and archived at the end. They also clone a small public repository into a temporary folder, register it as a project, and schedule and run a task in it; at the end they delete the task, remove the project through their own T3 client (project deletion is not exposed through DevSpace), and delete its folder and the run worktrees. The deployed suite can do this because it runs on the gateway's machine. The suites revoke every T3 session they created, fail if any remain, and fail loudly when T3 is unreachable. They schedule a task in a project that has no default model of its own, so T3's settings must hold a default model; without one that check fails with `Project … has no default model`, which is a setup failure and not contract drift.

The deployed suite runs on the gateway's own machine. It mints a static key named `t3-deployed-check` for two hours and revokes it after the run.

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

**`Thread … was not found. These tools reach only the T3 Code of the machine DevSpace runs on; …`** The thread does not exist on this machine, and `t3.environments` is not set. T3's own text ends with advice to pass an `environmentId`, which DevSpace refuses, so DevSpace replaces it. Find the thread with `t3_thread_search`; if it lives on another machine, set up [linked machines](#linked-machines).

**`watch_pull_request watches only pull requests of the thread's own repository …`** The pull request is in another repository, or the thread's project has no git remote that T3 recognises (see [Pull requests](#pull-requests)). Start the watch from a thread whose project is a checkout of that repository, or link the pull request with `link_pull_requests` and follow it with `list_thread_pull_requests`. If the URL is right and still refused, pass it in its plain form, `https://<host>/<owner>/<name>/pull/<number>`.

**`watch_pull_request needs the pull request itself …`** The call named no pull request, or only a part of one. Pass `url`, or `repository` and `number`.

**`Could not change whether the pull request is watched.`** from `watch_pull_request`. T3 refuses a watch from a thread that is settled or archived. Unsettle the thread with `t3_thread_organize` first; archiving also settles a thread, so an archived one needs `unarchive` and then `unsettle`. Or watch from a thread that is still in use.

**`environmentId is not supported: …`** The call named a machine, but `t3.environments` is not set, so nothing was sent to T3. To act on this machine, repeat the call without `environmentId`; to work on another machine, set up [linked machines](#linked-machines).

**`… is not a machine in t3.environments, so nothing was sent.`** The call or thread link names a machine that DevSpace may not use. The error lists the ones it may.

**A linked machine's status is `not_linked`.** It is in `t3.environments`, but T3 Code on the DevSpace machine has no link to it. Link it in T3 Code with a pairing code from that machine.

**`DevSpace may not move threads away from …`** The machine has no `session` in `t3.environments`. [Add one](#linked-machines).

**`… it refused DevSpace's session, which may have expired. Nothing was moved.`** Issue a new session on that machine and replace the token in its `tokenFile`.

**A linked pull request shows `state: null`, or `unlink_pull_requests` leaves it linked.** T3 has not read the pull request from its host yet. It normally does within a few seconds of linking; it cannot when T3 Code has no access to the pull request's host.

**ChatGPT does not show the T3 tools, or shows an old list.** Refresh the DevSpace connector in ChatGPT. If they are still missing, check that `t3.enabled` is `true` in the `config.json` DevSpace actually reads, that DevSpace was restarted after the change, and that `t3` is not a disabled capability for the instance, the session, or the gateway's local machine.

**A bridge-launched thread is not `full-access`.** This should not happen: the bridge forces the mode on every launch. Disable the bridge, report it with the thread link, and run `bun run test:t3-live`.

**A `t3_bridge_description_rewrite_unmatched` warning in the log.** T3 changed a tool description. Check the connector's current catalog before relying on the affected operation.

**Logs.** DevSpace's request log records the tool name of every call. On Svartal the logs are `~/.local/state/devspace-svartal/gateway.log` and `gateway.err.log`; a standalone server writes to its standard output and error streams as configured by `DEVSPACE_LOG_*`. T3 credential values never appear in them.

## Security

Enabling the bridge lets any authenticated DevSpace client start full-access coding agents on this machine, at once or on a schedule, which is equivalent to DevSpace's shell authority. See [Security Model](security.md#t3-code-bridge). Push events add outbound webhooks to URLs callers choose; see [Security Model](security.md#t3-push-events).
