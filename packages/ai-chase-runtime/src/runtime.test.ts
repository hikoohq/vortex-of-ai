import * as assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DESKTOP_APPROVAL_SOFT_CONSTRAINT, DESKTOP_APPROVAL_STALL_CODE, formatDesktopStallNotice,
  type HarnessAdapter, type HarnessSession, type HarnessSessionMetrics, type HarnessSessionOptions,
  type HarnessTurnEvent, type HarnessTurnResult, type PluginContext } from "@hikoo-core/ai-law-contracts";
import { createChasePlugin } from "./plugin.js";
import { ChaseRuntime } from "./runtime.js";

function desktopFixture(t: TestContext, options: { kind?: "cli" | "desktop"; dispatchOnly?: boolean } = {}) {
  const events: HarnessTurnEvent[] = [];
  const launches: HarnessSessionOptions[] = [];
  let listener: ((event: HarnessTurnEvent) => void) | undefined;
  let resolveTurn!: (result: HarnessTurnResult) => void;
  const emit = (event: HarnessTurnEvent) => listener?.(event);
  const result = { accepted: true, complete: true, messageId: "turn", nativeSessionId: "thread" };
  const session: HarnessSession = {
    id: "session", targetId: "sample", nativeSessionId: "thread",
    onEvent(fn) { listener = fn; return () => { listener = undefined; }; },
    async status() { return { state: "idle", nativeSessionId: this.nativeSessionId }; },
    send() { return new Promise(resolve => { resolveTurn = resolve; }); },
    async close() { emit({ type: "session-closed" }); },
  };
  const adapter = {
    kind: options.kind ?? "desktop", targetId: session.targetId, displayName: "Sample",
    capabilities: { dispatchOnly: options.dispatchOnly },
    async openSession(launch: HarnessSessionOptions) { launches.push(launch); return session; },
  } as unknown as HarnessAdapter;
  const chase = new ChaseRuntime({ adapters: [adapter], desktopStallTimeoutMs: 10 });
  t.after(() => chase.shutdown());
  t.after(chase.onSessionEvent((_id, event) => events.push(event)));
  return {
    open: (sessionOptions?: Partial<HarnessSessionOptions>) => chase.openSession(adapter.targetId,
      { action: "new", cwd: process.cwd(), entryPath: process.execPath, ...sessionOptions }),
    close: () => chase.closeSession(session.id),
    send: () => chase.send(session.id, "hello", { messageId: result.messageId }),
    resolve: () => resolveTurn(result),
    result, emit, launches,
    notices: () => events.filter(event => event.type === "notice" && event.code === DESKTOP_APPROVAL_STALL_CODE),
  };
}

test("desktop sessions receive the soft constraint once, except in restricted launches", async t => {
  const desktop = desktopFixture(t);
  for (const options of [
    { systemPrompt: "Custom" },
    { systemPrompt: `Custom\n\n${DESKTOP_APPROVAL_SOFT_CONSTRAINT}` },
    { systemPrompt: "Custom", omitTools: true },
    { systemPrompt: "Custom", assessmentWorkspace: true },
  ] as const) {
    await desktop.open(options);
    await desktop.close();
  }
  assert.deepEqual(desktop.launches.map(launch => launch.systemPrompt), [
    `Custom\n\n${DESKTOP_APPROVAL_SOFT_CONSTRAINT}`, `Custom\n\n${DESKTOP_APPROVAL_SOFT_CONSTRAINT}`, "Custom", "Custom",
  ]);
  const cli = desktopFixture(t, { kind: "cli" });
  await cli.open({ systemPrompt: "Custom" });
  assert.equal(cli.launches[0]?.systemPrompt, "Custom");
});

test("streaming desktop turns warn per idle period and stop on terminal events or send completion", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = desktopFixture(t);
  await fixture.open();
  const pending = fixture.send();
  t.mock.timers.tick(9);
  fixture.emit({ type: "text-delta", messageId: "turn", delta: "progress" });
  t.mock.timers.tick(9);
  assert.equal(fixture.notices().length, 0);
  t.mock.timers.tick(20);
  assert.deepEqual(fixture.notices(), [{ type: "notice", messageId: "turn", level: "warn",
    code: DESKTOP_APPROVAL_STALL_CODE, text: formatDesktopStallNotice() }]);
  fixture.emit({ type: "tool-update", messageId: "turn", name: "read_file", status: "running" });
  t.mock.timers.tick(10);
  assert.equal(fixture.notices().length, 2);
  fixture.emit({ type: "reasoning-delta", messageId: "turn", delta: "done" });
  fixture.emit({ type: "turn-completed", result: fixture.result });
  t.mock.timers.tick(10);
  fixture.resolve();
  await pending;

  const next = fixture.send();
  fixture.resolve();
  await next;
  t.mock.timers.tick(10);
  assert.equal(fixture.notices().length, 2);
});

test("dispatch-only desktop turns do not emit stall warnings", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = desktopFixture(t, { dispatchOnly: true });
  await fixture.open();
  const pending = fixture.send();
  t.mock.timers.tick(30);
  fixture.resolve();
  await pending;
  assert.deepEqual(fixture.notices(), []);
  assert.equal(fixture.launches[0]?.systemPrompt, DESKTOP_APPROVAL_SOFT_CONSTRAINT);
});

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

test("native prompt RPC waits for continuation without dispatching a turn", async t => {
  const sent: Array<{ text: string; nativeCommand?: boolean }> = [], invoked: string[] = [];
  const events: HarnessTurnEvent[] = [];
  const targetId = "example", launch = { action: "new", cwd: process.cwd(), entryPath: process.execPath } as const;
  let sessionCount = 0, nextContinuation: string | undefined;
  const adapter = {
    targetId,
    capabilities: { nativeCommands: [{ name: "compact", dispatch: "rpc" }] },
    async openSession(): Promise<HarnessSession> {
      const id = "session-" + ++sessionCount, nativeSessionId = "thread-" + sessionCount;
      const complete = (messageId = "fixture-turn") => ({ accepted: true, complete: true, messageId, nativeSessionId });
      return {
        id, targetId, nativeSessionId,
        async send(text, options) {
          sent.push({ text, nativeCommand: options?.nativeCommand });
          return complete(options?.messageId);
        },
        async invokeCommand(name) { invoked.push(name); return complete(); },
        async status() { return { state: "idle", nativeSessionId }; },
        onEvent() { return () => {}; },
        async interrupt() {},
        async close() {},
      };
    },
  } as unknown as HarnessAdapter;
  const chase = new ChaseRuntime({ adapters: [adapter] });
  const plugin = await createChasePlugin(chase).activate({ host: { emitEvent() {} } } as unknown as PluginContext);
  t.after(() => plugin.dispose?.());
  t.after(chase.onSessionEvent((_id, event) => events.push(event)));
  const { id: sessionId } = await chase.openSession(targetId, launch, {
    continuation: "Prior conversation",
    prepareNextTurn: async () => nextContinuation ? { targetId, options: launch, continuation: nextContinuation } : undefined,
  });
  const host = { callerKind: "host", callerId: "host" } as const;
  const send = async (text: string, nativeCommand?: boolean) => plugin.methods!["harness.send"]({ sessionId, text, nativeCommand }, host);
  const runRpc = async (name: string) => plugin.methods!["harness.command"]({ sessionId, name }, host);
  const refused = { code: "FAILED_PRECONDITION", details: { deliveryUncertain: false } };

  const initialEvents = events.length;
  await assert.rejects(send("/brief", true), refused);
  assert.equal(sent.length, 0);
  assert.equal(events.length, initialEvents);
  await assert.rejects(runRpc("brief"), { code: "NOT_SUPPORTED" });
  await runRpc("compact");
  assert.deepEqual(invoked, ["compact"]);

  await send("消息正文\n/unknown");
  await send("/brief", true);
  assert.deepEqual(sent, [
    { text: "Prior conversation\n\n本轮用户消息：\n消息正文\n/unknown", nativeCommand: undefined },
    { text: "/brief", nativeCommand: true },
  ]);

  const from = events.length;
  nextContinuation = "Reopened conversation";
  await assert.rejects(send("/brief", true), refused);
  assert.equal(sent.length, 2);
  assert.ok(events.slice(from).every(event => event.type !== "turn-started" && event.type !== "turn-failed"));
  await send("Continue");
  assert.equal(sent.at(-1)?.text, "Reopened conversation\n\n本轮用户消息：\nContinue");
});
