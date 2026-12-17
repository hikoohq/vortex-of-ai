import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  GuideTriggerButton,
  Notice,
  PopoverPortal,
  StatusBar,
  useAnchoredPopover,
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
import {
  SHELL_SLOTS,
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
  onOpenMarketInstalled: () => void;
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
  badge?: string;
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
    if (!bridge) return;
    let cancelled = false;
    void bridge
      .invoke<{ harnesses?: HarnessEntry[]; adapters?: HarnessAdapterSummary[] }>("harnesses.list", {})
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
  }, [bridge, harnessResourceCount, pluginCount, refreshKey, localRefreshTick]);

  const items = useMemo<CatalogTileItem[]>(() => {
    return SHELL_SLOTS.map((slot, index) => {
      const installed = isSlotInstalled(slot, tools);
      const tool = toolForSlot(tools, slot);
      const canStandalone = Boolean(
        installed &&
          slot.canStandalone &&
          slot.standaloneTarget &&
          (!tool?.modes || tool.modes.includes("standalone")),
      );
      let badge: string | undefined;
      if (slot.pageId === "market" && pluginErrorCount > 0) badge = "!";
      else if (slot.kind === "builtin-cli-workbench" && cliRunningCount > 0) badge = String(cliRunningCount);
      const baseDesc = slotDescription(slot);
      return {
        slot,
        serial: index + 1,
        title: slotTitle(slot),
        tileTitle: slotTileTitle(slot),
        subtitle: installed
          ? slotSubtitle(slot)
          : tr("sky.catalog.notInstalledSub", "未安装 · 前往插件与市场"),
        description: installed
          ? baseDesc
          : tr("sky.catalog.notInstalledDesc", "{desc}（尚未安装该插件，点击前往「插件与市场」安装）", {
              desc: baseDesc,
            }),
        installed,
        badge,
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
      (item) => item.kind === "harness-adapter" && item.enabled !== false,
    ).length;
    return Math.max(fromInventory, harnessOverview.adapters.length);
  }, [pluginInventory, harnessOverview.adapters.length]);

  const trustedHarnessCount = harnessOverview.loaded
    ? harnessOverview.harnesses.filter((item) => item.available && item.granted).length
    : harnessResourceCount;
  const onboardingDataLoaded = harnessOverview.loaded && resourcesLoaded;

  const autoOpen = shouldAutoOpenOnboarding({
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

  const handleSuppressAutoOpen = useCallback(() => {
    const next: StoredOnboardingState = { ...storedOnboarding, suppressAutoOpen: true, version: 3 };
    writeStoredOnboarding(next);
    setStoredOnboarding(next);
    setManualOpen(false);
    guideTriggerWrapRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [storedOnboarding]);

  // The guide floats under its trigger instead of pushing the catalog down. Escape closes it
  // for the current session; outside clicks do not, so its own dropdown and folder picker keep working.
  const { anchorRef: wizardAnchorRef, popoverRef: wizardPopoverRef } = useAnchoredPopover<
    HTMLSpanElement,
    HTMLDivElement
  >(
    wizardOpen,
    (restoreFocus) => {
      if (restoreFocus) handleDismissWizard();
    },
    { align: "start", offset: 8, matchWidth: false },
  );
  const setGuideTriggerWrap = useCallback(
    (node: HTMLSpanElement | null) => {
      guideTriggerWrapRef.current = node;
      wizardAnchorRef.current = node;
    },
    [wizardAnchorRef],
  );

  const handleCompleteAndNavigate = useCallback(
    (target: OnboardingScenarioTarget) => {
      const next: StoredOnboardingState = { ...storedOnboarding, completed: true, version: 3 };
      writeStoredOnboarding(next);
      setStoredOnboarding(next);
      setManualOpen(false);
      if (target.requiresPluginInstall) {
        onOpenMarketInstalled();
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
    onOpenMarketInstalled();
  }, [onOpenMarketInstalled]);

  const handleOpenGate = useCallback(() => {
    setManualOpen(false);
    if (installedPageIds.has("plugin-hikoo-gate-of-ai")) {
      onGotoPage("plugin-hikoo-gate-of-ai");
    } else {
      onOpenMarketInstalled();
    }
  }, [installedPageIds, onGotoPage, onOpenMarketInstalled]);

  const catalogLoading = !toolsLoaded;
  const totalVolumes = SHELL_SLOTS.length;
  const installedSlotCount = items.filter((item) => item.installed).length;
  const activePreview = !catalogLoading && previewId ? items.find((item) => item.slot.pageId === previewId) ?? null : null;
  const popoutLabel = tr("sky.catalog.popout", "在独立窗口打开");

  return (
    <div className="hikoo-catalog-stage">
      <CatalogMarginPillar className="hikoo-catalog-pillar" />

      <div className="hikoo-catalog-body">
        <header className="hikoo-catalog-header">
          <div className="hikoo-catalog-heading">
            <div className="hikoo-catalog-heading-top">
              <span className="hikoo-catalog-eyebrow">HIKOO CATALOG</span>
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
              <p className="hikoo-catalog-showcase-desc">
                {catalogLoading
                  ? tr("sky.catalog.loadingCodex", "正在盘点书阁…")
                  : activePreview
                    ? activePreview.description
                    : tr("sky.catalog.codexReady", "{total} 卷书阁 · 已就绪 {ready} / {total}", {
                        ready: installedSlotCount,
                        total: totalVolumes,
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
            <div ref={wizardPopoverRef} className="hikoo-onboard-float">
              <CatalogOnboardingWizard
                open={wizardOpen}
                initialStep={initialWizardStep}
                harnesses={harnessOverview.harnesses}
                adapters={harnessOverview.adapters}
                gatewayCount={gatewayCount}
                autoOpenSuppressed={storedOnboarding.suppressAutoOpen === true}
                installedAdapterCount={installedAdapterCount}
                installedPageIds={installedPageIds}
                onDismiss={handleDismissWizard}
                onSuppressAutoOpen={handleSuppressAutoOpen}
                onCompleteAndNavigate={handleCompleteAndNavigate}
                onHarnessesChanged={handleHarnessesChanged}
                onOpenPathManager={handleOpenPathManager}
                onOpenPlugins={handleOpenPlugins}
                onOpenGate={handleOpenGate}
              />
            </div>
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
                className={`hikoo-codex-card${item.installed ? "" : " is-uninstalled"}${isActive ? " is-active" : ""}`}
                data-tone={slot.tone}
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
                    if (item.installed || slot.pageId === "market") onGotoPage(slot.pageId);
                    else onOpenMarketInstalled();
                  }}
                >
                  <span className="hikoo-codex-frame">
                    <span className="hikoo-codex-index" aria-hidden="true">
                      {String(item.serial).padStart(2, "0")}
                    </span>
                    {item.badge && (
                      <span className="hikoo-codex-badge" aria-label={tr("sky.catalog.needsAttention", "有异常需要处理")}>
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
                    <strong className="hikoo-codex-name">{item.tileTitle}</strong>
                    <span className="hikoo-codex-sub">{item.subtitle}</span>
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

        <footer className="hikoo-catalog-footer">
          <span />
          <div className="hikoo-catalog-utility">
            <span className="hikoo-catalog-daemon">
              <span className="hikoo-catalog-dot" aria-hidden="true" />
              <span>{tr("sky.catalog.daemonRunning", "核心服务运行中")}</span>
            </span>
            <button type="button" className="hikoo-catalog-refresh" onClick={onRefresh}>
              {tr("sky.catalog.refresh", "刷新")}
            </button>
          </div>
          <span />
        </footer>
      </div>
    </div>
  );
}

export function CatalogStatusBar({
  resources,
  lastUpdated,
}: {
  resources: readonly ResourceItem[];
  lastUpdated: Date | null;
}) {
  useUiLocale();
  const count = (kind: ResourceItem["kind"]) => resources.filter((r) => r.kind === kind).length;
  const toolAssets = count("skill") + count("mcp") + count("combination");

  return (
    <StatusBar
      className="hikoo-catalog-statusbar"
      start={
        <>
          <span>{tr("sky.catalog.statusBookmarks", "{count} 枚书签", { count: SHELL_SLOTS.length })}</span>
          <span>{tr("sky.catalog.statusWorkspaces", "{count} 工作区", { count: count("workspace") })}</span>
          <span>{tr("sky.catalog.statusIdentities", "{count} 身份", { count: count("identity") })}</span>
          <span>{tr("sky.catalog.statusGateways", "{count} 网关", { count: count("gateway") })}</span>
          <span>{tr("sky.catalog.statusEngines", "{count} 引擎", { count: count("harness") })}</span>
          <span>{tr("sky.catalog.statusTools", "{count} 工具", { count: toolAssets })}</span>
        </>
      }
      end={<span>{tr("sky.catalog.statusSynced", "开放目录自动同步")}</span>}
      clock={lastUpdated}
      clockLabel={tr("sky.catalog.lastUpdated", "上次更新")}
    />
  );
}
