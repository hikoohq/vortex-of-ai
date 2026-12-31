import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  DialogNestingContext,
  GuideTriggerButton,
  Notice,
  PopoverPortal,
  useDialogStackEntry,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiLocale,
  type HarnessAdapterSummary,
  type HarnessEntry,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  SKY_ONBOARDING_STORAGE_KEY,
  parseStoredOnboardingState,
  resolveInitialOnboardingStep,
  serializeOnboardingState,
  shouldAutoOpenOnboarding,
  type OnboardingScenarioTarget,
  type OnboardingStepId,
  type StoredOnboardingState,
} from "../../src/onboarding-model.js";
import { CatalogEmblem, CatalogMarginPillar } from "./CatalogEmblems.js";
import { CatalogOnboardingWizard } from "./CatalogOnboardingWizard.js";
import { invokeSharedHarnessesList } from "./book-shell-perf.js";
import {
  MAIN_APP_PLUGIN_ID,
  SHELL_SLOTS,
  isSlotComingSoon,
  isSlotInstalled,
  slotDescription,
  slotForPageId,
  slotSubtitle,
  slotTileTitle,
  slotTitle,
  toolForSlot,
  type PluginInventory,
  type ResourceItem,
  type ShellBookmarkSlot,
  type ShellFocusPayload,
  type ToolEntry,
} from "./types.js";

export interface CatalogViewProps {
  active?: boolean;
  tools: readonly ToolEntry[];
  /** False until the first `shell.listTools` call settles; avoids flashing uninstalled states on cold start. */
  toolsLoaded?: boolean;
  resources: readonly ResourceItem[];
  resourcesLoaded?: boolean;
  pluginInventory?: PluginInventory | null;
  refreshKey?: number;
  hubError: string;
  pluginErrorCount?: number;
  cliRunningCount?: number;
  onRefresh: () => void;
  onGotoPage: (pageId: string, focus?: Omit<ShellFocusPayload, "pageId">) => void;
  onOpenMarketInstalled: (itemId?: string) => void;
  onOpenSettingsHarness: () => void;
  onOpenTool: (targetId: string) => void;
}

interface CatalogTileItem {
  slot: ShellBookmarkSlot;
  serial: number;
  title: string;
  tileTitle: string;
  subtitle: string;
  description: string;
  installed: boolean;
  comingSoon: boolean;
  badge?: string;
  badgeAria?: string;
  canStandalone: boolean;
  standaloneTarget?: string;
}

interface HarnessOverviewState {
  loaded: boolean;
  harnesses: HarnessEntry[];
  adapters: HarnessAdapterSummary[];
}

function readStoredOnboarding(): StoredOnboardingState {
  if (typeof window === "undefined") return {};
  try {
    return parseStoredOnboardingState(window.localStorage.getItem(SKY_ONBOARDING_STORAGE_KEY));
  } catch {
    return {};
  }
}

function writeStoredOnboarding(next: StoredOnboardingState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SKY_ONBOARDING_STORAGE_KEY, serializeOnboardingState(next));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function CatalogView({
  active = true,
  tools,
  toolsLoaded = true,
  resources,
  resourcesLoaded = true,
  pluginInventory = null,
  refreshKey = 0,
  hubError,
  pluginErrorCount = 0,
  cliRunningCount = 0,
  onRefresh,
  onGotoPage,
  onOpenMarketInstalled,
  onOpenSettingsHarness,
  onOpenTool,
}: CatalogViewProps) {
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const toast = usePaperToast();
  const locale = useUiLocale();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [harnessOverview, setHarnessOverview] = useState<HarnessOverviewState>({
    loaded: false,
    harnesses: [],
    adapters: [],
  });
  const [storedOnboarding, setStoredOnboarding] = useState<StoredOnboardingState>(() => readStoredOnboarding());
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [reopenStep, setReopenStep] = useState<OnboardingStepId>(1);
  const guideTriggerWrapRef = useRef<HTMLSpanElement | null>(null);
  const wizardLayerRef = useRef<HTMLDivElement | null>(null);
  const wizardDialogRef = useRef<HTMLElement | null>(null);
  const prevActiveRef = useRef(active);

  const harnessResourceCount = useMemo(
    () => resources.filter((item) => item.kind === "harness").length,
    [resources],
  );
  const gatewayCount = useMemo(
    () => resources.filter((item) => item.kind === "gateway").length,
    [resources],
  );
  const pluginCount = pluginInventory?.plugins.filter((item) => item.source !== "available").length ?? 0;

  useEffect(() => {
    if (!bridge || !active) return;
    let cancelled = false;
    void invokeSharedHarnessesList(bridge)
      .then((res) => {
        if (cancelled) return;
        setHarnessOverview({
          loaded: true,
          harnesses: res?.harnesses ?? [],
          adapters: res?.adapters ?? [],
        });
      })
      .catch(() => {
        if (cancelled) return;
        setHarnessOverview((prev) => ({ ...prev, loaded: false }));
      });
    return () => {
      cancelled = true;
    };
  }, [active, bridge, harnessResourceCount, pluginCount, refreshKey, localRefreshTick]);

  const items = useMemo<CatalogTileItem[]>(() => {
    return SHELL_SLOTS.map((slot, index) => {
      const comingSoon = isSlotComingSoon(slot);
      const installed = isSlotInstalled(slot, tools);
      const tool = toolForSlot(tools, slot);
      const canStandalone = Boolean(
        !comingSoon &&
          installed &&
          slot.canStandalone &&
          slot.standaloneTarget &&
          (!tool?.modes || tool.modes.includes("standalone")),
      );
      let badge: string | undefined;
      let badgeAria: string | undefined;
      if (slot.pageId === "market" && pluginErrorCount > 0) {
        badge = "!";
        badgeAria = tr("sky.catalog.needsAttention", "有异常需要处理");
      } else if (slot.pageId === "written-chat" && cliRunningCount > 0) {
        badge = String(cliRunningCount);
        badgeAria = tr("sky.catalog.cliRunningBadgeAria", "{count} 个 CLI 窗格运行中", {
          count: cliRunningCount,
        });
      }
      const baseDesc = slotDescription(slot);
      return {
        slot,
        serial: index + 1,
        title: slotTitle(slot),
        tileTitle: slotTileTitle(slot),
        subtitle: comingSoon
          ? tr("sky.catalog.comingSoonSub", "即将上线")
          : installed
            ? slotSubtitle(slot)
            : tr("sky.catalog.notInstalledSub", "未安装 · 前往插件与市场"),
        description: comingSoon
          ? tr("sky.catalog.comingSoonDesc", "{desc}（即将上线，敬请期待）", { desc: baseDesc })
          : installed
            ? baseDesc
            : tr("sky.catalog.notInstalledDesc", "{desc}（尚未安装该插件，点击前往「插件与市场」安装）", {
                desc: baseDesc,
              }),
        installed,
        comingSoon,
        badge,
        badgeAria,
        canStandalone,
        standaloneTarget: slot.standaloneTarget,
      };
    });
  }, [tools, locale, pluginErrorCount, cliRunningCount]);

  const installedPageIds = useMemo(
    () => new Set(items.filter((item) => item.installed).map((item) => item.slot.pageId)),
    [items],
  );

  const installedAdapterCount = useMemo(() => {
    const fromInventory = (pluginInventory?.plugins ?? []).filter(
      (item) => item.source !== "available" && item.kind === "harness-adapter" && item.enabled !== false,
    ).length;
    return Math.max(fromInventory, harnessOverview.adapters.length);
  }, [pluginInventory, harnessOverview.adapters.length]);

  const trustedHarnessCount = harnessOverview.loaded
    ? harnessOverview.harnesses.filter((item) => item.available && item.granted).length
    : harnessResourceCount;
  const onboardingDataLoaded = harnessOverview.loaded && resourcesLoaded;

  const isLocalElectron =
    capabilities.container === "electron" && capabilities.runtimeLocation === "local";
  const autoOpen =
    isLocalElectron &&
    shouldAutoOpenOnboarding({
      loaded: onboardingDataLoaded,
      trustedHarnessCount,
      gatewayCount,
      stored: storedOnboarding,
    });

  // Once auto-open triggers on the active catalog page, keep the wizard open in this session
  // so completing Step 1 trust transitions smoothly into Step 2 instead of closing early.
  useEffect(() => {
    if (active && autoOpen && manualOpen === null) {
      setReopenStep(1);
      setManualOpen(true);
    }
  }, [active, autoOpen, manualOpen]);

  // Leaving the catalog collapses the wizard for this session so returning after configuring
  // an engine or gateway does not re-open a stale popover over the catalog.
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (wasActive && !active && manualOpen === true) {
      setManualOpen(false);
    }
  }, [active, manualOpen]);

  const wizardOpen = active && (manualOpen !== null ? manualOpen : autoOpen);
  const initialWizardStep: OnboardingStepId =
    manualOpen === true ? reopenStep : resolveInitialOnboardingStep(trustedHarnessCount);

  const handleToggleWizard = useCallback(() => {
    if (wizardOpen) {
      setManualOpen(false);
      return;
    }
    setReopenStep(resolveInitialOnboardingStep(trustedHarnessCount));
    setManualOpen(true);
  }, [trustedHarnessCount, wizardOpen]);

  const handleDismissWizard = useCallback(() => {
    setManualOpen(false);
    guideTriggerWrapRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, []);

  const handleSetSuppressAutoOpen = useCallback(
    (suppress: boolean) => {
      const next: StoredOnboardingState = { ...storedOnboarding, suppressAutoOpen: suppress, version: 3 };
      writeStoredOnboarding(next);
      setStoredOnboarding(next);
    },
    [storedOnboarding],
  );

  // Viewport-centered modal overlay wired into shared dialogStack:
  // locks background inert, focuses inside modal on open, traps Tab/Shift+Tab, and handles top-layer Escape + focus restore.
  const wizardStack = useDialogStackEntry({
    open: wizardOpen,
    mounted: wizardOpen,
    active,
    layerRef: wizardLayerRef,
    dialogRef: wizardDialogRef,
    onRequestClose: handleDismissWizard,
  });

  const setGuideTriggerWrap = useCallback((node: HTMLSpanElement | null) => {
    guideTriggerWrapRef.current = node;
  }, []);

  const handleCompleteAndNavigate = useCallback(
    (target: OnboardingScenarioTarget) => {
      const next: StoredOnboardingState = { ...storedOnboarding, completed: true, version: 3 };
      writeStoredOnboarding(next);
      setStoredOnboarding(next);
      setManualOpen(false);
      if (target.requiresPluginInstall) {
        onOpenMarketInstalled(MAIN_APP_PLUGIN_ID);
        return;
      }
      onGotoPage(target.pageId, target.focus);
    },
    [onGotoPage, onOpenMarketInstalled, storedOnboarding],
  );

  const handleHarnessesChanged = useCallback(() => {
    setLocalRefreshTick((n) => n + 1);
    onRefresh();
  }, [onRefresh]);

  const handleOpenPathManager = useCallback(() => {
    setManualOpen(false);
    const slot = slotForPageId("plugin-hikoo-path-of-ai");
    if (slot && isSlotInstalled(slot, tools)) {
      onGotoPage("plugin-hikoo-path-of-ai", { action: "scan" });
    } else {
      onOpenSettingsHarness();
    }
  }, [onGotoPage, onOpenSettingsHarness, tools]);

  const handleOpenPlugins = useCallback(() => {
    setManualOpen(false);
    if (installedPageIds.has("market")) {
      onOpenMarketInstalled();
    } else {
      toast.push({
        tone: "info",
        text: tr(
          "sky.catalog.marketUnavailableToast",
          "当前运行环境尚未安装「插件与市场」，请先在运行环境本机安装所需插件。",
        ),
      });
    }
  }, [installedPageIds, onOpenMarketInstalled, toast]);

  const handleOpenGate = useCallback(() => {
    setManualOpen(false);
    if (installedPageIds.has("plugin-hikoo-gate-of-ai")) {
      onGotoPage("plugin-hikoo-gate-of-ai");
    } else if (installedPageIds.has("market")) {
      onOpenMarketInstalled("hikoo.gate-of-ai");
    } else {
      handleOpenPlugins();
    }
  }, [handleOpenPlugins, installedPageIds, onGotoPage, onOpenMarketInstalled]);

  const catalogLoading = !toolsLoaded;
  const totalVolumes = SHELL_SLOTS.length;
  const availableItems = items.filter((item) => !item.comingSoon);
  const availableVolumeCount = availableItems.length;
  const comingSoonCount = totalVolumes - availableVolumeCount;
  const installedSlotCount = availableItems.filter((item) => item.installed).length;
  const activePreview = !catalogLoading && previewId ? items.find((item) => item.slot.pageId === previewId) ?? null : null;
  const popoutLabel = tr("sky.catalog.popout", "在独立窗口打开");

  return (
    <div className="hikoo-catalog-stage">
      <CatalogMarginPillar className="hikoo-catalog-pillar" />

      <div className="hikoo-catalog-body">
        <header className="hikoo-catalog-header">
          <div className="hikoo-catalog-heading">
            <div className="hikoo-catalog-heading-top">
              <span className="hikoo-catalog-eyebrow">
                {tr("sky.catalog.eyebrow", "书阁总目")}
              </span>
              <span ref={setGuideTriggerWrap} className="hikoo-catalog-guide-trigger-wrap">
                <GuideTriggerButton
                  open={wizardOpen}
                  onToggle={handleToggleWizard}
                  label={tr("sky.catalog.quickGuide", "新手指引")}
                  attention={onboardingDataLoaded && trustedHarnessCount === 0 && gatewayCount === 0}
                />
              </span>
            </div>
            <h1 className="hikoo-catalog-title">{tr("sky.catalog.title", "书阁目录")}</h1>
          </div>

          <div className="hikoo-catalog-showcase" aria-live="polite">
            <div className="hikoo-catalog-showcase-copy">
              <strong className="hikoo-catalog-showcase-name">
                {activePreview
                  ? activePreview.title
                  : tr("sky.catalog.codexName", "{count} 卷书阁总目", { count: totalVolumes })}
              </strong>
              <p className="hikoo-catalog-showcase-desc" title={activePreview?.description}>
                {catalogLoading
                  ? tr("sky.catalog.loadingCodex", "正在盘点书阁…")
                  : activePreview
                    ? activePreview.description
                    : comingSoonCount > 0
                      ? tr("sky.catalog.codexReadyExcl", "已就绪 {ready} / {available}（另有 {comingSoon} 卷即将上线）", {
                          ready: installedSlotCount,
                          available: availableVolumeCount,
                          comingSoon: comingSoonCount,
                        })
                      : tr("sky.catalog.codexReady", "{total} 卷书阁 · 已就绪 {ready} / {total}", {
                          ready: installedSlotCount,
                          total: availableVolumeCount,
                        })}
              </p>
            </div>
            <div className="hikoo-catalog-crest" key={activePreview ? activePreview.slot.pageId : "master"}>
              <CatalogEmblem
                emblemId={activePreview ? activePreview.slot.emblemId : "master"}
                sigil={activePreview ? activePreview.slot.sigil : "书"}
                tone={activePreview ? activePreview.slot.tone : "gold"}
                className="hikoo-catalog-crest-svg"
              />
            </div>
          </div>
        </header>

        <div className="hikoo-catalog-rule" aria-hidden="true" />

        {hubError && (
          <div className="hikoo-catalog-alert">
            <Notice tone="error" text={hubError} />
          </div>
        )}

        {wizardOpen && (
          <PopoverPortal>
            <DialogNestingContext.Provider value={wizardStack.token}>
              <div
                ref={wizardLayerRef}
                className="hikoo-onboard-backdrop"
                data-onboarding-backdrop=""
                data-dialog-stack-layer=""
                style={{ zIndex: wizardStack.zIndex }}
              >
                <CatalogOnboardingWizard
                  open={wizardOpen}
                  dialogRef={wizardDialogRef}
                  initialStep={initialWizardStep}
                  harnesses={harnessOverview.harnesses}
                  adapters={harnessOverview.adapters}
                  gatewayCount={gatewayCount}
                  autoOpenSuppressed={storedOnboarding.suppressAutoOpen === true}
                  installedAdapterCount={installedAdapterCount}
                  installedPageIds={installedPageIds}
                  onDismiss={handleDismissWizard}
                  onSetSuppressAutoOpen={handleSetSuppressAutoOpen}
                  onCompleteAndNavigate={handleCompleteAndNavigate}
                  onHarnessesChanged={handleHarnessesChanged}
                  onOpenPathManager={handleOpenPathManager}
                  onOpenPlugins={handleOpenPlugins}
                  onOpenGate={handleOpenGate}
                />
              </div>
            </DialogNestingContext.Provider>
          </PopoverPortal>
        )}

        {catalogLoading ? (
          <div
            className="hikoo-codex-grid hikoo-codex-grid--loading"
            role="status"
            aria-busy="true"
            aria-label={tr("sky.catalog.loadingCodex", "正在盘点书阁…")}
            data-loading="true"
          >
            {SHELL_SLOTS.map((slot) => (
              <div key={slot.pageId} className="hikoo-codex-card hikoo-codex-card--skeleton" aria-hidden="true">
                <div className="hikoo-codex-frame hikoo-codex-frame--skeleton">
                  <span className="sp-skeleton-line hikoo-codex-skeleton-fill" />
                </div>
                <span className="hikoo-codex-meta">
                  <span className="sp-skeleton-line is-mid" />
                  <span className="sp-skeleton-line is-short" />
                </span>
              </div>
            ))}
          </div>
        ) : (
        <div
          className="hikoo-codex-grid"
          role="list"
          aria-label={tr("sky.catalog.gridAria", "书阁目录（共 {count} 卷）", { count: totalVolumes })}
          onMouseLeave={() => setPreviewId(focusedId)}
        >
          {items.map((item) => {
            const { slot } = item;
            const isActive = activePreview?.slot.pageId === slot.pageId;
            return (
              <div
                key={slot.pageId}
                role="listitem"
                className={`hikoo-codex-card${item.comingSoon ? " is-coming-soon" : item.installed ? "" : " is-uninstalled"}${isActive ? " is-active" : ""}`}
                data-tone={slot.tone}
                data-coming-soon={item.comingSoon ? "true" : undefined}
                onMouseEnter={() => setPreviewId(slot.pageId)}
              >
                <button
                  type="button"
                  className="hikoo-codex-tile"
                  onFocus={() => {
                    setFocusedId(slot.pageId);
                    setPreviewId(slot.pageId);
                  }}
                  onBlur={() => {
                    setFocusedId((prev) => (prev === slot.pageId ? null : prev));
                  }}
                  onClick={() => {
                    if (item.installed || item.comingSoon || slot.pageId === "market") onGotoPage(slot.pageId);
                    else onOpenMarketInstalled(slot.pluginId);
                  }}
                >
                  <span className="hikoo-codex-frame">
                    <span className="hikoo-codex-frame-head">
                      <span className="hikoo-codex-index" aria-hidden="true">
                        {String(item.serial).padStart(2, "0")}
                      </span>
                      {item.comingSoon && (
                        <span className="hikoo-codex-coming-soon-badge">
                          {tr("sky.catalog.comingSoonBadge", "即将上线")}
                        </span>
                      )}
                    </span>
                    {!item.comingSoon && item.badge && (
                      <span
                        className="hikoo-codex-badge"
                        aria-label={item.badgeAria ?? tr("sky.catalog.needsAttention", "有异常需要处理")}
                      >
                        {item.badge}
                      </span>
                    )}
                    <CatalogEmblem
                      emblemId={slot.emblemId}
                      sigil={slot.sigil}
                      tone={slot.tone}
                      className="hikoo-codex-emblem"
                    />
                  </span>
                  <span className="hikoo-codex-meta">
                    <strong className="hikoo-codex-name" title={item.tileTitle}>{item.tileTitle}</strong>
                    <span className="hikoo-codex-sub" title={item.subtitle}>{item.subtitle}</span>
                  </span>
                </button>
                {item.canStandalone && item.standaloneTarget && (
                  <button
                    type="button"
                    className="hikoo-codex-popout"
                    title={popoutLabel}
                    aria-label={`${item.title} · ${popoutLabel}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenTool(item.standaloneTarget!);
                    }}
                  >
                    <svg className="icon" aria-hidden="true"><use href="#i-popout" /></svg>
                  </button>
                )}
              </div>
            );
          })}
        </div>
        )}
      </div>
    </div>
  );
}
