import type {
  AdapterCapabilitySummary,
  CoreIdentityRef,
  HarnessAccountSummary,
  HarnessCapabilities,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { formatHarnessUnavailableError } from "../harness-detail.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import { isGatewayCompatibleWithProtocols } from "../model-effort-model.js";
import type { PaperSegmentedOption } from "../sliding-indicator.js";
import {
  desktopPureRouteBoundaryHint,
  desktopRouteBoundaryHint,
  supportsDesktopLaunch,
  supportsTuiLaunch,
  unifiedLaunchUnsupportedHint,
} from "../tui-support.js";
import {
  getIdentityParentHarnessId,
  identityRefKey,
  resolveEffectiveHarnessCapabilities,
  type IdentityDraft,
  type IdentityGatewaySummary,
  type IdentitySupplyMode,
  type IdentityWorkbenchItem,
} from "./model.js";

export type DerivedIdentitySubTab = "basic" | "toolsPrompt" | "launch" | "issues";

export interface HarnessStatusBadgeMeta {
  readonly key: "unavailable" | "granted" | "pending" | "changed";
  readonly tone: "ok" | "waiting" | "error";
  readonly label: string;
}

export function resolveBaseStatus(entry: Pick<HarnessEntry, "available" | "granted" | "approvalState">): HarnessStatusBadgeMeta {
  if (!entry.available) {
    return { key: "unavailable", tone: "error", label: tr("shared.harness.statusUnavailable", "不可用") };
  }
  const state = entry.approvalState ?? (entry.granted ? "granted" : "pending");
  if (state === "granted") {
    return { key: "granted", tone: "ok", label: tr("shared.harness.statusTrusted", "已信任") };
  }
  if (state === "changed") {
    return { key: "changed", tone: "waiting", label: tr("shared.harness.statusChanged", "有变化，需重新确认") };
  }
  return { key: "pending", tone: "waiting", label: tr("shared.harness.statusPending", "待确认") };
}

export function resolveDesktopLoginCardMeta(
  entry: Pick<HarnessEntry, "available" | "granted" | "approvalState">,
): HarnessStatusBadgeMeta {
  const status = resolveBaseStatus(entry);
  if (status.key === "unavailable") {
    return {
      key: "unavailable",
      tone: "error",
      label: tr("shared.identity.desktopStateMissing", "未检测到桌面客户端"),
    };
  }
  if (status.key === "changed") {
    return {
      key: "changed",
      tone: "waiting",
      label: tr("shared.identity.desktopStateChanged", "程序已更新，请重新确认"),
    };
  }
  if (status.key === "pending") {
    return {
      key: "pending",
      tone: "waiting",
      label: tr("shared.identity.desktopStatePending", "已安装 · 待确认信任"),
    };
  }
  return {
    key: "granted",
    tone: "ok",
    label: tr("shared.identity.desktopStateReady", "已就绪 · 沿用本机客户端登录"),
  };
}

export interface HarnessProbeStatusInput {
  harness?: Pick<
    HarnessEntry,
    "id" | "name" | "targetId" | "available" | "granted" | "approvalState" | "error" | "errorCode"
  > | null;
  adapter?: Pick<HarnessAdapterSummary, "kind" | "displayName" | "capabilities"> | null;
  harnessId?: string | null;
  targetId?: string | null;
  effectiveCapabilities?: Partial<HarnessCapabilities> | null;
  harnessCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  adapterCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  issues?: ReadonlyArray<{ code?: string }> | null;
}

export interface HarnessProbeStatus {
  readonly probeFailed: boolean;
  readonly isCliAdapter: boolean;
  readonly isDeclaredDesktopAdapter: boolean;
  readonly isPureDesktopInstance: boolean;
  readonly isDesktopEngine: boolean;
  readonly supportsTui: boolean;
  readonly supportsDesktop: boolean;
  readonly failureText?: string;
}

/**
 * Unified probe/availability classifier shared by HarnessBaseDetail, IdentityDerivedDetail,
 * IdentityTreeSidebar, and CliWorkbench.
 *
 * Guarantees a CLI engine whose executable failed `--version` probing (`available === false`)
 * is never misclassified as a desktop-only engine.
 */
export function resolveHarnessProbeStatus(input: HarnessProbeStatusInput): HarnessProbeStatus {
  const resolvedTargetId = input.harness?.targetId ?? input.targetId ?? "";
  const resolvedHarnessId = input.harness?.id ?? input.harnessId ?? "";
  const isDeclaredDesktopAdapter = input.adapter?.kind === "desktop" || resolvedTargetId.endsWith("-desktop");
  const isCliAdapter = input.adapter?.kind === "cli";
  const adapterCaps = resolvedTargetId
    ? (input.adapter?.capabilities ?? input.adapterCapabilities?.[resolvedTargetId])
    : undefined;
  const instanceCaps = resolvedHarnessId ? input.harnessCapabilities?.[resolvedHarnessId] : undefined;

  const explicitUnavailable = input.harness
    ? input.harness.available === false
    : Boolean(input.issues?.some((issue) => issue.code === "HARNESS_UNAVAILABLE"));
  const cliDegradedUnavailable = Boolean(
    !input.harness &&
      adapterCaps?.openTui === true &&
      instanceCaps &&
      instanceCaps.openTui === false &&
      instanceCaps.openDesktop === false,
  );
  const unavailable = explicitUnavailable || cliDegradedUnavailable;
  const probeFailed = !isDeclaredDesktopAdapter && unavailable;

  const rawTui = supportsTuiLaunch(input.effectiveCapabilities ?? undefined);
  const rawDesktop = supportsDesktopLaunch(input.effectiveCapabilities ?? undefined);
  const supportsTui = !unavailable && rawTui;
  const supportsDesktop = !unavailable && rawDesktop;
  const isPureDesktopInstance = !unavailable && !supportsTui && supportsDesktop;
  const isDesktopEngine = isDeclaredDesktopAdapter || isPureDesktopInstance;

  const failureText = probeFailed
    ? input.harness?.error || input.harness?.errorCode
      ? formatHarnessUnavailableError(input.harness.error, input.harness.errorCode)
      : tr("shared.identity.probeFailedDefaultText", "CLI 探针校验未通过。")
    : undefined;

  return {
    probeFailed,
    isCliAdapter,
    isDeclaredDesktopAdapter,
    isPureDesktopInstance,
    isDesktopEngine,
    supportsTui,
    supportsDesktop,
    failureText,
  };
}

export interface DerivedSupplyDisabledReasons {
  readonly accountDisabledReason?: string;
  readonly gatewayDisabledReason?: string;
  readonly probeFailureNotice?: { readonly title: string; readonly text: string };
}

export function resolveDerivedSupplyDisabledReasons(input: {
  harness?: Pick<HarnessEntry, "id" | "name" | "targetId" | "available" | "error" | "errorCode"> | null;
  probeStatus: HarnessProbeStatus;
  supportsAccounts: boolean;
  supportsGateway: boolean;
}): DerivedSupplyDisabledReasons {
  const { harness, probeStatus, supportsAccounts, supportsGateway } = input;
  if (!harness) {
    return {
      accountDisabledReason: tr(
        "shared.identity.accountNeedHarnessHint",
        "请先在上方选择父级基类引擎，再绑定或新增官方账号。",
      ),
    };
  }
  if (probeStatus.probeFailed) {
    const probeTitle = tr("shared.identity.parentProbeFailedTitle", "父级引擎探针未通过");
    return {
      accountDisabledReason: !supportsAccounts ? probeTitle : undefined,
      gatewayDisabledReason: !supportsGateway ? probeTitle : undefined,
      probeFailureNotice: {
        title: probeTitle,
        text: probeStatus.failureText ?? tr("shared.identity.probeFailedDefaultText", "CLI 探针校验未通过。"),
      },
    };
  }
  return {
    accountDisabledReason: !supportsAccounts
      ? tr("shared.identity.accountUnsupportedHint", "当前引擎不支持托管官方账号。")
      : undefined,
    gatewayDisabledReason: !supportsGateway
      ? tr("shared.identity.gatewayUnsupportedHint", "当前引擎不支持直挂网关模型组。")
      : undefined,
  };
}

export function buildDerivedSupplyOptions(input: {
  matchedHarness: HarnessEntry | undefined;
  draftSupplyMode: IdentitySupplyMode;
  supportsAccounts: boolean;
  supportsGateway: boolean;
  reasons: DerivedSupplyDisabledReasons;
}): readonly PaperSegmentedOption<IdentitySupplyMode>[] {
  const { matchedHarness, draftSupplyMode, supportsAccounts, supportsGateway, reasons } = input;
  return [
    { value: "native", label: tr("shared.identity.supplyNative", "继承基类登录") },
    {
      value: "account",
      label: tr("shared.identity.supplyAccount", "独立官方账号"),
      disabled: Boolean(matchedHarness && !supportsAccounts && draftSupplyMode !== "account"),
      title: matchedHarness && !supportsAccounts ? reasons.accountDisabledReason : undefined,
    },
    {
      value: "gateway",
      label: tr("shared.identity.supplyGateway", "网关模型组"),
      disabled: Boolean(matchedHarness && !supportsGateway && draftSupplyMode !== "gateway"),
      title: matchedHarness && !supportsGateway ? reasons.gatewayDisabledReason : undefined,
    },
  ];
}

export function resolveBaseLaunchCopy(input: {
  supportsTui: boolean;
  supportsDesktop: boolean;
  supportsDesktopDir: boolean;
  probeFailed: boolean;
}): { subtitle: string; primaryLabel: string } {
  const { supportsTui, supportsDesktop, supportsDesktopDir, probeFailed } = input;
  if (probeFailed) {
    return {
      subtitle: tr("shared.identity.baseLaunchProbeFailedSub", "探针校验未通过"),
      primaryLabel: tr("shared.identity.launchCliPrimary", "启动 AI CLI（工作台 / 默认终端）"),
    };
  }
  const subtitle =
    supportsTui && supportsDesktop
      ? tr(
          "shared.identity.baseLaunchSubUnified",
          "按引擎真实能力直接启动交互式 AI CLI 或原生桌面端；CLI 会话退出后自动清理临时挂载。",
        )
      : !supportsTui && supportsDesktop
        ? supportsDesktopDir
          ? tr(
              "shared.identity.baseLaunchDesktopSub",
              "直接唤起该引擎的本机原生桌面客户端，可按需选择工作目录。",
            )
          : tr(
              "shared.identity.baseLaunchDesktopNoDirSub",
              "直接唤起该引擎的本机原生桌面客户端主窗口（该程序不支持按目录打开）。",
            )
        : supportsTui
          ? tr(
              "shared.identity.baseLaunchSub",
              "直接以该引擎的本机原生登录与默认配置启动交互式 AI CLI；退出后自动清理隔离挂载。",
            )
          : tr(
              "shared.identity.baseLaunchUnsupportedSub",
              "当前引擎暂不支持在 Hikoo 中直接启动交互式 CLI 或原生桌面端。",
            );
  const primaryLabel =
    supportsTui && supportsDesktop
      ? tr("shared.identity.launchUnifiedPrimary", "启动身份（CLI / 桌面端）")
      : !supportsTui && supportsDesktop
        ? supportsDesktopDir
          ? tr("shared.identity.launchDesktopPrimary", "选择目录并启动桌面端…")
          : tr("shared.identity.launchDesktopDirect", "直接唤起原生桌面端")
        : tr("shared.identity.launchCliPrimary", "启动 AI CLI（工作台 / 默认终端）");
  return { subtitle, primaryLabel };
}

export function resolveDerivedLaunchMeta(input: {
  effectiveTargetId?: string;
  supportsTui: boolean;
  supportsDesktop: boolean;
  supportsDesktopDir: boolean;
  savedLaunchMode: IdentitySupplyMode;
  probeFailed: boolean;
  entranceDirty: boolean;
}): {
  desktopAllowedForRoute: boolean;
  directDesktopOnly: boolean;
  canLaunchAny: boolean;
  desktopBoundaryReason?: string;
  launchBlockHint?: string;
  launchDisabledTitle?: string;
  entranceDirtyHint: string;
  subtitle: string;
  primaryLabel: string;
} {
  const {
    effectiveTargetId,
    supportsTui,
    supportsDesktop,
    supportsDesktopDir,
    savedLaunchMode,
    probeFailed,
    entranceDirty,
  } = input;
  const desktopAllowedForRoute = supportsDesktop && savedLaunchMode === "native";
  const directDesktopOnly = !supportsTui && supportsDesktop && !supportsDesktopDir;
  const canLaunchAny = !effectiveTargetId || probeFailed ? false : supportsTui || desktopAllowedForRoute;
  const desktopBoundaryReason =
    supportsDesktop && savedLaunchMode !== "native" ? desktopRouteBoundaryHint(savedLaunchMode) : undefined;
  const launchBlockHint = !effectiveTargetId
    ? undefined
    : probeFailed
      ? tr("shared.identity.derivedLaunchProbeFailedHint", "父级引擎探针未通过")
      : !supportsTui && supportsDesktop && savedLaunchMode !== "native"
        ? desktopPureRouteBoundaryHint(savedLaunchMode)
        : !supportsTui && !supportsDesktop
          ? unifiedLaunchUnsupportedHint()
          : undefined;
  const entranceDirtyHint = tr(
    "shared.identity.entranceDirtyHint",
    "基类、供给方式或执行权限存在未保存改动，请先保存后再启动。",
  );
  const launchDisabledTitle = launchBlockHint ?? (entranceDirty ? entranceDirtyHint : undefined);
  const subtitle = probeFailed
    ? tr("shared.identity.derivedLaunchProbeFailedHint", "父级引擎探针未通过")
    : supportsTui && desktopAllowedForRoute
      ? tr(
          "shared.identity.secLaunchSubUnified",
          "CLI 启动会自动应用此派生身份的账号/网关、模型、提示词与工具组合（退出后清理临时挂载）；也可直接唤起原生桌面端。",
        )
      : supportsTui
        ? tr(
            "shared.identity.secLaunchSub",
            "自动应用此派生身份的账号/网关、模型、提示词与工具组合，并在退出后清理临时挂载。",
          )
        : supportsDesktop
          ? savedLaunchMode !== "native"
            ? tr(
                "shared.identity.secLaunchSubDesktopBlocked",
                "当前引擎仅支持原生桌面端；如需使用独立账号或隔离网关，请改用支持 CLI 的引擎或切回原生路由。",
              )
            : supportsDesktopDir
              ? tr(
                  "shared.identity.secLaunchSubDesktopDir",
                  "当前引擎仅支持通过外部原生桌面端启动，可按需选择工作目录（不会动态注入隔离账号、网关或临时挂载）。",
                )
              : tr(
                  "shared.identity.secLaunchSubDesktopNoDir",
                  "当前引擎仅支持直接唤起原生桌面端主窗口（不支持按目录打开，也不会动态注入隔离账号或网关）。",
                )
          : tr(
              "shared.identity.secLaunchSubUnsupported",
              "当前引擎暂不支持交互式 CLI 或原生桌面端启动，仍可使用独立隔离浏览器。",
            );
  const primaryLabel =
    supportsTui && desktopAllowedForRoute
      ? tr("shared.identity.launchUnifiedPrimary", "启动身份（CLI / 桌面端）")
      : !supportsTui && supportsDesktop
        ? supportsDesktopDir
          ? tr("shared.identity.launchDesktopPrimary", "选择目录并启动桌面端…")
          : tr("shared.identity.launchDesktopDirect", "直接唤起原生桌面端")
        : tr("shared.identity.launchCliPrimary", "启动 AI CLI（工作台 / 默认终端）");
  return {
    desktopAllowedForRoute,
    directDesktopOnly,
    canLaunchAny,
    desktopBoundaryReason,
    launchBlockHint,
    launchDisabledTitle,
    entranceDirtyHint,
    subtitle,
    primaryLabel,
  };
}

export function resolveRequestedDerivedSubTab(req?: {
  derivedSubTab?: DerivedIdentitySubTab;
  tab?: string;
} | null): DerivedIdentitySubTab | undefined {
  if (!req) return undefined;
  if (req.derivedSubTab) return req.derivedSubTab;
  switch (req.tab) {
    case "tools":
    case "toolsPrompt":
      return "toolsPrompt";
    case "basic":
      return "basic";
    case "launch":
      return "launch";
    case "issues":
      return "issues";
    default:
      return undefined;
  }
}

export interface CliProbeCardCandidate {
  readonly key: string;
  readonly harnessId?: string;
  readonly tuiSupported: boolean;
  readonly desktopSupported?: boolean;
  readonly probeFailed?: boolean;
}

export interface CliProbeCardPartition<T extends CliProbeCardCandidate> {
  readonly launchable: T[];
  readonly desktopOnlyCount: number;
  readonly probeFailedCount: number;
  readonly unsupportedCount: number;
}

export function partitionCliLaunchCardsWithProbe<T extends CliProbeCardCandidate>(
  cards: readonly T[],
  maxVisible = 6,
): CliProbeCardPartition<T> {
  const launchableAll: T[] = [];
  let desktopOnlyCount = 0;
  let probeFailedCount = 0;
  let unsupportedCount = 0;
  for (const card of cards) {
    if (card.tuiSupported) {
      launchableAll.push(card);
    } else if (card.probeFailed) {
      probeFailedCount += 1;
    } else if (card.desktopSupported) {
      desktopOnlyCount += 1;
    } else {
      unsupportedCount += 1;
    }
  }
  return {
    launchable: launchableAll.slice(0, Math.max(0, maxVisible)),
    desktopOnlyCount,
    probeFailedCount,
    unsupportedCount,
  };
}

export function computeHarnessChangeDraft(input: {
  prev: IdentityDraft;
  nextHarnessId: string;
  harnesses: readonly HarnessEntry[];
  accountsById: ReadonlyMap<string, HarnessAccountSummary>;
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  adapterCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  adaptersByTarget?: ReadonlyMap<string, HarnessAdapterSummary>;
  clampEffort: (
    rawEffort: string,
    model: string,
    harnessId: string,
    fallbackEfforts?: readonly string[],
  ) => string;
}): IdentityDraft {
  const {
    prev,
    nextHarnessId,
    harnesses,
    accountsById,
    gatewaysById,
    harnessCapabilities,
    adapterCapabilities,
    adaptersByTarget,
    clampEffort,
  } = input;
  const nextHarness = harnesses.find((h) => h.id === nextHarnessId);
  const nextCap = resolveEffectiveHarnessCapabilities({
    harnessId: nextHarnessId,
    targetId: nextHarness?.targetId,
    harness: nextHarness,
    harnessCapabilities,
    adapterCapabilities,
    adaptersByTarget,
  });
  const nextSupportsAcc = Boolean(nextCap?.identityLogin);
  const nextProtocols = nextCap?.supportedModelProtocols;
  const nextSupportsContextOverride = nextCap?.contextWindowOverride === true;
  const prevAcc = prev.accountId.trim() ? accountsById.get(prev.accountId.trim()) : undefined;
  const incompatibleAccount =
    (prev.accountPool && !nextSupportsAcc) ||
    (Boolean(prev.accountId.trim()) &&
      (!nextSupportsAcc || !nextHarness || (prevAcc ? prevAcc.targetId !== nextHarness.targetId : true)));
  const prevGwId = prev.gateway.trim();
  const prevGw = prevGwId ? gatewaysById.get(prevGwId) : undefined;
  const incompatibleGateway =
    nextProtocols !== undefined &&
    (nextProtocols.length === 0
      ? prev.supplyMode === "gateway" || Boolean(prevGwId)
      : Boolean(prevGwId) && (!prevGw || !isGatewayCompatibleWithProtocols(prevGw, nextProtocols)));
  let nextSupplyMode = prev.supplyMode;
  if (incompatibleAccount && nextSupplyMode === "account") nextSupplyMode = "native";
  if (incompatibleGateway && nextSupplyMode === "gateway") nextSupplyMode = "native";
  const nextEffort = clampEffort(prev.reasoningEffort, prev.model, nextHarnessId, nextCap?.reasoningEfforts);
  return {
    ...prev,
    harness: nextHarnessId,
    ...(nextEffort !== prev.reasoningEffort ? { reasoningEffort: nextEffort } : {}),
    ...(!nextSupportsContextOverride && prev.contextWindowTokens ? { contextWindowTokens: "" } : {}),
    ...(incompatibleAccount ? { accountPool: false, accountId: "" } : {}),
    ...(incompatibleGateway ? { gateway: "" } : {}),
    ...(nextSupplyMode !== prev.supplyMode ? { supplyMode: nextSupplyMode } : {}),
  };
}

export interface CliWorkbenchLaunchCardItem {
  readonly key: string;
  readonly ref: CoreIdentityRef;
  readonly name: string;
  readonly avatar?: string;
  readonly harnessId?: string;
  readonly targetId?: string;
  readonly tuiSupported: boolean;
  readonly desktopSupported: boolean;
  readonly probeFailed: boolean;
  readonly lastCwd?: string;
  readonly subtitle: string;
}

export function buildCliWorkbenchLaunchCards(input: {
  identities: readonly IdentityWorkbenchItem[];
  identityById: ReadonlyMap<string, IdentityWorkbenchItem>;
  recents: ReadonlyArray<{ key: string; cwd?: string }>;
  preferredHarnessId?: string | null;
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  adapterCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>;
  reorder: <T extends CliProbeCardCandidate>(cards: readonly T[], preferred?: string | null) => T[];
}): CliWorkbenchLaunchCardItem[] {
  const {
    identities,
    identityById,
    recents,
    preferredHarnessId,
    harnessCapabilities,
    adapterCapabilities,
    reorder,
  } = input;
  const picked: CliWorkbenchLaunchCardItem[] = [];
  const seen = new Set<string>();

  const pushItem = (live: IdentityWorkbenchItem, lastCwd?: string) => {
    const key = identityRefKey(live.ref);
    if (seen.has(key)) return;
    seen.add(key);
    const parentHarnessId = getIdentityParentHarnessId(live);
    const caps = resolveEffectiveHarnessCapabilities({
      harnessId: parentHarnessId,
      targetId: live.targetId,
      harnessCapabilities,
      adapterCapabilities,
    });
    const probe = resolveHarnessProbeStatus({
      harnessId: parentHarnessId,
      targetId: live.targetId,
      effectiveCapabilities: caps,
      harnessCapabilities,
      adapterCapabilities,
      issues: live.issues,
    });
    picked.push({
      key,
      ref: live.ref,
      name: live.name,
      avatar: live.avatar,
      harnessId: parentHarnessId,
      targetId: live.targetId,
      tuiSupported: probe.supportsTui,
      desktopSupported: probe.supportsDesktop,
      probeFailed: probe.probeFailed,
      ...(lastCwd ? { lastCwd } : {}),
      subtitle: live.default
        ? tr("shared.cli.cardBaseSub", "基类引擎 · {id}", { id: live.ref.harness ?? live.id })
        : `${live.harnessId ?? ""}${live.gatewayName ? ` · ${live.gatewayName}` : ""}`,
    });
  };

  if (preferredHarnessId) {
    const exactBase = identityById.get(`harness:${preferredHarnessId}`);
    if (exactBase) pushItem(exactBase);
    for (const item of identities) {
      if (getIdentityParentHarnessId(item) === preferredHarnessId) pushItem(item);
    }
  }
  for (const rec of recents) {
    const live = identityById.get(rec.key);
    if (live) pushItem(live, rec.cwd);
  }
  for (const item of identities) pushItem(item);
  return reorder(picked, preferredHarnessId);
}
