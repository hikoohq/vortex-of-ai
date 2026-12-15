import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  AdapterCapabilitySummary,
  CoreIdentityItem,
  CoreIdentityRef,
  DefaultTerminalApp,
  ExternalOpenTuiResult,
  HarnessOpenDesktopResult,
  OpenTuiResult,
  TerminalAppsResult,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button, Notice, StatusBadge, type NoticeTone } from "./controls.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";
import { DirectoryPickerField, Field, Select, type SelectOptionItem } from "./inputs.js";
import { PaperSegmented, type PaperSegmentedOption } from "./sliding-indicator.js";
import { LightDialog } from "./surfaces.js";
import {
  desktopPureRouteBoundaryHint,
  desktopRouteBoundaryHint,
  tuiResumeUnsupportedHint,
  unifiedLaunchUnsupportedHint,
} from "./tui-support.js";
import {
  buildQuickLaunchRequest,
  evaluateQuickLaunchState,
  formatIdentityError,
  getIdentityParentHarnessId,
  getIdentitySupplyMode,
  identityRefKey,
  normalizeWorkbenchItem,
  partitionIdentitiesForCombination,
  prioritizePreferredIdentities,
  resolveHandoffResumeIds,
  suggestForkedIdentityId,
  type IdentityCatalogResponse,
  type IdentitySupplyMode,
  type IdentityWorkbenchItem,
  type QuickLaunchCapabilities,
  type QuickLaunchTarget,
} from "./identity-workbench/model.js";

export type IdentityQuickLaunchMode = "identity" | "combination" | "workspace" | "handoff";

export interface IdentityQuickLaunchResult {
  mode: "embedded" | "external" | "desktop";
  terminalId?: string;
  terminalApp?: string;
  identityRef: CoreIdentityRef;
  identityName?: string;
  cwd?: string;
  recordId?: string | null;
  nativeSessionId?: string | null;
  directoryApplied?: boolean;
}

export interface IdentityQuickLaunchDialogProps {
  mode: IdentityQuickLaunchMode;
  identity?: CoreIdentityRef | null;
  combinationId?: string;
  combinationName?: string;
  workspaceId?: string;
  workspaceName?: string;
  preferredIdentityRefs?: readonly CoreIdentityRef[];
  /** Optional targetId hint (e.g. when resuming a record directly from Echoes) to validate TUI support (#8). */
  targetId?: string;
  recordId?: string;
  nativeSessionId?: string | null;
  defaultCwd?: string;
  open: boolean;
  onClose: () => void;
  onExited?: () => void;
  onLaunched?: (result: IdentityQuickLaunchResult) => void;
}

export interface RecentLaunchedIdentity {
  key: string;
  ref: CoreIdentityRef;
  name: string;
  harnessId?: string;
  avatar?: string;
  cwd: string;
  launchedAt: number;
}

type ComboStrategy = "mounted" | "fork" | "attach" | "create";

const LAST_CWD_PREFIX = "hikoo.launch.lastCwd.";
const LAST_GLOBAL_CWD_KEY = "hikoo.launch.lastGlobalCwd";
const LAST_IDENTITY_KEY = "hikoo.launch.lastIdentity";
const RECENT_IDENTITIES_KEY = "hikoo.launch.recentIdentities";
const MAX_RECENT_IDENTITIES = 8;

function readStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value);
  } catch {
    // Ignore restricted storage errors.
  }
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

export function IdentityQuickLaunchDialog({
  mode,
  identity,
  combinationId,
  combinationName,
  workspaceId,
  workspaceName,
  preferredIdentityRefs,
  targetId,
  recordId,
  nativeSessionId,
  defaultCwd,
  open,
  onClose,
  onExited,
  onLaunched,
}: IdentityQuickLaunchDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const idPrefix = useId();

  const preferredTerminal: DefaultTerminalApp = preferences.defaultTerminalApp ?? "cli-workbench";

  const [identities, setIdentities] = useState<IdentityWorkbenchItem[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessEntry[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, QuickLaunchCapabilities>>({});
  const [terminalApps, setTerminalApps] = useState<TerminalAppsResult["apps"]>([]);
  const [defaultExternalAppId, setDefaultExternalAppId] = useState<TerminalAppsResult["defaultApp"]>(null);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() => bridge?.platform !== "win32");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [selectedRefKey, setSelectedRefKey] = useState("");
  const [cwd, setCwd] = useState("");
  const [terminalApp, setTerminalApp] = useState<QuickLaunchTarget>(preferredTerminal);

  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const userEditedCwdRef = useRef(false);
  const wasOpenRef = useRef(false);

  const handleCwdChange = useCallback((next: string) => {
    userEditedCwdRef.current = true;
    cwdRef.current = next;
    setCwd(next);
  }, []);

  // Combination mode state (zero temporary override: mounted / fork / attach / create).
  const [comboStrategy, setComboStrategy] = useState<ComboStrategy>("mounted");
  const [forkSourceKey, setForkSourceKey] = useState("");
  const [attachTargetId, setAttachTargetId] = useState("");
  const [createBaseHarnessId, setCreateBaseHarnessId] = useState("");
  const [newIdentityId, setNewIdentityId] = useState("");
  const [newIdentityName, setNewIdentityName] = useState("");

  const loadSeqRef = useRef(0);

  const existingIdentityIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of identities) {
      if (!item.default && item.ref.identity) set.add(item.ref.identity);
    }
    return set;
  }, [identities]);

  const { mounted: mountedComboIdentities, others: otherComboIdentities } = useMemo(
    () =>
      mode === "combination" && combinationId
        ? partitionIdentitiesForCombination(identities, combinationId)
        : { mounted: [], others: identities },
    [combinationId, identities, mode],
  );

  const attachableDerived = useMemo(
    () => otherComboIdentities.filter((item) => !item.default && Boolean(item.ref.identity)),
    [otherComboIdentities],
  );

  const preferredIdentityRefsRef = useRef(preferredIdentityRefs);
  preferredIdentityRefsRef.current = preferredIdentityRefs;

  const { ordered: orderedIdentities, preferredKeys } = useMemo(
    () => prioritizePreferredIdentities(identities, preferredIdentityRefs),
    [identities, preferredIdentityRefs],
  );

  const identityByKey = useMemo(() => {
    const map = new Map<string, IdentityWorkbenchItem>();
    for (const item of identities) map.set(identityRefKey(item.ref), item);
    return map;
  }, [identities]);

  const syncSuggestedForkFields = useCallback(
    (sourceKey: string, allItems: readonly IdentityWorkbenchItem[]) => {
      const src = allItems.find((item) => identityRefKey(item.ref) === sourceKey);
      const idSet = new Set(allItems.filter((i) => !i.default && i.ref.identity).map((i) => i.ref.identity!));
      const srcSlug = src?.ref.identity ?? src?.ref.harness ?? "identity";
      const suffix = combinationId || "combo";
      setNewIdentityId(suggestForkedIdentityId(srcSlug, suffix, idSet));
      const comboLabel = combinationName || combinationId || tr("shared.identity.toolKindCombo", "组合");
      setNewIdentityName(src ? `${src.name} · ${comboLabel}` : comboLabel);
    },
    [combinationId, combinationName],
  );

  const syncSuggestedForkFieldsRef = useRef(syncSuggestedForkFields);
  syncSuggestedForkFieldsRef.current = syncSuggestedForkFields;
  const identityPropRef = useRef(identity);
  identityPropRef.current = identity;
  const defaultCwdPropRef = useRef(defaultCwd);
  defaultCwdPropRef.current = defaultCwd;
  const preferredTerminalRef = useRef(preferredTerminal);
  preferredTerminalRef.current = preferredTerminal;
  const combinationIdRef = useRef(combinationId);
  combinationIdRef.current = combinationId;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    if (!open || !bridge) {
      wasOpenRef.current = false;
      loadSeqRef.current += 1;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    userEditedCwdRef.current = false;

    const seq = ++loadSeqRef.current;
    const initIdentity = identityPropRef.current;
    const initDefaultCwd = defaultCwdPropRef.current?.trim() || "";
    const initMode = modeRef.current;
    const initComboId = combinationIdRef.current;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setTerminalApp(preferredTerminalRef.current);

    const initialCwd = initDefaultCwd || readRememberedLaunchCwd(initIdentity);
    cwdRef.current = initialCwd;
    setCwd(initialCwd);

    void Promise.allSettled([
      bridge.invoke<IdentityCatalogResponse>("core.identities.catalog", { includeDocument: true }),
      bridge.invoke<{ harnesses: HarnessEntry[]; adapters?: HarnessAdapterSummary[] }>("harnesses.list", {}),
      bridge.invoke<TerminalAppsResult>("locations.terminalApps", {}),
    ])
      .then(([catRes, harRes, appsRes]) => {
        if (seq !== loadSeqRef.current) return;
        const nextIdentities =
          catRes.status === "fulfilled" ? (catRes.value.identities ?? []).map(normalizeWorkbenchItem) : [];
        const nextHarnesses = harRes.status === "fulfilled" ? (harRes.value.harnesses ?? []) : [];
        const nextApps = appsRes.status === "fulfilled" ? (appsRes.value.apps ?? []) : [];
        const nextDefaultExternal = appsRes.status === "fulfilled" ? (appsRes.value.defaultApp ?? null) : null;
        const nextEmbeddedSupported =
          appsRes.status === "fulfilled" && typeof appsRes.value.embeddedSupported === "boolean"
            ? appsRes.value.embeddedSupported
            : bridge?.platform !== "win32";
        const mergedCapabilities: Record<string, QuickLaunchCapabilities> = {};
        if (harRes.status === "fulfilled") {
          for (const adapter of harRes.value.adapters ?? []) {
            if (adapter.targetId && adapter.capabilities) {
              mergedCapabilities[adapter.targetId] = adapter.capabilities;
            }
          }
        }
        if (catRes.status === "fulfilled" && catRes.value.adapterCapabilities) {
          for (const [tid, cap] of Object.entries(catRes.value.adapterCapabilities as Record<string, AdapterCapabilitySummary>)) {
            mergedCapabilities[tid] = { ...mergedCapabilities[tid], ...cap };
          }
        }

        setIdentities(nextIdentities);
        setHarnesses(nextHarnesses);
        setAdapterCapabilities(mergedCapabilities);
        setTerminalApps(nextApps);
        setDefaultExternalAppId(nextDefaultExternal);
        setEmbeddedSupported(nextEmbeddedSupported);

        if (catRes.status === "rejected") {
          setLoadError(formatIdentityError(catRes.reason));
          return;
        }

        if (initMode === "combination" && initComboId) {
          const { mounted, others } = partitionIdentitiesForCombination(nextIdentities, initComboId);
          const firstSource = others[0] ?? mounted[0];
          const firstSourceKey = firstSource ? identityRefKey(firstSource.ref) : "";
          setForkSourceKey(firstSourceKey);
          const firstDerived = others.find((item) => !item.default && item.ref.identity);
          setAttachTargetId(firstDerived?.ref.identity ?? "");
          setCreateBaseHarnessId(nextHarnesses[0]?.id ?? "");

          if (mounted.length > 0) {
            setComboStrategy("mounted");
            setSelectedRefKey(identityRefKey(mounted[0].ref));
          } else if (firstSource) {
            setComboStrategy("fork");
            syncSuggestedForkFieldsRef.current(firstSourceKey, nextIdentities);
          } else {
            setComboStrategy("create");
            syncSuggestedForkFieldsRef.current(nextHarnesses[0]?.id ?? "base", nextIdentities);
          }
        } else {
          if (initIdentity) {
            const lockedKey = identityRefKey(initIdentity);
            setSelectedRefKey(lockedKey);
            if (!userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
              const remembered = readRememberedLaunchCwd(initIdentity);
              if (remembered) {
                cwdRef.current = remembered;
                setCwd(remembered);
              }
            }
          } else {
            const { ordered, preferredKeys: prefKeys } = prioritizePreferredIdentities(
              nextIdentities,
              preferredIdentityRefsRef.current,
            );
            const lastKey = readStorage(LAST_IDENTITY_KEY);
            const fallback =
              ordered.find((item) => prefKeys.has(identityRefKey(item.ref))) ??
              ordered.find((item) => identityRefKey(item.ref) === lastKey) ??
              ordered.find((item) => !item.default) ??
              ordered[0];
            if (fallback) {
              const key = identityRefKey(fallback.ref);
              setSelectedRefKey(key);
              if (!userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
                const remembered = readRememberedLaunchCwd(fallback.ref);
                if (remembered) {
                  cwdRef.current = remembered;
                  setCwd(remembered);
                }
              }
            }
          }
        }
      })
      .finally(() => {
        if (seq === loadSeqRef.current) setLoading(false);
      });
  }, [bridge, open]);

  useEffect(() => {
    if (!open || userEditedCwdRef.current) return;
    const trimmed = defaultCwd?.trim() ?? "";
    if (trimmed && trimmed !== cwdRef.current) {
      cwdRef.current = trimmed;
      setCwd(trimmed);
    }
  }, [open, defaultCwd]);

  const allIdentityOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const associatedLabel = tr("shared.launch.associatedTag", "工作区关联");
    return orderedIdentities.map((item) => {
      const key = identityRefKey(item.ref);
      const baseLabel = item.default
        ? `${item.name} (${tr("shared.identity.baseTag", "基类")})`
        : `${item.name} (${item.ref.identity ?? item.id})`;
      return {
        value: key,
        label: preferredKeys.has(key) ? `${baseLabel} · ${associatedLabel}` : baseLabel,
      };
    });
  }, [locale, orderedIdentities, preferredKeys]);

  const mountedComboOptions = useMemo<SelectOptionItem[]>(
    () =>
      mountedComboIdentities.map((item) => ({
        value: identityRefKey(item.ref),
        label: `${item.name} (${item.ref.identity ?? item.id})`,
      })),
    [mountedComboIdentities],
  );

  const attachableDerivedOptions = useMemo<SelectOptionItem[]>(
    () =>
      attachableDerived.map((item) => ({
        value: item.ref.identity ?? item.id,
        label: `${item.name} (${item.ref.identity ?? item.id})`,
      })),
    [attachableDerived],
  );

  const baseHarnessOptions = useMemo<SelectOptionItem[]>(
    () => harnesses.map((h) => ({ value: h.id, label: `${h.name} (${h.targetId})` })),
    [harnesses],
  );

  const comboStrategyOptions = useMemo<readonly PaperSegmentedOption<ComboStrategy>[]>(() => {
    void locale;
    return [
      {
        value: "mounted",
        label: tr("shared.launch.comboTabMounted", "已挂载 ({count})", { count: mountedComboIdentities.length }),
        disabled: mountedComboIdentities.length === 0,
      },
      {
        value: "fork",
        label: tr("shared.launch.comboTabFork", "复制新身份"),
        disabled: identities.length === 0,
      },
      {
        value: "attach",
        label: tr("shared.launch.comboTabAttach", "加入已有"),
        disabled: attachableDerived.length === 0,
      },
      {
        value: "create",
        label: tr("shared.launch.comboTabCreate", "从基类新建"),
        disabled: harnesses.length === 0,
      },
    ];
  }, [attachableDerived.length, harnesses.length, identities.length, locale, mountedComboIdentities.length]);

  const lockedIdentityItem = identity ? identityByKey.get(identityRefKey(identity)) : undefined;
  const trimmedRecordId = recordId?.trim() || "";
  const trimmedNativeSessionId = nativeSessionId?.trim() || "";
  const isRecordResume = mode === "handoff" && Boolean(trimmedRecordId);
  const isHandoffResume = mode === "handoff" && Boolean(trimmedRecordId || trimmedNativeSessionId);
  const activeIdentityItem =
    mode === "combination"
      ? comboStrategy === "mounted"
        ? identityByKey.get(selectedRefKey)
        : undefined
      : lockedIdentityItem ?? identityByKey.get(selectedRefKey);

  const harnessTargetById = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of harnesses) map.set(h.id, h.targetId);
    return map;
  }, [harnesses]);

  const effectiveTargetId = useMemo(() => {
    const resolveItemTarget = (item?: IdentityWorkbenchItem) =>
      item?.targetId ?? (item?.harnessId ? harnessTargetById.get(item.harnessId) : undefined);
    if (isRecordResume) {
      return targetId || resolveItemTarget(lockedIdentityItem) || (identity?.harness ? harnessTargetById.get(identity.harness) : undefined);
    }
    if (mode === "combination") {
      if (comboStrategy === "mounted") return resolveItemTarget(identityByKey.get(selectedRefKey));
      if (comboStrategy === "fork") return resolveItemTarget(identityByKey.get(forkSourceKey));
      if (comboStrategy === "attach") {
        const target = attachableDerived.find((item) => (item.ref.identity ?? item.id) === attachTargetId);
        return resolveItemTarget(target);
      }
      return createBaseHarnessId ? harnessTargetById.get(createBaseHarnessId) : undefined;
    }
    return (
      resolveItemTarget(activeIdentityItem) ??
      (identity?.harness ? harnessTargetById.get(identity.harness) : undefined) ??
      targetId
    );
  }, [
    activeIdentityItem,
    attachTargetId,
    attachableDerived,
    comboStrategy,
    createBaseHarnessId,
    forkSourceKey,
    harnessTargetById,
    identity?.harness,
    identityByKey,
    isRecordResume,
    lockedIdentityItem,
    mode,
    selectedRefKey,
    targetId,
  ]);

  const effectiveRouteMode = useMemo<IdentitySupplyMode>(() => {
    if (isRecordResume) {
      return lockedIdentityItem ? getIdentitySupplyMode(lockedIdentityItem) : "native";
    }
    if (mode === "combination") {
      if (comboStrategy === "mounted") {
        const item = identityByKey.get(selectedRefKey);
        return item ? getIdentitySupplyMode(item) : "native";
      }
      if (comboStrategy === "fork") {
        const item = identityByKey.get(forkSourceKey);
        return item ? getIdentitySupplyMode(item) : "native";
      }
      if (comboStrategy === "attach") {
        const target = attachableDerived.find((item) => (item.ref.identity ?? item.id) === attachTargetId);
        return target ? getIdentitySupplyMode(target) : "native";
      }
      return "native";
    }
    return activeIdentityItem ? getIdentitySupplyMode(activeIdentityItem) : "native";
  }, [
    activeIdentityItem,
    attachTargetId,
    attachableDerived,
    comboStrategy,
    forkSourceKey,
    identityByKey,
    isRecordResume,
    lockedIdentityItem,
    mode,
    selectedRefKey,
  ]);

  const effectiveCapabilities = effectiveTargetId ? adapterCapabilities[effectiveTargetId] : undefined;
  const launchableExternalIds = useMemo(
    () => terminalApps.filter((app) => app.launchable).map((app) => app.id),
    [terminalApps],
  );
  const hasLaunchableExternal = launchableExternalIds.length > 0;
  const preferredExternalApp = useMemo(
    () =>
      terminalApps.find((app) => app.launchable && app.id === defaultExternalAppId) ??
      terminalApps.find((app) => app.launchable) ??
      null,
    [defaultExternalAppId, terminalApps],
  );

  const launchState = useMemo(
    () =>
      evaluateQuickLaunchState({
        hasTarget: !loading && Boolean(effectiveTargetId),
        capabilities: effectiveCapabilities,
        routeMode: effectiveRouteMode,
        isHandoffResume,
        isRecordResume,
        isCombination: mode === "combination",
        preferredTerminal,
        selectedTarget: terminalApp,
        embeddedTerminalSupported: embeddedSupported,
        hasLaunchableExternalTerminal: loading ? true : hasLaunchableExternal,
        availableExternalTerminalIds: loading ? undefined : launchableExternalIds,
      }),
    [
      effectiveCapabilities,
      effectiveRouteMode,
      effectiveTargetId,
      embeddedSupported,
      hasLaunchableExternal,
      isHandoffResume,
      isRecordResume,
      launchableExternalIds,
      loading,
      mode,
      preferredTerminal,
      terminalApp,
    ],
  );

  const resolvedExternalApp = useMemo(() => {
    const target = launchState.resolvedTarget;
    if (target && target !== "auto" && target !== "cli-workbench" && target !== "native-desktop") {
      const explicit = terminalApps.find((app) => app.launchable && app.id === target);
      if (explicit) return explicit;
    }
    return preferredExternalApp;
  }, [launchState.resolvedTarget, preferredExternalApp, terminalApps]);

  const effectiveLaunchTarget: QuickLaunchTarget =
    launchState.resolvedTarget ?? (launchState.canDesktop ? "native-desktop" : terminalApp);

  const launchTargetOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    const opts: SelectOptionItem[] = [];
    if (launchState.canTui) {
      const workbenchOption: SelectOptionItem = embeddedSupported
        ? { value: "cli-workbench", label: tr("shared.launch.terminalWorkbench", "内置 CLI 工作台（推荐）") }
        : {
            value: "cli-workbench",
            label: tr("shared.launch.terminalWorkbenchUnsupported", "内置 CLI 工作台（Windows 暂不支持）"),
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
      if (embeddedSupported) {
        opts.push(workbenchOption, ...externalOpts);
      } else {
        opts.push(...externalOpts, workbenchOption);
      }
    }
    if (launchState.canDesktop) {
      opts.push({
        value: "native-desktop",
        label:
          launchState.desktopDisabledReason === "gateway"
            ? tr("shared.launch.targetDesktopGatewayDisabled", "原生桌面端（不支持隔离网关路由）")
            : launchState.desktopDisabledReason === "account"
              ? tr("shared.launch.targetDesktopAccountDisabled", "原生桌面端（不支持独立账号池）")
              : tr("shared.launch.targetDesktop", "原生桌面端（外部程序）"),
        disabled: !launchState.desktopSelectable,
      });
    }
    if (
      launchState.resolvedTarget &&
      !opts.some((opt) => opt.value === launchState.resolvedTarget)
    ) {
      opts.push({ value: launchState.resolvedTarget, label: launchState.resolvedTarget });
    }
    return opts;
  }, [
    embeddedSupported,
    hasLaunchableExternal,
    launchState.canDesktop,
    launchState.canTui,
    launchState.desktopDisabledReason,
    launchState.desktopSelectable,
    launchState.resolvedTarget,
    locale,
    terminalApps,
  ]);

  const blockNotice: { tone: NoticeTone; text: string } | null = useMemo(() => {
    void locale;
    switch (launchState.blockReason) {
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
            "Windows 暂不支持内置终端，且未检测到可用的外部终端（Windows Terminal 或 PowerShell）。请先安装 Windows Terminal 后重试。",
          ),
        };
      case "engine-unsupported":
        return { tone: "info", text: unifiedLaunchUnsupportedHint() };
      default:
        return null;
    }
  }, [launchState.blockReason, locale]);

  const showLaunchTargetPicker = launchState.canLaunch && launchTargetOptions.length > 1;

  const launchTargetHint = useMemo(() => {
    void locale;
    if (launchState.canTui && launchState.desktopDisabledReason) {
      return desktopRouteBoundaryHint(launchState.desktopDisabledReason);
    }
    if (!embeddedSupported && launchState.canTui) {
      return tr(
        "shared.launch.externalOverrideHint",
        "Windows 下将使用外部终端启动，可按本次需要切换终端或原生桌面端。",
      );
    }
    if (launchState.canTui && launchState.canDesktop) {
      return tr(
        "shared.launch.dualOverrideHint",
        "默认沿用终端偏好，可在内置 CLI 工作台、外部终端与原生桌面端之间自由切换（仅本次生效）。",
      );
    }
    return tr("shared.launch.terminalOverrideHint", "默认沿用全局设置，此处切换仅对本次启动生效。");
  }, [embeddedSupported, launchState.canDesktop, launchState.canTui, launchState.desktopDisabledReason, locale]);

  const launchResolvedIdentity = async (
    targetRef: CoreIdentityRef,
    targetName: string,
    targetHarnessId: string | undefined,
    targetAvatar: string | undefined,
    useRecordId?: string,
    useNativeSessionId?: string,
  ) => {
    if (!bridge || !launchState.resolvedTarget) return;
    const trimmedCwd = cwd.trim();
    if (!useRecordId && launchState.requiresCwd && !trimmedCwd) {
      throw new Error(tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"));
    }
    const key = identityRefKey(targetRef);
    const request = buildQuickLaunchRequest({
      terminalApp: launchState.resolvedTarget,
      targetRef,
      cwd: trimmedCwd,
      recordId: useRecordId,
      nativeSessionId: useNativeSessionId,
      supportsDesktopDirectory: launchState.desktopDirectorySupported,
    });

    if (request.method === "locations.openDesktop") {
      const desktopRes = await bridge.invoke<HarnessOpenDesktopResult>(request.method, request.params);
      if (desktopRes?.opened === false) {
        throw new Error(tr("shared.launch.errDesktopOpenFailed", "未能打开原生桌面端，请检查本机客户端是否可用。"));
      }
      if (!useRecordId) {
        recordRecentLaunchedIdentity({
          key,
          ref: targetRef,
          name: targetName,
          harnessId: targetHarnessId,
          avatar: targetAvatar,
          cwd: desktopRes?.directoryApplied === false ? "" : (request.params.cwd ?? ""),
        });
      }
      onLaunched?.({
        mode: "desktop",
        identityRef: targetRef,
        identityName: targetName,
        ...(request.params.cwd ? { cwd: request.params.cwd } : {}),
        ...(desktopRes?.directoryApplied !== undefined ? { directoryApplied: desktopRes.directoryApplied } : {}),
      });
      onClose();
      return;
    }

    if (request.method === "sessions.openTui") {
      const res = await bridge.invoke<OpenTuiResult>(request.method, request.params);
      const resolvedRef: CoreIdentityRef = res?.session?.meta?.identityId
        ? { identity: res.session.meta.identityId }
        : res?.session?.meta?.harnessId
          ? { harness: res.session.meta.harnessId }
          : targetRef;
      const resolvedName = res?.session?.meta?.identityName ?? targetName;
      if (!useRecordId) {
        recordRecentLaunchedIdentity({
          key,
          ref: targetRef,
          name: targetName,
          harnessId: targetHarnessId,
          avatar: targetAvatar,
          cwd: res?.session?.cwd ?? trimmedCwd,
        });
      }
      onLaunched?.({
        mode: "embedded",
        terminalId: res?.session?.terminalId,
        terminalApp: "cli-workbench",
        identityRef: resolvedRef,
        identityName: resolvedName,
        cwd: res?.session?.cwd ?? trimmedCwd,
        recordId: res?.session?.meta?.recordId ?? useRecordId ?? null,
        nativeSessionId: res?.nativeSessionId ?? useNativeSessionId ?? null,
      });
      onClose();
      return;
    }

    const extRes = await bridge.invoke<ExternalOpenTuiResult>(request.method, request.params);
    if (!useRecordId) {
      recordRecentLaunchedIdentity({
        key,
        ref: targetRef,
        name: targetName,
        harnessId: targetHarnessId,
        avatar: targetAvatar,
        cwd: trimmedCwd,
      });
    }
    onLaunched?.({
      mode: "external",
      terminalApp: extRes?.terminalApp ?? launchState.resolvedTarget,
      identityRef: targetRef,
      identityName: targetName,
      cwd: trimmedCwd,
      recordId: extRes?.recordId ?? useRecordId ?? null,
      nativeSessionId: extRes?.nativeSessionId ?? useNativeSessionId ?? null,
    });
    onClose();
  };

  const handleSubmitLaunch = async () => {
    if (!bridge || submitBusy || !launchState.canLaunch) return;
    setSubmitBusy(true);
    setActionError(null);
    try {
      if (mode === "combination" && combinationId) {
        if (comboStrategy === "mounted") {
          const picked = identityByKey.get(selectedRefKey);
          if (!picked) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
          await launchResolvedIdentity(
            picked.ref,
            picked.name,
            getIdentityParentHarnessId(picked),
            picked.avatar,
          );
          return;
        }
        if (comboStrategy === "fork") {
          const source = identityByKey.get(forkSourceKey);
          if (!source) throw new Error(tr("shared.launch.errPickSource", "请选择要复制的源身份。"));
          const trimmedNewId = newIdentityId.trim();
          if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
          if (launchState.requiresCwd && !cwd.trim()) throw new Error(tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"));
          const copiedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
            ...source.ref,
            newId: trimmedNewId,
            ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
            combinationId,
          });
          const copied = normalizeWorkbenchItem(copiedRaw);
          await launchResolvedIdentity(
            copied.ref,
            copied.name,
            getIdentityParentHarnessId(copied),
            copied.avatar,
          );
          return;
        }
        if (comboStrategy === "attach") {
          const target = identities.find((item) => !item.default && item.ref.identity === attachTargetId);
          if (!target || !target.ref.identity) {
            throw new Error(tr("shared.launch.errPickIdentity", "请选择一个已有派生身份。"));
          }
          if (launchState.requiresCwd && !cwd.trim()) throw new Error(tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"));
          const savedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.attachCombination", {
            identity: target.ref.identity,
            combinationId,
          });
          const saved = normalizeWorkbenchItem(savedRaw);
          await launchResolvedIdentity(
            saved.ref,
            saved.name,
            getIdentityParentHarnessId(saved),
            saved.avatar,
          );
          return;
        }
        // comboStrategy === "create"
        const trimmedNewId = newIdentityId.trim();
        if (!createBaseHarnessId) throw new Error(tr("shared.launch.errPickBase", "请选择父级基类 Harness。"));
        if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
        if (launchState.requiresCwd && !cwd.trim()) throw new Error(tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"));
        const createdRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
          harness: createBaseHarnessId,
          newId: trimmedNewId,
          ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
          combinationId,
        });
        const created = normalizeWorkbenchItem(createdRaw);
        await launchResolvedIdentity(
          created.ref,
          created.name,
          getIdentityParentHarnessId(created),
          created.avatar,
        );
        return;
      }

      if (isRecordResume) {
        const fallbackRef: CoreIdentityRef = identity ?? activeIdentityItem?.ref ?? { harness: "" };
        await launchResolvedIdentity(
          fallbackRef,
          activeIdentityItem?.name ?? "",
          activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : fallbackRef.harness,
          activeIdentityItem?.avatar,
          trimmedRecordId,
        );
        return;
      }

      const targetRef = identity ?? activeIdentityItem?.ref;
      if (!targetRef) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
      const targetName = activeIdentityItem?.name ?? (targetRef.identity ?? targetRef.harness ?? "");
      const targetHarnessId = activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : targetRef.harness;
      const resumeIds = resolveHandoffResumeIds({
        mode,
        lockedIdentity: identity,
        targetRef,
        recordId,
        nativeSessionId,
      });
      await launchResolvedIdentity(
        targetRef,
        targetName,
        targetHarnessId,
        activeIdentityItem?.avatar,
        resumeIds.recordId,
        resumeIds.nativeSessionId,
      );
    } catch (error) {
      setActionError(formatIdentityError(error));
    } finally {
      setSubmitBusy(false);
    }
  };

  const handleOpenShellDebug = async () => {
    if (!bridge || shellBusy || submitBusy) return;
    const targetRef = identity ?? activeIdentityItem?.ref;
    if (!targetRef) return;
    setShellBusy(true);
    setActionError(null);
    try {
      await bridge.invoke("locations.openTerminal", targetRef);
      onClose();
    } catch (error) {
      setActionError(formatIdentityError(error));
    } finally {
      setShellBusy(false);
    }
  };

  const canSubmit = useMemo(() => {
    if (loading || submitBusy || Boolean(loadError) || !launchState.canLaunch) return false;
    if (isRecordResume) return true;
    if (mode === "combination") {
      if (!combinationId) return false;
      if (comboStrategy === "mounted") return Boolean(selectedRefKey);
      if (comboStrategy === "fork") return Boolean(forkSourceKey && newIdentityId.trim());
      if (comboStrategy === "attach") return Boolean(attachTargetId);
      return Boolean(createBaseHarnessId && newIdentityId.trim());
    }
    return Boolean(identity || selectedRefKey);
  }, [
    attachTargetId,
    combinationId,
    comboStrategy,
    createBaseHarnessId,
    forkSourceKey,
    identity,
    isRecordResume,
    launchState.canLaunch,
    loadError,
    loading,
    mode,
    newIdentityId,
    selectedRefKey,
    submitBusy,
  ]);

  const dialogTitle =
    mode === "combination"
      ? tr("shared.launch.titleCombo", "用组合「{name}」启动身份", { name: combinationName || combinationId || "" })
      : mode === "workspace"
        ? tr("shared.launch.titleWorkspace", "在工作区启动身份")
        : mode === "handoff"
          ? tr("shared.launch.titleHandoff", "续接会话")
          : tr("shared.launch.titleIdentity", "启动身份");

  const primaryLabel =
    mode === "combination"
      ? comboStrategy === "fork"
        ? tr("shared.launch.ctaForkLaunch", "复制出新身份并启动")
        : comboStrategy === "attach"
          ? tr("shared.launch.ctaAttachLaunch", "保存并启动")
          : comboStrategy === "create"
            ? tr("shared.launch.ctaCreateLaunch", "新建身份并启动")
            : launchState.effectiveIsDesktop
              ? tr("shared.launch.ctaLaunchDesktop", "打开原生桌面端")
              : tr("shared.launch.ctaLaunch", "立即启动")
      : launchState.effectiveIsDesktop
        ? tr("shared.launch.ctaLaunchDesktop", "打开原生桌面端")
        : tr("shared.launch.ctaLaunch", "立即启动");

  const canOpenShellDebug =
    mode !== "combination" &&
    !isRecordResume &&
    Boolean(identity || activeIdentityItem) &&
    effectiveRouteMode !== "gateway" &&
    launchState.canTui;

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      onExited={onExited}
      size="md"
      busy={submitBusy || shellBusy}
      eyebrow={
        mode === "combination"
          ? tr("shared.launch.eyebrowCombo", "工具组合快捷启动 · 零临时覆盖")
          : tr("shared.launch.eyebrow", "统一身份启动")
      }
      title={dialogTitle}
      footer={
        <div className="sp-iql-footer">
          <div className="sp-iql-footer-start">
            {canOpenShellDebug && (
              <Button
                size="small"
                variant="quiet"
                busy={shellBusy}
                disabled={submitBusy}
                data-action="open-shell-debug"
                onClick={() => void handleOpenShellDebug()}
              >
                {embeddedSupported
                  ? tr("shared.launch.shellDebugSecondary", "纯 Shell 调试环境")
                  : tr("shared.launch.shellDebugExternal", "在外部终端打开 Shell")}
              </Button>
            )}
          </div>
          <div className="sp-iql-footer-end">
            <Button size="small" disabled={submitBusy || shellBusy} onClick={onClose}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              busy={submitBusy}
              disabled={!canSubmit}
              title={blockNotice?.text}
              data-action="quick-launch-submit"
              onClick={() => void handleSubmitLaunch()}
            >
              {primaryLabel}
            </Button>
          </div>
        </div>
      }
    >
      <div className="sp-iql-body" data-quick-launch-mode={mode} data-launch-target={effectiveLaunchTarget}>
        {loadError && <Notice tone="error" text={loadError} />}
        {actionError && <Notice tone="error" text={actionError} />}
        {blockNotice && <Notice tone={blockNotice.tone} text={blockNotice.text} />}
        {!embeddedSupported && !loading && !hasLaunchableExternal && !blockNotice && (
          <Notice
            tone="warn"
            text={tr(
              "shared.launch.windowsNoTerminalBlock",
              "Windows 暂不支持内置终端，且未检测到可用的外部终端（Windows Terminal 或 PowerShell）。请先安装 Windows Terminal 后重试。",
            )}
          />
        )}
        {!embeddedSupported && launchState.canTui && !launchState.effectiveIsDesktop && !blockNotice && (
          <Notice
            tone="info"
            text={
              resolvedExternalApp
                ? tr(
                    "shared.launch.windowsExternalNotice",
                    "Windows 暂不支持内置终端，将通过外部终端（{app}）启动此身份。",
                    { app: resolvedExternalApp.name },
                  )
                : tr(
                    "shared.launch.windowsExternalNoticeGeneric",
                    "Windows 暂不支持内置终端，将通过系统外部终端启动此身份。",
                  )
            }
          />
        )}
        {launchState.showCombinationDesktopWarning && (
          <Notice
            tone="warn"
            text={
              launchState.canTui
                ? tr(
                    "shared.launch.desktopComboBoundary",
                    "原生桌面端无法在启动时动态挂载工具组合的 Skills / MCP；点击启动仅唤起外部程序（如需携带组合工具运行，请改选 CLI 终端启动）。",
                  )
                : tr(
                    "shared.launch.desktopComboBoundaryPureDesktop",
                    "原生桌面端无法在启动时动态挂载工具组合的 Skills / MCP；点击启动仅唤起外部程序（如需携带组合工具运行，请改选支持 CLI 的身份或基类引擎）。",
                  )
            }
          />
        )}
        {launchState.showDesktopNoDirNotice && (
          <Notice
            tone="info"
            text={tr(
              "shared.launch.desktopNoDirNotice",
              "该桌面端不支持直接按目录打开，将直接唤起程序主窗口（无需填写工作目录）。",
            )}
          />
        )}

        {mode === "combination" && (
          <div className="sp-iql-section">
            <Notice
              tone="info"
              text={tr(
                "shared.launch.comboPolicyNote",
                "所有会话均基于真实持久的身份启动，绝不产生临时覆盖。可直接使用已挂载此组合的身份，或一步从已有身份复制出新身份再启动。",
              )}
            />

            <PaperSegmented<ComboStrategy>
              idPrefix={`${idPrefix}-combo-mode`}
              fullWidth
              ariaLabel={tr("shared.launch.comboStrategyAria", "选择使用此组合的方式")}
              options={comboStrategyOptions}
              value={comboStrategy}
              onChange={(next) => {
                setComboStrategy(next);
                setActionError(null);
                if (next === "fork" && forkSourceKey && !newIdentityId.trim()) {
                  syncSuggestedForkFields(forkSourceKey, identities);
                }
                if (next === "create" && !newIdentityId.trim()) {
                  syncSuggestedForkFields(createBaseHarnessId || "base", identities);
                }
              }}
            />

            {comboStrategy === "mounted" && (
              <div className="sp-iql-mounted-list" data-combo-mounted-list="">
                {mountedComboIdentities.map((item) => {
                  const key = identityRefKey(item.ref);
                  const active = selectedRefKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      className={`sp-iql-identity-option${active ? " is-selected" : ""}`}
                      aria-pressed={active}
                      onClick={() => setSelectedRefKey(key)}
                    >
                      <AvatarBadge src={item.avatar || undefined} name={item.name} size="s" tone="seal" />
                      <span className="sp-iql-option-copy">
                        <strong className="sp-idw-truncate" title={item.name}>{item.name}</strong>
                        <span className="sp-mono sp-meta sp-idw-truncate">
                          {item.ref.identity} · {item.harnessId ?? ""}
                        </span>
                      </span>
                      <StatusBadge tone="ok">{tr("shared.launch.mountedBadge", "已挂载")}</StatusBadge>
                    </button>
                  );
                })}
              </div>
            )}

            {comboStrategy === "fork" && (
              <div className="sp-form" data-combo-fork-panel="">
                <Field label={tr("shared.launch.forkSource", "基于哪个身份复制")} htmlFor={`${idPrefix}-fork-src`} required>
                  <Select
                    id={`${idPrefix}-fork-src`}
                    ariaLabel={tr("shared.launch.forkSource", "基于哪个身份复制")}
                    options={allIdentityOptions}
                    value={forkSourceKey}
                    onChange={(nextKey) => {
                      setForkSourceKey(nextKey);
                      syncSuggestedForkFields(nextKey, identities);
                    }}
                  />
                </Field>
                <div className="sp-form-row">
                  <Field
                    label={tr("shared.launch.newId", "新身份 ID")}
                    htmlFor={`${idPrefix}-fork-id`}
                    required
                    hint={
                      existingIdentityIds.has(newIdentityId.trim())
                        ? tr("shared.launch.idExistsWarn", "该 ID 已存在，请换一个。")
                        : undefined
                    }
                  >
                    <input
                      id={`${idPrefix}-fork-id`}
                      className="sp-input sp-input--mono"
                      value={newIdentityId}
                      onChange={(event) => setNewIdentityId(event.target.value)}
                    />
                  </Field>
                  <Field label={tr("shared.launch.newName", "新身份名称")} htmlFor={`${idPrefix}-fork-name`}>
                    <input
                      id={`${idPrefix}-fork-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => setNewIdentityName(event.target.value)}
                    />
                  </Field>
                </div>
              </div>
            )}

            {comboStrategy === "attach" && (
              <div className="sp-form" data-combo-attach-panel="">
                <Field
                  label={tr("shared.launch.attachTarget", "将此组合写入以下已有身份")}
                  htmlFor={`${idPrefix}-attach-id`}
                  required
                  hint={tr("shared.launch.attachHint", "保存后会把该组合持久追加到所选身份的工具列表中。")}
                >
                  <Select
                    id={`${idPrefix}-attach-id`}
                    ariaLabel={tr("shared.launch.attachTarget", "将此组合写入以下已有身份")}
                    options={attachableDerivedOptions}
                    value={attachTargetId}
                    onChange={setAttachTargetId}
                  />
                </Field>
              </div>
            )}

            {comboStrategy === "create" && (
              <div className="sp-form" data-combo-create-panel="">
                <Field label={tr("shared.identity.fieldParentBase", "父级基类 Harness")} htmlFor={`${idPrefix}-create-base`} required>
                  <Select
                    id={`${idPrefix}-create-base`}
                    ariaLabel={tr("shared.identity.fieldParentBase", "父级基类 Harness")}
                    options={baseHarnessOptions}
                    value={createBaseHarnessId}
                    onChange={(nextId) => {
                      setCreateBaseHarnessId(nextId);
                      syncSuggestedForkFields(nextId, identities);
                    }}
                  />
                </Field>
                <div className="sp-form-row">
                  <Field label={tr("shared.launch.newId", "新身份 ID")} htmlFor={`${idPrefix}-create-id`} required>
                    <input
                      id={`${idPrefix}-create-id`}
                      className="sp-input sp-input--mono"
                      value={newIdentityId}
                      onChange={(event) => setNewIdentityId(event.target.value)}
                    />
                  </Field>
                  <Field label={tr("shared.launch.newName", "新身份名称")} htmlFor={`${idPrefix}-create-name`}>
                    <input
                      id={`${idPrefix}-create-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => setNewIdentityName(event.target.value)}
                    />
                  </Field>
                </div>
              </div>
            )}
          </div>
        )}

        {mode !== "combination" && (
          <div className="sp-form">
            {isRecordResume ? (
              <div className="sp-iql-locked-card" data-resume-record-card="">
                <div className="sp-iql-option-copy">
                  <strong className="sp-idw-truncate">
                    {tr("shared.launch.resumeRecordTitle", "沿原记录（原身份/原目录）续接")}
                  </strong>
                  <span
                    className="sp-mono sp-meta sp-idw-truncate"
                    title={defaultCwd ? `${defaultCwd} · ${trimmedRecordId}` : trimmedRecordId}
                  >
                    {defaultCwd ? `${defaultCwd} · ${trimmedRecordId}` : trimmedRecordId}
                  </span>
                </div>
                <StatusBadge tone="idle">{tr("shared.launch.resumeRecordBadge", "原记录")}</StatusBadge>
              </div>
            ) : identity && lockedIdentityItem ? (
              <div className="sp-iql-locked-card">
                <AvatarBadge
                  src={lockedIdentityItem.avatar || undefined}
                  name={lockedIdentityItem.name}
                  size="m"
                  tone={lockedIdentityItem.default ? "gold" : "seal"}
                />
                <div className="sp-iql-option-copy">
                  <strong className="sp-idw-truncate" title={lockedIdentityItem.name}>
                    {lockedIdentityItem.name}
                  </strong>
                  <span className="sp-mono sp-meta sp-idw-truncate">
                    {lockedIdentityItem.default
                      ? `${tr("shared.identity.baseTag", "基类")} · ${lockedIdentityItem.ref.harness}`
                      : `${lockedIdentityItem.ref.identity} · ${lockedIdentityItem.harnessId ?? ""}`}
                  </span>
                </div>
                {workspaceName && <StatusBadge tone="idle">{workspaceName}</StatusBadge>}
              </div>
            ) : (
              <Field
                label={tr("shared.launch.pickIdentity", "选择启动身份")}
                htmlFor={`${idPrefix}-pick-id`}
                required
                hint={
                  preferredKeys.size > 0
                    ? tr("shared.launch.associatedPriorityHint", "已将当前工作区关联的 {count} 个身份置顶并优先预选。", {
                        count: preferredKeys.size,
                      })
                    : undefined
                }
              >
                <Select
                  id={`${idPrefix}-pick-id`}
                  ariaLabel={tr("shared.launch.pickIdentity", "选择启动身份")}
                  options={allIdentityOptions}
                  value={selectedRefKey}
                  placeholder={tr("shared.launch.pickIdentityPh", "选择一个基类引擎或派生身份…")}
                  onChange={(nextKey) => {
                    setSelectedRefKey(nextKey);
                    const picked = identityByKey.get(nextKey);
                    if (picked && !userEditedCwdRef.current && !defaultCwdPropRef.current?.trim()) {
                      const remembered = readRememberedLaunchCwd(picked.ref);
                      if (remembered) {
                        cwdRef.current = remembered;
                        setCwd(remembered);
                      }
                    }
                  }}
                />
              </Field>
            )}
          </div>
        )}

        {(launchState.showCwdField || showLaunchTargetPicker) && (
          <div className="sp-form sp-iql-env-fields">
            {launchState.showCwdField && (
              <Field
                label={tr("shared.launch.fieldCwd", "工作目录")}
                htmlFor={`${idPrefix}-cwd`}
                required={launchState.requiresCwd}
                hint={
                  launchState.effectiveIsDesktop
                    ? tr(
                        "shared.launch.cwdDesktopOptionalHint",
                        "选填；填写后将带该目录唤起原生桌面端，留空则直接打开主窗口。",
                      )
                    : workspaceId
                      ? tr("shared.launch.cwdWorkspaceHint", "已绑定当前工作区目录。")
                      : tr("shared.launch.cwdRememberHint", "必填，将自动记住此身份上次使用的目录。")
                }
              >
                <DirectoryPickerField
                  id={`${idPrefix}-cwd`}
                  value={cwd}
                  onChange={handleCwdChange}
                  title={tr("shared.launch.pickCwdTitle", "选择启动目录")}
                  placeholder={tr("shared.launch.cwdPlaceholder", "请选择或输入工作目录（例如 /Users/you/project）")}
                  chooseLabel={tr("shared.action.browse", "浏览…")}
                />
              </Field>
            )}

            {showLaunchTargetPicker && (
              <Field
                label={tr("shared.launch.fieldTerminal", "启动方式")}
                htmlFor={`${idPrefix}-term`}
                hint={launchTargetHint}
              >
                <Select
                  id={`${idPrefix}-term`}
                  ariaLabel={tr("shared.launch.fieldTerminal", "启动方式")}
                  options={launchTargetOptions}
                  value={effectiveLaunchTarget}
                  onChange={(val) => setTerminalApp(val as QuickLaunchTarget)}
                />
              </Field>
            )}
          </div>
        )}
      </div>
    </LightDialog>
  );
}
