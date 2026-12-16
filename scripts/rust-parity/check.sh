#!/usr/bin/env bash
# Build the immutable TypeScript reference outside both working trees.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $# != 1 || ( "$1" != --baseline-only && ! -x "$1" ) ]]; then
  echo 'Usage: bash scripts/rust-parity/check.sh --baseline-only | path/to/debug/devspace' >&2
  exit 2
fi
reference=$(mktemp -d "${TMPDIR:-/tmp}/parity-reference.XXXXXXXX")
trap 'rm -rf "$reference"' EXIT
git archive 58aa049e2772736c1611088dbcd51c4faf53c49f | tar -xf - -C "$reference"
(
  cd "$reference"
  bun install --frozen-lockfile
  bun run build:check
)
node scripts/rust-parity/run.mjs "$reference" "$1"
