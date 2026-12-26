import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type * as Electron from "electron";
import {
  isVortexError,
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  type ShellNavigatePayload,
} from "@hikoo-core/ai-law-contracts";
import { flushProcessLog } from "@hikoo-core/ai-throne-runtime";
import { canMainWindowReceiveEvent, findDeepLinkArg, inspectSelectedDirectoryTarget, launchSkyDesktop, parseMarketDeepLink, parseMarketInstallUri,
  type LaunchSkyShellOptions, type SkyShellInstance, type SkyThrone } from "./index.js";
import { normalizeNavigatePayload, pluginHostRoute } from "./standalone-host-routing.js";

const commit = "4f45b18c1234567890abcdef1234567890abcdef";
const item = "skills/xhs-copywriting-basics";
const link = `hikoo://install?id=${encodeURIComponent(item)}&version=1.1.0&commit=${commit}`;

test("desktop navigation preserves only valid quick switch indices", () => {
  const page = { pageId: "written-chat", section: "chat" };
  assert.deepEqual(normalizeNavigatePayload(page), page);
  for (const quickSwitchIndex of [1, 9]) {
    const payload = { ...page, quickSwitchIndex };
    assert.deepEqual(normalizeNavigatePayload(payload), payload);
  }
  for (const quickSwitchIndex of [0, 10, 1.5, "1", NaN, null]) {
    assert.throws(() => normalizeNavigatePayload({ ...page, quickSwitchIndex }), { code: "INVALID_ARGUMENT" });
  }
});

test("install links preserve the exact pin and reject missing, duplicate or malformed fields", () => {
  assert.deepEqual(parseMarketInstallUri(link.replace(commit, commit.toUpperCase())),
    { id: item, version: "1.1.0", commit });
  const invalidLinks = [
    [link.split("&commit=")[0], "commit"],
    [link.replace(commit, "latest"), "commit"],
    [link.replace(encodeURIComponent(item), "skills/../bad"), "id"],
    [link + "&id=skills/other", "id"],
  ];
  for (const [url, field] of invalidLinks) {
    assert.throws(() => parseMarketInstallUri(url),
      error => isVortexError(error) && error.code === "INVALID_ARGUMENT" && error.details?.field === field);
  }
  assert.equal(findDeepLinkArg(["Hikoo", "--hikoo-home", link, "--open", "harness"]), undefined);
  assert.equal(findDeepLinkArg(["Hikoo.exe", "--background", link, "--original-process-start-time=1"]), link);
  assert.equal(findDeepLinkArg(["Hikoo", "--ozone-platform=wayland", link, "--disable-gpu"]), link);
});

const throne: SkyThrone = {
  listPlugins: async () => [], listCapabilities: async () => [],
  getPluginManifest: async () => undefined, getPluginBaseDir: async () => undefined,
  call: async () => null, callCapability: async () => null,
};

async function launchFixture(t: TestContext, argv: string[], defaultTool?: string) {
  const home = await mkdtemp(join(tmpdir(), "sky-install-"));
  const registrations: string[] = [], errors: string[] = [], windows: string[] = [];
  const activations: string[] = [], navigation: ShellNavigatePayload[] = [];
  const launched = new Map<string, LaunchSkyShellOptions>();
  let ready = false, minimized = false, finishReady!: () => void;
  const readyPromise = new Promise<void>(resolve => { finishReady = resolve; });
  const noop = () => {};
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, isReady: () => ready, whenReady: () => readyPromise, getVersion: () => "1.0.0",
    requestSingleInstanceLock: () => true, setAsDefaultProtocolClient: (scheme: string) => registrations.push(scheme),
    setPath: noop, setDesktopName: noop, setAppUserModelId: noop, focus: noop,
  });
  const electron = {
    app, protocol: { registerSchemesAsPrivileged: noop },
    dialog: { showMessageBox: ({ message }: { message: string }) => { errors.push(message); return new Promise(() => {}); } },
  } as unknown as typeof Electron;
  const desktop = launchSkyDesktop({
    home, argv, defaultTool, electron, throne,
    entry: { mode: "main", appId: "com.hikoohq.desktop", title: "Hikoo", entryUrl: "vortex://app/" },
    launchShell: async (options) => {
      const key = options.entry.mode === "main" ? "app" : options.entry.builtinTarget!;
      windows.push(key);
      launched.set(key, options);
      return {
        window: {
          isDestroyed: () => false, isMinimized: () => minimized, once: noop,
          restore: () => { minimized = false; activations.push("restore"); },
          show: () => activations.push("show"), focus: () => activations.push("focus"),
          webContents: { focus: noop },
        },
        views: { restoreFocus: () => false },
        dispatchNavigate: async (payload: ShellNavigatePayload) => { navigation.push(payload); },
        dispatchFocusTerminal: noop,
      } as unknown as SkyShellInstance;
    },
  });
  const finishStartup = () => { ready = true; finishReady(); return desktop; };
  t.after(() => finishStartup().finally(() => { flushProcessLog(); return rm(home, { recursive: true, force: true }); }));
  return {
    registrations, windows, errors, activations, navigation, launched,
    ready: finishStartup,
    openUrl(url: string) {
      let prevented = false;
      app.emit("open-url", { preventDefault() { prevented = true; } }, url);
      return prevented;
    },
    async secondInstance(...args: string[]) {
      app.emit("second-instance", {}, ["Hikoo", ...args], home);
      await new Promise<void>(resolve => setImmediate(resolve));
    },
    minimize() { minimized = true; },
  };
}

test("desktop merges duplicate cold requests and reopens a fresh pinned preview for each hot request", async t => {
  const shell = await launchFixture(t, ["Hikoo", "--background", link]);
  assert.deepEqual(shell.registrations, ["hikoo"]);
  assert.equal(shell.openUrl("https://example.test"), false);
  assert.equal(shell.openUrl(link), true);
  assert.deepEqual(shell.windows, []);
  await shell.ready();
  assert.equal(shell.navigation.length, 1);
  const changedLink = link.replace("1.1.0", "1.2.0");
  shell.minimize();
  assert.equal(shell.openUrl(changedLink), true);
  await shell.secondInstance("--disable-gpu", changedLink);
  assert.deepEqual(shell.windows, ["app"]);
  assert.ok(shell.activations.includes("restore"));
  assert.deepEqual(shell.navigation.map(({ intentId, ...pin }) => {
    assert.ok(intentId);
    return pin;
  }), ["1.1.0", "1.2.0", "1.2.0"].map(intentVersion => ({
    pageId: "market", tab: "market", itemId: item, intentVersion, intentCommit: commit,
  })));
  assert.equal(new Set(shell.navigation.map(pin => pin.intentId)).size, 3);
  assert.deepEqual(shell.errors, []);
});

test("the packaged desktop skips protocol registration when launched with the isolation flag", async t => {
  const key = "HIKOO_DISABLE_PROTOCOL_REGISTRATION";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = "1";
  const shell = await launchFixture(t, ["Hikoo", "--background"]);
  await shell.ready();
  assert.deepEqual(shell.registrations, []);
});

test("installed market links focus the optional item on cold and warm desktop launches", async t => {
  const cold = "hikoo://plugins/installed?id=hikoo.channel-telegram";
  const shell = await launchFixture(t, ["Hikoo", cold]);
  assert.equal(shell.openUrl(cold), true);
  await shell.ready();
  await shell.secondInstance("hikoo://market/installed");
  assert.deepEqual(shell.navigation, [
    { pageId: "market", tab: "installed", itemId: "hikoo.channel-telegram" },
    { pageId: "market", tab: "installed" },
  ]);
  for (const invalid of [cold + "&id=other", cold + "&version=1", "hikoo://market/installed?id=%0A", "hikoo://market/discover"]) {
    assert.throws(() => parseMarketDeepLink(invalid), { code: "INVALID_ARGUMENT" });
  }
});

test("invalid cold and hot links show an error without opening a preview, and Harness still opens", async t => {
  const malformed = link.split("&commit=")[0];
  const shell = await launchFixture(t, ["Hikoo", malformed]);
  await shell.ready();
  await shell.secondInstance(malformed);
  assert.deepEqual(shell.navigation, []);
  assert.equal(shell.errors.length, 2);
  assert.ok(shell.errors.every(message => /commit/.test(message)));
  await shell.secondInstance("--open", "harness");
  assert.deepEqual(shell.windows, ["app", "harness"]);
});

test("standalone launches keep their own default tool and leave hikoo links to the main desktop", async t => {
  const shell = await launchFixture(t, ["Hikoo", link], "harness");
  await shell.ready();
  assert.equal(shell.openUrl(link), false);
  await shell.secondInstance(link);
  assert.deepEqual(shell.registrations, []);
  assert.deepEqual(shell.windows, ["harness"]);
  assert.deepEqual(shell.navigation, []);
  assert.equal(shell.launched.get("harness")?.navigateHost, undefined);
  assert.equal(shell.launched.get("harness")?.focusHostTerminal, undefined);
  for (const ev of [PLATFORM_ACCOUNT_CHANGED_EVENT, PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT])
    assert.deepEqual([canMainWindowReceiveEvent(ev, "plugin:hikoo.path-of-ai", false), canMainWindowReceiveEvent(ev, "plugin:hikoo.path-of-ai", true, "hikoo.path-of-ai"),
      canMainWindowReceiveEvent(ev, "plugin:hikoo.path-of-ai", true, "hikoo.hand-of-ai"), canMainWindowReceiveEvent(ev, "plugin:hikoo.path-of-ai", true),
      canMainWindowReceiveEvent(ev, undefined, false)], [true, true, false, false, false]);
});

test("pop-out host routing only permits official navigation, focus and Path identity reads", () => {
  const caller = { windowKind: "standalone", pluginId: "hikoo.library-of-ai" } as const;
  const scope = { inMainShell: false, popOutWithHost: true, canReadIdentityReferences: false };
  assert.equal(pluginHostRoute("shell.navigate", caller, scope), "navigate");
  assert.equal(pluginHostRoute("shell.focusTerminal", caller, scope), "focus");
  assert.equal(pluginHostRoute("shell.identityReferences", caller, { ...scope, canReadIdentityReferences: true }), "identityReferences");
  assert.equal(pluginHostRoute("shell.navigate", caller, { ...scope, popOutWithHost: false }), undefined);
  assert.equal(pluginHostRoute("shell.navigate", { ...caller, pluginId: "community.example" }, scope), undefined);
  assert.equal(pluginHostRoute("shell.identityReferences", caller, scope), undefined);
  assert.equal(pluginHostRoute("throne.plugins.install", caller, scope), undefined);
});

test("the selected directory and its parent are bound to real identities", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sky-directory-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "chosen"), file = join(root, "file");
  await mkdir(path);
  await writeFile(file, "fixture");
  const [chosen, parent, target] = await Promise.all([
    lstat(path, { bigint: true }), lstat(dirname(path), { bigint: true }), inspectSelectedDirectoryTarget(path),
  ]);
  assert.deepEqual(target, { path, dev: String(chosen.dev), ino: String(chosen.ino),
    parentDev: String(parent.dev), parentIno: String(parent.ino) });
  await assert.rejects(inspectSelectedDirectoryTarget(file), { code: "FORBIDDEN" });
  if (process.platform !== "win32") {
    const symlinkPath = join(root, "link");
    await symlink(path, symlinkPath);
    await assert.rejects(inspectSelectedDirectoryTarget(symlinkPath), { code: "FORBIDDEN" });
  }
});
