import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import type { StatusTone } from "./controls.js";
import { PaperTooltip } from "./popover.js";
import type { CardDensity } from "./workbench-model.js";

export const CardDensityContext = createContext<CardDensity | undefined>(undefined);

export interface PaperCardMetric {
  label: string;
  value: ReactNode;
}

export interface PaperCardProps {
  title: string;
  /** One line of key facts on the front (type / protocol / count). */
  meta?: ReactNode;
  leading?: ReactNode;
  status?: { tone: StatusTone; label: string; icon?: "dot" | "check" };
  /** Corner badge such as 默认 / 已安装, or compact icon + short label. */
  badge?: ReactNode;
  /** Optional portal-rendered PaperTooltip shown on hover/focus of `badge`. */
  badgeTooltip?: string;
  /** Up to two lines of description, also visible in compact cards when requested. */
  summary?: ReactNode;
  showCompactSummary?: boolean;
  composition?: ReactNode;
  /** Expanded only: category and tag capsules. */
  tags?: readonly string[];
  /** Expanded only: key readings (latency, usage, members, version…). */
  metrics?: readonly PaperCardMetric[];
  /** Expanded only: last update, shown in the footer. */
  updated?: ReactNode;
  /** Footer slot (e.g. market install button or source card front actions). */
  footer?: ReactNode;
  /** Also show footer in compact cards when requested. */
  showCompactFooter?: boolean;
  variant?: "compact" | "expanded";
  selected?: boolean;
  /** Show the dog-ear corner and flippable Hikoo brand back face. Default true. */
  flippable?: boolean;
  flipped?: boolean;
  onFlipChange?: (flipped: boolean) => void;
  onOpen?: () => void;
  className?: string;
  role?: string;
}

const STATUS_CHECK_ICON = (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3.5 8.4 6.6 11.5 12.6 4.8" />
  </svg>
);

const TAG_LIMIT = 4;

export function PaperCard({
  title,
  meta,
  leading,
  status,
  badge,
  badgeTooltip,
  summary,
  showCompactSummary,
  composition,
  tags,
  metrics,
  updated,
  footer,
  showCompactFooter,
  variant = "compact",
  selected = false,
  flippable = true,
  flipped: flippedProp,
  onFlipChange,
  onOpen,
  className = "",
  role = "listitem",
}: PaperCardProps) {
  useUiLocale();
  const [innerFlipped, setInnerFlipped] = useState(false);
  const flipped = flippable ? (flippedProp ?? innerFlipped) : false;
  const cornerRef = useRef<HTMLButtonElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const focusIntent = useRef<"front" | "back" | null>(null);
  const expanded = variant === "expanded";

  const setFlipped = (next: boolean, intent: "front" | "back" | null) => {
    if (!flippable) return;
    focusIntent.current = intent;
    if (flippedProp === undefined) setInnerFlipped(next);
    onFlipChange?.(next);
  };

  useEffect(() => {
    const intent = focusIntent.current;
    focusIntent.current = null;
    if (intent === "back" && flipped) {
      backRef.current?.focus();
    } else if (intent === "front" && !flipped) {
      cornerRef.current?.focus();
    }
  }, [flipped]);

  const onBackKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    setFlipped(false, "front");
  };

  const shownTags = tags?.filter(Boolean) ?? [];

  const onFrontClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!onOpen || flipped) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('button, a, input, select, textarea, label, [role="button"], .paper-card-corner, .paper-card-footer-slot, .paper-card-badge')) {
      return;
    }
    onOpen();
  };

  const classes = ["paper-card"];
  if (className) classes.push(className);

  return (
    <article
      className={classes.join(" ")}
      role={role}
      data-variant={variant}
      data-flipped={flipped || undefined}
      data-selected={selected || undefined}
    >
      <div className="paper-card-inner">
        <div
          className="paper-card-face paper-card-front"
          inert={flipped}
          aria-hidden={flipped || undefined}
          onClick={onOpen ? onFrontClick : undefined}
        >
          <div className="paper-card-head">
            {leading && <span className="paper-card-leading">{leading}</span>}
            <div className="paper-card-heading">
              <button
                type="button"
                className="paper-card-hit"
                aria-current={selected || undefined}
                onClick={onOpen}
                disabled={!onOpen}
              >
                <span className="paper-card-title" title={title}>{title}</span>
              </button>
              {meta && <span className="paper-card-meta">{meta}</span>}
            </div>
            {status && (
              <span
                className="paper-card-status"
                data-tone={status.tone}
                data-icon={status.icon ?? "dot"}
                title={status.label}
              >
                {status.icon === "check" ? (
                  <span className="paper-card-status-check" aria-hidden="true">{STATUS_CHECK_ICON}</span>
                ) : (
                  <span className="paper-card-dot" aria-hidden="true" />
                )}
                <span className="paper-card-status-label">{status.label}</span>
              </span>
            )}
            {badge && (() => {
              const tip = badgeTooltip?.trim() ?? "";
              const isStringBadge = typeof badge === "string";
              const clickable = Boolean(onOpen && (isStringBadge || tip));
              const badgeEl = (
                <span
                  className={`paper-card-badge${isStringBadge || tip ? ` is-titled${clickable ? " is-clickable" : ""}` : ""}`}
                  title={tip ? "" : isStringBadge ? badge : undefined}
                  onClick={clickable ? onOpen : undefined}
                >
                  {isStringBadge ? <span className="paper-card-badge-text">{badge}</span> : badge}
                </span>
              );
              return tip ? (
                <PaperTooltip label={tip} className="paper-card-badge-tip">
                  {badgeEl}
                </PaperTooltip>
              ) : (
                badgeEl
              );
            })()}
          </div>
          {(expanded || showCompactSummary) && summary && <p className="paper-card-summary">{summary}</p>}
          {composition}
          {expanded && shownTags.length > 0 && (
            <ul className="paper-card-tags">
              {shownTags.slice(0, TAG_LIMIT).map((tag) => <li key={tag}>{tag}</li>)}
              {shownTags.length > TAG_LIMIT && (
                <li className="is-more" title={shownTags.slice(TAG_LIMIT).join("、")}>+{shownTags.length - TAG_LIMIT}</li>
              )}
            </ul>
          )}
          {expanded && metrics && metrics.length > 0 && (
            <dl className="paper-card-metrics">
              {metrics.slice(0, 4).map((metric) => (
                <div key={metric.label}>
                  <dt>{metric.label}</dt>
                  <dd>{metric.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {(expanded || showCompactFooter) && (updated || footer) && (
            <div className="paper-card-footer">
              {updated && <span className="paper-card-updated">{updated}</span>}
              {footer && <span className="paper-card-footer-slot">{footer}</span>}
            </div>
          )}
          {flippable && (
            <button
              ref={cornerRef}
              type="button"
              className="paper-card-corner"
              aria-label={tr("shared.card.flip", "翻到背面")}
              title={tr("shared.card.flip", "翻到背面")}
              aria-expanded={flipped}
              onClick={() => setFlipped(true, "back")}
            />
          )}
        </div>
        {flippable && (
          <button
            ref={backRef}
            type="button"
            className="paper-card-face paper-card-back"
            aria-label={tr("shared.card.backAria", "Hikoo 牌背 · 点击返回「{name}」正面", { name: title })}
            title={tr("shared.card.flipBack", "返回正面")}
            inert={!flipped}
            aria-hidden={!flipped || undefined}
            onClick={() => setFlipped(false, "front")}
            onKeyDown={onBackKey}
          >
            <span className="paper-card-brand" aria-hidden="true">
              <span className="paper-card-brand-mark">Hikoo</span>
            </span>
          </button>
        )}
      </div>
    </article>
  );
}

export interface PaperDraftCardProps {
  title: string;
  meta?: ReactNode;
  leading?: ReactNode;
  /** Defaults to "待保存" (or "已保存" when `ghost` is true). */
  badge?: ReactNode;
  /** Optional card density; inside `<WorkbenchList>` compact density is inherited automatically. */
  variant?: "compact" | "expanded";
  exiting?: boolean;
  /** Fixed portal projection mode for Beat 3 FLIP settle animation. */
  ghost?: boolean;
  onClick?: () => void;
  style?: CSSProperties;
  className?: string;
  role?: string;
}

/**
 * Unified unsaved-draft placeholder card (and matching FLIP ghost) sharing the exact
 * `PaperCard` padding, radius, 36px leading avatar, and two-line heading metrics so it
 * aligns pixel-for-pixel inside `<WorkbenchList draft={...} />`.
 */
export function PaperDraftCard({
  title,
  meta,
  leading,
  badge,
  variant,
  exiting = false,
  ghost = false,
  onClick,
  style,
  className = "",
  role = "listitem",
}: PaperDraftCardProps) {
  useUiLocale();
  const contextDensity = useContext(CardDensityContext);
  const resolvedVariant = variant ?? contextDensity;
  const resolvedBadge =
    badge === undefined
      ? ghost
        ? tr("shared.card.saved", "已保存")
        : tr("shared.card.unsaved", "待保存")
      : badge;

  const head = (
    <div className="paper-card-head">
      {leading && <span className="paper-card-leading">{leading}</span>}
      <div className="paper-card-heading">
        {!ghost && onClick ? (
          <button type="button" className="paper-card-hit" aria-current="true" onClick={onClick}>
            <span className="paper-card-title" title={title}>{title}</span>
          </button>
        ) : (
          <span className="paper-card-title" title={title}>{title}</span>
        )}
        {meta && <span className="paper-card-meta">{meta}</span>}
      </div>
      {resolvedBadge && (
        <span
          className={`paper-card-badge${ghost ? " paper-card-badge--settled" : " paper-card-badge--draft"}${typeof resolvedBadge === "string" ? ` is-titled${!ghost && onClick ? " is-clickable" : ""}` : ""}`}
          title={typeof resolvedBadge === "string" ? resolvedBadge : undefined}
          onClick={typeof resolvedBadge === "string" && !ghost && onClick ? onClick : undefined}
        >
          {typeof resolvedBadge === "string" ? (
            <span className="paper-card-badge-text">{resolvedBadge}</span>
          ) : (
            resolvedBadge
          )}
        </span>
      )}
    </div>
  );

  if (ghost) {
    return (
      <div
        className={`paper-draft-ghost${className ? ` ${className}` : ""}`}
        aria-hidden="true"
        data-draft-ghost=""
        data-variant={resolvedVariant}
        style={style}
      >
        {head}
      </div>
    );
  }

  return (
    <article
      className={`paper-card paper-card--draft${className ? ` ${className}` : ""}`}
      role={role}
      aria-current="true"
      data-draft-card=""
      data-variant={resolvedVariant}
      data-exiting={exiting ? "true" : undefined}
      style={style}
    >
      <div className="paper-card-inner">
        <div className="paper-card-face paper-card-front">{head}</div>
      </div>
    </article>
  );
}
