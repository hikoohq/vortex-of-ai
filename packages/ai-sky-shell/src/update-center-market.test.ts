import * as assert from "node:assert/strict";
import { test } from "node:test";
import { MARKET_CAPABILITY, type PluginStatus, type RpcCallContext, type UpdateCenterMarketSnapshot } from "@hikoo-core/ai-law-contracts";
import { UpdateCenterMarketService } from "./update-center-market.js";

const provider: PluginStatus = {
  id: "fixture.market", name: "Marketplace", version: "2.0.0", state: "registered", kind: "composite",
  capabilities: [{ name: MARKET_CAPABILITY, version: 1 }], privileges: ["market"],
};

function adopted(name: string) {
  const marketId = "skills/" + name;
  const localId = name + "-local";
  const update = { id: marketId, version: "2.0.0", commit: "b".repeat(40) };
  const base = { id: marketId, version: "1.0.0", commit: "a".repeat(40) };
  const type = "skill";
  const identity = { type, localId, marketId };
  return {
    identity,
    copy: { type, localId, base, update },
    input: { ...identity, version: update.version, commit: update.commit },
    request: { ...update, options: { localIds: { [marketId]: localId } } },
    preview: { ready: true, previewId: "preview-" + name, packages: [{}],
      upgrades: [{ packageId: marketId, localId, status: "fast-forward", fields: [{ kind: "upstream" }] }] },
  };
}

function fixture(
  handle: (method: string, params: Record<string, unknown>) => unknown,
  plugins = [{ ...provider, id: "fixture.unprivileged", privileges: [] }, provider],
) {
  const calls: Array<{ id: string; method: string; params: Record<string, unknown>; context: RpcCallContext }> = [];
  const changed: UpdateCenterMarketSnapshot[] = [];
  const service = new UpdateCenterMarketService({
    throne: {
      listPlugins: () => plugins,
      async call(id, method, params, context) {
        calls.push({ id, method, params, context });
        return handle(method, params);
      },
    },
    onChange: snapshot => changed.push(snapshot),
  });
  return { service, calls, changed };
}

test("uses the privileged market provider and pins the chosen adopted copy on a fresh preview", async () => {
  const item = adopted("safe");
  let installed = false;
  let previews = 0;
  const { service, calls, changed } = fixture(method => {
    if (method === "market.adopted.list") return { copies: [installed ? { ...item.copy, update: undefined } : item.copy] };
    if (method === "market.preview") return { ...item.preview, previewId: "preview-" + ++previews };
    if (method === "market.install") {
      installed = true;
      return { ok: true };
    }
  });

  assert.equal((await service.refresh()).items[0].batchEligible, true);
  assert.equal((await service.refresh({ refreshCatalog: true })).items[0].previewId, "preview-2");
  assert.deepEqual(await service.updateOne(item.input), { ...item.identity, ok: true, version: item.input.version });
  assert.deepEqual(calls.map(call => [call.method, call.params]), [
    ["market.adopted.list", { refresh: false }], ["market.preview", item.request],
    ["market.adopted.list", { refresh: true }], ["market.preview", item.request],
    ["market.adopted.list", { refresh: false }], ["market.preview", item.request],
    ["market.install", { ...item.request, previewId: "preview-3" }], ["market.adopted.list", { refresh: false }],
  ]);
  for (const call of calls) {
    assert.equal(call.id, provider.id);
    assert.deepEqual(call.context, { callerId: "host", callerKind: "host", windowKind: "host" });
  }
  assert.deepEqual(service.getSnapshot().items, []);
  assert.deepEqual(changed.at(-1), service.getSnapshot());
});

test("an edit made after the status check makes a single update manual, with no install", async () => {
  const item = adopted("edited");
  let pin = item.copy.update;
  const { service, calls } = fixture(method => method === "market.adopted.list"
    ? { copies: [{ ...item.copy, update: pin }] } : item.preview);
  assert.equal((await service.refresh()).items[0].batchEligible, true);
  item.preview.upgrades[0].status = "three-way";
  assert.deepEqual(await service.updateOne(item.input), { ...item.identity, ok: false, requiresManual: true, reason: "modified" });
  assert.equal(service.getSnapshot().items[0].modified, true);
  pin = { ...pin, commit: "c".repeat(40) };
  assert.equal((await service.updateOne(item.input)).reason, "not-ready");
  assert.equal(calls.some(call => call.method === "market.install"), false);
});

function barrier() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

test("batch installs are serial, skip manual items, and keep going after a stale-preview failure", async () => {
  const first = adopted("first");
  const edited = adopted("edited");
  const rebind = adopted("rebind");
  const offline = adopted("offline");
  const last = adopted("last");
  edited.preview.upgrades[0].fields = [{ kind: "historical-drift" }];
  const items = [first, edited, rebind, offline, last];
  const installed = new Set<string>();
  const started = barrier();
  const complete = barrier();
  let failFirst = true;
  const { service, calls } = fixture(async (method, params) => {
    if (method === "market.adopted.list") return { copies: items.filter(item => !installed.has(item.identity.marketId))
      .map(item => ({ ...item.copy, needsRebind: item === rebind })) };
    const item = items.find(row => row.identity.marketId === params.id)!;
    if (method === "market.preview") {
      if (item === offline) throw new Error("Preview unavailable");
      return item.preview;
    }
    if (item === first && failFirst) {
      started.release();
      await complete.pending;
      failFirst = false;
      return { ok: false, error: { code: "PREVIEW_CHANGED", message: "Preview expired" } };
    }
    installed.add(item.identity.marketId);
    return { ok: true };
  });

  const installs = () => calls.filter(call => call.method === "market.install").map(call => call.params.id);
  const batch = service.updateAllSafe();
  await started.pending;
  const queued = service.updateOne(last.input);
  assert.deepEqual(installs(), [first.identity.marketId]);
  complete.release();
  const row = ({ identity: { localId, marketId } }: ReturnType<typeof adopted>) => ({ localId, marketId });
  assert.deepEqual(await batch, {
    updated: [{ ...row(last), version: last.input.version }], skippedModified: [row(edited)],
    skippedManual: [{ ...row(rebind), reason: "needs-rebind" }, { ...row(offline), reason: "preview-failed" }],
    failed: [{ ...row(first), errorCode: "PREVIEW_CHANGED", message: "Preview expired" }],
  });
  assert.equal((await queued).reason, "not-ready");
  assert.deepEqual(installs(), [first.identity.marketId, last.identity.marketId]);
  assert.equal((await service.updateOne(first.input)).ok, true);
  assert.deepEqual(installs(), [first.identity.marketId, last.identity.marketId, first.identity.marketId]);
});

test("catalog absence and RPC errors are isolated and refresh can recover", async () => {
  const unavailable = { items: [], catalogUnavailable: true };
  assert.deepEqual(await new UpdateCenterMarketService({}).refresh(), unavailable);
  const absent = fixture(() => undefined, []);
  assert.deepEqual(await absent.service.refresh(), unavailable);
  assert.deepEqual(absent.calls, []);

  let failure = true;
  let catalogUnavailable = true;
  const { service } = fixture(() => {
    if (failure) throw new Error("Market connection lost");
    return { copies: [], catalogUnavailable };
  });
  assert.deepEqual(await service.refresh({ refreshCatalog: true }), unavailable);
  failure = false;
  assert.deepEqual(await service.refresh({ refreshCatalog: true }), unavailable);
  catalogUnavailable = false;
  const snapshot = await service.refresh();
  assert.deepEqual(snapshot.items, []);
  assert.equal(snapshot.catalogUnavailable, undefined);
  assert.ok(snapshot.checkedAt);
});
