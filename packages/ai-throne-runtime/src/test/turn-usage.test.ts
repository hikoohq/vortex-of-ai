import * as assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAdapter, HarnessTurnEvent, HarnessUsageReadResult,
  RuntimeTurnUsageRecord, RuntimeUsageSummary } from "@hikoo-core/ai-law-contracts";
import { normalizeTurnUsage, TurnUsageStore } from "../turn-usage-store.js";
import { host, owner, setupSessions } from "./session-fixture.js";

test("turn counts normalize both input conventions and preserve missing measurements", () => {
  const base = { source: "fixture", outputTokens: 8, reasoningOutputTokens: 3, cachedInputTokens: 60, cacheWriteInputTokens: 4 };
  for (const [inputTokens, totalTokens] of [[20, 92], [84, 92], [20, undefined]]) {
    const usage = normalizeTurnUsage({ ...base, inputTokens, totalTokens })!;
    assert.deepEqual([usage.inputTokens, usage.freshInputTokens, usage.outputTokens, usage.visibleOutputTokens], [84, 20, 8, 5]);
  }
  assert.equal(normalizeTurnUsage({ source: "fixture", inputTokens: 20 }), undefined);
  assert.equal(normalizeTurnUsage({ source: "fixture", inputTokens: 20, outputTokens: 0 })?.cacheReadTokens, undefined);
});

test("handoff, send and async replies persist once; group scope and offline lookup use the saved record", async (t) => {
  const gateway = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" } as const;
  const f = await setupSessions(t, { pluginId: gateway.callerId });
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter);
  const turnUsage = { source: "fixture", inputTokens: 10, outputTokens: 3, cachedInputTokens: 0 };
  let emit: ((event: HarnessTurnEvent) => void) | undefined;
  f.adapter.openSession = async options => {
    const session = await open(options);
    emit = undefined;
    return { ...session, onEvent(listener) { emit = listener; return session.onEvent(listener); },
      async send(text, args) {
        const result = { ...await session.send(text), turnUsage, messageId: args?.messageId ?? "initial", observedModel: "served",
          ...(text === "private" && { error: "Handoff failed" }) };
        emit?.({ type: "turn-completed", result: { ...result, turnUsage: { ...turnUsage, outputTokens: undefined } } });
        return result;
      } };
  };
  const scope = { workspaceId: "project", memberId: "lead" };
  type Opened = { id: string; recordId: string; nativeSessionId: string };
  const previous = await f.call<Opened>("sessions.openMember", scope);
  await f.call("harness.closeSession", { sessionId: previous.id });
  const current = await f.call<Opened>("sessions.openMember", { ...scope, handoff: { previousRecordId: previous.recordId, prompt: "seed" } });
  await f.call("harness.send", { sessionId: current.id, text: "next", messageId: "next" });
  const reply = { type: "async-reply", replyId: "reply", text: "async", turnUsage } as const;
  emit?.(reply);
  emit?.(reply);
  await f.resources.turnUsage.dispose();
  await assert.rejects(f.call("sessions.open", { harness: "local", cwd: f.root, handoff: { prompt: "private" } }), /Handoff failed/);
  const now = Date.now();
  await f.resources.turnUsage.record({ attribution: { ...scope, targetId: f.adapter.targetId, recordId: "account", routeMode: "account" },
    startedAtMs: now, endedAtMs: now, messageId: "account", model: "served",
    usage: { ...turnUsage, estimatedCost: { amount: 1, currency: "USD", source: "fixture", responseIds: [] } } });

  await assert.rejects(f.core("usage.runtime.summary", {}, owner), { code: "FORBIDDEN" });
  await assert.rejects(f.core("usage.runtime.summary", { workspaceId: scope.workspaceId }, gateway), { code: "FORBIDDEN" });
  await assert.rejects(f.core("usage.runtime.entries", {}, owner), { code: "FORBIDDEN" });
  await assert.rejects(f.core("usage.runtime.entries", {}, { ...gateway, callerKind: "ui" }), { code: "FORBIDDEN" });
  const summary = await f.core<RuntimeUsageSummary>("usage.runtime.summary", { workspaceId: scope.workspaceId }, owner);
  assert.deepEqual([summary.totals.totalTokens, summary.totals.estimatedCostUsd, summary.rows[0]?.priceSource], [52, null, "mixed"]);
  assert.equal(summary.rows[0]?.memberId, "lead");
  const entries = await f.core<Array<Omit<RuntimeTurnUsageRecord, "estimatedCostUsd"> & {
    estimatedCostUsd?: number | null; billing?: "subscription";
  }>>("usage.runtime.entries", {}, gateway);
  const reopened = new TurnUsageStore(f.privateRoot);
  await reopened.recover();
  assert.equal(entries.length, 5);
  const account = entries.find(entry => entry.routeMode === "account");
  assert.deepEqual([account?.billing, account?.estimatedCostUsd], ["subscription", null]);
  assert.deepEqual(reopened.entries().map(r => r.id), entries.map(r => r.id));
  assert.equal((await stat(join(f.privateRoot, "turn-usage.jsonl"))).mode & 0o777, 0o600);

  const file = join(f.root, current.nativeSessionId + ".jsonl");
  Object.assign(f.adapter, { readUsage: (async () => ({
    targetId: f.adapter.targetId, presentFiles: [file],
    scannedFiles: [{ path: file, mtimeMs: 1, size: 1, records: [{ id: "response", ts: new Date().toISOString() }] }],
  })) satisfies HarnessAdapter["readUsage"] });
  const [result] = await f.call<HarnessUsageReadResult[]>("harness.readUsage", {}, host);
  const record = result.scannedFiles[0].records[0];
  assert.deepEqual([record.workspaceId, record.memberId, record.nativeSessionId, record.gatewayRouted],
    ["project", "lead", current.nativeSessionId, false]);
});
