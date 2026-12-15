import * as assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { detailErrorRef, findErrorEntry, isVortexError, type JsonRpcErrorObject } from "@hikoo-core/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@hikoo-core/ai-tide-core";
import { temporaryDirectory } from "./daemon-fixture.js";

test("the bundled module worker sends a reference registered by its plugin on the first RPC hop", async t => {
  const root = await temporaryDirectory(t, "worker-error-ref-");
  const code = "FIXTURE_WORKER_REF", ref = "XY-7654";
  const pluginId = "fixture.worker-ref", version = "1.0.0", method = "fixture.fail";
  const contracts = import.meta.resolve("@hikoo-core/ai-law-contracts");
  await writeFile(join(root, "plugin.mjs"), `
    import { registerErrorRefs, failedPrecondition } from ${JSON.stringify(contracts)};
    registerErrorRefs([${JSON.stringify({ code, ref, categories: ["FAILED_PRECONDITION"], retryable: false })}]);
    export default {
      manifest: ${JSON.stringify({ id: pluginId, version })},
      activate: () => ({ methods: {
        [${JSON.stringify(method)}]: () => { throw failedPrecondition("Fixture failure.", { code: ${JSON.stringify(code)} }); },
      } }),
    };
  `);

  const worker = fileURLToPath(new URL("../module-worker.mjs", import.meta.url));
  const child = await spawnOwned(process.execPath, [worker], { cwd: root, stdio: ["pipe", "pipe", "inherit"] });
  try {
    assert.ok(child.stdin && child.stdout);
    const transport = new LineTransport({ input: child.stdout, output: child.stdin });
    let wire: JsonRpcErrorObject | undefined;
    transport.onMessage(message => { wire = (message as { error?: JsonRpcErrorObject }).error; });
    const peer = new JsonRpcPeer(transport, { defaultTimeoutMs: 5_000 });
    await peer.call("plugin.activate", { module: "plugin.mjs", pluginId, version, homeDir: root, dataDir: root,
      cacheDir: root, configDir: root, registry: { capabilities: [], providers: {} } });

    await assert.rejects(peer.call("plugin.call", { method, params: {} }), (error: unknown) => {
      assert.equal(typeof wire?.data === "object" && wire.data.ref, ref);
      assert.equal(findErrorEntry(code), undefined);
      assert.ok(isVortexError(error));
      assert.equal(error.code, "FAILED_PRECONDITION");
      assert.deepEqual(error.details, { code, ref });
      assert.equal(detailErrorRef(error), ref);
      return true;
    });
  } finally {
    await stopOwned(child);
  }
});
