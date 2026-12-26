import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RemoteThroneClient, servicePaths } from "@hikoo-core/ai-throne-runtime";
import { generateMobileSigningKey, mobileIdentityId, mobilePublicKey, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { PreferencesStore } from "./preferences.js";
import { RuntimeSwitcher } from "./runtime-switcher.js";

test("a pairing response arriving after returning to local cannot replace the active runtime", async t => {
  const root = await mkdtemp(join(tmpdir(), "runtime-switch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.HIKOO_PRIVATE_HOME;
  process.env.HIKOO_PRIVATE_HOME = join(root, "Private");
  t.after(() => { if (previous === undefined) delete process.env.HIKOO_PRIVATE_HOME; else process.env.HIKOO_PRIVATE_HOME = previous; });
  const hikooHome = join(root, "Hikoo Home");
  await mkdir(hikooHome);
  const paths = await servicePaths(hikooHome);
  const key = generateMobileSigningKey();
  const publicKey = mobilePublicKey(key);
  const binding = { hostId: mobileIdentityId("host", publicKey), hostAlias: "Paused node", hostSigningPublicKey: publicKey,
    deviceId: mobileIdentityId("dev", publicKey), pairedAt: new Date().toISOString(), endpoints: { lan: [], privateNet: [] } };
  await writeJsonAtomic(join(paths.privateRoot, "remote-client-key.json"), {
    key: key.export({ format: "der", type: "pkcs8" }).toString("base64"),
  });
  const local = {
    listPlugins: () => [],
    listCapabilities: () => [],
    getPluginManifest: () => undefined,
    getPluginBaseDir: () => undefined,
    call: async (_plugin: string, method: string) => method === "remote.nodes.pair" ? { node: binding }
      : method === "remote.nodes.list" ? { bindings: [binding] } : "local",
    callCapability: async () => "local",
  };
  const prefs = new PreferencesStore({ defaults: { locale: "en" } });
  let changes = 0;
  const runtime = new RuntimeSwitcher({
    userDataDir: root, hikooHome, local, localPreferences: prefs, powerSaveBlocker: true,
    beforeSwitch: () => { changes++; },
  });
  t.after(() => runtime.dispose());
  let unblock!: () => void;
  let started!: () => void;
  const probeStarted = new Promise<void>(resolve => { started = resolve; });
  const delayed = new Promise<void>(resolve => { unblock = resolve; });
  let closed = false;
  t.mock.method(RemoteThroneClient, "connect", async () => {
    started();
    await delayed;
    return { close: () => { closed = true; } };
  });
  const pairing = runtime.invoke("shell.runtime.pair", { code: "delayed" });
  const rejected = assert.rejects(pairing, { code: "UNAVAILABLE" });
  await probeStarted;
  const state = await runtime.invoke("shell.runtime.switch", { target: "local" });
  unblock();
  await rejected;
  assert.equal(state.activeTarget.kind, "local");
  assert.equal(state.capabilities.nativeFileDialog, true);
  assert.equal(runtime.preferences.get().locale, "en");
  assert.equal(await runtime.throne.call("vortex.core", "test", {}, { callerKind: "host", callerId: "host" }), "local");
  assert.equal(changes, 0);
  assert.equal(closed, true);
  await assert.rejects(lstat(join(root, "remote-nodes.json")), { code: "ENOENT" });
});
