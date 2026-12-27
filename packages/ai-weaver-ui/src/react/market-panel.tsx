import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { bookmarkMarketClient, bookmarkMarkets, type BookmarkCatalog, type MarketBookmark } from "./market-bookmark.js";
import { MarketCatalogList } from "./market-catalog-list.js";
import { MarketInstallPanel } from "./market-install-panel.js";
import { marketPin, marketTypeName, nextSelectionAfterCatalogRefresh } from "./market-model.js";
import { sameMarketPin, type MarketInstallResult, type MarketPackage, type MarketPin, type MarketTarget } from "./market-preview-model.js";
import type { MarketSecretaryConfirmedChannel } from "./market-uninstall-helpers.js";
import { useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { formatVortexError } from "./errors.js";
import { useHostSurface } from "./paper-tabs.js"; import { usePaperToast } from "./paper-toast.js"; import { pickReadableLabel } from "./readable-label.js";

interface Props {
  bookmark: MarketBookmark;
  active: boolean;
  onInstalled: (result: Extract<MarketInstallResult, { ok: true }>) => void | Promise<void>;
  onViewLocal?: (target: MarketTarget, pkg?: MarketPackage) => void;
  onUninstallLocal?: (
    target: MarketTarget,
    options?: { removeBrowsers?: boolean; confirmedChannels?: readonly MarketSecretaryConfirmedChannel[] },
  ) => Promise<void>;
  onBack?: () => void;
  backLabel?: string;
  surface?: "embedded" | "standalone";
  onManageInstalledFallback?: (itemId?: string) => void;
  renderPostInstallActions?: (pkg: MarketPackage) => ReactNode;
}

const publishMetaByBookmark: Partial<Record<MarketBookmark, { mode: string; returnPageId: string }>> = {
  skill: { mode: "skill", returnPageId: "plugin-hikoo-hand-of-ai" },
  mcp: { mode: "mcp", returnPageId: "plugin-hikoo-hand-of-ai" },
  gate: { mode: "provider_preset", returnPageId: "plugin-hikoo-gate-of-ai" },
  identity: { mode: "identity", returnPageId: "plugin-hikoo-path-of-ai" },
  templates: { mode: "group_template", returnPageId: "written-templates" },
  secretary: { mode: "secretary_template", returnPageId: "written-secretary" },
};

function revisionModeForTargetKind(kind: string): string | undefined {
  switch (kind) {
    case "skill": return "skillContribution";
    case "mcp": return "mcpRevision";
    case "identity": return "identityRevision";
    case "group-template": return "group_templateRevision";
    case "secretary": return "secretary_templateRevision";
    case "gateway": return "provider_presetRevision";
    default: return undefined;
  }
}

const FOCUS_REFRESH_TTL_MS = 30_000;

function catalogSignature(catalog?: BookmarkCatalog): string {
  if (!catalog) return "";
  const rows = [...catalog.items]
    .map(item => `${item.id}@${item.version}@${item.commit_sha}`)
    .sort();
  return `${catalog.catalog_revision}|${rows.join(",")}`;
}

export function MarketPanel(props: Props) {
  const [visible, setVisible] = useState(true);
  useUiEvent<{ visible?: boolean }>("shell.visibility", payload => {
    if (typeof payload?.visible === "boolean") setVisible(payload.visible);
  });
  return <BookmarkPanel key={props.bookmark} {...props} active={props.active && visible}/>;
}

function BookmarkPanel({ bookmark, active, onInstalled, onViewLocal, onUninstallLocal, onBack, backLabel, surface: surfaceProp, onManageInstalledFallback, renderPostInstallActions }: Props) {
  const bridge = useUiBridge();
  const surface = useHostSurface(surfaceProp);
  const en = useUiLocale().startsWith("en");
  const toast = usePaperToast();
  const client = useMemo(() => bridge && bookmarkMarketClient(bridge, bookmark), [bookmark, bridge]);
  const [catalog, setCatalog] = useState<BookmarkCatalog>();
  const [selection, setSelection] = useState<MarketPin>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const catalogRef = useRef<BookmarkCatalog | undefined>(undefined);
  const loadingRef = useRef(false);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const followLatestRef = useRef(false);
  const lastRefreshAtRef = useRef(0);
  const manualRefreshRef = useRef(false);
  busyRef.current = busy;
  const scope = bookmarkMarkets[bookmark];
  const applyCatalog = useCallback((next: BookmarkCatalog, allowAdvanceLatest: boolean) => {
    const previousCatalog = catalogRef.current;
    catalogRef.current = next;
    setCatalog(next);
    setSelection(previous => {
      if (!previous) return undefined;
      if (busyRef.current) return previous;
      if (allowAdvanceLatest && !dirtyRef.current) {
        return nextSelectionAfterCatalogRefresh(previous, previousCatalog, next, followLatestRef.current);
      }
      if (next.items.some(item => sameMarketPin(marketPin(item), previous)) ||
        next.releases.some(release => sameMarketPin(marketPin(release), previous))) {
        return previous;
      }
      return undefined;
    });
  }, []);
  useEffect(() => {
    if (!active || !client) return;
    let live = true;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(async () => {
      const isManual = manualRefreshRef.current;
      manualRefreshRef.current = false;
      const beforeSig = catalogSignature(catalogRef.current);
      try {
        const next = await client.list(isManual);
        if (!live) return;
        lastRefreshAtRef.current = Date.now();
        applyCatalog(next, true);
        if (isManual) {
          const afterSig = catalogSignature(next);
          const count = next.items.length;
          if (beforeSig && beforeSig === afterSig) {
            toast.push({
              tone: "info",
              title: en ? "Catalog is up to date" : "目录已是最新",
              text: en ? `${count} resources available, no changes.` : `当前共 ${count} 项资源，暂无变更。`,
            });
          } else {
            toast.push({
              tone: "ok",
              title: en ? "Catalog refreshed" : "目录已更新",
              text: en ? `Synced latest catalog (${count} resources).` : `已同步最新目录（共 ${count} 项）。`,
            });
          }
        }
      } catch (err) {
        if (!live) return;
        const message = formatVortexError(err);
        if (isManual && !catalogRef.current) {
          try {
            const cached = await client.list(false);
            if (live && cached) applyCatalog(cached, false);
          } catch {
            // Keep the primary refresh error visible when no local cache is available.
          }
        }
        if (!catalogRef.current) setError(err);
        if (isManual) {
          toast.push({
            tone: catalogRef.current ? "warn" : "error",
            title: en ? "Refresh failed" : "目录刷新失败",
            text: catalogRef.current
              ? (en ? `${message} Showing cached catalog.` : `${message} 当前仍显示本地缓存。`)
              : message,
          });
        }
      } finally {
        if (live) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    }, 0);
    return () => { live = false; loadingRef.current = false; window.clearTimeout(timer); };
  }, [client, active, refresh, applyCatalog]);
  useEffect(() => {
    if (busy || dirty || busyRef.current || dirtyRef.current || !catalog) return;
    setSelection(previous => {
      if (!previous) return undefined;
      const nextPin = nextSelectionAfterCatalogRefresh(previous, catalog, catalog, followLatestRef.current);
      if (!nextPin) return undefined;
      return sameMarketPin(nextPin, previous) ? previous : nextPin;
    });
  }, [busy, dirty, catalog]);
  useEffect(() => {
    if (!active || !client || typeof window === "undefined") return;
    const onFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (loadingRef.current || busyRef.current) return;
      if (Date.now() - lastRefreshAtRef.current < FOCUS_REFRESH_TTL_MS) return;
      setRefresh(n => n + 1);
    };
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onFocus);
    };
  }, [active, client]);
  useUiEvent("shell.plugins.changed", () => {
    if (bookmark === "channel" || bookmark === "harness") setRefresh(n => n + 1);
  });
  const selectKey = selection && JSON.stringify([selection.id, selection.version, selection.commit]);
  const versions = catalog?.releases?.filter(r => r.id === selection?.id) ?? [];
  const selectedRelease = selection && (versions.find(r => sameMarketPin(marketPin(r), selection))
    ?? catalog?.items.find(i => sameMarketPin(marketPin(i), selection)));
  const publishMeta = surface === "standalone" ? undefined : publishMetaByBookmark[bookmark];
  const notifyStandaloneManage = useCallback((itemId?: string, tab: "installed" | "market" = "installed") => {
    if (onManageInstalledFallback) { onManageInstalledFallback(itemId); return; }
    toast.push({
      id: "market-standalone-manage",
      tone: "info",
      text: en
        ? `Standalone window: open Plugins & Market → ${tab === "market" ? "Discover" : "Installed"} in the main Hikoo app to manage plugins.`
        : `当前为独立应用窗口，请在 Hikoo 主应用的「插件与市场 → ${tab === "market" ? "发现" : "已安装"}」中统一管理。`,
    });
  }, [en, onManageInstalledFallback, toast]);
  const openManageInstalled = useCallback((itemId?: string, tab: "installed" | "market" = "installed") => {
    if (!bridge) { notifyStandaloneManage(itemId, tab); return; }
    void bridge.invoke("shell.navigate", { pageId: "market", tab, ...(itemId ? { itemId } : {}) })
      .catch(() => notifyStandaloneManage(itemId, tab));
  }, [bridge, notifyStandaloneManage]);
  const openMarketPublish = (actionMode: string, itemId?: string) => {
    if (!bridge || !publishMeta) return;
    void bridge.invoke("shell.navigate", {
      pageId: "market",
      tab: "publish",
      action: actionMode,
      ...(itemId ? { itemId } : {}),
      returnPageId: publishMeta.returnPageId,
    }).catch(() => undefined);
  };
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
  }, []);
  const handleOpenRow = useCallback((row: BookmarkCatalog["items"][number]) => {
    followLatestRef.current = true;
    setSelection(marketPin(row));
  }, []);
  const handleSelectVersion = useCallback((nextPin: MarketPin) => {
    followLatestRef.current = Boolean(
      catalogRef.current?.items.some(item => sameMarketPin(marketPin(item), nextPin)),
    );
    setSelection(nextPin);
  }, []);
  const handleClearSelection = useCallback(() => {
    followLatestRef.current = false;
    setSelection(undefined);
  }, []);
  const unavailable: unknown = !bridge ? (en ? "Desktop connection unavailable." : "无法连接桌面后台服务。") : (catalog ? null : error);
  return <MarketCatalogList title={onBack ? (en ? scope.en : scope.title) : ""} catalog={catalog} quickField="category"
    loading={loading} busy={busy} error={unavailable} selectionKey={selectKey} selectedId={selection?.id}
    actions={<>
      {onBack && <Button size="small" variant="quiet" data-action="market-back" disabled={busy} onClick={onBack}>{backLabel ?? (en ? "← Back" : "← 返回")}</Button>}
      <Button size="small" variant="quiet" data-action="market-manage-installed" disabled={busy} onClick={() => openManageInstalled()}>
        {en ? "Manage installed ↗" : "管理已安装 ↗"}
      </Button>
      {publishMeta && bridge && (
        <Button size="small" disabled={busy} onClick={() => openMarketPublish(publishMeta.mode)}>
          {en ? "Publish / Update" : "发布 / 更新"}
        </Button>
      )}
    </>}
    onRefresh={() => { manualRefreshRef.current = true; setRefresh(n => n + 1); }} onOpen={handleOpenRow} onClearSelection={handleClearSelection}
    detail={selection && selectedRelease && <MarketInstallPanel key={selectKey} pin={selection} versions={versions}
      expectedDigest={selectedRelease.content_sha256} fallbackName={catalog?.items.find(i => i.id === selection.id)?.name} installer={client} active={active} onSelect={handleSelectVersion}
      onBusy={setBusy} onDirtyChange={handleDirtyChange} onCancel={handleClearSelection}
      onInstalled={async (result) => { await onInstalled(result); setRefresh(n => n + 1); }}
      onViewLocal={onViewLocal}
      onManageInstalled={openManageInstalled}
      onUninstallLocal={onUninstallLocal ? async (target, opts) => { await onUninstallLocal(target, opts); setRefresh(n => n + 1); } : undefined}
      renderInstalledActions={publishMeta && bridge ? ({ target }) => {
        const revMode = revisionModeForTargetKind(target.kind);
        if (!revMode) return null;
        return (
          <Button size="small" variant="quiet" onClick={() => openMarketPublish(revMode, target.id)}>
            {en ? "Update / Contribute" : "提改进 / 发布新版"}
          </Button>
        );
      } : undefined}
      renderResultActions={pkg => {
        if (pkg.id !== selection.id) return null;
        const custom = renderPostInstallActions?.(pkg);
        const hasCustom = Array.isArray(custom) ? custom.some(Boolean) : Boolean(custom);
        if (hasCustom) return custom;
        return onViewLocal ? pkg.targets.map(target => (
          <Button key={target.kind + "/" + target.id} size="small" title={target.id} onClick={() => onViewLocal(target, pkg)}>
            {en ? "View" : "在本机查看"} {pickReadableLabel([pkg.targets.length === 1 ? pkg.name : undefined, marketTypeName(pkg.type, en)], en ? "local resource" : "本机资源")}
          </Button>)) : null;
      }} />} />;
}
