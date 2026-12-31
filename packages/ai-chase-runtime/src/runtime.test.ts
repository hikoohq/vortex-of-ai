import * as assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DESKTOP_APPROVAL_SOFT_CONSTRAINT, DESKTOP_APPROVAL_STALL_CODE, formatDesktopStallNotice,
  type HarnessAdapter, type HarnessSendOptions, type HarnessSession, type HarnessSessionMetrics, type HarnessSessionOptions,
  type HarnessTurnEvent, type HarnessTurnResult, type PluginContext } from "@hikoo-core/ai-law-contracts";
import { createChasePlugin } from "./plugin.js";
import { ChaseRuntime } from "./runtime.js";

test("the harness capability advertises and forwards both workspace session lookups", async t => {
  const row = { recordId: "record", cwd: "/workspace" };
  const single = t.mock.fn(async () => [row]);
  const batch = t.mock.fn(async () => ({ workspaces: { project: [row], missing: [] } }));
  const module = createChasePlugin(undefined, undefined, single, undefined, undefined, undefined, batch);
  const methods = module.manifest.capabilities?.find(({ name }) => name === "harness.runtime")?.methods;
  assert.ok(methods);
  assert.ok(methods.includes("sessions.activeInWorkspace"));
  assert.ok(methods.includes("sessions.activeInWorkspaces"));
  const plugin = await module.activate({ host: { emitEvent() {} } } as unknown as PluginContext);
  t.after(() => plugin.dispose?.());
  const caller = { callerKind: "plugin", callerId: "hikoo.library-of-ai" } as const;
  const singleParams = { workspaceId: "project" };
  const batchParams = { workspaceIds: ["project", "missing"], includePending: true };
  const batchMethod = plugin.methods!["sessions.activeInWorkspaces"];
  assert.throws(() => batchMethod(batchParams), { code: "FORBIDDEN" });
  assert.deepEqual(await plugin.methods!["sessions.activeInWorkspace"](singleParams, caller), [row]);
  assert.deepEqual(await batchMethod(batchParams, caller), { workspaces: { project: [row], missing: [] } });
  assert.deepEqual(single.mock.calls.map(call => call.arguments), [[singleParams, caller]]);
  assert.deepEqual(batch.mock.calls.map(call => call.arguments), [[batchParams, caller]]);
});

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

test("plugin switch activity tracks a pending opening, a bound session and an in-flight turn separately", async t => {
  const adapterTarget = "sample";
  let finishOpen!: (session: HarnessSession) => void;
  const opening = new Promise<HarnessSession>(resolve => { finishOpen = resolve; });
  let finishTurn!: (result: HarnessTurnResult) => void;
  const turn = new Promise<HarnessTurnResult>(resolve => { finishTurn = resolve; });
  const adapter = {
    targetId: adapterTarget, displayName: "Sample", kind: "cli", capabilities: {},
    openSession: () => opening,
  } as unknown as HarnessAdapter;
  const chase = new ChaseRuntime({ adapters: [adapter] });
  t.after(() => chase.shutdown());
  const target = new Set([adapterTarget]);
  const id = "vortex.adapter.sample";
  const state = () => chase.getPluginSwitchActivity(id, target);
  const pending = chase.openSession(adapterTarget, { action: "new", cwd: process.cwd(), entryPath: process.execPath },
    { forCallerId: "plugin:hikoo.as-ai-has-written" });
  assert.deepEqual(state(), { activeTurn: false, openingSession: true, boundSession: false });
  finishOpen({
    id: "plugin-switch", targetId: adapterTarget, nativeSessionId: "native-switch",
    onEvent: () => () => {}, status: async () => ({ state: "idle", nativeSessionId: "native-switch" }),
    send: () => turn, close: async () => {},
  });
  const session = await pending;
  assert.deepEqual(state(), { activeTurn: false, openingSession: false, boundSession: true });
  assert.equal(chase.getPluginSwitchActivity("hikoo.as-ai-has-written", new Set()).boundSession, true);
  assert.equal(chase.getPluginSwitchActivity("vortex.adapter.other", new Set()).boundSession, false);
  const sending = chase.send(session.id, "hello", { messageId: "switch-turn" }, "plugin:hikoo.as-ai-has-written");
  assert.equal(state().activeTurn, true);
  finishTurn({ accepted: true, complete: true, messageId: "switch-turn", nativeSessionId: "native-switch" });
  await sending;
  assert.equal(state().activeTurn, false);
  await chase.closeSession(session.id, "plugin:hikoo.as-ai-has-written");
  assert.equal(state().boundSession, false);
});

test("handoff watchdog follows matching stream activity and rolls back a silent handoff", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Map the old fixed deadline to virtual time as well so this test catches the original failure.
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms === 60_000 ? 30 : ms);
    return controller.signal;
  });
  let listener: ((event: HarnessTurnEvent) => void) | undefined;
  let settle!: (result: HarnessTurnResult) => void;
  let send!: HarnessSendOptions;
  const close = t.mock.fn(async () => {});
  const release = t.mock.fn(async () => {});
  const rollbackOpen = t.mock.fn(async () => {});
  const session: HarnessSession = {
    id: "handoff", targetId: "sample", nativeSessionId: "thread",
    onEvent(fn) { listener = fn; return () => { listener = undefined; }; },
    async status() { return { state: "idle", nativeSessionId: this.nativeSessionId }; },
    send(_text, options) {
      send = options!;
      return new Promise(resolve => { settle = resolve; });
    },
    close,
  };
  const adapter = { targetId: "sample", kind: "cli", capabilities: {}, openSession: async () => session } as unknown as HarnessAdapter;
  const runtimeOptions = { adapters: [adapter], handoffIdleTimeoutMs: 10 };
  const chase = new ChaseRuntime(runtimeOptions);
  t.after(() => chase.shutdown());
  const open = async (onInvalidated?: (listener: (reason: string) => void) => () => void) => {
    const pending = chase.openSession("sample", { action: "new", cwd: process.cwd(), entryPath: process.execPath },
      { initialPrompt: "Handoff", release, rollbackOpen, onInvalidated });
    void pending.catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    return { pending };
  };
  const streamed = await open();
  const id = send.messageId!;
  for (const event of [
    { type: "turn-started", messageId: id },
    { type: "text-delta", messageId: id, delta: "working" },
    { type: "reasoning-delta", messageId: id, delta: "reasoning" },
    { type: "tool-update", messageId: id, name: "read", status: "running" },
    { type: "metrics", metrics: {} },
  ] as const) {
    t.mock.timers.tick(8);
    listener?.(event);
  }
  assert.equal(send.signal?.aborted, false);
  settle({ accepted: true, complete: true, messageId: id, nativeSessionId: "thread" });
  assert.equal(await streamed.pending, session);
  t.mock.timers.tick(20);
  assert.equal(send.signal?.aborted, false);
  await chase.closeSession(session.id);

  const silent = await open();
  t.mock.timers.tick(8);
  listener?.({ type: "text-delta", messageId: "unrelated", delta: "not the handoff" });
  t.mock.timers.tick(3);
  assert.equal(send.signal?.aborted, true);
  await assert.rejects(silent.pending, { name: "TimeoutError" });
  assert.equal(listener, undefined);
  assert.equal(close.mock.callCount(), 2);
  assert.equal(release.mock.callCount(), 2);
  assert.equal(rollbackOpen.mock.callCount(), 1);

  let invalidate!: (reason: string) => void;
  const detach = t.mock.fn();
  const cancelled = await open(listener => { invalidate = listener; return detach; });
  invalidate("The route changed while waiting.");
  await assert.rejects(cancelled.pending, { code: "UNAVAILABLE", message: "The route changed while waiting." });
  assert.equal(send.signal?.aborted, true);
  assert.equal(rollbackOpen.mock.callCount(), 2);
  assert.equal(detach.mock.callCount(), 1);
});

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

test("turn usage settles once across incomplete, failed, closed, and handoff paths with event-first ordering", async t => {
  type CaptureRec = { messageId?: string; nativeSessionId?: string; model?: string; input?: number; output?: number; responseIds?: string[]; total?: number };
  const captures: CaptureRec[] = [], events: HarnessTurnEvent[] = [], trace: string[] = [], boundNativeIds: string[] = [];
  let listener: ((event: HarnessTurnEvent) => void) | undefined;
  let currentSend!: (text: string, options?: HarnessSendOptions) => Promise<HarnessTurnResult>;
  let currentClose: () => Promise<void> = async () => {};
  let nativeId: string | null = null, seq = 0;
  const makeSession = (): HarnessSession => {
    const id = `sess-u-${++seq}`;
    nativeId = null;
    return {
      id, targetId: "example", get nativeSessionId() { return nativeId; },
      onEvent(fn) { listener = fn; return () => { if (listener === fn) listener = undefined; }; },
      async status() { return { state: "idle", nativeSessionId: nativeId }; },
      send(text, options) { return currentSend(text, options); },
      close() { return currentClose(); },
    };
  };
  const chase = new ChaseRuntime({
    adapters: [{ targetId: "example", capabilities: {}, openSession: async () => makeSession() } as unknown as HarnessAdapter],
    onTurnUsage: capture => {
      trace.push(`usage:${capture.messageId}`);
      captures.push({
        messageId: capture.messageId, nativeSessionId: capture.nativeSessionId, model: capture.model,
        input: capture.usage.inputTokens, output: capture.usage.outputTokens,
        responseIds: capture.usage.responseIds, total: capture.usage.totalTokens,
      });
      return true;
    },
  });
  t.after(() => chase.shutdown());
  t.after(chase.onSessionEvent((_id, event) => {
    events.push(event);
    if (event.type === "turn-completed") trace.push(`event:completed:${event.result.messageId}`);
    else if (event.type === "turn-failed") trace.push(`event:failed:${event.messageId}`);
  }));
  const launch = { action: "new", cwd: process.cwd(), entryPath: process.execPath } as const;
  const openOne = (recordId: string, initialPrompt?: string, rollbackOpen?: () => Promise<void>) =>
    chase.openSession("example", launch, {
      recordId, initialPrompt, rollbackOpen,
      quotaScope: { scope: "harness", scopeId: "example" },
      usageAttribution: { recordId, targetId: "example", routeMode: "native" },
      bindNative: async nid => { boundNativeIds.push(nid); },
    });

  // 1. sessionRecordId, quotaScopeEpoch, and event-before-usage ordering (prevents stuck awaitingUsage)
  const s = await openOne("rec-main");
  assert.equal(chase.sessionRecordId(s.id), "rec-main");
  assert.equal(chase.sessionRecordId(s.id, "other"), undefined);
  const epoch0 = chase.quotaScopeEpoch("harness", "example");
  chase.clearSessionQuotaScope("harness", "example");
  assert.equal(chase.quotaScopeEpoch("harness", "example"), epoch0 + 1);

  currentSend = async (_text, options) => ({
    messageId: options!.messageId!, nativeSessionId: "n-main", accepted: true, complete: true,
    turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 },
  });
  await chase.send(s.id, "ok", { messageId: "m-order" });
  assert.deepEqual(trace.slice(-2), ["event:completed:m-order", "usage:m-order"]);

  // 2. Dual-channel conflicts, incomplete normalization, and accepted:false gating
  currentSend = async (_text, options) => {
    listener?.({ type: "turn-failed", messageId: options!.messageId!, error: "Refused",
      turnUsage: { source: "fixture", inputTokens: 88, outputTokens: 12 } });
    return { messageId: options!.messageId!, nativeSessionId: "n-main", accepted: false, complete: false, error: "Refused" };
  };
  const beforeReject = captures.length;
  await chase.send(s.id, "refuse", { messageId: "m-refuse" });
  assert.equal(captures.length, beforeReject);

  currentSend = async (_text, options) => {
    const id = options!.messageId!;
    listener?.({ type: "turn-failed", messageId: id, error: "Partial",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 0, responseIds: ["r1"] } });
    return { messageId: id, nativeSessionId: "n-main", accepted: true, complete: false,
      turnUsage: { source: "fixture", inputTokens: 22, outputTokens: 3, responseIds: ["r1", "r2"] } };
  };
  const evStart = events.length;
  await chase.send(s.id, "partial", { messageId: "m-partial" });
  assert.ok(!events.slice(evStart).some(e => e.type === "turn-completed"));
  assert.equal(events.slice(evStart).filter(e => e.type === "turn-failed" && e.messageId === "m-partial").length, 1);
  assert.deepEqual(captures.at(-1), { messageId: "m-partial", nativeSessionId: "n-main", model: "(unknown)", input: 22, output: 3, responseIds: ["r1", "r2"], total: undefined });

  // Non-opencode pickTurnUsage must NOT double-count cache (Codex 85 vs 140 picks 140), and placeholder s.id must NOT bindNative
  const bindsBeforePlaceholder = boundNativeIds.length;
  currentSend = async (_text, options) => {
    const id = options!.messageId!;
    listener?.({ type: "turn-failed", messageId: id, error: "p",
      turnUsage: { source: "codex", inputTokens: 60, cachedInputTokens: 55, outputTokens: 25 } });
    return { messageId: id, nativeSessionId: s.id, accepted: true, complete: false, error: "p",
      turnUsage: { source: "codex", inputTokens: 115, outputTokens: 25 } };
  };
  await chase.send(s.id, "codex-pick", { messageId: "m-codex-pick" });
  assert.deepEqual([captures.at(-1)?.input, captures.at(-1)?.output], [115, 25]);
  assert.equal(boundNativeIds.length, bindsBeforePlaceholder);

  // Adapter emitting turn-completed with complete:false is normalized to turn-failed
  const evNorm = events.length;
  currentSend = async (_text, options) => {
    const res: HarnessTurnResult = { messageId: options!.messageId!, nativeSessionId: "n-main", accepted: true, complete: false,
      turnUsage: { source: "fixture", inputTokens: 40, outputTokens: 5 } };
    listener?.({ type: "turn-completed", result: res });
    return res;
  };
  await chase.send(s.id, "norm", { messageId: "m-norm" });
  assert.ok(!events.slice(evNorm).some(e => e.type === "turn-completed"));
  assert.equal(captures.at(-1)?.input, 40);
  await chase.closeSession(s.id);

  // 3. closeSession before turn-failed (reject-first and resolve-first) settles once and persists first-turn nativeSessionId
  for (const mode of ["reject", "resolve"] as const) {
    const sc = await openOne(`rec-close-${mode}`);
    let settle!: (val: HarnessTurnResult) => void, fail!: (err: Error) => void;
    currentSend = () => new Promise((res, rej) => { settle = res; fail = rej; });
    currentClose = async () => {
      if (mode === "reject") fail(new Error("Connection closed"));
      else settle({ messageId: `m-c-${mode}`, nativeSessionId: `n-c-${mode}`, accepted: true, complete: false, error: "stopped",
        turnUsage: { source: "fixture", inputTokens: 5, outputTokens: 1 } });
      await new Promise(resolve => setImmediate(resolve));
      listener?.({ type: "turn-failed", messageId: `m-c-${mode}`, error: "stopped", nativeSessionId: `n-c-${mode}`,
        turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2, responseIds: ["r1"] } });
      listener?.({ type: "session-closed" });
    };
    const pending = mode === "reject"
      ? assert.rejects(chase.send(sc.id, "hi", { messageId: `m-c-${mode}` }), /Connection closed/)
      : chase.send(sc.id, "hi", { messageId: `m-c-${mode}` });
    await chase.closeSession(sc.id);
    await pending;
    assert.equal(events.filter(e => e.type === "turn-failed" && e.messageId === `m-c-${mode}`).length, 1, mode);
    assert.deepEqual(captures.filter(c => c.messageId === `m-c-${mode}`).map(c => [c.nativeSessionId, c.input, c.output]), [[`n-c-${mode}`, 10, 2]], mode);
    assert.ok(boundNativeIds.includes(`n-c-${mode}`), mode);
  }

  // 3b. closeSession returns BEFORE send resolves late with 10+2 -> still records 12 and emits 0 post-close turn events
  {
    const sl = await openOne("rec-late-resolve");
    let resolveLate!: (val: HarnessTurnResult) => void;
    currentSend = () => new Promise(res => { resolveLate = res; });
    currentClose = async () => {};
    const pendingLate = chase.send(sl.id, "late", { messageId: "m-late" });
    await chase.closeSession(sl.id);
    const afterCloseEvents = events.length;
    resolveLate({ messageId: "m-late", nativeSessionId: "n-late", accepted: true, complete: false, error: "stopped",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
    await pendingLate;
    assert.deepEqual(captures.filter(c => c.messageId === "m-late").map(c => [c.input, c.output]), [[10, 2]]);
    assert.deepEqual(events.slice(afterCloseEvents).filter(e => e.type !== "session-closed"), []);
  }

  // 4. Unsolicited session-closed sequences: (a) failed->closed->reject; (b) failed(12)->closed->accepted:false => 0;
  //    (c) failed(5+1)->closed->10+2 => 12; (d) closed->reject emits turn-failed BEFORE session-closed (0 events after closed)
  currentClose = async () => {};
  const su1 = await openOne("rec-unsol-1");
  currentSend = (_text, options) => new Promise((_res, rej) => {
    listener?.({ type: "turn-failed", messageId: options!.messageId!, error: "crash", nativeSessionId: "native-first",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
    listener?.({ type: "session-closed" });
    rej(new Error("crash"));
  });
  await assert.rejects(chase.send(su1.id, "first", { messageId: "m-unsol-1" }), /crash/);
  assert.ok(boundNativeIds.includes("native-first"));
  assert.equal(captures.filter(c => c.messageId === "m-unsol-1").length, 1);

  const suRej = await openOne("rec-unsol-rej");
  const beforeSuRej = captures.length;
  currentSend = (_text, options) => new Promise(res => {
    listener?.({ type: "turn-failed", messageId: options!.messageId!, error: "refused",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
    listener?.({ type: "session-closed" });
    res({ messageId: options!.messageId!, nativeSessionId: "", accepted: false, complete: false, error: "refused" });
  });
  await chase.send(suRej.id, "rej", { messageId: "m-unsol-rej" });
  await new Promise(r => setImmediate(r));
  assert.equal(captures.length, beforeSuRej);

  const suUp = await openOne("rec-unsol-up");
  currentSend = (_text, options) => new Promise(res => {
    listener?.({ type: "turn-failed", messageId: options!.messageId!, error: "partial",
      turnUsage: { source: "fixture", inputTokens: 5, outputTokens: 1 } });
    listener?.({ type: "session-closed" });
    res({ messageId: options!.messageId!, nativeSessionId: "n-up", accepted: true, complete: false, error: "partial",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
  });
  await chase.send(suUp.id, "up", { messageId: "m-unsol-up" });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(captures.filter(c => c.messageId === "m-unsol-up").map(c => [c.input, c.output]), [[10, 2]]);

  const su2 = await openOne("rec-unsol-2");
  const evUnsol2 = events.length;
  currentSend = () => new Promise((_res, rej) => {
    listener?.({ type: "session-closed" });
    rej(new Error("abrupt exit"));
  });
  await assert.rejects(chase.send(su2.id, "second", { messageId: "m-unsol-2" }), /abrupt exit/);
  const tail2 = events.slice(evUnsol2);
  const fIdx = tail2.findIndex(e => e.type === "turn-failed" && e.messageId === "m-unsol-2");
  const cIdx = tail2.findIndex(e => e.type === "session-closed");
  assert.ok(fIdx >= 0 && cIdx > fIdx);
  assert.deepEqual(tail2.slice(cIdx + 1), []);

  // 5. initialPrompt handoff: accepted:false -> 0; turn-failed + throw -> 1; incomplete 5+1 -> rollback close 10+2 -> 12 + servedModel
  let rollbacks = 0, bindsBefore = boundNativeIds.length;
  const beforeH1 = captures.length;
  currentSend = async (_text, options) => ({
    messageId: options?.messageId ?? "h", nativeSessionId: "h-rej", accepted: false, complete: false, error: "refused",
    turnUsage: { source: "fixture", inputTokens: 99, outputTokens: 1 },
  });
  await assert.rejects(openOne("rec-h1", "seed", async () => { rollbacks++; }), /refused/);
  assert.equal(captures.length, beforeH1);

  currentSend = async (_text, options) => {
    listener?.({ type: "turn-failed", messageId: options!.messageId!, error: "crashed", nativeSessionId: "h-crash",
      turnUsage: { source: "fixture", inputTokens: 77, outputTokens: 3 } });
    throw new Error("crashed");
  };
  await assert.rejects(openOne("rec-h2", "seed", async () => { rollbacks++; }), /crashed/);
  assert.equal(captures.length, beforeH1 + 1);
  assert.equal(captures.at(-1)?.input, 77);

  let h3Id = "";
  currentSend = async (_text, options) => {
    h3Id = options!.messageId!;
    return { messageId: h3Id, nativeSessionId: "", accepted: true, complete: false, error: "incomplete",
      servedModel: "handoff-model", turnUsage: { source: "fixture", inputTokens: 5, outputTokens: 1 } };
  };
  currentClose = async () => {
    listener?.({ type: "turn-failed", messageId: h3Id, error: "incomplete",
      turnUsage: { source: "fixture", inputTokens: 10, outputTokens: 2 } });
  };
  await assert.rejects(openOne("rec-h3", "seed", async () => { rollbacks++; }), /incomplete/);
  assert.equal(captures.length, beforeH1 + 2);
  assert.deepEqual([captures.at(-1)?.input, captures.at(-1)?.output, captures.at(-1)?.model], [10, 2, "handoff-model"]);
  assert.equal(rollbacks, 3);
  assert.equal(boundNativeIds.length, bindsBefore);
});

test("W5-35 Chase preserves limit reasons on direct and synthesized failures and records usage once", async t => {
  let listener: ((event: HarnessTurnEvent) => void) | undefined;
  const events: HarnessTurnEvent[] = [], charged: string[] = [];
  const session: HarnessSession = {
    id: "acp", targetId: "example", nativeSessionId: "native",
    onEvent(fn) { listener = fn; return () => { listener = undefined; }; },
    async status() { return { state: "idle", nativeSessionId: "native" }; },
    async send(text, options) {
      const messageId = options!.messageId!;
      const result = { messageId, nativeSessionId: "native", accepted: true, complete: false, text: "partial",
        stopReason: "max_turn_requests" as const, error: "incomplete",
        turnUsage: text === "empty" ? undefined : text === "total" ? { source: "acp", totalTokens: 30 }
          : { source: "acp", inputTokens: 20, outputTokens: 10 } };
      if (text === "normalized") listener?.({ type: "turn-completed", result });
      if (text === "direct") listener?.({ type: "turn-failed", ...result });
      return result;
    },
    async close() {},
  };
  const chase = new ChaseRuntime({
    adapters: [{ targetId: "example", capabilities: {}, openSession: async () => session } as unknown as HarnessAdapter],
    onTurnUsage: capture => { charged.push(capture.messageId!); return true; },
  });
  t.after(() => chase.shutdown());
  t.after(chase.onSessionEvent((_id, event) => events.push(event)));
  const s = await chase.openSession("example", { action: "new", cwd: process.cwd(), entryPath: process.execPath },
    { usageAttribution: { recordId: "rec", targetId: "example", routeMode: "native" } });
  for (const messageId of ["direct", "normalized", "fallback", "empty", "total"]) {
    events.length = 0;
    await chase.send(s.id, messageId, { messageId });
    const terminal = events.filter(e => e.type === "turn-failed" || e.type === "turn-completed");
    assert.equal(terminal.length, 1);
    assert.equal("stopReason" in terminal[0] && terminal[0].stopReason, "max_turn_requests");
    if (messageId === "total") assert.deepEqual(terminal[0].type === "turn-failed" && terminal[0].turnUsage, { source: "acp", totalTokens: 30 });
  }
  assert.deepEqual(charged, ["direct", "normalized", "fallback"]);
});
