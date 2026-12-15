import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { prepareRelease } from "./prepare-release.mjs";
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

async function pushRemoteCommit(bareDir, tmpBase, fileName, content, message = "remote update") {
  const cloneDir = await mkdtemp(join(tmpBase, "remote-push-"));
  try {
    execFileSync("git", ["clone", "-q", "-b", "main", bareDir, cloneDir], { env: GIT_ENV });
    await writeFile(join(cloneDir, fileName), content);
    git(cloneDir, ["add", fileName]);
    git(cloneDir, ["commit", "-qm", message]);
    git(cloneDir, ["push", "-q", "origin", "main"]);
    return git(cloneDir, ["rev-parse", "HEAD"]);
  } finally {
    await rm(cloneDir, { recursive: true, force: true });
  }
}

async function createFullFixture(t) {
  const base = await mkdtemp(join(tmpdir(), "hikoo-prepare-release-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const remotesDir = join(base, "remotes");
  await mkdir(workspace, { recursive: true });
  await mkdir(remotesDir, { recursive: true });

  const vortex = await createRepoWithBareRemote(workspace, remotesDir, "vortex-of-ai", {
    "packages/ai-sky-shell/desktop/package.json":
      JSON.stringify({ name: "hikoo-desktop", productName: "Hikoo", version: "0.3.10" }, null, 2) + "\n",
  });

  const siblings = {};
  for (const repo of ALL_PINNED_REPOS.filter((name) => name !== MAIN_REPO)) {
    siblings[repo] = await createRepoWithBareRemote(workspace, remotesDir, repo);
  }
  return { base, workspace, remotesDir, vortex, siblings, pinsPath: join(base, "release-pins.json") };
}

test("prepareRelease rejects malformed versions before writing pins or desktop metadata", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "hikoo-invalid-version-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pins = join(base, "release-pins.json");
  const desktop = join(base, "packages/ai-sky-shell/desktop/package.json");
  const originalPins = JSON.stringify({ schemaVersion: 1, repos: {} });
  const originalDesktop = JSON.stringify({ version: "1.2.2" });
  await mkdir(join(base, "packages/ai-sky-shell/desktop"), { recursive: true });
  await writeFile(pins, originalPins);
  await writeFile(desktop, originalDesktop);

  for (const version of ["vv1.2.3", "0.3", "1.0.0-01"]) {
    await assert.rejects(() => prepareRelease({ vortexDir: base, pins, version }), /Invalid SemVer version/);
  }
  assert.equal(await readFile(pins, "utf8"), originalPins);
  assert.equal(await readFile(desktop, "utf8"), originalDesktop);
});

test("prepareRelease requires exactly one pins destination", async () => {
  const args = { vortexDir: ".", version: "0.3.11" };
  await assert.rejects(() => prepareRelease(args), /Pass exactly one of --hikoo-dir <path> or --pins <path>/);
  for (const pins of ["release-pins.json", ""]) {
    await assert.rejects(() => prepareRelease({ ...args, hikooDir: ".", pins }),
      /Pass exactly one of --hikoo-dir <path> or --pins <path>/);
  }
});

test("prepareRelease blocks dirty vortex-of-ai and dirty sibling repos, and updates pins when clean", async (t) => {
  const { workspace, vortex, siblings, pinsPath } = await createFullFixture(t);
  const args = { vortexDir: vortex.dir, workspaceDir: workspace, pins: pinsPath, version: " v0.3.11 " };

  // Dirty sibling repo must fail.
  await writeFile(join(siblings["path-of-ai"].dir, "dirty.txt"), "uncommitted");
  await assert.rejects(
    () => prepareRelease(args),
    /uncommitted changes[\s\S]*path-of-ai/,
  );
  await rm(join(siblings["path-of-ai"].dir, "dirty.txt"));

  // Dirty main vortex-of-ai repo must also fail.
  await writeFile(join(vortex.dir, "dirty-main.txt"), "uncommitted");
  await assert.rejects(
    () => prepareRelease(args),
    /uncommitted changes[\s\S]*vortex-of-ai/,
  );
  await rm(join(vortex.dir, "dirty-main.txt"));

  const res = await prepareRelease(args);
  assert.equal(res.previousVersion, "0.3.10");
  assert.equal(res.version, "0.3.11");
  assert.equal(res.tag, "v0.3.11");

  const expectedShas = { [MAIN_REPO]: vortex.sha, ...Object.fromEntries(Object.entries(siblings).map(([k, v]) => [k, v.sha])) };
  const pins = JSON.parse(await readFile(pinsPath, "utf8"));
  assert.deepEqual(pins.repos, expectedShas);

  const pkg = JSON.parse(await readFile(join(vortex.dir, "packages/ai-sky-shell/desktop/package.json"), "utf8"));
  assert.equal(pkg.version, "0.3.11");
});

test("prepareRelease catches unfetched remote commits via live ls-remote and --sync fast-forwards all 8 repos", async (t) => {
  const { base, workspace, vortex, siblings, pinsPath } = await createFullFixture(t);
  const args = { vortexDir: vortex.dir, workspaceDir: workspace, pins: pinsPath, version: "0.3.12" };

  // Push new commits directly to remote bare repos (without fetching in local workspace!).
  const newPathSha = await pushRemoteCommit(siblings["path-of-ai"].bareDir, base, "feature.txt", "from colleague\n");
  const newVortexSha = await pushRemoteCommit(vortex.bareDir, base, "CHANGELOG.md", "new release notes\n");

  // Local @{u} still equals HEAD, yet live ls-remote MUST catch both stale repos.
  await assert.rejects(
    () => prepareRelease(args),
    /not synced with live origin\/main[\s\S]*vortex-of-ai[\s\S]*unfetched remote commits[\s\S]*path-of-ai[\s\S]*unfetched remote commits/,
  );

  await assert.rejects(() => prepareRelease({ ...args, sync: true, dryRun: true }), /--sync cannot be combined with --dry-run/);
  for (const repo of [vortex, siblings["path-of-ai"]]) {
    assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.sha);
    assert.equal(git(repo.dir, ["rev-parse", "origin/main"]), repo.sha);
    assert.equal(git(repo.dir, ["status", "--porcelain"]), "");
  }
  await assert.rejects(readFile(pinsPath), { code: "ENOENT" });

  // Running with sync: true fast-forwards both vortex-of-ai and path-of-ai and pins the new remote SHA.
  const res = await prepareRelease({ ...args, sync: true });
  assert.equal(git(vortex.dir, ["rev-parse", "HEAD"]), newVortexSha);
  assert.equal(res.repos[MAIN_REPO], newVortexSha);
  assert.equal(res.repos["path-of-ai"], newPathSha);
  assert.equal(res.synced?.["vortex-of-ai"]?.updated, true);
  assert.equal(res.synced?.["path-of-ai"]?.updated, true);
  assert.equal(res.synced?.["as-ai-has-written"]?.updated, false);
});

test("prepareRelease catches unpushed local commits and refuses --sync on dirty or non-main repos", async (t) => {
  const { workspace, vortex, siblings, pinsPath } = await createFullFixture(t);
  const args = { vortexDir: vortex.dir, workspaceDir: workspace, pins: pinsPath, version: "0.3.13" };

  // Commit locally without pushing.
  await writeFile(join(siblings["hand-of-ai"].dir, "local.txt"), "unpushed\n");
  git(siblings["hand-of-ai"].dir, ["add", "local.txt"]);
  git(siblings["hand-of-ai"].dir, ["commit", "-qm", "local only"]);

  await assert.rejects(
    () => prepareRelease(args),
    /hand-of-ai[\s\S]*ahead of origin\/main/,
  );

  // Reset hand-of-ai back to origin/main, then switch a repo to a feature branch -> --sync must refuse.
  git(siblings["hand-of-ai"].dir, ["reset", "--hard", "origin/main"]);
  git(siblings["gate-of-ai"].dir, ["checkout", "-qb", "feature/wip"]);

  await assert.rejects(
    () => prepareRelease({ ...args, sync: true }),
    /gate-of-ai: on branch "feature\/wip", expected "main"/,
  );
});

test("pins-only writes all eight pins to the Hikoo root while preserving the desktop version", async (t) => {
  const { base, workspace, vortex, siblings } = await createFullFixture(t);
  const hikooDir = join(base, "hikoo");
  await mkdir(hikooDir);
  const pkg = join(vortex.dir, "packages/ai-sky-shell/desktop/package.json");
  const before = await readFile(pkg, "utf8");
  const { tag, pinsPath } = await prepareRelease({ vortexDir: vortex.dir, workspaceDir: workspace, hikooDir, pinsOnly: true });
  assert.equal(pinsPath, join(hikooDir, "release-pins.json"));
  assert.equal(tag, "v0.3.10");
  const result = JSON.parse(await readFile(pinsPath, "utf8"));
  assert.equal(result.schemaVersion, 1);
  assert.deepEqual(result.repos, { "vortex-of-ai": vortex.sha, ...Object.fromEntries(Object.entries(siblings).map(([repo, { sha }]) => [repo, sha])) });
  assert.equal(await readFile(pkg, "utf8"), before);
  assert.equal(git(vortex.dir, ["status", "--porcelain"]), "");
});

test("prepare-release CLI reads live pins without a local Market checkout or an assumed release version", async (t) => {
  const { base, workspace, remotesDir, vortex, siblings, pinsPath } = await createFullFixture(t);
  await rm(siblings["market-of-ai"].dir, { recursive: true });
  await assert.rejects(() => stat(join(workspace, "market-of-ai")), { code: "ENOENT" });
  const marketHead = await pushRemoteCommit(siblings["market-of-ai"].bareDir, base, "catalog.md", "new market source\n");
  const remoteVersion = "0.4.0-beta.1";
  const desktopPath = "packages/ai-sky-shell/desktop/package.json";
  const desktop = JSON.parse(await readFile(join(vortex.dir, desktopPath), "utf8"));
  const vortexHead = await pushRemoteCommit(vortex.bareDir, base, desktopPath, JSON.stringify({ ...desktop, version: remoteVersion }));
  const scripts = join(vortex.dir, "scripts/release");
  await mkdir(scripts, { recursive: true });
  for (const file of ["prepare-release.mjs", "release-git-guard.mjs", "release-catalog.mjs"]) {
    await copyFile(new URL(file, import.meta.url), join(scripts, file));
  }
  const config = join(base, "gitconfig");
  git(workspace, ["config", "--file", config, `url.${pathToFileURL(remotesDir + "/").href}.insteadOf`, "https://github.com/fixture/"]);
  const run = (...args) => execFileSync(process.execPath, [join(scripts, "prepare-release.mjs"),
    "--pins", pinsPath, "--pins-only", "--from-remote", "--org", "fixture", ...args,
  ], { encoding: "utf8", env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } });
  await assert.rejects(() => prepareRelease({ vortexDir: vortex.dir, pins: pinsPath, fromRemote: true }),
    /--from-remote requires --version <X.Y.Z> or --pins-only/);
  const result = run();
  const inferred = JSON.parse(result.split("\n\n", 1)[0]);
  assert.equal(inferred.version, undefined);
  assert.equal(inferred.tag, undefined);
  assert.match(result, /gh workflow run release\.yml --repo hikoohq\/hikoo --ref main\b/);
  assert.doesNotMatch(result, /0\.3\.10|git tag v|-f (?:version|channel)=/);
  const doc = JSON.parse(await readFile(pinsPath, "utf8"));
  assert.deepEqual(doc.repos, {
    "vortex-of-ai": vortexHead,
    ...Object.fromEntries(Object.entries(siblings).map(([repo, { sha }]) => [repo, sha])),
    "market-of-ai": marketHead,
  });

  const explicit = run("--version", `v${remoteVersion}`);
  const selected = JSON.parse(explicit.split("\n\n", 1)[0]);
  assert.equal(selected.version, remoteVersion);
  assert.equal(selected.tag, `v${remoteVersion}`);
  assert.ok(explicit.includes(`-f version=${remoteVersion} -f channel=beta`));
});
