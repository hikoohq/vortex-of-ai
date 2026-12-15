import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { App, IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { SKY_IPC } from "./channels.js";
import { bindWindowIpc, snapshotRecentIpc } from "./ipc.js";
import { watchAppProcesses } from "./watchdog.js";

test("main-thread stalls log the last 20 IPC results without changing handler outcomes", async t => {
  const url = new URL("vortex://app/"), mainFrame = { url: url.href };
  const contents = Object.assign(new EventEmitter(), { id: 1, mainFrame });
  const event = { sender: contents, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const ipc = { handle: handlers.set.bind(handlers) } as unknown as IpcMain;
  const fail = new Error("test failure");
  const envelope = { ok: false, error: { message: "private result" } };
  const wide = { ok: true, result: Array(200).fill("row") };
  bindWindowIpc(ipc, contents as unknown as WebContents, url, [
    [SKY_IPC.PREFS_GET, (_event, result: unknown) => {
      if (result === fail) throw fail;
      return result;
    }],
    [SKY_IPC.INVOKE, (_event, method: string) => {
      if (method === "throne.callCapability") return Promise.resolve(envelope);
      if (method === "throne.call") return { then: (resolve: (value: typeof wide) => void) => resolve(wide) };
      if (method === "reject") return Promise.reject(fail);
      return Promise.resolve({ ok: true, result: method });
    }],
  ]);
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
  for (let i = 0; i < 20; i++) await invoke(SKY_IPC.INVOKE, `poll.${i}`);
  const bytes = new Uint8Array(8);
  assert.equal(invoke(SKY_IPC.PREFS_GET, bytes), bytes);
  assert.throws(() => invoke(SKY_IPC.PREFS_GET, fail), error => error === fail);
  assert.equal(await invoke(SKY_IPC.INVOKE, "throne.callCapability",
    { capability: "usage", method: "overview", params: "private input" }), envelope);
  assert.equal(await invoke(SKY_IPC.INVOKE, "throne.call",
    { pluginId: "hikoo.test", method: "query".repeat(30) }), wide);
  await assert.rejects(Promise.resolve(invoke(SKY_IPC.INVOKE, "reject")), error => error === fail);

  const recent = snapshotRecentIpc();
  assert.equal(recent.length, 20);
  assert.equal(recent[0].label, "poll.5");
  assert.deepEqual(recent.slice(-5).map(({ ok }) => ok), [true, false, false, true, false]);
  assert.equal(recent.at(-5)?.responseBytes, bytes.byteLength);
  assert.equal(recent.at(-3)?.label, "throne.callCapability usage/overview");
  assert.match(recent.at(-2)!.label, /^throne\.call hikoo\.test\/query/);
  assert.equal(recent.at(-2)?.label.length, 96);
  assert.match(String(recent.at(-2)?.responseBytes), /^>=\d+$/);

  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
  const warn = t.mock.method(console, "warn", (_message: string) => {});
  t.after(watchAppProcesses(new EventEmitter() as unknown as App));
  t.mock.timers.tick(1_250);
  assert.equal(warn.mock.callCount(), 0);
  t.mock.timers.tick(1_251);
  const line = warn.mock.calls[0]?.arguments[0] ?? "";
  assert.match(line, /main thread blocked for 251 ms/);
  assert.doesNotMatch(line, /private input|private result/);
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("(recent IPC ") + "(recent IPC ".length, -1)), recent);
});
