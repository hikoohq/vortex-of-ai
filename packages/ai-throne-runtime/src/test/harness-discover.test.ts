import * as assert from "node:assert/strict";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { ChaseRuntime, createChasePlugin } from "@hikoo-core/ai-chase-runtime";
import { ensureMacLoginShellPath } from "@hikoo-core/ai-tide-core";
import type { PluginContext } from "@hikoo-core/ai-law-contracts";
import { remoteAdapter } from "../adapter-client.js";
import { bundledFakeAdapter, setTestEnv } from "./daemon-fixture.js";
import { host, setupSessions } from "./session-fixture.js";

test("both rescan RPCs refresh PATH for a resident official adapter", { skip: process.platform !== "darwin" }, async t => {
  const fixture = await setupSessions(t);
  const { adapter, chase, root, core, runtime } = fixture;
  const home = join(root, "Tools Home"), oldPath = process.env.PATH ?? "";
  setTestEnv(t, "HOME", home);
  setTestEnv(t, "SHELL", "/bin/bash");
  setTestEnv(t, "PATH", oldPath);
  const trace = join(root, "worker-pids");
  const bundle = await bundledFakeAdapter(root, `
    const { appendFile } = await import("node:fs/promises");
    const { findPathExecutables } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))});
    adapter.discover = async () => {
      await appendFile(${JSON.stringify(trace)}, process.pid + "\\n");
      const tools = await findPathExecutables(["hikoo-rescan-fixture"]);
      return Promise.all(tools.map(tool => adapter.probe(tool)));
    };
  `);
  const manifest = runtime.registerManifest(JSON.parse(await readFile(join(bundle, "plugin.json"), "utf8")), bundle);
  const remote = await remoteAdapter(runtime, manifest.id);
  chase.registerAdapter(remote, { replace: true });
  const discovery = await createChasePlugin(new ChaseRuntime({ adapters: [remote], refreshDiscoveryPath: ensureMacLoginShellPath }))
    .activate({ host: { emitEvent() {} } } as unknown as PluginContext);
  t.after(() => discovery.dispose?.());
  assert.deepEqual(await remote.discover(), []);
  const versionPaths = ["v22.11.0", "v23.0.0"].map(version => join(home, ".nvm", "versions", "node", version, "bin"));
  for (const [idx, run] of [
    () => core<{ discovered: Array<{ entryPath: string }> }>("harnesses.discover", { targetId: adapter.targetId }).then(result => result.discovered),
    () => discovery.methods!["harness.discover"]({ targetId: adapter.targetId }, host) as Promise<Array<{ entryPath: string }>>,
  ].entries()) {
    const bin = versionPaths[idx];
    await mkdir(bin, { recursive: true });
    const path = join(bin, "hikoo-rescan-fixture");
    await writeFile(path, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    assert.ok(!process.env.PATH?.split(delimiter).includes(bin));
    const resolved = await realpath(path);
    assert.ok((await run()).some(item => item.entryPath === resolved));
  }
  const pids = (await readFile(trace, "utf8")).trim().split("\n").map(Number);
  assert.equal(pids.length, 3);
  assert.equal(new Set(pids).size, 1);
  assert.notEqual(pids[0], process.pid);
});

test("macOS .app CLI discovery reports the same resolved executable path as preview", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const appRel = "DemoCli.app";
  const binRel = "Contents/MacOS/demo-cli";
  const { adapter, root, entryPath, runtime } = await setupSessions(t, undefined, [appRel, binRel]);
  const bundlePath = join(root, appRel);
  await writeFile(entryPath, "#!/bin/sh\nexit 0\n");
  await chmod(entryPath, 0o755);

  adapter.discover = async () => [{
    targetId: adapter.targetId,
    displayName: adapter.displayName,
    kind: adapter.kind,
    entryPath: bundlePath,
    version: "1.0.0",
    available: true,
  }];

  const call = <T>(method: string, params: Record<string, unknown>) =>
    runtime.call<T>("vortex.core", method, params, host);

  await call("harnesses.remove", { id: "local" }).catch(() => undefined);

  const discoveredRes = await call<{ discovered: Array<{ entryPath: string; resolvedEntry: string; registeredId: string | null }> }>(
    "harnesses.discover",
    { targetId: adapter.targetId },
  );
  const expectedResolved = await realpath(entryPath);
  assert.equal(discoveredRes.discovered.length, 1);
  assert.equal(discoveredRes.discovered[0]?.entryPath, bundlePath);
  assert.equal(discoveredRes.discovered[0]?.resolvedEntry, expectedResolved);
  assert.equal(discoveredRes.discovered[0]?.registeredId, null);

  const saved = await call<{ id: string; granted: boolean; resolvedEntry: string }>("harnesses.save", {
    targetId: adapter.targetId,
    entryPath: bundlePath,
    label: "Demo CLI",
    create: true,
    shareNativeAssets: false,
    confirm: true,
    expectedResolvedEntry: expectedResolved,
  });
  assert.deepEqual([saved.granted, saved.resolvedEntry], [true, expectedResolved]);
  const preview = await call<{ target: { resolvedEntry: string } }>("harness.preview", { harnessId: saved.id });
  assert.equal(preview.target.resolvedEntry, discoveredRes.discovered[0]?.resolvedEntry);

  const rediscovered = await call<{ discovered: Array<{ registeredId: string | null; resolvedEntry: string }> }>(
    "harnesses.discover",
    { targetId: adapter.targetId },
  );
  assert.equal(rediscovered.discovered[0]?.registeredId, saved.id);
  assert.equal(rediscovered.discovered[0]?.resolvedEntry, expectedResolved);
});
