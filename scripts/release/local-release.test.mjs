import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  prepareCleanRemoteWorkspace,
  validateLocalWorkspace,
} from "./local-release.mjs";
import { ALL_PINNED_REPOS, MAIN_REPO } from "./release-catalog.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();
}

async function createRepoWithBareRemote(workspace, remotesDir, name, initFiles = {}) {
  const bareDir = join(remotesDir, `${name}.git`);
  await mkdir(bareDir, { recursive: true });
  git(bareDir, ["init", "-q", "--bare", "-b", "main"]);
  git(bareDir, ["config", "uploadpack.allowAnySHA1InWant", "true"]);

  const dir = join(workspace, name);
  await mkdir(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["remote", "add", "origin", bareDir]);

  await writeFile(join(dir, "README.md"), `# ${name}\n`);
  for (const [relPath, content] of Object.entries(initFiles)) {
    const abs = join(dir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "init"]);
  git(dir, ["push", "-qu", "origin", "main"]);

  return { dir, bareDir, sha: git(dir, ["rev-parse", "HEAD"]) };
}

async function pushRemoteCommit(bareDir, tmpBase, files) {
  const cloneDir = await mkdtemp(join(tmpBase, "remote-push-"));
  try {
    execFileSync("git", ["clone", "-q", "-b", "main", bareDir, cloneDir], { env: GIT_ENV });
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(cloneDir, relPath);
      await mkdir(join(abs, ".."), { recursive: true });
      await writeFile(abs, content);
    }
    git(cloneDir, ["add", "."]);
    git(cloneDir, ["commit", "-qm", "remote update"]);
    git(cloneDir, ["push", "-q", "origin", "main"]);
    return git(cloneDir, ["rev-parse", "HEAD"]);
  } finally {
    await rm(cloneDir, { recursive: true, force: true });
  }
}

async function createLocalReleaseFixture(t) {
  const base = await mkdtemp(join(tmpdir(), "hikoo-local-release-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const remotesDir = join(base, "remotes");
  await mkdir(workspace, { recursive: true });
  await mkdir(remotesDir, { recursive: true });

  const siblings = {};
  const pins = {};
  for (const repo of ALL_PINNED_REPOS.filter((name) => name !== MAIN_REPO)) {
    siblings[repo] = await createRepoWithBareRemote(workspace, remotesDir, repo);
    pins[repo] = siblings[repo].sha;
  }

  const vortex = await createRepoWithBareRemote(workspace, remotesDir, MAIN_REPO, {
    "packages/ai-sky-shell/desktop/package.json":
      JSON.stringify({ name: "hikoo-desktop", productName: "Hikoo", version: "0.3.18" }, null, 2) + "\n",
  });
  pins[MAIN_REPO] = vortex.sha;

  return { base, workspace, remotesDir, vortex, siblings, pins };
}

test("validateLocalWorkspace enforces clean working trees and live origin/main across all 8 repos", async (t) => {
  const { base, workspace, vortex, siblings, pins } = await createLocalReleaseFixture(t);

  // Clean & synced passes with zero warnings.
  const ok = validateLocalWorkspace({ vortexDir: vortex.dir, workspaceDir: workspace, pins });
  assert.equal(ok.warnings.length, 0);

  const mismatch = { vortexDir: vortex.dir, workspaceDir: workspace, pins: { ...pins, [MAIN_REPO]: "f".repeat(40) } };
  assert.throws(() => validateLocalWorkspace(mismatch), /do not match the release pins[\s\S]*vortex-of-ai[\s\S]*--pins-only --hikoo-dir <dir>/);
  const unpinned = validateLocalWorkspace({ ...mismatch, allowUnpinned: true, dryRun: true });
  assert.match(unpinned.warnings[0], /vortex-of-ai/);

  // Dirty sibling repo is blocked on real releases, even if allowDirty=true without dryRun.
  await writeFile(join(siblings["as-ai-has-written"].dir, "draft.ts"), "wip");
  assert.throws(
    () => validateLocalWorkspace({ vortexDir: vortex.dir, workspaceDir: workspace, pins, allowDirty: true, dryRun: false }),
    /uncommitted changes[\s\S]*as-ai-has-written/,
  );
  // Allowed with warning only when dryRun=true && allowDirty=true.
  const dryDirty = validateLocalWorkspace({ vortexDir: vortex.dir, workspaceDir: workspace, pins, allowDirty: true, dryRun: true });
  assert.equal(dryDirty.warnings.length, 1);
  await rm(join(siblings["as-ai-has-written"].dir, "draft.ts"));

  // Dirty vortex-of-ai is also blocked.
  await writeFile(join(vortex.dir, "draft.ts"), "wip");
  assert.throws(
    () => validateLocalWorkspace({ vortexDir: vortex.dir, workspaceDir: workspace, pins }),
    /uncommitted changes[\s\S]*vortex-of-ai/,
  );
  await rm(join(vortex.dir, "draft.ts"));

  // Unfetched remote push on a sibling repo is caught via live ls-remote.
  await pushRemoteCommit(siblings["path-of-ai"].bareDir, base, { "hotfix.txt": "remote commit\n" });
  assert.throws(
    () => validateLocalWorkspace({ vortexDir: vortex.dir, workspaceDir: workspace, pins }),
    /do not match live origin\/main[\s\S]*path-of-ai[\s\S]*unfetched remote commits/,
  );

  // --allow-behind permits intentional backport when trees are clean and pins match.
  const backport = validateLocalWorkspace({
    vortexDir: vortex.dir,
    workspaceDir: workspace,
    pins,
    allowBehind: true,
  });
  assert.equal(backport.warnings.length, 1);
  assert.match(backport.warnings[0], /--allow-behind/);
});

test("prepareCleanRemoteWorkspace clones exact remote commits ignoring dirty local repos and enforces live pins & tag alignment", async (t) => {
  const { base, workspace, vortex, siblings, pins } = await createLocalReleaseFixture(t);
  const source = { vortexDir: vortex.dir, workspaceDir: workspace, pins };

  // Dirty local working trees must NOT block clean-room remote checkout.
  await writeFile(join(vortex.dir, "local-wip.txt"), "dirty local work");
  await writeFile(join(siblings["path-of-ai"].dir, "local-wip.txt"), "dirty local work");

  const cleanDir1 = join(base, "clean-1");
  const res = prepareCleanRemoteWorkspace({
    ...source,
    cleanWorkspaceDir: cleanDir1,
    requestedTag: "v0.3.18",
  });
  assert.equal(res.warnings.length, 0);
  assert.equal(res.tag, "v0.3.18");
  assert.equal(res.desktopPkg.version, "0.3.18");
  assert.equal(git(res.vortexDir, ["rev-parse", "HEAD"]), vortex.sha);
  for (const repo of Object.keys(siblings)) {
    assert.equal(git(join(cleanDir1, repo), ["rev-parse", "HEAD"]), pins[repo]);
  }

  // Mismatched --tag vs remote desktop/package.json version must fail immediately.
  assert.throws(
    () =>
      prepareCleanRemoteWorkspace({
        ...source,
        cleanWorkspaceDir: join(base, "clean-bad-tag"),
        requestedTag: "v0.3.99",
      }),
    /Requested --tag v0\.3\.99 does not match pinned vortex-of-ai[\s\S]*v0\.3\.18/,
  );

  await pushRemoteCommit(siblings["echoes-of-ai"].bareDir, base, { "newer.txt": "ahead\n" });
  await pushRemoteCommit(vortex.bareDir, base, {
    "packages/ai-sky-shell/desktop/package.json":
      JSON.stringify({ name: "hikoo-desktop", productName: "Hikoo", version: "0.3.19" }, null, 2) + "\n",
  });

  // Live parity applies to both Vortex and sibling pins.
  assert.throws(
    () =>
      prepareCleanRemoteWorkspace({
        ...source,
        cleanWorkspaceDir: join(base, "clean-old-tag-blocked"),
        requestedTag: "v0.3.18",
      }),
    (error) => /Release pins do not match live origin\/main/.test(error.message)
      && ["vortex-of-ai", "echoes-of-ai", "--pins-only --hikoo-dir <dir>", "--allow-behind"].every((part) => error.message.includes(part)),
  );

  // A backport uses the same pin set even after the remote branches advance.
  const cleanOldDir = join(base, "clean-old-tag-ok");
  const backport = prepareCleanRemoteWorkspace({
    ...source,
    cleanWorkspaceDir: cleanOldDir,
    requestedTag: "v0.3.18",
    allowBehind: true,
  });
  assert.equal(backport.tag, "v0.3.18");
  assert.equal(git(backport.vortexDir, ["rev-parse", "HEAD"]), vortex.sha);
  assert.equal(git(join(cleanOldDir, "echoes-of-ai"), ["rev-parse", "HEAD"]), pins["echoes-of-ai"]);
  assert.match(backport.warnings[0], /--allow-behind/);
});
