import * as assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { OfficialPrivilege } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { sandbox, writePluginFixture } from "./daemon-fixture.js";
import { setupSessions } from "./session-fixture.js";

test("official plugin windows read and refresh gateway quota through Core only", async t => {
  const f = await sandbox(t);
  const gateway = "hikoo.gate-of-ai", method = "gateways.quota.get";
  const path = "hikoo.path-of-ai", written = "hikoo.as-ai-has-written";
  const version = "1.0.0", target = "any", checkedAt = new Date().toISOString();
  const resetsAt = new Date(Date.now() + 60_000).toISOString();
  const directory = (id: string) => join(f.home, "plugins", id, version, target);
  for (const [id, privilege] of [[path, "identity-auth"], [written, "groups"]] as [string, OfficialPrivilege][]) {
    await writePluginFixture(directory(id), { id, privileges: [privilege], ui: { entry: "ui/index.html" } }, "() => ({})");
  }
  await writePluginFixture(directory(gateway), { id: gateway, privileges: ["gateway"],
    capabilities: [{ name: "gateway", version: 1, methods: [method] }] }, `async ctx => {
    const { createRpcMethods } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core/plugin"))});
    return { methods: createRpcMethods(ctx, { "${method}": { access: "trusted", handler: ({ ids, refresh, auto }, caller) => {
      if (caller.callerKind !== "plugin" || caller.callerId !== "vortex.core") throw Error("Expected Core");
      if (auto && (refresh !== true || ids?.length !== 1 || ids[0] !== "provider")) throw Error("Expected targeted auto refresh");
      return { snapshots: !ids || ids.includes("provider") ? [{
        gatewayId: "provider", checkedAt: "${checkedAt}", source: "adapter-query",
        state: refresh ? "rate_limited" : "ok", remaining: auto ? 2 : refresh ? 1 : 5, unit: "credits",
        ...(refresh && { resetsAt: "${resetsAt}" }),
      }] : [] };
    } } }) };
  }`);
  await writeFile(join(f.home, "registry.json"), JSON.stringify(Object.fromEntries([path, written, gateway].map(id => [id, {
    activeVersion: version, activeTarget: target, versions: [{ version, target, sha256: "0".repeat(64) }],
  }]))));
  await writeResource(f.home, "gateway", "provider", { protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/v1", authMode: "none" });
  await f.start();
  const shell = await f.connect("shell"), control = await f.connect("control");
  const ui = (callerId: string) => ({ callerId, callerKind: "ui" as const, windowKind: "embedded" as const, expectedPluginVersion: version });
  const call = (name: string, input: Record<string, unknown>, id = path) => shell.call("vortex.core", name, input, ui(id));
  const scope = { scope: "gateway" }, ref = { ...scope, scopeId: "provider" };
  const snapshot = { ...ref, checkedAt, source: "adapter-query", state: "ok", remaining: 5, unit: "credits" };

  assert.deepEqual(await call("quota.list", scope), { items: [snapshot] });
  assert.deepEqual(await call("quota.get", ref, written), { snapshot });
  assert.deepEqual(await call("quota.refresh", ref, written), {
    snapshot: { ...snapshot, state: "low", remaining: 1, resetsAt, rateLimited: true },
  });
  assert.deepEqual(await call("quota.refresh", { ...ref, auto: true }, written), {
    snapshot: { ...snapshot, state: "low", remaining: 2, resetsAt, rateLimited: true },
  });
  assert.deepEqual(await call("quota.list", {}), { items: [] });
  await assert.rejects(shell.call(gateway, method, { refresh: true }, ui(path)), { code: "FORBIDDEN" });
  await control.request("plugins.setEnabled", { id: gateway, enabled: false });
  assert.deepEqual(await call("quota.list", scope), { items: [] });
  assert.deepEqual(await call("quota.get", ref), { snapshot: null });
  assert.deepEqual(await call("quota.refresh", ref), { snapshot: null });
});

test("gateway quota reads and polls take zero plugin leases with no managed gateways", async t => {
  const pluginId = "hikoo.gate-of-ai";
  const { home, runtime, resources, core } = await setupSessions(t, { pluginId });
  const lease = t.mock.method(runtime, "lease");
  const input = { scope: "gateway" };
  const check = async () => {
    assert.deepEqual(await core("quota.list", input), { items: [] });
    assert.deepEqual(await core("quota.refresh", { ...input, scopeId: "external", auto: true }), { snapshot: null });
    await resources["pollQuota"]();
    assert.equal(lease.mock.calls.filter(call => call.arguments[0] === pluginId).length, 0);
  };
  await check();
  await writeResource(home, "gateway", "external", { entryKind: "external", protocol: "openai-chat", endpoint: "https://fixture.invalid/v1" });
  await check();
});
