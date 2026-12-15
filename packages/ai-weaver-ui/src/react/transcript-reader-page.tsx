import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { isBrowser } from "../html.js";
import { tr } from "../i18n.js";
import { ActionMenu, type ActionMenuItem } from "./action-menu.js";
import { useUiLocale } from "./bridge.js";
import { dialogStack } from "./dialog-stack.js";
import { useSurfaceScopeActive } from "./surface-scope.js";
import { TranscriptLayoutToggle } from "./transcript-message.js";

export type TranscriptReaderWidth = "reading" | "full";
export type ReaderEscapeAction = "none" | "close-meta" | "back";

export interface ReaderEscapeCheckInput {
  open: boolean;
  scopeActive: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  dialogStackSize: number;
  overlayCount: number;
  metaOpen: boolean;
}

/** Pure Escape decision helper for `<TranscriptReaderPage />` (layered above dialogs/overlays). */
export function resolveReaderEscapeAction(input: ReaderEscapeCheckInput): ReaderEscapeAction {
  if (
    !input.open ||
    !input.scopeActive ||
    input.defaultPrevented ||
    input.isComposing ||
    input.dialogStackSize > 0 ||
    input.overlayCount > 0
  ) {
    return "none";
  }
  return input.metaOpen ? "close-meta" : "back";
}

export interface TranscriptReaderPageProps {
  open: boolean;
  title: string;
  backLabel?: string;
  onBack: () => void;
  /** Compact metadata capsule text/nodes shown beside the title. */
  metaSummary?: ReactNode;
  /** Collapsible full metadata panel toggled by clicking the metadata capsule (collapsed by default). */
  metaDetails?: ReactNode;
  /** Render `<TranscriptLayoutToggle />` in the top bar (default true). */
  showLayoutToggle?: boolean;
  /** Render the 860px / full-width reading measure switch in the top bar (default true). */
  showWidthToggle?: boolean;
  /** Right-side business action slot (primary actions such as continue / handoff). */
  actions?: ReactNode;
  /** Optional overflow actions rendered inside a never-clipped shared "···" `<ActionMenu>`. */
  moreActions?: readonly ActionMenuItem[];
  /** Optional stable identity key of the currently open session; resets scroll & meta panel when changed. */
  sessionKey?: string;
  className?: string;
  /** Main reading content — mount `<SessionTranscriptView mode="history" />` + loading/empty/error here. */
  children: ReactNode;
}

const WIDTH_STORAGE_KEY = "hikoo.reader.widthMode";

function readStoredWidth(): TranscriptReaderWidth {
  if (!isBrowser()) return "reading";
  try {
    return window.localStorage.getItem(WIDTH_STORAGE_KEY) === "full" ? "full" : "reading";
  } catch {
    return "reading";
  }
}

function writeStoredWidth(mode: TranscriptReaderWidth): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(WIDTH_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted storage errors.
  }
}

const BACK_ICON = (
  <svg className="sp-reader-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M15 6 9 12l6 6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const CHEVRON_ICON = (
  <svg className="sp-reader-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M4.2 6.2 8 10l3.8-3.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
  </svg>
);

const READING_WIDTH_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M5 5v14M19 5v14M8.5 8h7M8.5 12h7M8.5 16h5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

const FULL_WIDTH_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M4 7.5h16M4 12h16M4 16.5h11" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

/**
 * Snapshot & restore `scrollTop` of underlying list/detail containers when an
 * in-surface overlay opens and closes (paired with `inert` + `aria-hidden` so
 * browsers keep native scroll state AND fallback snapshot restores it deterministically).
 */
export function useScrollSnapshot(
  active: boolean,
  getContainers: () => ReadonlyArray<HTMLElement | null>,
): void {
  const getContainersRef = useRef(getContainers);
  getContainersRef.current = getContainers;
  const savedRef = useRef<Array<{ el: HTMLElement; top: number }>>([]);
  const wasActiveRef = useRef(false);

  useLayoutEffect(() => {
    if (active && !wasActiveRef.current) {
      wasActiveRef.current = true;
      savedRef.current = getContainersRef
        .current()
        .filter((el): el is HTMLElement => Boolean(el))
        .map((el) => ({ el, top: el.scrollTop }));
      return;
    }
    if (!active && wasActiveRef.current) {
      wasActiveRef.current = false;
      const snaps = savedRef.current;
      savedRef.current = [];
      for (const { el, top } of snaps) {
        if (el.isConnected && Math.abs(el.scrollTop - top) > 1) {
          el.scrollTop = top;
        }
      }
    }
  }, [active]);
}

/**
 * Pure presentation shell for full-width, single-scroll dedicated transcript reading (#6).
 * Renders inside its owning Tab container (`position: relative; overflow: hidden`)
 * so it stays strictly scoped by `<SurfaceScopeProvider>` and never leaks across tabs.
 */
export function TranscriptReaderPage({
  open,
  title,
  backLabel,
  onBack,
  metaSummary,
  metaDetails,
  showLayoutToggle = true,
  showWidthToggle = true,
  actions,
  moreActions,
  sessionKey,
  className = "",
  children,
}: TranscriptReaderPageProps) {
  useUiLocale();
  const scopeActive = useSurfaceScopeActive();
  const titleId = useId();
  const metaPanelId = useId();

  const [metaOpen, setMetaOpen] = useState(false);
  const [widthMode, setWidthMode] = useState<TranscriptReaderWidth>(readStoredWidth);

  const backBtnRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  // Reset metadata drawer and scroll position whenever opened or switching sessions.
  useEffect(() => {
    if (!open) {
      setMetaOpen(false);
      return;
    }
    setMetaOpen(false);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [open, sessionKey]);

  // Capture trigger focus on enter and restore it without scrolling on exit.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      previousFocusRef.current =
        isBrowser() && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      backBtnRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev?.isConnected) {
        prev.focus({ preventScroll: true });
      }
    }
  }, [open]);

  // Layered Escape handling: never fire when hidden tab or any modal/popover is above us.
  useEffect(() => {
    if (!open || !isBrowser()) return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const action = resolveReaderEscapeAction({
        open,
        scopeActive,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.isComposing,
        dialogStackSize: dialogStack.size(),
        overlayCount: dialogStack.overlayCount(),
        metaOpen,
      });
      if (action === "none") return;
      event.preventDefault();
      if (action === "close-meta") {
        setMetaOpen(false);
      } else {
        onBackRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [metaOpen, open, scopeActive]);

  const selectWidth = useCallback((next: TranscriptReaderWidth) => {
    setWidthMode(next);
    writeStoredWidth(next);
  }, []);

  const handleWidthKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const next: TranscriptReaderWidth = widthMode === "reading" ? "full" : "reading";
      selectWidth(next);
      const group = event.currentTarget.parentElement;
      requestAnimationFrame(() =>
        group?.querySelector<HTMLButtonElement>(`[data-reader-width="${next}"]`)?.focus(),
      );
    },
    [selectWidth, widthMode],
  );

  if (!open) return null;

  const resolvedBackLabel = backLabel ?? tr("shared.reader.back", "返回");
  const hasMetaCapsule = Boolean(metaSummary || metaDetails);

  return (
    <section
      className={`sp-reader-page${className ? ` ${className}` : ""}`}
      role="region"
      aria-labelledby={titleId}
      data-transcript-reader="true"
      data-reader-width-mode={widthMode}
    >
      <header className="sp-reader-bar">
        <div className="sp-reader-lead">
          <button
            ref={backBtnRef}
            type="button"
            className="sp-reader-back"
            data-action="reader-back"
            onClick={onBack}
          >
            {BACK_ICON}
            <span>{resolvedBackLabel}</span>
          </button>
          <span className="sp-reader-sep" aria-hidden="true" />
          <h2 id={titleId} className="sp-reader-title" title={title}>
            {title}
          </h2>
          {hasMetaCapsule &&
            (metaDetails ? (
              <button
                type="button"
                className={`sp-reader-meta-pill is-interactive${metaOpen ? " is-open" : ""}`}
                aria-expanded={metaOpen}
                aria-controls={metaPanelId}
                data-action="reader-meta-toggle"
                onClick={() => setMetaOpen((prev) => !prev)}
              >
                <span className="sp-reader-meta-text">
                  {metaSummary ?? tr("shared.reader.meta", "详情")}
                </span>
                {CHEVRON_ICON}
              </button>
            ) : (
              <span className="sp-reader-meta-pill">
                <span className="sp-reader-meta-text">{metaSummary}</span>
              </span>
            ))}
        </div>

        <div className="sp-reader-tools">
          {actions ? <div className="sp-reader-actions">{actions}</div> : null}
          {showWidthToggle && (
            <div
              className="spt-layout-toggle sp-reader-width-toggle"
              role="radiogroup"
              aria-label={tr("shared.reader.widthLabel", "阅读栏宽")}
            >
              <button
                type="button"
                role="radio"
                data-reader-width="reading"
                className="spt-layout-option"
                aria-checked={widthMode === "reading"}
                aria-label={tr("shared.reader.widthReading", "舒适栏宽")}
                title={tr("shared.reader.widthReading", "舒适栏宽")}
                tabIndex={widthMode === "reading" ? 0 : -1}
                onClick={() => selectWidth("reading")}
                onKeyDown={handleWidthKeyDown}
              >
                {READING_WIDTH_ICON}
              </button>
              <button
                type="button"
                role="radio"
                data-reader-width="full"
                className="spt-layout-option"
                aria-checked={widthMode === "full"}
                aria-label={tr("shared.reader.widthFull", "铺满宽度")}
                title={tr("shared.reader.widthFull", "铺满宽度")}
                tabIndex={widthMode === "full" ? 0 : -1}
                onClick={() => selectWidth("full")}
                onKeyDown={handleWidthKeyDown}
              >
                {FULL_WIDTH_ICON}
              </button>
            </div>
          )}
          {showLayoutToggle && <TranscriptLayoutToggle />}
          {moreActions && moreActions.length > 0 && (
            <ActionMenu
              items={moreActions}
              ariaLabel={tr("shared.action.more", "更多操作")}
            />
          )}
        </div>
      </header>

      {metaDetails && metaOpen && (
        <div
          id={metaPanelId}
          className="sp-reader-meta-drawer"
          data-reader-meta-panel="true"
        >
          <div className="sp-reader-meta-drawer-inner">
            {metaDetails}
          </div>
        </div>
      )}

      <div ref={bodyRef} className="sp-reader-body" data-reader-scroll-body="true">
        <div className={`sp-reader-inner sp-reader-inner--${widthMode}`}>
          {children}
        </div>
      </div>
    </section>
  );
}
