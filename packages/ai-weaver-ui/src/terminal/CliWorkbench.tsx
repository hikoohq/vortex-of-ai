import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  supportsEmbeddedTerminal,
  supportsOsWorkspaceWriteBoundary,
  type AdapterCapabilitySummary,
  type CoreIdentityRef,
  type ExternalOpenTuiResult,
  type OpenTuiResult,
  type TerminalAppsResult,
  type TerminalExitEvent,
  type TerminalOpenedEvent,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { AvatarBadge } from "../react/avatar-badge.js";
import { useUiBridge, useUiEvent, useUiLocale, useUiPreferences } from "../react/bridge.js";
import { Button, Notice, StatusBadge } from "../react/controls.js";
import { extractVortexErrorCode } from "../react/errors.js";
import {
  IdentityQuickLaunchDialog,
  readRecentLaunchedIdentities,
  readRememberedLaunchCwd,
  recordRecentLaunchedIdentity,
  type IdentityQuickLaunchResult,
} from "../react/identity-quick-launch-dialog.js";
import {
  formatDesktopLaunchNotice,
  formatIdentityError,
  identityRefKey,
  identityToolKindLabel,
  middleTruncatePath,
  normalizeToolsList,
  normalizeWorkbenchItem,
  type IdentityCatalogResponse,
  type IdentityWorkbenchItem,
} from "../react/identity-workbench/model.js";
import { DirectoryPickerField } from "../react/inputs.js";
import { usePaperToast } from "../react/paper-toast.js";
import { PopoverPortal, useAnchoredPopover } from "../react/popover.js";
import { formatTargetDisplayLabel } from "../react/readable-label.js";
import {
  buildCliWorkbenchLaunchCards,
  partitionCliLaunchCardsWithProbe,
} from "../react/identity-workbench/harness-probe-status.js";
import { EmbeddedTerminalView, type TerminalReadinessState } from "./EmbeddedTerminalView.js";
import { TerminalToolbarControls } from "./TerminalToolbarControls.js";
import {
  TERMINAL_DEFAULT_FONT_SIZE,
  clampTerminalFontSize,
  type TerminalSurfaceMode,
} from "./terminal-themes.js";
import {
  applyWorkbenchSessionState,
  buildMigrationRecoveryRequest,
  buildWorkbenchDirectLaunchRequest,
  buildWorkbenchRelaunchRequest,
  countRunningWorkbenchSessions,
  extractLoginRequiredTarget,
  extractMigrationRetryRecordId,
  formatWorkbenchCapsuleLabel,
  isValidAbsoluteCwdFormat,
  isWorkbenchTerminalSession,
  markWorkbenchSessionExited,
  mergeWorkbenchSessionList,
  planCliWorkbenchLaunchIntent,
  removeWorkbenchSession,
  reorderCardsForPreferredHarness,
  resolveLoginNavItemId,
  resolveSessionWorkspaceIsolation,
  upsertWorkbenchSession,
  type CliLoginRedirectTarget,
  type CliWorkbenchLaunchIntent,
  type WorkbenchTerminalSession,
  type WorkbenchTerminalStateEvent,
} from "./cli-workbench-model.js";

const KEY_FONT_SIZE = "hikoo.terminal.fontSize";
const KEY_SURFACE = "hikoo.terminal.surface";
const KEY_SUBBAR_COLLAPSED = "hikoo.cliWorkbench.subbarCollapsed";

export interface CliWorkbenchProps {
  surface: "host" | "standalone";
  active: boolean;
  focusTerminalId?: string | null;
  prefillCwd?: { seq: number; cwd: string } | null;
  launchIntent?: CliWorkbenchLaunchIntent | null;
  onConsumeLaunchIntent?: (seq: number) => void;
  onRunningCountChange?: (count: number) => void;
  onOpenIdentities?: () => void;
  onOpenLogin?: (target: CliLoginRedirectTarget) => void;
  className?: string;
}

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors.
  }
}

function resolveSessionRef(session: WorkbenchTerminalSession): CoreIdentityRef | null {
  if (session.meta?.identityId) return { identity: session.meta.identityId };
  if (session.meta?.harnessId) return { harness: session.meta.harnessId };
  return null;
}

export function CliWorkbench({
  surface,
  active,
  focusTerminalId,
  prefillCwd,
  launchIntent,
  onConsumeLaunchIntent,
  onRunningCountChange,
  onOpenIdentities,
  onOpenLogin,
  className = "",
}: CliWorkbenchProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();
  const zh = !locale || locale.toLowerCase().startsWith("zh");

  const [sessions, setSessions] = useState<WorkbenchTerminalSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [identities, setIdentities] = useState<IdentityWorkbenchItem[]>([]);
  const [adapterCapabilities, setAdapterCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [harnessCapabilities, setHarnessCapabilities] = useState<Record<string, AdapterCapabilitySummary>>({});
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [identitiesLoaded, setIdentitiesLoaded] = useState(false);
  const [preferredHarnessId, setPreferredHarnessId] = useState<string | null>(null);
  const [highlightedCardKey, setHighlightedCardKey] = useState<string | null>(null);
  const [onboardingHint, setOnboardingHint] = useState<string | null>(null);
  const [refreshedIntentSeq, setRefreshedIntentSeq] = useState<number | null>(null);
  const [terminalApps, setTerminalApps] = useState<TerminalAppsResult["apps"]>([]);
  const [defaultExternalAppId, setDefaultExternalAppId] = useState<TerminalAppsResult["defaultApp"]>(null);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() =>
    supportsEmbeddedTerminal(bridge?.platform),
  );
  const osWriteBoundarySupported = supportsOsWorkspaceWriteBoundary(bridge?.platform);
  const [terminalAppsLoaded, setTerminalAppsLoaded] = useState(false);
  const [emptyCwd, setEmptyCwd] = useState<string>(() => readRememberedLaunchCwd(null));
  const emptyCwdRef = useRef(emptyCwd);
  emptyCwdRef.current = emptyCwd;
  const handleEmptyCwdChange = useCallback((next: string) => {
    emptyCwdRef.current = next;
    setEmptyCwd(next);
  }, []);
  const [workspaceIsolation, setWorkspaceIsolation] = useState(false);
  const workspaceIsolationRef = useRef(workspaceIsolation);
  workspaceIsolationRef.current = workspaceIsolation;
  const sessionIsolationByTerminalRef = useRef<Map<string, boolean>>(new Map());
  const [readinessByTerminal, setReadinessByTerminal] = useState<Record<string, TerminalReadinessState>>({});
  const [launchingCardKey, setLaunchingCardKey] = useState<string | null>(null);
  const [migratingExternal, setMigratingExternal] = useState(false);
  const [recoveringMigration, setRecoveringMigration] = useState(false);
  const [failedMigrationByTerminal, setFailedMigrationByTerminal] = useState<Record<string, string>>({});
  const [workbenchError, setWorkbenchError] = useState<string | null>(null);
  const [loginRedirect, setLoginRedirect] = useState<CliLoginRedirectTarget | null>(null);
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  const [quickLaunchOpen, setQuickLaunchOpen] = useState(false);
  const [quickLaunchSeedRef, setQuickLaunchSeedRef] = useState<CoreIdentityRef | null>(null);
  const [toolsPopoverOpen, setToolsPopoverOpen] = useState(false);
  const [recentVersion, setRecentVersion] = useState(0);
  const [clearSignal, setClearSignal] = useState(0);

  const [fontSize, setFontSize] = useState<number>(() => {
    const raw = readStored(KEY_FONT_SIZE);
    return raw ? clampTerminalFontSize(Number(raw)) : TERMINAL_DEFAULT_FONT_SIZE;
  });
  const [termSurface, setTermSurface] = useState<TerminalSurfaceMode>(() =>
    readStored(KEY_SURFACE) === "dark" ? "dark" : "follow",
  );
  const [subbarCollapsed, setSubbarCollapsed] = useState<boolean>(
    () => readStored(KEY_SUBBAR_COLLAPSED) === "true",
  );

  const dismissedIdsRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<WorkbenchTerminalSession[]>(sessions);
  sessionsRef.current = sessions;
  const lastHandledIntentSeqRef = useRef<number | null>(null);
  const refreshStartedSeqRef = useRef<number | null>(null);
  const capsulesRef = useRef<HTMLDivElement | null>(null);
  const onRunningCountChangeRef = useRef(onRunningCountChange);
  onRunningCountChangeRef.current = onRunningCountChange;
  const onConsumeLaunchIntentRef = useRef(onConsumeLaunchIntent);
  onConsumeLaunchIntentRef.current = onConsumeLaunchIntent;

  const { anchorRef: toolsAnchorRef, popoverRef: toolsPopoverRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(toolsPopoverOpen, () => setToolsPopoverOpen(false), { align: "start", offset: 6, matchWidth: false });

  const loadWorkbenchState = useCallback(
    async (options?: { authoritative?: boolean }) => {
      if (!bridge) return;
      const [listRes, catalogRes, appsRes] = await Promise.allSettled([
        bridge.invoke<{ sessions?: WorkbenchTerminalSession[] }>("terminal.list", { scope: "workbench" }),
        bridge.invoke<IdentityCatalogResponse>("core.identities.catalog", { includeDocument: true }),
        bridge.invoke<TerminalAppsResult>("locations.terminalApps", {}),
      ]);
      if (listRes.status === "fulfilled") {
        const fetched = listRes.value?.sessions ?? [];
        setSessions((prev) => {
          const merged = mergeWorkbenchSessionList(prev, fetched, dismissedIdsRef.current, options);
          setActiveId((curr) =>
            curr && merged.some((s) => s.terminalId === curr) ? curr : (merged[0]?.terminalId ?? null),
          );
          return merged;
        });
        setSessionsLoaded(true);
      }
      if (catalogRes.status === "fulfilled") {
        setIdentities((catalogRes.value?.identities ?? []).map(normalizeWorkbenchItem));
        setAdapterCapabilities(catalogRes.value?.adapterCapabilities ?? {});
        setHarnessCapabilities(catalogRes.value?.harnessCapabilities ?? {});
        setIdentitiesLoaded(true);
      }
      if (appsRes.status === "fulfilled") {
        setTerminalApps(appsRes.value?.apps ?? []);
        setDefaultExternalAppId(appsRes.value?.defaultApp ?? null);
        if (typeof appsRes.value?.embeddedSupported === "boolean") {
          setEmbeddedSupported(appsRes.value.embeddedSupported);
        }
        setTerminalAppsLoaded(true);
      }
    },
    [bridge],
  );

  useEffect(() => {
    void loadWorkbenchState();
  }, [loadWorkbenchState]);

  useEffect(() => {
    if (active) void loadWorkbenchState();
  }, [active, loadWorkbenchState]);

  useEffect(() => {
    if (!focusTerminalId) return;
    setActiveId(focusTerminalId);
  }, [focusTerminalId]);

  const effectiveLaunchIntent = useMemo<CliWorkbenchLaunchIntent | null>(() => {
    if (launchIntent) return launchIntent;
    if (prefillCwd) return { seq: prefillCwd.seq, cwd: prefillCwd.cwd };
    return null;
  }, [launchIntent, prefillCwd]);

  const runningCount = useMemo(() => countRunningWorkbenchSessions(sessions), [sessions]);
  useEffect(() => {
    onRunningCountChangeRef.current?.(runningCount);
  }, [runningCount]);

  useUiEvent<TerminalOpenedEvent>("terminal.opened", (ev) => {
    const sess = ev?.session as WorkbenchTerminalSession | undefined;
    if (!sess || !isWorkbenchTerminalSession(sess)) return;
    dismissedIdsRef.current.delete(sess.terminalId);
    setSessions((prev) => upsertWorkbenchSession(prev, sess));
  });

  useUiEvent<WorkbenchTerminalStateEvent>("terminal.state", (ev) => {
    if (!ev?.terminalId || ev.workbench !== true) return;
    setSessions((prev) => applyWorkbenchSessionState(prev, ev));
  });

  useUiEvent<TerminalExitEvent & { workbench?: true; removed?: true }>("terminal.exit", (ev) => {
    if (!ev?.terminalId) return;
    if (ev.removed === true) {
      dismissedIdsRef.current.add(ev.terminalId);
      sessionIsolationByTerminalRef.current.delete(ev.terminalId);
      setConfirmCloseId((curr) => (curr === ev.terminalId ? null : curr));
      setFailedMigrationByTerminal((prev) => {
        if (!(ev.terminalId in prev)) return prev;
        const next = { ...prev };
        delete next[ev.terminalId];
        return next;
      });
      setSessions((prev) => {
        const remaining = removeWorkbenchSession(prev, ev.terminalId);
        setActiveId((curr) =>
          curr === ev.terminalId ? (remaining[0]?.terminalId ?? null) : curr,
        );
        return remaining;
      });
      return;
    }
    setSessions((prev) => markWorkbenchSessionExited(prev, ev));
  });

  useUiEvent("opendata.changed", () => {
    if (active) void loadWorkbenchState();
  });

  useUiEvent("throne.reconnected", () => {
    dismissedIdsRef.current.clear();
    void loadWorkbenchState({ authoritative: true });
  });

  const activeSession = useMemo(
    () => sessions.find((s) => s.terminalId === activeId) ?? sessions[0] ?? null,
    [activeId, sessions],
  );
  const activeTerminalId = activeSession?.terminalId ?? null;

  useEffect(() => {
    if (!active || !activeTerminalId) return;
    const container = capsulesRef.current;
    if (!container) return;
    const target = Array.from(container.children).find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.dataset.capsuleId === activeTerminalId,
    );
    target?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [active, activeTerminalId]);

  const identityById = useMemo(() => {
    const map = new Map<string, IdentityWorkbenchItem>();
    for (const item of identities) {
      map.set(identityRefKey(item.ref), item);
    }
    return map;
  }, [identities]);

  const activeIdentityItem = useMemo(() => {
    if (!activeSession) return null;
    const ref = resolveSessionRef(activeSession);
    return ref ? identityById.get(identityRefKey(ref)) ?? null : null;
  }, [activeSession, identityById]);

  const activeMountedTools = useMemo(() => {
    if (!activeIdentityItem) return [];
    return normalizeToolsList(activeIdentityItem.document?.tools ?? activeIdentityItem.tools);
  }, [activeIdentityItem]);

  const activeToolCount = activeSession?.meta?.toolCount ?? activeMountedTools.length;

  const allLaunchCards = useMemo(() => {
    void recentVersion;
    return buildCliWorkbenchLaunchCards({
      identities,
      identityById,
      recents: readRecentLaunchedIdentities(),
      preferredHarnessId,
      harnessCapabilities,
      adapterCapabilities,
      reorder: reorderCardsForPreferredHarness,
    });
  }, [adapterCapabilities, harnessCapabilities, identities, identityById, preferredHarnessId, recentVersion]);

  const {
    launchable: recentCards,
    desktopOnlyCount,
    probeFailedCount,
    unsupportedCount,
  } = useMemo(() => partitionCliLaunchCardsWithProbe(allLaunchCards, 6), [allLaunchCards]);

  const canOpenIdentities = Boolean(onOpenIdentities || (surface === "host" && bridge));
  const handleOpenIdentities = useCallback(() => {
    if (onOpenIdentities) {
      onOpenIdentities();
      return;
    }
    if (surface === "host" && bridge) {
      void bridge.invoke("shell.navigate", { pageId: "plugin-hikoo-path-of-ai" }).catch(() => undefined);
    }
  }, [bridge, onOpenIdentities, surface]);

  const handleGoToLogin = useCallback(
    async (target: CliLoginRedirectTarget) => {
      if (onOpenLogin) {
        onOpenLogin(target);
        setWorkbenchError(null);
        setLoginRedirect(null);
        return;
      }
      if (bridge) {
        const navItemId = resolveLoginNavItemId(target);
        try {
          await bridge.invoke("shell.navigate", {
            pageId: "plugin-hikoo-path-of-ai",
            ...(navItemId ? { itemId: navItemId } : {}),
            action: "login",
          });
          setWorkbenchError(null);
          setLoginRedirect(null);
          return;
        } catch {
          if (onOpenIdentities) {
            onOpenIdentities();
            setWorkbenchError(null);
            setLoginRedirect(null);
            return;
          }
          toast.push({
            id: "cli-goto-login-standalone",
            tone: "info",
            text: tr(
              "shared.cli.gotoLoginStandaloneHint",
              "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
            ),
          });
          return;
        }
      }
      if (onOpenIdentities) {
        onOpenIdentities();
        setWorkbenchError(null);
        setLoginRedirect(null);
        return;
      }
      toast.push({
        id: "cli-goto-login-standalone",
        tone: "info",
        text: tr(
          "shared.cli.gotoLoginStandaloneHint",
          "当前独立窗口无法自动跳转，请在 Hikoo 主应用的「身份 → 账号池」完成登录后再重试。",
        ),
      });
    },
    [bridge, onOpenIdentities, onOpenLogin, toast],
  );

  const handleFontSizeChange = useCallback((next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize(clamped);
    writeStored(KEY_FONT_SIZE, String(clamped));
  }, []);

  const handleSurfaceChange = useCallback((next: TerminalSurfaceMode) => {
    setTermSurface(next);
    writeStored(KEY_SURFACE, next);
  }, []);

  const toggleSubbar = useCallback(() => {
    setSubbarCollapsed((prev) => {
      const next = !prev;
      writeStored(KEY_SUBBAR_COLLAPSED, String(next));
      return next;
    });
    setToolsPopoverOpen(false);
  }, []);

  const closeSessionNow = useCallback(
    async (session: WorkbenchTerminalSession) => {
      setConfirmCloseId((curr) => (curr === session.terminalId ? null : curr));
      setWorkbenchError(null);
      if (bridge) {
        try {
          await bridge.invoke("terminal.kill", { terminalId: session.terminalId });
        } catch (error) {
          setWorkbenchError(formatIdentityError(error));
          return;
        }
      }
      dismissedIdsRef.current.add(session.terminalId);
      sessionIsolationByTerminalRef.current.delete(session.terminalId);
      setFailedMigrationByTerminal((prev) => {
        if (!(session.terminalId in prev)) return prev;
        const next = { ...prev };
        delete next[session.terminalId];
        return next;
      });
      setReadinessByTerminal((prev) => {
        if (!(session.terminalId in prev)) return prev;
        const next = { ...prev };
        delete next[session.terminalId];
        return next;
      });
      setSessions((prev) => {
        const remaining = removeWorkbenchSession(prev, session.terminalId);
        setActiveId((curr) =>
          curr === session.terminalId ? (remaining[0]?.terminalId ?? null) : curr,
        );
        return remaining;
      });
    },
    [bridge],
  );

  const requestCloseSession = useCallback(
    (session: WorkbenchTerminalSession) => {
      if (session.status === "running") {
        setConfirmCloseId(session.terminalId);
        return;
      }
      void closeSessionNow(session);
    },
    [closeSessionNow],
  );

  const firstLaunchableExternal = useMemo(
    () => terminalApps.find((app) => app.launchable) ?? null,
    [terminalApps],
  );

  const preferredExternalApp = useMemo(() => {
    const pref = preferences.defaultTerminalApp;
    if (pref && pref !== "cli-workbench" && pref !== "auto") {
      const matched = terminalApps.find((app) => app.launchable && app.id === pref);
      if (matched) return matched;
    }
    return (
      terminalApps.find((app) => app.launchable && app.id === defaultExternalAppId) ??
      firstLaunchableExternal
    );
  }, [defaultExternalAppId, firstLaunchableExternal, preferences.defaultTerminalApp, terminalApps]);

  const handleLaunchCardDirect = useCallback(
    async (
      card: {
        key: string;
        ref: CoreIdentityRef;
        name: string;
        avatar?: string;
        harnessId?: string;
        targetId?: string;
        tuiSupported: boolean;
        lastCwd?: string;
      },
      cwdOverride?: string,
    ) => {
      if (!bridge || launchingCardKey || !card.tuiSupported) return;
      const targetCwd = cwdOverride?.trim() || emptyCwdRef.current.trim() || card.lastCwd?.trim() || "";
      if (!targetCwd || (!embeddedSupported && !preferredExternalApp)) {
        setQuickLaunchSeedRef(card.ref);
        setQuickLaunchOpen(true);
        return;
      }
      if (!isValidAbsoluteCwdFormat(targetCwd)) {
        setLoginRedirect(null);
        setWorkbenchError(
          tr("shared.cli.invalidCwdFormat", "工作目录无效：请输入已存在的绝对路径（例如 /Users/you/project）后再启动。"),
        );
        return;
      }
      setLaunchingCardKey(card.key);
      setWorkbenchError(null);
      setLoginRedirect(null);
      try {
        const useIsolation = workspaceIsolationRef.current;
        const launchReq = buildWorkbenchDirectLaunchRequest({
          embeddedSupported,
          externalTerminalApp: preferredExternalApp?.id,
          targetRef: card.ref,
          cwd: targetCwd,
          workspaceIsolation: useIsolation,
        });
        if (launchReq.method === "sessions.openTuiExternal") {
          const extRes = await bridge.invoke<ExternalOpenTuiResult>(launchReq.method, launchReq.params);
          recordRecentLaunchedIdentity({
            key: card.key,
            ref: card.ref,
            name: card.name,
            harnessId: card.harnessId,
            avatar: card.avatar,
            cwd: targetCwd,
          });
          setRecentVersion((n) => n + 1);
          const launchedAppName =
            terminalApps.find((app) => app.id === extRes?.terminalApp)?.name ??
            preferredExternalApp!.name;
          toast.push({
            id: "cli-launch-receipt",
            tone: "ok",
            text: tr("shared.cli.externalLaunchedNotice", "已在外部终端（{app}）打开「{name}」。", {
              app: launchedAppName,
              name: card.name,
            }),
          });
          return;
        }
        const res = await bridge.invoke<OpenTuiResult>(launchReq.method, launchReq.params);
        recordRecentLaunchedIdentity({
          key: card.key,
          ref: card.ref,
          name: card.name,
          harnessId: card.harnessId,
          avatar: card.avatar,
          cwd: res?.session?.cwd ?? targetCwd,
        });
        setRecentVersion((n) => n + 1);
        if (res?.session && isWorkbenchTerminalSession(res.session)) {
          if (useIsolation) sessionIsolationByTerminalRef.current.set(res.session.terminalId, true);
          dismissedIdsRef.current.delete(res.session.terminalId);
          setSessions((prev) => upsertWorkbenchSession(prev, res.session));
          setActiveId(res.session.terminalId);
        } else {
          await loadWorkbenchState();
        }
      } catch (error) {
        if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
          setEmbeddedSupported(false);
        }
        setWorkbenchError(formatIdentityError(error));
        setLoginRedirect(
          extractLoginRequiredTarget(error, {
            harnessId: card.harnessId,
            identityId: card.ref.identity,
          }),
        );
      } finally {
        setLaunchingCardKey(null);
      }
    },
    [bridge, embeddedSupported, launchingCardKey, loadWorkbenchState, preferredExternalApp, terminalApps, toast],
  );

  useEffect(() => {
    if (!active || !effectiveLaunchIntent) return;
    if (effectiveLaunchIntent.seq === lastHandledIntentSeqRef.current) return;

    const targetHarnessId = effectiveLaunchIntent.harnessId;
    const hasMatchingCard =
      !targetHarnessId ||
      allLaunchCards.some(
        (card) => card.key === `harness:${targetHarnessId}` || card.harnessId === targetHarnessId,
      );

    // If the workbench preloaded an empty identity list while hidden and a newly trusted
    // harness is arriving from onboarding, refresh the catalog once before planning.
    if (targetHarnessId && !hasMatchingCard && refreshedIntentSeq !== effectiveLaunchIntent.seq) {
      if (refreshStartedSeqRef.current !== effectiveLaunchIntent.seq) {
        const seqToRefresh = effectiveLaunchIntent.seq;
        refreshStartedSeqRef.current = seqToRefresh;
        void loadWorkbenchState().finally(() => {
          setRefreshedIntentSeq(seqToRefresh);
        });
      }
      return;
    }

    const { nextHandledSeq, plan } = planCliWorkbenchLaunchIntent({
      intent: effectiveLaunchIntent,
      lastHandledSeq: lastHandledIntentSeqRef.current,
      sessionCount: sessionsRef.current.length,
      cards: allLaunchCards,
      identitiesLoaded,
      sessionsLoaded,
      embeddedTerminalSupported: embeddedSupported,
    });
    if (plan.kind === "noop") return;
    lastHandledIntentSeqRef.current = nextHandledSeq;
    onConsumeLaunchIntentRef.current?.(effectiveLaunchIntent.seq);

    if (plan.kind === "open-quick-launch") {
      if (plan.cwd) handleEmptyCwdChange(plan.cwd);
      if (plan.seedHarnessId) {
        setPreferredHarnessId(plan.seedHarnessId);
        setQuickLaunchSeedRef({ harness: plan.seedHarnessId });
      } else {
        setQuickLaunchSeedRef(null);
      }
      setOnboardingHint(null);
      setQuickLaunchOpen(true);
      return;
    }

    if (plan.kind === "auto-launch") {
      handleEmptyCwdChange(plan.cwd);
      setPreferredHarnessId(plan.harnessId);
      setHighlightedCardKey(plan.cardKey);
      setOnboardingHint(null);
      const targetCard = allLaunchCards.find((card) => card.key === plan.cardKey);
      if (targetCard) {
        void handleLaunchCardDirect(targetCard, plan.cwd);
      }
      return;
    }

    if (plan.cwd) handleEmptyCwdChange(plan.cwd);
    if (plan.highlightCardKey && effectiveLaunchIntent.harnessId) {
      setPreferredHarnessId(effectiveLaunchIntent.harnessId);
    }
    setHighlightedCardKey(plan.highlightCardKey ?? null);
    setOnboardingHint(
      plan.unsupportedHarnessId
        ? tr(
            "shared.cli.onboardingTuiUnsupported",
            "当前预选的桌面端工具暂不支持内置终端 TUI，请选择下方任一 CLI 引擎或使用「更多启动选项」。",
          )
        : null,
    );
  }, [
    active,
    allLaunchCards,
    effectiveLaunchIntent,
    embeddedSupported,
    handleEmptyCwdChange,
    handleLaunchCardDirect,
    identitiesLoaded,
    loadWorkbenchState,
    refreshedIntentSeq,
    sessionsLoaded,
  ]);

  const handleRelaunchExited = useCallback(
    async (session: WorkbenchTerminalSession) => {
      if (!bridge) return;
      const ref = resolveSessionRef(session);
      if (!ref || !session.cwd?.trim()) {
        setQuickLaunchSeedRef(ref);
        setQuickLaunchOpen(true);
        return;
      }
      setWorkbenchError(null);
      try {
        const isolated =
          resolveSessionWorkspaceIsolation(session) ||
          sessionIsolationByTerminalRef.current.get(session.terminalId) === true;
        if (!embeddedSupported) {
          const externalApp = firstLaunchableExternal ?? preferredExternalApp;
          if (!externalApp) {
            setWorkbenchError(
              tr(
                "shared.cli.relaunchNoExternalError",
                "当前环境无法启用内置终端，且未检测到可用的外部终端，请先安装后重试。",
              ),
            );
            return;
          }
          const externalReq = buildWorkbenchDirectLaunchRequest({
            embeddedSupported: false,
            externalTerminalApp: externalApp.id,
            targetRef: ref,
            cwd: session.cwd,
            workspaceIsolation: isolated,
          });
          const extRes = await bridge.invoke<ExternalOpenTuiResult>(externalReq.method, externalReq.params);
          await closeSessionNow(session);
          const launchedAppName =
            terminalApps.find((app) => app.id === extRes?.terminalApp)?.name ?? externalApp.name;
          toast.push({
            id: "cli-relaunch-external",
            tone: "ok",
            text: tr("shared.cli.externalLaunchedNotice", "已在外部终端（{app}）打开「{name}」。", {
              app: launchedAppName,
              name: session.meta?.identityName ?? session.title,
            }),
          });
          return;
        }
        const res = await bridge.invoke<OpenTuiResult>(
          "sessions.openTui",
          buildWorkbenchRelaunchRequest(session, ref, isolated),
        );
        await closeSessionNow(session);
        if (res?.session && isWorkbenchTerminalSession(res.session)) {
          if (isolated) sessionIsolationByTerminalRef.current.set(res.session.terminalId, true);
          dismissedIdsRef.current.delete(res.session.terminalId);
          setSessions((prev) => upsertWorkbenchSession(prev, res.session));
          setActiveId(res.session.terminalId);
        }
      } catch (error) {
        if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
          setEmbeddedSupported(false);
        }
        setWorkbenchError(formatIdentityError(error));
      }
    },
    [bridge, closeSessionNow, embeddedSupported, firstLaunchableExternal, preferredExternalApp, terminalApps, toast],
  );

  const handleMigrateExternal = useCallback(async () => {
    if (!bridge || !activeSession || migratingExternal) return;
    setMigratingExternal(true);
    setWorkbenchError(null);
    const failedRecordId =
      activeSession.status === "exited" ? failedMigrationByTerminal[activeSession.terminalId] : undefined;
    try {
      const terminalApp = firstLaunchableExternal?.id ?? "auto";
      if (failedRecordId) {
        const req = buildMigrationRecoveryRequest("retryExternal", failedRecordId, terminalApp);
        await bridge.invoke<ExternalOpenTuiResult>(req.method, req.params);
        await closeSessionNow(activeSession);
      } else {
        await bridge.invoke<ExternalOpenTuiResult>("sessions.openTuiExternal", {
          terminalApp,
          terminalId: activeSession.terminalId,
        });
        setFailedMigrationByTerminal((prev) => {
          if (!(activeSession.terminalId in prev)) return prev;
          const next = { ...prev };
          delete next[activeSession.terminalId];
          return next;
        });
      }
    } catch (error) {
      const retryRecordId = extractMigrationRetryRecordId(error, failedRecordId ?? activeSession.meta?.recordId);
      if (retryRecordId) {
        setFailedMigrationByTerminal((prev) => ({ ...prev, [activeSession.terminalId]: retryRecordId }));
      }
      setWorkbenchError(formatIdentityError(error));
    } finally {
      setMigratingExternal(false);
    }
  }, [activeSession, bridge, closeSessionNow, failedMigrationByTerminal, firstLaunchableExternal?.id, migratingExternal]);

  const handleResumeMigratedRecord = useCallback(
    async (session: WorkbenchTerminalSession, recordId: string) => {
      if (!bridge || recoveringMigration) return;
      setRecoveringMigration(true);
      setWorkbenchError(null);
      try {
        const req = buildMigrationRecoveryRequest("resume", recordId);
        const res = await bridge.invoke<OpenTuiResult>(req.method, req.params);
        if (res?.session && isWorkbenchTerminalSession(res.session)) {
          dismissedIdsRef.current.delete(res.session.terminalId);
          setSessions((prev) => upsertWorkbenchSession(prev, res.session));
          setActiveId(res.session.terminalId);
        }
        await closeSessionNow(session);
      } catch (error) {
        if (extractVortexErrorCode(error) === "TERMINAL_PLATFORM_UNSUPPORTED") {
          setEmbeddedSupported(false);
        }
        setWorkbenchError(formatIdentityError(error));
      } finally {
        setRecoveringMigration(false);
      }
    },
    [bridge, closeSessionNow, recoveringMigration],
  );

  const handleRetryMigrateRecord = useCallback(
    async (session: WorkbenchTerminalSession, recordId: string) => {
      if (!bridge || migratingExternal || recoveringMigration) return;
      setMigratingExternal(true);
      setWorkbenchError(null);
      try {
        const req = buildMigrationRecoveryRequest("retryExternal", recordId, firstLaunchableExternal?.id ?? "auto");
        await bridge.invoke<ExternalOpenTuiResult>(req.method, req.params);
        await closeSessionNow(session);
      } catch (error) {
        const retryRecordId = extractMigrationRetryRecordId(error, recordId);
        if (retryRecordId) {
          setFailedMigrationByTerminal((prev) => ({ ...prev, [session.terminalId]: retryRecordId }));
        }
        setWorkbenchError(formatIdentityError(error));
      } finally {
        setMigratingExternal(false);
      }
    },
    [bridge, closeSessionNow, firstLaunchableExternal?.id, migratingExternal, recoveringMigration],
  );

  const handleQuickLaunched = useCallback(
    (result: IdentityQuickLaunchResult) => {
      setRecentVersion((n) => n + 1);
      if (result.mode === "desktop") {
        const feedback = formatDesktopLaunchNotice(result);
        toast.push({ id: "cli-launch-receipt", tone: feedback.tone, text: feedback.text });
        return;
      }
      if (result.mode === "external") {
        const appName =
          terminalApps.find((app) => app.id === result.terminalApp)?.name ??
          result.terminalApp ??
          preferredExternalApp?.name ??
          tr("shared.cli.launchExternalShort", "外部终端");
        const identityLabel =
          result.identityName?.trim() || result.identityRef.identity || result.identityRef.harness || "CLI";
        toast.push({
          id: "cli-launch-receipt",
          tone: "ok",
          text: tr("shared.cli.externalLaunchedNotice", "已在外部终端（{app}）打开「{name}」。", {
            app: appName,
            name: identityLabel,
          }),
        });
        return;
      }
      if (result.mode === "embedded" && result.terminalId) {
        if (result.workspaceIsolation) {
          sessionIsolationByTerminalRef.current.set(result.terminalId, true);
        }
        dismissedIdsRef.current.delete(result.terminalId);
        setActiveId(result.terminalId);
        void loadWorkbenchState();
      }
    },
    [loadWorkbenchState, preferredExternalApp?.name, terminalApps, toast],
  );

  const activeSessionConfirm = confirmCloseId
    ? sessions.find((s) => s.terminalId === confirmCloseId) ?? null
    : null;

  return (
    <section
      className={`sp-cli-workbench${className ? ` ${className}` : ""}`}
      data-cli-workbench=""
      data-surface={surface}
      aria-label={tr("shared.cli.ariaLabel", "CLI 工作台")}
    >
      <header className="sp-cli-topbar" data-cli-capsule-bar="">
        <div ref={capsulesRef} className="sp-cli-capsules" role="tablist" aria-label={tr("shared.cli.capsulesAria", "运行中的身份会话")}>
          {sessions.length === 0 ? (
            embeddedSupported ? (
              <span className="sp-cli-empty-hint">
                {tr("shared.cli.noSessionsPill", "暂无运行中的身份 CLI 会话")}
              </span>
            ) : (
              <StatusBadge tone="info" plain>
                {tr("shared.cli.externalModePill", "外部终端模式（内置终端不可用）")}
              </StatusBadge>
            )
          ) : (
            sessions.map((session) => {
              const isSelected = activeSession?.terminalId === session.terminalId;
              const { identityLabel, dirShort, fullTooltip } = formatWorkbenchCapsuleLabel(session);
              const ref = resolveSessionRef(session);
              const matched = ref ? identityById.get(identityRefKey(ref)) : undefined;

              return (
                <div
                  key={session.terminalId}
                  className={`sp-cli-capsule${isSelected ? " is-active" : ""}${session.status === "exited" ? " is-exited" : ""}`}
                  data-capsule-id={session.terminalId}
                  data-status={session.status}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="sp-cli-capsule-btn"
                    title={fullTooltip}
                    onClick={() => {
                      setActiveId(session.terminalId);
                      setToolsPopoverOpen(false);
                    }}
                  >
                    <AvatarBadge
                      src={matched?.avatar || undefined}
                      name={identityLabel}
                      size="xs"
                      tone={session.meta?.identityId ? "seal" : "gold"}
                    />
                    <span
                      className={`sp-cli-status-dot${session.status === "exited" ? " is-exited" : " is-running"}`}
                      aria-hidden="true"
                    />
                    <span className="sp-cli-cap-name">{identityLabel}</span>
                    {dirShort && (
                      <>
                        <span className="sp-cli-cap-sep" aria-hidden="true">·</span>
                        <span className="sp-cli-cap-dir">{dirShort}</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    className="sp-cli-capsule-close"
                    aria-label={tr("shared.cli.closeCapsuleAria", "关闭 {name}", { name: identityLabel })}
                    title={tr("shared.cli.closeCapsule", "关闭会话")}
                    onClick={(event) => {
                      event.stopPropagation();
                      requestCloseSession(session);
                    }}
                  >
                    <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                    </svg>
                  </button>
                </div>
              );
            })
          )}
        </div>

        <div className="sp-cli-controls" data-cli-controls="">
          <Button
            size="small"
            variant={identities.length > 0 ? "primary" : "default"}
            disabled={identities.length === 0}
            title={
              identities.length === 0
                ? tr("shared.identity.deriveNeedsHarness", "请先扫描或登记至少一个本机 AI 引擎")
                : undefined
            }
            data-action="cli-launch-identity"
            onClick={() => setQuickLaunchOpen(true)}
          >
            {tr("shared.cli.launchBtn", "+ 启动身份")}
          </Button>

          {activeSession && subbarCollapsed && (
            <button
              type="button"
              className="sp-term-icon-btn"
              title={tr("shared.cli.expandSubbar", "展开状态副条")}
              aria-label={tr("shared.cli.expandSubbar", "展开状态副条")}
              onClick={toggleSubbar}
            >
              <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 6l4 4 4-4" />
              </svg>
            </button>
          )}

          {activeSession && (() => {
            const failedRecordId =
              activeSession.status === "exited" ? failedMigrationByTerminal[activeSession.terminalId] : undefined;
            const hasNativeId = Boolean(activeSession.meta?.recordId && activeSession.meta?.nativeSessionId);
            const canRetryFailed = Boolean(failedRecordId);
            const migrateDisabled =
              migratingExternal || recoveringMigration || (!canRetryFailed && (activeSession.status !== "running" || !hasNativeId));
            const migrateTitle = canRetryFailed
              ? tr("shared.cli.retryMigrateBtn", "重试迁出")
              : activeSession.status === "running" && !hasNativeId
                ? tr(
                    "shared.cli.migrateMissingNativeId",
                    "当前会话尚未产生原生会话 ID，暂无法迁出到外部终端（请稍候或先发出一轮对话后再试）。",
                  )
                : tr("shared.cli.migrateExternal", "迁出到外部终端");
            return (
              <button
                type="button"
                className="sp-term-icon-btn"
                disabled={migrateDisabled}
                title={migrateTitle}
                aria-label={migrateTitle}
                data-action="cli-migrate-external"
                onClick={() => void handleMigrateExternal()}
              >
                <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M9.5 3H13v3.5M13 3L7.5 8.5M11.5 9.5v3a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-7a.5.5 0 0 1 .5-.5h3" />
                </svg>
              </button>
            );
          })()}

          {(embeddedSupported || Boolean(activeSession)) && (
            <TerminalToolbarControls
              zh={zh}
              fontSize={fontSize}
              surface={termSurface}
              clearDisabled={!activeSession}
              onFontSizeChange={handleFontSizeChange}
              onClear={() => setClearSignal((n) => n + 1)}
              onSurfaceChange={handleSurfaceChange}
            />
          )}

          {activeSession && (
            <button
              type="button"
              className="sp-term-icon-btn"
              title={tr("shared.cli.closeActive", "关闭当前会话")}
              aria-label={tr("shared.cli.closeActive", "关闭当前会话")}
              data-action="cli-close-active"
              onClick={() => requestCloseSession(activeSession)}
            >
              <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          )}
        </div>
      </header>

      {activeSession && !subbarCollapsed && (
        <div className="sp-cli-subbar" data-cli-subbar="">
          <div className="sp-cli-subbar-items">
            {(() => {
              const readiness: TerminalReadinessState =
                activeSession.status === "exited"
                  ? "exited"
                  : (readinessByTerminal[activeSession.terminalId] ?? "starting");
              const readinessLabel =
                readiness === "ready"
                  ? tr("shared.cli.statusReady", "就绪可输入")
                  : readiness === "exited"
                    ? tr("shared.cli.statusExited", "已退出")
                    : tr("shared.cli.statusStarting", "启动中…");
              return (
                <span
                  className="sp-cli-readiness"
                  data-state={readiness}
                  role="status"
                  aria-live="polite"
                >
                  <span className="sp-cli-readiness-dot" aria-hidden="true" />
                  <span>{readinessLabel}</span>
                </span>
              );
            })()}
            <span className="sp-cli-sub-chip" title={activeSession.meta?.harnessId ?? activeSession.meta?.targetId}>
              <span className="sp-cli-sub-label">{tr("shared.cli.subEngine", "引擎")}</span>
              <span className="sp-idw-truncate">
                {(() => {
                  const matchedBase = identities.find(
                    (it) => it.default && it.harnessId === activeSession.meta?.harnessId,
                  );
                  return formatTargetDisplayLabel(
                    activeSession.meta?.targetId ?? activeSession.meta?.harnessId,
                    matchedBase?.name,
                    "CLI",
                  );
                })()}
              </span>
            </span>

            {activeSession.meta?.supplySummary && (
              <span className="sp-cli-sub-chip" title={activeSession.meta.supplySummary}>
                <span className="sp-cli-sub-label">{tr("shared.cli.subSupply", "来源")}</span>
                <span className="sp-idw-truncate">{activeSession.meta.supplySummary}</span>
              </span>
            )}

            <button
              ref={toolsAnchorRef}
              type="button"
              className={`sp-cli-sub-btn${toolsPopoverOpen ? " is-open" : ""}`}
              aria-expanded={toolsPopoverOpen}
              aria-haspopup="dialog"
              onClick={() => setToolsPopoverOpen((prev) => !prev)}
            >
              <span>
                {tr("shared.cli.subToolsCount", "工具 {count}", { count: activeToolCount })}
              </span>
            </button>

            {(resolveSessionWorkspaceIsolation(activeSession) ||
              sessionIsolationByTerminalRef.current.get(activeSession.terminalId) === true) && (
              <StatusBadge tone="info" plain>
                {tr("shared.cli.subIsolated", "工作区隔离")}
              </StatusBadge>
            )}

            <span className="sp-cli-sub-cwd sp-mono" title={activeSession.cwd}>
              {middleTruncatePath(activeSession.cwd, 52)}
            </span>
          </div>

          <button
            type="button"
            className="sp-cli-sub-collapse"
            title={tr("shared.cli.collapseSubbar", "收起副条")}
            aria-label={tr("shared.cli.collapseSubbar", "收起副条")}
            onClick={toggleSubbar}
          >
            <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 10l4-4 4 4" />
            </svg>
          </button>
        </div>
      )}

      {toolsPopoverOpen && (
        <PopoverPortal>
          <div
            ref={toolsPopoverRef}
            className="sp-cli-tools-popover"
            role="dialog"
            aria-label={tr("shared.cli.toolsPopoverAria", "已挂载工具速览")}
          >
            <div className="sp-cli-tools-popover-head">
              <strong>{tr("shared.cli.toolsPopoverTitle", "挂载工具")}</strong>
              <span className="sp-idw-count-num">{activeToolCount}</span>
            </div>
            {activeMountedTools.length > 0 ? (
              <ul className="sp-cli-tools-popover-list">
                {activeMountedTools.map((tool) => (
                  <li key={`${tool.kind}:${tool.id}`}>
                    <span className={`sp-idw-kind-badge is-${tool.kind}`}>{identityToolKindLabel(tool.kind)}</span>
                    <span className="sp-mono sp-idw-truncate" title={tool.id}>{tool.id}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sp-meta" style={{ margin: 0 }}>
                {activeToolCount > 0
                  ? tr("shared.cli.toolsSnapshotCount", "已挂载 {count} 项工具。", { count: activeToolCount })
                  : tr("shared.cli.toolsEmpty", "该身份未额外挂载工具。")}
              </p>
            )}
          </div>
        </PopoverPortal>
      )}

      {workbenchError && (
        <div className="sp-term-banner is-tui" role="alert" data-cli-error-banner="">
          <span className="sp-term-banner-text sp-selectable" title={workbenchError}>
            {workbenchError}
          </span>
          <div className="sp-cli-confirm-actions">
            {loginRedirect && (
              <Button
                size="small"
                variant="primary"
                data-action="cli-goto-login"
                onClick={() => handleGoToLogin(loginRedirect)}
              >
                {tr("shared.cli.gotoLoginBtn", "去登录")}
              </Button>
            )}
            <button
              type="button"
              className="sp-term-pill-btn"
              onClick={() => {
                setWorkbenchError(null);
                setLoginRedirect(null);
              }}
            >
              {tr("shared.action.close", "关闭")}
            </button>
          </div>
        </div>
      )}

      {activeSessionConfirm && (
        <div className="sp-term-confirm" role="alertdialog" aria-label={tr("shared.cli.confirmCloseTitle", "确认关闭运行中会话")}>
          <span className="sp-term-banner-text">
            {tr("shared.cli.confirmCloseText", "「{name}」仍在运行中，确认终止并关闭该胶囊？", {
              name: formatWorkbenchCapsuleLabel(activeSessionConfirm).identityLabel,
            })}
          </span>
          <div className="sp-cli-confirm-actions">
            <Button size="small" variant="quiet" onClick={() => setConfirmCloseId(null)}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="danger"
              onClick={() => void closeSessionNow(activeSessionConfirm)}
            >
              {tr("shared.cli.confirmCloseBtn", "终止并关闭")}
            </Button>
          </div>
        </div>
      )}

      {activeSession && activeSession.status === "exited" && (() => {
        const failedRecordId = failedMigrationByTerminal[activeSession.terminalId];
        return (
          <div className="sp-term-banner is-exited" role="status" data-cli-exited-banner="">
            <span className="sp-term-banner-text">
              {failedRecordId
                ? tr(
                    "shared.cli.migrateFailedBanner",
                    "外部终端迁出失败，原会话记录已保留，可原位续接原会话或重试迁出。",
                  )
                : activeSession.signal
                  ? tr("shared.cli.exitedSignal", "CLI 进程已终止（信号 {signal}），上方输出已保留供排错。", {
                      signal: activeSession.signal,
                    })
                  : tr("shared.cli.exitedCode", "CLI 进程已退出（退出码 {code}），输出已保留直至手动关闭。", {
                      code: activeSession.exitCode ?? 0,
                    })}
            </span>
            <div className="sp-cli-confirm-actions">
              {failedRecordId ? (
                <>
                  <Button
                    size="small"
                    variant="primary"
                    busy={recoveringMigration}
                    disabled={migratingExternal || !embeddedSupported}
                    data-action="cli-resume-migration"
                    onClick={() => void handleResumeMigratedRecord(activeSession, failedRecordId)}
                  >
                    {tr("shared.cli.resumeOriginalBtn", "续接原会话")}
                  </Button>
                  <Button
                    size="small"
                    busy={migratingExternal}
                    disabled={recoveringMigration}
                    data-action="cli-retry-migration"
                    onClick={() => void handleRetryMigrateRecord(activeSession, failedRecordId)}
                  >
                    {tr("shared.cli.retryMigrateBtn", "重试迁出")}
                  </Button>
                </>
              ) : (
                <Button
                  size="small"
                  variant="primary"
                  disabled={!embeddedSupported && !firstLaunchableExternal && !preferredExternalApp}
                  onClick={() => void handleRelaunchExited(activeSession)}
                >
                  {embeddedSupported
                    ? tr("shared.cli.relaunchBtn", "重新启动")
                    : tr("shared.cli.relaunchExternalBtn", "在外部终端重启")}
                </Button>
              )}
              <Button size="small" variant="quiet" onClick={() => void closeSessionNow(activeSession)}>
                {tr("shared.cli.dismissExitedBtn", "关闭胶囊")}
              </Button>
            </div>
          </div>
        );
      })()}

      <div className="sp-cli-viewport" data-cli-viewport="">
        {activeSession ? (
          <EmbeddedTerminalView
            key={activeSession.terminalId}
            terminalId={activeSession.terminalId}
            visible={active}
            hideHeader
            clearSignal={clearSignal}
            fontSize={fontSize}
            surface={termSurface}
            onFontSizeChange={handleFontSizeChange}
            onSurfaceChange={handleSurfaceChange}
            onReadinessChange={(nextState) => {
              const tid = activeSession.terminalId;
              setReadinessByTerminal((prev) => (prev[tid] === nextState ? prev : { ...prev, [tid]: nextState }));
            }}
            onExit={(ev) => setSessions((prev) => markWorkbenchSessionExited(prev, ev))}
            onError={setWorkbenchError}
          />
        ) : (
          <div className="sp-cli-empty-stage" data-cli-empty="">
            <div className="sp-cli-empty-card">
              <div className="sp-cli-empty-head">
                <h2 className="sp-cli-empty-title">{tr("shared.cli.emptyTitle", "CLI 工作台")}</h2>
                <p className="sp-cli-empty-sub">
                  {tr(
                    "shared.cli.emptySub",
                    "选择一个身份与工作目录，自动隔离账号、模型网关、MCP 与 Skills，一键进入原生 AI CLI。",
                  )}
                </p>
              </div>

              {!embeddedSupported && (
                <Notice
                  tone={terminalAppsLoaded && !preferredExternalApp ? "warn" : "info"}
                  actions={
                    terminalAppsLoaded && !preferredExternalApp ? (
                      <Button size="small" variant="quiet" onClick={() => void loadWorkbenchState()}>
                        {tr("shared.action.refresh", "刷新")}
                      </Button>
                    ) : undefined
                  }
                  text={
                    terminalAppsLoaded && !preferredExternalApp
                      ? tr(
                          "shared.cli.windowsNoExternalBanner",
                          "当前系统环境无法启用内置终端，且未检测到可用的 Windows Terminal 或 PowerShell。安装后刷新即可一键在外部终端启动 AI CLI。",
                        )
                      : preferredExternalApp
                        ? tr(
                            "shared.cli.windowsExternalBanner",
                            "当前系统环境无法启用内置终端。点击下方任意身份卡片或「+ 启动身份」，将自动在 {app} 中拉起隔离的原生 AI CLI。",
                            { app: preferredExternalApp.name },
                          )
                        : tr(
                            "shared.cli.windowsExternalBannerGeneric",
                            "当前系统环境无法启用内置终端。点击下方任意身份卡片或「+ 启动身份」，将自动在外部终端（Windows Terminal / PowerShell）中拉起隔离的原生 AI CLI。",
                          )
                  }
                />
              )}

              <div className="sp-cli-empty-cwd">
                <span className="sp-field-label">{tr("shared.launch.fieldCwd", "工作目录")}</span>
                <DirectoryPickerField
                  value={emptyCwd}
                  onChange={handleEmptyCwdChange}
                  title={tr("shared.launch.pickCwdTitle", "选择启动目录")}
                  placeholder={tr("shared.launch.cwdPlaceholder", "请选择或输入工作目录（例如 /Users/you/project）")}
                  chooseLabel={tr("shared.action.browse", "浏览…")}
                />
                <label className="sp-check" data-cli-workspace-isolation="">
                  <input
                    type="checkbox"
                    checked={workspaceIsolation}
                    onChange={(e) => setWorkspaceIsolation(e.target.checked)}
                  />
                  <span>
                    {osWriteBoundarySupported
                      ? tr("shared.launch.workspaceIsolationLabel", "套用工作区隔离")
                      : tr("shared.launch.workspaceIsolationLabelWin", "套用工作区代理与隔离临时环境")}
                  </span>
                  <small>
                    {osWriteBoundarySupported
                      ? tr(
                          "shared.launch.workspaceIsolationHint",
                          "默认不套外层沙箱；勾选后若目录属于已登记工作区则套用其策略，否则仅限当前目录。",
                        )
                      : tr(
                          "shared.launch.workspaceIsolationHintWin",
                          "Windows 暂不支持系统级目录写锁定，文件范围由 AI 引擎自身规则约束；勾选后会配置本机代理与独立临时目录（不阻止程序绕过代理直接联网），并在支持时自动清理残留子进程。",
                        )}
                  </small>
                </label>
              </div>

              {onboardingHint && <Notice tone="info" text={onboardingHint} />}

              {recentCards.length > 0 ? (
                <>
                  <div className="sp-cli-recent-grid" data-cli-recent-cards="">
                    {recentCards.map((card) => {
                      const cardTitle =
                        !embeddedSupported && preferredExternalApp
                          ? tr("shared.cli.launchExternalCardTitle", "在外部终端（{app}）中启动", {
                              app: preferredExternalApp.name,
                            })
                          : undefined;
                      const isHighlighted = highlightedCardKey === card.key;
                      return (
                        <button
                          key={card.key}
                          type="button"
                          className={`sp-cli-recent-card${isHighlighted ? " is-highlighted" : ""}`}
                          disabled={Boolean(launchingCardKey)}
                          title={cardTitle}
                          data-highlighted={isHighlighted ? "true" : undefined}
                          onClick={() => void handleLaunchCardDirect(card)}
                        >
                          <AvatarBadge
                            src={card.avatar || undefined}
                            name={card.name}
                            size="m"
                            tone={card.ref.identity ? "seal" : "gold"}
                          />
                          <span className="sp-cli-recent-copy">
                            <strong className="sp-idw-truncate" title={card.name}>{card.name}</strong>
                            <span className="sp-meta sp-idw-truncate" title={card.subtitle}>
                              {card.subtitle}
                            </span>
                          </span>
                          <StatusBadge
                            tone={launchingCardKey === card.key ? "working" : "ok"}
                            plain
                          >
                            {launchingCardKey === card.key
                              ? tr("shared.cli.launching", "启动中…")
                              : embeddedSupported
                                ? tr("shared.cli.launchShort", "启动")
                                : tr("shared.cli.launchExternalShort", "外部终端")}
                          </StatusBadge>
                        </button>
                      );
                    })}
                  </div>

                  {desktopOnlyCount > 0 && (
                    <div className="sp-cli-desktop-guide" data-cli-desktop-guide="bar" role="note">
                      <span className="sp-cli-desktop-guide-text">
                        {tr(
                          "shared.cli.desktopOnlyBarHint",
                          "另有 {count} 个仅支持桌面端的身份未列于此，可通过顶部「+ 启动身份」或「身份」唤起。",
                          { count: desktopOnlyCount },
                        )}
                      </span>
                      {canOpenIdentities && (
                        <div className="sp-cli-desktop-guide-actions">
                          <Button
                            size="small"
                            variant="quiet"
                            data-action="cli-desktop-guide-path"
                            onClick={handleOpenIdentities}
                          >
                            {tr("shared.cli.gotoPathOfAi", "前往「身份」↗")}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : desktopOnlyCount > 0 ? (
                <div className="sp-cli-desktop-guide is-empty" data-cli-desktop-guide="empty" role="note">
                  <div className="sp-cli-desktop-guide-copy">
                    <strong className="sp-cli-desktop-guide-title">
                      {tr("shared.cli.desktopOnlyEmptyTitle", "当前已登记的身份仅支持桌面端启动")}
                    </strong>
                    <span className="sp-cli-desktop-guide-text">
                      {tr(
                        "shared.cli.desktopOnlyEmptyText",
                        "本工作台快捷卡仅列出支持内置终端 CLI 的身份（已隐藏 {count} 个仅桌面端身份）。可通过「+ 启动身份」直接唤起原生桌面端，或前往「身份」管理与扫描 CLI 引擎。",
                        { count: desktopOnlyCount },
                      )}
                    </span>
                  </div>
                  <div className="sp-cli-desktop-guide-actions">
                    <Button
                      size="small"
                      variant="primary"
                      data-action="cli-desktop-guide-launch"
                      onClick={() => setQuickLaunchOpen(true)}
                    >
                      {tr("shared.cli.launchBtn", "+ 启动身份")}
                    </Button>
                    {canOpenIdentities && (
                      <Button
                        size="small"
                        variant="quiet"
                        data-action="cli-desktop-guide-path"
                        onClick={handleOpenIdentities}
                      >
                        {tr("shared.cli.gotoPathOfAi", "前往「身份」↗")}
                      </Button>
                    )}
                  </div>
                </div>
              ) : probeFailedCount > 0 ? (
                <Notice
                  tone="error"
                  title={tr("shared.cli.probeFailedTitle", "已登记的 CLI 引擎探针校验未通过")}
                  text={tr(
                    "shared.cli.probeFailedText",
                    "检测到 {count} 个身份所绑定的引擎未通过可用性探针（不可执行或版本无法识别），请前往「身份」核对可执行路径。",
                    { count: probeFailedCount },
                  )}
                  actions={
                    canOpenIdentities ? (
                      <Button size="small" variant="primary" onClick={handleOpenIdentities}>
                        {tr("shared.cli.gotoPathOfAi", "前往「身份」↗")}
                      </Button>
                    ) : undefined
                  }
                />
              ) : unsupportedCount > 0 ? (
                <Notice
                  tone="info"
                  text={tr(
                    "shared.cli.noTuiIdentitiesYet",
                    "当前已登记的引擎暂不支持交互式 CLI 启动，可前往「身份」扫描支持 CLI 的本机 AI 工具。",
                  )}
                  actions={
                    canOpenIdentities ? (
                      <Button size="small" variant="quiet" onClick={handleOpenIdentities}>
                        {tr("shared.cli.gotoPathOfAi", "前往「身份」↗")}
                      </Button>
                    ) : undefined
                  }
                />
              ) : (
                <Notice
                  tone="info"
                  text={
                    surface === "host"
                      ? tr(
                          "shared.cli.noIdentitiesYetHost",
                          "尚未检测到已登记的 AI 引擎或身份，请先前往「身份」扫描本机 AI 工具。",
                        )
                      : tr(
                          "shared.cli.noIdentitiesYet",
                          "尚未检测到已登记的 AI 引擎或身份，请先在「身份」页扫描本机 AI 工具。",
                        )
                  }
                  actions={
                    canOpenIdentities ? (
                      <Button size="small" variant="primary" onClick={handleOpenIdentities}>
                        {tr("shared.cli.gotoPathOfAi", "前往「身份」↗")}
                      </Button>
                    ) : undefined
                  }
                />
              )}

              {identities.length > 0 && !(recentCards.length === 0 && desktopOnlyCount > 0) && (
                <div className="sp-cli-empty-foot">
                  <Button size="small" variant="primary" onClick={() => setQuickLaunchOpen(true)}>
                    {embeddedSupported
                      ? tr("shared.cli.openFullLaunch", "更多启动选项（外部终端 / 原生桌面端）…")
                      : tr("shared.cli.openExternalLaunch", "选择外部终端 / 原生桌面端启动…")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <IdentityQuickLaunchDialog
        mode="identity"
        identity={quickLaunchSeedRef}
        open={quickLaunchOpen}
        defaultCwd={emptyCwd.trim() || undefined}
        defaultWorkspaceIsolation={activeSession ? false : workspaceIsolation}
        onClose={() => {
          setQuickLaunchOpen(false);
          setQuickLaunchSeedRef(null);
        }}
        onLaunched={handleQuickLaunched}
        onOpenLogin={handleGoToLogin}
      />
    </section>
  );
}
