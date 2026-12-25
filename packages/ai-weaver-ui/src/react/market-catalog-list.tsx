import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActionableErrorNotice } from "./actionable-error-notice.js";
import { AvatarBadge, resolveAvatarSrc } from "./avatar-badge.js";
import { useUiLocale, useViewportTier } from "./bridge.js";
import { useCardDensity } from "./card-density.js";
import { Button, EmptyState } from "./controls.js";
import { formatMarketCategoryLabel } from "./dual-tag-fields.js";
import { FilterBar } from "./filter-bar.js";
import { ListDetailLayout, type ListDetailMode } from "./layout.js";
import { TagBookmarkBar, buildTagBookmarkOptions } from "./tag-bookmark-bar.js";
import { WorkbenchList, type WorkbenchCardProps } from "./workbench-list.js";
import { EMPTY_FILTER_STATE, hasActiveFilters, type FilterState } from "./workbench-model.js";
import {
  MARKET_BOOKMARKS_EVENT,
  filterMarketItemsByBookmarks,
  readMarketBookmarks,
  saveMarketItemBookmarks,
  type MarketBookmarkMap,
} from "./market-bookmarks.js";
import {
  filterMarketItems, formatGroupTemplateModelSummary, formatMarketTagLabel, marketFilters, marketTypeName,
  pruneStaleMarketFilter, reconcileMarketFilter, type MarketCatalogRow, type MarketRows,
} from "./market-model.js";
import { MarketReleaseNotice } from "./market-release-notice.js";

function RefreshCatalogIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg className={spinning ? "sp-market-refresh-icon sp-market-refresh-icon--spin" : "sp-market-refresh-icon"} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" /><path d="M17.3 2.9v3.8h-3.8" />
    </svg>
  );
}

function renderDefaultCardComposition(item: MarketCatalogRow, en: boolean): ReactNode {
  const p = item.card_profile;
  if (item.type === "secretary_template" && p && (p.soul_title || p.soul_summary || p.guidelines?.length)) {
    return (
      <div className="market-card-soul" aria-label={en ? "Secretary persona summary" : "秘书人格摘要"}>
        {p.soul_title && <strong className="market-card-soul-title">{p.soul_title}</strong>}
        {p.soul_summary && <p className="market-card-soul-persona">{p.soul_summary}</p>}
        {p.guidelines && p.guidelines.length > 0 && (
          <div className="market-card-soul-tags">
            {p.guidelines.slice(0, 3).map((g, idx) => <span key={idx} className="market-card-soul-tag" title={g}>{g}</span>)}
          </div>
        )}
      </div>
    );
  }
  if (item.type !== "group_template" || !p) return null;
  const modelSummary = formatGroupTemplateModelSummary(p.model_summary, en);
  const line = [
    typeof p.member_count === "number" && p.member_count > 0 ? (en ? `${p.member_count} roles` : `${p.member_count} 个岗位`) : undefined,
    modelSummary,
    !modelSummary && p.patrol_enabled ? (en ? "Scheduled patrol" : "定时巡检") : undefined,
  ].filter(Boolean).join(" · ");
  if (!line) return null;
  const groupAvatar = p.avatar && resolveAvatarSrc(p.avatar) ? p.avatar : undefined;
  const text = <p className="market-card-composition" title={line}>{line}</p>;
  return groupAvatar ? <div className="market-group-avatar-row"><AvatarBadge src={groupAvatar} name={item.name} size="s" tone="gold" />{text}</div> : text;
}

interface Props<T extends MarketCatalogRow> {
  title: string;
  catalog?: MarketRows<T>;
  loading: boolean;
  error?: unknown;
  quickField?: string;
  selectionKey?: string | number;
  selectedId?: string;
  busy?: boolean;
  onRefresh: () => void;
  onOpen: (row: T) => void;
  onClearSelection?: () => void;
  actions?: ReactNode;
  detail?: ReactNode;
  showCompactSummary?: boolean;
  cardComposition?: (row: T, en: boolean) => ReactNode;
}

/** Shared catalog presentation. Each host supplies only the directory it can browse. */
export function MarketCatalogList<T extends MarketCatalogRow>({
  title, catalog, loading, error, quickField, selectionKey, selectedId, busy, onRefresh, onOpen, onClearSelection, actions, detail,
  showCompactSummary, cardComposition,
}: Props<T>) {
  const en = useUiLocale().startsWith("en");
  const tier = useViewportTier();
  const [filter, setFilter] = useState(EMPTY_FILTER_STATE);
  const [bookmarks, setBookmarks] = useState<MarketBookmarkMap>(() => readMarketBookmarks());
  const [activeBookmarkTags, setActiveBookmarkTags] = useState<string[]>([]);
  const [view, setView] = useState<ListDetailMode>("split");
  const selected = selectionKey !== undefined;
  const mode = selected ? view : "list";
  const { density, setDensity } = useCardDensity(tier === "mobile" ? selected ? "detail" : "list" : mode);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setBookmarks(readMarketBookmarks());
    window.addEventListener("storage", sync);
    window.addEventListener(MARKET_BOOKMARKS_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(MARKET_BOOKMARKS_EVENT, sync);
    };
  }, []);

  const bookmarkTags = useMemo(
    () => buildTagBookmarkOptions(catalog?.items ?? [], (item) => bookmarks[item.id] ?? []),
    [bookmarks, catalog?.items],
  );

  const selectedRow = useMemo(
    () => (selectedId && catalog ? catalog.items.find((item) => item.id === selectedId) ?? null : null),
    [catalog, selectedId],
  );

  const handleSaveSelectedBookmarks = useCallback(
    (nextTags: string[]) => {
      if (!selectedRow) return;
      const updated = saveMarketItemBookmarks(selectedRow.id, nextTags);
      setBookmarks(updated);
    },
    [selectedRow],
  );

  const currentBookmarkTarget = useMemo(() => {
    if (!selectedRow) return null;
    return {
      name: selectedRow.name,
      tags: bookmarks[selectedRow.id] ?? [],
      onSave: handleSaveSelectedBookmarks,
    };
  }, [bookmarks, handleSaveSelectedBookmarks, selectedRow]);

  const bookmarkScopedItems = useMemo(
    () => (catalog ? filterMarketItemsByBookmarks(catalog.items, bookmarks, activeBookmarkTags) : []),
    [activeBookmarkTags, bookmarks, catalog],
  );
  const items = useMemo(() => filterMarketItems(bookmarkScopedItems, filter), [bookmarkScopedItems, filter]);
  const filterFields = useMemo(() => {
    if (!catalog) return [];
    const scopedCatalog: MarketRows<T> = { ...catalog, items: bookmarkScopedItems };
    return marketFilters(scopedCatalog, activeBookmarkTags.length === 0 && quickField === "type" ? "type" : "", en, filter);
  }, [activeBookmarkTags.length, bookmarkScopedItems, catalog, en, filter, quickField]);
  const baseTypeOptions = useMemo(() => (catalog ? marketFilters({ ...catalog, items: bookmarkScopedItems }, "", en).find(f => f.id === "type")?.options ?? [] : []), [bookmarkScopedItems, catalog, en]);
  const toolbarFields = useMemo(() => filterFields.map(f => (f.id === "type" ? { ...f, hidden: true } : f)), [filterFields]);
  const activeTypes = filter.values.type ?? [];
  const handleOpen = useCallback((item: T) => {
    if (!busy) {
      setView("split");
      onOpen(item);
    }
  }, [busy, onOpen]);
  /** Stable while only the selection changes, so the list keeps its drawn cards. */
  const card = useCallback((item: T): WorkbenchCardProps => {
    const avatarSrc = item.card_profile?.avatar && resolveAvatarSrc(item.card_profile.avatar) ? item.card_profile.avatar : undefined;
    const leading = item.type === "secretary_template" || item.type === "identity_template"
      ? <AvatarBadge src={avatarSrc} name={item.name} tone={item.type === "secretary_template" ? "gold" : "seal"} />
      : undefined;
    const cardTags = [
      ...(bookmarks[item.id] ?? []),
      ...(item.categories ?? []).map(formatMarketCategoryLabel),
      ...(item.tags ?? []).map(t => formatMarketTagLabel(t, en)),
    ];
    return {
      title: item.name,
      leading,
      status: item.local_status === "updatable" ? { tone: "waiting", label: en ? "Update available" : "可更新" }
        : item.local_status === "installed" ? { tone: "ok", label: item.local_copies && item.local_copies > 1 ? (en ? `Installed (${item.local_copies})` : `已安装 (${item.local_copies})`) : (en ? "Installed" : "已安装") } : undefined,
      meta: <>{marketTypeName(item.type, en)} · v{item.version}
        {item.revocation && <span className="market-card-notice" data-severity={item.revocation.severity}>
          <MarketReleaseNotice {...item.revocation} en={en}/>
        </span>}</>,
      summary: item.summary,
      showCompactSummary,
      composition: cardComposition?.(item, en) ?? renderDefaultCardComposition(item, en),
      tags: [...new Set(cardTags)].filter(Boolean),
      badge: item.source === "official" ? (en ? "Official" : "官方") : (en ? "Community" : "社区"),
      metrics: [{ label: en ? "Maintainer" : "维护者", value: item.owner_github || item.source }],
      footer: (
        <Button size="small" variant="quiet" data-action="market-preview" disabled={busy} onClick={() => handleOpen(item)}>
          {en ? "Preview" : "预览详情"}
        </Button>
      ),
    };
  }, [bookmarks, busy, cardComposition, en, handleOpen, showCompactSummary]);
  const clearFilters = useCallback(() => {
    setFilter(EMPTY_FILTER_STATE);
    setActiveBookmarkTags([]);
  }, []);
  const handleFilterChange = useCallback(
    (next: FilterState) => { setFilter((prev) => reconcileMarketFilter(bookmarkScopedItems, prev, next)); },
    [bookmarkScopedItems],
  );
  const selectType = useCallback((value?: string) => {
    const next = !value || (activeTypes.length === 1 && activeTypes[0] === value) ? [] : [value];
    handleFilterChange({ ...filter, values: { ...filter.values, type: next } });
  }, [activeTypes, filter, handleFilterChange]);
  useEffect(() => {
    if (!catalog || activeBookmarkTags.length === 0) return;
    const available = new Set(bookmarkTags.map((entry) => entry.tag));
    const next = activeBookmarkTags.filter((tag) => available.has(tag));
    if (next.length !== activeBookmarkTags.length) {
      setActiveBookmarkTags(next);
    }
  }, [activeBookmarkTags, bookmarkTags, catalog]);
  useEffect(() => {
    if (!catalog) return;
    setFilter((prev) => pruneStaleMarketFilter(bookmarkScopedItems, prev));
  }, [bookmarkScopedItems, catalog]);
  const filtering = hasActiveFilters(filter) || activeBookmarkTags.length > 0;
  const selectedExistsInCatalog = Boolean(
    selectedId && (
      catalog?.items.some((item) => item.id === selectedId) ||
      catalog?.releases?.some((release) => release.id === selectedId)
    ),
  );
  const selectedMissingFromCatalog = Boolean(
    detail && selectedId && catalog && !loading && !selectedExistsInCatalog,
  );
  const selectedHiddenByFilter = Boolean(
    detail && selectedId && filtering && selectedExistsInCatalog &&
      !items.some((item) => item.id === selectedId),
  );
  useEffect(() => { if (selectionKey !== undefined) setView("split"); }, [selectionKey]);
  const hasError = error != null && error !== "";
  const emptyTitle = loading ? (en ? "Loading the Market of AI catalog…" : "正在获取市场目录…")
    : hasError ? (en ? "Catalog unavailable" : "目录暂不可用")
    : filtering ? (en ? "No matching resources" : "没有匹配的资源") : (en ? "No published resources" : "暂无已发布的资源");
  return <div className="paper-scroll-body sp-market-market"><div className="sp-instrument">
    <TagBookmarkBar
      tags={bookmarkTags}
      totalCount={catalog?.items.length}
      activeTags={activeBookmarkTags}
      onChangeActiveTags={(next) => {
        setActiveBookmarkTags(next);
        setFilter((prev) => ({ ...EMPTY_FILTER_STATE, query: prev.query }));
      }}
      currentItem={currentBookmarkTarget}
    />
    <ListDetailLayout workbench splitShare={tier === "tablet" ? 40 : 34} mode={mode} onModeChange={setView}
      mobileView={selected ? "detail" : "list"} listTitle={title} listLoading={loading && !catalog}
      listCount={catalog && (items.length === catalog.items.length ? items.length : items.length + "/" + catalog.items.length)}
      listHeadingContent={baseTypeOptions.length > 1 ? (
        <div className="sp-market-type-bar" role="group" aria-label={en ? "Resource types" : "资源类型"}>
          <button type="button" className="sp-market-type-pill" aria-pressed={activeTypes.length === 0} onClick={() => selectType()}>
            <span>{en ? "All" : "全部"}</span><span className="sp-market-type-count">{bookmarkScopedItems.length}</span>
          </button>
          {baseTypeOptions.map(opt => (
            <button key={opt.value} type="button" className="sp-market-type-pill" aria-pressed={activeTypes.includes(opt.value)} onClick={() => selectType(opt.value)}>
              <span>{opt.label}</span>{opt.count !== undefined && <span className="sp-market-type-count">{opt.count}</span>}
            </button>
          ))}
        </div>
      ) : undefined}
      listActions={<>
        {actions}
        <Button size="small" className="sp-market-refresh-btn" data-action="refresh-catalog" disabled={busy || loading} data-loading={loading || undefined}
          title={en ? "Fetch latest catalog from market" : "从市场拉取最新目录"} onClick={onRefresh}>
          <RefreshCatalogIcon spinning={loading} />
          <span className="sp-market-refresh-label" data-sizer={en ? "Refresh catalog" : "刷新目录"}>{loading ? (en ? "Refreshing…" : "刷新中…") : (en ? "Refresh catalog" : "刷新目录")}</span>
        </Button>
      </>}
      listToolbar={<FilterBar state={filter} onChange={handleFilterChange} fields={toolbarFields}
        searchPlaceholder={en ? "Search resources, authors or tags…" : "搜索资源、作者或标签…"} resultCount={items.length}
        density={density} onDensityChange={setDensity}/>}
      list={<>
        {hasError && items.length > 0 && <ActionableErrorNotice error={error} onRetry={onRefresh} className="sp-market-error" />}
        <WorkbenchList items={items} getKey={item => item.id} selectedKey={selectedId} density={density}
          ariaLabel={en ? "Market resources" : "市场资源"} onOpen={handleOpen}
          card={card}
          empty={hasError ? <ActionableErrorNotice error={error} onRetry={onRefresh} className="sp-market-error" /> : (
            <EmptyState center title={emptyTitle} actions={filtering ? (
              <Button onClick={clearFilters}>{en ? "Clear filters" : "清除筛选"}</Button>
            ) : undefined} />
          )} />
      </>} detail={detail ? <div className="sp-market-detail-wrap">
        {(selectedMissingFromCatalog || selectedHiddenByFilter) && (
          <div className="sp-market-filter-notice" role="status">
            <span>
              {selectedMissingFromCatalog
                ? (en ? "This item is no longer in the catalog." : "该条目已不在当前目录中")
                : (en ? "Hidden by current filters." : "当前筛选无此条目")}
            </span>
            <span className="sp-market-filter-notice-actions">
              {!selectedMissingFromCatalog && items.length > 0 && (
                <Button size="small" variant="quiet" disabled={busy} onClick={() => onOpen(items[0])}>
                  {en ? "Open first match" : "查看首条结果"}
                </Button>
              )}
              {!selectedMissingFromCatalog && (
                <Button size="small" variant="quiet" disabled={busy} onClick={clearFilters}>
                  {en ? "Clear filters" : "清除筛选"}
                </Button>
              )}
              {onClearSelection && (
                <Button size="small" variant="quiet" disabled={busy} onClick={onClearSelection}>
                  {en ? "Close preview" : "关闭预览"}
                </Button>
              )}
            </span>
          </div>
        )}
        {detail}
      </div> : <EmptyState center title={en ? "Select a resource to preview" : "选择资源以预览安装"}/>} />
  </div></div>;
}
