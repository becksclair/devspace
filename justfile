# Install JS/TS tooling, build widget assets, and fetch locked Rust dependencies.
setup:
    bun install --frozen-lockfile
    bun run build:app
    cargo fetch --locked

# Build widget assets and the native Rust devspace debug binary.
build:
    bun run build:rust

# Build widget assets and the native Rust devspace release binary.
build-release:
    bun run build:release

# Preview DevSpace widgets on loopback with signed dev-profile JWT auth and throwaway fixtures.
# Builds dist/ui and target/debug/devspace first so the Rust connector runs by default.
# Pass --connector ts for side-by-side comparison with the legacy TypeScript connector, or --no-open for headless QA.
dev *args:
    bun run build:rust >&2
    bun scripts/dev.ts {{args}}

# Run native devspace doctor against the compiled Rust debug binary in a disposable temporary HOME.
# Use `./target/debug/devspace doctor` directly to inspect your real `~/.devspace` configuration.
doctor *args:
    bun run build:rust >&2
    node scripts/doctor-dev.mjs {{args}}

# Run full verification: TS/JS oracle checks, Rust fmt/clippy/tests (including CLI command suite), MCP smoke, gateway & T3 checks.
verify:
    bun run verify

# Compare the compiled Rust debug binary against the pinned 58aa049 TypeScript reference gateway.
rust-parity target="target/debug/devspace":
    bun run build:rust
    bash scripts/rust-parity/check.sh {{target}}
