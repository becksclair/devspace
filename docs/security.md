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
- **This machine only.** `environmentId` is removed from every bridged tool's schema, and a call that passes a non-null one anyway is refused before anything reaches T3 (an explicit `null` names no machine: the field is dropped and the call runs here), so a DevSpace client cannot act on a machine linked to T3 Code through the bridge's tools and cannot be led to believe it did. (A full-access agent running in a thread can still use T3's own linked-machine tools when T3's linked environments are enabled, which is part of the authority described above.) The call is refused rather than run without the field, because a `t3_thread_launch` that silently lost its `environmentId` would start a full-access thread on this machine while the caller reported it running elsewhere. `t3_environment_links` lists the links without using them.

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
- **Authorization coupling.** A subscription belongs to the OAuth grant chain or static API key that created it. Before every delivery attempt, DevSpace re-reads the subscription and checks that the grant still holds an unrevoked, unexpired refresh token, or that the static key still exists and has not expired; otherwise it deletes the subscription and sends nothing. Revoking a grant (`/revoke` with its refresh token) deletes its subscriptions at once and cancels their pending deliveries. An OAuth token issued before grant chains were tracked carries no chain to check, so it is refused at subscription time; reconnecting the client issues a grant that can subscribe.
- **Isolation between callers.** Subscriptions, inbox cursors, and self-action suppression are keyed by the caller's grant chain or static key, derived from the bearer token on each request rather than from the MCP session. One caller cannot list, change, or delete another's subscriptions.
- **Bounded resources.** At most `maxSubscriptionsPerPrincipal` active subscriptions per caller, one pending batch per subscription, four delivery attempts per batch, immediate deletion on `410 Gone`. An hourly prune deletes expired subscriptions, and recent milestones and inbox cursors untouched for seven days.
- **Upstream.** DevSpace reads T3's event streams over loopback with the bridge's own credential; nothing about the streams is exposed to callers beyond the pointer payloads and `t3_inbox`.

## Child environment filtering

DevSpace control-plane credentials must not enter development subprocesses.

Before launching a shell or terminal, DevSpace removes exact configured names including:

- `DEVSPACE_OAUTH_OWNER_TOKEN`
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

The public MCP endpoint requires OAuth approval with the owner password. Keep the owner password private and use a stable HTTPS tunnel or reverse proxy.

DevSpace is its own OAuth 2.1 authorization server, and it owns that code. The owner-approval page, codes, tokens, and registration policy live in `src/oauth-provider.ts`; the protocol endpoints (`/authorize`, `/token`, `/register`, `/revoke`), client authentication, PKCE verification, and CORS handling live in `src/oauth/`. That endpoint layer was ported from the MCP TypeScript SDK's frozen, unmaintained authorization-server helpers, so no upstream release will deliver fixes for it: review changes to `src/oauth/` as changes to the authentication boundary, and keep `src/server-oauth-http.test.ts` passing. Only the discovery documents and `/mcp` bearer-token checking come from the maintained `@modelcontextprotocol/express` package.

Registration and approval rules that clients observe:

- A client that registers `token_endpoint_auth_method: "none"`, or omits the method, is a public client and is issued no secret; it authenticates at `/token` and `/revoke` by `client_id` alone, and PKCE S256 is mandatory for every client. A registration with any other method receives a secret, which expires after 30 days; `client_secret_post` is the only secret-based method the endpoints accept.
- A redirect URI with a fragment or userinfo is rejected at registration with `invalid_redirect_uri`, because `/authorize` never redirects to one.
- A requested `redirect_uri` must match a registered one exactly; for a loopback host (`localhost`, `127.0.0.1`, `[::1]`) only the port may differ (RFC 8252). A requested URI with a fragment or userinfo never matches, and neither does such a URI registered before registration refused it. A mismatch is answered `400` and never redirects.
- `/revoke` acts only on the authenticated client's own tokens. A token issued to another client is answered `200 {}` and left alone, exactly like an unknown token, so the answer does not reveal whether it exists (RFC 7009). Revoking an access token deletes that token only. Revoking a refresh token deletes it and every access token of the same client: tokens record no link to the grant they came from, so a client with several grants loses the access tokens of the others too, and those recover by refreshing with their own refresh tokens, which survive. `token_type_hint` is ignored; the token is looked up by its hash.
- Each OAuth endpoint has one rate limiter, per client address (see `DEVSPACE_TRUST_PROXY` in [Configuration](configuration.md#logging)): `/authorize` 10 requests per minute, `/token` 30 per minute, `/register` 20 per hour, `/revoke` 50 per 15 minutes. Requests with a wrong method count; CORS preflights do not, and neither does a request whose JSON body the server-wide parser rejects before it reaches the endpoint (`400` for malformed JSON, `413` for a body over 100 kB). Every counted response carries `RateLimit-*` headers describing that limit, and a request over it receives `429` with a `too_many_requests` OAuth error body and `Retry-After`. Until 2026-11-13 each endpoint also had a second, 15-minute limiter (`/authorize` 100, `/token` 50); it was removed with the duplicate, so the sustained ceilings are now 150 and 450 requests per 15 minutes per address.
- The approval page's CSRF double-submit cookie is `__Host-devspace-csrf` with `Secure` when the public base URL is https, and `devspace-csrf` without `Secure` on a plain-http base URL, where browsers would refuse the `__Host-` form. The server reads only the name for its scheme.
- A bearer token with the static-key prefix (`obsk_`) that matches no usable static key is still tried as an OAuth access token; if both reject it, the `401` reports the static-key reason (unknown or revoked, expired, or minted for another resource).

Owner-password guessing is bounded by two independent limits. `/authorize` is rate-limited to 10 requests per minute per client IP, which depends on correct proxy attribution (`DEVSPACE_TRUST_PROXY`). In addition, the server counts wrong owner-password approvals process-wide: after 20 failures within 15 minutes, every approval attempt from any client receives `429` with `Retry-After` until the oldest failure leaves the window. Successful approvals and CSRF rejections are not counted. The cap holds even if a misconfigured proxy lets clients choose their `X-Forwarded-For` address; the tradeoff is that a sustained wrong-password flood also delays the owner's own approval for up to 15 minutes. The cap is fixed, not configurable, and resets on restart.

The Saga multi-machine gateway uses a separate node bearer for each remote executor. Node endpoints require that bearer on every request and bind loopback behind their dedicated tunnel. OAuth, tunnel credentials, and node bearers are independent authorities.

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
