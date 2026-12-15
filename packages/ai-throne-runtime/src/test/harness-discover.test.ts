import * as assert from "node:assert/strict";
import { chmod, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { host, setupSessions } from "./session-fixture.js";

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
