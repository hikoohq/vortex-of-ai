import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { useSlidingIndicator } from "./sliding-indicator.js";
import { SurfaceScopeProvider } from "./surface-scope.js";

export {
  deepEqualSlice,
  PageSaveBar,
  reconcilePageDraftCommit,
  reconcilePageDraftSync,
  shouldHandleSaveBarShortcut,
  stepTwoClickConfirm,
  usePageDraftState,
  type CardSaveArmedAction,
  type PageDraftCommitState,
  type PageDraftState,
  type PageDraftSyncInput,
  type PageDraftSyncOutput,
  type PageSaveArmedAction,
  type PageSaveBarDirtySection,
  type PageSaveBarProps,
  type SaveBarShortcutCheckInput,
  type TwoClickStepResult,
  type UsePageDraftStateOptions,
} from "./page-save-bar.js";

export {
  CardSaveBar,
  mergeCardPatch,
  reconcileSectionCardCommit,
  reconcileSectionCardSync,
  useSectionCardState,
  type CardSaveBarProps,
  type SectionCardCommitState,
  type SectionCardState,
  type SectionCardSyncInput,
  type SectionCardSyncOutput,
  type UseSectionCardStateOptions,
} from "./card-save-bar.js";

/** @deprecated Scheduled for removal in Phase 3; cards no longer render save boundary pills. */
export type SaveBoundaryVariant = "dirty" | "instant" | "effect" | "locked";
/** @deprecated Scheduled for removal in Phase 3; cards no longer render save boundary pills. */
export type SaveBoundaryState = "active" | "dirty" | "pending" | "instant" | "locked";
export type ConfigSectionTone = "default" | "highlight" | "danger";

/** @deprecated Scheduled for removal in Phase 3; cards no longer render save boundary pills. */
export interface SaveBoundaryPillProps {
  /** Unified #26 four+one state: active (saved), dirty (save to apply), pending (new draft), instant, locked. */
  state?: SaveBoundaryState;
  /** Legacy prop preserved for backward compatibility when `state` is omitted. */
  variant?: SaveBoundaryVariant;
  /** Optional text override; defaults to C5 bilingual label for `state`. */
  label?: ReactNode;
  /** Shows warm-amber dirty dot; defaults to `true` when `state === "dirty"`. */
  dot?: boolean;
  className?: string;
}

function defaultPillLabel(kind: SaveBoundaryState | SaveBoundaryVariant): string {
  switch (kind) {
    case "active":
      return tr("shared.config.state.active", "生效中");
    case "dirty":
    case "effect":
      return tr("shared.config.state.dirty", "保存后生效");
    case "pending":
      return tr("shared.config.state.pending", "待保存");
    case "instant":
      return tr("shared.config.state.instant", "即时生效");
    case "locked":
      return tr("shared.config.state.locked", "只读");
  }
}

/** @deprecated Scheduled for removal in Phase 3; cards no longer render save boundary pills. */
export function SaveBoundaryPill({ state, variant, label, dot, className = "" }: SaveBoundaryPillProps) {
  useUiLocale();
  const kind: SaveBoundaryState | SaveBoundaryVariant = state ?? variant ?? "active";
  const showDot = dot ?? (state === "dirty");
  const resolvedLabel = label !== undefined ? label : defaultPillLabel(kind);
  return (
    <span className={`spc-pill is-${kind}${className ? ` ${className}` : ""}`} data-boundary-state={kind}>
      {showDot && <span className="spc-dirty-dot" aria-hidden="true" />}
      {resolvedLabel}
    </span>
  );
}

export interface ConfigSectionCardProps {
  title: ReactNode;
  count?: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  actions?: ReactNode;
  dirty?: boolean;
  tone?: ConfigSectionTone;
  footHint?: ReactNode;
  footActions?: ReactNode;
  children: ReactNode;
  className?: string;
  ariaLabel?: string;
}

export function ConfigSectionCard(props: ConfigSectionCardProps) {
  const { title, count, subtitle, badge, actions, dirty, tone = "default", footHint, footActions, children, className, ariaLabel } = props;
  const classes = ["spc-card", dirty && "is-dirty", tone === "highlight" && "is-highlight", tone === "danger" && "is-danger", className]
    .filter(Boolean)
    .join(" ");
  return (
    <section className={classes} aria-label={ariaLabel}>
      <div className="spc-card-head">
        <div className="spc-card-head-main">
          <div className="spc-card-title-row">
            <h3 className="spc-card-title">{title}</h3>
            {count !== undefined && <span className="spc-card-count">{count}</span>}
            {badge}
          </div>
          {subtitle !== undefined && <p className="spc-card-sub">{subtitle}</p>}
        </div>
        {actions !== undefined && <div className="spc-card-head-actions">{actions}</div>}
      </div>
      {children}
      {(footHint !== undefined || footActions !== undefined) && (
        <div className="spc-card-foot">
          {footHint !== undefined && <span className="spc-card-foot-hint">{footHint}</span>}
          {footActions !== undefined && <div className="spc-card-foot-actions">{footActions}</div>}
        </div>
      )}
    </section>
  );
}

export type ConfigSubTabBadgeTone = "default" | "warn" | "error";

export interface ConfigSubTabItem<V extends string = string> {
  id: V;
  label: ReactNode;
  dirty?: boolean;
  disabled?: boolean;
  /** Optional counter or status badge rendered beside the tab label (e.g. diagnostics issue count). */
  badge?: ReactNode;
  badgeTone?: ConfigSubTabBadgeTone;
  /** Hide on-demand tabs cleanly without forcing callers to rebuild static tab tables. */
  hidden?: boolean;
}

export interface ConfigSubTabsProps<V extends string = string> {
  items: readonly ConfigSubTabItem<V>[];
  value: V;
  onChange: (value: V) => void;
  ariaLabel?: string;
  dirtyLabel?: ReactNode;
  idPrefix?: string;
  className?: string;
}

export function resolveVisibleSubTabValue<V extends string>(
  items: readonly Pick<ConfigSubTabItem<V>, "id" | "hidden" | "disabled">[],
  value: V,
): V | undefined {
  const visible = items.filter((item) => !item.hidden);
  if (visible.some((item) => item.id === value && !item.disabled)) return value;
  return (visible.find((item) => !item.disabled) ?? visible[0])?.id;
}

export function ConfigSubTabs<V extends string = string>({
  items, value, onChange, ariaLabel, dirtyLabel, idPrefix, className = "",
}: ConfigSubTabsProps<V>) {
  useUiLocale();
  const listRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef(new Map<V, HTMLButtonElement>());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const visibleItems = items.filter((item) => !item.hidden);
  const effectiveValue = resolveVisibleSubTabValue(items, value);

  useEffect(() => {
    if (effectiveValue !== undefined && effectiveValue !== value) {
      onChangeRef.current(effectiveValue);
    }
  }, [effectiveValue, value]);

  useSlidingIndicator(
    listRef,
    effectiveValue ?? value,
    [visibleItems.map((i) => `${i.id}:${i.dirty ? 1 : 0}:${i.badge != null ? 1 : 0}`).join("|")],
  );
  const focusId = effectiveValue;
  const unsavedLabel = dirtyLabel ?? tr("shared.config.unsaved", "有未保存改动");

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentId: V) => {
    const enabled = visibleItems.filter((item) => !item.disabled);
    const idx = enabled.findIndex((item) => item.id === currentId);
    if (enabled.length < 2 || idx < 0) return;
    const next =
      event.key === "ArrowRight" ? enabled[(idx + 1) % enabled.length]
      : event.key === "ArrowLeft" ? enabled[(idx - 1 + enabled.length) % enabled.length]
      : event.key === "Home" ? enabled[0]
      : event.key === "End" ? enabled[enabled.length - 1]
      : undefined;
    if (!next || next.id === effectiveValue) return;
    event.preventDefault();
    onChange(next.id);
    btnRefs.current.get(next.id)?.focus();
  };

  if (visibleItems.length === 0) return null;

  return (
    <div className={`spc-subtabs-wrap${className ? ` ${className}` : ""}`}>
      <div ref={listRef} className="spc-subtabs" role="tablist" aria-label={ariaLabel}>
        <span className="spc-subtab-ink" aria-hidden="true" />
        {visibleItems.map((item) => {
          const selected = item.id === effectiveValue;
          return (
            <button
              key={item.id}
              ref={(el) => { if (el) btnRefs.current.set(item.id, el); else btnRefs.current.delete(item.id); }}
              id={idPrefix ? `${idPrefix}-tab-${item.id}` : undefined}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={idPrefix ? `${idPrefix}-panel-${item.id}` : undefined}
              tabIndex={item.id === focusId ? 0 : -1}
              disabled={item.disabled}
              data-indicator-key={item.id}
              data-dirty={item.dirty ? "true" : undefined}
              className="spc-subtab"
              onClick={() => { if (!item.disabled && item.id !== effectiveValue) onChange(item.id); }}
              onKeyDown={(event) => onKeyDown(event, item.id)}
            >
              <span>{item.label}</span>
              {item.badge != null && (
                <span
                  className={`spc-subtab-badge${item.badgeTone && item.badgeTone !== "default" ? ` is-${item.badgeTone}` : ""}`}
                >
                  {item.badge}
                </span>
              )}
              {item.dirty && <span className="spc-dirty-dot" aria-hidden="true" />}
              {item.dirty && <span className="sr-only"> ({unsavedLabel})</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface ConfigSubTabPanelProps<V extends string = string> {
  id: V;
  activeValue: V;
  idPrefix?: string;
  /** Keep inactive tab panels mounted with `hidden` so local drafts & scroll positions survive tab switches (default true). */
  keepMounted?: boolean;
  className?: string;
  children: ReactNode;
}

export function ConfigSubTabPanel<V extends string = string>({
  id,
  activeValue,
  idPrefix,
  keepMounted = true,
  className = "",
  children,
}: ConfigSubTabPanelProps<V>) {
  const active = id === activeValue;
  if (!active && !keepMounted) return null;
  return (
    <div
      id={idPrefix ? `${idPrefix}-panel-${id}` : undefined}
      role="tabpanel"
      aria-labelledby={idPrefix ? `${idPrefix}-tab-${id}` : undefined}
      hidden={!active}
      className={`spc-panel${className ? ` ${className}` : ""}`}
    >
      <SurfaceScopeProvider active={active}>{children}</SurfaceScopeProvider>
    </div>
  );
}

export interface CreateGuideBannerProps { children: ReactNode; className?: string; }
export function CreateGuideBanner({ children, className = "" }: CreateGuideBannerProps) {
  return <div className={`spc-guide-banner${className ? ` ${className}` : ""}`}>{children}</div>;
}

export interface LockedPreviewItem { id: string; title: ReactNode; description?: ReactNode; badge?: ReactNode; }
export interface LockedPreviewGridProps { items: readonly LockedPreviewItem[]; lockedLabel?: ReactNode; ariaLabel?: string; className?: string; }

export function LockedPreviewGrid({ items, lockedLabel, ariaLabel, className = "" }: LockedPreviewGridProps) {
  return (
    <section className={`spc-locked-preview${className ? ` ${className}` : ""}`} aria-label={ariaLabel} aria-disabled="true">
      <div className="spc-locked-grid">
        {items.map((item) => (
          <div key={item.id} className="spc-locked-card">
            <div className="spc-locked-card-head">
              <span className="spc-locked-card-title">{item.title}</span>
              {item.badge != null ? <span inert>{item.badge}</span> : lockedLabel !== undefined && <span className="spc-locked-label">{lockedLabel}</span>}
            </div>
            {item.description !== undefined && <p className="spc-locked-card-desc">{item.description}</p>}
          </div>
        ))}
      </div>
    </section>
  );
}
