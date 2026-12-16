import * as assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type {
  HarnessAdapter,
  HarnessReadUsageOptions,
  HarnessTurnEvent,
  HarnessUsageReadResult,
  RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { remoteAdapter } from "../adapter-client.js";
import type { ThroneRuntime } from "../runtime.js";
import type { GatewayStatusEntry } from "../vault.js";
import { FakeAdapter } from "./fake-adapter.js";
import { writePluginFixture } from "./daemon-fixture.js";
import { setupSessions } from "./session-fixture.js";

const officialGw: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" };
const untrusted: RpcCallContext = { callerKind: "plugin", callerId: "thirdparty.gw" };

test("gateway Vault retains credentials on save and restricts plugin ownership", async (t) => {
  const { core, vault } = await setupSessions(t, { pluginId: officialGw.callerId });
  const gatewayId = "openrouter", initial = { digest: "d1", apiKey: "sk-1" };
  const commit = (params: Record<string, unknown>, caller = officialGw) =>
    core<GatewayStatusEntry>("gateway.commit", { gatewayId, ...params }, caller);
  const read = (diskDigest: string) => core("gateway.readAuthorized", { gatewayId, diskDigest }, officialGw);
  const stored = { gatewayId, confirmedDigest: "d1", apiKeyConfigured: true, subscriptionAuthorized: false };
  const authorized = { authorized: true, apiKeyConfigured: true, apiKey: "sk-1" };
  await assert.rejects(commit(initial, untrusted), { code: "FORBIDDEN" });
  assert.deepEqual(await commit(initial), stored);
  await assert.rejects(core("gateway.readAuthorized", { gatewayId }, untrusted), { code: "FORBIDDEN" });
  assert.deepEqual(await read("d2"), authorized);
  assert.deepEqual(await commit({ digest: "d2" }), { ...stored, confirmedDigest: "d2" });
  assert.deepEqual(await read("d2"), authorized);
  const key = "plugins/" + officialGw.callerId + "/" + gatewayId;
  assert.equal(await core("secrets.readOwn", { key }, officialGw), "sk-1");
  await assert.rejects(core("secrets.readOwn", { key }, untrusted), { code: "FORBIDDEN" });
  await vault.oauthSet("gateway", gatewayId, JSON.stringify({ accessToken: "fixture" }));
  assert.deepEqual(await commit({ digest: "d2" }), { ...stored, confirmedDigest: "d2", subscriptionAuthorized: true });
  await core("gateway.forget", { gatewayId }, officialGw);
  assert.equal(vault.oauthHas("gateway", gatewayId), false);
  assert.deepEqual(await core("gateway.status", { gatewayIds: [gatewayId] }, officialGw),
    [{ gatewayId, confirmedDigest: null, apiKeyConfigured: false, subscriptionAuthorized: false }]);
});

test("remoteAdapter releases lease once on mid-open exit and replays session-closed on late onEvent", async (t) => {
  const release = t.mock.fn();
  let exitDuringOpen = true, onExit: (() => void) | undefined;
  const lease = {
    release,
    onExit(fn: () => void) { onExit = fn; return () => { onExit = undefined; }; },
    async call(method: string) {
      if (method === "adapter.session.open" && exitDuringOpen) onExit?.();
      return { id: "s1", nativeSessionId: null };
    },
  };
  const throne = { lease: async () => lease, onEvent: () => () => {} } as unknown as ThroneRuntime;
  const adapter = await remoteAdapter(throne, "vortex.adapter.fake", new FakeAdapter("unused"));
  const open = () => adapter.openSession({ entryPath: "/cli", cwd: "/tmp", action: "new" });
  await assert.rejects(open(), { code: "UNAVAILABLE" });
  assert.equal(release.mock.callCount(), 1);
  exitDuringOpen = false;
  const session = await open();
  onExit?.();
  assert.equal(release.mock.callCount(), 2);
  const lateEvents: HarnessTurnEvent[] = [];
  session.onEvent((e) => lateEvents.push(e));
  assert.deepEqual(lateEvents, [{ type: "session-closed", reason: "Adapter process exited." }]);
});

test("native prompt intent reaches an RPC-backed adapter session", async t => {
  const { adapter, runtime, chase, call, entryPath, workspace } = await setupSessions(t);
  const id = "vortex.adapter.native-prompt";
  const sent: Array<{ text: string; nativeCommand?: boolean }> = [];
  const open = adapter.openSession.bind(adapter);
  adapter.openSession = async options => {
    const session = await open(options);
    const send = session.send.bind(session);
    session.send = (text, sendOptions) => {
      sent.push({ text, nativeCommand: sendOptions?.nativeCommand });
      return send(text, sendOptions);
    };
    return session;
  };
  runtime.registerModule({
    manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "harness-adapter",
      capabilities: [{ name: "harness.adapter", version: 1, methods: adapterMethods }] },
    activate: context => serveHarnessAdapter(adapter, context),
  });
  const remote = await remoteAdapter(runtime, id);
  chase.registerAdapter(remote, { replace: true });
  const { id: sessionId } = await chase.openSession(remote.targetId, { action: "new", cwd: workspace, entryPath });
  const host = { callerKind: "host", callerId: "host" } as const;
  await call("harness.send", { sessionId, text: "/brief", nativeCommand: true }, host);
  await call("harness.send", { sessionId, text: "Hello" }, host);
  assert.deepEqual(sent, [{ text: "/brief", nativeCommand: true }, { text: "Hello", nativeCommand: undefined }]);
});

test("hot replacement drains the old worker only after its last lease", { timeout: 8_000 }, async (t) => {
  const { root, runtime } = await setupSessions(t), id = officialGw.callerId;
  async function release(version: string) {
    const dir = join(root, version);
    const manifest = await writePluginFixture(dir, { id, version, name: "Gateway", entry: { module: "./index.mjs" }, capabilities: [{ name: "gateway", version: 1, methods: ["ping"] }] },
      `() => ({ methods: { ping: () => ${JSON.stringify(version)} } })`);
    return [manifest, dir] as const;
  }
  runtime.registerManifest(...await release("0.2.2"));
  const lease = await runtime.lease(id), pingOld = () => lease.call<string>("ping", {}, officialGw);
  assert.equal(await pingOld(), "0.2.2");
  const retired = new Promise<void>(done => t.after(runtime.onEvent("throne.plugin.stopped", () => done())));
  await runtime.replace(...await release("0.2.3"), async () => {});
  assert.equal(await runtime.call<string>(id, "ping", {}, officialGw), "0.2.3");
  assert.equal(await pingOld(), "0.2.2");
  lease.release();
  await retired;
  assert.equal(runtime.getPluginManifest(id)?.version, "0.2.3");
});

test("harness.readUsage forwards only through Chase to adapters declaring adapter.usage.read", async (t) => {
  const { runtime, chase, call } = await setupSessions(t), seen: HarnessReadUsageOptions[] = [];
  const register = async (id: string, targetId: string, readUsage?: HarnessAdapter["readUsage"]) => {
    const adapter: HarnessAdapter = Object.assign(new FakeAdapter("/tmp"), { targetId });
    if (readUsage) adapter.readUsage = readUsage;
    const methods = readUsage ? [...adapterMethods, "adapter.usage.read"] : adapterMethods;
    runtime.registerModule({
      manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "harness-adapter",
        capabilities: [{ name: "harness.adapter", version: 1, methods }] },
      activate: (ctx) => serveHarnessAdapter(adapter, ctx),
    });
    const bridged = await remoteAdapter(runtime, id);
    chase.registerAdapter(bridged, { replace: true });
    return bridged;
  };
  const ok: HarnessUsageReadResult = { targetId: "usage-ok", parserVersion: 2, presentFiles: ["/f.json"], scannedFiles: [] };
  const withUsage = await register("vortex.adapter.usage-ok", "usage-ok", async (opts = {}) => { seen.push(opts); return ok; });
  const failing = await register("vortex.adapter.usage-fail", "usage-fail", async () => { throw new Error("boom"); });
  const plain = await register("vortex.adapter.usage-plain", "usage-plain");
  assert.deepEqual([Boolean(withUsage.readUsage), Boolean(failing.readUsage), plain.readUsage], [true, true, undefined]);
  await assert.rejects(runtime.call("vortex.adapter.usage-ok", "adapter.usage.read", {}, officialGw), { code: "FORBIDDEN" });
  await assert.rejects(call("harness.readUsage", {}, untrusted), { code: "FORBIDDEN" });
  const opts = { since: 100, knownFiles: { "/f.json": { mtimeMs: 1, size: 2, parserVersion: 2, records: 0 } } };
  const results = await call<HarnessUsageReadResult[]>("harness.readUsage", opts, { callerKind: "host", callerId: "host" });
  assert.deepEqual(results, [ok]);
  assert.deepEqual(seen, [opts]);
});
