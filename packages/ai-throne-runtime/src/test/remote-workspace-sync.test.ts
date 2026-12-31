import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { DispatchBaselineManifest, RemoteLaneMount } from "@hikoo-core/ai-law-contracts";
import { probeWorkspaceSandbox, seatbeltExecutable, writeResource } from "@hikoo-core/ai-scroll-spec";
import { prepareWorkspaceSandbox } from "../harness-workspace-sandbox.js";
import { RemoteMemberHost } from "../remote-member-host.js";
import { RemoteWorkspaceSync, remoteRepoRelativePath } from "../remote-workspace-sync.js";
import { setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();

test("remote paths preserve Windows and macOS repository topology", () => {
  const root = "C:\\Work Space\\Hub";
  assert.equal(remoteRepoRelativePath(root, "c:\\Work Space\\Hub\\parent\\repo", "win32"), "parent/repo");
  assert.equal(remoteRepoRelativePath("/Volumes/Work Space/Hub", "/Volumes/Work Space/Hub/parent/repo", "darwin"), "parent/repo");
  assert.equal(remoteRepoRelativePath(root, "c:\\Work Space\\Hub\\apps\\docs", "win32"), "apps/docs");
  assert.throws(() => remoteRepoRelativePath(root, root, "win32"), /subdirectory of the workspace/);
  for (const path of ["D:\\outside", "C:\\Work Space\\Elsewhere", "docs\\repo", "node_modules\\repo", "CON\\repo"])
    assert.throws(() => remoteRepoRelativePath(root, path, "win32"), { code: "INVALID_ARGUMENT" });
});

test("clean Git dispatches reuse concurrent cache availability", async t => {
  const root = await realpath(await temporaryDirectory(t, "Dispatch Availability "));
  const hub = join(root, "Hub"), source = join(hub, "repo");
  await mkdir(source, { recursive: true });
  await git(source, "init", "-b", "work");
  await writeFile(join(source, "code.txt"), "baseline\n");
  await git(source, "add", "code.txt");
  await git(source, "-c", "user.name=Hikoo", "-c", "user.email=test@hikoo.invalid", "commit", "-m", "baseline");
  const workspace = { id: "project", name: "Project", specVersion: "1", repos: [{ id: "repo", path: source }] };
  const outgoing = new RemoteWorkspaceSync(), incoming = new RemoteWorkspaceSync();
  const snapshots = await outgoing.snapshot(hub, workspace);
  const [{ pin }] = snapshots;
  assert.equal(pin.hubHeadOid, pin.dispatchBaseOid);
  const previous = { workspaceId: workspace.id, memberId: "qa", dispatchId: "previous", repos: [pin] };
  const coordinates = { workspaceId: workspace.id, memberId: "qa", repoId: pin.repoId, pin };

  const dispatch = async (cache: string, memberId: string,
    availability?: () => Promise<{ tip: boolean; head: boolean; previous?: string }>) => {
    const worker = join(root, memberId);
    await mkdir(worker);
    let bundles = 0;
    const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "remote.workspace.bundle.has" && availability) return await availability() as T;
      if (method === "remote.workspace.applyBaseline") {
        await incoming.checkout(cache, worker, params as unknown as DispatchBaselineManifest, undefined, async () => {});
        return params as T;
      }
      if (method === "remote.workspace.bundle.begin") bundles++;
      return await incoming.bundle(cache, worker, method.slice("remote.workspace.bundle.".length), params, previous) as T;
    };
    await outgoing.sync(hub, workspace, memberId, "dispatch", call, snapshots);
    assert.equal(await git(join(worker, pin.relativePath), "rev-parse", "HEAD"), pin.dispatchBaseOid);
    return bundles;
  };

  await t.test("both callers reuse the commit learned from an older receiver", { concurrency: true }, async t => {
    const cache = join(root, "cache");
    await mkdir(cache);
    await incoming.bundle(cache, root, "has", coordinates);
    await git(join(cache, "repos", pin.repoId), "fetch", source, "HEAD:refs/heads/work");
    assert.deepEqual(await incoming.bundle(cache, root, "has", coordinates, previous),
      { tip: true, head: true, previous: pin.dispatchBaseOid });
    let probes = 0, release!: () => void;
    const bothProbed = new Promise<void>(resolve => { release = resolve; });
    const responses = [{ tip: false, head: true }, { tip: false, head: false, previous: pin.dispatchBaseOid }];
    await Promise.all(responses.map((response, index) => t.test(index === 0 ? "split probe" : "previous pin", async () => {
      const bundles = await dispatch(cache, `seat-${index}`, async () => {
        if (++probes === responses.length) release();
        await bothProbed;
        return response;
      });
      assert.equal(bundles, 0);
    })));
  });

  await t.test("a missing cache object still gets a complete bundle", async () => {
    const cache = join(root, "missing-cache");
    await mkdir(cache);
    assert.equal(await dispatch(cache, "new-seat"), 1);
  });
});

test("a shared lane preserves S3 across unchanged dispatches and fast-forwards acknowledged dirty work", async t => {
  const root = await realpath(await temporaryDirectory(t, "Persistent Lane "));
  const hub = join(root, "Hub"), lane = join(root, "Storage", "lanes", "platform"), cache = join(root, "Storage", "cache");
  const source = join(hub, "repo"), worker = join(lane, "repo");
  await Promise.all([source, lane, cache].map(path => mkdir(path, { recursive: true })));
  await git(source, "init", "-b", "work");
  await writeFile(join(source, ".gitignore"), "node_modules/\n.env\n");
  await writeFile(join(source, "code.txt"), "base\n");
  const commit = async (repo: string, file: string, message: string) => {
    await git(repo, "add", "--", file);
    await git(repo, "-c", "user.name=Hikoo", "-c", "user.email=test@hikoo.invalid", "commit", "-m", message);
  };
  await commit(source, ".", "base");
  const outgoing = new RemoteWorkspaceSync(), incoming = new RemoteWorkspaceSync();
  const workspace = { id: "project", name: "Project", specVersion: "1", repos: [{ id: "repo", path: source }] };
  const mount = { id: "platform", branch: "lane/platform", mode: "lane-writer" } as const;
  let previous: DispatchBaselineManifest | undefined;
  let transfers = 0;
  const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "remote.workspace.applyBaseline") {
      previous = await incoming.checkoutLane(cache, lane, params as unknown as DispatchBaselineManifest, mount, previous);
      return previous as T;
    }
    if (method === "remote.workspace.bundle.begin") transfers++;
    return await incoming.bundle(cache, lane, method.slice("remote.workspace.bundle.".length), params, previous, mount) as T;
  };
  const sync = (dispatch: string) => outgoing.sync(hub, workspace, "seat-one", dispatch, call);
  const collect = () => outgoing.collect(hub, workspace, "seat-two", call, mount);
  const initial = (await sync("initial")).repos[0];
  assert.equal(initial.integratedHubOid, initial.deliveredHubOid);
  await mkdir(join(worker, "node_modules"));
  await writeFile(join(worker, "node_modules", "marker"), "retained");
  await writeFile(join(worker, ".env"), "retained");

  await writeFile(join(worker, "code.txt"), "staged only\n");
  await git(worker, "add", "code.txt");
  await writeFile(join(worker, "code.txt"), "acknowledged change\n");
  const [dirty] = await collect();
  assert.equal(dirty.pendingIndex, true);
  await git(source, "merge", "--ff-only", dirty.workerResultOid);
  await writeFile(join(source, "code.txt"), "hub continued in the same file\n");
  await commit(source, "code.txt", "after acknowledgement");
  const workerHead = await git(worker, "rev-parse", "HEAD");
  const index = await git(worker, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const staged = await readFile(index);
  await assert.rejects(sync("staged-guard"), /尚未合入的暂存内容/);
  assert.equal(await git(worker, "rev-parse", "HEAD"), workerHead);
  assert.equal(await git(worker, "show", ":code.txt"), "staged only");
  assert.equal(await readFile(join(worker, "code.txt"), "utf8"), "acknowledged change\n");
  assert.deepEqual(await readFile(index), staged);
  await git(worker, "reset", "HEAD", "--", "code.txt");
  const advanced = (await sync("fast-forward")).repos[0];
  assert.equal(advanced.hubDiverged, false);
  assert.equal(advanced.integratedHubOid, advanced.deliveredHubOid);
  assert.equal(await readFile(join(worker, "code.txt"), "utf8"), "hub continued in the same file\n");
  assert.equal(await git(worker, "status", "--porcelain"), "");

  await writeFile(join(worker, "code.txt"), "worker commitment\n");
  await commit(worker, "code.txt", "worker commit");
  const head = await git(worker, "rev-parse", "HEAD");
  await writeFile(join(worker, "working.txt"), "uncommitted worker data\n");
  await writeFile(join(source, "code.txt"), "independent hub change\n");
  await commit(source, "code.txt", "independent hub commit");
  const hubTip = await git(source, "rev-parse", "HEAD");
  const first = (await sync("first-s3")).repos[0];
  const sent = transfers;
  const again = (await sync("second-s3")).repos[0];
  assert.equal(transfers, sent, "Repeated baseline must use the object already on the worker");
  assert.equal(first.hubDiverged, true);
  assert.equal(again.hubDiverged, true);
  assert.equal(again.deliveredHubOid, hubTip);
  assert.equal(again.integratedHubOid, advanced.integratedHubOid);
  assert.equal(await git(worker, "rev-parse", "HEAD"), head);
  assert.equal(await readFile(join(worker, "node_modules", "marker"), "utf8"), "retained");
  assert.equal(await readFile(join(worker, ".env"), "utf8"), "retained");
  const [firstReturn] = await collect();
  assert.equal(await git(source, "rev-parse", firstReturn.workerResultOid + "^"), head);
  await writeFile(join(worker, "working.txt"), "rewritten worker data\n");
  const [nextReturn] = await collect();
  assert.equal(nextReturn.archivedPreviousOid, firstReturn.workerResultOid);
  assert.equal(await git(source, "for-each-ref", "--format=%(objectname)", "refs/hikoo/archive/lane/platform"), firstReturn.workerResultOid);
  assert.ok(previous);
  await incoming.checkoutLane(cache, lane, previous, { ...mount, branch: "lane/alternate" }, previous);
  assert.equal(await git(worker, "branch", "--show-current"), "lane/alternate");
  await incoming.checkoutLane(cache, lane, previous, mount, previous);
  assert.equal(await git(worker, "branch", "--show-current"), mount.branch);
  assert.equal(await readFile(join(worker, "working.txt"), "utf8"), "rewritten worker data\n");

  await outgoing.prepareLocalLane(hub, workspace, { ...mount, branch: "local/first" });
  await outgoing.prepareLocalLane(hub, workspace, { ...mount, branch: "local/second" });
  await outgoing.prepareLocalLane(hub, workspace, { ...mount, branch: "local/first" });
  assert.equal(await git(join(hub, "lanes", mount.id, "repo"), "branch", "--show-current"), "local/first");
});

test("bundle snapshots preserve the live index and send back only changes relative to the dispatch", async t => {
  const root = await temporaryDirectory(t, "Bundle Paths ");
  const hub = join(root, "Hub"), worker = join(root, "Worker"), cache = join(root, "Git Objects");
  const repos = ["repo-app", "repo-lib"].map(id => ({ id, path: join(hub, id) }));
  await Promise.all([worker, cache, ...repos.map(repo => repo.path)].map(path => mkdir(path, { recursive: true })));
  for (const { path } of repos) {
    await git(path, "init", "-b", "work");
    await writeFile(join(path, "code.txt"), "base\n");
    await writeFile(join(path, ".gitignore"), "node_modules/\nignored.txt\n");
    await git(path, "add", ".");
    await git(path, "-c", "user.name=Hikoo", "-c", "user.email=test@hikoo.invalid", "commit", "-m", "initial");
  }
  await writeFile(join(repos[0].path, "code.txt"), "staged\n");
  await git(repos[0].path, "add", "code.txt");
  await writeFile(join(repos[0].path, "code.txt"), "dirty\n");
  await writeFile(join(repos[0].path, "local.txt"), "untracked\n");
  await writeFile(join(repos[0].path, "ignored.txt"), "intentionally tracked\n");
  await git(repos[0].path, "add", "-f", "ignored.txt");
  await mkdir(join(repos[0].path, "node_modules"));
  await writeFile(join(repos[0].path, "node_modules", "local"), "excluded\n");
  await git(repos[0].path, "add", "-f", "node_modules/local");
  const index = await readFile(join(repos[0].path, ".git", "index"));
  const sync = new RemoteWorkspaceSync(), incoming = new RemoteWorkspaceSync();
  const workspace = { id: "group", name: "Group", specVersion: "1", repos };
  let baseline: DispatchBaselineManifest | undefined;
  let bytes = 0;
  const call = async <T>(method: string, params: Record<string, unknown>) => {
    if (method === "remote.workspace.applyBaseline") {
      const next = params as unknown as DispatchBaselineManifest;
      await incoming.checkout(cache, worker, next, baseline, async () => { baseline = next; });
      return next as T;
    }
    if (method === "remote.workspace.bundle.write") bytes += (params.chunk as { data: string }).data.length;
    return await incoming.bundle(cache, worker, method.slice("remote.workspace.bundle.".length), params, baseline) as T;
  };
  const manifest = await sync.sync(hub, workspace, "qa", "dispatch-one", call);
  assert.equal(manifest.repos[0].isDirtySnapshot, true);
  assert.ok(bytes > 0);
  assert.deepEqual(await readFile(join(repos[0].path, ".git", "index")), index);
  assert.equal(await readFile(join(worker, "repo-app", "local.txt"), "utf8"), "untracked\n");
  assert.equal(await readFile(join(worker, "repo-app", "ignored.txt"), "utf8"), "intentionally tracked\n");
  await assert.rejects(lstat(join(worker, "repo-app", "node_modules", "local")), { code: "ENOENT" });
  const marker = join(worker, "repo-lib", "node_modules", ".keep-cache");
  await mkdir(join(worker, "repo-lib", "node_modules"));
  await writeFile(marker, "retained");
  bytes = 0;
  await sync.sync(hub, workspace, "qa", "dispatch-two", call);
  assert.equal(bytes, 0);
  assert.equal(await readFile(marker, "utf8"), "retained");
  const unchanged = await incoming.snapshot(hub, workspace, worker);
  let requests = 0;
  const cached = await sync.snapshotOnHub(hub, workspace, "qa", unchanged.map(row => row.pin), (...args) => {
    requests++;
    return call(...args);
  });
  assert.equal(requests, 0);
  assert.deepEqual(cached.map(row => row.pin), unchanged.map(row => row.pin));
  await writeFile(join(worker, "repo-lib", "code.txt"), "base\nworker fix\n");
  const returned = await sync.collect(hub, workspace, "qa", call);
  assert.deepEqual(returned.map(({ repoId, trackingRef, changedFiles }) => ({ repoId, trackingRef, changedFiles })), [
    { repoId: "repo-lib", trackingRef: "refs/remotes/hikoo/qa/work", changedFiles: 1 },
  ]);
  assert.match(await git(repos[1].path, "diff", returned[0].dispatchBaseOid, returned[0].trackingRef), /\+worker fix/);
  assert.equal(await readFile(join(repos[1].path, "code.txt"), "utf8"), "base\n");
  assert.deepEqual(await readFile(join(repos[0].path, ".git", "index")), index);
});

async function workerFixture(t: TestContext, runTurn: () => Promise<unknown> = async () => []) {
  const root = await realpath(await temporaryDirectory(t, "Wave Five "));
  const hub = join(root, "Hub"), home = join(root, "Worker");
  const repos = ["repo-app", "repo-lib"].map(id => ({ id, path: join(hub, id) }));
  const commit = async (path: string, text: string) => {
    await writeFile(join(path, "code.txt"), text + "\n");
    await git(path, "add", ".");
    await git(path, "-c", "user.name=Hikoo", "-c", "user.email=test@hikoo.invalid", "commit", "-m", text);
  };
  await mkdir(home);
  for (const { path } of repos) {
    await mkdir(path, { recursive: true });
    await git(path, "init", "-b", "work");
    await writeFile(join(path, ".gitignore"), "node_modules/\n");
    await commit(path, "base");
  }
  const device = "hk_dev_" + "a".repeat(32);
  const base = join(home, "remote-workspaces", "hk_host_" + "a".repeat(32), "group");
  const host = new RemoteMemberHost({ home, call: async (_plugin, method) => method === "harness.send" ? runTurn() : [],
    reverse: async () => { throw Error("Unexpected reverse call"); },
    event() {}, revokeWorkspaceKeys: async () => {} });
  t.after(() => host.close());
  const workspace = { id: "group", name: "Group", specVersion: "1", repos };
  const sync = new RemoteWorkspaceSync();
  const call = (memberId: string) => async <T>(method: string, params: Record<string, unknown>) =>
    await host.invoke(device, method, { workspaceId: workspace.id, memberId, ...params }) as T;
  async function seat(memberId: string, binding: Record<string, unknown> = { harness: "test-cli" }, lane?: RemoteLaneMount) {
    const invoke = call(memberId);
    await invoke("remote.workspace.prepareContext", { leaseId: randomUUID(), workspaceName: workspace.name, lane,
      member: { id: memberId, name: memberId, role: "", ...binding },
      repos: repos.map(({ id }) => ({ id, relativePath: id })), rules: "" });
    return {
      root: lane ? join(base, "lanes", lane.id) : join(base, "seats", memberId),
      invoke,
      sync: (dispatchId: string) => sync.sync(hub, workspace, memberId, dispatchId, invoke),
      collect: () => sync.collect(hub, workspace, memberId, invoke, lane),
      worktree: <T>(params: Record<string, unknown>) =>
        invoke<T>("remote.member.call", { method: "worktree.manage", params }),
    };
  }
  return { home, repos, commit, seat, cache: join(base, "cache", "repos") };
}

const writer = { id: "build", branch: "lane/build", mode: "lane-writer" } as const;

test("a writable lane keeps Git locks and objects in its sandbox and takes over an old worktree", async t => {
  const { home, repos, seat, cache } = await workerFixture(t);
  setTestEnv(t, "HOME", home);
  const old = await (await seat("old")).sync("base");
  const qa = await seat("qa", undefined, writer);
  const app = join(qa.root, "repo-app");
  await git(join(cache, "repo-app"), "worktree", "add", "-b", writer.branch, app, old.repos[0].dispatchBaseOid);
  await writeFile(join(app, "code.txt"), "keep edits\n");
  await qa.sync("one");
  assert.equal(await readFile(join(app, "code.txt"), "utf8"), "keep edits\n");
  const sandbox = await prepareWorkspaceSandbox(qa.root, { repos: repos.map(({ id }) => ({ id, path: join(qa.root, id) })) },
    "qa", undefined, undefined, home, join(home, "private"), "cli", false, false, undefined, { ephemeralTemp: true });
  t.after(() => sandbox.release?.());
  const probe = await probeWorkspaceSandbox();
  const gitDir = await git(app, "rev-parse", "--path-format=absolute", "--git-common-dir");
  assert.ok(gitDir.startsWith(qa.root), gitDir);
  if (sandbox.fileBoundary) {
    assert.ok(sandbox.fileBoundary.writeRoots.includes(qa.root));
    assert.ok(!sandbox.fileBoundary.writeRoots.includes(cache));
  }
  const command = "git add code.txt && git -c user.name=Fixture -c user.email=qa@example.org commit -m proof";
  if (probe.supported && probe.platform === "darwin") await run(seatbeltExecutable,
    ["-p", "(version 1)(allow default)" + sandbox.rules, "/bin/sh", "-c", command], { cwd: app });
  else if (probe.supported && "bwrap" in probe && probe.bwrap) await run(probe.bwrap,
    ["--ro-bind", "/", "/", "--bind", qa.root, qa.root, "--dev", "/dev", "--", "/bin/sh", "-c", command], { cwd: app });
  else {
    t.diagnostic("OS sandbox unavailable. Checking the actual Git directory and host commit.");
    await git(app, "add", "code.txt");
    await git(app, "-c", "user.name=Fixture", "-c", "user.email=qa@example.org", "commit", "-m", "proof");
  }
  assert.equal((await qa.collect())[0].workerResultOid, await git(app, "rev-parse", "HEAD"));
});

test("a clean writer follows a withdrawn dirty dispatch without returning it as work", async t => {
  const { repos, seat } = await workerFixture(t);
  const qa = await seat("qa", undefined, writer);
  for (const { path } of repos) await writeFile(join(path, "code.txt"), "temporary\n");
  const first = await qa.sync("dirty");
  for (const { path } of repos) await writeFile(join(path, "code.txt"), "base\n");
  const lib = join(qa.root, "repo-lib");
  await writeFile(join(lib, "code.txt"), "staged\n");
  await git(lib, "add", "code.txt");
  await writeFile(join(lib, "code.txt"), "temporary\n");
  await qa.sync("withdrawn");
  assert.equal(await git(join(qa.root, "repo-app"), "rev-parse", "HEAD"), first.repos[0].hubHeadOid);
  await assert.rejects(qa.collect(), /暂存/);
  assert.equal(await git(lib, "show", ":code.txt"), "staged");
  await git(lib, "restore", "--staged", "code.txt");
  await qa.sync("withdrawn-again");
  assert.equal(await git(lib, "rev-parse", "HEAD"), first.repos[1].hubHeadOid);
  assert.ok(!(await qa.collect()).some(row => row.repoId === "repo-lib"));
  assert.ok(!(await qa.collect()).some(row => row.repoId === "repo-app"));
});

test("a return cannot discard an independent index, but accepts ordinary staged changes", async t => {
  const { seat } = await workerFixture(t);
  const qa = await seat("qa", undefined, writer);
  await qa.sync("base");
  const app = join(qa.root, "repo-app");
  await writeFile(join(app, "code.txt"), "staged\n");
  await git(app, "add", "code.txt");
  await writeFile(join(app, "code.txt"), "base\n");
  await assert.rejects(qa.collect(), /暂存/);
  assert.equal(await git(app, "show", ":code.txt"), "staged");
  await git(app, "restore", "code.txt");
  const [returned] = await qa.collect();
  assert.equal(returned.changedFiles, 1);
  assert.equal(returned.pendingIndex, undefined);
});

test("a later ignored-file conflict rolls back the first writer repo and its hub ref", async t => {
  const { repos, commit, seat } = await workerFixture(t);
  const qa = await seat("qa", undefined, writer);
  await appendFile(join(repos[1].path, ".gitignore"), "proof.txt\n");
  await commit(repos[1].path, "ignore proof");
  const initial = await qa.sync("initial");
  const app = join(qa.root, "repo-app"), proof = join(qa.root, "repo-lib", "proof.txt");
  await writeFile(proof, "keep");
  await commit(repos[0].path, "advance");
  await writeFile(join(repos[1].path, "proof.txt"), "now tracked");
  await git(repos[1].path, "add", "-f", "proof.txt");
  await commit(repos[1].path, "conflict");
  await assert.rejects(qa.sync("failed"), /would be overwritten/i);
  for (const ref of ["HEAD", "refs/remotes/hub/work"]) assert.equal(await git(app, "rev-parse", ref), initial.repos[0].dispatchBaseOid);
  assert.equal(await readFile(proof, "utf8"), "keep");
  assert.deepEqual(await qa.collect(), []);
});

test("collecting a running seat rejects the sync even if the turn ends before checkout", async t => {
  let startTurn!: () => void;
  let finishTurn!: () => void;
  const started = new Promise<void>(resolve => { startTurn = resolve; });
  const finished = new Promise<void>(resolve => { finishTurn = resolve; });
  const messageId = "dirty-turn";
  const { repos, seat } = await workerFixture(t, async () => {
    startTurn();
    await finished;
    return { messageId, accepted: true, complete: true };
  });
  const qa = await seat("qa");
  const initial = await qa.sync("one");
  const workerFile = join(qa.root, "repo-lib", "code.txt");
  const workerEdit = "base\nworker fix\n";
  const sent = qa.invoke("remote.member.call", { method: "harness.send", params: { messageId } });
  await started;
  await assert.rejects(async () => {
    try {
      await writeFile(workerFile, workerEdit);
      await qa.collect();
    } finally {
      finishTurn();
      await sent;
    }
    await qa.sync("two");
  }, { code: "BUSY" });
  assert.deepEqual(JSON.parse(await readFile(join(qa.root, ".hikoo", "dispatch.json"), "utf8")), initial);
  assert.equal(await readFile(workerFile, "utf8"), workerEdit);
  const [returned] = await qa.collect();
  assert.equal(returned.repoId, "repo-lib");
  await qa.sync("two");
  assert.equal(await git(repos[1].path, "show", returned.trackingRef + ":code.txt"), workerEdit.trimEnd());
  assert.equal(await readFile(workerFile, "utf8"), "base\n");
});

test("a conflicting later repository leaves the whole dispatch intact and a confirmed return permits retry", async t => {
  const { repos, commit, seat, cache } = await workerFixture(t);
  const qa = await seat("qa"), initial = await qa.sync("one");
  const app = join(qa.root, "repo-app"), lib = join(qa.root, "repo-lib");
  const libChange = join(lib, "worker.txt");
  const marker = join(lib, "node_modules", ".keep");
  await mkdir(join(lib, "node_modules"));
  await writeFile(marker, "retained");
  await writeFile(libChange, "worker fix\n");
  for (const repo of repos) await commit(repo.path, "Hub changes " + repo.id);
  await assert.rejects(qa.sync("two"), { code: "FAILED_PRECONDITION" });
  assert.equal(await git(app, "rev-parse", "HEAD"), initial.repos[0].dispatchBaseOid);
  assert.equal(await readFile(join(app, "code.txt"), "utf8"), "base\n");
  assert.deepEqual(JSON.parse(await readFile(join(qa.root, ".hikoo", "dispatch.json"), "utf8")), initial);
  await assert.rejects(git(join(cache, "repo-app"), "rev-parse", "--verify", "refs/hikoo/dispatch/qa/two"));
  const returned = await qa.collect();
  assert.deepEqual(returned.map(row => row.repoId), ["repo-lib"]);
  await assert.rejects(git(repos[0].path, "rev-parse", "--verify", "refs/remotes/hikoo/qa/work"));
  const next = await qa.sync("two");
  assert.equal(await git(app, "rev-parse", "HEAD"), next.repos[0].dispatchBaseOid);
  assert.equal(await git(lib, "rev-parse", "HEAD"), next.repos[1].dispatchBaseOid);
  assert.equal(await readFile(marker, "utf8"), "retained");
  await assert.rejects(lstat(libChange), { code: "ENOENT" });
  assert.deepEqual(await qa.collect(), []);
  await qa.sync("three");
  assert.equal(await git(join(cache, "repo-lib"), "rev-parse", "refs/hikoo/dispatch/qa/three"), next.repos[1].dispatchBaseOid);
});

test("a mounted branch starts at its own seat pin and returns edits from that tree", async t => {
  const { repos, commit, seat } = await workerFixture(t);
  const qa = await seat("qa"), dev = await seat("dev");
  const qaBaseline = await qa.sync("one");
  await commit(repos[0].path, "later Hub commit");
  await dev.sync("two");
  const { path } = await qa.worktree<{ path: string }>({ action: "create", repoId: "repo-app", branch: "fix/qa" });
  assert.equal(await git(path, "rev-parse", "HEAD"), qaBaseline.repos[0].dispatchBaseOid);
  await writeFile(join(path, "fix.txt"), "from the mounted tree\n");
  const returned = await qa.collect();
  assert.deepEqual(returned.map(row => [row.repoId, row.trackingRef]), [["repo-app", "refs/remotes/hikoo/qa/fix/qa"]]);
  assert.match(await git(repos[0].path, "show", returned[0].trackingRef + ":fix.txt"), /from the mounted tree/);
});

test("Git refusing a later checkout restores earlier checkouts and preserves the ignored file", async t => {
  const { repos, commit, seat, cache } = await workerFixture(t);
  const qa = await seat("qa");
  await appendFile(join(repos[1].path, ".gitignore"), "private-*.txt\n");
  await commit(repos[1].path, "Add ignored cache pattern");
  const initial = await qa.sync("one");
  const app = join(qa.root, "repo-app");
  const cacheFile = join(qa.root, "repo-lib", "private-cache.txt");
  await writeFile(cacheFile, "Worker cache");
  await commit(repos[0].path, "new app baseline");
  await writeFile(join(repos[1].path, "private-cache.txt"), "now part of the Hub tree");
  await git(repos[1].path, "add", "-f", "private-cache.txt");
  await commit(repos[1].path, "new lib baseline");
  await assert.rejects(qa.sync("two"), /would be overwritten by checkout/i);
  assert.equal(await git(app, "rev-parse", "HEAD"), initial.repos[0].dispatchBaseOid);
  assert.deepEqual(JSON.parse(await readFile(join(qa.root, ".hikoo", "dispatch.json"), "utf8")), initial);
  assert.equal(await readFile(cacheFile, "utf8"), "Worker cache");
  await assert.rejects(git(join(cache, "repo-app"), "rev-parse", "--verify", "refs/hikoo/dispatch/qa/two"));
  const movedCache = join(qa.root, "repo-lib", "private-retained.txt");
  await rename(cacheFile, movedCache);
  const next = await qa.sync("two");
  assert.equal(await git(app, "rev-parse", "HEAD"), next.repos[0].dispatchBaseOid);
  assert.equal(await readFile(movedCache, "utf8"), "Worker cache");
  assert.deepEqual(await qa.collect(), []);
});

test("a return confirmed by the Hub is preserved while the next dispatch starts clean at the same pin", async t => {
  const { repos, seat } = await workerFixture(t);
  const qa = await seat("qa");
  await qa.sync("one");
  const fix = join(qa.root, "repo-app", "fix.txt");
  await writeFile(fix, "confirmed fix\n");
  const [returned] = await qa.collect();
  await qa.sync("two");
  assert.match(await git(repos[0].path, "show", returned.trackingRef + ":fix.txt"), /confirmed fix/);
  await assert.rejects(lstat(fix), { code: "ENOENT" });
  assert.deepEqual(await qa.collect(), []);
});

test("remote worktree and return operations honor inherited and explicit read-only seat permissions", async t => {
  const { home, seat } = await workerFixture(t);
  await writeResource(home, "identity", "reader", { name: "Reader", harness: "test-cli", permissionMode: "read-only" });
  const inherited = await seat("inherited", { identity: "reader" });
  const explicit = await seat("explicit", { harness: "test-cli", permissionMode: "read-only" });
  const writer = await seat("writer", { identity: "reader", permissionMode: "edits" });
  for (const [id, member] of [["inherited", inherited], ["explicit", explicit]] as const) {
    await member.sync("one");
    assert.deepEqual(await member.worktree({ action: "list" }), { action: "list", worktrees: [] });
    await assert.rejects(member.worktree({ action: "create", repoId: "repo-app", branch: "fix/" + id }), { code: "FORBIDDEN" });
    await writeFile(join(member.root, "repo-app", "code.txt"), "a local change\n");
    assert.equal(await member.invoke("remote.workspace.bundle.collect", { repoId: "repo-app", includeMounted: true }), null);
    assert.deepEqual(await member.collect(), []);
  }
  await writer.sync("one");
  const { path } = await writer.worktree<{ path: string }>({ action: "create", repoId: "repo-app", branch: "fix/writer" });
  await writeFile(join(path, "code.txt"), "writer change\n");
  assert.equal((await writer.collect()).length, 1);
});
