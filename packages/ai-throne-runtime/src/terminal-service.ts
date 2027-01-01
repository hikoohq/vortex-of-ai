import { homedir } from "node:os";
import { basename } from "node:path";
import {
  busy, callerKey, EXECUTION_PERMISSION_MODES, EXTERNAL_TERMINAL_APP_IDS, failedPrecondition, forbidden, invalidArgument, isVortexError, notFound, unavailable,
  supportsOsWorkspaceWriteBoundary, TERMINAL_TUI_EXITED_EVENT, VortexError,
  type ExternalOpenTuiResult, type HarnessAdapter, type HarnessTuiConnection, type RpcCallContext, type RpcHandler,
  type TerminalAppsResult, type TerminalExitEvent, type TerminalKillResult, type TerminalTuiExitedEvent, type WorkbenchLaunchTarget, type WorkbenchOpenTuiInput,
} from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime, SessionPlan } from "@hikoo-core/ai-chase-runtime";
import { probeWorkspaceSandbox, readCatalog } from "@hikoo-core/ai-scroll-spec";
import { parseWithSchema, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import type { CORE_TERMINAL_POLICY } from "./core-policy.js";
import { prepareHarnessEgress } from "./harness-egress.js";
import { prepareWorkspaceSandbox } from "./harness-workspace-sandbox.js";
import { openExternalAt, resolveTerminalCwd } from "./locations.js";
import { defaultLogger } from "./plugin-logger.js";
import type { EmbeddedTerminals } from "./pty-manager.js";
import { defaultTerminalShell, defaultTerminalShellArgs } from "./pty-session.js";
import { resolveWorkspaceSandbox, type Services as SessionServices } from "./session-helpers.js";
import type { SessionPlanner } from "./sessions.js";
import { discoverTerminalApps, openExternalTui, resolveTerminalApp, terminalAppsResult } from "./terminal-apps.js";
import { prepareTuiLaunch, withoutSandboxMarkers } from "./tui-launch.js";

const id = z.string().min(1);
const terminalIdInput = z.strictObject({ terminalId: id });
const attachId = id.optional();
const ackInput = z.strictObject({
  terminalId: id.optional(), attachId, bytes: z.number().int().positive().max(16 * 1024 * 1024).optional(), release: z.boolean().optional(),
});
const dimensions = { cols: z.number(), rows: z.number() };
const shellFields = { cwd: id.optional(), title: id.optional(), cols: dimensions.cols.optional(), rows: dimensions.rows.optional() };
const openInput = z.strictObject({
  ...shellFields,
  kind: z.literal("shell").optional(),
  command: id.optional(), args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(), focus: z.boolean().optional(),
});
const tuiInput = z.strictObject({
  workspaceId: hikooIdSchema.optional(), memberId: hikooIdSchema.optional(), relayThreadId: hikooIdSchema.optional(), secretaryId: hikooIdSchema.optional(),
  recordId: id.optional(), sessionId: id.optional(), title: id.optional(),
  identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional(), cwd: id.optional(), hostMcp: z.unknown().optional(),
  permissionMode: z.enum(EXECUTION_PERMISSION_MODES).optional(), sandbox: z.unknown().optional(),
});
const isolationField = { workspaceIsolation: z.boolean().optional() };
const launchFields = { cwd: id, nativeSessionId: id.optional(), pinnedSupplyId: id.optional(), ...isolationField };
const workbenchTarget = z.strictObject({ identity: hikooIdSchema, ...launchFields });
const workbenchHarness = z.strictObject({ harness: hikooIdSchema, ...launchFields });
const recordTarget = z.strictObject({ recordId: id, ...isolationField });
const surface = { surface: z.literal("workbench") };
const paneFields = { cliGroupId: hikooIdSchema.optional(), cliPaneId: hikooIdSchema.optional() };
const workbenchFields = { ...surface, ...paneFields };
const workbenchShellFields = { ...workbenchFields, ...isolationField };
const uiWorkbenchShellInput = z.strictObject({ ...shellFields, ...workbenchShellFields });
const hostWorkbenchShellInput = openInput.extend(workbenchShellFields);
const workbenchInput = z.union([
  workbenchTarget.extend(workbenchFields), workbenchHarness.extend(workbenchFields), recordTarget.extend(workbenchFields),
]);
const externalApp = { terminalApp: z.enum(["auto", ...EXTERNAL_TERMINAL_APP_IDS]) };
const externalInput = z.union([
  workbenchTarget.extend(externalApp), workbenchHarness.extend(externalApp),
  recordTarget.extend(externalApp), terminalIdInput.extend({ ...externalApp, ...isolationField }),
]);
const workbenchCaller = { callerId: "vortex.core", callerKind: "plugin" } as const satisfies RpcCallContext;
const TERMINAL_APPS_TTL_MS = 30_000;

const isMainHost = (caller?: RpcCallContext) => caller?.callerKind === "host" && caller.windowKind !== "standalone";

export interface TerminalServices extends EmbeddedTerminals {
  chase: Pick<ChaseRuntime, "tuiConnection" | "tuiPlan" | "reserveTui">;
  publish(topic: typeof TERMINAL_TUI_EXITED_EVENT, payload: TerminalTuiExitedEvent, owner: string): void;
  publish(topic: "opendata.changed", payload: { kind: "session"; recordId?: string }, owner?: undefined): void;
  shellSandbox?: Pick<SessionServices, "home" | "network" | "listWorkspacePorts"> & { runtimeDir?: string };
}
type TerminalLease = { owner: string; releasePlan?: SessionPlan["release"]; cleanup(): Promise<void>; done?: Promise<void>;
  boundMeta?: TerminalTuiExitedEvent["meta"]; ampInput?: "empty" | "typing" | "submitted" };

function remoteTerminalPeer(caller: RpcCallContext | undefined) {
  const peer = caller?.terminalPeer;
  return peer?.connectionId.startsWith("remote:") ? peer : undefined;
}

export class TerminalService {
  private readonly leases = new Map<string, TerminalLease>();
  private readonly opening = new Set<Promise<unknown>>();
  private readonly transfers = new Set<string>();
  private closing = false;
  private readonly external = new Set<() => Promise<void>>();
  private terminalAppsInFlight?: Promise<TerminalAppsResult>;
  private terminalAppsCache?: { result: TerminalAppsResult; expiresAt: number };

  constructor(private readonly services: TerminalServices, private readonly planner: Pick<SessionPlanner, "plan" | "requireCurrentTuiPermission" | "touchStandaloneRecord">,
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
    const peer = remoteTerminalPeer(caller);
    if (peer && attachId && !this.services.pty.ownsAttachment(terminalId, attachId, peer)) {
      throw forbidden("This page does not own the terminal attachment.");
    }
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
      "terminal.open": async (p, c) => {
        if (p.surface !== "workbench" && isMainHost(c))
          return { session: await pty.open({ ...parseWithSchema(openInput, p, "terminal.open"), kind: "shell" }) };
        this.assertWorkbench(c);
        const shape = isMainHost(c) ? hostWorkbenchShellInput : uiWorkbenchShellInput;
        const options = parseWithSchema(shape, p, "terminal.open");
        return { session: await this.track(() => this.openWorkbenchShell(options, c)) };
      },
      "terminal.write": async (p, c) => {
        const { terminalId, data, attachId: attachment } = parseWithSchema(terminalIdInput.extend({ data: z.string(), attachId }), p, "terminal.write");
        this.assertDataOwner(c, terminalId, attachment);
        const lease = this.leases.get(terminalId);
        await pty.write(terminalId, data);
        if (lease?.ampInput === "empty" && (data.startsWith("\x1b[200~") || /^[^\x00-\x20\x7f]/u.test(data)))
          lease.ampInput = "typing";
        if (lease?.ampInput === "typing" && /[\r\n]$/.test(data)) lease.ampInput = "submitted";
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
        const lease = this.leases.get(terminalId);
        if (pty.info(terminalId)?.meta?.workbench) {
          this.assertWorkbench(c);
          if (attachment) this.assertDataOwner(c, terminalId, attachment);
        } else if (!(c?.callerKind === "host" && c.windowKind !== "standalone") && lease?.owner !== callerKey(c!))
          throw forbidden("Only the host or the TUI owner may close this terminal.");
        await pty.kill(terminalId, signal);
        try { await lease?.done; }
        finally { this.leases.delete(terminalId); }
        return { killed: true, ...(lease?.boundMeta && { meta: lease.boundMeta }) } satisfies TerminalKillResult;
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
        const workbench = pty.info(terminalId)?.meta?.workbench;
        if (workbench) {
          this.assertWorkbench(c);
          if (!c?.terminalPeer) throw forbidden("The workbench requires an authenticated terminal peer.");
        } else this.assertLegacyOwner(c, terminalId);
        const peer = remoteTerminalPeer(c);
        const previous = peer && pty.attachmentFor(terminalId, peer);
        if (previous) pty.detach(terminalId, previous);
        return pty.attach(terminalId, workbench ? c?.terminalPeer : peer);
      },
      "terminal.ack": (p, c) => {
        const { terminalId, attachId: attachment, bytes, release } = parseWithSchema(ackInput, p, "terminal.ack");
        if (release && terminalId === undefined && !attachment) {
          if (c?.callerKind !== "host" && !this.canUseWorkbench(c)) throw invalidArgument("Expected terminalId.");
          if (c?.terminalPeer && (c.terminalPeer.webContentsId !== undefined || remoteTerminalPeer(c))) pty.detachPeer(c.terminalPeer);
          else if (isMainHost(c)) pty.detach();
          return;
        }
        if (!terminalId) throw invalidArgument("Expected terminalId.");
        this.assertDataOwner(c, terminalId, attachment);
        const peer = remoteTerminalPeer(c);
        const scoped = attachment ?? (peer && pty.attachmentFor(terminalId, peer));
        if (peer && !scoped) return;
        if (release) return pty.detach(terminalId, scoped);
        if (bytes === undefined) throw invalidArgument("Expected bytes.");
        pty.ack(terminalId, bytes, scoped);
      },
      "terminal.openExternal": (p, c) => {
        const { cwd, terminalId } = parseWithSchema(z.strictObject({ cwd: id.optional(), terminalId: id.optional() }), p, "terminal.openExternal");
        if (cwd !== undefined && terminalId !== undefined) throw invalidArgument("Provide either terminalId or cwd.");
        const restricted = !isMainHost(c);
        if (restricted) this.assertWorkbench(c);
        if (terminalId === undefined) return openExternalAt(cwd ?? homedir());
        const session = pty.info(terminalId);
        if (!session) throw notFound("Terminal session does not exist.");
        if (restricted && !session.meta?.workbench) throw forbidden("Only workbench terminals can be opened externally from this page.");
        return openExternalAt(session.cwd);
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
    return this.withTerminalCapabilities();
  }

  private async withTerminalCapabilities(): Promise<TerminalAppsResult> {
    const { pty } = this.services;
    const probe = pty.platform === "win32" ? await probeWorkspaceSandbox(pty.platform) : undefined;
    const workspaceSandbox = probe && {
      supported: probe.supported, writeBoundary: probe.writeBoundaryLevel, processTreeIsolated: probe.processTreeIsolated,
      proxyEnforced: probe.proxyEnforced, ...(probe.reason && { reason: probe.reason }),
    };
    const cached = this.terminalAppsCache;
    if (cached && cached.expiresAt > Date.now() && cached.result.embeddedSupported === pty.supported &&
        cached.result.workspaceSandbox?.processTreeIsolated === workspaceSandbox?.processTreeIsolated) return cached.result;
    this.terminalAppsCache = undefined;
    return this.terminalAppsInFlight ??= this.discoverApps().then(apps => {
      const result = terminalAppsResult(apps, pty.platform, {
        embeddedSupported: pty.supported, ...(pty.unavailableReason && { embeddedUnavailableReason: pty.unavailableReason }),
        ...(workspaceSandbox && { workspaceSandbox }),
      });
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

  private releaseLease(terminalId: string, lease: TerminalLease, released?: () => void | Promise<void>) {
    const done = lease.done = lease.cleanup().finally(released).finally(() => {
      if (this.leases.get(terminalId) === lease) this.leases.delete(terminalId);
    });
    void done.catch(() => {});
  }

  private async openWorkbenchShell(
    { surface: _, workspaceIsolation, cliGroupId, cliPaneId, ...input }: z.infer<typeof hostWorkbenchShellInput>,
    caller: RpcCallContext,
  ) {
    const { pty, shellSandbox } = this.services;
    pty.assertSupported();
    const cwd = await resolveTerminalCwd(input.cwd ?? homedir());
    const meta = { workbench: true as const, ...(cliGroupId && { cliGroupId }), ...(cliPaneId && { cliPaneId }),
      ...(workspaceIsolation && { workspaceIsolation }) };
    const options = { ...input, cwd, kind: "shell" as const, focus: false, meta };
    if (!workspaceIsolation) return pty.open(options);
    if (!shellSandbox || !supportsOsWorkspaceWriteBoundary(pty.platform))
      throw failedPrecondition("The shell workspace sandbox is unavailable.", { code: "WORKSPACE_SANDBOX_UNAVAILABLE" });

    const { home, network, runtimeDir, listWorkspacePorts } = shellSandbox;
    const scope = await resolveWorkspaceSandbox(home, cwd, (await readCatalog(home, ["workspace"])).resources);
    const command = input.command ?? defaultTerminalShell(pty.platform);
    const args = input.args ?? (input.command ? [] : defaultTerminalShellArgs(command, pty.platform));
    const workspace = await prepareWorkspaceSandbox(scope.root, scope.workspace, "shell", undefined, { env: input.env },
      home, this.privateRoot, "cli", false, false, undefined, { ...scope, ephemeralTemp: true, runtimeDir });
    const egress = await prepareHarnessEgress(network, command, "cli", workspace.environment, this.privateRoot, {
      workspace, spawnPrefix: true, proxyPolicy: { policy: scope.policy, readPolicy: scope.readPolicy,
        listLocalPorts: async () => (await Promise.all(scope.workspaceIds.map(id => listWorkspacePorts?.(id) ?? [])))
          .flatMap(leases => leases.map(({ port }) => port)),
      },
    });
    const lease: TerminalLease = { owner: callerKey(caller), cleanup: egress.release };
    try {
      const env = egress.environment.env;
      const launcher = env?.HIKOO_SANDBOX_EXEC;
      if (!launcher || env?.HIKOO_SANDBOX_WRITE_BOUNDARY !== "1")
        throw failedPrecondition(egress.warning?.message ?? "The shell workspace sandbox is unavailable.",
          { code: "WORKSPACE_SANDBOX_UNAVAILABLE" });
      const session = await pty.open({ ...options, title: input.title ?? basename(command),
        command: launcher, args: [command, ...args], env: withoutSandboxMarkers(env),
      }, ({ terminalId }) => this.releaseLease(terminalId, lease));
      if (!lease.done) this.leases.set(session.terminalId, lease);
      return session;
    } catch (error) {
      await lease.cleanup().catch(() => {});
      throw error;
    }
  }

  private async prepare(plan: SessionPlan, connection?: HarnessTuiConnection | null, discoverNativeSession = false) {
    let adapter: HarnessAdapter;
    try { adapter = this.adapterFor(plan.targetId); }
    catch (error) {
      await Promise.resolve().then(() => plan.release?.()).catch(() => {});
      throw error;
    }
    return prepareTuiLaunch(plan, adapter, connection, discoverNativeSession);
  }

  private async openTui(input: z.infer<typeof tuiInput> & { nativeSessionId?: string } &
    { pinnedSupplyId?: string } & Pick<WorkbenchOpenTuiInput, "cliGroupId" | "cliPaneId" | "workspaceIsolation">, caller: RpcCallContext, workbench = false) {
    this.services.pty.assertSupported();
    const { workspaceId, memberId, relayThreadId, secretaryId, recordId, sessionId, title, permissionMode,
      sandbox, workspaceIsolation, cliGroupId, cliPaneId, ...target } = input;
    if (Boolean(workspaceId) !== Boolean(memberId || relayThreadId) || (memberId && relayThreadId) || (workspaceId && secretaryId))
      throw invalidArgument("Expected a member, a relay thread, a secretary or an unbound target.");
    if (sandbox !== undefined && memberId)
      throw invalidArgument("成员会话使用所属工作区的沙箱策略。", { code: "INVALID_SESSION_SANDBOX" });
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
      ...(sandbox !== undefined && { sandbox }),
      ...(workspaceIsolation !== undefined && { workspaceIsolation }),
    };
    const plan = live ?? await this.planner.plan(targetParams, workbench && !recordId ? workbenchCaller : caller,
      workbench ? recordId ? "workbenchResume" : "workbenchOpen" : recordId ? "resume" : member ? "openMember" : "open");
    const newThread = !live && plan.options.action === "new";
    const successor = newThread && !workbench && !!recordId && !!plan.recordId && plan.recordId !== recordId;
    const discover = newThread && Boolean(plan.bindNative);
    const prepared = await this.prepare(plan, live ? connection : null, discover);
    const nativeSessionId = prepared.launch.meta?.nativeSessionId;
    const pane = { ...(cliGroupId && { cliGroupId }), ...(cliPaneId && { cliPaneId }) };
    const meta = { ...prepared.launch.meta, ...(workbench ? { ...plan.workbenchMeta, ...pane, workbench: true as const } : { inline: true }), ...member,
      ...(relayThreadId && { workspaceId, relayThreadId }), ...(secretaryId && { secretaryId }) };
    let releaseNative: (() => void) | undefined, stopDiscovery: (() => Promise<void>) | undefined;
    let offInvalidated: (() => void) | undefined, terminalId: string | undefined;
    let released: Promise<void> | undefined;
    const lease: TerminalLease = { owner, releasePlan: plan.release, cleanup: () => released ??= Promise.resolve()
      .then(() => offInvalidated?.()).finally(() => stopDiscovery?.()).finally(prepared.cleanup).finally(() => releaseNative?.()) };
    if (discover && plan.targetId === "amp-cli") lease.ampInput = "empty";
    let earlyExit: TerminalExitEvent | undefined, committed = false;
    const complete = (event: TerminalExitEvent) => {
      // A short CLI can exit before commitOpen and installation of the final probe.
      if (discover && !committed) { earlyExit = event; return; }
      const { terminalId, exitCode, signal } = event;
      this.releaseLease(terminalId, lease, async () => {
        if (workbench) return this.finishResume(plan);
        if (successor && !lease.boundMeta) await plan.rollbackOpen?.().catch(error =>
          defaultLogger("terminal").warn("Could not discard the unbound successor", { terminalId, message: String(error) }));
        if (caller.callerKind === "plugin") this.services.publish(TERMINAL_TUI_EXITED_EVENT,
          { terminalId, exitCode, signal, meta: lease.boundMeta ?? (successor ? { ...meta, recordId: undefined } : meta) }, owner);
      });
    };
    try {
      if (successor && !nativeSessionId && !prepared.discoverNativeSession)
        throw failedPrecondition("The adapter cannot identify the new terminal session after a supply switch.");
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
      if (!lease.done) this.leases.set(terminalId, lease);
      if (invalidated || this.closing) throw unavailable(invalidated ?? "Terminal service is shutting down.");
      if (!live && nativeSessionId && (newThread || !recordId || plan.recordId !== recordId)) await plan.bindNative?.(nativeSessionId);
      if (!live) await plan.commitOpen?.(() => {
        if (invalidated || this.closing) throw unavailable(invalidated ?? "Terminal service is shutting down.");
      });
      if (discover && nativeSessionId) lease.boundMeta = meta;
      if (!lease.done && prepared.discoverNativeSession && plan.bindNative)
        stopDiscovery = this.watchNativeSession(terminalId, plan, prepared.discoverNativeSession, id => {
          lease.boundMeta = { ...meta, nativeSessionId: id };
        });
      committed = true;
      if (earlyExit) complete(earlyExit);
      if (workbench && plan.recordId && plan.options.action === "resume") this.logResume(plan.recordId, caller);
      return { session, mode: prepared.mode, nativeSessionId: nativeSessionId ?? null,
        ...(plan.warnings?.length && { warnings: plan.warnings }) };
    } catch (error) {
      if (terminalId) {
        await pty.kill(terminalId).catch(() => {});
        this.leases.delete(terminalId);
      }
      await lease.cleanup().catch(() => {});
      if (!live) await plan.rollbackOpen?.().catch(() => {});
      throw error;
    }
  }

  private watchNativeSession(terminalId: string, plan: SessionPlan, discover: () => Promise<string | undefined>, bound?: (id: string) => void) {
    const { pty, chase } = this.services;
    let timer: ReturnType<typeof setTimeout> | undefined, pending: Promise<void> | undefined;
    let release: (() => void) | undefined, stopped = false, dirty = false;
    const stop = () => { stopped = true; clearTimeout(timer); off(); };
    const probe = async (final = false) => {
      // Another terminal in the same project can create a thread while this one is blank.
      if (plan.targetId === "amp-cli" && this.leases.get(terminalId)?.ampInput !== "submitted") return;
      const id = await discover();
      if (!id || (!final && (stopped || pty.info(terminalId)?.status !== "running"))) return;
      const reserved = chase.reserveTui(plan.targetId, id);
      try { await plan.bindNative!(id); }
      catch (error) { reserved(); throw error; }
      release = reserved;
      stop();
      bound?.(id);
      if (!final) pty.bindNativeSession(terminalId, id);
    };
    const warn = (error: unknown) => defaultLogger("terminal").warn("Could not bind terminal session", { terminalId, message: String(error) });
    // Coalesce activity transitions. A quiet terminal with no thread holds no outstanding RPC.
    const schedule = (retry = false) => {
      if (stopped || timer) return;
      if (pending) { dirty = true; return; }
      timer = setTimeout(() => {
        timer = undefined;
        pending = probe().catch(warn).finally(() => {
          pending = undefined;
          if (dirty) { dirty = false; schedule(); }
          else if (!retry) schedule(true); // The rollout can be flushed after the output.
        });
      }, retry ? 1500 : 300);
      timer.unref();
    };
    const off = pty.onState(event => {
      if (event.terminalId === terminalId && event.activity !== "exited") schedule();
    });
    schedule();
    return async () => {
      stop();
      await pending;
      if (bound && !release) await probe(true).catch(warn);
      release?.();
    };
  }

  private async finishResume(plan: SessionPlan) {
    if (plan.options.action !== "resume" || !plan.recordId) return;
    if (plan.usageAttribution?.memberId) {
      this.services.publish("opendata.changed", { kind: "session", recordId: plan.recordId });
      return;
    }
    try {
      if (await this.planner.touchStandaloneRecord(plan.recordId))
        this.services.publish("opendata.changed", { kind: "session" });
    } catch (error) {
      defaultLogger("terminal").warn("Could not update resumed session", { recordId: plan.recordId, message: String(error) });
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
    let originalNativeId: string | undefined;
    if ("terminalId" in source) {
      const session = pty.info(source.terminalId);
      if (!session?.meta?.workbench) throw notFound("Workbench terminal not found.");
      if (!session.meta.recordId || !session.meta.nativeSessionId) {
        throw failedPrecondition("The native session ID is not available for migration.");
      }
      originalNativeId = session.meta.nativeSessionId;
      target = { recordId: session.meta.recordId, ...(source.workspaceIsolation !== undefined && { workspaceIsolation: source.workspaceIsolation }) };
    } else target = source;
    const retryRecordId = "recordId" in target ? target.recordId : undefined;
    const lease = terminalId ? this.leases.get(terminalId) : undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let stop: (() => Promise<void>) | undefined;
    let rollback: SessionPlan["rollbackOpen"];
    try {
      const app = resolveTerminalApp(await this.discoverApps(), terminalApp);
      const plan = retryRecordId ? await this.planner.plan(target, caller, "workbenchResume", lease?.releasePlan)
        : await this.planner.plan(target, workbenchCaller, "workbenchOpen");
      if (terminalId) {
        cleanup = plan.release;
        if (plan.options.action !== "resume" || plan.recordId !== retryRecordId || plan.options.nativeSessionId !== originalNativeId)
          throw failedPrecondition("The original terminal session could not be resumed.");
        // Finish removing the old profile mounts before the adapter can install new ones.
        await pty.stop(terminalId);
        await lease?.done;
        cleanup = undefined; // prepare takes ownership of plan.release, including on failure.
      }
      const prepared = await this.prepare(plan);
      rollback = plan.rollbackOpen;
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
      if (terminalId && nativeSessionId !== originalNativeId)
        throw failedPrecondition("The original terminal session could not be resumed.");
      const launched = await openExternalTui(this.privateRoot, app, prepared.launch, async () => {
        check();
        if (nativeSessionId) release = chase.reserveTui(plan.targetId, nativeSessionId);
      });
      const completion = launched.done.finally(cleanup).finally(() => this.finishResume(plan));
      stop = async () => { try { await launched.stop(); } finally { await completion; } };
      this.external.add(stop);
      const forget = () => { this.external.delete(stop!); };
      completion.then(forget, forget);
      check();
      if (nativeSessionId && recordId !== retryRecordId) await plan.bindNative?.(nativeSessionId);
      await plan.commitOpen?.(check);
      check();
      if (terminalId) await pty.kill(terminalId);
      if (plan.options.action === "resume") this.logResume(recordId, caller);
      return { opened: true, terminalApp: app.id, recordId, nativeSessionId,
        ...(plan.warnings?.length && { warnings: plan.warnings }) };
    } catch (error) {
      if (stop) await stop().catch(() => {});
      else await cleanup?.().catch(() => {});
      await rollback?.().catch(() => {});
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
    await Promise.allSettled([...this.leases.values()].map(lease => lease.done ?? lease.cleanup()));
    this.leases.clear();
  }
}
