import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AccessDeniedError,
  assertAllowedPath,
  authorizeWorkspacePath,
  authorizeWorkspaceTarget,
  canonicalTarget,
  expandHomePath,
  normalizeRootPolicies,
  resolveAllowedPath,
} from "./roots.js";

const home = homedir();
assert.equal(expandHomePath("~"), home);
assert.equal(expandHomePath("~/personal/devspace"), resolve(home, "personal", "devspace"));
assert.equal(expandHomePath("~user/project"), "~user/project");
assert.equal(expandHomePath("$HOME/project"), "$HOME/project");
assert.equal(assertAllowedPath("~/personal/devspace", [join(home, "personal")]), resolve(home, "personal", "devspace"));
assert.equal(assertAllowedPath("~/personal/devspace", ["~/personal"]), resolve(home, "personal", "devspace"));
assert.equal(resolveAllowedPath("~/file.txt", "/workspace", ["/workspace"]), resolve("/workspace", "~/file.txt"));

// Canonicalize so expected paths match where tmpdir is a symlink (macOS /var -> /private/var).
const root = await realpath(await mkdtemp(join(tmpdir(), "devspace-roots-test-")));
try {
  const projects = join(root, "pool", "projects");
  const alias = join(root, "home", "projects");
  const externalReadOnly = join(root, "external-read-only");
  const undeclared = join(root, "undeclared");
  await mkdir(projects, { recursive: true });
  await mkdir(join(root, "home"), { recursive: true });
  await mkdir(externalReadOnly);
  await mkdir(undeclared);
  await symlink(projects, alias, "dir");
  await writeFile(join(projects, "README.md"), "hello\n");
  await writeFile(join(externalReadOnly, "config.txt"), "readonly\n");
  await writeFile(join(undeclared, "secret.txt"), "nope\n");

  const policies = normalizeRootPolicies([
    { path: projects, aliases: [alias], access: "read-write" },
    { path: externalReadOnly, access: "read-only" },
  ]);
  const opened = authorizeWorkspacePath(join(alias, "README.md"), policies, "read");
  assert.equal(opened.logicalPath, join(alias, "README.md"));
  assert.equal(opened.canonicalPath, join(projects, "README.md"));
  assert.equal(opened.policy.access, "read-write");

  const project = join(projects, "project");
  await mkdir(project);
  await symlink(externalReadOnly, join(project, "linked-config"), "dir");
  await symlink(undeclared, join(project, "escape"), "dir");
  const workspace = { root: project, canonicalRoot: project, access: "read-write" as const };

  const crossRootRead = authorizeWorkspaceTarget("linked-config/config.txt", workspace, policies, "read");
  assert.equal(crossRootRead.canonicalPath, join(externalReadOnly, "config.txt"));
  assert.throws(
    () => authorizeWorkspaceTarget("linked-config/config.txt", workspace, policies, "write"),
    AccessDeniedError,
  );
  assert.throws(
    () => authorizeWorkspaceTarget("escape/secret.txt", workspace, policies, "read"),
    /^AccessDeniedError: Canonical target is outside permitted read roots: escape\/secret\.txt$/,
  );

  await symlink(join(undeclared, "planted.txt"), join(project, "planted"));
  assert.throws(() => authorizeWorkspaceTarget("planted", workspace, policies, "write"), AccessDeniedError);

  await symlink(join(undeclared, "missing-dir"), join(project, "dangdir"));
  assert.throws(() => authorizeWorkspaceTarget("dangdir/x.txt", workspace, policies, "write"), AccessDeniedError);

  await symlink(join(project, "sub", "future.txt"), join(project, "inner"));
  assert.equal(
    authorizeWorkspaceTarget("inner", workspace, policies, "write").canonicalPath,
    join(project, "sub", "future.txt"),
  );

  await symlink(join(project, "loop-b"), join(project, "loop-a"));
  await symlink(join(project, "loop-a"), join(project, "loop-b"));
  assert.throws(() => authorizeWorkspaceTarget("loop-a", workspace, policies, "write"), AccessDeniedError);

  await symlink(join("..", "..", "..", "undeclared", "relative.txt"), join(project, "rel-planted"));
  assert.throws(() => authorizeWorkspaceTarget("rel-planted", workspace, policies, "write"), AccessDeniedError);

  await symlink(join("sub", "rel-future.txt"), join(project, "rel-inner"));
  assert.equal(
    authorizeWorkspaceTarget("rel-inner", workspace, policies, "write").canonicalPath,
    join(project, "sub", "rel-future.txt"),
  );

  const future = authorizeWorkspaceTarget("new-file.txt", workspace, policies, "write");
  assert.equal(future.canonicalPath, join(project, "new-file.txt"));
  assert.equal(canonicalTarget(join(alias, "project", "new-file.txt")), join(project, "new-file.txt"));

  // Only the lexical guard refuses these: each canonical target is the parent
  // root's README.md, which the read-write projects policy would grant.
  assert.throws(
    () => authorizeWorkspaceTarget("../README.md", workspace, policies, "read"),
    /^AccessDeniedError: Path is outside workspace root: \.\.\/README\.md$/,
  );
  assert.throws(
    () => authorizeWorkspaceTarget(join(projects, "README.md"), workspace, policies, "write"),
    /^AccessDeniedError: Path is outside workspace root: /,
  );

  // A read-only workspace refuses writes to its own canonical root and still reads.
  const readOnlyWorkspace = { ...workspace, access: "read-only" as const };
  assert.equal(
    authorizeWorkspaceTarget("new-file.txt", readOnlyWorkspace, policies, "read").canonicalPath,
    join(project, "new-file.txt"),
  );
  assert.throws(
    () => authorizeWorkspaceTarget("new-file.txt", readOnlyWorkspace, policies, "write"),
    /^AccessDeniedError: Workspace is read-only: new-file\.txt$/,
  );

  // Workspace access governs its canonical root even outside every policy, as a
  // managed worktree under the worktree root is.
  const managed = join(root, "managed");
  await mkdir(managed);
  const managedWorkspace = { root: managed, canonicalRoot: managed, access: "read-write" as const };
  assert.equal(
    authorizeWorkspaceTarget("file.txt", managedWorkspace, policies, "write").canonicalPath,
    join(managed, "file.txt"),
  );

  const wrongAlias = join(root, "wrong-alias");
  await symlink(externalReadOnly, wrongAlias, "dir");
  assert.throws(
    () => normalizeRootPolicies([{ path: projects, aliases: [wrongAlias], access: "read-write" }]),
    /resolves to/,
  );

  const missingRoot = join(root, "missing-root");
  const missingAlias = join(root, "missing-alias");
  const partial = normalizeRootPolicies([
    { path: missingRoot, access: "read-write" },
    { path: projects, aliases: [alias, missingAlias], access: "read-write" },
  ]);
  assert.equal(partial.length, 1);
  assert.deepEqual(partial[0]?.logicalPaths, [projects, alias]);
  assert.throws(() => authorizeWorkspacePath(join(missingRoot, "README.md"), partial, "read"), AccessDeniedError);

  assert.deepEqual(normalizeRootPolicies([{ path: missingRoot, access: "read-write" }]), []);

  const fileAsRoot = join(projects, "README.md");
  assert.throws(
    () => normalizeRootPolicies([{ path: fileAsRoot, access: "read-write" }]),
    /Root policy path is not a directory/,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
