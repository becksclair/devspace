<p align="center">
  <picture>
    <img src="docs/assets/devspace-logo-light.png" alt="DevSpace logo" width="140">
  </picture>
</p>

<h1 align="center">DevSpace</h1>

<p align="center">Bring a Codex-style coding workflow to ChatGPT.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@waishnav/devspace"><img alt="npm" src="https://img.shields.io/npm/v/%40waishnav%2Fdevspace?style=flat-square" /></a>
  <a href="https://github.com/Waishnav/devspace/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Waishnav/devspace/ci.yml?style=flat-square&branch=main" /></a>
  <a href="https://github.com/Waishnav/devspace/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/npm/l/%40waishnav%2Fdevspace?style=flat-square" /></a>
</p>

[![DevSpace connected to ChatGPT](docs/assets/devspace-screenshot.png)](docs/assets/devspace-screenshot.png)

**Give ChatGPT a secure connection to your own machine and Turn ChatGPT into Codex**

DevSpace is a self-hosted MCP server that lets ChatGPT read, edit, search, and run code in your real local projects — your files, your tools, your terminal — without uploading anything to a third party. You run it on your machine, expose it through a tunnel you control, and approve the connection with a password only you have.

## Installation

DevSpace requires Node `>=24 <27` and Bun `>=1.4`. Node 24 LTS is recommended.

Install the DevSpace CLI:

```bash
bun install -g @waishnav/devspace
# or: npm install -g @waishnav/devspace
```

Then initialize and start the server:

```bash
devspace init
devspace serve
```

Or run it without a global install:

```bash
npx @waishnav/devspace init
npx @waishnav/devspace serve
```

During setup, DevSpace asks for:

- the local project folders ChatGPT is allowed to open through DevSpace
- the local port, usually `7676`
- your public HTTPS base URL from Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or
  another reverse proxy

Use the public origin without `/mcp` during setup:

```text
https://your-tunnel-host.example.com
```

You will configure your MCP client with the public `/mcp` URL after setup.

When the client connects, DevSpace opens an Owner password approval page. Enter
the Owner password printed by `devspace init`. It is also stored in:

```text
~/.devspace/auth.json
```

Keep that password private.

### Headless OAuth credentials

`devspace auth mint` automates DevSpace's existing authorization-code flow with
PKCE. It performs discovery, dynamic client registration, owner approval, and
the code exchange without opening a browser, starting a callback listener, or
asking you to copy an authorization code or token.

Write a portable OAuth bundle:

```bash
devspace auth mint --output /secure/path/devspace-oauth.json
```

Or write Hermes-native credentials:

```bash
devspace auth mint \
  --hermes-home "${HERMES_HOME:-$HOME/.hermes}" \
  --server-name devspace
```

Exactly one destination is required. The command reads the public URL and owner
password from the normal DevSpace config files, with
`DEVSPACE_PUBLIC_BASE_URL` and `DEVSPACE_OAUTH_OWNER_TOKEN` as environment
overrides. `--url` and `--owner-token` are also available for controlled local
use, although environment or config input avoids exposing the password in shell
history and process listings. Credential files are written atomically with mode
`0600`. Hermes-native minting refuses a server that configures `oauth.client_id`,
because Hermes would replace the dynamically registered client and break refresh.
Remote OAuth servers and every discovered endpoint must use HTTPS and the same
origin; HTTP is accepted only for loopback development. The three Hermes files
are staged and published as one rollback-protected credential set.

## Connect Your MCP Client

The default local endpoint is:

```text
http://127.0.0.1:7676/mcp
```

Most users should connect through a public HTTPS tunnel:

```text
https://your-tunnel-host.example.com/mcp
```

## What ChatGPT Can Do

Once connected, ChatGPT can open one of your approved project folders as a
workspace. From there, it can inspect the repo, make scoped edits, run commands,
and show you what changed.

DevSpace gives ChatGPT tools to:

- read, write, and edit files inside the opened workspace
- search code and inspect directories
- run shell commands for tests, builds, git, and package scripts
- report logical/canonical paths, real writability, Git state, shell tools, user-systemd, and privilege capabilities when a workspace opens
- preserve configured path aliases while authorizing canonical filesystem targets
- use explicit Git worktrees or automatic `isolated` workspaces that fall back to independent clones when source Git metadata is read-only
- run persistent tmux-backed terminals for OpenCode, debuggers, REPLs, and other long interactive work
- close workspaces explicitly, cleaning safe managed state while retaining dirty isolated work
- follow project instructions from `AGENTS.md` and `CLAUDE.md`
- discover local agent skills from your skill folders
- show tool cards and optional change summaries in ChatGPT Apps-compatible hosts

### Orchestrate T3 Code

When T3 Code runs on the same machine, DevSpace can also let ChatGPT
orchestrate it: find projects and threads by name, start full-access coding
threads, steer, interrupt, and read them, answer agent questions, check an
inbox of threads that need you or have finished, create and clone projects, and
schedule tasks that start threads later. Orchestrator agents connected over MCP
can also link pull requests to a thread and have its agent watch them, read or
change a thread's model, and fork a thread. It is built for ChatGPT voice
mode on a phone, and the thread links it returns open the work in the T3 Code
app. The bridge is off by default; enable it in `~/.devspace/config.json` and
restart DevSpace:

```json
{ "t3": { "enabled": true } }
```

See [T3 Code orchestration](docs/t3-code.md) for how it works, setup, usage,
and the security implications.

## Mental Model

DevSpace is remote access to selected local folders and, when enabled by host policy, a persistent engineering terminal.

File tools use configured root policies with canonical-target authorization. A friendly alias such as `~/projects -> /srv/pool/projects` remains usable, while a nested symlink to an undeclared target is rejected. Roots may be read-only or read-write.

Shell and terminal tools are deliberately broader than file tools: they can do anything available to the DevSpace service account and may be root-capable on a trusted-host deployment. DevSpace strips its own OAuth and node-bearer credentials from child environments, but it is not a sandbox around shell execution. Treat a connected client like a trusted coding partner with access to your machine.

For a normal ChatGPT coding session:

1. Start your tunnel.
2. Run `devspace serve`.
3. Connect the MCP client to your public `/mcp` URL.
4. Approve the connection with the Owner password.
5. Ask ChatGPT to open a project inside one of your allowed roots.
6. Read the returned capability warnings. Use `mode: "isolated"` when the source checkout is read-only. Active checkout opens are reused; pass `fresh: true` only for an intentionally separate session and review baseline.
7. Use persistent terminal tools for long interactive processes, then `close_workspace` when the workstream is complete.

## Platform Support

DevSpace supports Linux, macOS, and Windows environments with a Bash-compatible
shell.

| Platform                                          | Status            | Notes                                          |
| ------------------------------------------------- | ----------------- | ---------------------------------------------- |
| Linux                                             | Supported         | Requires Node, Bun, Git, and Bash.             |
| macOS                                             | Supported         | Requires Node, Bun, Git, and Bash.             |
| Windows with Git Bash, WSL, MSYS2, or Cygwin Bash | Supported         | Git Bash is the simplest native Windows setup. |
| Windows PowerShell or `cmd.exe` only              | Not supported yet | Install Git Bash or use WSL.                   |

Run this to inspect your local setup:

```bash
devspace doctor
```

## Documentation

- [Setup Guide](docs/setup.md)
- [Svartal gateway with an Asgard node](docs/svartal-gateway.md)
- [Earlier Asgard gateway and return to Saga](docs/asgard-gateway.md)
- [ChatGPT Coding Workflow](docs/chatgpt-coding-workflow.md)
- [T3 Code orchestration](docs/t3-code.md)
- [Configuration Reference](docs/configuration.md)
- [Security Model](docs/security.md)
- [Troubleshooting Gotchas](docs/gotchas.md)
- [Contributing](CONTRIBUTING.md) and [Coding Guidelines](docs/coding-guidelines.md)

## Philosophy

Every piece of software is becoming conversational. Natural language is
redefining how we interact with tools, workflows, and systems.

My bet is that ChatGPT becomes the operating system for everything. Once we
reach AGI, we will simply talk to ChatGPT, and it will prompt, coordinate, and
orchestrate sub-agents that set up the right loops for us.

We are not there yet.

DevSpace is one attempt to fast-forward that future: a way for MCP-capable
hosts like ChatGPT and Claude to work directly with local project files through
explicit, inspectable tools.

## Built by Waishnav

I'm Waishnav, the creator of [GitCMS](https://gitcms.dev/), a Git-backed CMS
for markdown sites.

I like building opinionated products, and DevSpace is another example of that.
I'm on a journey to build a single-person company doing multiple millions in
revenue. If you want to watch the failures, wins, lessons, and everything in
between, come hang out with me on [X](https://x.com/wshxnv).

## Local Development

For working on DevSpace itself, from a fresh clone (Node `>=24 <27`, Bun `>=1.4`, and `tmux` for the tests):

```bash
bun install --frozen-lockfile
bun run build:check   # builds dist/
bun run smoke         # starts dist/cli.js serve and calls it over /mcp
```

The smoke run reads a file inside a throwaway root and is refused one outside it:

```text
read note.txt: hello from the project
read ../outside/secret.txt: refused (Path is outside workspace root: ../outside/secret.txt)
smoke passed
```

Then format and check a change with `bun run format` and `bun run verify` (what CI runs). [CONTRIBUTING.md](CONTRIBUTING.md) explains where a new tool goes, and [docs/coding-guidelines.md](docs/coding-guidelines.md) covers the code conventions.

Other commands:

```bash
bun run dev
bun run start
bun run build # versioned build: bumps patch and updates CHANGELOG.md
bun run rebuild:local # versioned build, restart devspace.service, verify /healthz
```

Use `bun run build -- --bump minor` or `bun run build -- --bump major` when a
patch increment is not appropriate. Versioned builds require committed build
inputs; `build:check` is the non-versioning validation path for work in progress
and prepares the initial `dist` required by `rebuild:local`.
