import * as assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginContext, type PluginManifest, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { readJsonValidated, hikooIdSchema, writeJsonValidated, z } from "./index.js";
import { definePlugin, rpcMethod } from "./plugin-service.js";
const manifest: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: "hikoo.test-plugin", name: "Test Plugin", version: "0.1.0", kind: "capability",
};

function makeContext() {
  const emitted: Array<{ topic: string; payload: unknown }> = [];
  const listeners = new EventEmitter();
  const context: PluginContext = {
    pluginId: manifest.id, dataDir: tmpdir(), configDir: tmpdir(), cacheDir: tmpdir(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    host: {
      callCapability: async () => undefined as never,
      listCapabilities: () => [],
      listCapabilityProviders: () => [],
      emitEvent(topic, payload) {
        emitted.push({ topic, payload });
        listeners.emit(topic, payload);
      },
      onEvent(topic, fn) {
        listeners.on(topic, fn);
        return () => { listeners.off(topic, fn); };
      },
    },
  };
  return { context, emitted, listeners };
}

test("definePlugin enforces RPC access and serializes writes through disposal", async () => {
  const { context, emitted, listeners } = makeContext(), order: string[] = [], received: unknown[] = [];
  const fromCore = { kind: "plugin", allowPlugins: ["vortex.core"] } as const;
  const plugin = definePlugin(manifest, (_ctx, kit) => {
    kit.events.onTopic("harness.session.event", p => received.push(["global", p]));
    kit.events.onOwn("changed", p => received.push(["own", p]));
    kit.onDispose(() => { order.push("dispose-1"); });
    kit.onDispose(() => { order.push("dispose-2"); });
    return { methods: kit.rpc({
      hostOnly: rpcMethod({ access: "host", handler: () => "ok" }),
      ownUi: rpcMethod({ access: "ownUi", input: z.object({ id: hikooIdSchema }), handler: ({ id }) => id }),
      trusted: rpcMethod({ access: "trusted", handler: () => "trusted" }),
      coreOnly: rpcMethod({ access: fromCore, handler: () => "core" }),
      coreOrOwnUi: rpcMethod({ access: { ...fromCore, allowOwnUi: true }, handler: () => "core-or-ui" }),
      publicRead: rpcMethod({ access: "public", handler: () => "public" }),
      memberOnly: rpcMethod({ access: "member", handler: () => "member" }),
      write: rpcMethod({ access: "host", input: z.object({ label: z.string() }), serialize: true, handler: async ({ label }) => {
        order.push("start:" + label);
        await delay(15);
        order.push("end:" + label);
        kit.events.emit("changed", { label });
        return label;
      } }),
    }), dispose: () => { order.push("dispose-instance"); } };
  });
  const instance = await plugin.activate(context);
  const caller = (callerKind: RpcCallContext["callerKind"], callerId = manifest.id): RpcCallContext => ({ callerKind, callerId });
  const host = caller("host"), ownUi = caller("ui"), otherUi = caller("ui", "hikoo.other");
  const core = caller("plugin", "vortex.core"), otherPlugin = caller("plugin", "hikoo.other"), cli = caller("cli");
  const member = (ownerPluginId: string): RpcCallContext => ({ ...caller("member", "m1"),
    member: { workspaceId: "w1", memberId: "m1", recordId: "r1", ownerPluginId } });
  const invoke = async (method: string, ctx: RpcCallContext, params = {}) => instance.methods![method](params, ctx);
  for (const [method, ctx, expected] of [
    ["hostOnly", host, "ok"], ["trusted", otherPlugin, "trusted"], ["coreOnly", core, "core"],
    ["coreOrOwnUi", core, "core-or-ui"], ["coreOrOwnUi", ownUi, "core-or-ui"],
    ["publicRead", cli, "public"], ["memberOnly", member(manifest.id), "member"],
  ] as const) assert.equal(await invoke(method, ctx), expected);
  for (const [method, ctx] of [
    ["hostOnly", ownUi], ["ownUi", otherUi], ["trusted", cli], ["coreOnly", ownUi], ["coreOnly", otherPlugin],
    ["coreOrOwnUi", otherUi], ["coreOrOwnUi", otherPlugin], ["memberOnly", host], ["memberOnly", member("hikoo.other")],
  ] as const) await assert.rejects(invoke(method, ctx, { id: "CON" }), { code: "FORBIDDEN" });
  await assert.rejects(invoke("ownUi", ownUi, { id: "con" }), { code: "INVALID_ARGUMENT" });
  assert.equal(await invoke("ownUi", ownUi, { id: "valid-id-1" }), "valid-id-1");
  await Promise.all(["a", "b"].map(label => invoke("write", caller("host", "daemon"), { label })));
  assert.ok(order.indexOf("end:a") < order.indexOf("start:b"));

  context.host.emitEvent("harness.session.event", { id: 1 });
  assert.equal(emitted[0]?.topic, `${manifest.id}.changed`);
  assert.equal(received.length, 3);

  await instance.dispose?.();
  assert.deepEqual(order.slice(-3), ["dispose-instance", "dispose-2", "dispose-1"]);
  assert.deepEqual(listeners.eventNames(), []);
});

test("readJsonValidated and writeJsonValidated handle round-trip, fallback, and invalid JSON", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tide-core-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const schema = z.object({ id: hikooIdSchema, count: z.number().int() });
  const file = join(dir, "item.json"), fallback = { id: "a", count: 0 }, item = { id: "item-1", count: 3 };
  assert.equal(await readJsonValidated(file, schema), undefined);
  assert.deepEqual(await readJsonValidated(file, schema, fallback), fallback);
  assert.deepEqual(await writeJsonValidated(file, schema, item), item);
  assert.deepEqual(await readJsonValidated(file, schema), item);
  await writeFile(file, "{bad json", "utf8");
  await assert.rejects(readJsonValidated(file, schema), { code: "INVALID_ARGUMENT" });
});
