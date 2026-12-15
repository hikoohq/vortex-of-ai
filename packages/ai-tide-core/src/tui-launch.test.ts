import { strict as assert } from "node:assert";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  adapterInfoForPlatform, supportsDesktopDirectory, supportsDesktopLaunch, supportsTuiLaunch, supportsTuiResume,
  validateAdapterInfo, type HarnessAdapter, type HarnessTuiPrepareResult, type PluginContext, type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import { composeTuiCleanups, createTuiTempDir, prepareStandardCliTuiLaunch, resolveMcpPairs, serveHarnessAdapter } from "./adapter.js";

const options = { entryPath: process.execPath, cwd: process.cwd(), action: "new" } as const;

test("interactive launch capabilities validate and survive desktop platform filtering", () => {
  const base = { targetId: "fixture-cli", displayName: "Fixture", cliVersionRange: "1.x", kind: "cli", loginSharing: "relogin" };
  const capabilities = { openTui: true, tuiResume: true, openDesktop: true, openDesktopPlatforms: ["darwin"],
    recoveryActions: ["reopen-desktop", "reload-mcp"] };
  const info = validateAdapterInfo({ ...base, capabilities });
  for (const invalid of [{ openTui: 1 }, { tuiResume: "true" }, { openDesktopDirectory: null }, { openTui: false }])
    assert.throws(() => validateAdapterInfo({ ...base, capabilities: { ...capabilities, ...invalid } }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => validateAdapterInfo({ ...base, capabilities: { tuiResume: true } }), { code: "INVALID_ARGUMENT" });

  assert.ok(supportsTuiLaunch({ openTui: true }));
  assert.ok(!supportsTuiResume({ openTui: true }));
  assert.ok(!supportsTuiResume({ tuiResume: true }));
  assert.ok(!supportsTuiLaunch());
  assert.ok(supportsDesktopLaunch(info.capabilities));
  assert.ok(supportsDesktopDirectory(info.capabilities));
  assert.ok(!supportsDesktopDirectory({ openDesktop: true, openDesktopDirectory: false }));
  const platform = adapterInfoForPlatform(info, "linux").capabilities;
  assert.ok(supportsTuiResume(platform));
  assert.ok(!supportsDesktopLaunch(platform));
  assert.deepEqual(platform.recoveryActions, ["reload-mcp"]);
});

test("TUI helpers require resolved credentials and run all cleanup tasks exactly once", async t => {
  assert.deepEqual(resolveMcpPairs({ token: "fixture" }), { token: "fixture" });
  assert.throws(() => resolveMcpPairs({ token: { $secretRef: "fixture", issuerPluginId: "fixture" } }),
    { code: "FAILED_PRECONDITION" });
  const first = new Error("first cleanup failed"), second = t.mock.fn(async () => {});
  assert.equal(composeTuiCleanups([]), undefined);
  const cleanup = composeTuiCleanups([async () => { throw first; }, second])!;
  await Promise.all([assert.rejects(cleanup(), first), assert.rejects(cleanup(), first)]);
  assert.equal(second.mock.callCount(), 1);
});

test("standard CLI preparation creates the isolated environment and rolls back partially mounted skills", async t => {
  const root = await createTuiTempDir();
  t.after(root.cleanup);
  if (process.platform !== "win32") assert.equal((await lstat(root.dir)).mode & 0o777, 0o700);
  const tempDir = join(root.dir, "temp"), homeDir = join(root.dir, "home"), extraDir = join(root.dir, "extra");
  const source = join(root.dir, "source"), skillMountDir = join(root.dir, "skills");
  const skill = { name: "fixture", dirPath: source }, mountedSkill = join(skillMountDir, skill.name, "SKILL.md");
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "fixture");
  const prepareOptions = { options: { ...options, environment: { tempDir, homeDir, env: { FIXTURE: "base" } }, skills: [skill] } };
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, skillMountDir, ensureDirs: [extraDir],
    extraEnv: { FIXTURE: "override" } });
  assert.deepEqual([prepared.env.HOME, prepared.env.TMPDIR, prepared.env.FIXTURE], [homeDir, tempDir, "override"]);
  for (const dir of [tempDir, homeDir, extraDir]) assert.ok((await lstat(dir)).isDirectory());
  assert.equal(await readFile(mountedSkill, "utf8"), "fixture");
  await prepared.cleanup?.();
  await assert.rejects(lstat(mountedSkill), { code: "ENOENT" });
  const custom = await prepareStandardCliTuiLaunch({ prepareOptions, env: { ONLY: "caller" } });
  assert.deepEqual(custom.env, { ONLY: "caller", TMPDIR: tempDir });
  assert.equal(custom.cleanup, undefined);

  const temporary = await createTuiTempDir(root.dir);
  const broken = { ...prepareOptions.options, skills: [skill, { name: "missing", dirPath: join(root.dir, "missing") }] };
  await assert.rejects(prepareStandardCliTuiLaunch({ prepareOptions: { options: broken },
    skillMountDir, cleanups: [temporary.cleanup] }), { code: "ENOENT" });
  await assert.rejects(lstat(mountedSkill), { code: "ENOENT" });
  await assert.rejects(lstat(temporary.dir), { code: "ENOENT" });
  await temporary.cleanup();
});

test("TUI RPC restricts callers and releases explicit and in-flight cleanup handles", async t => {
  let ready = Promise.resolve();
  const cleanup = t.mock.fn(async () => {});
  const prepareTuiLaunch = t.mock.fn(async () => {
    await ready;
    return { args: ["--interactive"], env: { CREDENTIAL: "fixture" }, mode: "resume" as const, cleanup };
  });
  const adapter = { targetId: "fixture-cli", capabilities: { openTui: true }, prepareTuiLaunch } as unknown as HarnessAdapter;
  const context = {} as PluginContext;
  const plugin = serveHarnessAdapter(adapter, context);
  const prepare = plugin.methods!["adapter.tui.prepare"], clean = plugin.methods!["adapter.tui.cleanup"];
  const chase = { callerKind: "plugin", callerId: "vortex.chase" } as const;
  for (const caller of [undefined, { callerKind: "ui", callerId: "vortex.chase" },
    { callerKind: "plugin", callerId: "other.plugin" }] satisfies (RpcCallContext | undefined)[]) {
    await assert.rejects(async () => prepare({ options }, caller), { code: "FORBIDDEN" });
    await assert.rejects(async () => clean({ token: "unknown" }, caller), { code: "FORBIDDEN" });
  }
  assert.equal(prepareTuiLaunch.mock.callCount(), 0);
  assert.equal(serveHarnessAdapter({ ...adapter, prepareTuiLaunch: undefined }, context).methods!["adapter.tui.prepare"], undefined);
  const { cleanupToken, ...wire } = await prepare({ options }, chase) as HarnessTuiPrepareResult;
  assert.ok(cleanupToken);
  assert.deepEqual(wire, { args: ["--interactive"], env: { CREDENTIAL: "fixture" }, mode: "resume" });
  await assert.rejects(async () => clean({ token: " " }, chase), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await Promise.all([clean({ token: cleanupToken }, chase), clean({ token: cleanupToken }, chase)]),
    [{ cleaned: true }, { cleaned: false }]);

  let complete = () => {};
  ready = new Promise<void>(resolve => { complete = resolve; });
  const pending = prepare({ options }, chase);
  const disposing = plugin.dispose!();
  complete();
  await Promise.all([pending, disposing]);
  assert.equal(cleanup.mock.callCount(), 2);
});
