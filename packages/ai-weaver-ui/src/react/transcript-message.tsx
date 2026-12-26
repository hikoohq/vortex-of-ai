import { memo, useEffect, useId, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { TranscriptLayout } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiLocale, useUiPreferences } from "./bridge.js";

export type { TranscriptLayout };
export type TranscriptMode = "chat" | "history";
export type TranscriptMessageRole = "user" | "assistant" | "dispatch" | "system";

export interface TranscriptStreamProps {
  mode?: TranscriptMode;
  layout?: TranscriptLayout;
  id?: string;
  ariaLabel?: string;
  className?: string;
  children: ReactNode;
}

export function TranscriptStream({
  mode = "chat",
  layout,
  id,
  ariaLabel,
  className = "",
  children,
}: TranscriptStreamProps) {
  const { preferences } = useUiPreferences();
  const resolvedLayout: TranscriptLayout =
    layout ?? (preferences.transcriptLayout === "editorial" ? "editorial" : "bubble");
  return (
    <div
      id={id}
      aria-label={ariaLabel}
      className={`spt-root${className ? ` ${className}` : ""}`}
      data-spt-mode={mode === "history" ? "history" : undefined}
      data-spt-layout={resolvedLayout}
    >
      {children}
    </div>
  );
}

const LAYOUT_ORDER: readonly TranscriptLayout[] = ["bubble", "editorial"];

const LAYOUT_ICONS: Record<TranscriptLayout, ReactNode> = {
  bubble: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="4.5" width="12.5" height="6.5" rx="2.5" />
      <rect x="8" y="13" width="12.5" height="6.5" rx="2.5" />
    </svg>
  ),
  editorial: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4.5 6.5h9M4.5 11.5h15M4.5 15.5h15M4.5 19.5h11" />
    </svg>
  ),
};

export interface TranscriptLayoutToggleProps {
  value?: TranscriptLayout;
  onChange?: (layout: TranscriptLayout) => void;
  className?: string;
}

/** Compact two-way 聊天气泡 / AI 对话流 switch bound to global `UiPreferences.transcriptLayout`. */
export function TranscriptLayoutToggle({
  value,
  onChange,
  className = "",
}: TranscriptLayoutToggleProps) {
  useUiLocale();
  const { preferences, setPreferences } = useUiPreferences();
  const active: TranscriptLayout =
    value ?? (preferences.transcriptLayout === "editorial" ? "editorial" : "bubble");

  const select = (next: TranscriptLayout) => {
    if (next === active) return;
    if (onChange) onChange(next);
    else void setPreferences({ transcriptLayout: next });
  };

  const label = (mode: TranscriptLayout) =>
    mode === "bubble"
      ? tr("shared.transcriptLayout.bubble", "气泡模式")
      : tr("shared.transcriptLayout.editorial", "AI 对话流");

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next: TranscriptLayout = active === "bubble" ? "editorial" : "bubble";
    select(next);
    const group = event.currentTarget.parentElement;
    requestAnimationFrame(() =>
      group?.querySelector<HTMLButtonElement>(`[data-layout="${next}"]`)?.focus(),
    );
  };

  return (
    <div
      className={`spt-layout-toggle${className ? ` ${className}` : ""}`}
      role="radiogroup"
      aria-label={tr("shared.transcriptLayout.label", "对话排版")}
    >
      {LAYOUT_ORDER.map((mode) => (
        <button
          key={mode}
          type="button"
          role="radio"
          data-layout={mode}
          className="spt-layout-option"
          aria-checked={active === mode}
          aria-label={label(mode)}
          title={label(mode)}
          tabIndex={active === mode ? 0 : -1}
          onClick={() => select(mode)}
          onKeyDown={onKeyDown}
        >
          {LAYOUT_ICONS[mode]}
        </button>
      ))}
    </div>
  );
}

export interface TranscriptCollapsibleOptions {
  /** Total character length of message text used to decide whether to fold. */
  textLength: number;
  /** Threshold above which content starts folded (defaults to 600). */
  maxChars?: number;
  /** Optional custom expand button label. */
  label?: string;
}

export interface TranscriptQuoteItem {
  messageId: string;
  seq?: number;
  author?: string;
  excerpt: string;
  note?: string;
  prefix?: string;
  suffix?: string;
  whole?: boolean;
}

export interface TranscriptQuoteListProps {
  quotes: readonly TranscriptQuoteItem[];
  onJump?: (quote: TranscriptQuoteItem) => void;
  className?: string;
}

/** Structured multi-quote + optional per-quote annotation cards rendered inside a reply message. */
export const TranscriptQuoteList = memo(function TranscriptQuoteList({
  quotes,
  onJump,
  className = "",
}: TranscriptQuoteListProps) {
  if (!quotes.length) return null;
  return (
    <div className={`spt-quote-list${className ? ` ${className}` : ""}`} role="list" aria-label="引用与批注">
      {quotes.map((quote, idx) => {
        const meta = [quote.author, quote.seq !== undefined ? `#${quote.seq}` : ""].filter(Boolean).join(" ");
        const kindLabel = quote.whole ? "整条" : "摘录";
        const body = (
          <>
            <span className="spt-quote-head">
              {meta && <span className="spt-quote-meta">{meta}</span>}
              <span className="spt-quote-kind">{kindLabel}</span>
            </span>
            <span className="spt-quote-excerpt">{quote.excerpt}</span>
            {quote.note && <span className="spt-quote-note">{quote.note}</span>}
          </>
        );
        const key = `${quote.messageId}:${idx}`;
        if (onJump) {
          return (
            <div key={key} role="listitem">
              <button
                type="button"
                className="spt-quote-card is-clickable"
                title={meta ? `定位到 ${meta}` : "定位到原消息"}
                onClick={() => onJump(quote)}
              >
                {body}
              </button>
            </div>
          );
        }
        return (
          <div key={key} role="listitem" className="spt-quote-card">
            {body}
          </div>
        );
      })}
    </div>
  );
});

export interface TranscriptMessageProps {
  role: TranscriptMessageRole;
  day?: string;
  avatar?: ReactNode;
  author?: ReactNode;
  meta?: ReactNode;
  showByline?: boolean;
  continued?: boolean;
  highlighted?: boolean;
  /** Transient jump-target flash state (1.6s pulse / calm gold ring under reduced-motion). */
  quoteFlashed?: boolean;
  live?: boolean;
  dataMsgId?: string;
  className?: string;
  bylineClassName?: string;
  bubbleClassName?: string;
  collapsible?: TranscriptCollapsibleOptions;
  /** Hover / focus-within / open-popover message action bar slot (zero layout shift). */
  actions?: ReactNode;
  /** Keeps the actions slot pinned visible while a child popover/menu is open. */
  actionsOpen?: boolean;
  beforeBody?: ReactNode;
  /** A function gets whether the whole content shows, so that a folded message can render just a preview. */
  children: ReactNode | ((expanded: boolean) => ReactNode);
  afterBody?: ReactNode;
  aside?: ReactNode;
  footer?: ReactNode;
}

function roleClassName(role: TranscriptMessageRole): string {
  if (role === "user") return "is-user";
  if (role === "assistant") return "is-assistant";
  if (role === "dispatch") return "is-dispatch";
  return "is-unknown";
}

let activeTouchActionsKey: string | null = null;
const touchActionsListeners = new Set<() => void>();
let touchOutsideBound = false;

function notifyTouchActions() {
  for (const listener of touchActionsListeners) listener();
}

function handleTouchOutsidePointerDown(ev: Event) {
  if (!activeTouchActionsKey) return;
  const target = ev.target as { closest?: (sel: string) => unknown } | null;
  if (target?.closest?.('[data-actions-open="true"]')) return;
  activeTouchActionsKey = null;
  notifyTouchActions();
}

function setActiveTouchActionsKey(next: string | null) {
  if (activeTouchActionsKey === next) return;
  activeTouchActionsKey = next;
  if (typeof document !== "undefined") {
    if (next && !touchOutsideBound) {
      document.addEventListener("pointerdown", handleTouchOutsidePointerDown, true);
      touchOutsideBound = true;
    } else if (!next && touchOutsideBound) {
      document.removeEventListener("pointerdown", handleTouchOutsidePointerDown, true);
      touchOutsideBound = false;
    }
  }
  notifyTouchActions();
}

function isTouchLikeViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement?.dataset?.spViewport === "mobile") {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(hover: none), (pointer: coarse)").matches;
  }
  return false;
}

const INTERACTIVE_ACTION_TARGET_SEL =
  'a, button, input, textarea, select, summary, label, [role="button"], .spt-actions';

export const TranscriptMessage = memo(function TranscriptMessage({
  role,
  day,
  avatar,
  author,
  meta,
  showByline,
  continued = false,
  highlighted = false,
  quoteFlashed = false,
  live = false,
  dataMsgId,
  className = "",
  bylineClassName = "",
  bubbleClassName = "",
  collapsible,
  actions,
  actionsOpen = false,
  beforeBody,
  children,
  afterBody,
  aside,
  footer,
}: TranscriptMessageProps) {
  const [expanded, setExpanded] = useState(false);
  const touchKey = useId();
  const [touchActionsOpen, setTouchActionsOpen] = useState(false);
  const hasActions = Boolean(actions);

  useEffect(() => {
    if (!hasActions) {
      if (activeTouchActionsKey === touchKey) setActiveTouchActionsKey(null);
      setTouchActionsOpen(false);
      return;
    }
    const sync = () => setTouchActionsOpen(activeTouchActionsKey === touchKey);
    touchActionsListeners.add(sync);
    sync();
    return () => {
      touchActionsListeners.delete(sync);
      if (activeTouchActionsKey === touchKey) setActiveTouchActionsKey(null);
    };
  }, [hasActions, touchKey]);

  const handleBubbleClick = (ev: MouseEvent<HTMLDivElement>) => {
    if (!actions || !isTouchLikeViewport()) return;
    const selectedText = typeof window !== "undefined" ? window.getSelection?.()?.toString().trim() : "";
    if (selectedText) return;
    const target = ev.target as { closest?: (sel: string) => unknown } | null;
    if (target?.closest?.(INTERACTIVE_ACTION_TARGET_SEL)) return;
    setActiveTouchActionsKey(activeTouchActionsKey === touchKey ? null : touchKey);
  };

  const canFold = Boolean(collapsible && collapsible.textLength > (collapsible.maxChars ?? 600));
  const isUser = role === "user";
  const isSystem = role === "system";
  const renderByline = showByline ?? (!isSystem && Boolean(author || meta));
  const renderAvatar = !isUser && !isSystem && Boolean(avatar);
  const content = typeof children === "function" ? children(!canFold || expanded) : children;
  const effectiveActionsOpen = Boolean(actionsOpen || touchActionsOpen);

  const bubble = (
    <div
      className={`spt-bubble${bubbleClassName ? ` ${bubbleClassName}` : ""}`}
      onClick={actions ? handleBubbleClick : undefined}
    >
      {actions && (
        <div className="spt-actions" role="toolbar" aria-label="消息操作">
          {actions}
        </div>
      )}
      {beforeBody}
      {canFold ? (
        <div className="spt-collapsible" data-expanded={expanded ? "true" : "false"}>
          <div
            className="spt-collapsible-body"
            aria-hidden={!expanded || undefined}
            inert={!expanded}
          >
            {content}
          </div>
          <button
            type="button"
            className="spt-collapsible-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "收起内容" : (collapsible?.label ?? "展开全文")}
          </button>
        </div>
      ) : (
        content
      )}
      {afterBody}
    </div>
  );

  return (
    <>
      {day && (
        <div className="spt-day">
          <span className="spt-day-label">{day}</span>
        </div>
      )}
      <article
        data-msg-id={dataMsgId}
        data-spt-role={role}
        data-actions-open={effectiveActionsOpen ? "true" : undefined}
        className={`spt-message ${roleClassName(role)}${continued ? " is-continued" : ""}${highlighted ? " is-reply-highlighted" : ""}${quoteFlashed ? " is-quote-flash" : ""}${live ? " spt-message--live" : ""}${className ? ` ${className}` : ""}`}
      >
        {renderAvatar && avatar}
        <div className="spt-body">
          {renderByline && (
            <div className={`spt-byline${bylineClassName ? ` ${bylineClassName}` : ""}`}>
              {author !== undefined && <span className="spt-author">{author}</span>}
              {meta}
            </div>
          )}
          {aside ? (
            <div className="spt-bubble-row written-bubble-row">
              {bubble}
              {aside}
            </div>
          ) : (
            bubble
          )}
          {footer}
        </div>
      </article>
    </>
  );
});
