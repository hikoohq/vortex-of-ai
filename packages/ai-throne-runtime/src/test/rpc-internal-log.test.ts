import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { invalidArgument, type PluginModule } from "@hikoo-core/ai-law-contracts";
import { servicePaths } from "../local-security.js";
import { configureProcessLogFile, setProcessLogBatching } from "../plugin-logger.js";
import { ThroneRuntime } from "../runtime.js";
import { sandbox, writePluginFixture } from "./daemon-fixture.js";

test("RPC INTERNAL preserves the original daemon, host bridge and worker errors in daemon.log", { timeout: 12_000 }, async t => {
  const f = await sandbox(t);
  const ownId = "fixture.rpc-direct", capability = "fixture.rpc-log", workerId = "fixture.rpc-worker";
  const targetMethod = "fixture.fail";
  const workerDir = join(f.root, "worker");
  const manifest = await writePluginFixture(workerDir, { id: workerId }, `({ host }) => ({
    methods: {
      crash: async function crashInWorker() {
        throw new Error("Worker fixture failed; authorization=Bearer secret-worker-value",
          { cause: Object.assign(new Error("Worker cause"), { code: "FIXTURE_WORKER_IO" }) });
      },
      bridge: () => host.callCapability(${JSON.stringify(capability)}, ${JSON.stringify(targetMethod)}, { note: "private-bridge-input" },
        { pluginId: ${JSON.stringify(ownId)} }),
    }
  })`);
  const register = ThroneRuntime.prototype.registerModule;
  t.mock.method(ThroneRuntime.prototype, "registerModule", function (this: ThroneRuntime, plugin: PluginModule) {
    if (plugin.manifest.id === "vortex.core") register.call(this, {
      manifest: { ...manifest, id: ownId, capabilities: [{ name: capability, version: 1 }] },
      activate: () => ({ methods: {
        [targetMethod]: function crashInHost() {
          throw Object.assign(new Error("Host fixture failed; api_key=secret-host-value"), { code: "FIXTURE_HOST_IO" });
        },
        invalid: () => { throw invalidArgument("Fixture business error."); },
      } }),
    });
    return register.call(this, plugin);
  });
  const { privateRoot } = await servicePaths(f.home);
  const readLog = () => readFile(join(privateRoot, "logs", "daemon.log"), "utf8");
  const rpcErrors = (log: string) => log.split("\n").filter(line => line.includes("RPC internal error"));
  const previousStderr = process.stderr.write, previousConsole = console;
  process.stderr.write = () => true;
  configureProcessLogFile(privateRoot);
  setProcessLogBatching(true);
  try {
    await (await f.start({ adapterPackages: [workerDir] })).ready;
    const client = await f.connect("control");
    const internal = { code: "INTERNAL", message: "Internal error." };
    await assert.rejects(client.call(ownId, targetMethod, { text: "private-request-input" }), internal);
    const direct = await readLog();
    assert.match(direct, /RPC internal error.*rpcCode: 'INTERNAL'/);
    assert.match(direct, /FIXTURE_HOST_IO.*Host fixture failed.*at .*crashInHost/);
    assert.match(direct, /method: 'plugins.call'.*targetMethod: 'fixture.fail'.*callerRole: 'control'/);
    assert.equal(rpcErrors(direct).length, 1);

    await assert.rejects(client.call(workerId, "bridge", {}), internal);
    const bridge = rpcErrors(await readLog());
    assert.equal(bridge.length, 2);
    assert.match(bridge[1], /method: 'host.callCapability'.*targetPlugin: 'fixture.rpc-direct'.*targetCapability: 'fixture.rpc-log'.*at .*crashInHost/);

    await assert.rejects(client.call(workerId, "crash", {}), internal);
    let log = await readLog();
    for (let i = 0; i < 50 && !log.includes("Worker fixture failed"); i++) {
      await delay(10);
      log = await readLog();
    }
    const errors = rpcErrors(log);
    assert.equal(errors.length, 3);
    assert.match(errors[2], /FIXTURE_WORKER_IO.*Worker fixture failed.*at .*crashInWorker.*Worker cause/);
    assert.match(errors[2], /method: .*plugin.call.*targetPlugin: .*fixture.rpc-worker/);
    assert.doesNotMatch(log, /secret-host-value|secret-worker-value|private-request-input|private-bridge-input/);

    await assert.rejects(client.call(ownId, "invalid", {}), { code: "INVALID_ARGUMENT" });
    assert.doesNotMatch(await readLog(), /Fixture business error/);
  } finally {
    setProcessLogBatching(false);
    process.stderr.write = previousStderr;
    globalThis.console = previousConsole;
  }
});
