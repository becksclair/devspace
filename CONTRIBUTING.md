# Contributing to DevSpace

## Set up

You need Node `>=24 <27`, Bun `>=1.4`, and `tmux` on `PATH` (the terminal tests start real tmux sessions).

```bash
bun install --frozen-lockfile
bun run build:check   # builds dist/, which `dev`, `start`, and `smoke` need
bun run smoke
```

`bun run smoke` starts the built `devspace serve` against a throwaway root and calls it over `/mcp` the way an MCP host does. It should print:

```text
read note.txt: hello from the project
read ../outside/secret.txt: refused (Path is outside workspace root: ../outside/secret.txt)
smoke passed
```

## Format and verify

```bash
bun run format   # oxfmt, plus the semantic-spacing fixes
bun run verify   # what CI runs: format check, lint, typecheck, tests, build, smoke
```

`verify` changes no tracked file; it fails on formatting drift, lint findings, type errors, a failing test, a broken build, or a failing smoke run. While iterating, run one piece at a time: `bun run lint`, `bun run typecheck`, `bunx tsx src/<name>.test.ts`, or `bun run smoke` after a build. The full suite takes about two minutes.

Spacing, formatting, and lint conventions are in [docs/coding-guidelines.md](docs/coding-guidelines.md). Commands that bump versions, restart services, or spend provider credits are listed under "Never run unless explicitly asked" in [AGENTS.md](AGENTS.md).

## How a tool call flows

A tool call enters through the MCP transport and moves inward. Imports point the same way: a module never imports one to its left.

```text
server.ts  →  executor.ts  →  workspaces.ts  →  roots.ts
(MCP, OAuth,   (dispatch by     (workspace       (root policy:
 schemas,       canonical name)  lifecycle, path   canonicalTarget,
 gateway                         resolution)       authorize*)
 routing)
```

`tool-contract.ts` sits beside this chain: the canonical tool names, their Zod schemas, and the contract hash. The server, executor, gateway router, and remote nodes all import it, and it imports nothing local. `roots.ts` imports nothing local either; keep both of them as leaves. `bun run lint` enforces both leaves, and also stops `executor.ts` and `workspaces.ts` from importing leftward (the `overrides` in `.oxlintrc.json`).

`workspace_status` is the smallest complete tool to copy: it touches each layer once. File tools such as `read_file` add path authorization: `executor.ts` asks `WorkspaceRegistry.resolveReadPath` or `resolveWritePath` for the path, and both authorize it with `authorizeWorkspaceTarget` in `roots.ts` before any filesystem access. That function is the single authority for workspace-relative paths: the lexical workspace-root guard, `canonicalTarget`, the workspace's own access for targets inside its canonical root, and the root policies for everything else.

## Add the next tool

1. **Contract** (`src/tool-contract.ts`): add the canonical name to `CANONICAL_TOOL_NAMES`, its input schema to `TOOL_SCHEMAS`, and its field list to `CONTRACT_DESCRIPTION`. Add the name to the list pinned in `src/tool-contract.test.ts` too. The field list changes `TOOL_CONTRACT_HASH`, and the gateway and every node then have to be deployed together (see [AGENTS.md](AGENTS.md#tool-contract)).
2. **Executor** (`src/executor.ts`): add a `case` to the dispatch `switch` that calls a private method. Resolve every path through `this.workspaces.resolveReadPath` or `resolveWritePath`. Never pass a caller's path to the filesystem unauthorized.
3. **Server** (`src/server.ts`): register the tool with `registerAppTool`, as `workspace_status` does.
   - Mirror the contract schema in `inputSchema`.
   - Spread `...toolWidgetDescriptorMeta(config, kind, workspaceAppUri)`. `registerAppTool` requires the `_meta` it supplies, and `kind` decides in which widget modes the workspace card attaches.
   - If the tool returns `structuredContent`, add an `outputSchema` and add the tool to the `structuredTools` set in `publicExecutorResult`.
   - Route the handler through `routeGatewayTool` when a gateway router exists, and through `routeStandaloneTool` otherwise.
   - A tool outside the minimal set goes inside the `if (!config.minimalTools)` block.
4. **Widget card** (`src/ui/`): add the name to `ToolName` and `isToolName` in `card-types.ts`; `card-types.test.ts` checks that every canonical tool is a card tool. The exhaustive switches in `tool-display.ts` (`toolTitle`, `getToolDisplay`) then fail the typecheck until you give the tool a title and an icon. An activity label in `src/workspace-activity.ts` is optional; without one, the feed shows the tool's name.
5. **Tests**:
   - Drive one success and one failure through the real `/mcp` endpoint. `src/server-multi-read.test.ts` is the pattern: one server, one tool with an `outputSchema`. The MCP SDK validates `structuredContent` only on results that are not errors, so the success case is what proves the schema.
   - Cover detailed behavior below the transport with `LocalExecutor`, as `src/executor-root-policy.test.ts` does.
   - Append every new test file to the `test` script in `package.json` (`scripts/test-wiring.test.mjs` fails `bun run test` if any test file is left unwired).
6. Run `bun run format`, then `bun run verify`.
