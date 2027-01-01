import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { isValidHikooId, PROXY_NODE_DIRECT, SANDBOX_EGRESS_MODES, SANDBOX_LOCAL_PORT_MODES, type HarnessTuiPrepareOptions } from "@hikoo-core/ai-law-contracts";
import { ensureWorkspaceTmpLink, inspectWorkspaceTmpLink, probeWorkspaceSandbox, probeWorkspaceSeatbelt, readGroup, removeStaleWorkspaceTmpLink, resolveWorkspaceExtraWritePaths,
  seatbeltExecutable, workspacePaths, workspaceTmpLinkPath, writeGroup, writeNetworkRoutingConfig, writeResource,
  type Mcp, type Skill } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import { isolatedProxyEnvironment, prepareHarnessEgress, seatbeltNetworkRules } from "../harness-egress.js";
import { linuxSandboxNetwork, prepareLinuxSandbox } from "../harness-linux-sandbox.js";
import { isLocalBrowserTool, isPlaywrightMcpServer, playwrightBrowsersPath, prepareWorkspaceSandbox, workspaceSandboxEnvKeys } from "../harness-workspace-sandbox.js";
import type { NetworkService } from "../network-service.js";
import { prepareTuiLaunch } from "../tui-launch.js";
import { setTestEnv } from "./daemon-fixture.js";
import { FakeAdapter } from "./fake-adapter.js";
import { bridgeAdapter, owner, setupSessions } from "./session-fixture.js";

const execute = promisify(execFile);
const macOnly = { skip: process.platform !== "darwin" };
const seatbelt = await probeWorkspaceSeatbelt();
const kernelOnly = { skip: macOnly.skip || (seatbelt.nested === true && "Outer Seatbelt rejects nested profiles") };
function network(lockdown: boolean) {
  return { openHarnessProxy: async () => ({ url: "http://127.0.0.1:1", localPortMode: "all-local",
    egressMode: lockdown ? "proxy-only" : "proxy-routed", release: async () => {} }) } as unknown as NetworkService;
}
async function fixture(t: TestContext, parent = tmpdir()) {
  const base = await realpath(await mkdtemp(join(parent, "work-boundary-")));
  const root = join(base, "workspace with a deliberately long path for Unix sockets");
  await mkdir(root);
  t.after(async () => {
    await rm(workspacePaths(root).tmp, { recursive: true, force: true });
    await removeStaleWorkspaceTmpLink(root);
    await rm(base, { recursive: true, force: true });
  });
  return { base, root };
}

test("Windows workspace CLI gets distinct releasable temp paths and preserves browser sandboxing", async t => {
  const { base, root } = await fixture(t);
  const prepare = () => prepareWorkspaceSandbox(root, { repos: [] }, "member", undefined,
    { env: { Temp: "old", HIKOO_SANDBOX_WRITE_BOUNDARY: "1" } }, join(base, "home"), join(base, "private"), "cli",
    false, false, undefined, { platform: "win32" });
  const [first, second] = await Promise.all([prepare(), prepare()]);
  t.after(async () => { await first.release?.(); await second.release?.(); });
  assert.notEqual(first.tempRoot, second.tempRoot);
  assert.equal(first.fileBoundary, undefined);
  assert.equal(first.rules, undefined);
  assert.equal(first.sandboxEnv, undefined);
  const env = first.environment?.env;
  assert.equal(env?.Temp, undefined);
  assert.ok(env?.TMPDIR);
  assert.equal(await realpath(env.TMPDIR), first.tempRoot);
  assert.equal(env.TMPDIR, env.TEMP);
  assert.equal(env.TMPDIR, env.TMP);

  setTestEnv(t, "HIKOO_WIN_JOB_HELPER", "unavailable.exe");
  const probe = await probeWorkspaceSandbox("win32");
  assert.equal(probe.supported, false);
  assert.equal(probe.writeBoundaryLevel, "none");
  assert.equal(probe.processTreeIsolated, false);
  assert.equal(probe.proxyEnforced, true);
  assert.match(probe.reason!, /暂不支持系统级目录写锁定/);
  assert.match(probe.reason!, /配置本机代理与独立临时目录/);
  assert.match(probe.reason!, /不阻止程序绕过代理直接联网/);
  assert.match(probe.reason!, /运行条件就绪时自动回收子进程树/);
  assert.doesNotMatch(probe.reason!, /ConPTY|\bPTY\b|helper|Job Object|直连 Socket/i);

  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const egress = await prepareHarnessEgress(network(true), "fixture.exe", "cli", first.environment, join(base, "private"),
      { workspace: first, spawnPrefix: true });
    try {
      assert.equal(egress.entryPath, "fixture.exe");
      assert.equal(egress.environment.env?.HTTPS_PROXY, "http://127.0.0.1:1");
      assert.equal(egress.environment.env?.NODE_USE_ENV_PROXY, "1");
      for (const key of ["HIKOO_SANDBOX_WRITE_BOUNDARY", "ELECTRON_DISABLE_SANDBOX", "PLAYWRIGHT_MCP_SANDBOX", "AGENT_BROWSER_ARGS"])
        assert.equal(egress.environment.env?.[key], undefined, key);
    } finally { await egress.release(); }
  } finally { Object.defineProperty(process, "platform", { value: original }); }
  await assert.rejects(lstat(first.tempRoot!), { code: "ENOENT" });
  assert.ok((await lstat(second.tempRoot!)).isDirectory());
});

test("Windows workspace CLI tolerates a missing extra directory and still rejects protected overlap", async t => {
  const { base, root } = await fixture(t);
  const user = join(base, "user"), home = join(base, "Hikoo Data"), privateRoot = join(base, "Protected Data");
  const localAppData = join(base, "AppData", "Local"), localHikoo = join(localAppData, "Hikoo");
  const missing = join(base, "extra", "missing"), file = join(base, "not-a-directory");
  await Promise.all([user, home, privateRoot, localHikoo].map(path => mkdir(path, { recursive: true })));
  await writeFile(file, "fixture");
  setTestEnv(t, process.platform === "win32" ? "USERPROFILE" : "HOME", user);
  setTestEnv(t, "LOCALAPPDATA", localAppData);
  setTestEnv(t, "HIKOO_PRIVATE_HOME", privateRoot);
  const prepare = async (...extraWritePaths: string[]) => {
    const scope = await prepareWorkspaceSandbox(root, { repos: [], sandbox: { extraWritePaths } }, "member", undefined,
      undefined, home, privateRoot, "cli", false, false, undefined, { platform: "win32" });
    t.after(() => scope.release?.());
    return scope;
  };

  await t.test("absent directory", async () => {
    const scope = await prepare(missing);
    assert.ok(scope.tempRoot);
    assert.equal(scope.fileBoundary, undefined);
    await assert.rejects(lstat(missing), { code: "ENOENT" });
  });
  await t.test("protected entries alongside absent entries", async () => {
    const blocked = [privateRoot, join(home, "not-created")];
    if (process.platform === "win32") blocked.push(localHikoo);
    for (const path of blocked) {
      await assert.rejects(prepare(missing, path), { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_PROTECTED", path } });
    }
  });
  await t.test("an existing file is still invalid", async () => {
    await assert.rejects(prepare(file), { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_MISSING", path: file } });
  });
});

test("workspace sandbox assigns writable tool caches and preserves an existing pnpm store", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
  const { base, root } = await fixture(t);
  const user = join(base, "user"), home = join(base, "home"), privateRoot = join(base, "private");
  await Promise.all([user, home, privateRoot].map(path => mkdir(path)));
  setTestEnv(t, "HOME", user);
  const pnpm = join(root, "existing-pnpm-store");
  const sandbox = await prepareWorkspaceSandbox(root, { repos: [] }, "member", undefined,
    { env: { PNPM_STORE_DIR: pnpm } }, home, privateRoot, "cli", false, false, undefined, { ephemeralTemp: true });
  try {
    for (const name of ["GOCACHE", "GOMODCACHE", "GOPATH", "CARGO_HOME", "GRADLE_USER_HOME", "PIP_CACHE_DIR", "UV_CACHE_DIR"]) {
      const cache = sandbox.sandboxEnv?.[name];
      assert.ok(cache, name);
      assert.ok(isPathWithin(join(workspacePaths(root).hikoo, "cache"), cache), cache);
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, "fixture"), "writable");
    }
    assert.equal(sandbox.sandboxEnv?.PNPM_STORE_DIR, undefined);
    assert.equal(sandbox.environment?.env?.PNPM_STORE_DIR, pnpm);
    assert.equal(sandbox.sandboxEnv?.AGENT_BROWSER_ARGS, "--no-sandbox");
    const socketDir = sandbox.sandboxEnv?.AGENT_BROWSER_SOCKET_DIR;
    assert.ok(socketDir);
    assert.equal(dirname(socketDir), sandbox.environment?.env?.TMPDIR);
    assert.equal(dirname(await realpath(socketDir)), sandbox.tempRoot);
    assert.equal(sandbox.environment?.env?.AGENT_BROWSER_SOCKET_DIR, undefined);
  } finally { await sandbox.release?.(); }
});

test("standalone Seatbelt sessions include a new engine directory and exclude files and dangling links", macOnly, async t => {
  const { base, root } = await fixture(t);
  const home = join(base, "user"), engine = join(home, ".aider");
  const link = join(home, "dangling"), file = join(home, "config-file");
  await mkdir(home);
  await symlink(join(base, "missing-target"), link);
  await writeFile(file, "keep");
  setTestEnv(t, "HOME", home);
  const scope = await prepareWorkspaceSandbox(root, { repos: [] }, "ext-fixture", undefined,
    { dataDir: engine, configDir: file, stateDir: link, cacheDir: join(link, "nested") },
    join(base, "hikoo-home"), join(base, "private"), "cli", false, false, undefined, { ephemeralTemp: true });
  t.after(() => scope.release?.());
  const allowed = scope.fileBoundary?.writeRoots;
  assert.ok(allowed?.includes(engine));
  for (const excluded of [home, file, link, join(link, "nested"), join(base, "missing-target")]) {
    assert.equal(allowed?.includes(excluded), false, excluded);
  }
  if (process.platform === "darwin" && seatbelt.supported) {
    const history = join(engine, "hikoo-sessions", "first.md");
    await execute(seatbeltExecutable, ["-p", "(version 1)(allow default)" + scope.rules, process.execPath, "-e",
      "const fs = require('node:fs'); const file = process.argv[1]; fs.mkdirSync(require('node:path').dirname(file), { recursive: true }); fs.writeFileSync(file, 'first turn');",
      history], { timeout: 5_000 });
    assert.equal(await readFile(history, "utf8"), "first turn");
  }
});

test("Linux launcher plans keep missing engine paths out of required bind mounts", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
  const { base, root } = await fixture(t);
  const home = join(base, "user"), existing = join(home, "config"), missing = join(home, "missing");
  await mkdir(existing, { recursive: true });
  setTestEnv(t, "HOME", home);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    const scope = await prepareWorkspaceSandbox(root, { repos: [] }, "ext-fixture", undefined,
      { configDir: existing, dataDir: missing }, join(base, "hikoo-home"), join(base, "private"), "cli",
      true, false, undefined, { ephemeralTemp: true });
    t.after(() => scope.release?.());
    const roots = scope.fileBoundary?.writeRoots;
    assert.ok(roots);
    assert.ok(roots.includes(existing));
    for (const absent of [missing, join(home, ".codex")]) assert.equal(roots.includes(absent), false, absent);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("native network profiles cover the 2 × 3 egress matrix and Linux socat degradation", () => {
  for (const local of SANDBOX_LOCAL_PORT_MODES) {
    for (const mode of SANDBOX_EGRESS_MODES) {
      const needsIsolation = local === "restricted" || mode !== "proxy-routed";
      const linux = linuxSandboxNetwork(local, mode, true), degraded = linuxSandboxNetwork(local, mode, false);
      assert.equal(linux.isolated, needsIsolation);
      assert.equal(linux.proxyLoopback, local === "all-local" && mode !== "proxy-routed");
      assert.equal(Boolean(linux.warning), linux.proxyLoopback);
      assert.equal(degraded.isolated, false);
      assert.equal(degraded.proxyLoopback, false);
      assert.equal(Boolean(degraded.warning), needsIsolation);
      const openCodeV1 = linuxSandboxNetwork(local, mode, true, true);
      assert.equal(openCodeV1.isolated, false);
      assert.equal(Boolean(openCodeV1.warning), needsIsolation);
      const rules = seatbeltNetworkRules(local, mode, [5501, 5501, 5502]);
      assert.equal(Boolean(rules), needsIsolation);
      assert.equal(rules.includes("(deny network-outbound)"), mode !== "proxy-routed");
      assert.equal(rules.match(/localhost:5501/g)?.length ?? 0, local === "restricted" ? 1 : 0);
      if (local === "restricted") assert.doesNotMatch(rules, /allow network-outbound[^)]*localhost:\*/);
    }
  }
});

test("restricted Seatbelt and Linux launch environments send loopback traffic to the proxy", async t => {
  const proxy = "http://127.0.0.1:5501";
  for (const linux of [false, true]) {
    const isolated = linux ? linuxSandboxNetwork("restricted", "proxy-routed", true).isolated : true;
    assert.deepEqual(isolatedProxyEnvironment(proxy, "restricted", "proxy-routed", isolated, linux), {
      NO_PROXY: "", no_proxy: "", PLAYWRIGHT_MCP_PROXY_SERVER: proxy,
    });
    assert.deepEqual(isolatedProxyEnvironment(proxy, "restricted", "proxy-routed", false, linux), {});
    assert.deepEqual(isolatedProxyEnvironment(proxy, "all-local", "proxy-routed", false, linux), {});
  }
  const rules = seatbeltNetworkRules("restricted", "proxy-routed", [5501]);
  assert.match(rules, /deny network-outbound \(remote ip "localhost:\*"\)/);
  assert.match(rules, /allow network-outbound \(remote ip "localhost:5501"\)/);
  const { base } = await fixture(t);
  const linux = await prepareLinuxSandbox({
    bwrap: "bwrap", socat: "socat", directory: base, allowedPorts: [],
    network: linuxSandboxNetwork("restricted", "proxy-routed", true), quote: JSON.stringify,
  });
  try {
    assert.ok(linux.args.includes("--unshare-net"));
    const launch = await readFile(linux.args.at(-1)!, "utf8");
    assert.match(launch, /exec "\$@"/);
  } finally { await linux.release?.(); }
});

test("Seatbelt permits a secretary workspace under the real home and preserves full-machine and read-only boundaries", macOnly, async t => {
  const parent = await realpath(process.cwd()), home = await realpath(homedir());
  if (!isPathWithin(home, parent)) return t.skip("The checkout needs to be inside the user's home directory.");
  const { base, root } = await fixture(t, parent);
  const hikooHome = join(base, "hikoo-data"), privateRoot = join(base, "hikoo-private");
  const own = join(hikooHome, "secretary", "items", "alice", "workspace");
  const sibling = join(hikooHome, "secretary", "items", "bob", "private.txt");
  const managed = join(hikooHome, "managed-project"), vault = join(privateRoot, "vault.key");
  await Promise.all([own, dirname(sibling), workspacePaths(managed).hikoo, privateRoot].map(path => mkdir(path, { recursive: true })));
  await Promise.all([sibling, workspacePaths(managed).workspace, vault].map(path => writeFile(path, "fixture")));
  const verify = `const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const [mode, allowed, sibling, vault, config] = process.argv.slice(1);
if (mode === "read-only") assert.throws(() => writeFileSync(allowed, "no"), { code: "EPERM" });
else writeFileSync(allowed, "yes");
assert.throws(() => readFileSync(sibling), { code: "EPERM" });
assert.throws(() => readFileSync(vault), { code: "EPERM" });
assert.throws(() => writeFileSync(vault, "no"), { code: "EPERM" });
if (mode === "workspace") assert.throws(() => writeFileSync(config, "no"), { code: "EPERM" });`;
  for (const mode of ["workspace", "full-machine", "read-only"] as const) {
    const controlled = mode === "workspace";
    const scope = await prepareWorkspaceSandbox(own, { repos: [], sandbox: { fileScope: controlled ? "workspace" : "full-machine" } },
      "ext-fixture", root, undefined, hikooHome, privateRoot, "cli", false, mode === "read-only", undefined,
      { workspaceRegistered: false, secretary: { workspace: own }, additionalWorkspaces: [{ root: managed, repos: [] }] });
    try {
      assert.ok(scope.rules);
      assert.equal(scope.rules.startsWith("(deny file-write*)"), mode !== "full-machine");
      assert.equal(scope.sandboxEnv?.AGENT_BROWSER_ARGS, mode === "full-machine" ? undefined : "--no-sandbox");
      const socketDir = scope.sandboxEnv?.AGENT_BROWSER_SOCKET_DIR;
      if (mode === "full-machine") assert.equal(socketDir, undefined);
      else {
        assert.ok(socketDir);
        assert.equal(dirname(socketDir), scope.environment?.env?.TMPDIR);
        assert.equal(dirname(await realpath(socketDir)), scope.tempRoot);
      }
      assert.ok(scope.rules.includes(`(deny file-read* (subpath ${JSON.stringify(join(hikooHome, "secretary", "items"))}))`));
      assert.ok(scope.rules.includes(`(allow file-read* (subpath ${JSON.stringify(dirname(own))}))`));
      assert.ok(scope.fileBoundary);
      assert.ok(scope.fileBoundary.privateTrees.some(({ path, visible }) =>
        path === join(hikooHome, "secretary", "items") && visible === dirname(own)));
      assert.equal(scope.fileBoundary.reopenedRoots.includes(own), mode !== "read-only");
      if (controlled) {
        const blockedHome = scope.rules.indexOf(`(subpath ${JSON.stringify(hikooHome)})`);
        const reopened = scope.rules.lastIndexOf(`(subpath ${JSON.stringify(own)})`);
        const blockedConfig = scope.rules.indexOf(`(literal ${JSON.stringify(workspacePaths(managed).workspace)})`);
        assert.ok(blockedHome >= 0 && reopened > blockedHome && blockedConfig > reopened);
      }
      const args = ["-p", "(version 1)(allow default)" + scope.rules, process.execPath, "-e", verify, mode];
      await t.test(`${mode} kernel enforcement`, kernelOnly, async () => {
        for (const dir of [own, controlled ? managed : base]) {
          await execute(seatbeltExecutable, [...args, join(dir, "write-check"), sibling, vault, workspacePaths(managed).workspace],
            { env: { ...process.env, ...scope.environment?.env }, timeout: 5000 });
        }
      });
    } finally { await scope.release?.(); }
  }
});

test("short TMPDIR canonicalizes aliases and never replaces an unexpected link", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const alias = join(base, "alias");
  await symlink(root, alias);
  const path = await workspaceTmpLinkPath(alias);
  assert.equal(path, await workspaceTmpLinkPath(root));
  await ensureWorkspaceTmpLink(root, "member");
  await unlink(path);
  await symlink(base, path);
  try {
    await assert.rejects(ensureWorkspaceTmpLink(alias, "member"), { code: "FAILED_PRECONDITION" });
    assert.equal(await readlink(path), base);
    assert.equal(await removeStaleWorkspaceTmpLink(root), false);
  } finally { await unlink(path); }
  const short = await ensureWorkspaceTmpLink(alias, "member");
  assert.equal(await realpath(short), join(workspacePaths(root).tmp, "member"));
  assert.equal((await inspectWorkspaceTmpLink(root)).valid, true);
  assert.equal(await removeStaleWorkspaceTmpLink(root), false);
  const hikoo = workspacePaths(root).hikoo, held = join(root, "held-hikoo");
  await rename(hikoo, held);
  await writeFile(hikoo, "path collision");
  try {
    assert.equal((await inspectWorkspaceTmpLink(root)).valid, false);
    assert.equal(await removeStaleWorkspaceTmpLink(root), false);
  } finally { await unlink(hikoo); await rename(held, hikoo); }
  await rm(workspacePaths(root).tmp, { recursive: true });
  assert.equal(await removeStaleWorkspaceTmpLink(root), true);
});

test("same-seat browser sessions bind independent sockets with a 64-character member ID", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  setTestEnv(t, "HOME", base);
  const memberId = "m".repeat(64);
  assert.ok(isValidHikooId(memberId));
  const prepare = () => prepareWorkspaceSandbox(root, { repos: [] }, memberId, undefined,
    undefined, join(base, "home"), join(base, "private"), "cli", false, true);
  const first = await prepare();
  t.after(() => first.release?.());
  const second = await prepare();
  t.after(() => second.release?.());
  const short = join(await workspaceTmpLinkPath(root), memberId);
  const tempRoot = join(workspacePaths(root).tmp, memberId);
  const firstDir = first.sandboxEnv!.AGENT_BROWSER_SOCKET_DIR;
  const secondDir = second.sandboxEnv!.AGENT_BROWSER_SOCKET_DIR;
  assert.equal(first.environment?.env?.TMPDIR, short);
  assert.equal(second.environment?.env?.TMPDIR, short);
  assert.notEqual(firstDir, secondDir);
  const bind = async (dir: string, label: string) => {
    assert.equal(dirname(await realpath(dir)), tempRoot);
    const path = join(dir, "default.sock");
    assert.ok(Buffer.byteLength(path) < 104, path);
    const server = createServer(socket => socket.end(label));
    await once(server.listen(path), "listening");
    t.after(async () => { if (server.listening) await once(server.close(), "close"); });
    assert.ok((await lstat(path)).isSocket());
    return { path, server };
  };
  const one = await bind(firstDir, "first");
  const two = await bind(secondDir, "second");
  assert.equal(await text(createConnection(one.path)), "first");
  await once(one.server.close(), "close");
  await first.release?.();
  await assert.rejects(lstat(firstDir), { code: "ENOENT" });
  assert.equal(await text(createConnection(two.path)), "second");
});

test("real Seatbelt protects writes, permits tool state and binds a socket through the short link", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const privateRoot = join(base, "private"), engine = join(base, "engine"), repo = join(base, "registered-repo");
  const protectedHome = join(workspacePaths(root).tmp, "member", "home", ".hikoo"), linkOut = join(root, "external");
  await Promise.all([privateRoot, engine, repo, protectedHome].map(dir => mkdir(dir, { recursive: true })));
  const preferenceHome = join(root, "user");
  setTestEnv(t, "HOME", preferenceHome);
  const homes = [protectedHome, join(homedir(), ".hikoo")];
  const vault = ["vault.key", "vault.json", "daemon-host.json"].map(name => join(privateRoot, name));
  const memberKey = join(privateRoot, "members", "own.key");
  const secrets = [...homes.flatMap(home => [join(home, "runtime", "daemon.json"), join(home, "runtime", ".publish.tmp")]),
    ...vault, join(privateRoot, ".vault.tmp"), join(privateRoot, "members", "other.key"), join(privateRoot, "members", "secretary.key")];
  for (const file of [...secrets, memberKey]) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
  const browsers = join(homedir(), "Library", "Caches", "ms-playwright");
  await mkdir(browsers, { recursive: true });
  await writeFile(join(browsers, "fixture"), "browser");
  for (const path of [workspacePaths(root).workspace, workspacePaths(root).group]) await writeFile(path, '{"test":true}');
  await symlink(base, linkOut);
  const workspace = { specVersion: "1", id: "test", name: "Test", repos: [{ id: "repo", path: repo }],
    sandbox: { extraWritePaths: [privateRoot, browsers] } };
  const configured = { dataDir: engine, tempDir: join(engine, "temp"), env: { HIKOO_SANDBOX_PROFILE: "untrusted-input" } };
  const scope = await prepareWorkspaceSandbox(root, workspace, "member", engine, configured,
    protectedHome, privateRoot, "cli", false, false, memberKey);
  const egress = await prepareHarnessEgress(network(true), process.execPath, "cli", scope.environment, privateRoot,
    { workspace: scope, spawnPrefix: true });
  t.after(() => egress.release());
  assert.equal(egress.warning, undefined);
  assert.equal(egress.entryPath, process.execPath);
  const launcher = egress.environment.env?.HIKOO_SANDBOX_EXEC;
  assert.ok(launcher);
  const sandboxEnv = egress.environment.env!;
  const env = { ...process.env, ...sandboxEnv };
  const daemonSocket = join(sandboxEnv.TMPDIR, "home", ".hikoo", "runtime", "throne.sock");
  const daemon = createServer(socket => socket.end("daemon fixture"));

  const script = join(root, "sandbox-probe.cjs");
  await writeFile(script, `const assert = require("node:assert/strict");
const { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { createConnection, createServer } = require("node:net");
const { dirname, join } = require("node:path");
const [root, outside, engine, repo, hikooHome, seatbelt, launcher, browsers, memberKey, daemonSocket, ...secrets] = process.argv.slice(2);
const file = join(root, "written");
writeFileSync(file, "inside");
writeFileSync(join(engine, "written"), "engine");
writeFileSync(join(repo, "written"), "repo");
assert.equal(process.env.HIKOO_SANDBOX_EXEC, undefined);
assert.equal(process.env.HIKOO_SANDBOX_PROFILE, undefined);
assert.equal(process.env.HIKOO_SANDBOX_WRITE_BOUNDARY, undefined);
assert.equal(process.env.HIKOO_SANDBOX_TMP_ROOT, undefined);
assert.equal(process.env.TMPDIR, process.env.TMP);
assert.equal(process.env.TMPDIR, process.env.TEMP);
assert.equal(process.env.TMPDIR, process.env.MAC_CHROMIUM_TMPDIR);
assert.equal(readFileSync(join(browsers, "fixture"), "utf8"), "browser");
assert.equal(readFileSync(memberKey, "utf8"), "fixture");
assert.ok(lstatSync(dirname(memberKey)).isDirectory());
const privateRoot = dirname(dirname(memberKey));
writeFileSync(join(privateRoot, "account-fixture"), "ordinary state");
for (const file of secrets) assert.throws(() => readFileSync(file), { code: "EPERM" });
const caseVariant = join(dirname(hikooHome), ".HIKOO");
const caseAlias = lstatSync(caseVariant, { throwIfNoEntry: false })?.ino === lstatSync(hikooHome).ino;
if (caseAlias) {
  for (const file of [join(caseVariant, "runtime", "DAEMON.JSON"), join(caseVariant, "runtime", ".PUBLISH.TMP"),
    join(privateRoot, "VAULT.KEY"), join(dirname(memberKey), "OTHER.KEY")])
    assert.throws(() => readFileSync(file), { code: "EPERM" });
}
for (const fail of [
  () => writeFileSync(join(outside, "blocked"), "outside"),
  () => mkdirSync(join(outside, "forbidden-dir")),
  () => writeFileSync(join(hikooHome, "blocked"), "protected"),
  ...(caseAlias ? [() => writeFileSync(join(caseVariant, "blocked"), "case variant")] : []),
  () => writeFileSync(join(root, "external", "blocked"), "through symlink"),
  () => writeFileSync(join(browsers, "fixture"), "modified"),
  () => writeFileSync(join(privateRoot, "vault.key"), "modified"),
  () => writeFileSync(join(privateRoot, "vault.json"), "modified"),
  () => writeFileSync(memberKey, "modified"),
  () => writeFileSync(join(dirname(memberKey), "new.key"), "modified"),
  () => renameSync(file, join(outside, "moved")),
  () => unlinkSync(dirname(process.env.TMPDIR)),
  () => writeFileSync(launcher, "changed launcher"),
  () => writeFileSync(join(root, ".hikoo", "workspace.json"), "changed policy"),
  () => writeFileSync(join(root, ".hikoo", "group.json"), "changed group"),
  () => renameSync(join(root, ".hikoo"), join(root, ".old-hikoo")),
]) assert.throws(fail, { code: "EPERM" });
const child = spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'outside')", join(outside, "child")], { encoding: "utf8" });
assert.notEqual(child.status, 0);
assert.match(child.stderr, /EPERM/);
const nested = spawnSync(seatbelt, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { encoding: "utf8" });
assert.notEqual(nested.status, 0);
assert.match(nested.stderr, /sandbox_apply.*Operation not permitted/i);
const daemon = createConnection(daemonSocket);
daemon.on("data", data => assert.equal(data.toString(), "daemon fixture"));
const socketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
assert.equal(process.env.AGENT_BROWSER_ARGS, "--no-sandbox");
assert.equal(dirname(socketDir), process.env.TMPDIR);
assert.equal(dirname(realpathSync(socketDir)), realpathSync(process.env.TMPDIR));
assert.ok(lstatSync(socketDir).isDirectory());
const socket = join(socketDir, "default.sock");
const physical = join(realpathSync(socketDir), "default.sock");
assert.ok(Buffer.byteLength(socket) < 104);
assert.ok(Buffer.byteLength(physical) > 104);
const server = createServer(connection => connection.end("ready"));
server.listen(socket, () => {
  assert.ok(lstatSync(physical).isSocket());
  const client = createConnection(socket);
  client.on("data", data => assert.equal(data.toString(), "ready"));
  client.on("end", () => server.close());
});
`);
  await once(daemon.listen(daemonSocket), "listening");
  try {
    await execute(launcher, [process.execPath, script, root, base, engine, repo, protectedHome, seatbeltExecutable, launcher,
      browsers, memberKey, daemonSocket, ...secrets], { env, timeout: 5000 });
  } finally {
    await new Promise<void>(resolve => daemon.close(() => resolve()));
  }
  assert.equal(await readFile(join(engine, "written"), "utf8"), "engine");
  await assert.rejects(lstat(join(base, "blocked")), { code: "ENOENT" });
  assert.deepEqual([sandboxEnv.ELECTRON_DISABLE_SANDBOX, sandboxEnv.QTWEBENGINE_DISABLE_SANDBOX,
    sandboxEnv.PLAYWRIGHT_MCP_SANDBOX, sandboxEnv.PLAYWRIGHT_MCP_ISOLATED, sandboxEnv.PLAYWRIGHT_MCP_PROXY_SERVER],
  ["1", "1", "false", "true", sandboxEnv.HTTP_PROXY]);
  const cache = join(workspacePaths(root).hikoo, "cache");
  assert.deepEqual([sandboxEnv.npm_config_cache, sandboxEnv.YARN_CACHE_FOLDER, sandboxEnv.BUN_INSTALL_CACHE_DIR],
    ["npm", "yarn", "bun"].map(name => join(cache, name)));
  const npmEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)));
  const npm = await execute(launcher, ["npm", "cache", "verify"], { env: { ...npmEnv, ...sandboxEnv }, cwd: root, timeout: 15_000 });
  assert.doesNotMatch(npm.stderr, /Unknown env config/i);

  const withoutKey = await prepareWorkspaceSandbox(root, workspace, "member", engine, configured, protectedHome, privateRoot, "cli");
  const withoutLockdown = await prepareHarnessEgress(network(false), process.execPath, "cli", withoutKey.environment, privateRoot,
    { workspace: withoutKey, spawnPrefix: true });
  t.after(() => withoutLockdown.release());
  assert.equal(withoutLockdown.environment.env?.ELECTRON_DISABLE_SANDBOX, "1");
  assert.equal(withoutLockdown.environment.env?.PLAYWRIGHT_MCP_PROXY_SERVER, undefined);
  await execute(withoutLockdown.environment.env!.HIKOO_SANDBOX_EXEC, [process.execPath, "-e",
    'require("node:assert/strict").throws(() => require("node:fs").readFileSync(process.argv[1]), { code: "EPERM" })',
    memberKey], { env, timeout: 5000 });
  const disabled = await prepareWorkspaceSandbox(root, { ...workspace, sandbox: { enabled: false } }, "member",
    engine, undefined, protectedHome, privateRoot, "cli");
  assert.deepEqual(disabled.environment?.env, { TMPDIR: sandboxEnv.TMPDIR, TMP: sandboxEnv.TMPDIR, TEMP: sandboxEnv.TMPDIR });
  assert.equal(disabled.sandboxEnv, undefined);

  const adapter = new FakeAdapter(engine);
  Object.assign(adapter.capabilities, { openTui: true });
  const prepare = adapter.prepareTuiLaunch = t.mock.fn(async (_options: HarnessTuiPrepareOptions) => ({
    args: [], env: { HIKOO_SANDBOX_EXEC: "adapter-launcher" }, mode: "resume" as const,
  }));
  const prepared = await prepareTuiLaunch({ targetId: adapter.targetId, options: {
    entryPath: egress.entryPath, action: "new", cwd: root, environment: egress.environment,
  } }, adapter);
  const input = prepare.mock.calls[0].arguments[0];
  assert.equal(input.outerWriteBoundary, true);
  assert.equal(input.sandboxTempRoot, scope.tempRoot);
  assert.equal(input.options.environment?.env?.HIKOO_SANDBOX_EXEC, undefined);
  assert.equal(prepared.launch.command, launcher);
  assert.equal(prepared.launch.args?.[0], process.execPath);
  const { TMPDIR, TMP, TEMP } = prepared.launch.env!;
  const hostTmp = egress.environment.env?.TMPDIR;
  assert.deepEqual([TMPDIR, TMP, TEMP], [hostTmp, hostTmp, hostTmp]);
  for (const key of [...Object.keys(scope.sandboxEnv!), "PLAYWRIGHT_MCP_PROXY_SERVER"])
    assert.equal(prepared.launch.env?.[key], sandboxEnv[key]);
  assert.equal(prepared.launch.env?.HIKOO_SANDBOX_EXEC, undefined);
  await prepared.cleanup();

  assert.equal(egress.fallback?.(new Error("Adapter failed: sandbox_apply: Operation not permitted")), undefined);
  assert.equal(egress.environment.env?.HIKOO_SANDBOX_WRITE_BOUNDARY, "1");
  await egress.release();
  await assert.rejects(lstat(launcher), { code: "ENOENT" });
});

test("Seatbelt rejects Launch Services and preferences writes", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const app = join(root, "X.app"), contents = join(app, "Contents");
  const preferencesHome = join(root, "user"), preferences = join(preferencesHome, "Library", "Preferences");
  const domain = "com.hikoohq.sandbox.probe." + randomUUID();
  await Promise.all([mkdir(join(contents, "MacOS"), { recursive: true }), mkdir(preferences, { recursive: true })]);
  await writeFile(join(contents, "Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>X</string>' +
    '<key>CFBundlePackageType</key><string>APPL</string><key>CFBundleIdentifier</key><string>' + domain + '</string></dict></plist>');
  await writeFile(join(contents, "MacOS", "X"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const privateRoot = join(base, "private");
  const scope = await prepareWorkspaceSandbox(root, { specVersion: "1", id: "fixture", name: "Fixture", repos: [] },
    "member", join(base, "engine"), undefined, join(base, "hikoo-home"), privateRoot, "cli");
  const egress = await prepareHarnessEgress(network(false), process.execPath, "cli", scope.environment, privateRoot,
    { workspace: scope, spawnPrefix: true });
  t.after(() => egress.release());
  const launcher = egress.environment.env?.HIKOO_SANDBOX_EXEC;
  assert.ok(launcher);
  const env = { ...process.env, ...egress.environment.env, HOME: preferencesHome, CFFIXED_USER_HOME: preferencesHome };
  const denied = (error: unknown) => error instanceof Error && "code" in error && typeof error.code === "number" && error.code !== 0;
  await assert.rejects(execute(launcher, ["/usr/bin/open", "-g", "-j", app], { env, timeout: 5000 }), denied);
  await assert.rejects(execute(launcher, ["/usr/bin/defaults", "write", domain, "ok", "-int", "1"], { env, timeout: 5000 }), denied);
  await assert.rejects(lstat(join(preferences, domain + ".plist")), { code: "ENOENT" });
});

test("unsupported adapters are reported without replacing the real entry", async t => {
  const sandboxEnv = { AGENT_BROWSER_ARGS: "--no-sandbox", AGENT_BROWSER_SOCKET_DIR: join(tmpdir(), "agent-browser"),
    ELECTRON_DISABLE_SANDBOX: "1", PLAYWRIGHT_MCP_SANDBOX: "false" };
  for (const kind of ["cli", "desktop"] as const) {
    const egress = await prepareHarnessEgress(network(false), process.execPath, kind, {}, tmpdir(), { workspace: { requested: true, sandboxEnv } });
    t.after(() => egress.release());
    assert.equal(egress.warning?.code, "WORKSPACE_SANDBOX_UNAVAILABLE");
    assert.equal(egress.entryPath, process.execPath);
    assert.equal(egress.environment.env?.HIKOO_SANDBOX_EXEC, undefined);
    for (const key of Object.keys(sandboxEnv)) assert.equal(egress.environment.env?.[key], undefined, key);
  }
});

test("Seatbelt protects Git metadata while allowing normal Git writes", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const repo = join(base, "registered [repo]"), extra = join(base, "extra"), remote = join(base, "remote.git");
  const pending = join(base, "pending-repo");
  const linked = join(root, "worktrees", "member", "repo");
  const git = (cwd: string, ...args: string[]) => execute("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd });
  for (const path of [root, repo, extra]) await git(base, "init", "-q", "-b", "main", path);
  await mkdir(pending);
  await git(base, "init", "-q", "--bare", remote);
  await git(repo, "remote", "add", "origin", remote);
  await writeFile(join(repo, "base.txt"), "base");
  await git(repo, "add", "base.txt");
  await git(repo, "commit", "-qm", "Base");
  await git(repo, "worktree", "add", "-qb", "linked", linked);
  await writeFile(join(repo, "main.txt"), "main");
  await git(repo, "add", "main.txt");
  await git(repo, "commit", "-qm", "Advance main");

  const moduleDir = join(repo, ".git", "modules", "deps", "fixture");
  await mkdir(join(moduleDir, "hooks"), { recursive: true });
  await writeFile(join(moduleDir, "HEAD"), "ref: refs/heads/main\n");
  const gitDir = join(repo, ".git"), linkedGitDir = (await git(linked, "rev-parse", "--absolute-git-dir")).stdout.trim();
  const blocked = [join(root, ".git", "config"), join(extra, ".git", "config"), join(gitDir, "config"),
    join(gitDir, "config.worktree"), join(gitDir, "hooks", "fixture"), join(linkedGitDir, "config.worktree"),
    join(moduleDir, "config"), join(moduleDir, "hooks", "fixture")];
  const privateRoot = join(base, "private");
  const scope = await prepareWorkspaceSandbox(root, {
    specVersion: "1", id: "fixture", name: "Fixture", repos: [{ id: "repo", path: repo }, { id: "pending", path: pending }],
    sandbox: { extraWritePaths: [extra, linked, remote] },
  }, "member", join(base, "engine"), undefined, join(base, "hikoo-home"), privateRoot, "cli");
  const egress = await prepareHarnessEgress(network(false), process.execPath, "cli", scope.environment, privateRoot,
    { workspace: scope, spawnPrefix: true });
  t.after(() => egress.release());
  const launcher = egress.environment.env?.HIKOO_SANDBOX_EXEC;
  assert.ok(launcher);
  const late = join(root, "worktrees", "member", "late");
  await git(repo, "worktree", "add", "-qb", "late", late);
  const lateGitDir = (await git(late, "rev-parse", "--absolute-git-dir")).stdout.trim();
  blocked.push(join(lateGitDir, "config.worktree"));
  const verify = String.raw`const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdirSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [gitDir, moduleDir, pending, managed, ...blocked] = process.argv.slice(1);
for (const file of blocked) assert.throws(() => writeFileSync(file, "fixture"), { code: "EPERM" });
assert.throws(() => mkdirSync(join(pending, ".git")), { code: "EPERM" });
assert.throws(() => renameSync(gitDir, gitDir + ".held"), { code: "EPERM" });
const staged = join(gitDir, "config.fixture");
writeFileSync(staged, "fixture");
assert.throws(() => renameSync(staged, join(gitDir, "config")), { code: "EPERM" });
unlinkSync(staged);
writeFileSync(join(moduleDir, "index.fixture"), "permitted");
const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
assert.equal(git("status", "--porcelain"), "");
assert.throws(() => git("config", "--local", "fixture.probe", "value"), /Operation not permitted/i);
git("worktree", "add", "-qb", "managed", managed);
writeFileSync(join(managed, "managed.txt"), "worktree");
git("-C", managed, "add", "managed.txt");
git("-C", managed, "commit", "-qm", "Managed");
git("worktree", "remove", managed);
git("checkout", "-qb", "feature", "HEAD^");
writeFileSync("branch.txt", "branch");
git("add", "branch.txt");
git("commit", "-qm", "Feature");
writeFileSync("branch.txt", "stashed");
git("stash", "push", "-q");
git("rebase", "main");
git("stash", "pop", "-q");
assert.match(git("status", "--porcelain"), /branch\.txt/);
assert.equal(git("rev-parse", "HEAD^"), git("rev-parse", "main"));
git("-c", "protocol.file.allow=always", "push", "origin", "feature");`;
  await execute(launcher, [process.execPath, "-e", verify, gitDir, moduleDir, pending, join(root, "worktrees", "member", "managed"), ...blocked],
    { cwd: repo, env: { ...process.env, ...egress.environment.env }, timeout: 15_000 });
  assert.equal((await git(remote, "rev-parse", "refs/heads/feature")).stdout, (await git(repo, "rev-parse", "feature")).stdout);
});

test("a read-only workspace profile permits engine state and member temp writes only", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const engine = join(base, "engine"), repo = join(base, "repo"), extra = join(base, "extra");
  await Promise.all([engine, repo, extra].map(dir => mkdir(dir)));
  const workspace = { specVersion: "1", id: "test", name: "Test", repos: [{ id: "repo", path: repo }],
    sandbox: { extraWritePaths: [extra] } };
  const scope = await prepareWorkspaceSandbox(root, workspace, "member", engine, undefined,
    join(base, "hikoo-home"), join(base, "private"), "cli", false, true);
  assert.ok(scope.rules && scope.tempRoot && scope.environment?.env?.TMPDIR);
  assert.equal(scope.tempRoot, await realpath(scope.environment.env.TMPDIR));
  assert.equal(scope.sandboxEnv?.npm_config_cache, join(scope.environment.env.TMPDIR, "cache", "npm"));
  const verify = `const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const [engine, workspace, repo, extra] = process.argv.slice(1);
for (const dir of [engine, process.env.TMPDIR]) writeFileSync(join(dir, "allowed"), "ok");
for (const dir of [workspace, repo, extra])
  assert.throws(() => writeFileSync(join(dir, "blocked"), "no"), { code: "EPERM" });`;
  await execute(seatbeltExecutable, ["-p", "(version 1)(allow default)" + scope.rules, process.execPath,
    "-e", verify, engine, root, repo, extra], { env: { ...process.env, ...scope.environment.env }, timeout: 5000 });
});

test("Seatbelt permits only declared managed credential writes in both workspace modes", kernelOnly, async t => {
  const { base, root } = await fixture(t);
  const fakeHome = join(base, "home");
  setTestEnv(t, "HOME", fakeHome);
  const hikooHome = join(fakeHome, "Library", "Application Support", "Hikoo");
  const privateRoot = join(hikooHome, "private", "fixture"), engine = join(base, "engine");
  const accounts = join(privateRoot, "harness-accounts", "codex-cli");
  const accountDir = join(accounts, "work"), sibling = join(accounts, "other", "auth.json");
  const accountAlias = join(accounts, "work-alias");
  // The private root and Hikoo's public state use disjoint runtime paths.
  const publicHome = join(hikooHome, "data");
  const credentialsFile = ".zcode/v2/credentials.json";
  const auth = join(accountDir, "auth.json"), credentials = join(accountDir, credentialsFile);
  const authLink = join(engine, "auth.json"), credentialsLink = join(engine, "credentials.json");
  const config = join(accountDir, "config.toml"), vault = join(privateRoot, "vault.json");
  await Promise.all([mkdir(dirname(credentials), { recursive: true }), mkdir(dirname(sibling), { recursive: true }), mkdir(engine)]);
  await Promise.all([
    writeFile(config, "config"), writeFile(sibling, "other"), writeFile(vault, "private"),
    symlink(accountDir, accountAlias), symlink(sibling, join(accountDir, "escape.json")),
    symlink(join(accountAlias, "auth.json"), authLink), symlink(join(accountAlias, credentialsFile), credentialsLink),
  ]);
  const workspace = { specVersion: "1", id: "test", name: "Test", repos: [] };
  const verify = `const assert = require("node:assert/strict");
const { readFileSync, utimesSync, writeFileSync } = require("node:fs");
const [refresh, account, auth, credentials, vault, ...blocked] = process.argv.slice(1);
if (refresh === "true") {
  writeFileSync(auth, "refreshed");
  writeFileSync(credentials, "refreshed");
} else {
  blocked.push(auth, credentials);
}
for (const file of [vault, ...blocked]) assert.throws(() => writeFileSync(file, "changed"), { code: "EPERM" }, file);
assert.throws(() => utimesSync(account, 0, 0), { code: "EPERM" });
assert.throws(() => readFileSync(vault), { code: "EPERM" });`;
  for (const readOnly of [false, true]) {
    for (const declared of [false, true]) {
      await Promise.all([writeFile(auth, "old"), writeFile(credentials, "old")]);
      const scope = await prepareWorkspaceSandbox(root, workspace, "member", engine, {
        accountDir: accountAlias,
        configDir: engine,
        ...(declared ? { accountWritableFiles: ["auth.json", credentialsFile, config, "../other/auth.json", "", ".", "escape.json"] } : {}),
      }, publicHome, privateRoot, "cli", false, readOnly);
      assert.ok(scope.rules);
      for (const path of [accountDir, accountAlias]) assert.ok(!scope.rules.includes(`(subpath ${JSON.stringify(path)})`));
      await execute(seatbeltExecutable, ["-p", "(version 1)(allow default)" + scope.rules, process.execPath,
        "-e", verify, String(declared), accountAlias, authLink, credentialsLink, vault,
        join(accountAlias, "new.json"), config, sibling, join(accountAlias, "escape.json")], { timeout: 5000 });
      for (const file of [auth, credentials]) assert.equal(await readFile(file, "utf8"), declared ? "refreshed" : "old");
    }
  }
});

test("managed credential grants follow protected Hikoo host paths", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
  const { base, root } = await fixture(t);
  const home = join(base, "home"), state = join(home, ".local", "state");
  const hostRoot = process.platform === "darwin" ? join(home, "Library", "Application Support", "Hikoo") : join(state, "hikoo");
  const privateRoot = join(hostRoot, "private", "fixture"), accountDir = join(privateRoot, "harness-accounts", "codex-cli", "work");
  const auth = join(accountDir, "auth.json"), alias = join(accountDir, "auth-alias.json"), cache = join(accountDir, "cache");
  const vault = join(privateRoot, "vault.json");
  setTestEnv(t, "HOME", home);
  setTestEnv(t, "XDG_STATE_HOME", state);
  setTestEnv(t, "HIKOO_PRIVATE_HOME", privateRoot);
  await mkdir(cache, { recursive: true });
  await Promise.all([writeFile(auth, "old"), symlink(auth, alias), writeFile(vault, "private")]);

  const scope = await prepareWorkspaceSandbox(root, { repos: [] }, "member", undefined,
    { accountDir, accountWritableFiles: ["auth-alias.json", "cache"] }, join(hostRoot, "data"), privateRoot, "cli",
    false, false, undefined, { ephemeralTemp: true });
  t.after(() => scope.release?.());
  assert.ok(scope.fileBoundary);
  if (process.platform === "darwin") {
    await t.test("Seatbelt rules", () => {
      const rules = scope.rules!;
      const hostDeny = rules.indexOf(`(subpath ${JSON.stringify(hostRoot)})`);
      const authAllow = rules.indexOf(`(literal ${JSON.stringify(auth)})`);
      const vaultDeny = rules.indexOf(`(literal ${JSON.stringify(vault)})`);
      assert.ok(hostDeny >= 0 && authAllow > hostDeny && vaultDeny > authAllow);
    });
  }
  await t.test("bubblewrap mounts", async () => {
    const { args } = await prepareLinuxSandbox({ bwrap: "bwrap", directory: base, boundary: scope.fileBoundary,
      allowedPorts: [], network: linuxSandboxNetwork("all-local", "proxy-routed", false), quote: JSON.stringify });
    const hostBind = args.findIndex((arg, index) => arg === "--ro-bind-try" && args[index + 1] === hostRoot);
    const authBind = args.findIndex((arg, index) => arg === "--bind-try" && args[index + 1] === auth);
    const vaultMask = args.findIndex((arg, index) => arg === "--ro-bind" && args[index + 1] === "/dev/null" && args[index + 2] === vault);
    assert.ok(hostBind >= 0 && authBind > hostBind && vaultMask > authBind);
    assert.deepEqual(args.flatMap((arg, index) => arg === "--bind-try" ? [args[index + 1]] : []), [auth]);
  });
});

test("Seatbelt reopens trusted session profile directories under protected Hikoo host paths without widening host denials", macOnly, async t => {
  const { base, root } = await fixture(t);
  const fakeHome = join(base, "home");
  setTestEnv(t, "HOME", fakeHome);
  const appSupportHikoo = join(fakeHome, "Library", "Application Support", "Hikoo");
  const hikooHome = join(appSupportHikoo, "data");
  const privateRoot = join(appSupportHikoo, "private", "fixture");
  const dotHikoo = join(fakeHome, ".hikoo");
  const configDir = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend", "acct-1");
  const siblingAccount = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend", "acct-2");
  const dataDir = join(dotHikoo, "runtime", "gateway-profiles", "claude-code-cli", "id-1");
  const dotHikooAccountProfile = join(dotHikoo, "runtime", "account-profiles", "codex-cli", "id-1");
  const dotHikooCleanProfile = join(dotHikoo, "runtime", "clean-profiles", "codex-cli", "harness-1");
  const canonicalAccountProfile = join(hikooHome, "runtime", "account-profiles", "codex-cli", "id-1");
  const canonicalGatewayProfile = join(hikooHome, "runtime", "gateway-profiles", "claude-code-cli", "id-1");
  const canonicalCleanProfile = join(hikooHome, "runtime", "clean-profiles", "codex-cli", "harness-1");
  const nonMembersAccountProfile = join(privateRoot, "account-profiles", "codex-cli", "other", "ws", "backend", "acct-1");
  const managedAccountDir = join(privateRoot, "harness-accounts", "codex-cli", "acct-1");
  const launchersDir = join(privateRoot, "harness-launchers");
  const membersDir = join(privateRoot, "members");
  const secretaryDir = join(hikooHome, "secretary");
  const pluginsDir = join(hikooHome, "plugins");
  const sshDir = join(fakeHome, ".ssh");
  const awsDir = join(fakeHome, ".aws");
  const otherHostDir = join(appSupportHikoo, "other-dir");
  const vaultJson = join(privateRoot, "vault.json");
  const vaultKey = join(privateRoot, "vault.key");
  const otherHostFile = join(appSupportHikoo, "other");
  const dotHikooSettings = join(dotHikoo, "settings.json");
  const registryFile = join(privateRoot, "harness-accounts", "codex-cli", "registry.json");
  const missingProfile = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend", "missing");
  const escapeLink = join(privateRoot, "account-profiles", "codex-cli", "escape-members");

  await Promise.all([
    configDir, siblingAccount, dataDir, dotHikooAccountProfile, dotHikooCleanProfile,
    canonicalAccountProfile, canonicalGatewayProfile, canonicalCleanProfile, nonMembersAccountProfile, managedAccountDir,
    launchersDir, membersDir, secretaryDir, pluginsDir, sshDir, awsDir, otherHostDir,
  ].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([
    writeFile(vaultJson, "vault-json"),
    writeFile(vaultKey, "vault-key"),
    writeFile(otherHostFile, "other-host"),
    writeFile(dotHikooSettings, "{}"),
    writeFile(registryFile, "[]"),
    symlink(membersDir, escapeLink),
  ]);

  const workspace = { specVersion: "1", id: "test", name: "Test", repos: [] };
  const scope = await prepareWorkspaceSandbox(root, workspace, "backend", dotHikooAccountProfile,
    { configDir, dataDir, stateDir: canonicalAccountProfile, cacheDir: canonicalGatewayProfile }, hikooHome, privateRoot, "cli",
    false, false, undefined, { ephemeralTemp: true });
  t.after(() => scope.release?.());
  assert.ok(scope.fileBoundary && scope.rules);
  for (const dir of [configDir, dataDir, dotHikooAccountProfile, canonicalAccountProfile, canonicalGatewayProfile]) {
    assert.ok(scope.fileBoundary.reopenedRoots.includes(dir), `expected reopenedRoots to include ${dir}`);
  }
  for (const excluded of [
    siblingAccount, privateRoot, appSupportHikoo, hikooHome, dotHikoo,
    launchersDir, membersDir, managedAccountDir,
    join(privateRoot, "account-profiles"), join(privateRoot, "account-profiles", "codex-cli"),
  ]) {
    assert.equal(scope.fileBoundary.reopenedRoots.includes(excluded), false, excluded);
  }
  const rules = scope.rules;
  const appSupportDeny = rules.indexOf(`(subpath ${JSON.stringify(appSupportHikoo)})`);
  const dotHikooDeny = rules.indexOf(`(subpath ${JSON.stringify(dotHikoo)})`);
  const configReopen = rules.lastIndexOf(`(subpath ${JSON.stringify(configDir)})`);
  const dataReopen = rules.lastIndexOf(`(subpath ${JSON.stringify(dataDir)})`);
  const dotHikooAccountReopen = rules.lastIndexOf(`(subpath ${JSON.stringify(dotHikooAccountProfile)})`);
  const canonicalReopen = rules.lastIndexOf(`(subpath ${JSON.stringify(canonicalAccountProfile)})`);
  const canonicalGatewayReopen = rules.lastIndexOf(`(subpath ${JSON.stringify(canonicalGatewayProfile)})`);
  const launchersDeny = rules.indexOf(`(subpath ${JSON.stringify(launchersDir)})`);
  const vaultDeny = rules.indexOf(`(literal ${JSON.stringify(vaultJson)})`);
  assert.ok(appSupportDeny >= 0 && dotHikooDeny >= 0);
  assert.ok(configReopen > appSupportDeny && launchersDeny > configReopen && vaultDeny > configReopen);
  assert.ok(dataReopen > dotHikooDeny && launchersDeny > dataReopen && vaultDeny > dataReopen);
  assert.ok(dotHikooAccountReopen > dotHikooDeny && launchersDeny > dotHikooAccountReopen && vaultDeny > dotHikooAccountReopen);
  assert.ok(canonicalReopen > appSupportDeny && launchersDeny > canonicalReopen && vaultDeny > canonicalReopen);
  assert.ok(canonicalGatewayReopen > appSupportDeny && launchersDeny > canonicalGatewayReopen && vaultDeny > canonicalGatewayReopen);
  assert.equal(rules.includes(JSON.stringify(siblingAccount)), false);

  await t.test("preserves read-only workspace boundaries while reopening profile dirs and skips full-machine reopen", async () => {
    const roScope = await prepareWorkspaceSandbox(root, workspace, "backend", undefined,
      { configDir, dataDir }, hikooHome, privateRoot, "cli", false, true, undefined, { ephemeralTemp: true });
    try {
      assert.deepEqual(roScope.fileBoundary?.reopenedRoots, [configDir, dataDir]);
      assert.equal(roScope.fileBoundary?.writeRoots.includes(root), false);
    } finally {
      await roScope.release?.();
    }
    const fullScope = await prepareWorkspaceSandbox(root, { ...workspace, sandbox: { fileScope: "full-machine" } }, "backend", undefined,
      { configDir, dataDir }, hikooHome, privateRoot, "cli", false, false, undefined, { ephemeralTemp: true });
    try {
      assert.deepEqual(fullScope.fileBoundary?.reopenedRoots, []);
    } finally {
      await fullScope.release?.();
    }
  });

  await t.test("reopens clean-profiles under canonical home and ~/.hikoo with Seatbelt rule ordering", async () => {
    const cleanScope = await prepareWorkspaceSandbox(root, workspace, "backend", canonicalCleanProfile,
      { configDir: dotHikooCleanProfile }, hikooHome, privateRoot, "cli", false, false, undefined, { ephemeralTemp: true });
    try {
      assert.ok(cleanScope.fileBoundary && cleanScope.rules);
      assert.deepEqual(cleanScope.fileBoundary.reopenedRoots, [canonicalCleanProfile, dotHikooCleanProfile]);
      const cleanRules = cleanScope.rules;
      const cleanAppDeny = cleanRules.indexOf(`(subpath ${JSON.stringify(appSupportHikoo)})`);
      const cleanDotDeny = cleanRules.indexOf(`(subpath ${JSON.stringify(dotHikoo)})`);
      const canonicalCleanReopen = cleanRules.lastIndexOf(`(subpath ${JSON.stringify(canonicalCleanProfile)})`);
      const dotCleanReopen = cleanRules.lastIndexOf(`(subpath ${JSON.stringify(dotHikooCleanProfile)})`);
      const cleanLaunchersDeny = cleanRules.indexOf(`(subpath ${JSON.stringify(launchersDir)})`);
      const cleanVaultDeny = cleanRules.indexOf(`(literal ${JSON.stringify(vaultJson)})`);
      assert.ok(cleanAppDeny >= 0 && cleanDotDeny >= 0);
      assert.ok(canonicalCleanReopen > cleanAppDeny && cleanLaunchersDeny > canonicalCleanReopen && cleanVaultDeny > canonicalCleanReopen);
      assert.ok(dotCleanReopen > cleanDotDeny && cleanLaunchersDeny > dotCleanReopen && cleanVaultDeny > dotCleanReopen);
    } finally {
      await cleanScope.release?.();
    }
  });

  await t.test("rejects container roots, target parents, member parents, forbidden roots, missing paths, files, and escaping symlinks", async () => {
    const blockedCandidates = [
      join(privateRoot, "harness-accounts"),
      join(privateRoot, "harness-accounts", "codex-cli"),
      join(privateRoot, "account-profiles"),
      join(privateRoot, "account-profiles", "codex-cli"),
      join(privateRoot, "account-profiles", "codex-cli", "members"),
      join(privateRoot, "account-profiles", "codex-cli", "members", "ws"),
      join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend"),
      nonMembersAccountProfile,
      join(hikooHome, "runtime", "account-profiles"),
      join(hikooHome, "runtime", "account-profiles", "codex-cli"),
      join(hikooHome, "runtime", "gateway-profiles"),
      join(hikooHome, "runtime", "gateway-profiles", "claude-code-cli"),
      join(hikooHome, "runtime", "clean-profiles"),
      join(hikooHome, "runtime", "clean-profiles", "codex-cli"),
      join(dotHikoo, "runtime", "account-profiles"),
      join(dotHikoo, "runtime", "account-profiles", "codex-cli"),
      join(dotHikoo, "runtime", "gateway-profiles"),
      join(dotHikoo, "runtime", "gateway-profiles", "claude-code-cli"),
      join(dotHikoo, "runtime", "clean-profiles"),
      join(dotHikoo, "runtime", "clean-profiles", "codex-cli"),
      privateRoot, membersDir, launchersDir, secretaryDir, pluginsDir,
      join(hikooHome, "runtime"), join(dotHikoo, "runtime"),
      dotHikoo, sshDir, awsDir, appSupportHikoo, otherHostDir,
      vaultJson, vaultKey, registryFile, missingProfile, escapeLink,
    ];
    for (const candidate of blockedCandidates) {
      const candidateScope = await prepareWorkspaceSandbox(root, workspace, "backend", candidate,
        { configDir: candidate, env: { CODEX_HOME: candidate, CODEX_SQLITE_HOME: candidate } },
        hikooHome, privateRoot, "cli", true, false, undefined, { ephemeralTemp: true });
      try {
        assert.deepEqual(candidateScope.fileBoundary?.reopenedRoots, [], `unexpected reopen for ${candidate}`);
      } finally {
        await candidateScope.release?.();
      }
    }
    const nativeCodexScope = await prepareWorkspaceSandbox(root, workspace, "backend", undefined,
      { env: { CODEX_HOME: dotHikoo, CODEX_SQLITE_HOME: managedAccountDir } },
      hikooHome, privateRoot, "cli", true, false, undefined, { ephemeralTemp: true });
    try {
      assert.deepEqual(nativeCodexScope.fileBoundary?.reopenedRoots, [managedAccountDir]);
    } finally {
      await nativeCodexScope.release?.();
    }
  });

  await t.test("Seatbelt kernel enforcement", kernelOnly, async () => {
    const verify = `const assert = require("node:assert/strict");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [configDir, dataDir, ...blocked] = process.argv.slice(1);
for (const dir of [configDir, dataDir]) {
  mkdirSync(join(dir, "log"), { recursive: true });
  writeFileSync(join(dir, "log", "logs.sqlite"), "ok");
  writeFileSync(join(dir, "state.sqlite-wal"), "ok");
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFileSync(join(dir, "tmp", "probe"), "ok");
}
for (const file of blocked) {
  assert.throws(() => writeFileSync(file, "denied"), { code: "EPERM" }, file);
}`;
    await execute(seatbeltExecutable, [
      "-p", "(version 1)(allow default)" + rules, process.execPath, "-e", verify,
      configDir, dataDir,
      vaultJson, vaultKey, join(launchersDir, "probe"), join(membersDir, "probe"),
      join(siblingAccount, "probe"), otherHostFile, dotHikooSettings,
    ], { timeout: 5000 });
    for (const dir of [configDir, dataDir]) {
      assert.equal(await readFile(join(dir, "log", "logs.sqlite"), "utf8"), "ok");
      assert.equal(await readFile(join(dir, "state.sqlite-wal"), "utf8"), "ok");
      assert.equal(await readFile(join(dir, "tmp", "probe"), "utf8"), "ok");
    }
    assert.equal(await readFile(vaultJson, "utf8"), "vault-json");
    assert.equal(await readFile(vaultKey, "utf8"), "vault-key");
    assert.equal(await readFile(otherHostFile, "utf8"), "other-host");
    assert.equal(await readFile(dotHikooSettings, "utf8"), "{}");
  });
});

test("Linux bubblewrap reopens trusted session profile directories after host denials and before write denials and private files", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
  const { base, root } = await fixture(t);
  const fakeHome = join(base, "home");
  const xdgState = join(fakeHome, ".local", "state");
  const hostRoot = join(xdgState, "hikoo");
  const hikooHome = join(hostRoot, "data");
  const privateRoot = join(hostRoot, "private", "fixture");
  const dotHikoo = join(fakeHome, ".hikoo");
  const configDir = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend", "acct-1");
  const dataDir = join(dotHikoo, "runtime", "gateway-profiles", "claude-code-cli", "id-1");
  const cleanDir = join(dotHikoo, "runtime", "clean-profiles", "codex-cli", "harness-1");
  const accountDir = join(privateRoot, "harness-accounts", "codex-cli", "acct-1");
  const auth = join(accountDir, "auth.json");
  const memberParent = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend");
  const missingProfile = join(privateRoot, "account-profiles", "codex-cli", "members", "ws", "backend", "missing");
  const launchersDir = join(privateRoot, "harness-launchers");
  const membersDir = join(privateRoot, "members");
  const vaultJson = join(privateRoot, "vault.json");
  const vaultKey = join(privateRoot, "vault.key");

  setTestEnv(t, "HOME", fakeHome);
  setTestEnv(t, "XDG_STATE_HOME", xdgState);
  await Promise.all([configDir, dataDir, cleanDir, accountDir, launchersDir, membersDir, hikooHome].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(auth, "old"), writeFile(vaultJson, "vault-json"), writeFile(vaultKey, "vault-key")]);

  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  let scope;
  try {
    scope = await prepareWorkspaceSandbox(root, { repos: [] }, "backend", cleanDir,
      { accountDir, accountWritableFiles: ["auth.json"], configDir, dataDir, stateDir: memberParent, cacheDir: missingProfile },
      hikooHome, privateRoot, "cli", false, false, undefined, { ephemeralTemp: true });
    t.after(() => scope!.release?.());
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  assert.ok(scope.fileBoundary);
  assert.deepEqual(scope.fileBoundary.reopenedRoots, [cleanDir, configDir, dataDir]);

  const { args } = await prepareLinuxSandbox({
    bwrap: "bwrap", directory: base, boundary: scope.fileBoundary, allowedPorts: [],
    network: linuxSandboxNetwork("all-local", "proxy-routed", false), quote: JSON.stringify,
  });
  const findPair = (flag: string, target: string, from = 0) => {
    for (let index = from; index < args.length - 1; index++) {
      if (args[index] === flag && args[index + 1] === target) return index;
    }
    return -1;
  };
  const findLastPair = (flag: string, target: string) => {
    for (let index = args.length - 2; index >= 0; index--) {
      if (args[index] === flag && args[index + 1] === target) return index;
    }
    return -1;
  };
  const hostRoBind = findPair("--ro-bind-try", hostRoot);
  const dotHikooRoBind = findPair("--ro-bind-try", dotHikoo);
  const cleanReopenBind = findLastPair("--bind", cleanDir);
  const configReopenBind = findLastPair("--bind", configDir);
  const dataReopenBind = findLastPair("--bind", dataDir);
  const launchersRoBind = findPair("--ro-bind-try", launchersDir);
  const vaultJsonMask = args.findIndex((arg, index) => arg === "--ro-bind" && args[index + 1] === "/dev/null" && args[index + 2] === vaultJson);
  const vaultKeyMask = args.findIndex((arg, index) => arg === "--ro-bind" && args[index + 1] === "/dev/null" && args[index + 2] === vaultKey);
  const authBind = findPair("--bind-try", auth);

  assert.ok(hostRoBind >= 0 && dotHikooRoBind >= 0);
  assert.ok(configReopenBind > hostRoBind && launchersRoBind > configReopenBind && vaultJsonMask > configReopenBind && vaultKeyMask > configReopenBind);
  assert.ok(dataReopenBind > dotHikooRoBind && launchersRoBind > dataReopenBind && vaultJsonMask > dataReopenBind && vaultKeyMask > dataReopenBind);
  assert.ok(cleanReopenBind > dotHikooRoBind && launchersRoBind > cleanReopenBind && vaultJsonMask > cleanReopenBind && vaultKeyMask > cleanReopenBind);
  assert.ok(authBind > hostRoBind && vaultJsonMask > authBind);
  assert.equal(findPair("--bind", accountDir), -1);
  assert.equal(findLastPair("--bind", memberParent) > hostRoBind, false);
});

test("a third-party adapter declaration cannot mark the workspace write launcher effective", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  const adapter = await bridgeAdapter(f, "thirdparty.workspace-launcher");
  assert.equal("workspaceSandboxLaunch" in adapter.capabilities, false);
});

test("Playwright defaults only match stdio browser servers", () => {
  const stdio = { name: "fixture", transport: "stdio", command: "npx" } as const;
  assert.ok(isPlaywrightMcpServer({ ...stdio, args: ["-y", "@playwright/mcp@0.0.77"] }));
  assert.ok(isPlaywrightMcpServer({ ...stdio, command: "/tools/mcp-server-playwright" }));
  assert.ok(!isPlaywrightMcpServer({ ...stdio, args: ["@playwright/mcp-other"] }));
  assert.ok(!isPlaywrightMcpServer({ name: "playwright-mcp", transport: "http", url: "https://fixture.invalid" }));
});

test("local browser tools are recognized by skill IDs or stdio executable names", () => {
  const fields = { id: "fixture", targetId: "fixture", name: "Fixture", tags: [], document: {}, digest: "fixture" };
  const stdio = (command: string, args: string[] = []): Mcp => ({ ...fields, kind: "mcp", config: { type: "stdio", command, args, env: {} } });
  for (const tool of [stdio("npx", ["-y", "@playwright/mcp@0.0.77"]), stdio("/tools/playwright-mcp"),
    stdio("mcp-server-playwright"), stdio("C:\\tools\\agent-browser"), stdio("npx", ["chrome-devtools-mcp@latest"]),
    stdio("npx", ["@modelcontextprotocol/server-puppeteer"]), stdio("mcp-server-puppeteer")]) assert.ok(isLocalBrowserTool(tool));
  for (const tool of [stdio("npx", ["@playwright/mcp-extra"]), stdio("node", ["agent-browser-helper"]),
    { ...fields, kind: "mcp" as const, id: "agent-browser", config: { type: "http" as const, url: "https://fixture.invalid/agent-browser", headers: {} } }])
    assert.equal(isLocalBrowserTool(tool), false);
  const skill: Skill = { ...fields, kind: "skill", root: tmpdir(), warnings: [] };
  assert.ok(isLocalBrowserTool({ ...skill, targetId: "playwright-cli" }));
  assert.ok(isLocalBrowserTool({ ...skill, id: "Agent-Browser" }));
  assert.equal(isLocalBrowserTool({ ...skill, targetId: "playwright-helper" }), false);
});

test("Linux Playwright uses the host browser cache before the sandbox relocates HOME", t => {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => { Object.defineProperty(process, "platform", { value: original }); });
  setTestEnv(t, "XDG_CACHE_HOME", "");
  assert.equal(playwrightBrowsersPath(), join(homedir(), ".cache", "ms-playwright"));
  process.env.XDG_CACHE_HOME = join(tmpdir(), "user cache");
  assert.equal(playwrightBrowsersPath(), join(process.env.XDG_CACHE_HOME, "ms-playwright"));
});

test("Playwright stdio receives the Seatbelt contract with only PATH inherited", kernelOnly, async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  const fixtureHome = join(f.root, "explicit-home");
  setTestEnv(t, "HOME", join(f.root, "browser's host home"));
  await writeNetworkRoutingConfig(f.home, { specVersion: "1", nodes: [], rules: [], defaultNodeId: PROXY_NODE_DIRECT, harnessLockdown: true });
  const printEnvironment = "process.stdout.write(JSON.stringify({ env: process.env, args: process.argv.slice(1) }))";
  const tools = [
    { id: "browser", command: process.execPath, args: ["-e", printEnvironment, "@playwright/mcp@0.0.77"] },
    { id: "custom", command: process.execPath, args: ["-e", printEnvironment, "playwright-mcp"], env: { HOME: fixtureHome } },
    { id: "other", command: process.execPath },
  ];
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, sharedTools: tools.map(({ id }) => ({ kind: "mcp", id })) });
  for (const { id, ...tool } of tools) {
    await writeResource(f.home, "mcp", id, { name: id, ...tool });
    const params = { harnessId: "local", mcpId: id };
    await f.core("mcp.confirm", { ...params, ...await f.core<{ digest: string }>("mcp.preview", params) });
  }
  await f.confirm();
  const { id } = await f.call<{ id: string }>("sessions.openMember", {
    workspaceId: "project", memberId: "lead", hostMcp: [{ name: "hikoo-group-chat" }],
  }, owner);
  const { environment, mcpServers } = f.adapter.opened.at(-1)!;
  const env = environment?.env;
  const server = (name: string) => {
    const item = mcpServers?.find(item => item.name === name);
    assert.ok(item?.transport === "stdio");
    return item;
  };
  assert.ok(env?.HIKOO_SANDBOX_EXEC && env.TMPDIR && env.PLAYWRIGHT_MCP_PROXY_SERVER);
  assert.equal(env.HOME, undefined);
  const launcher = env.HIKOO_SANDBOX_EXEC;
  const pwHome = join(env.TMPDIR, "pw-home");
  const browser = server("browser"), custom = server("custom"), hostMcp = server("hikoo-group-chat");
  assert.deepEqual(browser.env, {});
  assert.deepEqual(custom.env, { HOME: fixtureHome });
  assert.equal(server("other").command, await realpath(process.execPath));
  assert.equal(hostMcp.env?.HIKOO_HOME, undefined);
  assert.equal((await lstat(await realpath(pwHome))).mode & 0o777, 0o700);
  const minimal = { PATH: process.env.PATH };
  const run = async (mcp: typeof browser, overrides?: Record<string, string>) =>
    JSON.parse((await execute(launcher, [mcp.command, ...(mcp.args ?? [])], {
      env: { ...minimal, ...overrides }, timeout: 5000,
    })).stdout) as { env: Record<string, string>; args: string[] };
  const observed = await run(browser);
  assert.deepEqual(observed.args, ["@playwright/mcp@0.0.77"]);
  assert.equal(observed.env.HOME, pwHome);
  assert.equal(observed.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), "Library", "Caches", "ms-playwright"));
  for (const name of ["TMPDIR", "TMP", "TEMP", ...workspaceSandboxEnvKeys, "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"])
    assert.equal(observed.env[name], env[name], name);
  assert.equal((await run(custom, { HOME: fixtureHome })).env.HOME, fixtureHome);
  const memberKey = hostMcp.env?.HIKOO_MEMBER_KEY_FILE;
  assert.ok(typeof memberKey === "string");
  await execute(launcher, [process.execPath, "-e", [
    'const assert = require("node:assert/strict"), fs = require("node:fs");',
    'assert.throws(() => fs.writeFileSync(process.argv[1], "fixture"), { code: "EPERM" });',
    'assert.ok(fs.readFileSync(process.argv[2]).length);',
  ].join("\n"), browser.command, memberKey], { env: minimal, timeout: 5000 });
  await f.call("harness.closeSession", { sessionId: id }, owner);
  await assert.rejects(lstat(browser.command), { code: "ENOENT" });
  await assert.rejects(lstat(custom.command), { code: "ENOENT" });
});

test("agent-browser stdio receives only its own defaults and preserves explicit env", kernelOnly, async t => {
  const f = await setupSessions(t);
  setTestEnv(t, "HOME", f.root);
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  const overrides = { AGENT_BROWSER_ARGS: "--custom", AGENT_BROWSER_SOCKET_DIR: join(f.root, "custom-sockets") };
  const tools = [{ id: "agent", env: {} }, { id: "agent-custom", env: overrides }];
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, sharedTools: tools.map(({ id }) => ({ kind: "mcp", id })) });
  const printEnv = "process.stdout.write(JSON.stringify(process.env))";
  for (const { id, env } of tools) {
    await writeResource(f.home, "mcp", id, { command: process.execPath, args: ["-e", printEnv, "agent-browser"], env });
    const params = { harnessId: "local", mcpId: id };
    await f.core("mcp.confirm", { ...params, ...await f.core<{ digest: string }>("mcp.preview", params) });
  }
  await f.confirm();
  const open = async () => {
    const { id } = await f.call<{ id: string }>("sessions.openMember", { workspaceId: "project", memberId: "lead" }, owner);
    const { environment, mcpServers } = f.adapter.opened.at(-1)!;
    const server = (name: string) => {
      const item = mcpServers?.find(item => item.name === name);
      assert.ok(item?.transport === "stdio");
      return item;
    };
    return { id, env: environment!.env!, server };
  };
  const { id, env, server } = await open();
  assert.equal(env.HIKOO_SANDBOX_WRITE_BOUNDARY, "1");
  const run = async (name: string) => {
    const { command, args, env: explicit } = server(name);
    return JSON.parse((await execute(env.HIKOO_SANDBOX_EXEC, [command, ...(args ?? [])], {
      env: { PATH: process.env.PATH, ...explicit }, timeout: 5000,
    })).stdout) as Record<string, string>;
  };
  const observed = await run("agent");
  assert.equal(observed.AGENT_BROWSER_ARGS, "--no-sandbox");
  assert.equal(observed.AGENT_BROWSER_SOCKET_DIR, env.AGENT_BROWSER_SOCKET_DIR);
  for (const key of ["HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH", "PLAYWRIGHT_MCP_SANDBOX", "PLAYWRIGHT_MCP_PROXY_SERVER"])
    assert.equal(observed[key], undefined, key);
  const custom = await run("agent-custom");
  assert.equal(custom.AGENT_BROWSER_ARGS, overrides.AGENT_BROWSER_ARGS);
  assert.equal(custom.AGENT_BROWSER_SOCKET_DIR, overrides.AGENT_BROWSER_SOCKET_DIR);
  await f.call("harness.closeSession", { sessionId: id }, owner);
  await assert.rejects(lstat(server("agent").command), { code: "ENOENT" });

  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: false });
  const legacy = await open();
  assert.equal(legacy.env.AGENT_BROWSER_ARGS, undefined);
  assert.equal(legacy.env.AGENT_BROWSER_SOCKET_DIR, undefined);
  assert.equal(legacy.server("agent").command, await realpath(process.execPath));
  await f.call("harness.closeSession", { sessionId: legacy.id }, owner);
});

test("a legacy adapter keeps its independent network lockdown", kernelOnly, async t => {
  const { base } = await fixture(t);
  const egress = await prepareHarnessEgress(network(true), "/usr/bin/true", "cli", {}, base, {
    workspace: { requested: true, rules: "(deny file-write*)" },
  });
  t.after(() => egress.release());
  assert.equal(egress.warning?.code, "WORKSPACE_SANDBOX_UNAVAILABLE");
  assert.notEqual(egress.entryPath, "/usr/bin/true");
  assert.equal(egress.environment.env?.HIKOO_SANDBOX_WRITE_BOUNDARY, undefined);
  assert.equal(egress.environment.env?.AGENT_BROWSER_ARGS, undefined);
  assert.equal(egress.environment.env?.AGENT_BROWSER_SOCKET_DIR, undefined);
  await execute(egress.entryPath);
});

test("an adapter startup error containing sandbox_apply cannot trigger an unwrapped retry", kernelOnly, async t => {
  const f = await setupSessions(t);
  await f.confirm();
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  const open = t.mock.method(f.adapter, "openSession", async (options: Parameters<typeof f.adapter.openSession>[0]) => {
    assert.equal(options.environment?.env?.HIKOO_SANDBOX_WRITE_BOUNDARY, "1");
    assert.ok(options.environment?.env?.HIKOO_SANDBOX_EXEC);
    throw new Error("Fixture adapter failed: sandbox_apply: Operation not permitted");
  });
  await assert.rejects(f.call("sessions.openMember", { workspaceId: "project", memberId: "lead" }, owner), /Fixture adapter failed/);
  assert.equal(open.mock.callCount(), 1);
});

test("sandbox extra directories reject protected aliases, ancestors and volume roots", macOnly, async t => {
  const { base } = await fixture(t), hikooHome = join(base, "hikoo-home"), allowed = join(base, "extra");
  const alias = join(base, "alias");
  await mkdir(hikooHome);
  await mkdir(allowed);
  await symlink(hikooHome, alias);
  assert.deepEqual(await resolveWorkspaceExtraWritePaths([allowed, allowed], hikooHome), [allowed]);
  for (const path of ["/", "/Volumes", base, hikooHome, alias]) {
    await assert.rejects(resolveWorkspaceExtraWritePaths([path], hikooHome),
      { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_PROTECTED", path } });
  }
  await assert.rejects(resolveWorkspaceExtraWritePaths([hikooHome.toUpperCase()], hikooHome), { code: "INVALID_ARGUMENT" });
  const missing = join(base, "missing");
  await assert.rejects(resolveWorkspaceExtraWritePaths([missing], hikooHome),
    { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_MISSING", path: missing } });
});

test("W5-30 standalone macOS CLI binds a socket under its own bounded temp root", macOnly, async t => {
  const { base, root } = await fixture(t);
  const original = tmpdir(), long = join(base, "临时目录".repeat(4));
  await mkdir(long);
  setTestEnv(t, "HOME", base);
  setTestEnv(t, "TMPDIR", long);
  // Keep allocations inside the outer sandbox while checking the production prefix.
  const { createRequire, syncBuiltinESMExports } = await import("node:module");
  const allocate = mkdtemp;
  const allocation = t.mock.method(createRequire(import.meta.url)("node:fs/promises"), "mkdtemp", (prefix: string) =>
    allocate(prefix === "/tmp/hikoo-sbx-" ? join(original, "sb") : prefix));
  syncBuiltinESMExports();
  t.after(() => { allocation.mock.restore(); syncBuiltinESMExports(); });
  const privateRoot = join(base, "private");
  const prepare = () => prepareWorkspaceSandbox(root, { repos: [] }, "member", undefined, undefined, join(base, "home"),
    privateRoot, "cli", false, false, undefined, { workspaceRegistered: false });
  const scope = await prepare();
  t.after(() => scope.release?.());
  const launch = await prepareHarnessEgress(network(false), process.execPath, "cli", scope.environment, privateRoot, { workspace: scope });
  const env = launch.environment!.env!;
  const path = join(env.TMPDIR, "znr-" + randomUUID() + ".sock");
  t.diagnostic("socket path bytes = " + Buffer.byteLength(path));
  assert.ok(Buffer.byteLength(path) < 104);
  assert.ok(allocation.mock.calls[0].arguments[0] === "/tmp/hikoo-sbx-");
  assert.deepEqual([env.TMP, env.TEMP, env.HIKOO_SANDBOX_TMP_ROOT], [env.TMPDIR, env.TMPDIR, await realpath(env.TMPDIR)]);
  assert.ok(scope.fileBoundary!.writeRoots.includes(scope.tempRoot!));
  assert.ok(!scope.fileBoundary!.writeRoots.includes(dirname(scope.tempRoot!)));
  assert.equal((await lstat(scope.tempRoot!)).mode & 0o777, 0o700);
  const server = createServer(socket => socket.end("ok"));
  try {
    await once(server.listen(path), "listening");
    assert.equal(await text(createConnection(path)), "ok");
  } finally {
    if (server.listening) await once(server.close(), "close");
    await launch.release();
  }
  await assert.rejects(lstat(scope.tempRoot!), { code: "ENOENT" });
  const failed = await prepare();
  const unavailable = network(false);
  unavailable.openHarnessProxy = async () => { throw new Error("proxy setup failed"); };
  await assert.rejects(prepareHarnessEgress(unavailable, process.execPath, "cli", failed.environment, privateRoot,
    { workspace: failed }), /proxy setup failed/);
  await assert.rejects(lstat(failed.tempRoot!), { code: "ENOENT" });
});
