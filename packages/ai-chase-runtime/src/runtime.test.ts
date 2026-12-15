import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessAdapter, HarnessSession, HarnessSessionMetrics, HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { ChaseRuntime } from "./runtime.js";

test("configured context survives status, turn metrics and a native context reset", async t => {
  const nativeMetrics = { model: "model", contextUsedTokens: 100_000, contextWindowTokens: 200_000, contextPercent: 50 };
  let statusMetrics: HarnessSessionMetrics | undefined;
  const listeners = new Set<(event: HarnessTurnEvent) => void>();
  const emit = (event: HarnessTurnEvent) => listeners.forEach(fn => fn(event));
  const session: HarnessSession = {
    id: "session", targetId: "example", nativeSessionId: "native-thread",
    onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    async status() { return { state: "idle", nativeSessionId: this.nativeSessionId, metrics: statusMetrics }; },
    async send(_text, options) {
      return { accepted: true, complete: true, messageId: options?.messageId ?? "fixture-turn", nativeSessionId: "native-thread", metrics: nativeMetrics };
    },
    async interrupt() {},
    async close() { emit({ type: "session-closed" }); },
  };
  const adapter = { targetId: "example", capabilities: { skills: true }, openSession: async () => session } as unknown as HarnessAdapter;
  const chase = new ChaseRuntime({ adapters: [adapter] });
  t.after(() => chase.shutdown());
  const launch = { action: "new", cwd: process.cwd(), entryPath: process.execPath } as const;
  await chase.openSession(adapter.targetId, { ...launch, contextWindowTokens: 1_000_000 }, { configuredContextWindowTokens: 1_000_000 });
  assert.deepEqual((await chase.status(session.id)).metrics, { contextWindowTokens: 1_000_000 });
  assert.equal(chase.tuiPlan(session.id)?.options.contextWindowTokens, 1_000_000);

  const effectiveMetrics = { ...nativeMetrics, contextWindowTokens: 1_000_000, contextPercent: 10 };
  statusMetrics = nativeMetrics;
  assert.deepEqual((await chase.listSessions())[0].status.metrics, effectiveMetrics);
  statusMetrics = undefined;
  const events: HarnessTurnEvent[] = [];
  t.after(chase.onSessionEvent((_id, event) => events.push(event)));
  emit({ type: "metrics", metrics: nativeMetrics });
  assert.deepEqual(events.at(-1), { type: "metrics", metrics: effectiveMetrics });
  assert.deepEqual((await chase.send(session.id, "hello")).metrics, effectiveMetrics);
  emit({ type: "metrics", resetContext: true, metrics: { model: "switched", contextWindowTokens: 128_000, contextPercent: 60 } });
  assert.deepEqual((await chase.status(session.id)).metrics, { model: "switched", contextWindowTokens: 1_000_000 });

  await chase.closeSession(session.id);
  statusMetrics = nativeMetrics;
  await chase.openSession(adapter.targetId, launch);
  assert.deepEqual((await chase.status(session.id)).metrics, nativeMetrics);
});
