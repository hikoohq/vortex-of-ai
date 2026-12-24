import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type * as Electron from "electron";
import { launchSkyShell } from "./shell.js";
import { DesktopUpdatePoller, UPDATE_POLL_INTERVAL_MS, type UpdatePollerClock } from "./update-poller.js";
import type { DesktopUpdateService, DesktopUpdateState } from "./update-service.js";

interface ScheduledTask {
  id: number;
  kind: "timeout" | "interval";
  nextAt: number;
  intervalMs: number;
  fn: () => void;
  cleared: boolean;
}

class VirtualClock implements UpdatePollerClock {
  private currentMs = 1_000;
  private nextId = 1;
  private readonly tasks = new Map<number, ScheduledTask>();

  now(): number {
    return this.currentMs;
  }

  activeTimerCount(): number {
    return this.tasks.size;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.tasks.set(id, {
      id,
      kind: "timeout",
      nextAt: this.currentMs + Math.max(0, ms),
      intervalMs: 0,
      fn,
      cleared: false,
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    const id = handle as unknown as number;
    const task = this.tasks.get(id);
    if (task) {
      task.cleared = true;
      this.tasks.delete(id);
    }
  }

  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const id = this.nextId++;
    this.tasks.set(id, {
      id,
      kind: "interval",
      nextAt: this.currentMs + Math.max(1, ms),
      intervalMs: Math.max(1, ms),
      fn,
      cleared: false,
    });
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  }

  /** Jumps wall-clock time without firing timers (models OS sleep/hibernate). */
  jumpWallClock(deltaMs: number): void {
    this.currentMs += deltaMs;
  }

  async advance(deltaMs: number): Promise<void> {
    const target = this.currentMs + deltaMs;
    while (true) {
      let nextTask: ScheduledTask | undefined;
      for (const task of this.tasks.values()) {
        if (!task.cleared && task.nextAt <= target) {
          if (!nextTask || task.nextAt < nextTask.nextAt || (task.nextAt === nextTask.nextAt && task.id < nextTask.id)) {
            nextTask = task;
          }
        }
      }
      if (!nextTask) break;
      this.currentMs = nextTask.nextAt;
      if (nextTask.kind === "timeout") {
        this.tasks.delete(nextTask.id);
      } else {
        nextTask.nextAt += nextTask.intervalMs;
      }
      nextTask.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.currentMs = target;
  }
}

function setEnv(t: TestContext, key: string, value?: string) {
  const before = process.env[key];
  const apply = (next?: string) => {
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  };
  apply(value);
  t.after(() => apply(before));
}

test("DesktopUpdatePoller skips while a download is active before its progress is visible", async t => {
  let active = true;
  const checkForUpdates = t.mock.fn(async () => {});
  const service = {
    getState: () => ({ status: "update-available", downloadState: "idle" }) as const,
    isDownloadInFlight: () => active,
    checkForUpdates,
  };
  const poller = new DesktopUpdatePoller({ service });
  assert.equal(await poller.pollOnce(), false);
  assert.equal(checkForUpdates.mock.callCount(), 0);
  active = false;
  assert.equal(await poller.pollOnce(), true);
  assert.equal(checkForUpdates.mock.callCount(), 1);
});

test("DesktopUpdatePoller runs async initial check, polls every 20 minutes, skips while busy, wakes on powerMonitor, and disposes cleanly", async () => {
  assert.equal(UPDATE_POLL_INTERVAL_MS, 20 * 60 * 1000);
  const clock = new VirtualClock();
  const powerMonitor = new EventEmitter();

  const state: Pick<DesktopUpdateState, "status" | "downloadState" | "installState"> = {
    status: "idle",
    downloadState: "idle",
    installState: "idle",
  };
  let checkCount = 0;
  let releasePendingCheck: (() => void) | undefined;
  let holdNextCheck = false;

  const service = {
    getState: () => ({ ...state }),
    checkForUpdates: async () => {
      checkCount += 1;
      if (holdNextCheck) {
        holdNextCheck = false;
        state.status = "checking";
        await new Promise<void>((resolve) => {
          releasePendingCheck = () => {
            state.status = "up-to-date";
            resolve();
          };
        });
      }
      return { ...state };
    },
  };

  const poller = new DesktopUpdatePoller({
    service,
    intervalMs: UPDATE_POLL_INTERVAL_MS,
    powerMonitor,
    clock,
  });

  // 1. start() schedules initial check asynchronously (non-blocking)
  poller.start();
  assert.equal(checkCount, 0);
  assert.equal(powerMonitor.listenerCount("resume"), 1);
  assert.equal(powerMonitor.listenerCount("unlock-screen"), 1);

  await clock.advance(0);
  assert.equal(checkCount, 1);

  // 2. Wake events before 20 minutes elapsed do not trigger redundant checks
  await clock.advance(5 * 60 * 1000);
  powerMonitor.emit("resume");
  powerMonitor.emit("unlock-screen");
  await Promise.resolve();
  assert.equal(checkCount, 1);

  // 3. Reaching 20 minutes triggers periodic check #2
  await clock.advance(15 * 60 * 1000);
  assert.equal(checkCount, 2);

  // 4. Active download skips periodic poll without interrupting download
  state.downloadState = "downloading";
  await clock.advance(20 * 60 * 1000);
  assert.equal(checkCount, 2);

  // 5. Active install skips periodic poll
  state.downloadState = "verified";
  state.installState = "installing";
  await clock.advance(20 * 60 * 1000);
  assert.equal(checkCount, 2);

  // 6. In-flight check skips re-entrant poll & wake events
  state.downloadState = "idle";
  state.installState = "idle";
  holdNextCheck = true;
  await clock.advance(20 * 60 * 1000);
  assert.equal(checkCount, 3);
  clock.jumpWallClock(25 * 60 * 1000);
  powerMonitor.emit("resume");
  await Promise.resolve();
  assert.equal(checkCount, 3, "in-flight check must suppress concurrent wake poll");
  releasePendingCheck?.();
  await Promise.resolve();
  await Promise.resolve();

  // 7. After OS sleep > 20 min, resume triggers catch-up check, and immediate unlock-screen is deduplicated
  clock.jumpWallClock(21 * 60 * 1000);
  powerMonitor.emit("resume");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(checkCount, 4);
  powerMonitor.emit("unlock-screen");
  await Promise.resolve();
  assert.equal(checkCount, 4, "unlock-screen right after resume must not duplicate check");

  // 8. dispose() removes timers and powerMonitor listeners (0 leaks)
  poller.dispose();
  assert.equal(clock.activeTimerCount(), 0);
  assert.equal(powerMonitor.listenerCount("resume"), 0);
  assert.equal(powerMonitor.listenerCount("unlock-screen"), 0);
  clock.jumpWallClock(60 * 60 * 1000);
  powerMonitor.emit("resume");
  powerMonitor.emit("unlock-screen");
  await clock.advance(60 * 60 * 1000);
  assert.equal(checkCount, 4);
});

async function makeMinimalShellEnv(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "hikoo-poll-shell-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(join(root, "ui"));
  await writeFile(join(root, "ui", "index.html"), "");
  const powerMonitor = new EventEmitter();
  const protocol = { handle() {}, registerSchemesAsPrivileged() {} };
  const session = { protocol, on() {}, off() {}, setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  let nextId = 0;

  class FakeContents extends EventEmitter {
    readonly id = ++nextId;
    readonly mainFrame = { url: "" };
    readonly session = session;
    async loadURL(url: string) { this.mainFrame.url = url; }
    getURL() { return this.mainFrame.url; }
    send() {}
    setWindowOpenHandler() {}
    isDestroyed() { return false; }
    close() { this.emit("destroyed"); }
  }
  class FakeWindow extends EventEmitter {
    readonly webContents = new FakeContents();
    readonly contentView = { children: [], addChildView() {}, removeChildView() {} };
    destroyed = false;
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); }
    async loadURL(url: string) { await this.webContents.loadURL(url); }
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
    isDestroyed() { return this.destroyed; }
    show() {}
    close() {
      this.destroyed = true;
      this.webContents.close();
      this.emit("closed");
    }
  }
  const app = Object.assign(new EventEmitter(), {
    isReady: () => true,
    whenReady: async () => {},
    getPath: () => root,
    getVersion: () => "0.1.6",
    isPackaged: false,
  });
  const electron = {
    app,
    BrowserWindow: FakeWindow,
    WebContentsView: class {},
    protocol,
    session: { defaultSession: session },
    webContents: { fromId: () => undefined },
    nativeTheme: {},
    powerMonitor,
    ipcMain: { handle() {} },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    clipboard: { writeText() {} },
    dialog: { async showOpenDialog() { return { canceled: true, filePaths: [] }; } },
    shell: { async openExternal() {}, async openPath() { return ""; }, showItemInFolder() {} },
  } as unknown as typeof Electron;
  return { root, electron, powerMonitor };
}

test("launchSkyShell starts polling on ready-to-show, cleans up on close, and respects disable/smoke env guards", async (t) => {
  const entry = { mode: "main", appId: "hikoo.test", title: "Hikoo", entryUrl: "vortex://app/" } as const;

  // 1. Active main window: ready-to-show -> initial check + 20-min poll -> window close cleans timers & listeners
  setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", undefined);
  setEnv(t, "HIKOO_SMOKE_READY_FILE", undefined);
  {
    const { root, electron, powerMonitor } = await makeMinimalShellEnv(t);
    const clock = new VirtualClock();
    let checks = 0;
    const mockService = {
      getState: () => ({ status: "idle", downloadState: "idle", installState: "idle" }),
      checkForUpdates: async () => { checks += 1; return mockService.getState(); },
    } as unknown as DesktopUpdateService;

    const shell = await launchSkyShell({
      entry,
      electron,
      userDataDir: root,
      hikooHome: join(root, ".hikoo"),
      staticRootDir: join(root, "ui"),
      updateService: mockService,
      updatePollClock: clock,
    });
    assert.equal(checks, 0, "must not poll before ready-to-show");
    shell.window.emit("ready-to-show");
    await clock.advance(0);
    assert.equal(checks, 1);
    assert.equal(powerMonitor.listenerCount("resume"), 1);
    assert.equal(powerMonitor.listenerCount("unlock-screen"), 1);

    await clock.advance(UPDATE_POLL_INTERVAL_MS);
    assert.equal(checks, 2);

    await shell.close();
    assert.equal(clock.activeTimerCount(), 0);
    assert.equal(powerMonitor.listenerCount("resume"), 0);
    assert.equal(powerMonitor.listenerCount("unlock-screen"), 0);
    await clock.advance(UPDATE_POLL_INTERVAL_MS * 2);
    assert.equal(checks, 2);
  }

  // 2. HIKOO_DISABLE_UPDATE_CHECK=1 suppresses all polling and powerMonitor listeners
  for (const [envKey, envVal] of [
    ["HIKOO_DISABLE_UPDATE_CHECK", "1"],
    ["HIKOO_SMOKE_READY_FILE", "/tmp/hikoo-smoke-ready.json"],
  ] as const) {
    setEnv(t, "HIKOO_DISABLE_UPDATE_CHECK", undefined);
    setEnv(t, "HIKOO_SMOKE_READY_FILE", undefined);
    setEnv(t, envKey, envVal);
    const { root, electron, powerMonitor } = await makeMinimalShellEnv(t);
    const clock = new VirtualClock();
    let checks = 0;
    const mockService = {
      getState: () => ({ status: "idle", downloadState: "idle", installState: "idle" }),
      checkForUpdates: async () => { checks += 1; return mockService.getState(); },
    } as unknown as DesktopUpdateService;

    const shell = await launchSkyShell({
      entry,
      electron,
      userDataDir: root,
      hikooHome: join(root, ".hikoo"),
      staticRootDir: join(root, "ui"),
      updateService: mockService,
      updatePollClock: clock,
    });
    shell.window.emit("ready-to-show");
    await clock.advance(UPDATE_POLL_INTERVAL_MS * 2);
    powerMonitor.emit("resume");
    await Promise.resolve();
    assert.equal(checks, 0, `${envKey} must prevent all background update checks`);
    assert.equal(clock.activeTimerCount(), 0);
    assert.equal(powerMonitor.listenerCount("resume"), 0);
    assert.equal(powerMonitor.listenerCount("unlock-screen"), 0);
    await shell.close();
  }
});
