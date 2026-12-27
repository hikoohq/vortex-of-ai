import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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

// Run the CLI offline. Only its subprocesses and the checked-out desktop version are simulated.
async function localCli(t) {
  const base = await mkdtemp(join(tmpdir(), "hikoo-local-cli-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pins = join(base, "pins.json"), config = join(base, "env"), mock = join(base, "commands.mjs");
  const sha = "a".repeat(40);
  for (const repo of ALL_PINNED_REPOS) await mkdir(join(base, repo, ".git"), { recursive: true });
  await writeFile(pins, JSON.stringify({ schemaVersion: 1, repos: Object.fromEntries(ALL_PINNED_REPOS.map(k => [k, sha])) }));
  await writeFile(config, Object.entries({
    HIKOO_RELEASE_KEY_FILE: config, HIKOO_RELEASE_PUB_FILE: config, MACOS_SIGN_IDENTITY: "fixture",
    APPLE_API_KEY: config, APPLE_API_KEY_ID: "fixture", APPLE_API_ISSUER: "fixture",
    MACOS_CERTIFICATE_P12_FILE: config, MACOS_CERTIFICATE_PASSWORD: "fixture",
  }).map(([key, value]) => key + "=" + value).join("\n"), { mode: 0o600 });
  await writeFile(mock, String.raw`
import cp from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { FAIL, SHA } = process.env;
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => String(path).replaceAll("\\", "/").endsWith("/desktop/package.json")
  ? JSON.stringify({ version: "0.4.2-rc.1" }) : read(path, ...args);
Object.defineProperty(process, "platform", { value: "darwin" });
const log = (...items) => console.log("TRACE " + JSON.stringify(items));
cp.execFileSync = (cmd, args) => {
  if (cmd === "git") {
    if (args[2] === "rev-parse") return SHA;
    if (args[2] === "ls-remote") return SHA + "\trefs/heads/main";
  }
  if (cmd === "pnpm") log("pnpm", ...args);
  if (cmd === process.execPath && args[0].endsWith("publish-release.mjs")) log("publish", args[args.indexOf("--channel") + 1]);
  if (cmd === "security") {
    const op = args[0];
    if (op === "list-keychains" && args.includes("-s")) {
      log("set", ...args.slice(args.indexOf("-s") + 1));
      return "";
    }
    log(op);
    if (op === "list-keychains") return '   "/Team Keys"\n  "/login"\n  "/Archive"\n';
    if (op === "find-identity") {
      if (FAIL === "SIGINT") process.emit(FAIL);
      if (FAIL === "sign") throw Error("sign failed");
      return "1 valid identities found";
    }
  }
  return "";
};
syncBuiltinESMExports();
`);
  const cli = fileURLToPath(new URL("./local-release.mjs", import.meta.url));
  const run = ({ args = [], FAIL = "" } = {}) => {
    const result = spawnSync(process.execPath, ["--import", pathToFileURL(mock).href, cli, "--local-workspace", "--dry-run",
      "--workspace", base, "--env-file", config, "--pins", pins, "--targets", "macos-x64", "--out", join(base, "out"), ...args],
    { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: base, HOME: base, SHA: sha, FAIL } });
    const trace = result.stdout.split("\n").filter(s => s.startsWith("TRACE ")).map(s => JSON.parse(s.slice(6)));
    return { ...result, trace };
  };
  return { base, run };
}

test("W6-28 local release publishes RCs to beta and rejects explicit stable before building", async t => {
  const { run } = await localCli(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.trace.find(([op]) => op === "publish"), ["publish", "beta"]);
  const failure = run({ args: ["--channel", "stable"] });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Prerelease versions.*stable channel/);
  assert.deepEqual(failure.trace, []);
});

test("W6-29 local signing preserves the complete ordered search list on success, failure and SIGINT", async t => {
  const { base, run } = await localCli(t);
  const original = ["set", "/Team Keys", "/login", "/Archive"];
  for (const [FAIL, status] of [["", 0], ["sign", 1], ["SIGINT", 130]]) {
    const { trace, stderr, status: actual } = run({ FAIL });
    assert.equal(actual, status, stderr);
    assert.deepEqual(trace.slice(0, 2), [["list-keychains"], ["create-keychain"]]);
    assert.deepEqual(trace.find(([op]) => op === "set"),
      ["set", join(base, "out", "hikoo-signing.keychain-db"), ...original.slice(1)]);
    assert.deepEqual(trace.slice(-2), [original, ["delete-keychain"]]);
  }
});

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
