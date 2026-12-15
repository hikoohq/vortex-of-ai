import { useCallback, useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isBrowser } from "../html.js";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import {
  DIALOG_FOCUSABLE_SELECTOR,
  DialogNestingContext,
  useDialogStackEntry,
} from "./dialog-stack.js";
import { usePresence } from "./presence.js";
import { useSurfacePortalContainer, useSurfaceScopeActive } from "./surface-scope.js";

// 2.0: PaperTabs lives in its own module; re-exported here for 1.0 imports.
export { PaperTabs, useHostSurface, type PaperTabItem, type PaperTabsProps } from "./paper-tabs.js";

export type DialogSize = "sm" | "md" | "lg";

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  /** Called once after the closing transition finishes and the dialog unmounts. */
  onExited?: () => void;
  title?: string;
  eyebrow?: string;
  /** Width tier: sm (440px), md (640px), lg (860px). Defaults to "md" when `form` is true, else "lg". */
  size?: DialogSize;
  /** Legacy prop preserved for backward compatibility (`true` maps to `size="md"` when `size` is omitted). */
  form?: boolean;
  /** Legacy prop preserved for backward compatibility; centered light dialogs are always viewport-fixed overlays. */
  fixed?: boolean;
  /** Close when clicking the backdrop outside the card (default false on legacy Drawer, true on LightDialog). */
  closeOnBackdrop?: boolean;
  /** Prevent Escape and backdrop close while an async action is in progress. */
  busy?: boolean;
  /** Optional fixed footer bar pinned beneath the scrollable body. */
  footer?: ReactNode;
  className?: string;
  children: ReactNode;
}

export type LightDialogProps = DrawerProps;

function DialogSurface({
  open,
  onClose,
  onExited,
  title,
  eyebrow,
  size,
  form = false,
  fixed: _fixed = false,
  closeOnBackdrop = false,
  busy = false,
  footer,
  className = "",
  children,
}: DrawerProps) {
  useUiLocale();
  const scopeActive = useSurfaceScopeActive();
  const portalContainer = useSurfacePortalContainer();
  const scopedPortal = Boolean(portalContainer);
  const titleId = useId();
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const { mounted, state } = usePresence(open, 150, onExited);
  const closing = state === "closing";
  const resolvedSize: DialogSize = size ?? (form ? "md" : "lg");

  const pickInitialFocus = useCallback((): HTMLElement | null => {
    const dialog = dialogRef.current;
    if (!dialog) return null;
    const explicit = dialog.querySelector<HTMLElement>("[data-drawer-autofocus]:not(:disabled)");
    if (explicit) return explicit;
    const bodyFocusable = bodyRef.current?.querySelector<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR);
    if (bodyFocusable) return bodyFocusable;
    return dialog.querySelector<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR) ?? dialog;
  }, []);

  const stack = useDialogStackEntry({
    open,
    mounted,
    active: scopeActive,
    layerRef,
    dialogRef,
    busy,
    onRequestClose: onClose,
    focusTarget: pickInitialFocus,
  });

  useEffect(() => {
    const el = layerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el && "inert" in el) {
      el.inert = closing || !scopeActive || !stack.isTop;
    }
  }, [closing, mounted, scopeActive, stack.isTop]);

  if (!mounted) return null;

  const safeClose = () => {
    if (open && scopeActive && !busy && stack.isTop) onClose();
  };

  const layer = (
    <DialogNestingContext.Provider value={stack.token}>
      <div
        ref={layerRef}
        className="paper-drawer-layer"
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
          if (event.target === event.currentTarget && closeOnBackdrop && open && scopeActive && !busy && stack.isTop) {
            onClose();
          }
        }}
      >
        <div
          ref={dialogRef}
          tabIndex={-1}
          className={`paper-drawer paper-drawer--${resolvedSize}${form ? " paper-drawer--form" : ""}${className ? ` ${className}` : ""}`}
          data-size={resolvedSize}
          role="dialog"
          aria-modal={!scopeActive || closing || !stack.isTop ? undefined : "true"}
          aria-labelledby={title ? titleId : undefined}
          aria-label={title ? undefined : tr("shared.dialog.title", "弹窗")}
        >
          <header className="paper-drawer-head">
            <div className="paper-drawer-title">
              {eyebrow && <p className="paper-drawer-eyebrow">{eyebrow}</p>}
              {title && <h2 id={titleId}>{title}</h2>}
            </div>
            <button
              type="button"
              className="paper-drawer-close"
              disabled={busy || closing}
              aria-label={tr("shared.dialog.close", "关闭弹窗")}
              onClick={safeClose}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m7 7 10 10M17 7 7 17" />
              </svg>
            </button>
          </header>
          <div ref={bodyRef} className="paper-drawer-body">{children}</div>
          {footer !== undefined && footer !== null && (
            <footer className="paper-drawer-foot">{footer}</footer>
          )}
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

/** Legacy Drawer export preserves non-dismissive backdrop clicks (`closeOnBackdrop = false` by default). */
export function Drawer(props: DrawerProps) {
  return <DialogSurface {...props} closeOnBackdrop={props.closeOnBackdrop ?? false} />;
}

/** Centered adaptive light dialog (`closeOnBackdrop = true` by default). */
export function LightDialog(props: LightDialogProps) {
  return <DialogSurface {...props} closeOnBackdrop={props.closeOnBackdrop ?? true} />;
}
