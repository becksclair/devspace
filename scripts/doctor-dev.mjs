#!/usr/bin/env node
// Run `devspace doctor` against an isolated temporary HOME so local developer checks never read
// or touch `~/.devspace`, real SQLite state, or operator DEVSPACE_* environment variables.
//
// Usage:
//   node scripts/doctor-dev.mjs [--binary <path>]   # default: target/debug/devspace (Rust)
//   node scripts/doctor-dev.mjs --ts                # legacy TypeScript dist/cli.js oracle
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    binary: { type: "string" },
    ts: { type: "boolean", default: false },
  },
  strict: true,
});

if (values.ts && values.binary) {
  throw new Error("Cannot combine --ts with --binary");
}

const useTs = values.ts;
const target = useTs
  ? { command: process.execPath, prefixArgs: [resolve(REPO_ROOT, "dist/cli.js")] }
  : (() => {
      const binary = resolve(values.binary ?? join(REPO_ROOT, "target/debug/devspace"));
      if (!existsSync(binary)) {
        throw new Error(
          `Rust devspace binary not found at ${binary}. Run \`just build\` (or \`bun run build:rust\`), or pass --ts for the legacy TypeScript oracle.`,
        );
      }

      return { command: binary, prefixArgs: [] };
    })();

const home = mkdtempSync(join(tmpdir(), "devspace-doctor-"));
try {
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    DEVSPACE_ALLOWED_ROOTS: REPO_ROOT,
    DEVSPACE_PUBLIC_BASE_URL: "http://127.0.0.1:7676",
    ...(useTs ? { DEVSPACE_OAUTH_OWNER_TOKEN: "doctor-owner-token-that-is-long-enough" } : {}),
  };
  const result = spawnSync(target.command, [...target.prefixArgs, "doctor"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.error) throw result.error;

  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  } else if (/^Config status:/m.test(result.stdout ?? "")) {
    console.error("doctor-dev: isolated doctor reported a configuration error");
    process.exitCode = 1;
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
