import {
  isValidHikooId,
  type CoreIdentityRef,
  type ExternalOpenTuiInput,
  type ExternalTerminalAppId,
  type TerminalExitEvent,
  type TerminalSessionInfo,
  type TerminalSessionMeta,
  type TerminalStateEvent,
  type WorkbenchOpenTuiInput,
} from "@hikoo-core/ai-law-contracts";
import { formatShortDirectoryName } from "../react/identity-workbench/model.js";

export type WorkbenchTerminalMeta = TerminalSessionMeta;
export type WorkbenchTerminalSession = TerminalSessionInfo;

export interface CliWorkbenchLaunchIntent {
  seq: number;
  cwd?: string;
  harnessId?: string;
  action?: string;
  /** True only for explicit host-initiated onboarding actions; plugin shell.navigate sets false to prefill without auto-spawning. */
  allowAutoLaunch?: boolean;
}

export interface CliLoginRedirectTarget {
  identityId?: string;
  harnessId?: string;
}

/** Validates that a user-entered working directory string is a safe, well-formed absolute path before launch. */
export function isValidAbsoluteCwdFormat(raw: string | undefined | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || raw.length > 1024) return false;
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw)) return false;
  return /^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(trimmed);
}

/** Extracts login-redirect metadata when a launch fails with `LOGIN_REQUIRED`. */
export function extractLoginRequiredTarget(
  error: unknown,
  fallback?: CliLoginRedirectTarget,
): CliLoginRedirectTarget | null {
  const err = error as { details?: Record<string, unknown> } | null | undefined;
  const code = typeof err?.details?.code === "string" ? err.details.code : undefined;
  if (code !== "LOGIN_REQUIRED") return null;
  return {
    ...(fallback?.harnessId ? { harnessId: fallback.harnessId } : {}),
    ...(fallback?.identityId ? { identityId: fallback.identityId } : {}),
  };
}

/** Prioritizes the real parent harness ID over a derived identity ID for account-pool login navigation. */
export function resolveLoginNavItemId(target: CliLoginRedirectTarget | null | undefined): string | undefined {
  if (!target) return undefined;
  return target.harnessId?.trim() || target.identityId?.trim() || undefined;
}

export interface CliLaunchCardCandidate {
  key: string;
  harnessId?: string;
  tuiSupported: boolean;
  desktopSupported?: boolean;
}

export interface CliLaunchCardPartition<T extends CliLaunchCardCandidate> {
  launchable: T[];
  desktopOnlyCount: number;
  unsupportedCount: number;
}

export function partitionCliLaunchCards<T extends CliLaunchCardCandidate>(
  cards: readonly T[],
  maxVisible = 6,
): CliLaunchCardPartition<T> {
  const launchableAll: T[] = [];
  let desktopOnlyCount = 0;
  let unsupportedCount = 0;
  for (const card of cards) {
    if (card.tuiSupported) {
      launchableAll.push(card);
    } else if (card.desktopSupported) {
      desktopOnlyCount += 1;
    } else {
      unsupportedCount += 1;
    }
  }
  return {
    launchable: launchableAll.slice(0, Math.max(0, maxVisible)),
    desktopOnlyCount,
    unsupportedCount,
  };
}

export type CliWorkbenchLaunchPlan =
  | { kind: "noop" }
  | { kind: "open-quick-launch"; cwd?: string; seedHarnessId?: string }
  | { kind: "auto-launch"; cwd: string; cardKey: string; harnessId: string }
  | { kind: "highlight-empty"; cwd?: string; highlightCardKey?: string; unsupportedHarnessId?: string };

function launchCardRank(card: CliLaunchCardCandidate, harnessId: string): number {
  if (card.key === "harness:" + harnessId) return 0;
  return card.harnessId === harnessId ? 1 : 2;
}

export function reorderCardsForPreferredHarness<T extends CliLaunchCardCandidate>(
  cards: readonly T[],
  preferredHarnessId?: string | null,
): T[] {
  return preferredHarnessId
    ? [...cards].sort((a, b) => launchCardRank(a, preferredHarnessId) - launchCardRank(b, preferredHarnessId))
    : [...cards];
}

export function planCliWorkbenchLaunchIntent({ intent, lastHandledSeq, sessionCount, cards, identitiesLoaded, sessionsLoaded = true, embeddedTerminalSupported = true }: {
  intent?: CliWorkbenchLaunchIntent | null;
  lastHandledSeq: number | null;
  sessionCount: number;
  cards: readonly CliLaunchCardCandidate[];
  identitiesLoaded: boolean;
  sessionsLoaded?: boolean;
  embeddedTerminalSupported?: boolean;
}): { nextHandledSeq: number | null; plan: CliWorkbenchLaunchPlan } {
  if (!intent || intent.seq === lastHandledSeq) return { nextHandledSeq: lastHandledSeq, plan: { kind: "noop" } };
  if (!sessionsLoaded) return { nextHandledSeq: lastHandledSeq, plan: { kind: "noop" } };

  const { seq, cwd: rawCwd } = intent;
  const harnessId = isValidHikooId(intent.harnessId) ? intent.harnessId : undefined;
  const trimmedCwd = rawCwd?.trim();
  const cwd = rawCwd && trimmedCwd && rawCwd.length <= 1024 &&
    !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(rawCwd) && /^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(trimmedCwd)
    ? trimmedCwd : undefined;
  const cwdPrefill = cwd ? { cwd } : {};
  const card = harnessId ? cards.find((item) => launchCardRank(item, harnessId) === 0) ??
    cards.find((item) => launchCardRank(item, harnessId) === 1) : undefined;

  if (sessionCount > 0) {
    const seedHarnessId = harnessId && (!identitiesLoaded || card?.tuiSupported === true) ? harnessId : undefined;
    return { nextHandledSeq: seq, plan: { kind: "open-quick-launch", ...cwdPrefill, ...(seedHarnessId && { seedHarnessId }) } };
  }
  if (harnessId && !identitiesLoaded) {
    return { nextHandledSeq: lastHandledSeq, plan: { kind: "noop" } };
  }
  if (sessionCount === 0 && intent.action === "write-code" && intent.allowAutoLaunch !== false && cwd && harnessId) {
    if (card?.tuiSupported) {
      if (!embeddedTerminalSupported) {
        return { nextHandledSeq: seq, plan: { kind: "open-quick-launch", cwd, seedHarnessId: harnessId } };
      }
      return { nextHandledSeq: seq, plan: { kind: "auto-launch", cwd, cardKey: card.key, harnessId } };
    }
  }
  return {
    nextHandledSeq: seq,
    plan: {
      kind: "highlight-empty",
      ...cwdPrefill,
      ...(card && { highlightCardKey: card.key }),
      ...(card?.tuiSupported === false && { unsupportedHarnessId: harnessId }),
    },
  };
}

export function isWorkbenchTerminalSession(
  session: Pick<WorkbenchTerminalSession, "meta"> | null | undefined,
): boolean {
  return Boolean(session?.meta?.workbench === true);
}

export function resolveSessionWorkspaceIsolation(
  session: Pick<WorkbenchTerminalSession, "meta"> | null | undefined,
): boolean {
  return session?.meta?.workspaceIsolation === true;
}

export type WorkbenchDirectLaunchRequest =
  | { method: "sessions.openTui"; params: WorkbenchOpenTuiInput }
  | { method: "sessions.openTuiExternal"; params: ExternalOpenTuiInput };

export function buildWorkbenchDirectLaunchRequest(input: {
  embeddedSupported: boolean;
  externalTerminalApp?: "auto" | ExternalTerminalAppId;
  targetRef: CoreIdentityRef;
  cwd: string;
  workspaceIsolation?: boolean;
}): WorkbenchDirectLaunchRequest {
  const isolation = input.workspaceIsolation === true ? { workspaceIsolation: true as const } : {};
  if (!input.embeddedSupported) {
    return {
      method: "sessions.openTuiExternal",
      params: {
        terminalApp: input.externalTerminalApp ?? "auto",
        ...input.targetRef,
        cwd: input.cwd,
        ...isolation,
      },
    };
  }
  return {
    method: "sessions.openTui",
    params: {
      surface: "workbench",
      ...input.targetRef,
      cwd: input.cwd,
      ...isolation,
    },
  };
}

export function buildWorkbenchRelaunchRequest(
  session: Pick<WorkbenchTerminalSession, "cwd" | "meta">,
  targetRef: CoreIdentityRef,
  fallbackIsolation?: boolean,
): WorkbenchOpenTuiInput {
  const isolated = resolveSessionWorkspaceIsolation(session) || fallbackIsolation === true;
  return {
    surface: "workbench",
    ...targetRef,
    cwd: session.cwd,
    ...(isolated ? { workspaceIsolation: true } : {}),
  };
}

export function countRunningWorkbenchSessions(
  sessions: readonly WorkbenchTerminalSession[],
): number {
  let count = 0;
  for (const session of sessions) {
    if (isWorkbenchTerminalSession(session) && session.status === "running") {
      count += 1;
    }
  }
  return count;
}

export function upsertWorkbenchSession(
  prev: readonly WorkbenchTerminalSession[],
  incoming: WorkbenchTerminalSession,
): WorkbenchTerminalSession[] {
  if (!isWorkbenchTerminalSession(incoming)) return [...prev];
  const idx = prev.findIndex((item) => item.terminalId === incoming.terminalId);
  if (idx === -1) return [...prev, incoming];
  const next = prev.slice();
  next[idx] = { ...next[idx], ...incoming };
  return next;
}

export function mergeWorkbenchSessionList(
  prev: readonly WorkbenchTerminalSession[],
  fetched: readonly WorkbenchTerminalSession[],
  dismissedIds: ReadonlySet<string>,
  options: { authoritative?: boolean } = {},
): WorkbenchTerminalSession[] {
  const prevById = new Map(prev.map((item) => [item.terminalId, item]));
  const byId = new Map<string, WorkbenchTerminalSession>();
  for (const session of fetched) {
    if (!isWorkbenchTerminalSession(session) || dismissedIds.has(session.terminalId)) continue;
    const local = prevById.get(session.terminalId);
    const preservedNativeId =
      !session.meta?.nativeSessionId &&
      session.status === "running" &&
      local?.status === "running" &&
      local.meta?.nativeSessionId &&
      Boolean(session.meta?.recordId && local.meta.recordId === session.meta.recordId)
        ? local.meta.nativeSessionId
        : undefined;
    byId.set(
      session.terminalId,
      preservedNativeId
        ? { ...session, meta: { ...session.meta, nativeSessionId: preservedNativeId } }
        : session,
    );
  }
  if (!options.authoritative) {
    // Keep recently exited sessions in local view until user manually closes the capsule.
    for (const local of prev) {
      if (
        isWorkbenchTerminalSession(local) &&
        local.status === "exited" &&
        !dismissedIds.has(local.terminalId) &&
        !byId.has(local.terminalId)
      ) {
        byId.set(local.terminalId, local);
      }
    }
  }
  return [...byId.values()];
}

export type WorkbenchTerminalStateEvent = TerminalStateEvent & {
  nativeSessionId?: string;
};

export function applyWorkbenchSessionState(
  prev: readonly WorkbenchTerminalSession[],
  ev: WorkbenchTerminalStateEvent,
): WorkbenchTerminalSession[] {
  if (!ev?.terminalId || ev.workbench !== true) return prev as WorkbenchTerminalSession[];
  const idx = prev.findIndex((item) => item.terminalId === ev.terminalId);
  if (idx === -1) return prev as WorkbenchTerminalSession[];
  const cur = prev[idx]!;
  if (cur.status === "exited") return prev as WorkbenchTerminalSession[];
  const nextNativeId =
    typeof ev.nativeSessionId === "string" && ev.nativeSessionId.trim()
      ? ev.nativeSessionId.trim()
      : undefined;
  const nativeChanged = Boolean(nextNativeId && nextNativeId !== cur.meta?.nativeSessionId);
  const activityChanged = cur.activity !== ev.activity;
  const outputChanged = Boolean(ev.lastOutputAt && cur.lastOutputAt !== ev.lastOutputAt);
  if (!nativeChanged && !activityChanged && !outputChanged) return prev as WorkbenchTerminalSession[];
  const next = prev.slice();
  next[idx] = {
    ...cur,
    activity: ev.activity,
    ...(ev.lastOutputAt ? { lastOutputAt: ev.lastOutputAt } : {}),
    ...(nativeChanged ? { meta: { ...cur.meta, nativeSessionId: nextNativeId } } : {}),
  };
  return next;
}

export { classifyTerminalSeq, type TerminalSeqAction } from "../terminal-seq.js";

export function extractMigrationRetryRecordId(error: unknown, fallbackRecordId?: string): string | null {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  const fromError = typeof details?.recordId === "string" && details.recordId.trim() ? details.recordId.trim() : null;
  if (fromError) return fromError;
  return fallbackRecordId?.trim() || null;
}

export type MigrationRecoveryRequest =
  | { method: "sessions.openTui"; params: WorkbenchOpenTuiInput }
  | { method: "sessions.openTuiExternal"; params: ExternalOpenTuiInput };

export function buildMigrationRecoveryRequest(
  action: "resume" | "retryExternal",
  recordId: string,
  terminalApp: "auto" | ExternalTerminalAppId = "auto",
): MigrationRecoveryRequest {
  const trimmed = recordId.trim();
  if (action === "resume") {
    return { method: "sessions.openTui", params: { surface: "workbench", recordId: trimmed } };
  }
  return { method: "sessions.openTuiExternal", params: { terminalApp, recordId: trimmed } };
}

export type WorkbenchTerminalExitEvent = TerminalExitEvent & {
  workbench?: true;
  removed?: true;
};

export function markWorkbenchSessionExited(
  prev: readonly WorkbenchTerminalSession[],
  ev: WorkbenchTerminalExitEvent,
): WorkbenchTerminalSession[] {
  if (ev.removed === true) {
    return prev.filter((item) => item.terminalId !== ev.terminalId);
  }
  const idx = prev.findIndex((item) => item.terminalId === ev.terminalId);
  if (idx === -1) return [...prev];
  const next = prev.slice();
  next[idx] = {
    ...next[idx],
    status: "exited",
    exitCode: ev.exitCode,
    signal: ev.signal,
    exitedAt: ev.exitedAt,
  };
  return next;
}

export function removeWorkbenchSession(
  prev: readonly WorkbenchTerminalSession[],
  terminalId: string,
): WorkbenchTerminalSession[] {
  return prev.filter((item) => item.terminalId !== terminalId);
}

export function formatWorkbenchCapsuleLabel(session: WorkbenchTerminalSession): {
  identityLabel: string;
  dirShort: string;
  fullTooltip: string;
} {
  const identityLabel =
    session.meta?.identityName?.trim() ||
    session.meta?.identityId?.trim() ||
    session.meta?.harnessId?.trim() ||
    session.title ||
    "CLI";
  const dirShort = formatShortDirectoryName(session.cwd);
  const fullTooltip = session.cwd ? `${identityLabel} · ${session.cwd}` : identityLabel;
  return { identityLabel, dirShort, fullTooltip };
}

export interface TerminalResizeDims {
  cols: number;
  rows: number;
}

export const XTERM_MIN_COLS = 20;
export const XTERM_MIN_ROWS = 5;

export interface FittableXtermTarget {
  term: { resize(cols: number, rows: number): void };
  fit: { proposeDimensions(): { cols: number; rows: number } | undefined };
  host: { clientWidth: number; clientHeight: number };
  lastCols: number;
  lastRows: number;
}

/**
 * Pure local xterm fit helper (#9): resizes local xterm if needed and ALWAYS
 * returns the real fitted `(cols, rows)` even if local xterm already matched.
 */
export function fitXtermLocal(inst: FittableXtermTarget): TerminalResizeDims | null {
  if (inst.host.clientWidth < 40 || inst.host.clientHeight < 40) return null;
  const proposed = inst.fit.proposeDimensions();
  if (!proposed) return null;
  const cols = Math.max(XTERM_MIN_COLS, proposed.cols);
  const rows = Math.max(XTERM_MIN_ROWS, proposed.rows);
  if (cols !== inst.lastCols || rows !== inst.lastRows) {
    try {
      inst.term.resize(cols, rows);
    } catch {
      return null;
    }
    inst.lastCols = cols;
    inst.lastRows = rows;
  }
  return { cols, rows };
}

export interface TerminalResizeRequest extends TerminalResizeDims {
  terminalId: string;
  attachId?: string;
}

export interface TerminalResizeSyncController {
  onAttached(terminalId: string, attachId: string | null): void;
  onReleased(): void;
  sync(dims: TerminalResizeDims, options?: { force?: boolean }): boolean;
  getSynced(): TerminalResizeDims | null;
  isAttached(): boolean;
}

/**
 * Separates confirmed remote PTY dimensions from local xterm canvas size (#9).
 * - Never sends `terminal.resize` before `terminal.attach` has resolved.
 * - After attach, forces a sync with the real fitted `(cols, rows)` even if
 *   local xterm was already fitted before attach.
 * - Records `synced` dimensions strictly after the RPC resolves; failures stay
 *   unsynced so subsequent fits retry automatically.
 * - Coalesces overlapping resizes and flushes the latest pending dimensions.
 */
export function createTerminalResizeSync(
  sendResize: (payload: TerminalResizeRequest) => Promise<unknown>,
  onSynced?: (dims: TerminalResizeDims) => void,
): TerminalResizeSyncController {
  let attached = false;
  let activeTerminalId: string | null = null;
  let activeAttachId: string | null = null;
  let synced: TerminalResizeDims | null = null;
  let inFlight: TerminalResizeDims | null = null;
  let pending: TerminalResizeDims | null = null;
  let generation = 0;

  const same = (a: TerminalResizeDims | null, b: TerminalResizeDims | null): boolean =>
    Boolean(a && b && a.cols === b.cols && a.rows === b.rows);

  const sync = (dims: TerminalResizeDims, options?: { force?: boolean }): boolean => {
    if (!attached || !activeTerminalId) return false;
    const force = Boolean(options?.force);
    const target: TerminalResizeDims = { cols: dims.cols, rows: dims.rows };
    if (!force && !inFlight && same(synced, target)) return false;
    if (inFlight) {
      if (!force && same(inFlight, target)) {
        pending = null;
        return false;
      }
      pending = target;
      return true;
    }

    const gen = generation;
    const terminalId = activeTerminalId;
    const attachId = activeAttachId;
    inFlight = target;
    void Promise.resolve()
      .then(() =>
        sendResize({
          terminalId,
          cols: target.cols,
          rows: target.rows,
          ...(attachId ? { attachId } : {}),
        }),
      )
      .then(
        () => {
          if (gen !== generation) return;
          inFlight = null;
          synced = target;
          onSynced?.(target);
          if (pending && !same(pending, target)) {
            const next = pending;
            pending = null;
            sync(next);
          } else {
            pending = null;
          }
        },
        () => {
          if (gen !== generation) return;
          inFlight = null;
          if (pending && !same(pending, target)) {
            const next = pending;
            pending = null;
            sync(next);
          } else {
            pending = null;
          }
        },
      );
    return true;
  };

  return {
    onAttached(terminalId, attachId) {
      generation += 1;
      attached = true;
      activeTerminalId = terminalId;
      activeAttachId = attachId;
      synced = null;
      inFlight = null;
      pending = null;
    },
    onReleased() {
      generation += 1;
      attached = false;
      activeTerminalId = null;
      activeAttachId = null;
      synced = null;
      inFlight = null;
      pending = null;
    },
    sync,
    getSynced: () => (synced ? { ...synced } : null),
    isAttached: () => attached,
  };
}

export interface TerminalPanelResizeRegistry {
  fit(
    terminalId: string,
    inst: FittableXtermTarget,
    options?: { force?: boolean },
  ): TerminalResizeDims | null;
  onMounted(terminalId: string): void;
  markAttached(
    terminalId: string,
    attachId?: string | null,
    inst?: FittableXtermTarget | null,
    visible?: boolean,
  ): TerminalResizeDims | null;
  markReleased(terminalId?: string): void;
  dispose(terminalId: string): void;
  isAttached(terminalId: string): boolean;
  getSynced(terminalId: string): TerminalResizeDims | null;
}

/**
 * Per-terminal resize sync registry for multi-tab panels (e.g. TerminalPanel / TerminalDock).
 * Strictly enforces #9: zero `onResize` calls before real `markAttached` resolves,
 * and exactly one forced sync with real local `(cols, rows)` right after attach.
 */
export function createTerminalPanelResizeRegistry(
  sendResize: (payload: TerminalResizeRequest) => Promise<unknown>,
  onSynced?: (terminalId: string, dims: TerminalResizeDims) => void,
): TerminalPanelResizeRegistry {
  const controllers = new Map<string, TerminalResizeSyncController>();
  const attachedIds = new Map<string, string | null>();

  const getOrCreate = (terminalId: string): TerminalResizeSyncController => {
    let controller = controllers.get(terminalId);
    if (!controller) {
      controller = createTerminalResizeSync(sendResize, (dims) => onSynced?.(terminalId, dims));
      if (attachedIds.has(terminalId)) {
        controller.onAttached(terminalId, attachedIds.get(terminalId) ?? null);
      }
      controllers.set(terminalId, controller);
    }
    return controller;
  };

  const fit = (
    terminalId: string,
    inst: FittableXtermTarget,
    options?: { force?: boolean },
  ): TerminalResizeDims | null => {
    const dims = fitXtermLocal(inst);
    if (!dims) return null;
    getOrCreate(terminalId).sync(dims, options);
    return dims;
  };

  return {
    fit,
    onMounted(terminalId) {
      const controller = getOrCreate(terminalId);
      if (attachedIds.has(terminalId) && !controller.isAttached()) {
        controller.onAttached(terminalId, attachedIds.get(terminalId) ?? null);
      }
    },
    markAttached(terminalId, attachId = null, inst = null, visible = true) {
      attachedIds.set(terminalId, attachId ?? null);
      const controller = getOrCreate(terminalId);
      controller.onAttached(terminalId, attachId ?? null);
      if (inst && visible) {
        return fit(terminalId, inst, { force: true });
      }
      return null;
    },
    markReleased(terminalId) {
      if (terminalId !== undefined) {
        attachedIds.delete(terminalId);
        controllers.get(terminalId)?.onReleased();
        return;
      }
      attachedIds.clear();
      for (const controller of controllers.values()) {
        controller.onReleased();
      }
    },
    dispose(terminalId) {
      attachedIds.delete(terminalId);
      const controller = controllers.get(terminalId);
      if (controller) {
        controller.onReleased();
        controllers.delete(terminalId);
      }
    },
    isAttached(terminalId) {
      return controllers.get(terminalId)?.isAttached() ?? attachedIds.has(terminalId);
    },
    getSynced(terminalId) {
      return controllers.get(terminalId)?.getSynced() ?? null;
    },
  };
}

export type TerminalHostShortcutAction =
  | "zoom"
  | "split-right"
  | "split-down"
  | "focus-prev"
  | "focus-next";

export function matchTerminalHostShortcut(
  event: Pick<KeyboardEvent, "type" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code"> & {
    defaultPrevented?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  },
): TerminalHostShortcutAction | null {
  if (event.type !== "keydown" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  const hasHostMod =
    (event.metaKey && event.altKey && !event.ctrlKey) ||
    (event.ctrlKey && event.altKey && !event.metaKey);
  if (!hasHostMod) return null;
  if (!event.shiftKey && event.code === "Enter") return "zoom";
  if (!event.shiftKey && event.code === "KeyD") return "split-right";
  if (event.shiftKey && event.code === "KeyD") return "split-down";
  if (!event.shiftKey && event.code === "BracketLeft") return "focus-prev";
  if (!event.shiftKey && event.code === "BracketRight") return "focus-next";
  return null;
}

/** Only focus an embedded xterm instance when it is both visible and the active/focused pane. */
export function shouldFocusEmbeddedTerminal(visible: boolean, focused: boolean): boolean {
  return visible && focused;
}

export {
  isMacShortcutPlatform,
  isTerminalWorkbenchQuickSwitchShortcut,
  matchWorkbenchQuickSwitchDigit,
} from "../quick-switch-shortcut.js";
