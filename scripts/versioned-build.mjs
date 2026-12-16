import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertFirstParentReleaseMarker,
  formatReleaseSection,
  incrementVersion,
  isBuildInputPath,
  packageManagerCommand,
  parseBuildArgs,
  parseLatestRelease,
  prependRelease,
  releaseNotesFromCommits,
  resolveLockfilePath,
  updateCargoWorkspaceVersion,
  updatePackageVersions,
  withDirectoryRollback,
  withFileRollback,
} from "./release-utils.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packagePath = join(repoRoot, "package.json");
const packageLockPath = resolveLockfilePath(repoRoot);
const cargoTomlPath = join(repoRoot, "Cargo.toml");
const cargoLockPath = join(repoRoot, "Cargo.lock");
const changelogPath = join(repoRoot, "CHANGELOG.md");
const distPath = join(repoRoot, "dist");
const backupRoot = join(repoRoot, "releases");

try {
  const { bump } = parseBuildArgs(process.argv.slice(2));
  assertCommittedBuildInputs();

  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"));
  const changelog = readFileSync(changelogPath, "utf8");
  const previousRelease = parseLatestRelease(changelog);
  if (previousRelease.version !== packageJson.version) {
    throw new Error(
      `Latest changelog version ${previousRelease.version} does not match package version ${packageJson.version}`,
    );
  }

  git(["cat-file", "-e", `${previousRelease.commit}^{commit}`]);
  assertFirstParentReleaseMarker(lines(git(["rev-list", "--first-parent", "HEAD"])), previousRelease.commit);
  const headCommit = git(["rev-parse", "HEAD"]);
  const commits = commitsSince(previousRelease.commit);
  const notes = releaseNotesFromCommits(commits);
  const nextVersion = incrementVersion(packageJson.version, bump);
  const section = formatReleaseSection({
    version: nextVersion,
    date: new Date().toISOString().slice(0, 10),
    commit: headCommit,
    notes,
  });

  const hasCargoWorkspace = existsSync(cargoTomlPath);
  const rollbackFiles = [packagePath, packageLockPath, changelogPath];
  if (hasCargoWorkspace) rollbackFiles.push(cargoTomlPath);
  if (hasCargoWorkspace && existsSync(cargoLockPath)) rollbackFiles.push(cargoLockPath);

  withFileRollback(rollbackFiles, () => {
    updatePackageVersions(packagePath, packageLockPath, nextVersion);
    if (hasCargoWorkspace) updateCargoWorkspaceVersion(cargoTomlPath, nextVersion);
    writeFileSync(changelogPath, prependRelease(changelog, section));

    withDirectoryRollback(distPath, backupRoot, () => {
      const result = spawnPm(["run", "build:compile"], {
        cwd: repoRoot,
        env: process.env,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`Compilation failed with exit code ${result.status ?? "unknown"}`);
      }

      if (hasCargoWorkspace) {
        // Refresh workspace member versions in Cargo.lock offline without requiring non-host crate caches.
        const lockRefresh = spawnSync("cargo", ["update", "--workspace", "--offline"], {
          cwd: repoRoot,
          env: process.env,
          stdio: ["ignore", "ignore", "inherit"],
        });
        if (lockRefresh.error) throw lockRefresh.error;
        if (lockRefresh.status !== 0) {
          throw new Error(`Cargo lockfile version sync failed with exit code ${lockRefresh.status ?? "unknown"}`);
        }

        const cargoBuild = spawnSync("cargo", ["build", "--release", "--locked", "--bin", "devspace"], {
          cwd: repoRoot,
          env: { ...process.env, DEVSPACE_SOURCE_COMMIT: headCommit },
          stdio: "inherit",
        });
        if (cargoBuild.error) throw cargoBuild.error;
        if (cargoBuild.status !== 0) {
          throw new Error(`Native Rust release build failed with exit code ${cargoBuild.status ?? "unknown"}`);
        }
      }
    });
  });

  console.log(`Built DevSpace ${nextVersion}`);
  for (const note of notes) console.log(`- ${note}`);
} catch (error) {
  console.error(`[devspace:build] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

function assertCommittedBuildInputs() {
  const dirtyTracked = [
    ...new Set([
      ...lines(git(["diff", "--no-renames", "--name-only"])),
      ...lines(git(["diff", "--cached", "--no-renames", "--name-only"])),
    ]),
  ].filter(isBuildInputPath);
  const untrackedBuildInputs = lines(git(["ls-files", "--others", "--exclude-standard"])).filter(isBuildInputPath);
  const dirtyInputs = [...dirtyTracked, ...untrackedBuildInputs].sort();

  if (dirtyInputs.length > 0) {
    throw new Error(
      `Versioned builds require committed build inputs. Commit these files or use bun run build:check:\n${dirtyInputs
        .map((path) => `  ${path}`)
        .join("\n")}`,
    );
  }
}

function commitsSince(commit) {
  return lines(git(["rev-list", "--first-parent", "--reverse", `${commit}..HEAD`])).map((hash) => ({
    subject: git(["show", "-s", "--format=%s", hash]),
    paths: lines(git(["diff-tree", "--no-commit-id", "--name-only", "-r", "--first-parent", hash])),
  }));
}

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function lines(value) {
  return value ? value.split("\n").filter(Boolean) : [];
}

function spawnPm(args, options) {
  const resolved = packageManagerCommand(args, {
    npmExecPath: process.env.npm_execpath,
    execPath: process.execPath,
    platform: process.platform,
    hasBunLock: existsSync(join(repoRoot, "bun.lock")) || existsSync(join(repoRoot, "bun.lockb")),
  });

  return spawnSync(resolved.command, resolved.args, { ...options, shell: resolved.shell });
}
