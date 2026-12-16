#!/usr/bin/env node
// Builds, signs and installs the permanent macOS parent of the gateway.
// See "macOS permissions" in docs/native-release.md.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const USAGE = `usage: DEVSPACE_MACOS_SIGNING_IDENTITY=<certificate SHA-1> macos-host.mjs --launcher <absolute path> --app <absolute path>.app`;
const REPO_ROOT = resolve(import.meta.dirname, "..");
const EXECUTABLE = "devspace-macos-host";

// macOS stores the user's grants against this ID and the signing certificate. Never change it.
const BUNDLE_ID = "com.github.becksclair.devspace.gateway-host";

const INFO = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>${EXECUTABLE}</string>
  <key>CFBundleName</key><string>DevSpace Host</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;

function options() {
  const string = { type: "string" };
  const { launcher = "", app = "" } = parseArgs({ options: { launcher: string, app: string } }).values;
  const identity = process.env.DEVSPACE_MACOS_SIGNING_IDENTITY ?? "";
  if (!isAbsolute(launcher) || !existsSync(launcher)) {
    throw new Error("--launcher must be the absolute path of an existing file");
  }
  if (!isAbsolute(app) || !app.endsWith(".app")) throw new Error("--app must be an absolute path ending in .app");
  // An ad-hoc signature changes with every build, and the grants would be lost with it.
  if (!/^[0-9a-fA-F]{40}$/.test(identity)) {
    throw new Error("DEVSPACE_MACOS_SIGNING_IDENTITY must be a certificate SHA-1 fingerprint");
  }
  if (existsSync(app)) throw new Error(`${app} is already installed. Remove it first to replace it`);
  if (process.platform !== "darwin") throw new Error("the host runs only on macOS");

  return { launcher, app, identity };
}

function run(command, args, env = process.env) {
  execFileSync(command, args, { cwd: REPO_ROOT, env, stdio: ["ignore", "inherit", "inherit"] });
}

function install({ launcher, app, identity }) {
  const env = { ...process.env, DEVSPACE_HOST_LAUNCHER: launcher };
  // With a target triple, Cargo writes elsewhere and an older build would be signed.
  delete env.CARGO_BUILD_TARGET;
  run("cargo", ["build", "--release", "--locked", "--target-dir", "target", "-p", EXECUTABLE], env);

  mkdirSync(dirname(app), { recursive: true });
  const stage = mkdtempSync(join(dirname(app), ".devspace-host-"));
  try {
    const bundle = join(stage, basename(app));
    mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(bundle, "Contents", "Info.plist"), INFO);
    copyFileSync(join(REPO_ROOT, "target", "release", EXECUTABLE), join(bundle, "Contents", "MacOS", EXECUTABLE));

    run("/usr/bin/codesign", ["--sign", identity, "--options", "runtime", "--timestamp", bundle]);
    run("/usr/bin/codesign", ["--verify", "--strict", bundle]);
    renameSync(bundle, app);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const chosen = options();
  install(chosen);
  console.log(join(chosen.app, "Contents", "MacOS", EXECUTABLE));
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exitCode = 1;
}
