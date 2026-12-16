# DevSpace gateway parity

Run from the repository root with Git, Bash, Node 24–26, Bun and the history containing
`58aa049e2772736c1611088dbcd51c4faf53c49f`. The wrapper builds that TypeScript revision in a temporary directory
using its frozen lockfile. Installing the dependencies may require registry access.

```sh
# Check the reference against itself in two independent environments.
bash scripts/rust-parity/check.sh --baseline-only

# Compare with a local debug build containing the widget assets.
bash scripts/rust-parity/check.sh target/debug/devspace
```

For repeated development runs, keep a separate built archive of the same reference and run
`node scripts/rust-parity/run.mjs <reference-directory> <debug-binary>`. The comparison requires a debug
binary because the local JWKS override is intentionally unavailable in release builds.

Each process gets a fresh home, gateway database, Git repository, local executor, loopback origin, and two
new synthetic static keys minted into that database. The suite uses the reference's FakeT3 server and CLI,
a synthetic Sky CUA catalog with 41 tool names, and a per-process counter for the JS bridge. Neither stdio
peer operates a device or evaluates input. The gateway gets an explicit environment. No existing logins,
workspace state, remote nodes, live T3 calls or hosted connectors participate.

## What the comparison covers

- Stateful and stateless catalogs, including complete descriptors, JSON schemas, annotations, OAuth metadata,
  app-only visibility and each bridge disabled separately or together.
- Health and discovery, session creation, missing, unknown, deleted and idle sessions, tool errors and recovery.
- Workspace, changes and off widget modes. The suite recomputes the card address from its served entry files,
  checks both CSP dialects and verifies that stale HTML and entry URLs serve the current content.
- File tools, shell, activity, review before and after marking, persisted review checkpoints, Sky argument
  forwarding, JS session isolation and reset. Cancellation must stop the shell and reach the T3 peer.
- T3 inbox results for two independent keys, failure while offline, replay on six resumed event streams,
  and durable reader and upstream cursors across a gateway restart.

The comparison indexes descriptors by name and checks T3 text as JSON against structured content.
It substitutes ephemeral fixture roots and origins, consistent UUIDs, timestamps, elapsed time and verified
widget build identifiers. It checks the presence of the source revision independently since the builds
come from different commits. Differences are reported by field path. The Sky schemas are representative
synthetic inputs. Desktop behavior, real provider catalogs, outgoing webhook delivery and browser rendering
require separate proof.

## Intentional protocol differences

The reference advertises its own OAuth issuer. The native run advertises a fresh loopback issuer and must
verify its Ed25519 tokens through the gateway. Reissued tokens for a grant must continue the same inbox
reader and a second grant must see its own unread event. The native run also checks rejection of mismatched
audience, issuer, expiration and reserved identity prefixes.

For a mismatched Events `Mcp-Name`, the reference returns HTTP 200 with JSON-RPC code `-32043`.
The native kit returns HTTP 400 with `-32020`. Both outcomes are asserted separately. Client registration,
legacy refresh and subscription continuity are outside this comparison.

The TypeScript router skips `terminal` and `terminals`, leaving the executor's workspace ID in
`terminal_status`. It can also rewrite a structured result whose entire value equals that ID.
The native router maps `workspaceId` and `executorWorkspaceId` fields even inside terminal records,
preserves ordinary result strings, and retains the reference's workspace lifecycle text substitutions.
The gateway router tests cover these edge cases separately.
