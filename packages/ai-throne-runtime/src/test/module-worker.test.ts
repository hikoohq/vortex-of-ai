import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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

test("a CLI stop failure before the worker replies reaches dispose without an unhandled rejection", async () => {
  const processPlugin = new URL("../process-plugin.js", import.meta.url).href;
  const sandbox = new URL("../community-sandbox.js", import.meta.url).href;
  await promisify(execFile)(process.execPath, ["--unhandled-rejections=strict", "--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import { realpath } from "node:fs/promises";
    import { PassThrough } from "node:stream";
    import { mock } from "node:test";
    const coreUrl = ${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core"))};
    const sandboxUrl = ${JSON.stringify(sandbox)};
    const core = await import(coreUrl);
    const worker = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const peer = new core.JsonRpcPeer(new core.LineTransport({ input: worker.stdin, output: worker.stdout }));
    peer.onRequest("plugin.activate", () => ({ methods: [] }));
    peer.onRequest("plugin.dispose", () => new Promise(resolve => setImmediate(resolve)));
    const { promise: started, resolve: cliStarted } = Promise.withResolvers();
    const stopOwned = mock.fn(async () => true);
    mock.module(coreUrl, { namedExports: { ...core, spawnOwned: async () => worker, stopOwned,
      runProcess: (_command, _args, { signal }) => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({ terminationConfirmed: false, error: "Process aborted." }), { once: true });
        cliStarted();
      }),
    } });
    const command = async () => ({ command: process.execPath, args: [] });
    mock.module(sandboxUrl, { namedExports: { ...await import(sandboxUrl), communityWorker: command, communityCli: command } });

    const { spawnProcessPlugin } = await import(${JSON.stringify(processPlugin)});
    const cli = await realpath(process.execPath), root = process.cwd();
    const instance = await spawnProcessPlugin({
      manifest: { id: "community.fixture", version: "1.0.0", kind: "harness-adapter", entry: { module: "fixture.mjs" } },
      baseDir: root, community: { cli, read: [], write: [], egressHosts: [], alive: () => true },
      context: { dataDir: root, cacheDir: root, host: { listCapabilities: () => [], onEvent: () => () => {} } },
    });
    void peer.call("host.execApprovedCli", { file: cli, args: [] }).catch(() => undefined);
    await started;
    await assert.rejects(instance.dispose(), { code: "UNAVAILABLE", message: "Community CLI process tree did not stop." });
    assert.equal(stopOwned.mock.callCount(), 1);
    peer.close();
  `], { timeout: 5_000 });
});
