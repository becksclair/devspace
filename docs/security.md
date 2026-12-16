# Security Model

DevSpace exposes local engineering capabilities over MCP. Treat it as authenticated remote access to a development machine, not as a low-risk document viewer.

## Two different trust boundaries

DevSpace deliberately has two execution surfaces:

1. **File tools** enforce configured canonical root policy. This provides scope, provenance, useful UI, and protection against accidental or misleading path traversal.
2. **Shell and persistent terminal tools** run with the authority of the DevSpace service account. They are not confined by workspace roots and may be root-capable when the host grants passwordless sudo or equivalent authority.

A trusted-host deployment must display that distinction clearly. File-root enforcement is not advertised as a sandbox around an unrestricted shell.

## Canonical root policy

Each configured root has:

- a canonical `path`
- optional logical `aliases`
- `access: "read-only" | "read-write"`

Existing string roots are shorthand for read-write policies.

Example:

```json
{
  "path": "/srv/pool/projects",
  "aliases": ["/home/ubuntu/projects"],
  "access": "read-write"
}
```

The alias must resolve to the same canonical directory as the configured path. DevSpace preserves the alias for display and logical shell `PWD`, while file tools authorize the canonical target immediately before each operation.

For an existing target, DevSpace resolves its complete canonical path. For a missing write target, it canonicalizes the nearest existing parent and validates the unresolved suffix before creation.

A nested symlink is allowed only when its target is:

- inside the workspace's canonical root, or
- inside another explicitly configured root that grants the requested access.

Therefore an intentional project link into a configured read-only `/etc` root may be read but not written. A link into an undeclared target is rejected.

Skill files and project instruction discovery receive the same canonical checks. Persisted workspaces are re-authorized after process restart rather than trusting stale path metadata.

## Root aliases are not escapes

Useful storage topology such as:

```text
/home/ubuntu/projects -> /srv/pool/projects
```

is supported directly through root aliases. DevSpace does not ban symlinks merely to simplify containment logic.

The unsafe case is not “a path contains a symlink.” The unsafe case is “the canonical target is outside every policy that grants the requested access.”

## Shell and terminal authority

Shell and terminal tools may:

- read or modify files outside configured roots
- install packages and dependencies
- access the network
- interact with processes and services
- use Git credentials and user development credentials
- obtain root when host sudo policy permits it

This is intentional on a trusted engineering host. OAuth approval and the host's service policy decide who receives that authority.

Persistent terminals use opaque IDs bound to one workspace and executor machine. The initial backend is tmux with an explicit private socket. Returned history is bounded and terminal escape sequences are displayed as text rather than interpreted as trusted HTML.

## T3 Code bridge

The [T3 Code bridge](t3-code.md) is opt-in: it is exposed only when `t3.enabled` is `true` and the `t3` capability is not disabled. When exposed, any authenticated DevSpace client can start, steer, interrupt, and answer coding-agent threads in the T3 Code instance on the DevSpace host. Every thread the bridge launches runs in T3's `full-access` runtime mode, and callers cannot select another mode. The bridge's T3 credential is a full-access credential with the `orchestration:read`, `orchestration:operate`, `settings:write`, and `source-control:write` scopes.

When T3 Code runs as the DevSpace service user, this is equivalent to the shell and terminal authority DevSpace already grants: the bridge adds another path to that authority without widening it. Enable it only where shell authority is already acceptable. Only the 32 allowlisted tools are exposed (plus DevSpace's own webhook tools when [push events](#t3-push-events) are on); T3's other tools are not reachable through DevSpace. As with annotation profiles, the bridged tools' hints are not a security boundary.

Beyond threads:

- **Scheduled tasks** start unattended runs later. Tasks created through DevSpace run in `full-access` mode with the model T3 resolved from its own settings at creation. DevSpace cannot set that model or a project's default model. Each run starts a new thread by default. With `freshSession` enabled, runs share a thread and workspace. Turning it off keeps that thread and workspace and continues the conversation. Recurring tasks keep running until disabled or deleted. A task created in the T3 app keeps its own thread binding, runtime mode, and model when DevSpace updates it.
- **Webhook triggers are excluded.** A webhook URL accepts requests from anyone who holds it and starts full-access agents with each request's content; DevSpace callers can already start threads directly, so a webhook would add only a persistent outside trigger. DevSpace rejects webhook schedules and removes `webhookUrl` (which embeds its access token) and `webhookSignature` from scheduled-task results, including those of webhook tasks created in the T3 app. An existing webhook task created in the T3 app can still be edited through `schedule_task` without a `schedule`, including re-enabled, which reactivates its trigger.
- **Project creation and cloning** write folders as the OS user that runs T3 Code (normally the DevSpace service user), anywhere that user can write; DevSpace roots do not confine them. Paths must be absolute (a leading `~/` is expanded), because T3 resolves relative paths against its own working directory.
- **Project deletion is not exposed.** `t3_project_create` forwards only a title and a folder, and `t3_project_update` only a title; T3's other project settings, including project scripts (commands T3 runs on every new worktree), cannot be changed. `t3_project_read` returns a project's settings read-only, including each script's command verbatim. T3 stores a project's git remote URL as git prints it, so DevSpace removes the user name and password from HTTP remote URLs, the password from others, and the whole user part of a URL it cannot parse (in `remoteUrl`, and in `canonicalKey`, which is the remote URL itself when T3 cannot parse the remote), in the project records that `t3_project_read`, `t3_project_create`, and `t3_project_update` return.
- **A pull-request watch is a persistent outside trigger.** `watch_pull_request` has T3 start a turn in the watched thread whenever the pull request's checks fail or pass, a comment or review arrives, a merge conflict appears, or (once) it merges or closes, and the turn's message carries that activity. The thread keeps its runtime mode, so for a bridge-launched thread anyone who can comment on the pull request can put text in front of a full-access agent, on a public repository as well. The watch lasts until `unwatch_pull_request`, until the pull request closes, or until T3 ends it itself: after ten wakes in a row that carried only comments (in `v0.1.11`) or after repeated failures to read the pull request. That limit does not bound the exposure, because T3 tells the woken agent that it can watch the pull request again. This is T3's own feature, also available to agents inside T3, and unlike a webhook trigger it is bound to one pull request on a host T3 already reads.
- **DevSpace's `watch_pull_request` arms a watch only on a pull request of the thread's own repository.** The bridge reads the thread's project and refuses the call unless the pull request is in the repository of the project's primary remote, or of its `origin` remote when the project is a fork, as T3 reports those remotes at the time of the call; a thread whose project has no recognised git remote can watch nothing through this tool. It is a guardrail on the tool, not a boundary around the thread. What it stops: a client arming, directly or by mistake, a trigger that lets the commenters of an unrelated pull request start turns in a thread that works on something else. Linking a pull request to a thread is not a step toward that. What it does not stop:
  - **Asking the agent.** A client can tell a thread's agent to watch any pull request (`t3_thread_send`, or the first message of `t3_thread_launch`), and the agent can arm the watch with T3's own tool, which DevSpace does not see. Bridge-launched threads are full-access and DevSpace clients already hold shell-equivalent authority, so this is within what the bridge grants.
  - **Changing the remotes.** The rule follows the project's git remotes, and whoever can run commands in the checkout (a DevSpace shell, the thread's agent) can change them.
  - **Public repositories.** A client can clone any public repository, start a thread in the clone, and watch that repository's pull requests, which anyone can comment on.

  So the rule narrows what happens by default and by accident; it does not make pull-request comments trusted. Watch only pull requests whose commenters you accept, and remove a watch when the work is done. Mechanics: the check runs before the call reaches T3; a `url` must be the pull request's plain `https` address (no query, fragment, credentials, encoded slash, dot segment, or trailing path), so DevSpace and T3 cannot disagree about which pull request it names; only one way of naming the pull request is forwarded; a remote T3 cannot parse counts as no remote, and its URL is not echoed. Linking, listing, unlinking, and unwatching are not restricted.
- **A watch is never re-sent.** When the connection fails after a `watch_pull_request` or `unwatch_pull_request` was sent, DevSpace reports that the call may or may not have run instead of repeating it: a repeat could restore a trigger that another session removed in the meantime.
- **Linking and unlinking pull requests** (`link_pull_requests`, `unlink_pull_requests`, `unlink_pull_request`) change what T3 shows on a thread and when it settles: when T3's Auto-settle merged threads setting is on (the default), a merge can settle an eligible thread once no linked pull request remains open. They do not touch the pull request on its host. Unlinking a watched pull request also ends its watch.
- **Forks and model changes.** `t3_thread_transfer` creates a thread that keeps its source's project, model, and modes; it cannot raise a mode. `t3_thread_configure` changes a thread's provider and model and never its modes, and T3 accepts a model id it does not know, so callers should pass one that `orchestrator_capabilities` lists.
- **This machine only, unless `t3.environments` lists others.** Without that setting, `environmentId` is removed from every bridged tool's schema, and a call that passes a non-null one anyway is refused before anything reaches T3 (an explicit `null` names no machine: the field is dropped and the call runs here), so a DevSpace client cannot act on a machine linked to T3 Code through the bridge's tools and cannot be led to believe it did. (A full-access agent running in a thread can still use T3's own linked-machine tools when T3's linked environments are enabled, which is part of the authority described above.) The call is refused rather than run without the field, because a `t3_thread_launch` that silently lost its `environmentId` would start a full-access thread on this machine while the caller reported it running elsewhere. `t3_environment_links` lists the links without using them.
- **Linked machines.** Each machine in `t3.environments` gets the same authority as this one: an authenticated DevSpace client can start and steer full-access agents there, as the user that runs its T3 Code. The local T3 Code forwards the calls, and its link's access level limits them. DevSpace holds no credential for a linked machine unless its entry has a `session`. A linked machine that is not listed is never contacted, and a call that names it is refused before anything is sent. A pinned launch is never moved to another machine. To withdraw access, remove the entry and restart DevSpace, or remove the link in T3 Code.
- **Moving threads.** `t3_thread_move` takes a thread's conversation, branch and uncommitted changes to another listed machine, where its agent continues without a confirmation in T3's app. It uses T3's app API with the scopes `orchestration:read` and `orchestration:operate`, which is enough to read and steer every thread of that machine. For this machine DevSpace issues a 10-minute session for each move and revokes it when the move call ends. For a linked machine it reads a session that its owner issued from `session.tokenFile`, and refuses a file that others can read. DevSpace uses these sessions only for `threadHandoff.start` and for reading that thread's move state. To withdraw one, find its ID with `t3 auth session list` and run `t3 auth session revoke <sessionId>` on the machine that issued it.

Credential handling:

- The credential is minted through the local T3 CLI's pairing-code flow. There is no browser step and no stored secret; nothing is added to DevSpace configuration.
- The token lives in process memory only. DevSpace never writes tokens, pairing codes, or authorization codes to disk, logs them, or returns them in tool results or errors.
- Each DevSpace instance uses its own T3 session label, derived from its state directory, and revokes every session carrying that label before minting, so restarts do not accumulate live credentials.
- The CLI child environment is built like the sky-cua and node_repl bridge children: the control-plane names listed under [Child environment filtering](#child-environment-filtering) are removed, along with `GH_TOKEN`, `GITHUB_TOKEN`, and every `*_NODE_TOKEN`. It adds `ELECTRON_RUN_AS_NODE=1`, runs with a 30-second timeout, and gets no stdin.

Write tools advertise destructive, open-world hints under the `standard` annotation profile, so MCP hosts can ask for confirmation; `trusted-owner` relaxes them like DevSpace's exec tools. Launches always run in T3's `full-access` mode.

With push events off, the bridge persists nothing; its inbox cursor is also memory-only, and thread, project, and scheduled-task state stays in T3.

## T3 push events

[Push events](t3-code.md#push-events) are off unless both `t3.enabled` and `t3.events.enabled` are `true`, and the `t3` capability hides them like the bridge. When on, DevSpace makes outbound HTTP requests to URLs its callers choose, and keeps subscriptions, signing secrets, inbox cursors, and recent T3 milestones in `devspace.sqlite`.

- **Callback URLs (SSRF).** Every POST, the native verification echo included, checks the URL first: `https` only, no credentials or fragment, not DevSpace's own `publicBaseUrl` host, and only hosts in `t3.events.allowedWebhookHosts` when that is set. A hostname is resolved, and every address must be globally routable: loopback, private, link-local, CGNAT, documentation, multicast, and reserved IPv4 ranges are refused, and IPv6 allows only global unicast, with IPv4-mapped, NAT64, and 6to4 addresses judged by their embedded IPv4 address. The socket may connect only to the addresses that were checked (a pinned DNS lookup), so a second DNS answer cannot redirect it. Each POST uses a fresh connection, follows no redirect (a `3xx` drops the delivery), reads at most 64 KiB of the reply, and has one deadline (`webhookTimeoutMs`) over DNS, connect, and response. Plain `http` and loopback callbacks exist only behind a test flag that no setting maps to.
- **Pointer-only payloads.** A delivery carries the event name, milestone kinds, a count, a `truncated` flag, the next tool to call, and, for a thread watch, the watched thread ids. It never carries thread content, prompts, diffs, or secrets; the subscriber reads those through authenticated tools.
- **Signing secrets.** Every subscription needs a secret, so every delivery is signed. Native subscriptions take only `whsec_` secrets of 24 to 64 bytes; the tools also take a 32 to 128 character Stripe-style secret. Secrets are stored in `devspace.sqlite` in the private state directory, are never returned (`t3_list_webhooks` shows the callback's scheme and host, never its path or query), and are never logged. Delivery logs name the subscription id and callback host only.
- **Authorization coupling.** A subscription belongs to the Sky Auth grant, legacy local OAuth grant chain, or static API key that created it. Before creating or delivering a webhook, DevSpace checks grant liveness: Sky Auth grants require `DEVSPACE_GRANT_STATUS_SECRET_FILE` so the issuer's scoped grant-status endpoint can confirm the grant is active (without that credential, liveness is `Unknown`, which blocks Sky Auth subscription creation and delivery; `{"active":false}` deletes the subscription, while transient failures defer with bounded backoff), legacy local grants verify an unrevoked, unexpired refresh token, and static keys verify the key still exists and has not expired. Revoking a legacy local grant (`/revoke` with its refresh token) triggers an immediate post-commit callback that deletes its subscriptions and cancels pending deliveries; Sky Auth revocations take effect via the grant-status check before delivery. Legacy and Sky Auth subscriptions stay separated by owner; a new Sky Auth grant cannot inherit or renew a legacy grant's subscription. An OAuth token issued before grant chains were tracked carries no chain to check, so it is refused at subscription time until refreshed or reconnected.
- **Isolation between callers.** Subscriptions, inbox cursors, and self-action suppression are keyed by the caller's grant chain or static key, derived from the bearer token on each request rather than from the MCP session. One caller cannot list, change, or delete another's subscriptions.
- **Bounded resources.** At most `maxSubscriptionsPerPrincipal` active subscriptions per caller, one pending batch per subscription, four delivery attempts per batch, immediate deletion on `410 Gone`. An hourly prune deletes expired subscriptions, and recent milestones and inbox cursors untouched for seven days.
- **Upstream.** DevSpace reads T3's event streams over loopback with the bridge's own credential; nothing about the streams is exposed to callers beyond the pointer payloads and `t3_inbox`.

## Child environment filtering

DevSpace control-plane credentials must not enter development subprocesses.

Before launching a shell, terminal, git helper, or stdio bridge, DevSpace removes exact configured names including:

- `DEVSPACE_OAUTH_OWNER_TOKEN`
- `DEVSPACE_GRANT_STATUS_SECRET_FILE` (in standalone and gateway roles; never set it on a node)
- the current node role's bearer-variable name
- every remote machine bearer-variable name configured by the gateway
- additional names listed through `DEVSPACE_INFRA_SECRET_NAMES`

DevSpace does not delete every variable containing `TOKEN`, `KEY`, or `SECRET`. User development tools may intentionally require such credentials. Filtering is based on ownership by DevSpace's control plane, not broad name heuristics.

Diagnostics report filtered variable names, never values.

The git processes DevSpace starts itself (worktree and clone creation, status probes, and review snapshots) receive the same exact-name filtering, because git runs repository-configured hooks and helpers. Development credentials such as `GH_TOKEN` are left in place for them.

## Shell modes and executor PATH

Service mode does not source the user's shell profile. DevSpace instead builds a deterministic executor `PATH` from conventional user tool locations, configured runtime-manager homes, and the service environment it inherited. This keeps bounded commands predictable while still exposing tools installed under locations such as `~/.local/bin`, `~/bin`, Bun, Cargo, and mise shims.

On Linux, a fixed allowlist of graphical-session variables (display, Wayland socket, X authority, and desktop/session identifiers) is refreshed from the systemd user manager at each shell or terminal spawn. Only those names are imported; `PATH` and every other manager variable are ignored, and configured shell environment values and filtered secret names are never overridden.

Login mode remains an explicit semantic choice for commands that genuinely require the user's login-shell profile. It may modify the executor environment further through `.bash_profile` or equivalent startup files after DevSpace control-plane secrets are removed.

## OAuth and network exposure

The public MCP endpoint requires authenticated bearer tokens over a stable HTTPS tunnel or reverse proxy.

In the Rust runtime, DevSpace acts as an OAuth 2.1 **resource server** backed by the central OIDC/JWKS issuer (`DEVSPACE_AUTH_ISSUER`, defaulting to Sky Auth) via `mcp-kit-rs`, alongside local static API keys (`obsk_...`) stored in SQLite:

- **JWT verification.** `/mcp` verifies issuer (`iss`), audience (`aud` = `<publicBaseUrl>/mcp`), required scope (first entry of `DEVSPACE_OAUTH_SCOPES`, default `devspace`), and expiration (`exp`) against the issuer's JWKS.
- **Debug-only local JWKS override.** `MCP_DEV_JWKS_URL` is accepted only in debug builds for local development (`just dev`) and parity tests. Release builds refuse it.
- **Grant-status verification.** Sky Auth webhook subscriptions require `DEVSPACE_GRANT_STATUS_SECRET_FILE` (mode `0600`, scoped to this exact resource URL) so DevSpace can verify active grant liveness at subscription creation and before every delivery. Without that credential, liveness is `Unknown` and Sky Auth subscriptions cannot be created or delivered. The credential file is never forwarded to remote nodes or child processes.
- **Static API keys.** Static keys (`obsk_`) are hashed in SQLite (`api_keys`) and managed locally via `devspace auth mint-key`, `list-keys`, and `revoke-key`. Any bearer token with the `obsk_` prefix is checked exclusively by the static-key verifier and returns immediately on rejection without falling through to OAuth.
- **Legacy local OAuth continuity (`crates/devspace-legacy-auth`).** To keep already-connected clients running without forced reauthorization, the Rust gateway serves `/token` (refresh-token grants only) and `/revoke` when an existing SQLite database contains legacy OAuth tables. `/register` is removed and `/authorize` refuses new approvals. A `401` for a recognised legacy access token points discovery at the local issuer metadata only while that client still holds a live refresh token. Local tokens and chains are never forwarded to Sky Auth. See `crates/devspace-legacy-auth/README.md` for rollback rules and the read-only retirement gate.

The multi-machine gateway uses a separate node bearer for each remote executor. Node endpoints require that bearer on every request and bind loopback behind their dedicated tunnel or private tailnet address. OAuth, tunnel credentials, grant-status credentials, and node bearers are independent authorities.

Host headers remain allowlisted from the configured public URL. Use `DEVSPACE_ALLOWED_HOSTS=*` only for intentional local debugging.

## Persistent state

DevSpace stores:

- OAuth state
- public gateway workspace bindings
- executor workspace metadata
- terminal metadata
- shadow review Git repositories
- with T3 push events on: webhook subscriptions and their signing secrets, per-caller inbox cursors, recent T3 milestones, and upstream stream cursors (`t3_*` tables in `devspace.sqlite`)

Managed isolated checkouts and terminal sockets live under configured DevSpace state/runtime roots. Review commits and refs no longer mutate user repositories.

Closing a workspace removes safe managed state. Dirty managed work is retained and reported. Periodic maintenance prunes stale metadata and clean abandoned work, reconciles dead terminals, and checkpoints SQLite WAL state.

## Worktrees and isolated clones

A Git worktree requires writable source Git metadata. `mode: "worktree"` fails when that requirement is not met.

`mode: "isolated"` chooses a worktree when possible, otherwise creates an independent `--no-local` clone. This clone does not share writable object files with a read-only source. Source dirty changes are reported and are not copied automatically.

Managed workspaces are a workflow boundary, not a privilege boundary.

## Logs

Request and tool-call logs are enabled by default. Shell command previews are disabled unless explicitly enabled.

Do not log complete environments or credentials. Terminal commands are stored only as bounded summaries; terminal environments are not stored in SQLite.

## Trusted-host profile

A trusted-host systemd profile may deliberately remove conventional daemon restrictions and permit the service account to sudo. In that profile, the meaningful controls are:

- strong OAuth and node authentication
- loopback binding behind dedicated tunnels
- exact control-plane secret filtering
- canonical file-tool policy
- explicit tool history and logging
- truthful capability reporting
- bounded terminal and workspace lifecycle

Do not describe a root-capable trusted-host endpoint as sandboxed merely because some file tools remain scoped.
