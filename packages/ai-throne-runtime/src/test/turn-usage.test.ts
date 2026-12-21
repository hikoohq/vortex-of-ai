import * as assert from "node:assert/strict";
import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessAdapter, HarnessTurnEvent, HarnessUsageReadResult,
  RuntimeTurnUsageRecord, RuntimeUsageSummary, UnifiedUsageLedgerResult, UnifiedUsageSummary } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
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

  // OpenCode explicit fresh input + separated vs inclusive reasoning; Zcode 2x2 joint total solver.
  const cases = [
    [{ source: "opencode_native_completed_assistant_messages", inputTokens: 12, cachedInputTokens: 6, cacheWriteInputTokens: 3, outputTokens: 6 }, [21, 12, 6, 6]],
    [{ source: "opencode_native_completed_assistant_messages", inputTokens: 12, cachedInputTokens: 6, cacheWriteInputTokens: 3, outputTokens: 6, reasoningOutputTokens: 4, totalTokens: 31 }, [21, 12, 10, 6]],
    [{ source: "opencode_native_completed_assistant_messages", inputTokens: 12, cachedInputTokens: 6, cacheWriteInputTokens: 3, outputTokens: 6, reasoningOutputTokens: 4, totalTokens: 27 }, [21, 12, 6, 2]],
    [{ source: "zcode", inputTokens: 12, cachedInputTokens: 6, cacheWriteInputTokens: 3, outputTokens: 10, reasoningOutputTokens: 6, totalTokens: 28 }, [12, 3, 16, 10]],
    [{ source: "zcode", inputTokens: 12, cachedInputTokens: 3, cacheWriteInputTokens: 1, outputTokens: 10, reasoningOutputTokens: 7, totalTokens: 29 }, [12, 8, 17, 10]],
  ] as const;
  for (const [input, expected] of cases) {
    const out = normalizeTurnUsage(input)!;
    assert.deepEqual([out.inputTokens, out.freshInputTokens, out.outputTokens, out.visibleOutputTokens], [...expected]);
  }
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
  assert.deepEqual([summary.totals.totalTokens, summary.totals.estimatedCostUsd, summary.rows[0]?.priceSource], [52, null, "unpriced"]);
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

test("recovery keeps previously stored subscription estimates on disk", async t => {
  const { privateRoot, adapter } = await setupSessions(t), now = Date.now();
  const store = new TurnUsageStore(privateRoot);
  await store.record({ attribution: { targetId: adapter.targetId, recordId: "record", routeMode: "account", accountId: "account" },
    startedAtMs: now - 1000, endedAtMs: now, messageId: "turn", model: "gpt-5",
    usage: { source: "fixture", inputTokens: 10, outputTokens: 5 } });
  const [recorded] = store.entries();
  const usageFile = join(privateRoot, "turn-usage.jsonl");
  await appendFile(usageFile, JSON.stringify({ ...recorded, id: "previous-subscription", estimatedCostUsd: 0.45 }) + "\n");
  const persisted = await readFile(usageFile);
  await store.recover();
  assert.equal(store.entries().find(row => row.id === "previous-subscription")?.estimatedCostUsd, 0.45);
  assert.deepEqual(await readFile(usageFile), persisted);
});

test("resuming a C1 secretary record saves its binding and keeps new usage in the cumulative total after rotation", async t => {
  const pluginId = "hikoo.gate-of-ai", f = await setupSessions(t, { pluginId });
  f.adapter.capabilities.supportedModelProtocols = ["openai-chat"];
  await writeResource(f.home, "gateway", "provider", { protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/v1", authMode: "none" });
  await writeResource(f.home, "identity", "helper", { harness: "local", gateway: "provider", model: "gpt-5" });
  const issue = t.mock.fn((_: Record<string, unknown>) => ({ leaseId: "fixture",
    endpoint: { protocol: "openai-chat", baseUrl: "http://127.0.0.1:17632/g/provider/v1", apiKey: "fixture" } }));
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: { "gateway.issueEndpoint": issue, "gateway.revokeEndpoint": () => true } }) });
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => {
    const session = await open(options);
    return { ...session, async send(text, args) {
      return { ...await session.send(text, args), turnUsage: { source: "fixture", inputTokens: 100, outputTokens: 10 } };
    } };
  };
  const params = { identity: "helper", cwd: f.root, hostMcp: [{ name: "hikoo-secretary" }] };
  await assert.rejects(f.call("sessions.open", { ...params, secretaryId: "assistant" }, { callerKind: "plugin", callerId: "untrusted" }), { code: "FORBIDDEN" });
  await assert.rejects(f.call("sessions.open", { ...params, secretaryId: "../wrong" }), { code: "INVALID_ARGUMENT" });
  const opened = await f.call<{ id: string; recordId: string }>("sessions.open", params);
  const saved = async () => (await f.records.find(opened.recordId, owner))["x-vortex"] as { secretaryId?: string };
  assert.equal((await saved()).secretaryId, undefined);
  const send = (sessionId: string, messageId: string) => f.call("harness.send", { sessionId, text: messageId, messageId });
  await send(opened.id, "legacy");
  await f.call("harness.closeSession", { sessionId: opened.id });
  const resumed = await f.call<typeof opened>("sessions.resume", { recordId: opened.recordId, secretaryId: "assistant" });
  assert.equal((await saved()).secretaryId, "assistant");
  await send(resumed.id, "after-upgrade");
  await f.call("harness.closeSession", { sessionId: resumed.id });
  await assert.rejects(f.call("sessions.resume", { recordId: opened.recordId, secretaryId: "other" }), { code: "FORBIDDEN" });
  const retained = await f.call<typeof opened>("sessions.resume", { recordId: opened.recordId });
  await send(retained.id, "restored");
  await f.call("harness.closeSession", { sessionId: retained.id });
  const rotated = await f.call<typeof opened>("sessions.open", { ...params, secretaryId: "assistant", predecessorRecordId: opened.recordId });
  await send(rotated.id, "rotated");
  assert.deepEqual(issue.mock.calls.map(({ arguments: [{ secretaryId, recordId }] }) => [secretaryId, recordId]),
    [[undefined, undefined], ["assistant", opened.recordId], ["assistant", opened.recordId], ["assistant", rotated.recordId]]);
  const ledger = await f.core<UnifiedUsageLedgerResult>("usage.unified.ledger", { secretaryId: "assistant" });
  assert.deepEqual(ledger.entries.map(row => row.totalTokens), [110, 110, 110]);
  const report = (filter: Record<string, unknown>) => f.core<UnifiedUsageSummary>("usage.unified.summary", filter);
  assert.equal((await report({ secretaryId: "assistant" })).totals.totalTokens, 330);
  assert.equal((await report({ recordId: rotated.recordId })).totals.totalTokens, 110);
});

test("simultaneous gateway resume plans claim a record once and release the losing lease", { timeout: 5000 }, async t => {
  const pluginId = "hikoo.gate-of-ai", f = await setupSessions(t, { pluginId });
  f.adapter.capabilities.supportedModelProtocols = ["openai-chat"];
  await writeResource(f.home, "gateway", "provider", { protocol: "openai-chat", upstreamUrl: "https://fixture.invalid/v1", authMode: "none" });
  await writeResource(f.home, "identity", "gateway-user", { harness: "local", gateway: "provider" });
  let calls = 0, bothIssued!: () => void, releaseIssuers!: () => void;
  const issued = new Promise<void>(resolve => { bothIssued = resolve; });
  const issuing = new Promise<void>(resolve => { releaseIssuers = resolve; });
  const revoked: string[] = [];
  f.runtime.registerModule({ manifest: { id: pluginId, name: "Gateway", kind: "capability", version: "1.0.0", manifestVersion: 1, protocolMajor: 1 },
    activate: () => ({ methods: {
      "gateway.issueEndpoint": async () => {
        const id = ++calls;
        if (id === 3) bothIssued();
        if (id > 1) await issuing;
        return { leaseId: "lease-" + id, endpoint: {
          protocol: "openai-chat", baseUrl: "http://127.0.0.1:17632/g/provider/v1", apiKey: "fixture",
        } };
      },
      "gateway.revokeEndpoint": ({ leaseId }) => { revoked.push(String(leaseId)); },
    } }) });
  await f.confirm();
  const { id, recordId } = await f.call<{ id: string; recordId: string }>("sessions.open", { identity: "gateway-user", cwd: f.root });
  await f.call("harness.closeSession", { sessionId: id });
  const reconciling = Promise.allSettled([1, 2].map(() => f.resources.plan({ recordId }, owner, "resume")));
  try { await issued; } finally { releaseIssuers(); }
  const results = await reconciling;
  const fulfilled = results.filter(result => result.status === "fulfilled");
  try {
    assert.equal(fulfilled.length, 1);
    assert.deepEqual(results.flatMap(result => result.status === "rejected" ? [result.reason.code] : []), ["BUSY"]);
    assert.equal(revoked.length, 2);
  } finally {
    await Promise.all(fulfilled.map(({ value }) => value.release?.()));
  }
  assert.deepEqual(revoked.sort(), ["lease-1", "lease-2", "lease-3"]);
});

test("incomplete, thrown, unaccepted, dual-channel, and unsolicited first-turn close persist cleanly without double counting", async t => {
  const f = await setupSessions(t);
  await f.confirm();
  const open = f.adapter.openSession.bind(f.adapter);
  let mode: "cancel" | "throw" | "reject" | "dual" | "unsolicited" = "cancel";
  const events: HarnessTurnEvent[] = [];
  t.after(f.chase.onSessionEvent((_id, event) => events.push(event)));
  f.adapter.openSession = async options => {
    const session = await open(options);
    let emit: ((event: HarnessTurnEvent) => void) | undefined;
    return {
      ...session,
      get nativeSessionId() { return mode === "unsolicited" ? null : session.nativeSessionId; },
      onEvent(listener) { emit = listener; return session.onEvent(listener); },
      async send(_text, args) {
        const messageId = args!.messageId!;
        const nativeSessionId = session.nativeSessionId ?? "thread-incomplete";
        if (mode === "cancel") {
          return { messageId, nativeSessionId, accepted: true, complete: false, error: "Turn cancelled",
            servedModel: "gemini-4-carbon-high", turnUsage: { source: "fixture", inputTokens: 100, outputTokens: 20 } };
        }
        if (mode === "throw") {
          emit?.({ type: "turn-failed", messageId, error: "Aborted", nativeSessionId,
            turnUsage: { source: "fixture", inputTokens: 200, outputTokens: 30 } });
          throw new Error("Aborted");
        }
        if (mode === "reject") {
          return { messageId, nativeSessionId, accepted: false, complete: false, error: "Busy",
            turnUsage: { source: "fixture", inputTokens: 999, outputTokens: 1 } };
        }
        if (mode === "unsolicited") {
          emit?.({ type: "turn-failed", messageId, error: "Exited", nativeSessionId: "native-first",
            turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
          emit?.({ type: "session-closed" });
          throw new Error("Exited");
        }
        const turnUsage = { source: "fixture", inputTokens: 300, outputTokens: 40 };
        emit?.({ type: "turn-failed", messageId, error: "Interrupted", nativeSessionId, turnUsage });
        return { messageId, nativeSessionId, accepted: true, complete: false, error: "Interrupted", turnUsage };
      },
    };
  };
  const opened = await f.call<{ id: string; recordId: string }>("sessions.openMember", { workspaceId: "project", memberId: "lead" });
  mode = "cancel"; await f.call("harness.send", { sessionId: opened.id, text: "cancel", messageId: "m-cancel" });
  mode = "throw"; await assert.rejects(f.call("harness.send", { sessionId: opened.id, text: "throw", messageId: "m-throw" }), /Aborted/);
  mode = "reject"; await f.call("harness.send", { sessionId: opened.id, text: "reject", messageId: "m-reject" });
  mode = "dual"; await f.call("harness.send", { sessionId: opened.id, text: "dual", messageId: "m-dual" });
  assert.ok(!events.some(event => event.type === "turn-completed"));

  mode = "unsolicited";
  const crashSess = await f.call<{ id: string; recordId: string }>("sessions.open", { harness: "local", cwd: f.root });
  await assert.rejects(f.call("harness.send", { sessionId: crashSess.id, text: "crash", messageId: "m-unsol" }), /Exited/);
  assert.ok((await f.records.listExternal()).some(row => row.record.nativeSessionId === "native-first"));

  assert.deepEqual(
    f.resources.turnUsage.entries().map(row => [row.messageId, row.inputTokens, row.outputTokens]),
    [["m-cancel", 100, 20], ["m-throw", 200, 30], ["m-dual", 300, 40], ["m-unsol", 10, 2]],
  );
  const reopened = new TurnUsageStore(f.privateRoot);
  await reopened.recover();
  assert.equal(reopened.entries().length, 4);
});
