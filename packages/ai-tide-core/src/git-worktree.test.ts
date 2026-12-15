import { strict as assert } from "node:assert";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { isVortexError } from "@hikoo-core/ai-law-contracts";
import { createSpecBranch, createSpecWorktree, listSpecWorktrees, removeSpecWorktree, runSafeGit, specWorktreePath } from "./git-worktree.js";

test("standard Git worktrees block dirty files and allow removal with only ignored build output", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "spec-worktree-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace"), repo = { id: "app", path: join(base, "repo"), defaultBranch: "main" };
  await mkdir(root);
  await mkdir(repo.path);
  await runSafeGit(repo.path, ["init", "-b", "main"]);
  await writeFile(join(repo.path, ".gitignore"), "dist/\n");
  await writeFile(join(repo.path, "tracked.txt"), "initial\n");
  await writeFile(join(repo.path, "staged.txt"), "initial staged content\n");
  await writeFile(join(repo.path, "old name.txt"), "rename me\n");
  await runSafeGit(repo.path, ["add", "."]);
  await runSafeGit(repo.path, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Initial"]);
  await mkdir(join(repo.path, ".git", "hooks"), { recursive: true });
  await writeFile(join(repo.path, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 91\n", { mode: 0o755 });
  await createSpecBranch(repo, "feature");
  const { path } = await createSpecWorktree(root, repo, "worker", "feature");
  assert.equal(path, specWorktreePath(root, "worker", "app"));
  await assert.rejects(createSpecWorktree(root, repo, "worker", "feature"), { details: { code: "WORKTREE_DIR_EXISTS" } });

  const plain = specWorktreePath(root, "worker", "plain"), alias = specWorktreePath(root, "worker", "alias");
  const copied = specWorktreePath(root, "worker", "copied");
  await runSafeGit(base, ["clone", "-q", "--no-hardlinks", repo.path, plain]);
  await symlink(path, alias, "junction");
  await cp(path, copied, { recursive: true });
  await writeFile(join(dirname(dirname(path)), ".DS_Store"), "");
  const rows = await listSpecWorktrees(root);
  assert.deepEqual(rows.map(({ memberId, repoId, branch, changes }) => ({ memberId, repoId, branch, changes })),
    [{ memberId: "worker", repoId: "app", branch: "feature", changes: [] }]);
  const gitDir = (await runSafeGit(path, ["rev-parse", "--absolute-git-dir"])).trimEnd();
  await writeFile(join(path, ".git"), `gitdir: ${relative(path, gitDir)}\r\n`);
  assert.deepEqual(await listSpecWorktrees(root), rows);
  for (const repoId of ["plain", "alias", "copied"])
    await assert.rejects(removeSpecWorktree(root, "worker", repoId), { code: "NOT_FOUND" });

  await writeFile(join(path, "tracked.txt"), "edited\n");
  await writeFile(join(path, "staged.txt"), "staged edit\n");
  await runSafeGit(path, ["add", "staged.txt"]);
  await runSafeGit(path, ["mv", "old name.txt", "new name.txt"]);
  await writeFile(join(path, "new.txt"), "untracked\n");
  await assert.rejects(removeSpecWorktree(root, "worker", "app"), error => {
    assert.ok(isVortexError(error) && error.code === "FAILED_PRECONDITION");
    const [dirty] = error.details?.dirtyWorktrees as { files: string[] }[];
    assert.deepEqual({ ...dirty, files: dirty.files.sort() },
      { memberId: "worker", repoId: "app", path, files: ["new name.txt", "new.txt", "old name.txt", "staged.txt", "tracked.txt"] });
    return true;
  });
  for (const [name, text] of [["tracked.txt", "edited\n"], ["staged.txt", "staged edit\n"], ["new name.txt", "rename me\n"], ["new.txt", "untracked\n"]]) {
    assert.equal(await readFile(join(path, name), "utf8"), text);
  }
  await runSafeGit(path, ["reset", "--hard", "HEAD"]);
  await rm(join(path, "new.txt"));
  await mkdir(join(path, "dist"));
  await writeFile(join(path, "dist", "bundle.js"), "build output\n");
  assert.deepEqual(await removeSpecWorktree(root, "worker", "app"), { removed: true });
  await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.ok(!(await runSafeGit(repo.path, ["worktree", "list", "--porcelain", "-z"])).split("\0").includes("branch refs/heads/feature"));
  assert.ok((await lstat(plain)).isDirectory());
  assert.ok((await lstat(copied)).isDirectory());
  assert.deepEqual(await listSpecWorktrees(root), []);
  await assert.rejects(removeSpecWorktree(root, "worker", "copied"), { code: "NOT_FOUND" });
});

test("standard Git worktree creation rejects a symlinked worktrees directory", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "spec-worktree-escape-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace"), outside = join(base, "outside"), repo = { id: "app", path: join(base, "repo") };
  for (const dir of [root, outside, repo.path]) await mkdir(dir);
  await runSafeGit(repo.path, ["init", "-b", "main"]);
  await runSafeGit(repo.path, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "Initial"]);
  await createSpecBranch(repo, "feature");
  await symlink(outside, join(root, "worktrees"), "junction");
  await assert.rejects(createSpecWorktree(root, repo, "worker", "feature"), { code: "FAILED_PRECONDITION" });
  await assert.rejects(lstat(join(outside, "worker")), { code: "ENOENT" });
});

test("worktree discovery skips dangling and malformed gitfiles", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "spec-worktree-gitfiles-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nonRepo = join(root, "empty-dir"), file = join(root, "ordinary-file");
  await mkdir(nonRepo);
  await writeFile(file, "");
  const gitfiles = {
    dangling: `gitdir: ${join(root, "missing")}\n`,
    malformed: "not a gitfile\n",
    empty: "",
    blank: "gitdir:   \n",
    "extra-line": `gitdir: ${nonRepo}\r\r\rtext`,
    file: `gitdir: ${file}\n`,
    "nul-byte": `gitdir: ${nonRepo}\0suffix\n`,
    oversized: "gitdir: " + "x".repeat(1024 * 1024),
    "non-repo": `gitdir: ${nonRepo}\n`,
  };
  for (const [repoId, contents] of Object.entries(gitfiles)) {
    const path = specWorktreePath(root, "worker", repoId);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, ".git"), contents);
  }
  assert.deepEqual(await listSpecWorktrees(root), []);
  await assert.rejects(removeSpecWorktree(root, "worker", "dangling"), { code: "NOT_FOUND" });
});

test("worktree discovery distinguishes invalid gitfiles from Git failures", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "spec-worktree-git-errors-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = specWorktreePath(root, "worker", "app"), target = join(root, "gitdir"), bin = join(root, "bin");
  await mkdir(path, { recursive: true });
  await mkdir(bin);
  await writeFile(join(path, ".git"), `gitdir: ${target}\n`);
  const windows = process.platform === "win32";
  const writeGitError = (message: string) => writeFile(join(bin, windows ? "git.cmd" : "git"), windows
    ? `@echo off\r\n>&2 echo ${message}\r\nexit /b 128\r\n`
    : `#!/bin/sh\nprintf '%s\\n' '${message.replace(/'/g, "'\\''")}' >&2\nexit 128\n`, { mode: 0o755 });
  const options = { env: { ...process.env, PATH: bin } };

  await writeGitError("fatal: cannot chdir to '/missing': No such file or directory");
  assert.deepEqual(await listSpecWorktrees(root, options), []);
  await assert.rejects(removeSpecWorktree(root, "worker", "app", options), { code: "NOT_FOUND" });

  await mkdir(target);
  const args = ["rev-parse", "--show-toplevel"];
  const invalidRepo = "fatal: gitfile does not point to a valid repository: .git";
  for (const reason of [
    invalidRepo,
    "fatal: invalid gitfile format: .git",
    "fatal: no path in gitfile: .git",
    "fatal: too large to be a .git file: '.git'",
  ]) {
    await writeGitError(reason);
    await assert.rejects(runSafeGit(path, args, options), {
      code: "FAILED_PRECONDITION", details: { args, reason, code: "GIT_NOT_REPO" },
    });
  }
  await writeGitError(invalidRepo);
  assert.deepEqual(await listSpecWorktrees(root, options), []);
  await assert.rejects(removeSpecWorktree(root, "worker", "app", options), { code: "NOT_FOUND" });

  const reason = "fatal: error opening 'invalid gitfile format': Permission denied";
  await writeGitError(reason);
  await assert.rejects(listSpecWorktrees(root, options), error => {
    assert.ok(isVortexError(error));
    assert.equal(error.code, "FAILED_PRECONDITION");
    assert.equal(error.details?.code, undefined);
    assert.equal(error.details?.reason, reason);
    return true;
  });
});
