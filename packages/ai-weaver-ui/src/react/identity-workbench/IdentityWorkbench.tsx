import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CoreIdentityRef, ShellBookmarkPageId } from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { type ActionMenuItem } from "../action-menu.js";
import { useUiBridge, useUiLocale, useViewportTier } from "../bridge.js";
import { Button, ConfirmDialog, EmptyState } from "../controls.js";
import { HarnessCreatePane, HarnessScanPane } from "../harness-detail.js";
import type { HarnessEntry } from "../harness-manager.js";
import {
  IdentityQuickLaunchDialog,
  type IdentityQuickLaunchResult,
} from "../identity-quick-launch-dialog.js";
import { ListDetailLayout, type ListDetailMode } from "../layout.js";
import { usePaperToast } from "../paper-toast.js";
import { EMPTY_FILTER_STATE, type FilterState } from "../workbench-model.js";
import { HarnessBaseDetail, type BaseHarnessSubTab } from "./HarnessBaseDetail.js";
import { HarnessCapabilityMatrix } from "./HarnessCapabilityMatrix.js";
import { IdentityDerivedDetail, type DerivedSubTab } from "./IdentityDerivedDetail.js";
import { resolveRequestedDerivedSubTab } from "./harness-probe-status.js";
import { IdentityTreeSidebar } from "./IdentityTreeSidebar.js";
import {
  SharedCopyIdentityDrawer,
  SharedRemoveIdentityDrawer,
} from "./IdentityWorkbenchDrawers.js";
import {
  formatDesktopLaunchNotice,
  getIdentityParentHarnessId,
  matchHarnessNativeAssets,
  type IdentityCatalogResponse,
  type IdentityLaunchRequest,
  type IdentityWorkbenchItem,
} from "./model.js";
import { useIdentityWorkbenchController } from "./use-identity-workbench.js";

export interface IdentityWorkbenchFocusRequest {
  seq: number;
  ref?: CoreIdentityRef;
  baseSubTab?: BaseHarnessSubTab;
  derivedSubTab?: DerivedSubTab;
  tab?: string;
  scan?: boolean;
  openMarket?: boolean;
  returnPageId?: ShellBookmarkPageId;
}

export interface IdentityWorkbenchProps {
  surface: "embedded" | "standalone";
  active?: boolean;
  initialRef?: CoreIdentityRef | null;
  focusRequest?: IdentityWorkbenchFocusRequest | null;
  onConsumeFocusRequest?: (seq: number) => void;
  refreshKey?: number;
  /** Host-injected in-flight-shared catalog loader; defaults to direct `core.identities.catalog` invoke. */
  loadCatalog?: (opts?: { forceFresh?: boolean }) => Promise<IdentityCatalogResponse>;
  /** Syncs the latest valid catalog back to the host after each effective load. */
  onCatalogLoaded?: (catalog: IdentityCatalogResponse) => void;
  onLaunch?: (request: IdentityLaunchRequest) => void;
  onLaunched?: (result: IdentityQuickLaunchResult) => void;
  onChanged?: (change?: { savedIdentity?: IdentityWorkbenchItem }) => void;
  onUserSelect?: () => void;
  onOpenMarket?: () => void;
  onOpenPublish?: (item: IdentityWorkbenchItem) => void;
  renderIdentityActions?: (item: IdentityWorkbenchItem) => ReactNode;
  getIdentityMoreActions?: (item: IdentityWorkbenchItem) => readonly ActionMenuItem[];
  className?: string;
}

export function IdentityWorkbench({
  surface,
  active = true,
  initialRef,
  focusRequest,
  onConsumeFocusRequest,
  refreshKey = 0,
  loadCatalog,
  onCatalogLoaded,
  onLaunch,
  onLaunched,
  onChanged,
  onUserSelect,
  onOpenMarket,
  onOpenPublish,
  renderIdentityActions,
  getIdentityMoreActions,
  className = "",
}: IdentityWorkbenchProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const tier = useViewportTier();
  const ctrl = useIdentityWorkbenchController({
    active,
    initialRef,
    refreshKey,
    loadCatalog,
    onCatalogLoaded,
    onChanged,
  });

  const handleOpenGateKeygen = useCallback(
    (gatewayId?: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-hikoo-gate-of-ai",
          ...(gatewayId ? { itemId: gatewayId } : {}),
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE }));
  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [requestedBaseSubTab, setRequestedBaseSubTab] = useState<{
    seq: number;
    tab: BaseHarnessSubTab;
  } | null>(null);
  const [requestedDerivedSubTab, setRequestedDerivedSubTab] = useState<{
    seq: number;
    tab: DerivedSubTab;
    identityId: string;
  } | null>(null);
  const [quickLaunchTarget, setQuickLaunchTarget] = useState<IdentityLaunchRequest | null>(null);
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [pendingReturnPageId, setPendingReturnPageId] = useState<ShellBookmarkPageId | null>(null);
  const [scanFocusTargetId, setScanFocusTargetId] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const subTabSeqRef = useRef(0);
  const lastFocusSeqRef = useRef<number | null>(null);
  const onOpenMarketRef = useRef(onOpenMarket);
  onOpenMarketRef.current = onOpenMarket;
  const onConsumeFocusRequestRef = useRef(onConsumeFocusRequest);
  onConsumeFocusRequestRef.current = onConsumeFocusRequest;
  const pendingReturnPageRef = useRef<ShellBookmarkPageId | null>(null);
  pendingReturnPageRef.current = pendingReturnPageId;

  const selectionScrollKey = useMemo(() => {
    const sel = ctrl.selection;
    if (!sel) return "empty";
    if (sel.kind === "derived") return `derived:${sel.identityId}`;
    if (sel.kind === "base") return `base:${sel.harnessId}`;
    if (sel.kind === "create-derived") return `create:${sel.parentHarnessId ?? ""}`;
    return sel.kind;
  }, [ctrl.selection]);

  const prevScrollKeyRef = useRef<string>(selectionScrollKey);
  const prevMobileViewRef = useRef<"list" | "detail">(mobileView);
  const prevFocusSeqForScrollRef = useRef<number | null>(focusRequest?.seq ?? null);
  useEffect(() => {
    const keyChanged = prevScrollKeyRef.current !== selectionScrollKey;
    const revealedOnMobile = prevMobileViewRef.current !== "detail" && mobileView === "detail";
    const focusChanged = focusRequest?.seq !== undefined && focusRequest.seq !== prevFocusSeqForScrollRef.current;
    prevScrollKeyRef.current = selectionScrollKey;
    prevMobileViewRef.current = mobileView;
    if (focusRequest?.seq !== undefined) prevFocusSeqForScrollRef.current = focusRequest.seq;
    if (!keyChanged && !revealedOnMobile && !focusChanged) return;
    const detailPanel = rootRef.current?.querySelector<HTMLElement>(".sld-detail-panel");
    if (!detailPanel) return;
    if (typeof detailPanel.scrollTo === "function") {
      detailPanel.scrollTo({ top: 0, behavior: "auto" });
    }
    detailPanel.scrollTop = 0;
  }, [selectionScrollKey, mobileView, focusRequest?.seq]);

  const effectiveMode: ListDetailMode = tier === "mobile" ? mobileView : mode;

  const revealDetail = useCallback(() => {
    if (tier === "mobile") setMobileView("detail");
    else if (mode === "list") setMode("split");
  }, [mode, tier]);

  const returnToDraft = useCallback(
    (selectedHarnessId?: string) => {
      const target = pendingReturnPageRef.current;
      if (!target || !bridge) return;
      pendingReturnPageRef.current = null;
      setPendingReturnPageId(null);
      void bridge
        .invoke("shell.navigate", {
          pageId: target,
          ...(selectedHarnessId ? { action: "scan-complete", selectedHarnessId } : {}),
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const handleHarnessSaved = useCallback(
    async (saved: HarnessEntry, isEdit: boolean) => {
      await ctrl.onHarnessSaved(saved, isEdit);
      if (saved.available && saved.granted && pendingReturnPageRef.current) {
        returnToDraft(saved.id);
      }
    },
    [ctrl.onHarnessSaved, returnToDraft],
  );

  useEffect(() => {
    if (!focusRequest || focusRequest.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusRequest.seq;
    if (focusRequest.openMarket) {
      onConsumeFocusRequestRef.current?.(focusRequest.seq);
      const openMarket = onOpenMarketRef.current;
      if (openMarket) {
        ctrl.guardNavigation(() => {
          setMatrixOpen(false);
          openMarket();
        });
      }
      return;
    }
    setMatrixOpen(false);
    if (focusRequest.scan) {
      setPendingReturnPageId(focusRequest.returnPageId ?? null);
      ctrl.startScanHarness();
      revealDetail();
      return;
    }
    if (focusRequest.returnPageId) {
      setPendingReturnPageId(focusRequest.returnPageId);
    }
    if (focusRequest.ref?.identity) {
      setFilter((prev) =>
        prev.query.trim() || Object.keys(prev.values).length > 0 ? { ...EMPTY_FILTER_STATE } : prev,
      );
      ctrl.selectDerived(focusRequest.ref.identity);
      revealDetail();
    } else if (focusRequest.ref?.harness) {
      setFilter((prev) =>
        prev.query.trim() || Object.keys(prev.values).length > 0 ? { ...EMPTY_FILTER_STATE } : prev,
      );
      ctrl.selectBase(focusRequest.ref.harness);
      revealDetail();
    }
    if (focusRequest.baseSubTab) {
      setRequestedBaseSubTab({ seq: ++subTabSeqRef.current, tab: focusRequest.baseSubTab });
    }
    const nextDerivedTab = resolveRequestedDerivedSubTab(focusRequest);
    if (nextDerivedTab && focusRequest.ref?.identity) {
      setRequestedDerivedSubTab({
        seq: ++subTabSeqRef.current,
        tab: nextDerivedTab,
        identityId: focusRequest.ref.identity,
      });
    }
  }, [ctrl, focusRequest, revealDetail]);

  const blockedQuickLaunchId =
    ctrl.selection?.kind === "derived" && ctrl.entranceDirty ? ctrl.selection.identityId : null;
  const blockedQuickLaunchIdRef = useRef(blockedQuickLaunchId);
  blockedQuickLaunchIdRef.current = blockedQuickLaunchId;
  const handleTriggerLaunch = useCallback(
    (request: IdentityLaunchRequest) => {
      if (request.ref.identity && request.ref.identity === blockedQuickLaunchIdRef.current) return;
      if (onLaunch) {
        onLaunch(request);
        return;
      }
      setQuickLaunchTarget(request);
    },
    [onLaunch],
  );

  // The tree skips renders while its props stay the same, so typing in the form does not rebuild every row.
  const {
    selectBase,
    selectDerived,
    startCreateDerived,
    startScanHarness,
    startRegisterHarness,
    guardNavigation,
    loadAll,
  } = ctrl;
  const handleTreeSelectBase = useCallback(
    (id: string) => {
      onUserSelect?.();
      selectBase(id);
      revealDetail();
    },
    [onUserSelect, revealDetail, selectBase],
  );
  const handleTreeSelectDerived = useCallback(
    (id: string) => {
      onUserSelect?.();
      selectDerived(id);
      revealDetail();
    },
    [onUserSelect, revealDetail, selectDerived],
  );
  const handleTreeCreateDerived = useCallback(
    (parentId?: string) => {
      onUserSelect?.();
      startCreateDerived(parentId);
      revealDetail();
    },
    [onUserSelect, revealDetail, startCreateDerived],
  );
  const handleTreeScan = useCallback(() => {
    setScanFocusTargetId(null);
    startScanHarness();
    revealDetail();
  }, [revealDetail, startScanHarness]);
  const handleTreeRegister = useCallback(() => {
    startRegisterHarness();
    revealDetail();
  }, [revealDetail, startRegisterHarness]);
  const handleOpenMatrix = useCallback(() => guardNavigation(() => setMatrixOpen(true)), [guardNavigation]);
  const handleOpenMarket = useCallback(() => {
    if (onOpenMarket) guardNavigation(onOpenMarket);
  }, [guardNavigation, onOpenMarket]);
  const handleTreeRefresh = useCallback(() => void loadAll(), [loadAll]);

  const existingIdentityIds = useMemo(() => {
    const set = new Set<string>();
    for (const item of ctrl.identities) {
      if (!item.default && item.ref.identity) set.add(item.ref.identity);
    }
    return set;
  }, [ctrl.identities]);

  const selectedBaseChildren = useMemo(() => {
    if (!ctrl.selectedHarness) return [];
    const baseId = ctrl.selectedHarness.id;
    return ctrl.identities
      .filter((item) => !item.default && getIdentityParentHarnessId(item) === baseId)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }, [ctrl.identities, ctrl.selectedHarness]);

  const detailPane = (() => {
    if (ctrl.selection?.kind === "scan-harness") {
      return (
        <HarnessScanPane
          harnesses={ctrl.harnesses}
          adapters={ctrl.adapters}
          discovered={ctrl.discovered}
          discovering={ctrl.discovering}
          focusTargetId={scanFocusTargetId}
          isMobile={tier === "mobile"}
          onClose={() => {
            setScanFocusTargetId(null);
            if (ctrl.harnesses[0]) ctrl.selectBase(ctrl.harnesses[0].id);
            else ctrl.setSelection(null);
          }}
          onRescan={() => ctrl.runDiscover()}
          onSaved={handleHarnessSaved}
        />
      );
    }

    if (ctrl.selection?.kind === "register-harness") {
      return (
        <HarnessCreatePane
          adapters={ctrl.adapters}
          discovered={ctrl.discovered}
          existingIds={ctrl.harnesses.map((h) => h.id)}
          isMobile={tier === "mobile"}
          labelDraft={ctrl.createHarnessLabelDraft}
          onLabelDraftChange={ctrl.setCreateHarnessLabelDraft}
          onCancel={() => {
            if (ctrl.harnesses[0]) ctrl.selectBase(ctrl.harnesses[0].id);
            else ctrl.setSelection(null);
          }}
          onSaved={handleHarnessSaved}
          onDirtyChange={ctrl.setHarnessPaneDirty}
        />
      );
    }

    if (ctrl.selection?.kind === "base" && ctrl.selectedHarness) {
      return (
        <HarnessBaseDetail
          harness={ctrl.selectedHarness}
          harnessQuota={ctrl.harnessQuotasById.get(ctrl.selectedHarness.id) ?? ctrl.selectedHarness.quota ?? null}
          quotasLoaded={ctrl.quotasLoaded}
          harnessesLoaded={ctrl.harnessesLoaded}
          harnessesLoadError={ctrl.harnessesLoadError}
          adapters={ctrl.adapters}
          harnessCapabilities={ctrl.harnessCapabilities}
          derivedChildren={selectedBaseChildren}
          issues={ctrl.catalogIssues}
          notice={ctrl.notice}
          busyKey={ctrl.busyKey}
          nativeAssets={matchHarnessNativeAssets(ctrl.nativeAssets, ctrl.selectedHarness.id)}
          nativeLoading={ctrl.nativeLoading}
          nativeBusy={ctrl.nativeBusy}
          surface={surface}
          active={active}
          refreshKey={refreshKey}
          isMobile={tier === "mobile"}
          requestedSubTab={requestedBaseSubTab}
          onBack={() => setMobileView("list")}
          onApprove={(entry) => {
            void ctrl.approveHarness(entry).then((confirmed) => {
              if (confirmed && pendingReturnPageRef.current) {
                returnToDraft(entry.id);
              }
            });
          }}
          onSaved={handleHarnessSaved}
          onRequestRemove={(entry) => ctrl.setConfirmRemoveHarness(entry)}
          onSyncNative={(entry) => void ctrl.syncHarnessNativeAssets(entry)}
          onRefreshQuota={(entry) => ctrl.refreshHarnessQuota(entry)}
          onRetryHarnesses={() => void ctrl.loadAll()}
          onRescan={() => {
            void ctrl.loadAll();
            void ctrl.runDiscover();
          }}
          rescanning={ctrl.discovering}
          onOpenGateKeygen={surface === "embedded" ? handleOpenGateKeygen : undefined}
          onAccountsChanged={() => {
            void ctrl.loadAll();
            onChanged?.();
          }}
          onDirtyChange={ctrl.setHarnessPaneDirty}
          onSelectDerived={(id) => {
            ctrl.selectDerived(id);
            revealDetail();
          }}
          onCreateDerived={(parentId) => {
            ctrl.startCreateDerived(parentId);
            revealDetail();
          }}
          onLaunch={handleTriggerLaunch}
          onOpenDesktop={() => void ctrl.openDesktopForRef({ harness: ctrl.selectedHarness!.id })}
          onOpenShellDebug={() => void ctrl.openShellDebugForRef({ harness: ctrl.selectedHarness!.id })}
        />
      );
    }

    if (ctrl.selection?.kind === "create-derived" || (ctrl.selection?.kind === "derived" && ctrl.selectedIdentity)) {
      const selectedId = ctrl.selectedIdentity?.ref.identity;
      return (
        <IdentityDerivedDetail
          creating={ctrl.creatingDerived}
          createSessionKey={ctrl.createSeq}
          selected={ctrl.selectedIdentity}
          draft={ctrl.draft}
          existingIdentityIds={existingIdentityIds}
          basicDirty={ctrl.basicDirty}
          toolsPromptDirty={ctrl.toolsPromptDirty}
          userTagsDirty={ctrl.userTagsDirty}
          draftChangeToken={ctrl.draftChangeToken}
          saving={ctrl.saving}
          busyKey={ctrl.busyKey}
          checkingAccountId={ctrl.checkingAccountId}
          notice={ctrl.notice}
          harnesses={ctrl.harnesses}
          adaptersByTarget={ctrl.adaptersByTarget}
          adapterCapabilities={ctrl.adapterCapabilities}
          harnessCapabilities={ctrl.harnessCapabilities}
          tools={ctrl.tools}
          toolingConfigAvailable={ctrl.toolingConfigAvailable}
          surface={surface}
          active={active}
          refreshKey={refreshKey}
          gateways={ctrl.gateways}
          gatewaysById={ctrl.gatewaysById}
          accounts={ctrl.accounts}
          accountsById={ctrl.accountsById}
          harnessQuotasById={ctrl.harnessQuotasById}
          gatewayQuotasById={ctrl.gatewayQuotasById}
          accountsLoaded={ctrl.accountsLoaded}
          accountsLoadError={ctrl.accountsLoadError}
          quotasLoaded={ctrl.quotasLoaded}
          harnessesLoaded={ctrl.harnessesLoaded}
          allTags={ctrl.allTags}
          isMobile={tier === "mobile"}
          requestedSubTab={requestedDerivedSubTab}
          renderIdentityActions={renderIdentityActions}
          getIdentityMoreActions={getIdentityMoreActions}
          onOpenPublish={onOpenPublish}
          onBack={() => setMobileView("list")}
          onCancelCreate={() => {
            if (ctrl.harnesses[0]) ctrl.selectBase(ctrl.harnesses[0].id);
            else ctrl.setSelection(null);
          }}
          onDraftChange={ctrl.updateDraft}
          onSaveAll={() => ctrl.saveDerivedIdentity()}
          onResetAll={ctrl.resetDerivedIdentity}
          onCreateSave={() => void ctrl.createDerivedIdentity()}
          onJumpBase={(harnessId, subTab) => {
            ctrl.selectBase(harnessId);
            if (subTab) {
              setRequestedBaseSubTab({ seq: ++subTabSeqRef.current, tab: subTab });
            }
          }}
          onRefreshAccountStatus={(accountId, harnessId) => void ctrl.refreshAccountStatus(accountId, harnessId)}
          onRefreshQuotaScope={(scope, scopeId) => ctrl.refreshQuotaScope(scope, scopeId)}
          onRefreshAccountPool={(targetId) => ctrl.refreshAccountPool(targetId)}
          onOpenGateKeygen={surface === "embedded" ? handleOpenGateKeygen : undefined}
          onReloadAccounts={() => void ctrl.loadAll()}
          onRefreshCatalog={() => ctrl.loadAll({ throwOnCatalogError: true })}
          onCopy={(savedIdentity) => {
            const target = savedIdentity ?? ctrl.selectedIdentity;
            if (target) {
              ctrl.setCopyError(null);
              ctrl.setCopyTarget(target);
            }
          }}
          onRemove={() => {
            if (ctrl.selectedIdentity) {
              ctrl.setRemoveError(null);
              ctrl.setRemoveTarget(ctrl.selectedIdentity);
            }
          }}
          onLaunch={handleTriggerLaunch}
          onOpenDesktop={() => {
            if (selectedId) void ctrl.openDesktopForRef({ identity: selectedId });
          }}
          onOpenBrowser={() => {
            if (selectedId) void ctrl.openBrowserForIdentity(selectedId);
          }}
          onOpenShellDebug={() => {
            if (selectedId) void ctrl.openShellDebugForRef({ identity: selectedId });
          }}
        />
      );
    }

    return (
      <div className="sp-harness-detail">
        <div className="sp-harness-empty-detail">
          <EmptyState
            center
            title={tr("shared.identity.emptyDetailTitle", "选择一个基类引擎或派生身份")}
            text={tr(
              "shared.identity.emptyDetailText",
              "基类 Harness 负责本机安装、信任、账号池与原生资产；派生身份在其之上按需覆写账号、网关、模型、提示词与工具组合。",
            )}
            actions={
              <>
                <Button
                  size="small"
                  variant={ctrl.harnesses.length === 0 ? "primary" : "default"}
                  data-action="scan-harness"
                  onClick={() => ctrl.startScanHarness()}
                >
                  {tr("shared.identity.scanNow", "扫描本机引擎")}
                </Button>
                {ctrl.harnesses.length === 0 ? (
                  <Button size="small" data-action="register-harness" onClick={() => ctrl.startRegisterHarness()}>
                    {tr("shared.identity.registerManual", "手动登记")}
                  </Button>
                ) : (
                  <Button size="small" variant="primary" onClick={() => ctrl.startCreateDerived(ctrl.harnesses[0].id)}>
                    {tr("shared.identity.newDerivedBtn", "+ 派生身份")}
                  </Button>
                )}
                {onOpenMarket && ctrl.harnesses.length === 0 && (
                  <Button size="small" variant="quiet" data-action="open-identity-market" onClick={() => ctrl.guardNavigation(onOpenMarket)}>
                    {tr("shared.market.installFromMarket", "从市场安装")}
                  </Button>
                )}
              </>
            }
          />
        </div>
      </div>
    );
  })();

  return (
    <div
      ref={rootRef}
      className={`sp-idw-root${className ? ` ${className}` : ""}`}
      data-identity-workbench=""
      data-surface={surface}
    >
      {pendingReturnPageId && (
        <div className="sp-harness-return-banner" role="status">
          <span className="sp-harness-return-text">
            {tr(
              "shared.harness.scanReturnBanner",
              "完成登记并信任后，会自动回到原来的草稿，并帮你选中这个工具。",
            )}
          </span>
          <Button size="small" variant="quiet" onClick={() => returnToDraft()}>
            {tr("shared.harness.scanReturnBackBtn", "暂不登记，返回原草稿")}
          </Button>
        </div>
      )}
      {matrixOpen ? (
        <HarnessCapabilityMatrix
          adapters={ctrl.adapters}
          harnesses={ctrl.harnesses}
          loading={ctrl.loading}
          onClose={() => setMatrixOpen(false)}
          onSelectHarness={(harnessId) => {
            setMatrixOpen(false);
            ctrl.selectBase(harnessId);
            revealDetail();
          }}
          onScanHarness={(targetId) => {
            setMatrixOpen(false);
            setScanFocusTargetId(targetId ?? null);
            ctrl.startScanHarness();
            revealDetail();
          }}
        />
      ) : (
        <ListDetailLayout
        listTitle={tr("shared.identity.listTitle", "身份与基类引擎")}
        listCount={ctrl.loadedOnce ? ctrl.counts.bases + ctrl.counts.derived : undefined}
        detailLoading={Boolean(!ctrl.selection && (ctrl.loading || !ctrl.loadedOnce))}
        detailLoadingLabel={tr("shared.identity.loadingDetail", "正在载入身份详情…")}
        mode={effectiveMode}
        mobileView={mobileView}
        onModeChange={(next) => {
          if (tier === "mobile") setMobileView(next === "detail" ? "detail" : "list");
          else setMode(next);
        }}
        workbench
        persistKey={`hikoo.identityWorkbench.${surface}`}
        splitShare={34}
        list={
          <IdentityTreeSidebar
            harnesses={ctrl.harnesses}
            identities={ctrl.identities}
            accounts={ctrl.accounts}
            accountsById={ctrl.accountsById}
            gatewaysById={ctrl.gatewaysById}
            adaptersByTarget={ctrl.adaptersByTarget}
            adapterCapabilities={ctrl.adapterCapabilities}
            harnessCapabilities={ctrl.harnessCapabilities}
            harnessQuotasById={ctrl.harnessQuotasById}
            gatewayQuotasById={ctrl.gatewayQuotasById}
            refreshingAllQuotas={ctrl.refreshingAllQuotas}
            canRefreshAllQuotas={ctrl.hasBatchRefreshTargets}
            accountsLoaded={ctrl.accountsLoaded}
            quotasLoaded={ctrl.quotasLoaded}
            harnessesLoaded={ctrl.harnessesLoaded}
            harnessesLoadError={ctrl.harnessesLoadError}
            allTags={ctrl.allTags}
            selection={ctrl.selection}
            focusSeq={focusRequest?.seq}
            blockedQuickLaunchId={blockedQuickLaunchId}
            loading={ctrl.loading}
            loadedOnce={ctrl.loadedOnce}
            hasEmptyDetailActions={Boolean(!ctrl.selection && tier !== "mobile" && effectiveMode !== "list")}
            filter={filter}
            onFilterChange={setFilter}
            onSelectBase={handleTreeSelectBase}
            onSelectDerived={handleTreeSelectDerived}
            onCreateDerived={handleTreeCreateDerived}
            onScanHarness={handleTreeScan}
            onRegisterHarness={handleTreeRegister}
            onOpenMatrix={handleOpenMatrix}
            onOpenMarket={onOpenMarket ? handleOpenMarket : undefined}
            onRefresh={handleTreeRefresh}
            onRefreshAllQuotas={ctrl.refreshAllSupportedQuotas}
            onQuickLaunch={handleTriggerLaunch}
          />
        }
        detail={detailPane}
      />
      )}

      <SharedCopyIdentityDrawer
        target={ctrl.copyTarget}
        existingIds={existingIdentityIds}
        busy={ctrl.copyBusy}
        error={ctrl.copyError}
        onClose={() => {
          ctrl.setCopyTarget(null);
          ctrl.setCopyError(null);
        }}
        onSubmit={(newId, name) => void ctrl.submitCopyIdentity(newId, name)}
      />

      <SharedRemoveIdentityDrawer
        target={ctrl.removeTarget}
        surface={surface}
        busy={ctrl.removeBusy}
        error={ctrl.removeError}
        onClose={() => {
          ctrl.setRemoveTarget(null);
          ctrl.setRemoveError(null);
        }}
        onSubmit={(removeBrowsers) => void ctrl.submitRemoveIdentity(removeBrowsers)}
      />

      <ConfirmDialog
        open={Boolean(ctrl.confirmRemoveHarness)}
        title={
          ctrl.confirmRemoveHarness
            ? tr("shared.harness.removeTitle", "移除基类 Harness「{name}」？", {
                name: ctrl.confirmRemoveHarness.name,
              })
            : undefined
        }
        text={
          ctrl.confirmRemoveHarness
            ? tr(
                "shared.harness.removeConfirmText",
                "仅移除 Hikoo 中的登记记录，不会卸载本机原程序；引用该基类的派生身份将提示基类缺失。",
              )
            : ""
        }
        confirmLabel={tr("shared.action.remove", "移除")}
        danger
        busy={Boolean(ctrl.confirmRemoveHarness && ctrl.busyKey === `remove:${ctrl.confirmRemoveHarness.id}`)}
        onCancel={() => ctrl.setConfirmRemoveHarness(null)}
        onConfirm={() => {
          if (ctrl.confirmRemoveHarness) void ctrl.removeHarness(ctrl.confirmRemoveHarness);
        }}
      />

      <ConfirmDialog
        open={Boolean(ctrl.pendingNav)}
        title={tr("shared.identity.discardTitle", "放弃未保存的改动？")}
        text={tr("shared.identity.discardText", "当前表单存在未保存修改，切换节点将丢失这些改动。")}
        confirmLabel={tr("shared.identity.discardConfirm", "放弃并切换")}
        cancelLabel={tr("shared.identity.discardCancel", "继续编辑")}
        danger
        onCancel={() => ctrl.setPendingNav(null)}
        onConfirm={ctrl.confirmPendingNav}
      />

      <IdentityQuickLaunchDialog
        mode="identity"
        open={Boolean(quickLaunchTarget)}
        identity={quickLaunchTarget?.ref ?? null}
        defaultCwd={quickLaunchTarget?.defaultCwd}
        onClose={() => setQuickLaunchTarget(null)}
        onLaunched={(res) => {
          setQuickLaunchTarget(null);
          if (res.mode === "desktop") {
            const feedback = formatDesktopLaunchNotice(res);
            toast.push({ id: "idw-desktop-launch", tone: feedback.tone, text: feedback.text });
          }
          onLaunched?.(res);
        }}
      />
    </div>
  );
}
