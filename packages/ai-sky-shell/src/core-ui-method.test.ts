import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { startThroneDaemon, ThroneClient } from "@hikoo-core/ai-throne-runtime";
import { uiCoreMethod } from "./core-ui-method.js";

test("Shell routes Written identity derivation and catalog requests to Core", async t => {
  const root = await mkdtemp(join(tmpdir(), "sky-derive-")), home = join(root, "home");
  const previous = process.env.HIKOO_PRIVATE_HOME;
  process.env.HIKOO_PRIVATE_HOME = join(root, "private");
  let daemon: Awaited<ReturnType<typeof startThroneDaemon>>, shell: ThroneClient | undefined;
  t.after(async () => {
    shell?.close();
    try { await daemon?.stop(); }
    finally {
      if (previous === undefined) delete process.env.HIKOO_PRIVATE_HOME;
      else process.env.HIKOO_PRIVATE_HOME = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  const callerId = "hikoo.as-ai-has-written", version = "1.0.0", target = "any";
  const dir = join(home, "plugins", callerId, version, target);
  await mkdir(dir, { recursive: true });
  const manifest: PluginManifest = {
    id: callerId, name: "Written fixture", version, kind: "composite", privileges: ["groups"],
    manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    entry: { module: "index.mjs" }, ui: { entry: "ui/index.html", modes: ["embedded", "standalone"] },
  };
  await writeFile(join(dir, "plugin.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "index.mjs"), `export default { manifest: ${JSON.stringify(manifest)}, activate: () => ({}) };`);
  await writeFile(join(home, "registry.json"), JSON.stringify({
    [callerId]: { activeVersion: version, activeTarget: target, versions: [{ version, target, sha256: "0".repeat(64) }] },
  }));
  await writeResource(home, "harness", "local", { id: "local", targetId: "fixture", entryPath: process.execPath });
  daemon = await startThroneDaemon({ home });
  assert.ok(daemon);
  const client = shell = await ThroneClient.connect({ home, role: "shell", autoSpawn: false });

  for (const windowKind of ["embedded", "standalone"] as const) {
    const context = { callerKind: "ui" as const, callerId, expectedPluginVersion: version, windowKind };
    const invoke = (method: string, params: Record<string, unknown> = {}) => {
      const coreMethod = uiCoreMethod(method, callerId);
      assert.ok(coreMethod, method);
      return client.call("vortex.core", coreMethod, params, context);
    };
    const id = `derived-${windowKind}`;
    const identity = await invoke("core.identities.derive", {
      source: { kind: "harness", harnessId: "local" }, id, name: "Derived fixture",
    }) as { id: string };
    assert.equal(identity.id, id);
    const catalog = await invoke("core.identities.deriveCatalog") as { sources: { id: string }[] };
    assert.ok(catalog.sources.some(identity => identity.id === id));
  }
});
