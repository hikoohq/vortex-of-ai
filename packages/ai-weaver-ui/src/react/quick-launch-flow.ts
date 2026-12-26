import type {
  CoreIdentityRef,
  DefaultTerminalApp,
  TerminalAppsResult,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { isValidAbsoluteCwdFormat } from "../terminal/cli-workbench-model.js";
import type { NoticeTone } from "./controls.js";
import { extractVortexErrorCode } from "./errors.js";
import type { SelectOptionItem } from "./inputs.js";
import {
  evaluateQuickLaunchState,
  formatIdentityError,
  getIdentityLaunchRouteMode,
  getIdentityParentHarnessId,
  identityRefKey,
  normalizeToolsList,
  type IdentitySupplyMode,
  type IdentityWorkbenchItem,
  type QuickLaunchPrimaryMode,
} from "./identity-workbench/model.js";

type QuickLaunchState = ReturnType<typeof evaluateQuickLaunchState>;
import {
  desktopPureRouteBoundaryHint,
  desktopRouteBoundaryHint,
  tuiResumeUnsupportedHint,
  unifiedLaunchUnsupportedHint,
} from "./tui-support.js";

export interface RecentLaunchedIdentity {
  key: string;
  ref: CoreIdentityRef;
  name: string;
  harnessId?: string;
  avatar?: string;
  cwd: string;
  launchedAt: number;
}

const LAST_CWD_PREFIX = "hikoo.launch.lastCwd.";
const LAST_MODE_PREFIX = "hikoo.launch.lastMode.";
const LAST_GLOBAL_CWD_KEY = "hikoo.launch.lastGlobalCwd";
const LAST_IDENTITY_KEY = "hikoo.launch.lastIdentity";
const RECENT_IDENTITIES_KEY = "hikoo.launch.recentIdentities";
const MAX_RECENT_IDENTITIES = 8;

function readStorage(key: string): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "";
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (value) window.localStorage.setItem(key, value);
  } catch {
    // Ignore restricted storage errors.
  }
}

export function readLastLaunchIdentityKey(): string {
  return readStorage(LAST_IDENTITY_KEY);
}

export function readRememberedLaunchModeByKey(key: string): QuickLaunchPrimaryMode | null {
  if (!key) return null;
  const saved = readStorage(`${LAST_MODE_PREFIX}${key}`);
  return saved === "cli" || saved === "desktop" ? saved : null;
}

export function readRememberedLaunchMode(ref?: CoreIdentityRef | null): QuickLaunchPrimaryMode | null {
  return ref ? readRememberedLaunchModeByKey(identityRefKey(ref)) : null;
}

export function recordRememberedLaunchMode(
  refOrKey: CoreIdentityRef | string,
  mode: QuickLaunchPrimaryMode,
): void {
  const key = typeof refOrKey === "string" ? refOrKey.trim() : identityRefKey(refOrKey);
  if (!key) return;
  writeStorage(`${LAST_MODE_PREFIX}${key}`, mode);
}

export function readRecentLaunchedIdentities(): RecentLaunchedIdentity[] {
  try {
    const raw = window.localStorage.getItem(RECENT_IDENTITIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RecentLaunchedIdentity =>
        Boolean(item && typeof item === "object" && typeof item.key === "string" && item.ref),
    );
  } catch {
    return [];
  }
}

export function recordRecentLaunchedIdentity(entry: Omit<RecentLaunchedIdentity, "launchedAt">): void {
  try {
    const existing = readRecentLaunchedIdentities().filter((item) => item.key !== entry.key);
    const next: RecentLaunchedIdentity[] = [{ ...entry, launchedAt: Date.now() }, ...existing].slice(
      0,
      MAX_RECENT_IDENTITIES,
    );
    window.localStorage.setItem(RECENT_IDENTITIES_KEY, JSON.stringify(next));
    if (entry.cwd) {
      writeStorage(`${LAST_CWD_PREFIX}${entry.key}`, entry.cwd);
      writeStorage(LAST_GLOBAL_CWD_KEY, entry.cwd);
    }
    writeStorage(LAST_IDENTITY_KEY, entry.key);
  } catch {
    // Ignore storage quota errors.
  }
}

export function readRememberedLaunchCwd(ref?: CoreIdentityRef | null): string {
  if (ref) {
    const perIdentity = readStorage(`${LAST_CWD_PREFIX}${identityRefKey(ref)}`);
    if (perIdentity) return perIdentity;
  }
  return readStorage(LAST_GLOBAL_CWD_KEY);
}

export type QuickLaunchBridgeInvoke = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

export type LaunchCwdPreflightResult =
  | { readonly ok: true; readonly cwd: string }
  | { readonly ok: false; readonly error: string; readonly isCwdError: true };

export function isTerminalCwdError(error: unknown): boolean {
  const code = extractVortexErrorCode(error);
  return code === "TERMINAL_CWD_NOT_FOUND" || code === "LOCATION_REMOVED";
}

function isUnsupportedPreflightMethodError(error: unknown): boolean {
  const code = extractVortexErrorCode(error);
  if (code === "NOT_SUPPORTED") return true;
  const msg = error && typeof error === "object" && "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
  return /unknown method|method not found/i.test(msg);
}

/**
 * Validates working directory syntax and (when `checkExists` is true) probes existence
 * via `locations.openTerminal({ validateOnly: true, cwd })` BEFORE any write RPC so
 * combination fork/create flows never leave orphan derived identities behind.
 */
export async function preflightLaunchCwd(input: {
  invoke?: QuickLaunchBridgeInvoke | null;
  cwd: string;
  required: boolean;
  checkExists: boolean;
  showCwdField?: boolean;
}): Promise<LaunchCwdPreflightResult> {
  if (input.showCwdField === false) {
    return { ok: true, cwd: "" };
  }
  const trimmed = input.cwd.trim();
  if (input.required && !trimmed) {
    return {
      ok: false,
      error: tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"),
      isCwdError: true,
    };
  }
  if (trimmed && !isValidAbsoluteCwdFormat(trimmed)) {
    return {
      ok: false,
      error: tr(
        "shared.cli.invalidCwdFormat",
        "工作目录无效：请输入合法的绝对路径（例如 /Users/you/project）后再启动。",
      ),
      isCwdError: true,
    };
  }
  if (trimmed && input.checkExists && input.invoke) {
    try {
      const res = await input.invoke<{ cwd?: string } | undefined>("locations.openTerminal", {
        validateOnly: true,
        cwd: trimmed,
      });
      return { ok: true, cwd: typeof res?.cwd === "string" && res.cwd.trim() ? res.cwd.trim() : trimmed };
    } catch (error) {
      if (isUnsupportedPreflightMethodError(error)) {
        return { ok: true, cwd: trimmed };
      }
      return {
        ok: false,
        error: formatIdentityError(error),
        isCwdError: true,
      };
    }
  }
  return { ok: true, cwd: trimmed };
}

export interface CommittedCombinationMergeResult {
  readonly identities: IdentityWorkbenchItem[];
  readonly nextStrategy: "mounted";
  readonly nextSelectedRefKey: string;
}

/**
 * Merges a newly created/attached combination identity into the dialog's local list immediately
 * after persistence succeeds, switching the dialog to "mounted" mode so retries after a
 * subsequent launch error run idempotently instead of re-calling `core.identities.copy` (ID-1066).
 */
export function mergeCommittedCombinationIdentity(input: {
  identities: readonly IdentityWorkbenchItem[];
  committedItem: IdentityWorkbenchItem;
  combinationId: string;
}): CommittedCombinationMergeResult {
  const { identities, committedItem, combinationId } = input;
  const existingTools = normalizeToolsList(committedItem.document?.tools ?? committedItem.tools);
  const hasCombo = existingTools.some((t) => t.kind === "combination" && t.id === combinationId);
  const nextTools = hasCombo
    ? existingTools
    : [...existingTools, { kind: "combination" as const, id: combinationId }];
  const normalizedItem: IdentityWorkbenchItem = {
    ...committedItem,
    tools: nextTools,
    document: { ...committedItem.document, tools: nextTools },
  };
  const key = identityRefKey(normalizedItem.ref);
  let replaced = false;
  const nextIdentities = identities.map((item) => {
    if (identityRefKey(item.ref) === key) {
      replaced = true;
      return normalizedItem;
    }
    return item;
  });
  if (!replaced) nextIdentities.unshift(normalizedItem);
  return {
    identities: nextIdentities,
    nextStrategy: "mounted",
    nextSelectedRefKey: key,
  };
}

export interface ShellDebugRequestPayload {
  readonly params: Record<string, unknown>;
  readonly targetKind: "workbench" | "embedded-drawer" | "external";
}

export function buildShellDebugRequest(input: {
  targetRef: CoreIdentityRef;
  cwd?: string;
  terminalApp: DefaultTerminalApp;
  embeddedSupported: boolean;
}): ShellDebugRequestPayload {
  const trimmedCwd = input.cwd?.trim() || "";
  const base: Record<string, unknown> = {
    ...input.targetRef,
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
  };
  if (input.embeddedSupported && input.terminalApp === "cli-workbench") {
    return {
      params: { ...base, mode: "embedded", surface: "workbench" },
      targetKind: "workbench",
    };
  }
  if (!input.embeddedSupported || (input.terminalApp && input.terminalApp !== "cli-workbench")) {
    return {
      params: { ...base, mode: "external" },
      targetKind: "external",
    };
  }
  return {
    params: { ...base, mode: "embedded" },
    targetKind: "embedded-drawer",
  };
}

export interface ShellDebugDispatchResult {
  readonly opened: boolean;
  readonly mode: "embedded" | "external";
  readonly targetKind: "workbench" | "embedded-drawer" | "external";
  readonly terminalId?: string;
  readonly cwd?: string;
}

/**
 * Opens a pure shell debug terminal honoring `cwd` and the chosen terminal target:
 * - Built-in CLI workbench: creates a workbench shell session and navigates/focuses `cli-workbench`.
 * - Top-bar terminal drawer: creates an embedded shell and explicitly focuses the terminal drawer.
 * - External terminal: launches system terminal at `cwd`.
 */
export async function dispatchShellDebugLaunch(input: {
  invoke: QuickLaunchBridgeInvoke;
  targetRef: CoreIdentityRef;
  cwd?: string;
  terminalApp: DefaultTerminalApp;
  embeddedSupported: boolean;
}): Promise<ShellDebugDispatchResult> {
  const trimmedCwd = input.cwd?.trim() || "";
  if (trimmedCwd && !isValidAbsoluteCwdFormat(trimmedCwd)) {
    throw new Error(
      tr(
        "shared.cli.invalidCwdFormat",
        "工作目录无效：请输入合法的绝对路径（例如 /Users/you/project）后再启动。",
      ),
    );
  }
  const req = buildShellDebugRequest(input);
  const res = await input.invoke<{
    opened?: boolean;
    mode?: "embedded" | "external";
    terminalId?: string;
  }>("locations.openTerminal", req.params);
  const terminalId = typeof res?.terminalId === "string" && res.terminalId.trim() ? res.terminalId.trim() : undefined;
  const resolvedMode: "embedded" | "external" =
    res?.mode === "external" || req.targetKind === "external" ? "external" : "embedded";
  return {
    opened: res?.opened !== false,
    mode: resolvedMode,
    targetKind: req.targetKind,
    terminalId,
    ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
  };
}

export function resolveQuickLaunchPrimaryModeHint(
  launchState: QuickLaunchState,
): { tone: "info" | "warn"; text: string } {
  if (launchState.desktopDisabledReason) {
    return { tone: "warn", text: desktopRouteBoundaryHint(launchState.desktopDisabledReason) };
  }
  if (launchState.showCombinationDesktopWarning) {
    return {
      tone: "warn",
      text: tr(
        "shared.launch.desktopComboBoundary",
        "原生桌面端无法在启动时动态挂载工具组合的 Skills / MCP；点击启动仅唤起外部程序（如需携带组合工具运行，请改选 CLI 终端启动）。",
      ),
    };
  }
  if (launchState.primaryMode === "desktop") {
    if (launchState.showDesktopNoDirNotice) {
      return {
        tone: "info",
        text: tr(
          "shared.launch.desktopNoDirNotice",
          "该桌面端不支持直接按目录打开，将直接唤起程序主窗口（无需填写工作目录）。",
        ),
      };
    }
    return {
      tone: "info",
      text: tr(
        "shared.launch.modeDesktopHint",
        "直接唤起本机原生桌面客户端，沿用桌面端原生配置与登录态。",
      ),
    };
  }
  return {
    tone: "info",
    text: tr(
      "shared.launch.modeCliHint",
      "以隔离配置与挂载工具启动交互式 CLI，支持内置工作台或外部终端。",
    ),
  };
}

export function buildCliTerminalSelectOptions(input: {
  canTui: boolean;
  embeddedSupported: boolean;
  hasLaunchableExternal: boolean;
  terminalApps: TerminalAppsResult["apps"];
  effectiveCliTerminal: DefaultTerminalApp;
}): SelectOptionItem[] {
  const { canTui, embeddedSupported, hasLaunchableExternal, terminalApps, effectiveCliTerminal } = input;
  if (!canTui) return [];
  const opts: SelectOptionItem[] = [];
  const workbenchOption: SelectOptionItem = embeddedSupported
    ? { value: "cli-workbench", label: tr("shared.launch.terminalWorkbench", "内置 CLI 组（主工作台，推荐）") }
    : {
        value: "cli-workbench",
        label: tr("shared.launch.terminalWorkbenchUnsupported", "内置 CLI 组（当前环境不可用）"),
        disabled: true,
      };
  const externalOpts: SelectOptionItem[] = [];
  if (hasLaunchableExternal) {
    externalOpts.push({
      value: "auto",
      label: embeddedSupported
        ? tr("shared.launch.terminalAuto", "自动检测外部终端")
        : tr("shared.launch.terminalAutoRecommended", "自动检测外部终端（推荐）"),
    });
  }
  for (const app of terminalApps) {
    externalOpts.push({
      value: app.id,
      label: app.launchable
        ? app.name
        : `${app.name} ${tr("shared.launch.appUnavailable", "（暂不支持隔离命令直启）")}`,
      disabled: !app.launchable,
    });
  }
  if (embeddedSupported) opts.push(workbenchOption, ...externalOpts);
  else opts.push(...externalOpts, workbenchOption);
  if (effectiveCliTerminal && !opts.some((opt) => opt.value === effectiveCliTerminal)) {
    opts.push({ value: effectiveCliTerminal, label: effectiveCliTerminal });
  }
  return opts;
}

export function resolveQuickLaunchBlockNotice(
  blockReason: QuickLaunchState["blockReason"],
): { tone: NoticeTone; text: string } | null {
  switch (blockReason) {
    case "handoff-resume-unsupported":
      return { tone: "info", text: tuiResumeUnsupportedHint() };
    case "pure-desktop-gateway":
      return { tone: "warn", text: desktopPureRouteBoundaryHint("gateway") };
    case "pure-desktop-account":
      return { tone: "warn", text: desktopPureRouteBoundaryHint("account") };
    case "terminal-platform-unsupported":
      return {
        tone: "warn",
        text: tr(
          "shared.launch.windowsNoTerminalBlock",
          "当前系统环境无法启用内置终端（ConPTY 不可用），且未检测到可用的外部终端（Windows Terminal 或 PowerShell）。请先安装 Windows Terminal 后重试。",
        ),
      };
    case "engine-unsupported":
      return { tone: "info", text: unifiedLaunchUnsupportedHint() };
    default:
      return null;
  }
}

export interface QuickLaunchTargetContext {
  readonly effectiveHarnessId?: string;
  readonly activeTargetRefKey: string;
  readonly effectiveTargetId?: string;
  readonly effectiveRouteMode: IdentitySupplyMode;
}

/**
 * Resolves the effective harness ID, target ref key, target adapter ID, and launch route mode
 * across identity/workspace/handoff and combination (mounted/fork/attach/create) modes.
 */
export function resolveQuickLaunchTargetContext(input: {
  mode: "identity" | "combination" | "workspace" | "handoff";
  comboStrategy: "mounted" | "fork" | "attach" | "create";
  isRecordResume: boolean;
  identity?: CoreIdentityRef | null;
  targetId?: string;
  selectedRefKey: string;
  forkSourceKey: string;
  attachTargetId: string;
  createBaseHarnessId: string;
  lockedIdentityItem?: IdentityWorkbenchItem;
  activeIdentityItem?: IdentityWorkbenchItem;
  attachableDerived: readonly IdentityWorkbenchItem[];
  identityByKey: ReadonlyMap<string, IdentityWorkbenchItem>;
  harnessTargetById: ReadonlyMap<string, string>;
}): QuickLaunchTargetContext {
  const {
    mode,
    comboStrategy,
    isRecordResume,
    identity,
    targetId,
    selectedRefKey,
    forkSourceKey,
    attachTargetId,
    createBaseHarnessId,
    lockedIdentityItem,
    activeIdentityItem,
    attachableDerived,
    identityByKey,
    harnessTargetById,
  } = input;
  const resolveItemHarness = (item?: IdentityWorkbenchItem) =>
    item ? getIdentityParentHarnessId(item) || undefined : undefined;
  const resolveItemTarget = (item?: IdentityWorkbenchItem) =>
    item?.targetId ?? (item?.harnessId ? harnessTargetById.get(item.harnessId) : undefined);

  if (isRecordResume) {
    const effectiveHarnessId = resolveItemHarness(lockedIdentityItem) || identity?.harness || undefined;
    return {
      effectiveHarnessId,
      activeTargetRefKey: identity
        ? identityRefKey(identity)
        : lockedIdentityItem
          ? identityRefKey(lockedIdentityItem.ref)
          : "",
      effectiveTargetId:
        targetId ||
        resolveItemTarget(lockedIdentityItem) ||
        (identity?.harness ? harnessTargetById.get(identity.harness) : undefined),
      effectiveRouteMode: lockedIdentityItem ? getIdentityLaunchRouteMode(lockedIdentityItem) : "native",
    };
  }

  if (mode === "combination") {
    if (comboStrategy === "create") {
      return {
        effectiveHarnessId: createBaseHarnessId || undefined,
        activeTargetRefKey: createBaseHarnessId ? `harness:${createBaseHarnessId}` : "",
        effectiveTargetId: createBaseHarnessId ? harnessTargetById.get(createBaseHarnessId) : undefined,
        effectiveRouteMode: "native",
      };
    }
    const item =
      comboStrategy === "mounted"
        ? identityByKey.get(selectedRefKey)
        : comboStrategy === "fork"
          ? identityByKey.get(forkSourceKey)
          : attachableDerived.find((entry) => (entry.ref.identity ?? entry.id) === attachTargetId);
    const activeTargetRefKey =
      comboStrategy === "mounted"
        ? selectedRefKey
        : comboStrategy === "fork"
          ? forkSourceKey
          : attachTargetId
            ? `identity:${attachTargetId}`
            : "";
    return {
      effectiveHarnessId: resolveItemHarness(item),
      activeTargetRefKey,
      effectiveTargetId: resolveItemTarget(item),
      effectiveRouteMode: item ? getIdentityLaunchRouteMode(item) : "native",
    };
  }

  const effectiveHarnessId = resolveItemHarness(activeIdentityItem) || identity?.harness || undefined;
  return {
    effectiveHarnessId,
    activeTargetRefKey: identity ? identityRefKey(identity) : selectedRefKey,
    effectiveTargetId:
      resolveItemTarget(activeIdentityItem) ??
      (effectiveHarnessId ? harnessTargetById.get(effectiveHarnessId) : undefined) ??
      targetId,
    effectiveRouteMode: activeIdentityItem ? getIdentityLaunchRouteMode(activeIdentityItem) : "native",
  };
}
