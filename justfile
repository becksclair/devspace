setup:
    bun install --frozen-lockfile --ignore-scripts
    bun run build:app

# Preview DevSpace widgets on loopback with signed dev-profile JWT auth and throwaway fixtures.
# Uses target/debug/devspace when built, otherwise the TypeScript dev connector. Pass --no-open for headless QA.
dev *args:
    bun run build:app >&2
    bun scripts/dev.ts {{args}}

verify:
    bun run verify
