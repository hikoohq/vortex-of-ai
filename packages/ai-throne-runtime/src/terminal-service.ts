import { homedir } from "node:os";
import {
  busy, callerKey, EXECUTION_PERMISSION_MODES, EXTERNAL_TERMINAL_APP_IDS, failedPrecondition, forbidden, invalidArgument, isVortexError, notFound, unavailable,
  TERMINAL_TUI_EXITED_EVENT, VortexError,
  type ExternalOpenTuiResult, type HarnessAdapter, type HarnessTuiConnection, type RpcCallContext, type RpcHandler,
  type TerminalAppsResult, type TerminalExitEvent, type TerminalTuiExitedEvent, type WorkbenchLaunchTarget,
} from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime, SessionPlan } from "@hikoo-core/ai-chase-runtime";
import { parseWithSchema, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import type { CORE_TERMINAL_POLICY } from "./core-policy.js";
import { openExternalAt } from "./locations.js";
import { defaultLogger } from "./plugin-logger.js";
import type { EmbeddedTerminals } from "./pty-manager.js";
import { terminalPlatformUnsupported } from "./pty-session.js";
import type { SessionPlanner } from "./sessions.js";
import { prepareTuiLaunch } from "./tui-launch.js";
import { discoverTerminalApps, openExternalTui, resolveTerminalApp, terminalAppsResult } from "./terminal-apps.js";

const id = z.string().min(1);
const terminalIdInput = z.strictObject({ terminalId: id });
const attachId = id.optional();
const ackInput = z.strictObject({
  terminalId: id.optional(), attachId, bytes: z.number().int().positive().max(16 * 1024 * 1024).optional(), release: z.boolean().optional(),
});
const dimensions = { cols: z.number(), rows: z.number() };
const openInput = z.strictObject({
  kind: z.literal("shell").optional(),
  cwd: id.optional(), title: id.optional(), command: id.optional(), args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(), focus: z.boolean().optional(),
  cols: dimensions.cols.optional(), rows: dimensions.rows.optional(),
});
const tuiInput = z.strictObject({
  workspaceId: hikooIdSchema.optional(), memberId: hikooIdSchema.optional(), relayThreadId: hikooIdSchema.optional(), secretaryId: hikooIdSchema.optional(),
  recordId: id.optional(), sessionId: id.optional(), title: id.optional(),
  identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional(), cwd: id.optional(), hostMcp: z.unknown().optional(),
  permissionMode: z.enum(EXECUTION_PERMISSION_MODES).optional(),
});
const isolationField = { workspaceIsolation: z.boolean().optional() };
const launchFields = { cwd: id, nativeSessionId: id.optional(), ...isolationField };
const workbenchTarget = z.strictObject({ identity: hikooIdSchema, ...launchFields });
const workbenchHarness = z.strictObject({ harness: hikooIdSchema, ...launchFields });
const recordTarget = z.strictObject({ recordId: id, ...isolationField });
const surface = { surface: z.literal("workbench") };
const workbenchInput = z.union([workbenchTarget.extend(surface), workbenchHarness.extend(surface), recordTarget.extend(surface)]);
const externalApp = { terminalApp: z.enum(["auto", ...EXTERNAL_TERMINAL_APP_IDS]) };
const externalInput = z.union([
  workbenchTarget.extend(externalApp), workbenchHarness.extend(externalApp),
  recordTarget.extend(externalApp), terminalIdInput.extend({ ...externalApp, ...isolationField }),
]);
const workbenchCaller = { callerId: "vortex.core", callerKind: "plugin" } as const satisfies RpcCallContext;
const TERMINAL_APPS_TTL_MS = 30_000;

export interface TerminalServices extends EmbeddedTerminals {
  chase: Pick<ChaseRuntime, "tuiConnection" | "tuiPlan" | "reserveTui">;
  publish(topic: typeof TERMINAL_TUI_EXITED_EVENT, payload: TerminalTuiExitedEvent, owner: string): void;
}
type TuiLease = { owner: string; releasePlan?: SessionPlan["release"]; cleanup(): Promise<void>; done?: Promise<void> };

export class TerminalService {
  private readonly tui = new Map<string, TuiLease>();
  private readonly opening = new Set<Promise<unknown>>();
  private readonly transfers = new Set<string>();
  private closing = false;
  private readonly external = new Set<() => Promise<void>>();
  private terminalAppsInFlight?: Promise<TerminalAppsResult>;
  private terminalAppsCache?: { result: TerminalAppsResult; expiresAt: number };

  constructor(private readonly services: TerminalServices, private readonly planner: Pick<SessionPlanner, "plan" | "requireCurrentTuiPermission">,
    private readonly privateRoot: string, private readonly adapterFor: (targetId: string) => HarnessAdapter,
    private readonly canUseWorkbench: (caller: RpcCallContext | undefined) => boolean,
    private readonly discoverApps = discoverTerminalApps) {}

  private assertWorkbench(caller: RpcCallContext | undefined): asserts caller is RpcCallContext {
    if (!caller || !this.canUseWorkbench(caller)) throw forbidden("The CLI workbench requires an official identity UI or host.");
  }

  private assertDataOwner(caller: RpcCallContext | undefined, terminalId: string, attachId?: string) {
    if (this.services.pty.info(terminalId)?.meta?.workbench) {
      this.assertWorkbench(caller);
      if (!attachId || !caller?.terminalPeer || !this.services.pty.ownsAttachment(terminalId, attachId, caller.terminalPeer)) {
        throw forbidden("This page does not own the terminal attachment.");
      }
      return;
    }
    this.assertLegacyOwner(caller, terminalId);
  }

  private assertLegacyOwner(caller: RpcCallContext | undefined, terminalId: string) {
    if (caller?.callerKind === "host" && caller.windowKind !== "standalone") return;
    if (caller?.callerKind !== "ui" || caller.windowKind !== "embedded" ||
        !this.services.pty.ownsInline(terminalId, callerKey({ callerKind: "plugin", callerId: caller.callerId }))) {
      throw forbidden("This page does not own the inline terminal.");
    }
  }

  methods() {
    const { pty, chase } = this.services;
    return {
      "terminal.open": async (p) => ({
        session: await pty.open({ ...parseWithSchema(openInput, p, "terminal.open"), kind: "shell" }),
      }),
      "terminal.write": (p, c) => {
        const { terminalId, data, attachId: attachment } = parseWithSchema(terminalIdInput.extend({ data: z.string(), attachId }), p, "terminal.write");
        this.assertDataOwner(c, terminalId, attachment);
        return pty.write(terminalId, data);
      },
      "terminal.resize": (p, c) => {
        const { terminalId, cols, rows, attachId: attachment } = parseWithSchema(terminalIdInput.extend({ ...dimensions, attachId }), p, "terminal.resize");
        this.assertDataOwner(c, terminalId, attachment);
        pty.resize(terminalId, cols, rows);
      },
      "terminal.kill": async (p, c) => {
        const { terminalId, signal, attachId: attachment } = parseWithSchema(terminalIdInput.extend({
          attachId,
          signal: z.enum(["SIGHUP", "SIGTERM", "SIGKILL"]).optional(),
        }), p, "terminal.kill");
        const lease = this.tui.get(terminalId);
        if (pty.info(terminalId)?.meta?.workbench) {
          this.assertWorkbench(c);
          if (attachment) this.assertDataOwner(c, terminalId, attachment);
        } else if (!(c?.callerKind === "host" && c.windowKind !== "standalone") && lease?.owner !== callerKey(c!))
          throw forbidden("Only the host or the TUI owner may close this terminal.");
        await pty.kill(terminalId, signal);
        try { await lease?.done; }
        finally { this.tui.delete(terminalId); }
        return { killed: true };
      },
      "terminal.list": (p, c) => {
        const { scope } = parseWithSchema(z.strictObject({ scope: z.literal("workbench").optional() }), p, "terminal.list");
        if (scope === "workbench") {
          this.assertWorkbench(c);
          return { sessions: pty.list().filter(({ meta }) => meta?.workbench === true) };
        }
        if (c?.callerKind !== "host" || c.windowKind === "standalone") throw forbidden("Only the main host may list all terminals.");
        return { sessions: pty.list() };
      },
      "terminal.attach": (p, c) => {
        const { terminalId } = parseWithSchema(terminalIdInput, p, "terminal.attach");
        if (pty.info(terminalId)?.meta?.workbench) {
          this.assertWorkbench(c);
          if (!c?.terminalPeer) throw forbidden("The workbench requires an authenticated terminal peer.");
          return pty.attach(terminalId, c.terminalPeer);
        }
        this.assertLegacyOwner(c, terminalId);
        return pty.attach(terminalId);
      },
      "terminal.ack": (p, c) => {
        const { terminalId, attachId: attachment, bytes, release } = parseWithSchema(ackInput, p, "terminal.ack");
        if (release && terminalId === undefined && !attachment) {
          if (c?.callerKind !== "host" && !this.canUseWorkbench(c)) throw invalidArgument("Expected terminalId.");
          if (c?.terminalPeer) pty.detachPeer(c.terminalPeer);
          if (c?.callerKind === "host" && c.windowKind !== "standalone" && !c.terminalPeer?.webContentsId) pty.detach();
          return;
        }
        if (!terminalId) throw invalidArgument("Expected terminalId.");
        this.assertDataOwner(c, terminalId, attachment);
        if (release) return pty.detach(terminalId, attachment);
        if (bytes === undefined) throw invalidArgument("Expected bytes.");
        pty.ack(terminalId, bytes, attachment);
      },
      "terminal.openExternal": (p) => {
        const { cwd, terminalId } = parseWithSchema(z.strictObject({ cwd: id.optional(), terminalId: id.optional() }), p, "terminal.openExternal");
        if (cwd !== undefined && terminalId !== undefined) throw invalidArgument("Provide either terminalId or cwd.");
        const dir = cwd ?? (terminalId === undefined ? homedir() : pty.info(terminalId)?.cwd);
        if (!dir) throw notFound("Terminal session does not exist.");
        return openExternalAt(dir);
      },
      "sessions.canAttachTui": async (p, c) => {
        const { sessionId } = parseWithSchema(z.strictObject({ sessionId: id }), p, "sessions.canAttachTui");
        return { attachable: Boolean(await chase.tuiConnection(sessionId, callerKey(c!))) };
      },
      "sessions.openTui": (p, c) => {
        if (p.surface === "workbench") {
          this.assertWorkbench(c);
          const { surface: _, ...target } = parseWithSchema(workbenchInput, p, "sessions.openTui");
          return this.track(() => this.openTui(target, c, true));
        }
        if (c?.callerKind === "ui") throw forbidden("Only the workbench accepts direct UI launches.");
        return this.track(() => this.openTui(parseWithSchema(tuiInput, p, "sessions.openTui"), c!));
      },
      "locations.terminalApps": (p, c) => {
        this.assertWorkbench(c);
        parseWithSchema(z.strictObject({}), p, "locations.terminalApps");
        return this.listTerminalApps();
      },
      "sessions.openTuiExternal": (p, c) => {
        this.assertWorkbench(c);
        const input = parseWithSchema(externalInput, p, "sessions.openTuiExternal");
        return this.track(() => this.openExternal(input, c), "terminalId" in input ? input.terminalId : undefined);
      },
    } satisfies Record<keyof typeof CORE_TERMINAL_POLICY, RpcHandler>;
  }

  private listTerminalApps() {
    if (this.closing) throw failedPrecondition("Terminal service is shutting down.");
    const cached = this.terminalAppsCache;
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.result);
    return this.terminalAppsInFlight ??= this.discoverApps().then(apps => {
      const result = terminalAppsResult(apps);
      if (!this.closing) this.terminalAppsCache = { result, expiresAt: Date.now() + TERMINAL_APPS_TTL_MS };
      return result;
    }).finally(() => { this.terminalAppsInFlight = undefined; });
  }

  private track<T>(start: () => Promise<T>, transferId?: string): Promise<T> {
    if (this.closing) throw failedPrecondition("Terminal service is shutting down.");
    if (transferId) {
      if (this.transfers.has(transferId)) throw busy("This workbench terminal is already being moved.");
      this.transfers.add(transferId);
    }
    const operation = start();
    this.opening.add(operation);
    const remove = () => {
      this.opening.delete(operation);
      if (transferId) this.transfers.delete(transferId);
    };
    operation.then(remove, remove);
    return operation;
  }

  private async prepare(plan: SessionPlan, connection?: HarnessTuiConnection | null) {
    let adapter: HarnessAdapter;
    try { adapter = this.adapterFor(plan.targetId); }
    catch (error) {
      await Promise.resolve().then(() => plan.release?.()).catch(() => {});
      throw error;
    }
    return prepareTuiLaunch(plan, adapter, connection);
  }

  private async openTui(input: z.infer<typeof tuiInput> & { nativeSessionId?: string; workspaceIsolation?: boolean }, caller: RpcCallContext, workbench = false) {
    if (!this.services.pty.supported) throw terminalPlatformUnsupported();
    const { workspaceId, memberId, relayThreadId, secretaryId, recordId, sessionId, title, permissionMode, workspaceIsolation, ...target } = input;
    if (Boolean(workspaceId) !== Boolean(memberId || relayThreadId) || (memberId && relayThreadId) || (workspaceId && secretaryId))
      throw invalidArgument("Expected a member, a relay thread, a secretary or an unbound target.");
    if (permissionMode !== undefined && !secretaryId && !relayThreadId) throw invalidArgument("An execution permission override requires a secretary or relay thread.");
    const owner = callerKey(caller);
    const { chase, pty } = this.services;
    const connection = sessionId ? await chase.tuiConnection(sessionId, owner) : null;
    const live = connection && sessionId ? chase.tuiPlan(sessionId, owner) : undefined;
    if (live && recordId && live.recordId !== recordId) throw invalidArgument("The live session belongs to another record.");
    const member = workspaceId && memberId ? { workspaceId, memberId } : undefined;
    if (live) await this.planner.requireCurrentTuiPermission(live, caller, member, permissionMode);
    const targetParams = {
      ...(recordId ? { ...member, recordId }
        : { ...(member ? { ...member, hostMcp: [{ name: "hikoo-group-chat" }] } : target), ...(title && { extra: { title } }) }),
      ...(permissionMode !== undefined && { permissionMode }),
      ...(workspaceIsolation !== undefined && { workspaceIsolation }),
    };
    const plan = live ?? await this.planner.plan(targetParams, workbench && !recordId ? workbenchCaller : caller,
      workbench ? recordId ? "workbenchResume" : "workbenchOpen" : recordId ? "resume" : member ? "openMember" : "open");
    const prepared = await this.prepare(plan, live ? connection : null);
    const nativeSessionId = prepared.launch.meta?.nativeSessionId;
    const meta = { ...prepared.launch.meta, ...(workbench ? { ...plan.workbenchMeta, workbench: true as const } : { inline: true }), ...member,
      ...(relayThreadId && { workspaceId, relayThreadId }), ...(secretaryId && { secretaryId }) };
    let releaseNative: (() => void) | undefined, offInvalidated: (() => void) | undefined, terminalId: string | undefined;
    let released: Promise<void> | undefined;
    const lease: TuiLease = { owner, releasePlan: plan.release, cleanup: () => released ??= Promise.resolve()
      .then(() => offInvalidated?.()).finally(prepared.cleanup).finally(() => releaseNative?.()) };
    const complete = ({ terminalId, exitCode, signal }: TerminalExitEvent) => {
      const done = lease.done = lease.cleanup().finally(() => {
        if (this.tui.get(terminalId) === lease) this.tui.delete(terminalId);
        if (!workbench && caller.callerKind === "plugin") this.services.publish(TERMINAL_TUI_EXITED_EVENT,
          { terminalId, exitCode, signal, meta }, owner);
      });
      void done.catch(() => {});
    };
    try {
      if (!live && nativeSessionId) releaseNative = chase.reserveTui(plan.targetId, nativeSessionId);
      let invalidated: string | undefined;
      offInvalidated = plan.onInvalidated?.(reason => {
        invalidated = reason;
        if (terminalId) void pty.kill(terminalId).catch(() => {});
      });
      if (invalidated || this.closing) throw unavailable(invalidated ?? "Terminal service is shutting down.");
      const session = await pty.open({ ...prepared.launch, title: title ?? prepared.launch.title, meta, focus: false },
        complete, !workbench && caller.callerKind === "plugin" ? owner : undefined);
      terminalId = session.terminalId;
      if (!lease.done) this.tui.set(terminalId, lease);
      if (invalidated || this.closing) throw unavailable(invalidated ?? "Terminal service is shutting down.");
      if (!live && nativeSessionId && (!recordId || plan.recordId !== recordId)) await plan.bindNative?.(nativeSessionId);
      if (workbench && plan.recordId && plan.options.action === "resume") this.logResume(plan.recordId, caller);
      return { session, mode: prepared.mode, nativeSessionId: nativeSessionId ?? null,
        ...(plan.warnings?.length && { warnings: plan.warnings }) };
    } catch (error) {
      if (terminalId) {
        await pty.kill(terminalId).catch(() => {});
        this.tui.delete(terminalId);
      }
      await lease.cleanup().catch(() => {});
      throw error;
    }
  }

  private logResume(recordId: string, caller: RpcCallContext) {
    defaultLogger("terminal").info("workbench.resume", {
      recordId, caller: callerKey(caller), windowKind: caller.windowKind, scope: "identity", hostMcp: false, omitTools: false,
    });
  }

  private async openExternal({ terminalApp, ...source }: z.infer<typeof externalInput>, caller: RpcCallContext): Promise<ExternalOpenTuiResult> {
    const { pty, chase } = this.services;
    const terminalId = "terminalId" in source ? source.terminalId : undefined;
    let target: WorkbenchLaunchTarget;
    if ("terminalId" in source) {
      const session = pty.info(source.terminalId);
      if (!session?.meta?.workbench) throw notFound("Workbench terminal not found.");
      if (!session.meta.recordId || !session.meta.nativeSessionId) {
        throw failedPrecondition("The native session ID is not available for migration.");
      }
      target = { recordId: session.meta.recordId, ...(source.workspaceIsolation !== undefined && { workspaceIsolation: source.workspaceIsolation }) };
    } else target = source;
    const retryRecordId = "recordId" in target ? target.recordId : undefined;
    const lease = terminalId ? this.tui.get(terminalId) : undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let stop: (() => Promise<void>) | undefined;
    try {
      const app = resolveTerminalApp(await discoverTerminalApps(), terminalApp);
      const plan = retryRecordId ? await this.planner.plan(target, caller, "workbenchResume", lease?.releasePlan)
        : await this.planner.plan(target, workbenchCaller, "workbenchOpen");
      const prepared = await this.prepare(plan);
      const recordId = plan.recordId!, nativeSessionId = prepared.launch.meta?.nativeSessionId ?? null;
      let release: (() => void) | undefined;
      let off: (() => void) | undefined;
      let invalidated: string | undefined;
      cleanup = () => Promise.resolve().then(() => off?.()).finally(prepared.cleanup).finally(() => release?.());
      off = plan.onInvalidated?.(reason => {
        invalidated = reason;
        if (stop) void stop().catch(() => {});
      });
      const check = () => {
        if (invalidated || this.closing) throw unavailable(invalidated ?? "Terminal service is shutting down.");
      };
      const launched = await openExternalTui(this.privateRoot, app, prepared.launch, async () => {
        check();
        if (terminalId) {
          await pty.stop(terminalId);
          await lease?.done;
        }
        check();
        if (nativeSessionId) release = chase.reserveTui(plan.targetId, nativeSessionId);
      });
      const completion = launched.done.finally(cleanup);
      stop = async () => { try { await launched.stop(); } finally { await completion; } };
      this.external.add(stop);
      const forget = () => { this.external.delete(stop!); };
      completion.then(forget, forget);
      check();
      if (nativeSessionId && recordId !== retryRecordId) await plan.bindNative?.(nativeSessionId);
      check();
      if (terminalId) await pty.kill(terminalId);
      if (plan.options.action === "resume") this.logResume(recordId, caller);
      return { opened: true, terminalApp: app.id, recordId, nativeSessionId,
        ...(plan.warnings?.length && { warnings: plan.warnings }) };
    } catch (error) {
      if (stop) await stop().catch(() => {});
      else await cleanup?.().catch(() => {});
      if (retryRecordId) {
        const details = { ...(isVortexError(error) && error.details), recordId: retryRecordId };
        if (isVortexError(error)) throw new VortexError(error.code, error.message, details);
        throw unavailable("The terminal could not be moved. Resume it from the original record.", details);
      }
      throw error;
    }
  }

  async dispose() {
    this.closing = true;
    this.terminalAppsInFlight = undefined;
    this.terminalAppsCache = undefined;
    await Promise.allSettled([...this.opening]);
    await Promise.allSettled([...this.external].map(stop => stop()));
    await this.services.pty.disposeAll();
    await Promise.allSettled([...this.tui.values()].map(lease => lease.done ?? lease.cleanup()));
    this.tui.clear();
  }
}
