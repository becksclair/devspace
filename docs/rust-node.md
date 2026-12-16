# Native executor and private node

Build from a clean checkout with stable Rust on macOS or Linux.

```sh
export DEVSPACE_SOURCE_COMMIT="$(git rev-parse HEAD)"
cargo build --locked --release --bin devspace
target/release/devspace node --config /absolute/path/to/node.json
```

The executable embeds the build commit. It uses Git, the configured shell and tmux from the host. It can start the tmux server through a user systemd instance on Linux. It requires neither Node nor a Git checkout of DevSpace at runtime. Use the existing node role JSON, the same service user and PATH, and a private token supplied through the environment variable named by `nodeTokenEnv`. Shell commands run as the service user. Root policy controls file tools and starting directories. It does not sandbox commands.

Keep the listener on loopback or a Tailnet address. Check readiness with authenticated `GET /internal/v1/hello` using the `X-DevSpace-Node-Token` header. Verify the machine, build commit, protocol major and tool contract hash. Public OAuth credentials belong to the gateway. The node only accepts the private token. The gateway already implements the call, retry and cancellation protocol. Reuse an operation ID only with the same arguments and node instance. A node restart makes lost mutation outcomes uncertain. Inspect the resulting state before repeating an operation.

## Validation

Install Git, Bash, tmux, Node 24 and Bun. Run from the repository root.

```sh
bun install --frozen-lockfile
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
export DEVSPACE_SOURCE_COMMIT="$(git rev-parse HEAD)"
cargo build --locked --release --bin devspace
node --import tsx scripts/rust-node/parity.mjs
```

The harness seeds a disposable TypeScript node, switches to Rust, runs all 18 tools through the TypeScript MCP gateway, interrupts calls, restarts Rust and switches back to TypeScript. It uses temporary repositories, SQLite state, home directory and tmux socket. The final output includes binary bytes, resident memory and the median of 20 loopback reads. These measurements include host and HTTP overhead.

Cargo reads the committed input schema snapshot. If the canonical TypeScript contract changes, run `node --import tsx scripts/rust-node/contract.mjs --write`, format the snapshot and check the validator and protocol compatibility before shipping. Parity checks the hash, tool names and schema against the reference.

## State and rollback

Use one writer at a time. Drain requests before switching binaries. Keep the prior executable, a consistent backup of the stopped state directory including SQLite sidecars and review repositories, and the original worktree paths and Git metadata. Preserve the tmux socket, service user and runtime directory. Check an existing workspace, terminal and both review checkpoints before routing traffic. Roll back by stopping the new writer and starting the previous node against the current state and unchanged configuration. Restoring an old database alone could discard newer IDs or detach live sessions.

Checkout roots stay on disk. Managed cleanup retains work when identity checks fail, Git reports changes including ignored files, or HEAD has moved. Explicitly retained terminals keep their workspace open. A standalone tmux server can survive a process restart but may share the service's control group. Check user systemd persistence on the target Linux host before a service restart.

File names and edit text use literal matching. Supply the actual Unicode space in macOS screenshot paths and the exact quotation marks present in the file. Large images are reduced to a maximum dimension of 2000 pixels and re-encoded when needed to fit the private node response. Resizing respects photo orientation and uses PNG for transparent images.

## In-process gateway

Call `devspace_executor::protect_process()?` at startup even when all machines are remote. On Linux this disables core dumps and restricts access to the service's initial environment. Startup fails if the kernel refuses the setting. The node and local executor also apply it automatically. Run the service without elevated privileges and keep credentials out of files accessible to shell commands.

Construct `devspace_executor::Config::from_machine` with the local machine and secret variable names. Construct one `Executor` per state directory inside Tokio and reuse its clones. Pass canonical tool names, JSON arguments, request IDs and cancellation tokens to `execute`. It returns the executor tool response. The gateway owns public ID mapping, caller-specific filtering, OAuth and presentation. Use `autoload_skills` for configured global instruction documents.
