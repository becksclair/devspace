# Checking T3 compatibility

Run from the DevSpace root with the workspace toolchain, Node and Bun.

```sh
bun install --frozen-lockfile
cargo test --locked -p devspace-t3
cargo clippy --locked -p devspace-t3 --all-targets -- -D warnings
bun run tsx scripts/rust-t3/check.ts
```

The Rust tests read the checked-in tool snapshot and sanitized contract samples.
The synthetic suite starts FakeT3, its temporary CLI and a Rust example process.
It compares the registered TypeScript MCP descriptors with Rust online and offline,
normalizing the order of required properties. It also exercises the shared bridge
checks, S1–S11 and event cursor behavior. `fleet.ts` runs the bridge against
two linked FakeT3 machines and a third that is linked but not in `t3.environments`:
merged lists, links, placement, pinning, lost replies, absent machines, the inbox, and moving
threads both ways.
It needs no running T3, user workspace,
production credentials or paid turns. Run the existing TypeScript checks too
(`bun run verify`) while both implementations are shipped.

## Daily sync

1. Keep the existing sync process for `src/testing/t3-tools.snapshot.json` and
   `src/testing/t3-contract-samples.json`. These captures can advance independently.
   Review the sanitized diff and update FakeT3 and shared test expectations for
   changed response shapes. Run the commands above against the new fixtures.
2. Review every added or removed tool. The Rust snapshot test accounts for each
   upstream name, including intentionally excluded tools. An addition to the snapshot
   never grants access. Keep the approved surface in `crates/devspace-t3/src/specs.rs`
   aligned with `src/t3-bridge.ts`. Check the title, offline summary, read-only hint,
   description rewrites and retry rules. Keep exclusions explicit in the snapshot test.
3. For changed input schemas, check `catalog.rs` and the matching call boundary in
   `lib.rs`. Review retry safety in `transport.rs` and add a focused regression to
   the shared checks or this suite. Rerun the commands and the gateway parity suite.
   Treat a new host permission or scope as a separate decision.

4. `t3_thread_move` uses T3's app API, which no snapshot covers. When T3 changes
   `threadHandoff.start`, `orchestration.getThreadFamily`, the `/ws` protocol or
   `t3 auth session issue`, update `moves.rs` and `src/testing/fake-t3-app.ts`.

Production uses the live T3 catalog on connection and reconnect. Offline definitions
come from the Rust tool specifications. Fixtures and the test driver are never needed
to start the bridge.
