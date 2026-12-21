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
import { slugifyHikooId, validateHikooIdInput } from "../hikoo-id.js";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button, Notice, StatusBadge, type NoticeTone } from "./controls.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";
import { DirectoryPickerField, Field, Select, focusFormField, type SelectOptionItem } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { ResourceIdField } from "./resource-id-field.js";
import { PaperSegmented, type PaperSegmentedOption } from "./sliding-indicator.js";
import { LightDialog } from "./surfaces.js";
import {
  desktopPureRouteBoundaryHint,
  desktopRouteBoundaryHint,
  tuiResumeUnsupportedHint,
  unifiedLaunchUnsupportedHint,
} from "./tui-support.js";
import {
  extractLoginRequiredTarget,
  isValidAbsoluteCwdFormat,
  resolveLoginNavItemId,
  type CliLoginRedirectTarget,
} from "../terminal/cli-workbench-model.js";
import {
  buildQuickLaunchRequest,
  evaluateQuickLaunchState,
  formatIdentityError,
  getIdentityParentHarnessId,
  getIdentityLaunchRouteMode,
  identityRefKey,
  normalizeWorkbenchItem,
  partitionIdentitiesForCombination,
  prioritizePreferredIdentities,
  resolveEffectiveHarnessCapabilities,
  resolveHandoffResumeIds,
  suggestForkedIdentityId,
  type IdentityCatalogResponse,
  type IdentitySupplyMode,
  type IdentityWorkbenchItem,
  type QuickLaunchPrimaryMode,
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
  onOpenLogin?: (target: CliLoginRedirectTarget) => void;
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
const LAST_MODE_PREFIX = "hikoo.launch.lastMode.";
const LAST_GLOBAL_CWD_KEY = "hikoo.launch.lastGlobalCwd";
const LAST_IDENTITY_KEY = "hikoo.launch.lastIdentity";
const RECENT_IDENTITIES_KEY = "hikoo.launch.recentIdentities";
const MAX_RECENT_IDENTITIES = 8;

const CLI_MODE_ICON = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="3" width="12" height="10" rx="2" />
    <path d="M5 6.5 7 8 5 9.5M8.5 9.5h2.5" />
  </svg>
);

const DESKTOP_MODE_ICON = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="2.75" width="12" height="8.5" rx="1.75" />
    <path d="M5.5 13.5h5M8 11.25v2.25" />
  </svg>
);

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

function readRememberedLaunchModeByKey(key: string): QuickLaunchPrimaryMode | null {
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
  onOpenLogin,
}: IdentityQuickLaunchDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();
  const idPrefix = useId();

  const preferredTerminal: DefaultTerminalApp = preferences.defaultTerminalApp ?? "cli-workbench";

  const [identities, setIdentities] = useState<IdentityWorkbenchItem[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessEntry[]>([]);
  const [adapters, setAdapters] = useState<HarnessAdapterSummary[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [harnessCapabilities, setHarnessCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [terminalApps, setTerminalApps] = useState<TerminalAppsResult["apps"]>([]);
  const [defaultExternalAppId, setDefaultExternalAppId] = useState<TerminalAppsResult["defaultApp"]>(null);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() => bridge?.platform !== "win32");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [shellBusy, setShellBusy] = useState(false);
  const [comboSubmitted, setComboSubmitted] = useState(false);
  const [loginRedirect, setLoginRedirect] = useState<CliLoginRedirectTarget | null>(null);

  const [selectedRefKey, setSelectedRefKey] = useState("");
  const [cwd, setCwd] = useState("");
  const [selectedPrimaryMode, setSelectedPrimaryMode] = useState<QuickLaunchPrimaryMode>("cli");
  const [cliTerminalApp, setCliTerminalApp] = useState<DefaultTerminalApp>(preferredTerminal);

  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const userEditedCwdRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastSyncedModeKeyRef = useRef("");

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

  const [comboIdEdited, setComboIdEdited] = useState(false);
  const comboIdEditedRef = useRef(false);
  comboIdEditedRef.current = comboIdEdited;

  const syncSuggestedForkFields = useCallback(
    (sourceKey: string, allItems: readonly IdentityWorkbenchItem[], forceId = false) => {
      const src = allItems.find((item) => identityRefKey(item.ref) === sourceKey);
      const idSet = new Set(allItems.filter((i) => !i.default && i.ref.identity).map((i) => i.ref.identity!));
      const srcSlug = src?.ref.identity ?? src?.ref.harness ?? "identity";
      const suffix = combinationId || "combo";
      if (forceId || !comboIdEditedRef.current) {
        setNewIdentityId(suggestForkedIdentityId(srcSlug, suffix, idSet));
      }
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
    lastSyncedModeKeyRef.current = "";
    setComboIdEdited(false);
    comboIdEditedRef.current = false;

    const seq = ++loadSeqRef.current;
    const initIdentity = identityPropRef.current;
    const initDefaultCwd = defaultCwdPropRef.current?.trim() || "";
    const initMode = modeRef.current;
    const initComboId = combinationIdRef.current;
    setLoading(true);
    setLoadError(null);
    setComboSubmitted(false);
    setCliTerminalApp(preferredTerminalRef.current);
    setSelectedPrimaryMode(readRememberedLaunchMode(initIdentity) ?? "cli");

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
        const nextAdapters = harRes.status === "fulfilled" ? (harRes.value.adapters ?? []) : [];
        const nextApps = appsRes.status === "fulfilled" ? (appsRes.value.apps ?? []) : [];
        const nextDefaultExternal = appsRes.status === "fulfilled" ? (appsRes.value.defaultApp ?? null) : null;
        const nextEmbeddedSupported =
          appsRes.status === "fulfilled" && typeof appsRes.value.embeddedSupported === "boolean"
            ? appsRes.value.embeddedSupported
            : bridge?.platform !== "win32";
        const nextAdapterCaps: Record<string, AdapterCapabilitySummary> =
          catRes.status === "fulfilled" && catRes.value.adapterCapabilities ? catRes.value.adapterCapabilities : {};
        const nextHarnessCaps: Record<string, AdapterCapabilitySummary> =
          catRes.status === "fulfilled" && catRes.value.harnessCapabilities ? catRes.value.harnessCapabilities : {};

        setIdentities(nextIdentities);
        setHarnesses(nextHarnesses);
        setAdapters(nextAdapters);
        setAdapterCapabilities(nextAdapterCaps);
        setHarnessCapabilities(nextHarnessCaps);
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
    const baseTag = tr("shared.identity.baseTag", "基类");
    const harnessNameById = new Map(harnesses.map((h) => [h.id, h.name]));
    return orderedIdentities.map((item) => {
      const key = identityRefKey(item.ref);
      const baseLabel = item.default ? `${item.name} · ${baseTag}` : item.name;
      const parentName = !item.default && item.harnessId ? harnessNameById.get(item.harnessId) : undefined;
      return {
        value: key,
        label: preferredKeys.has(key) ? `${baseLabel} · ${associatedLabel}` : baseLabel,
        ...(parentName && parentName !== item.name ? { description: parentName } : {}),
      };
    });
  }, [harnesses, locale, orderedIdentities, preferredKeys]);

  const mountedComboOptions = useMemo<SelectOptionItem[]>(
    () =>
      mountedComboIdentities.map((item) => ({
        value: identityRefKey(item.ref),
        label: item.name,
      })),
    [mountedComboIdentities],
  );

  const attachableDerivedOptions = useMemo<SelectOptionItem[]>(
    () =>
      attachableDerived.map((item) => ({
        value: item.ref.identity ?? item.id,
        label: item.name,
      })),
    [attachableDerived],
  );

  const baseHarnessOptions = useMemo<SelectOptionItem[]>(
    () => harnesses.map((h) => ({ value: h.id, label: h.name })),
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

  const harnessById = useMemo(() => {
    const map = new Map<string, HarnessEntry>();
    for (const h of harnesses) map.set(h.id, h);
    return map;
  }, [harnesses]);

  const adaptersByTarget = useMemo(() => {
    const map = new Map<string, HarnessAdapterSummary>();
    for (const adapter of adapters) map.set(adapter.targetId, adapter);
    return map;
  }, [adapters]);

  const harnessTargetById = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of harnesses) map.set(h.id, h.targetId);
    return map;
  }, [harnesses]);

  const effectiveHarnessId = useMemo(() => {
    const resolveItemHarness = (item?: IdentityWorkbenchItem) =>
      item ? getIdentityParentHarnessId(item) || undefined : undefined;
    if (isRecordResume) {
      return resolveItemHarness(lockedIdentityItem) || identity?.harness || undefined;
    }
    if (mode === "combination") {
      if (comboStrategy === "mounted") return resolveItemHarness(identityByKey.get(selectedRefKey));
      if (comboStrategy === "fork") return resolveItemHarness(identityByKey.get(forkSourceKey));
      if (comboStrategy === "attach") {
        const target = attachableDerived.find((item) => (item.ref.identity ?? item.id) === attachTargetId);
        return resolveItemHarness(target);
      }
      return createBaseHarnessId || undefined;
    }
    return resolveItemHarness(activeIdentityItem) || identity?.harness || undefined;
  }, [
    activeIdentityItem,
    attachTargetId,
    attachableDerived,
    comboStrategy,
    createBaseHarnessId,
    forkSourceKey,
    identity?.harness,
    identityByKey,
    isRecordResume,
    lockedIdentityItem,
    mode,
    selectedRefKey,
  ]);

  const activeTargetRefKey = useMemo(() => {
    if (isRecordResume) {
      return identity ? identityRefKey(identity) : lockedIdentityItem ? identityRefKey(lockedIdentityItem.ref) : "";
    }
    if (mode === "combination") {
      if (comboStrategy === "mounted") return selectedRefKey;
      if (comboStrategy === "fork") return forkSourceKey;
      if (comboStrategy === "attach") return attachTargetId ? `identity:${attachTargetId}` : "";
      return createBaseHarnessId ? `harness:${createBaseHarnessId}` : "";
    }
    return identity ? identityRefKey(identity) : selectedRefKey;
  }, [
    attachTargetId,
    comboStrategy,
    createBaseHarnessId,
    forkSourceKey,
    identity,
    isRecordResume,
    lockedIdentityItem,
    mode,
    selectedRefKey,
  ]);

  useEffect(() => {
    if (!open || loading || !activeTargetRefKey) return;
    if (activeTargetRefKey === lastSyncedModeKeyRef.current) return;
    lastSyncedModeKeyRef.current = activeTargetRefKey;
    setSelectedPrimaryMode(readRememberedLaunchModeByKey(activeTargetRefKey) ?? "cli");
  }, [activeTargetRefKey, loading, open]);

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
      (effectiveHarnessId ? harnessTargetById.get(effectiveHarnessId) : undefined) ??
      targetId
    );
  }, [
    activeIdentityItem,
    attachTargetId,
    attachableDerived,
    comboStrategy,
    createBaseHarnessId,
    effectiveHarnessId,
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
      return lockedIdentityItem ? getIdentityLaunchRouteMode(lockedIdentityItem) : "native";
    }
    if (mode === "combination") {
      if (comboStrategy === "mounted") {
        const item = identityByKey.get(selectedRefKey);
        return item ? getIdentityLaunchRouteMode(item) : "native";
      }
      if (comboStrategy === "fork") {
        const item = identityByKey.get(forkSourceKey);
        return item ? getIdentityLaunchRouteMode(item) : "native";
      }
      if (comboStrategy === "attach") {
        const target = attachableDerived.find((item) => (item.ref.identity ?? item.id) === attachTargetId);
        return target ? getIdentityLaunchRouteMode(target) : "native";
      }
      return "native";
    }
    return activeIdentityItem ? getIdentityLaunchRouteMode(activeIdentityItem) : "native";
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

  const effectiveHarness = effectiveHarnessId ? harnessById.get(effectiveHarnessId) : undefined;
  const effectiveCapabilities = useMemo(
    () =>
      resolveEffectiveHarnessCapabilities({
        harnessId: effectiveHarnessId,
        targetId: effectiveTargetId,
        harness: effectiveHarness,
        harnessCapabilities,
        adapterCapabilities,
        adaptersByTarget,
      }),
    [
      adapterCapabilities,
      adaptersByTarget,
      effectiveHarness,
      effectiveHarnessId,
      effectiveTargetId,
      harnessCapabilities,
    ],
  );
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

  const requestedTarget: QuickLaunchTarget =
    selectedPrimaryMode === "desktop" ? "native-desktop" : cliTerminalApp;

  const launchState = useMemo(
    () =>
      evaluateQuickLaunchState({
        hasTarget: !loading && Boolean(effectiveHarnessId || effectiveTargetId),
        capabilities: effectiveCapabilities,
        routeMode: effectiveRouteMode,
        isHandoffResume,
        isRecordResume,
        isCombination: mode === "combination",
        preferredTerminal: cliTerminalApp,
        selectedTarget: requestedTarget,
        embeddedTerminalSupported: embeddedSupported,
        hasLaunchableExternalTerminal: loading ? true : hasLaunchableExternal,
        availableExternalTerminalIds: loading ? undefined : launchableExternalIds,
      }),
    [
      cliTerminalApp,
      effectiveCapabilities,
      effectiveHarnessId,
      effectiveRouteMode,
      effectiveTargetId,
      embeddedSupported,
      hasLaunchableExternal,
      isHandoffResume,
      isRecordResume,
      launchableExternalIds,
      loading,
      mode,
      requestedTarget,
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
    launchState.resolvedTarget ?? (launchState.canDesktop ? "native-desktop" : cliTerminalApp);

  const effectiveCliTerminal: DefaultTerminalApp =
    launchState.resolvedTarget && launchState.resolvedTarget !== "native-desktop"
      ? launchState.resolvedTarget
      : cliTerminalApp;

  const primaryModeOptions = useMemo<readonly PaperSegmentedOption<QuickLaunchPrimaryMode>[]>(() => {
    void locale;
    return [
      {
        value: "cli",
        label: tr("shared.launch.modeCli", "CLI 终端"),
        icon: CLI_MODE_ICON,
      },
      {
        value: "desktop",
        label: tr("shared.launch.modeDesktop", "原生桌面端"),
        icon: DESKTOP_MODE_ICON,
        disabled: !launchState.desktopSelectable,
        title: launchState.desktopDisabledReason
          ? desktopRouteBoundaryHint(launchState.desktopDisabledReason)
          : undefined,
      },
    ];
  }, [launchState.desktopDisabledReason, launchState.desktopSelectable, locale]);

  const primaryModeHint = useMemo<{ tone: "info" | "warn"; text: string }>(() => {
    void locale;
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
  }, [
    launchState.desktopDisabledReason,
    launchState.primaryMode,
    launchState.showCombinationDesktopWarning,
    launchState.showDesktopNoDirNotice,
    locale,
  ]);

  const cliTerminalOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    if (!launchState.canTui) return [];
    const opts: SelectOptionItem[] = [];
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
    if (effectiveCliTerminal && !opts.some((opt) => opt.value === effectiveCliTerminal)) {
      opts.push({ value: effectiveCliTerminal, label: effectiveCliTerminal });
    }
    return opts;
  }, [effectiveCliTerminal, embeddedSupported, hasLaunchableExternal, launchState.canTui, locale, terminalApps]);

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

  const showCliTerminalPicker =
    launchState.canLaunch && !launchState.effectiveIsDesktop && cliTerminalOptions.length > 1;

  const cliTerminalHint = useMemo(() => {
    void locale;
    if (!embeddedSupported) {
      return tr(
        "shared.launch.externalTerminalOverrideHint",
        "Windows 下将使用外部终端启动，此处切换仅对本次启动生效。",
      );
    }
    return tr("shared.launch.terminalOverrideHint", "默认沿用全局设置，此处切换仅对本次启动生效。");
  }, [embeddedSupported, locale]);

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
    if (!useRecordId && trimmedCwd && !isValidAbsoluteCwdFormat(trimmedCwd)) {
      throw new Error(
        tr("shared.cli.invalidCwdFormat", "工作目录无效：请输入已存在的绝对路径（例如 /Users/you/project）后再启动。"),
      );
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
        recordRememberedLaunchMode(key, "desktop");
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
        recordRememberedLaunchMode(key, "cli");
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
      recordRememberedLaunchMode(key, "cli");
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
    if (!bridge || loading || submitBusy || shellBusy || !launchState.canLaunch) return;
    if (mode === "combination" && combinationId && (comboStrategy === "fork" || comboStrategy === "create")) {
      setComboSubmitted(true);
      const idCheck = validateHikooIdInput(newIdentityId, {
        required: true,
        existingIds: existingIdentityIds,
      });
      if (!idCheck.valid) {
        toast.push({ tone: "error", text: idCheck.message });
        focusFormField(comboStrategy === "fork" ? `${idPrefix}-fork-id` : `${idPrefix}-create-id`);
        return;
      }
    }
    // Validate deterministic CWD requirements BEFORE any write RPC (copy / attachCombination / launch).
    if (!isRecordResume) {
      const trimmedCwd = cwd.trim();
      if (launchState.requiresCwd && !trimmedCwd) {
        toast.push({
          id: "iql-launch-error",
          tone: "error",
          text: tr("shared.launch.errNeedCwd", "请先选择一个工作目录。"),
        });
        focusFormField(`${idPrefix}-cwd`);
        return;
      }
      if (trimmedCwd && !isValidAbsoluteCwdFormat(trimmedCwd)) {
        toast.push({
          id: "iql-launch-error",
          tone: "error",
          text: tr(
            "shared.cli.invalidCwdFormat",
            "工作目录无效：请输入合法的绝对路径（例如 /Users/you/project）后再启动。",
          ),
        });
        focusFormField(`${idPrefix}-cwd`);
        return;
      }
    }
    setSubmitBusy(true);
    setLoginRedirect(null);
    let attemptedLoginTarget: CliLoginRedirectTarget | null = null;
    try {
      if (mode === "combination" && combinationId) {
        if (comboStrategy === "mounted") {
          const picked = identityByKey.get(selectedRefKey);
          if (!picked) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
          const pickedHarnessId = getIdentityParentHarnessId(picked);
          attemptedLoginTarget = { harnessId: pickedHarnessId, identityId: picked.ref.identity };
          await launchResolvedIdentity(
            picked.ref,
            picked.name,
            pickedHarnessId,
            picked.avatar,
          );
          return;
        }
        if (comboStrategy === "fork") {
          const source = identityByKey.get(forkSourceKey);
          if (!source) throw new Error(tr("shared.launch.errPickSource", "请选择要复制的源身份。"));
          const trimmedNewId = newIdentityId.trim();
          if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
          const copiedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
            ...source.ref,
            newId: trimmedNewId,
            ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
            combinationId,
          });
          const copied = normalizeWorkbenchItem(copiedRaw);
          const copiedHarnessId = getIdentityParentHarnessId(copied);
          attemptedLoginTarget = { harnessId: copiedHarnessId, identityId: copied.ref.identity };
          await launchResolvedIdentity(
            copied.ref,
            copied.name,
            copiedHarnessId,
            copied.avatar,
          );
          return;
        }
        if (comboStrategy === "attach") {
          const target = identities.find((item) => !item.default && item.ref.identity === attachTargetId);
          if (!target || !target.ref.identity) {
            throw new Error(tr("shared.launch.errPickIdentity", "请选择一个已有派生身份。"));
          }
          const savedRaw = await bridge.invoke<CoreIdentityItem>("core.identities.attachCombination", {
            identity: target.ref.identity,
            combinationId,
          });
          const saved = normalizeWorkbenchItem(savedRaw);
          const savedHarnessId = getIdentityParentHarnessId(saved);
          attemptedLoginTarget = { harnessId: savedHarnessId, identityId: saved.ref.identity };
          await launchResolvedIdentity(
            saved.ref,
            saved.name,
            savedHarnessId,
            saved.avatar,
          );
          return;
        }
        // comboStrategy === "create"
        const trimmedNewId = newIdentityId.trim();
        if (!createBaseHarnessId) throw new Error(tr("shared.launch.errPickBase", "请选择父级基类 Harness。"));
        if (!trimmedNewId) throw new Error(tr("shared.launch.errNeedNewId", "请填写新身份 ID。"));
        const createdRaw = await bridge.invoke<CoreIdentityItem>("core.identities.copy", {
          harness: createBaseHarnessId,
          newId: trimmedNewId,
          ...(newIdentityName.trim() ? { name: newIdentityName.trim() } : {}),
          combinationId,
        });
        const created = normalizeWorkbenchItem(createdRaw);
        const createdHarnessId = getIdentityParentHarnessId(created) ?? createBaseHarnessId;
        attemptedLoginTarget = { harnessId: createdHarnessId, identityId: created.ref.identity };
        await launchResolvedIdentity(
          created.ref,
          created.name,
          createdHarnessId,
          created.avatar,
        );
        return;
      }

      if (isRecordResume) {
        const fallbackRef: CoreIdentityRef = identity ?? activeIdentityItem?.ref ?? { harness: "" };
        const resumeHarnessId = activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : fallbackRef.harness;
        attemptedLoginTarget = { harnessId: resumeHarnessId, identityId: fallbackRef.identity };
        await launchResolvedIdentity(
          fallbackRef,
          activeIdentityItem?.name ?? "",
          resumeHarnessId,
          activeIdentityItem?.avatar,
          trimmedRecordId,
        );
        return;
      }

      const targetRef = identity ?? activeIdentityItem?.ref;
      if (!targetRef) throw new Error(tr("shared.launch.errPickIdentity", "请选择一个身份。"));
      const targetName = activeIdentityItem?.name ?? (targetRef.identity ?? targetRef.harness ?? "");
      const targetHarnessId = activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : targetRef.harness;
      attemptedLoginTarget = { harnessId: targetHarnessId, identityId: targetRef.identity };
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
      const targetRef = identity ?? activeIdentityItem?.ref;
      const loginTarget = extractLoginRequiredTarget(
        error,
        attemptedLoginTarget ?? {
          harnessId: activeIdentityItem ? getIdentityParentHarnessId(activeIdentityItem) : targetRef?.harness,
          identityId: targetRef?.identity,
        },
      );
      setLoginRedirect(loginTarget);
      toast.push({
        id: "iql-launch-error",
        tone: "error",
        text: formatIdentityError(error),
      });
    } finally {
      setSubmitBusy(false);
    }
  };

  const handleOpenShellDebug = async () => {
    if (!bridge || loading || shellBusy || submitBusy || !canOpenShellDebug) return;
    const targetRef = identity ?? activeIdentityItem?.ref;
    if (!targetRef) return;
    setShellBusy(true);
    try {
      await bridge.invoke("locations.openTerminal", targetRef);
      onClose();
    } catch (error) {
      toast.push({
        id: "iql-shell-error",
        tone: "error",
        text: formatIdentityError(error),
      });
    } finally {
      setShellBusy(false);
    }
  };

  const canSubmit = useMemo(() => {
    if (loading || submitBusy || shellBusy || Boolean(loadError) || !launchState.canLaunch) return false;
    if (isRecordResume) return true;
    if (mode === "combination") {
      if (!combinationId) return false;
      if (comboStrategy === "mounted") return Boolean(selectedRefKey);
      if (comboStrategy === "fork") return Boolean(forkSourceKey);
      if (comboStrategy === "attach") return Boolean(attachTargetId);
      return Boolean(createBaseHarnessId);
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
    selectedRefKey,
    shellBusy,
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
    !loading &&
    !loadError &&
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
      className="sp-iql-dialog"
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
      <div
        className="sp-iql-body"
        data-quick-launch-mode={mode}
        data-launch-primary-mode={launchState.primaryMode ?? "none"}
        data-launch-target={effectiveLaunchTarget}
      >
        {loadError && <Notice tone="error" text={loadError} />}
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
        {!launchState.showPrimaryModeSwitch && launchState.showCombinationDesktopWarning && (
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
        {!launchState.showPrimaryModeSwitch && launchState.showDesktopNoDirNotice && (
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
                setComboSubmitted(false);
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
                    label={tr("shared.launch.newName", "新身份名称")}
                    htmlFor={`${idPrefix}-fork-name`}
                  >
                    <input
                      id={`${idPrefix}-fork-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => setNewIdentityName(event.target.value)}
                    />
                  </Field>
                  <ResourceIdField
                    id={`${idPrefix}-fork-id`}
                    label={tr("shared.launch.newId", "新身份 ID")}
                    value={newIdentityId}
                    onChange={setNewIdentityId}
                    existingIds={existingIdentityIds}
                    required
                    showEmptyError={comboSubmitted}
                    manual={comboIdEdited}
                    onManualChange={setComboIdEdited}
                  />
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
                  <Field
                    label={tr("shared.launch.newName", "新身份名称")}
                    htmlFor={`${idPrefix}-create-name`}
                  >
                    <input
                      id={`${idPrefix}-create-name`}
                      className="sp-input"
                      value={newIdentityName}
                      onChange={(event) => {
                        const nextName = event.target.value;
                        setNewIdentityName(nextName);
                        if (!comboIdEditedRef.current) {
                          setNewIdentityId(
                            nextName.trim()
                              ? slugifyHikooId(nextName, {
                                  fallbackPrefix: createBaseHarnessId || "identity",
                                  existingIds: existingIdentityIds,
                                })
                              : "",
                          );
                        }
                      }}
                    />
                  </Field>
                  <ResourceIdField
                    id={`${idPrefix}-create-id`}
                    label={tr("shared.launch.newId", "新身份 ID")}
                    value={newIdentityId}
                    onChange={setNewIdentityId}
                    existingIds={existingIdentityIds}
                    required
                    showEmptyError={comboSubmitted}
                    manual={comboIdEdited}
                    onManualChange={setComboIdEdited}
                  />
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
                  <span className="sp-meta sp-idw-truncate">
                    {lockedIdentityItem.default
                      ? tr("shared.identity.baseTag", "基类")
                      : harnesses.find((h) => h.id === lockedIdentityItem.harnessId)?.name ??
                        tr("shared.identity.derivedTag", "自定义身份")}
                  </span>
                </div>
                {workspaceName && <StatusBadge tone="idle">{workspaceName}</StatusBadge>}
              </div>
            ) : !loading && allIdentityOptions.length === 0 ? (
              <Notice
                tone="info"
                title={tr("shared.launch.noIdentitiesTitle", "尚未登记本机 AI 引擎")}
                text={tr(
                  "shared.launch.noIdentitiesText",
                  "当前没有可启动的 AI 引擎或身份，请先前往「身份」扫描或登记本机 AI 工具。",
                )}
                actions={
                  bridge ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="iql-goto-identities"
                      onClick={() => {
                        void bridge
                          .invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai" })
                          .then(() => onClose())
                          .catch(() => {
                            toast.push({
                              id: "iql-goto-identities-standalone",
                              tone: "info",
                              text: tr(
                                "shared.launch.gotoIdentitiesStandaloneHint",
                                "请在 Hikoo 主应用的「身份」页扫描或登记本机 AI 工具后再启动。",
                              ),
                            });
                          });
                      }}
                    >
                      {tr("shared.launch.gotoIdentities", "前往「身份」扫描 ↗")}
                    </Button>
                  ) : undefined
                }
              />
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

        {launchState.showPrimaryModeSwitch && (
          <div className="sp-iql-mode-group" data-launch-primary-mode-switch="">
            <Field
              label={tr("shared.launch.fieldLaunchMode", "启动方式")}
              htmlFor={`${idPrefix}-launch-mode-cli`}
            >
              <PaperSegmented<QuickLaunchPrimaryMode>
                idPrefix={`${idPrefix}-launch-mode`}
                fullWidth
                overflow="wrap"
                ariaLabel={tr("shared.launch.fieldLaunchMode", "启动方式")}
                options={primaryModeOptions}
                value={launchState.primaryMode ?? "cli"}
                onChange={(next) => setSelectedPrimaryMode(next)}
              />
            </Field>
            <div
              className={`sp-iql-hint-slot${primaryModeHint.tone === "warn" ? " is-warn" : ""}`}
              data-launch-hint-tone={primaryModeHint.tone}
              role={primaryModeHint.tone === "warn" ? "status" : undefined}
            >
              {primaryModeHint.text}
            </div>
          </div>
        )}

        {loginRedirect && (
          <Notice
            tone="warn"
            text={tr("shared.identity.err.loginRequired", "请先完成该账号的登录授权后再启动。")}
            actions={
              <Button
                size="small"
                variant="primary"
                data-action="iql-goto-login"
                onClick={() => {
                  const target = loginRedirect;
                  if (onOpenLogin) {
                    onOpenLogin(target);
                    setLoginRedirect(null);
                    onClose();
                    return;
                  }
                  if (bridge) {
                    const navItemId = resolveLoginNavItemId(target);
                    void bridge
                      .invoke("shell.navigate", {
                        pageId: "plugin-hikoo-path-of-ai",
                        ...(navItemId ? { itemId: navItemId } : {}),
                        action: "login",
                      })
                      .then(() => {
                        setLoginRedirect(null);
                        onClose();
                      })
                      .catch(() => {
                        toast.push({
                          id: "iql-goto-login-standalone",
                          tone: "info",
                          text: tr(
                            "shared.cli.gotoLoginStandaloneHint",
                            "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
                          ),
                        });
                      });
                    return;
                  }
                  toast.push({
                    id: "iql-goto-login-standalone",
                    tone: "info",
                    text: tr(
                      "shared.cli.gotoLoginStandaloneHint",
                      "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
                    ),
                  });
                }}
              >
                {tr("shared.cli.gotoLoginBtn", "去登录")}
              </Button>
            }
          />
        )}

        {(launchState.showCwdField || showCliTerminalPicker) && (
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

            {showCliTerminalPicker && (
              <Field
                label={tr("shared.launch.fieldTerminalApp", "终端应用")}
                htmlFor={`${idPrefix}-term`}
                hint={cliTerminalHint}
              >
                <Select
                  id={`${idPrefix}-term`}
                  ariaLabel={tr("shared.launch.fieldTerminalApp", "终端应用")}
                  options={cliTerminalOptions}
                  value={effectiveCliTerminal}
                  onChange={(val) => {
                    setSelectedPrimaryMode("cli");
                    setCliTerminalApp(val as DefaultTerminalApp);
                  }}
                />
              </Field>
            )}
          </div>
        )}
      </div>
    </LightDialog>
  );
}
