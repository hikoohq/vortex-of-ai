import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { avatarGlyph } from "../avatar.js";
import { isBrowser } from "../html.js";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { DialogNestingContext, useDialogStackEntry } from "./dialog-stack.js";
import { usePresence } from "./presence.js";
import { useSurfacePortalContainer, useSurfaceScopeActive } from "./surface-scope.js";

export type NoticeTone = "info" | "ok" | "warn" | "error";
export type StatusTone = "idle" | "info" | "working" | "waiting" | "ok" | "error";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "default" | "primary" | "quiet" | "danger";
  size?: "default" | "small";
  iconOnly?: boolean;
  block?: boolean;
  busy?: boolean;
}

export function Button({
  variant = "default",
  size = "default",
  iconOnly = false,
  block = false,
  busy = false,
  type = "button",
  disabled,
  className = "",
  children,
  ...rest
}: ButtonProps) {
  const classes = ["sp-button"];
  if (variant === "primary") classes.push("sp-button--primary");
  if (variant === "quiet") classes.push("sp-button--quiet");
  if (variant === "danger") classes.push("sp-button--danger");
  if (size === "small") classes.push("sp-button--small");
  if (iconOnly) classes.push("sp-button--icon");
  if (block) classes.push("sp-button--block");
  if (className) classes.push(className);

  return (
    <button
      {...rest}
      type={type}
      className={classes.join(" ")}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy ? (
        iconOnly ? (
          <span className="sp-button-spinner" aria-hidden="true" />
        ) : (
          <>
            <span className="sp-button-spinner" aria-hidden="true" />
            {children}
          </>
        )
      ) : (
        children
      )}
    </button>
  );
}

function NoticeIcon({ tone }: { tone: NoticeTone }) {
  if (tone === "ok") {
    return (
      <svg className="sp-notice-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" />
        <path d="m8.4 12.3 2.4 2.4 4.8-5" />
      </svg>
    );
  }
  if (tone === "warn") {
    return (
      <svg className="sp-notice-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 4.5 20.2 19H3.8L12 4.5Z" />
        <path d="M12 10v4m0 2.6h.01" />
      </svg>
    );
  }
  if (tone === "error") {
    return (
      <svg className="sp-notice-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" />
        <path d="m9.2 9.2 5.6 5.6m0-5.6-5.6 5.6" />
      </svg>
    );
  }
  return (
    <svg className="sp-notice-icon" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11.2v4.4m0-7.3h.01" />
    </svg>
  );
}

export interface NoticeProps {
  tone?: NoticeTone;
  title?: ReactNode;
  text?: ReactNode;
  actions?: ReactNode;
  quiet?: boolean;
  className?: string;
  children?: ReactNode;
}

export function Notice({
  tone = "info",
  title,
  text,
  actions,
  quiet = false,
  className = "",
  children,
}: NoticeProps) {
  return (
    <div
      className={`sp-notice${quiet ? " sp-notice--quiet" : ""}${className ? ` ${className}` : ""}`}
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
    >
      <NoticeIcon tone={tone} />
      <div className="sp-notice-body">
        {title && <span className="sp-notice-title">{title}</span>}
        {text && <span className="sp-notice-text">{text}</span>}
        {children}
      </div>
      {actions && <div className="sp-notice-actions">{actions}</div>}
    </div>
  );
}

export function StatusBadge({
  tone = "idle",
  plain = false,
  className = "",
  children,
}: {
  tone?: StatusTone;
  plain?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`sp-status${plain ? " sp-status--plain" : ""}${className ? ` ${className}` : ""}`}
      data-tone={tone}
    >
      {children}
    </span>
  );
}

export interface EmptyStateProps {
  title?: string;
  text?: ReactNode;
  actions?: ReactNode;
  /** Convenience primary next-step button label rendered when `onAction` is provided. */
  actionLabel?: string;
  /** Convenience primary next-step click handler paired with `actionLabel`. */
  onAction?: () => void;
  inline?: boolean;
  center?: boolean;
  /** Render a loading skeleton (`role="status" aria-busy="true"`) and hide empty title/text/actions. */
  loading?: boolean;
  /** Optional status caption shown alongside the skeleton while loading. */
  loadingText?: string;
  /** Number of `.sp-skeleton-line` bars to display while loading (default 3, clamped 1..6). */
  skeletonLines?: number;
  className?: string;
}

function skeletonLineVariant(index: number, total: number): string {
  if (index === 0) return " is-title";
  if (total > 1 && index === total - 1) return " is-short";
  return index % 2 === 1 ? " is-mid" : "";
}

export function EmptyState({
  title,
  text,
  actions,
  actionLabel,
  onAction,
  inline = false,
  center = false,
  loading = false,
  loadingText,
  skeletonLines = 3,
  className = "",
}: EmptyStateProps) {
  useUiLocale();
  const classes = ["sp-empty"];
  if (inline) classes.push("sp-empty--inline");
  if (center) classes.push("sp-empty--center");
  if (loading) classes.push("sp-empty--loading");
  if (className) classes.push(className);
  if (loading) {
    const count = Math.max(1, Math.min(6, Math.round(skeletonLines)));
    const resolvedLabel = loadingText ?? tr("shared.feedback.loading", "正在载入");
    return (
      <div
        className={classes.join(" ")}
        role="status"
        aria-busy="true"
        aria-label={resolvedLabel}
        data-loading="true"
      >
        <div className="sp-skeleton" aria-hidden="true">
          {Array.from({ length: count }, (_, idx) => (
            <span
              key={idx}
              className={`sp-skeleton-line${skeletonLineVariant(idx, count)}`}
            />
          ))}
        </div>
        {loadingText && <p className="sp-empty-loading-text">{loadingText}</p>}
      </div>
    );
  }
  const hasQuickAction = Boolean(actionLabel && onAction);
  return (
    <div className={classes.join(" ")}>
      {title && <h2 className="sp-empty-title">{title}</h2>}
      {text && <p className="sp-empty-text">{text}</p>}
      {(actions || hasQuickAction) && (
        <div className="sp-empty-actions">
          {hasQuickAction && (
            <Button size="small" variant="primary" onClick={onAction}>
              {actionLabel}
            </Button>
          )}
          {actions}
        </div>
      )}
    </div>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title?: string;
  text?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Called once after the damped closing transition finishes and the modal unmounts. */
  onExited?: () => void;
}

export function ConfirmDialog({
  open,
  title,
  text,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  confirmDisabled = false,
  onConfirm,
  onCancel,
  onExited,
}: ConfirmDialogProps) {
  useUiLocale();
  const scopeActive = useSurfaceScopeActive();
  const portalContainer = useSurfacePortalContainer();
  const scopedPortal = Boolean(portalContainer);
  const titleId = useId();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const { mounted, state } = usePresence(open, 150, onExited);
  const closing = state === "closing";

  const pickInitialFocus = useCallback((): HTMLElement | null => {
    const dialog = dialogRef.current;
    if (!dialog) return null;
    return dialog.querySelector<HTMLElement>("button:not(:disabled)") ?? dialog;
  }, []);

  const stack = useDialogStackEntry({
    open,
    mounted,
    active: scopeActive,
    layerRef: backdropRef,
    dialogRef,
    busy,
    onRequestClose: onCancel,
    focusTarget: pickInitialFocus,
  });

  useEffect(() => {
    const el = backdropRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el && "inert" in el) {
      el.inert = closing || !scopeActive || !stack.isTop;
    }
  }, [closing, mounted, scopeActive, stack.isTop]);

  if (!mounted) return null;
  const layer = (
    <DialogNestingContext.Provider value={stack.token}>
      <div
        ref={backdropRef}
        className="sp-confirm-backdrop"
        hidden={!scopeActive || undefined}
        data-dialog-stack-layer="true"
        data-scoped-portal={scopedPortal ? "true" : undefined}
        data-scope-active={scopeActive ? "true" : "false"}
        data-stack-depth={stack.depth}
        data-stack-top={scopeActive && stack.isTop ? "true" : "false"}
        data-state={state}
        style={{ zIndex: stack.zIndex }}
        aria-hidden={!scopeActive || closing || !stack.isTop || undefined}
        onClick={(event) => {
          if (event.target === event.currentTarget && open && scopeActive && !busy && stack.isTop) onCancel();
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          className="sp-confirm sp-confirm--modal"
          role="alertdialog"
          aria-modal={!scopeActive || closing || !stack.isTop ? undefined : "true"}
          aria-labelledby={title ? titleId : undefined}
        >
          {title && <p className="sp-confirm-title" id={titleId}>{title}</p>}
          {text && <p className="sp-confirm-text">{text}</p>}
          <div className="sp-confirm-actions">
            <Button size="small" disabled={busy || closing} onClick={() => { if (open) onCancel(); }}>
              {cancelLabel ?? tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              className={danger ? "sp-button--danger" : undefined}
              busy={busy}
              disabled={closing || confirmDisabled}
              onClick={() => { if (open && !confirmDisabled) onConfirm(); }}
            >
              {confirmLabel ?? tr("shared.feedback.confirm", "确定")}
            </Button>
          </div>
        </div>
      </div>
    </DialogNestingContext.Provider>
  );

  const portalHost = portalContainer ?? (isBrowser() && typeof document !== "undefined" ? document.body : null);
  if (portalHost) {
    return createPortal(layer, portalHost);
  }
  return layer;
}

export function Avatar({
  name,
  size = "m",
  tone = "seal",
  status = "",
  image,
  label,
  className = "",
}: {
  name: string;
  size?: "s" | "m" | "l";
  tone?: "seal" | "gold" | "ink";
  status?: StatusTone | "";
  image?: string;
  label?: string;
  className?: string;
}) {
  const glyph = avatarGlyph(name);
  const classes = ["sp-avatar"];
  if (size === "s" || size === "l") classes.push(`sp-avatar--${size}`);
  if (tone === "gold" || tone === "ink") classes.push(`sp-avatar--${tone}`);
  if (glyph.latin) classes.push("is-latin");
  if (className) classes.push(className);
  return (
    <span
      className={classes.join(" ")}
      data-status={status || undefined}
      role={label ? "img" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      {image ? <img src={image} alt="" /> : glyph.text}
    </span>
  );
}

export interface DataTableColumn<T> {
  key: string;
  header: ReactNode;
  className?: string;
  cellClassName?: string;
  render: (row: T) => ReactNode;
}

export interface DataTableProps<T> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T, index: number) => string;
  empty?: ReactNode;
  /** When true and `rows` is empty, renders skeleton rows instead of `empty`. */
  loading?: boolean;
  /** Number of skeleton rows rendered while loading with empty `rows` (default 4, clamped 1..12). */
  loadingRows?: number;
  /** Accessible status label announced while loading. */
  loadingLabel?: string;
  className?: string;
}

const TABLE_SKELETON_WIDTHS = [" is-mid", " is-short", "", " is-mid", " is-short"] as const;

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty,
  loading = false,
  loadingRows = 4,
  loadingLabel,
  className = "resource-table",
}: DataTableProps<T>) {
  useUiLocale();
  if (loading && !rows.length) {
    const count = Math.max(1, Math.min(12, Math.round(loadingRows)));
    const resolvedLabel = loadingLabel ?? tr("shared.feedback.loading", "正在载入");
    return (
      <div
        className="table-wrap"
        role="status"
        aria-busy="true"
        aria-label={resolvedLabel}
        data-loading="true"
      >
        <table className={className} data-loading="true">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.key} scope="col" className={column.className}>
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: count }, (_, rowIdx) => (
              <tr key={`skeleton-${rowIdx}`} className="sp-table-skeleton-row" aria-hidden="true">
                {columns.length > 0 ? (
                  columns.map((column, colIdx) => (
                    <td key={column.key} className={column.cellClassName}>
                      <span
                        className={`sp-skeleton-line sp-table-skeleton-line${TABLE_SKELETON_WIDTHS[(rowIdx + colIdx) % TABLE_SKELETON_WIDTHS.length]}`}
                      />
                    </td>
                  ))
                ) : (
                  <td>
                    <span className="sp-skeleton-line sp-table-skeleton-line is-mid" />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (!rows.length && empty) return <>{empty}</>;
  return (
    <div className="table-wrap" aria-busy={loading || undefined}>
      <table className={className}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={column.className}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={rowKey(row, index)}>
              {columns.map((column) => (
                <td key={column.key} className={column.cellClassName}>
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
