import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";

export type RootAccess = "read-only" | "read-write";

export interface RootPolicy {
  path: string;
  aliases?: string[];
  access: RootAccess;
}

export interface NormalizedRootPolicy {
  id: string;
  path: string;
  aliases: string[];
  access: RootAccess;
  canonicalPath: string;
  logicalPaths: string[];
}

export interface AuthorizedPath {
  logicalPath: string;
  canonicalPath: string;
  policy: NormalizedRootPolicy;
}

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }

  return path;
}

export function isPathInsideRoot(path: string, root: string): boolean {
  const resolvedPath = resolve(expandHomePath(path));
  const resolvedRoot = resolve(expandHomePath(root));
  const relationship = relative(resolvedRoot, resolvedPath);

  return (
    relationship === "" ||
    (!relationship.startsWith("..") && relationship !== ".." && !relationship.includes(`..${sep}`))
  );
}

/** Legacy lexical allowlist helper retained for DevSpace-owned state paths. */
export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const resolvedPath = resolve(expandHomePath(path));
  if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) return resolvedPath;

  throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}

/** Legacy lexical resolver retained for callers that intentionally pass simple roots. */
export function resolveAllowedPath(inputPath: string, cwd: string, allowedRoots: string[]): string {
  return assertAllowedPath(resolve(cwd, inputPath), allowedRoots);
}

export function rootPoliciesFromStrings(roots: string[]): RootPolicy[] {
  return roots.map((path) => ({ path, access: "read-write" }));
}

export function normalizeRootPolicies(policies: RootPolicy[]): NormalizedRootPolicy[] {
  if (policies.length === 0) throw new Error("At least one root policy is required");

  const logicalOwners = new Map<string, number>();
  const canonicalOwners = new Map<string, number>();
  const normalized: NormalizedRootPolicy[] = [];

  for (const [index, input] of policies.entries()) {
    if (input.access !== "read-only" && input.access !== "read-write") {
      throw new Error(`Invalid root access for ${input.path}: ${String(input.access)}`);
    }

    const path = resolve(expandHomePath(input.path));
    const canonicalPath = resolveExistingDirectory(path, `Root policy path is not a directory: ${input.path}`);
    if (!canonicalPath) continue;

    const aliases: string[] = [];
    for (const rawAlias of input.aliases ?? []) {
      const alias = resolve(expandHomePath(rawAlias));
      const aliasCanonical = resolveExistingDirectory(alias, `Root alias is not a directory: ${alias}`);
      if (!aliasCanonical) continue;
      if (aliasCanonical !== canonicalPath) {
        throw new Error(`Root alias ${alias} resolves to ${aliasCanonical}, not ${canonicalPath}`);
      }

      aliases.push(alias);
    }

    const logicalPaths = [path, ...aliases];
    for (const logicalPath of logicalPaths) {
      const owner = logicalOwners.get(logicalPath);
      if (owner !== undefined) throw new Error(`Duplicate root or alias: ${logicalPath}`);

      logicalOwners.set(logicalPath, index);
    }

    const canonicalOwner = canonicalOwners.get(canonicalPath);
    if (canonicalOwner !== undefined) {
      throw new Error(`Multiple root policies resolve to the same canonical path: ${canonicalPath}`);
    }

    canonicalOwners.set(canonicalPath, index);

    normalized.push({
      id: rootPolicyId(path, canonicalPath, input.access),
      path,
      aliases,
      access: input.access,
      canonicalPath,
      logicalPaths,
    });
  }

  return normalized;
}

export function configuredLogicalRoots(policies: NormalizedRootPolicy[]): string[] {
  return policies.flatMap((policy) => policy.logicalPaths);
}

/**
 * Resolve a workspace or source path through a configured logical root, then
 * authorize its canonical target. This preserves friendly root aliases while
 * refusing undeclared lexical entry points.
 */
export function authorizeWorkspacePath(
  inputPath: string,
  policies: NormalizedRootPolicy[],
  access: "read" | "write",
  options: { allowMissing?: boolean } = {},
): AuthorizedPath {
  const logicalPath = resolve(expandHomePath(inputPath));
  const logicalPolicy = longestLogicalPolicy(logicalPath, policies);
  if (!logicalPolicy) {
    throw new AccessDeniedError(`Path is outside configured logical roots: ${inputPath}`);
  }
  if (!options.allowMissing && !existsSync(logicalPath)) {
    throw new AccessDeniedError(`Path does not exist: ${inputPath}`);
  }

  const canonicalPath = canonicalTarget(logicalPath);
  const policy = longestCanonicalPolicy(canonicalPath, policies);
  if (!policy || (access === "write" && policy.access !== "read-write")) {
    throw new AccessDeniedError(`Canonical target is outside permitted ${access} roots: ${inputPath}`);
  }

  return { logicalPath, canonicalPath, policy };
}

/** The workspace a relative path is authorized against. */
export interface WorkspaceBoundary {
  /** Logical root that every input path must stay inside lexically. */
  root: string;
  /** Canonical root whose targets the workspace's own access governs. */
  canonicalRoot: string;
  access: RootAccess;
}

export interface WorkspaceTarget {
  logicalPath: string;
  canonicalPath: string;
}

/**
 * Authorize a workspace-relative operation at the moment it is executed.
 * The lexical path must begin in the logical workspace. A canonical target
 * inside the workspace's canonical root is governed by the workspace's access;
 * any other target must land in a configured root that grants the access.
 */
export function authorizeWorkspaceTarget(
  inputPath: string,
  workspace: WorkspaceBoundary,
  policies: NormalizedRootPolicy[],
  access: "read" | "write",
): WorkspaceTarget {
  const logicalPath = resolve(workspace.root, expandHomePath(inputPath));
  if (!isPathInsideRoot(logicalPath, workspace.root)) {
    throw new AccessDeniedError(`Path is outside workspace root: ${inputPath}`);
  }

  const canonicalPath = canonicalTarget(logicalPath);
  if (isPathInsideRoot(canonicalPath, workspace.canonicalRoot)) {
    if (access === "write" && workspace.access !== "read-write") {
      throw new AccessDeniedError(`Workspace is read-only: ${inputPath}`);
    }

    return { logicalPath, canonicalPath };
  }

  const policy = longestCanonicalPolicy(canonicalPath, policies);
  if (!policy || (access === "write" && policy.access !== "read-write")) {
    throw new AccessDeniedError(`Canonical target is outside permitted ${access} roots: ${inputPath}`);
  }

  return { logicalPath, canonicalPath };
}

export function policyById(id: string | undefined, policies: NormalizedRootPolicy[]): NormalizedRootPolicy | undefined {
  return id ? policies.find((policy) => policy.id === id) : undefined;
}

const MAX_SYMLINK_HOPS = 40;

export function canonicalTarget(path: string): string {
  return resolveCanonicalTarget(path, 0, path);
}

function resolveCanonicalTarget(path: string, hops: number, origin: string): string {
  if (hops > MAX_SYMLINK_HOPS)
    throw new AccessDeniedError(`Path cannot be resolved (too many symbolic links): ${origin}`);

  const absolute = resolve(expandHomePath(path));
  if (existsSync(absolute)) return realpathSync.native(absolute);

  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw new AccessDeniedError(`Path cannot be resolved: ${origin}`);

    existing = parent;
  }

  const canonicalParent = realpathSync.native(existing);
  const suffix = relative(existing, absolute);
  if (!suffix || suffix === ".") return canonicalParent;
  if (suffix === ".." || suffix.startsWith(`..${sep}`)) {
    throw new AccessDeniedError(`Path cannot be resolved safely: ${origin}`);
  }

  // existsSync follows symlinks, so the first missing component may be a dangling
  // link. Follow it so authorization sees the location a write would create.
  const [first, ...rest] = suffix.split(sep);
  const firstPath = resolve(canonicalParent, first);
  let isLink = false;
  try {
    isLink = lstatSync(firstPath).isSymbolicLink();
  } catch {
    // Missing or unreadable: not a link we can follow.
  }
  if (isLink) {
    let linkTarget: string;
    try {
      linkTarget = resolve(dirname(firstPath), readlinkSync(firstPath));
    } catch {
      throw new AccessDeniedError(`Path cannot be resolved: ${origin}`);
    }

    return resolveCanonicalTarget(rest.length > 0 ? resolve(linkTarget, ...rest) : linkTarget, hops + 1, origin);
  }

  return resolve(canonicalParent, suffix);
}

function longestLogicalPolicy(path: string, policies: NormalizedRootPolicy[]): NormalizedRootPolicy | undefined {
  return policies
    .flatMap((policy) => policy.logicalPaths.map((root) => ({ policy, root })))
    .filter(({ root }) => isPathInsideRoot(path, root))
    .sort((a, b) => b.root.length - a.root.length)[0]?.policy;
}

function longestCanonicalPolicy(path: string, policies: NormalizedRootPolicy[]): NormalizedRootPolicy | undefined {
  return policies
    .filter((policy) => isPathInsideRoot(path, policy.canonicalPath))
    .sort((a, b) => b.canonicalPath.length - a.canonicalPath.length)[0];
}

function resolveExistingDirectory(path: string, message: string): string | undefined {
  let isDirectory: boolean;
  let canonical: string;
  try {
    isDirectory = statSync(path).isDirectory();
    canonical = isDirectory ? realpathSync.native(path) : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;

    throw new Error(message, { cause: error });
  }
  if (!isDirectory) throw new Error(message);

  return canonical;
}

function rootPolicyId(path: string, canonicalPath: string, access: RootAccess): string {
  const digest = createHash("sha256").update(`${path}\0${canonicalPath}\0${access}`, "utf8").digest("hex").slice(0, 16);

  return `root_${digest}`;
}
