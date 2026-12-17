import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { isBrowser } from "../html.js";
import { tr } from "../i18n.js";
import { roman } from "../page.js";
import { useUiLocale, useViewportTier } from "./bridge.js";
import { AnimatedCollapse, DetailSwap } from "./motion-primitives.js";
import { useSplitResize } from "./split-resize.js";
import { clampSplitShare } from "./workbench-model.js";

export type ListDetailMode = "split" | "list" | "detail";

const ListDetailModeContext = createContext<ListDetailMode | null>(null);

/**
 * The effective view of the nearest `ListDetailLayout` (on phones this is the
 * mobile view), or `null` outside one. `WorkbenchList` and `FilterBar` follow
 * it automatically, so a page only switches the layout mode.
 */
export function useListDetailMode(): ListDetailMode | null {
  return useContext(ListDetailModeContext);
}

const SEARCH_ICON = (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="10.8" cy="10.8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.7" />
    <path d="m15.4 15.4 4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

function readPersistedSplitShare(key?: string): number | null {
  if (!key || !isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null || raw.trim() === "") return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 10 || parsed > 90) return null;
    return Math.round(parsed * 10) / 10;
  } catch {
    return null;
  }
}

function writePersistedSplitShare(key: string | undefined, share: number): void {
  if (!key || !isBrowser()) return;
  try {
    window.localStorage.setItem(key, String(Math.round(share * 10) / 10));
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function clearPersistedSplitShare(key: string | undefined): void {
  if (!key || !isBrowser()) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export interface ListDetailLayoutProps {
  listTitle: string;
  listCount?: string | number;
  listHeadingContent?: ReactNode;
  listHeader?: ReactNode;
  listActions?: ReactNode;
  listColumns?: ReactNode;
  /** 2.0: a full-width toolbar under the header bar, e.g. `<FilterBar>`. */
  listToolbar?: ReactNode;
  listFooter?: ReactNode;
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  list: ReactNode;
  detail: ReactNode;
  /** Optional key for soft 140ms Blur-Fade reveal when the selected detail item changes (A-4). */
  detailSwapKey?: string | number;
  workbench?: boolean;
  /** Initial list share in percent (default 30). Drag the rail to change it. */
  splitShare?: number;
  /** Optional localStorage key to persist this page's dragged/keyboard split share across reloads. */
  persistKey?: string;
  /** 2.0: drag (or arrow keys on) the rail to resize list vs detail. Default true. */
  resizable?: boolean;
  /** Called with the new list share after a drag / key resize (e.g. to persist it). */
  onSplitShareChange?: (share: number) => void;
  /** Releasing the rail this close (px) to an edge snaps to full list / full detail. 0 = off. Default 120. */
  snapDistance?: number;
  minListWidth?: number;
  minDetailWidth?: number;
  /** List pane width (px) below which multi-button list actions wrap onto row 2. Default 360. */
  compactBreakpoint?: number;
  mode?: ListDetailMode;
  onModeChange?: (mode: ListDetailMode) => void;
  mobileView?: "list" | "detail";
  /** When true, renders a loading skeleton in the list body and suppresses initial empty flashes. */
  listLoading?: boolean;
  /** When true, renders a loading skeleton in the detail pane and hides selection empty states. */
  detailLoading?: boolean;
  /** Accessible status label announced while `listLoading` is active. */
  listLoadingLabel?: string;
  /** Accessible status label announced while `detailLoading` is active. */
  detailLoadingLabel?: string;
  className?: string;
}

export function ListDetailLayout({
  listTitle,
  listCount,
  listHeadingContent,
  listHeader,
  listActions,
  listColumns,
  listToolbar,
  listFooter,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  list,
  detail,
  detailSwapKey,
  workbench = true,
  splitShare = 30,
  persistKey,
  resizable = true,
  onSplitShareChange,
  snapDistance = 120,
  minListWidth = 240,
  minDetailWidth = 350,
  compactBreakpoint,
  mode: controlledMode,
  onModeChange,
  mobileView = "list",
  listLoading = false,
  detailLoading = false,
  listLoadingLabel,
  detailLoadingLabel,
  className = "",
}: ListDetailLayoutProps) {
  useUiLocale();
  const tier = useViewportTier();
  const isMobile = tier === "mobile";
  const [internalMode, setInternalMode] = useState<ListDetailMode>("split");
  const searchId = useId();

  const desktopMode = controlledMode ?? internalMode;
  const effectiveMode: ListDetailMode = isMobile ? mobileView : desktopMode;
  const listHidden = effectiveMode === "detail";
  const detailHidden = effectiveMode === "list";

  const setDesktopMode = (next: ListDetailMode) => {
    if (controlledMode === undefined) setInternalMode(next);
    onModeChange?.(next);
  };

  const initialShare = Math.min(90, Math.max(10, splitShare));
  const [share, setShare] = useState(() => readPersistedSplitShare(persistKey) ?? initialShare);
  useEffect(() => {
    setShare(readPersistedSplitShare(persistKey) ?? initialShare);
  }, [persistKey, initialShare]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setContainerWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const railWidth = effectiveMode === "split" ? (railRef.current?.offsetWidth ?? 1) : 0;
  const available = Math.max(0, containerWidth - railWidth);
  const effectiveMinList =
    available > 0 ? Math.min(minListWidth, Math.floor(available * 0.44)) : minListWidth;
  const effectiveMinDetail =
    available > 0 ? Math.min(minDetailWidth, Math.floor(available * 0.56)) : minDetailWidth;
  const effectiveShare =
    !isMobile && effectiveMode === "split" && available > 0
      ? clampSplitShare(share, { available, minList: effectiveMinList, minDetail: effectiveMinDetail })
      : share;
  const listPaneWidth =
    effectiveMode === "split"
      ? (available * effectiveShare) / 100
      : effectiveMode === "list"
        ? containerWidth
        : 0;
  const effectiveCompactBreakpoint = compactBreakpoint ?? 360;
  const listCompact =
    containerWidth > 0 && listPaneWidth > 0 && (listPaneWidth <= effectiveCompactBreakpoint || isMobile);
  const canResize = resizable && !isMobile && effectiveMode === "split";
  const resize = useSplitResize({
    rootRef,
    railRef,
    share: effectiveShare,
    defaultShare: initialShare,
    minList: effectiveMinList,
    minDetail: effectiveMinDetail,
    enabled: canResize,
    snapDistance,
    onSnap: (next) => setDesktopMode(next),
    onCommit: (next) => {
      setShare(next);
      writePersistedSplitShare(persistKey, next);
      onSplitShareChange?.(next);
    },
    onReset: () => {
      clearPersistedSplitShare(persistKey);
      setShare(initialShare);
      onSplitShareChange?.(initialShare);
    },
  });
  const style = {
    "--sld-list-share": `${effectiveShare}fr`,
    "--sld-detail-share": `${100 - effectiveShare}fr`,
  } as CSSProperties;

  return (
    <ListDetailModeContext.Provider value={effectiveMode}>
      <div
        ref={rootRef}
        className={`sld-root${workbench ? " sld-root--workbench" : ""}${className ? ` ${className}` : ""}`}
        data-sld-root=""
        data-sld-mode={effectiveMode}
        data-sld-narrow={isMobile ? "true" : "false"}
        data-sld-list-compact={listCompact ? "true" : undefined}
        data-sld-custom-compact={compactBreakpoint !== undefined ? "true" : undefined}
        style={style}
      >
        <section
          className="sld-list-panel"
          aria-label={listTitle}
          inert={listHidden}
          aria-hidden={listHidden || undefined}
        >
          <div className="sld-list-inner">
            {listHeader}
            <div className="sld-heading">
              {listHeadingContent ?? (
                <>
                  <h2>{listTitle}</h2>
                  {!listLoading && listCount !== undefined && listCount !== "" && (
                    <span className="sld-count" aria-live="polite">{listCount}</span>
                  )}
                </>
              )}
            </div>
            {workbench && listActions && (
              <div className="sld-actions" data-sld-actions="">{listActions}</div>
            )}
            {onSearchChange && (
              <label className="sld-search" htmlFor={searchId}>
                {SEARCH_ICON}
                <input
                  id={searchId}
                  type="search"
                  value={searchValue ?? ""}
                  placeholder={searchPlaceholder ?? tr("shared.select.search", "搜索")}
                  autoComplete="off"
                  onChange={(event) => onSearchChange(event.target.value)}
                />
              </label>
            )}
            {!workbench && listActions}
            {listToolbar && <div className="sld-toolbar">{listToolbar}</div>}
            {listColumns}
            <div
              className="sld-list-body"
              role={listLoading ? undefined : "list"}
              data-loading={listLoading ? "true" : undefined}
            >
              {listLoading ? (
                <div
                  className="sld-loading-pane"
                  role="status"
                  aria-busy="true"
                  aria-label={listLoadingLabel ?? tr("shared.feedback.loading", "正在载入")}
                  data-loading="true"
                >
                  {Array.from({ length: 4 }, (_, idx) => (
                    <div key={idx} className="sld-loading-card" aria-hidden="true">
                      <span className="sp-skeleton-line is-title" />
                      <span className="sp-skeleton-line is-mid" />
                    </div>
                  ))}
                </div>
              ) : (
                list
              )}
            </div>
            {listFooter}
          </div>
        </section>
        <div ref={railRef} className="sld-rail" role="group" aria-label={tr("shared.list.layout", "调整列表与详情布局")}>
          {canResize && (
            <div
              className="sld-resizer"
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label={tr("shared.list.resize", "拖动调整列表宽度")}
              title={tr("shared.list.resizeTip", "拖动调整宽度 · 双击复原")}
              aria-valuenow={Math.round(effectiveShare)}
              aria-valuemin={Math.round(resize.range[0])}
              aria-valuemax={Math.round(resize.range[1])}
              data-dragging={resize.dragging || undefined}
              data-snap-detail={tr("shared.list.snapDetail", "松手 · 详情铺满")}
              data-snap-list={tr("shared.list.snapList", "松手 · 列表铺满")}
              {...resize.separatorProps}
            />
          )}
          <div className="sld-rail-knob">
            <button
              className="sld-rail-button sld-rail-left"
              type="button"
              data-tooltip={
                desktopMode === "list"
                  ? tr("shared.list.restoreSplit", "恢复双栏")
                  : tr("shared.list.expandDetail", "展开详情")
              }
              aria-label={tr("shared.list.expandDetail", "展开详情")}
              onClick={() => setDesktopMode(desktopMode === "list" ? "split" : "detail")}
            >
              <span className="sld-chevron" aria-hidden="true" />
            </button>
            <button
              className="sld-rail-button sld-rail-right"
              type="button"
              data-tooltip={
                desktopMode === "detail"
                  ? tr("shared.list.restoreSplit", "恢复双栏")
                  : tr("shared.list.expandList", "展开列表")
              }
              aria-label={tr("shared.list.expandList", "展开列表")}
              onClick={() => setDesktopMode(desktopMode === "detail" ? "split" : "list")}
            >
              <span className="sld-chevron" aria-hidden="true" />
            </button>
          </div>
        </div>
        <section
          className="sld-detail-panel"
          aria-label={tr("shared.list.details", "详情")}
          aria-live="polite"
          inert={detailHidden}
          aria-hidden={detailHidden || undefined}
        >
          <div className="sld-detail-inner" data-loading={detailLoading ? "true" : undefined}>
            {detailLoading ? (
              <div
                className="sld-detail-skeleton"
                role="status"
                aria-busy="true"
                aria-label={detailLoadingLabel ?? tr("shared.feedback.loading", "正在载入")}
                data-loading="true"
              >
                <div className="sld-detail-skeleton-head" aria-hidden="true">
                  <span className="sp-skeleton-line is-title" />
                  <span className="sp-skeleton-line is-short" />
                </div>
                <div className="sld-detail-skeleton-card" aria-hidden="true">
                  <span className="sp-skeleton-line is-mid" />
                  <span className="sp-skeleton-line" />
                  <span className="sp-skeleton-line is-short" />
                </div>
                <div className="sld-detail-skeleton-card" aria-hidden="true">
                  <span className="sp-skeleton-line is-mid" />
                  <span className="sp-skeleton-line" />
                </div>
              </div>
            ) : detailSwapKey !== undefined ? (
              <DetailSwap swapKey={detailSwapKey}>{detail}</DetailSwap>
            ) : (
              detail
            )}
          </div>
        </section>
      </div>
    </ListDetailModeContext.Provider>
  );
}

export interface DetailBarProps {
  title: ReactNode;
  leading?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** Optional Row 2 metadata strip (status badges, quota alerts, telemetry, inline controls). */
  meta?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  className?: string;
}

export function DetailBar({
  title,
  leading,
  subtitle,
  actions,
  meta,
  onBack,
  backLabel,
  className = "",
}: DetailBarProps) {
  useUiLocale();
  const hasMeta = meta !== undefined && meta !== null && meta !== false;
  const resolvedBackLabel = backLabel ?? tr("shared.list.returnList", "返回列表");
  return (
    <header
      className={`sp-bar${leading || subtitle ? " sp-bar--rich" : ""}${hasMeta ? " sp-bar--has-meta" : ""}${className ? ` ${className}` : ""}`}
    >
      <div className="sp-bar-row">
        <div className="sp-bar-identity">
          {onBack && (
            <button
              type="button"
              className="sp-button sp-button--small sp-button--quiet sp-bar-back"
              aria-label={resolvedBackLabel}
              title={resolvedBackLabel}
              onClick={onBack}
            >
              <span aria-hidden="true">←</span>
              <span className="sp-bar-back-label">{resolvedBackLabel}</span>
            </button>
          )}
          {leading && <span className="sp-bar-leading">{leading}</span>}
          <div className="sp-bar-heading">
            <h2 className="sp-bar-title" title={typeof title === "string" ? title : undefined}>{title}</h2>
            {subtitle && (
              <p className="sp-bar-subtitle" title={typeof subtitle === "string" ? subtitle : undefined}>
                {subtitle}
              </p>
            )}
          </div>
        </div>
        {actions && <div className="sp-bar-actions">{actions}</div>}
      </div>
      {hasMeta && <div className="sp-bar-meta">{meta}</div>}
    </header>
  );
}

export interface PageSectionProps {
  title: string;
  index?: number | string;
  count?: string | number;
  actions?: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  className?: string;
  children: ReactNode;
}

export function PageSection({
  title,
  index,
  count,
  actions,
  collapsible = false,
  defaultOpen = true,
  className = "",
  children,
}: PageSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const indexLabel = typeof index === "number" ? roman(index) : index ?? "";
  const head = (
    <>
      {indexLabel && <span className="sp-index" aria-hidden="true">{indexLabel}</span>}
      <h3 className="sp-group-title">{title}</h3>
      {count !== undefined && count !== "" && <span className="sp-group-count">{count}</span>}
    </>
  );

  if (collapsible) {
    return (
      <section
        className={`sp-group${className ? ` ${className}` : ""}`}
        data-open={isOpen ? "true" : "false"}
      >
        <div className="sp-group-head sp-group-head--collapsible">
          <button
            type="button"
            className="sp-group-toggle"
            aria-expanded={isOpen}
            onClick={() => setIsOpen((v) => !v)}
          >
            {head}
            <svg
              className="sp-fold-chevron"
              data-open={isOpen ? "true" : "false"}
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
          {actions && <div className="sp-group-actions">{actions}</div>}
        </div>
        <AnimatedCollapse open={isOpen}>
          <div className="sp-group-body">{children}</div>
        </AnimatedCollapse>
      </section>
    );
  }

  return (
    <section className={`sp-group${className ? ` ${className}` : ""}`}>
      <div className="sp-group-head">
        {head}
        {actions && <div className="sp-group-actions">{actions}</div>}
      </div>
      <div className="sp-group-body">{children}</div>
    </section>
  );
}

export interface PropListItem {
  label: string;
  labelExtra?: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  mono?: boolean;
}

export function PropList({
  items,
  className = "",
}: {
  items: ReadonlyArray<PropListItem | null | undefined>;
  className?: string;
}) {
  const valid = items.filter((item): item is PropListItem => Boolean(item && item.value != null));
  return (
    <dl className={`sp-props${className ? ` ${className}` : ""}`}>
      {valid.map((item) => (
        <div className="sp-prop" key={item.label}>
          <dt>
            {item.label}
            {item.labelExtra}
          </dt>
          <dd className={item.mono ? "sp-mono" : undefined}>
            {item.value}
            {item.hint && <span className="sp-prop-hint">{item.hint}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function FactList({
  items,
  className = "",
}: {
  items: ReadonlyArray<PropListItem | null | undefined>;
  className?: string;
}) {
  const valid = items.filter((item): item is PropListItem => Boolean(item && item.value != null));
  return (
    <dl className={`sp-facts${className ? ` ${className}` : ""}`}>
      {valid.map((item) => (
        <div className="sp-fact" key={item.label}>
          <dt>{item.label}</dt>
          <dd className={item.mono ? "sp-mono" : undefined}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface StatusBarProps {
  start?: ReactNode;
  end?: ReactNode;
  clock?: Date | string | number | null;
  clockLabel?: string;
  className?: string;
}

export function StatusBar({
  start,
  end,
  clock,
  clockLabel,
  className = "",
}: StatusBarProps) {
  let clockNode: ReactNode = null;
  if (clock != null && clock !== "") {
    const time = new Date(clock);
    if (!Number.isNaN(time.getTime())) {
      const label = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
      clockNode = (
        <time className="sp-statusbar-clock" dateTime={time.toISOString()} title={clockLabel}>
          {label}
        </time>
      );
    }
  }
  return (
    <footer className={`sp-statusbar${className ? ` ${className}` : ""}`}>
      <span className="sp-statusbar-group">{start}</span>
      <span className="sp-statusbar-group">
        {end}
        {clockNode}
      </span>
    </footer>
  );
}
