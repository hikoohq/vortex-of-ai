import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { tr } from "../i18n.js";
import { sound, type StudySoundCue } from "../sound.js";
import { motion } from "../theme.js";
import { Button } from "./controls.js";
import { computeToastSaveBarOffset, subscribePageSaveBarLayout } from "./page-save-bar.js";
import { PopoverPortal } from "./popover.js";

export type PaperToastTone = "info" | "ok" | "warn" | "error";

export interface PaperToastAction {
  label: string;
  onClick: () => void;
}

export interface PaperToastInput {
  id?: string;
  tone?: PaperToastTone;
  title?: string;
  text: string;
  action?: PaperToastAction;
  /** Auto-dismiss delay in ms. Default 3600ms; pass `0` to stay until dismissed. */
  durationMs?: number;
  /** Optional restrained study sound cue played when pushed (requires sound preference enabled). */
  sound?: StudySoundCue | false;
}

export interface PaperToastItem extends Omit<PaperToastInput, "id"> {
  id: string;
  closing?: boolean;
}

export interface PaperToastController {
  push(input: PaperToastInput): string;
  dismiss(id: string): void;
  clear(): void;
}

const MAX_VISIBLE_TOASTS = 3;
const DEFAULT_TOAST_DURATION_MS = 3600;
const TOAST_EXIT_MS = 140;

const NOOP_TOAST_CONTROLLER: PaperToastController = Object.freeze({
  push: () => "",
  dismiss: () => undefined,
  clear: () => undefined,
});

const PaperToastContext = createContext<PaperToastController>(NOOP_TOAST_CONTROLLER);

/** Returns the nearest PaperToast controller, or a safe no-op when no provider is mounted (A-5). */
export function usePaperToast(): PaperToastController {
  return useContext(PaperToastContext);
}

export function PaperToastViewport({
  items,
  onDismiss,
  onPauseChange,
}: {
  items: readonly PaperToastItem[];
  onDismiss: (id: string) => void;
  onPauseChange?: (id: string, paused: boolean) => void;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const actedRef = useRef(new WeakSet<PaperToastItem>());
  const pauseReasonsRef = useRef(
    new Map<string, { hover: boolean; focus: boolean; paused: boolean }>(),
  );
  const hasItems = items.length > 0;

  useLayoutEffect(() => {
    if (!hasItems || typeof document === "undefined" || typeof window === "undefined") return;
    const viewportEl = viewportRef.current;
    if (!viewportEl) return;

    let ro: ResizeObserver | null = null;
    let rafId = 0;

    const measure = (): HTMLElement[] => {
      const bars =
        typeof document.querySelectorAll === "function"
          ? Array.from(document.querySelectorAll<HTMLElement>('.sp-page-save-bar, [data-sp-toast-avoid="true"]'))
          : [];
      const computedBottom =
        typeof window.getComputedStyle === "function"
          ? Number.parseFloat(window.getComputedStyle(viewportEl).bottom)
          : Number.NaN;
      const baseBottomPx = Number.isFinite(computedBottom) ? computedBottom : 52;
      const offset = computeToastSaveBarOffset(bars, window.innerHeight, window.innerWidth, baseBottomPx);
      viewportEl.style?.setProperty?.("--sp-toast-bottom-offset", `${offset}px`);
      return bars;
    };

    const rebindObservers = () => {
      ro?.disconnect();
      const bars = measure();
      if (typeof ResizeObserver !== "undefined" && bars.length > 0) {
        ro = new ResizeObserver(() => {
          measure();
        });
        for (const bar of bars) {
          ro.observe(bar);
        }
      }
    };

    rebindObservers();
    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (viewportRef.current === viewportEl && viewportEl.dataset) {
          viewportEl.dataset.offsetAnimated = "true";
        }
      });
    }
    const unsubSaveBar = subscribePageSaveBarLayout(rebindObservers);
    const onResize = () => {
      measure();
    };
    window.addEventListener?.("resize", onResize);
    return () => {
      if (rafId && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      ro?.disconnect();
      unsubSaveBar();
      window.removeEventListener?.("resize", onResize);
    };
  }, [hasItems]);

  useEffect(() => {
    const activeIds = new Set(items.map((item) => item.id));
    for (const id of pauseReasonsRef.current.keys()) {
      if (!activeIds.has(id)) pauseReasonsRef.current.delete(id);
    }
  }, [items]);

  const updatePause = useCallback(
    (id: string, source: "hover" | "focus", active: boolean) => {
      const entry = pauseReasonsRef.current.get(id) ?? {
        hover: false,
        focus: false,
        paused: false,
      };
      entry[source] = active;
      const nextPaused = entry.hover || entry.focus;
      const changed = nextPaused !== entry.paused;
      entry.paused = nextPaused;
      pauseReasonsRef.current.set(id, entry);
      if (changed) onPauseChange?.(id, nextPaused);
    },
    [onPauseChange],
  );

  if (items.length === 0) return null;
  return (
    <PopoverPortal>
      <div
        ref={viewportRef}
        className="sp-toast-viewport"
        role="region"
        aria-label={tr("shared.toast.region", "通知")}
        aria-live="polite"
      >
        {items.map((item) => {
          const closing = Boolean(item.closing);
          return (
            <div
              key={item.id}
              ref={(el) => {
                if (el && "inert" in el) {
                  (el as HTMLDivElement & { inert?: boolean }).inert = closing;
                }
              }}
              role={item.tone === "error" ? "alert" : "status"}
              className="sp-toast"
              data-tone={item.tone ?? "info"}
              data-state={closing ? "closing" : "open"}
              aria-hidden={closing || undefined}
              onMouseEnter={() => {
                if (!closing) updatePause(item.id, "hover", true);
              }}
              onMouseLeave={() => updatePause(item.id, "hover", false)}
              onFocus={() => {
                if (!closing) updatePause(item.id, "focus", true);
              }}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  updatePause(item.id, "focus", false);
                }
              }}
            >
              <div className="sp-toast-body">
                {item.title && <p className="sp-toast-title" title={item.title}>{item.title}</p>}
                <p className="sp-toast-text sp-selectable" title={item.text}>{item.text}</p>
              </div>
              <div className="sp-toast-actions">
                {item.action && (
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={closing}
                    onClick={() => {
                      if (closing || actedRef.current.has(item)) return;
                      actedRef.current.add(item);
                      item.action!.onClick();
                      onDismiss(item.id);
                    }}
                  >
                    {item.action.label}
                  </Button>
                )}
                <button
                  type="button"
                  className="sp-toast-close"
                  disabled={closing}
                  aria-label={tr("shared.toast.close", "关闭通知")}
                  onClick={() => {
                    if (!closing) onDismiss(item.id);
                  }}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </PopoverPortal>
  );
}

/** Declarative PaperToast alias for pages or Gallery previews managing their own toast array. */
export const PaperToast = PaperToastViewport;

export function PaperToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<PaperToastItem[]>([]);
  const seqRef = useRef(0);
  const autoTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const exitTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const durationsRef = useRef(new Map<string, number>());

  const clearItemTimers = useCallback((id: string) => {
    const auto = autoTimersRef.current.get(id);
    if (auto) {
      clearTimeout(auto);
      autoTimersRef.current.delete(id);
    }
    const exit = exitTimersRef.current.get(id);
    if (exit) {
      clearTimeout(exit);
      exitTimersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id: string) => {
      const auto = autoTimersRef.current.get(id);
      if (auto) {
        clearTimeout(auto);
        autoTimersRef.current.delete(id);
      }
      durationsRef.current.delete(id);
      if (motion.reduced()) {
        clearItemTimers(id);
        setItems((prev) => prev.filter((item) => item.id !== id));
        return;
      }
      if (exitTimersRef.current.has(id)) return;
      setItems((prev) =>
        prev.map((item) => (item.id === id ? { ...item, closing: true } : item)),
      );
      exitTimersRef.current.set(
        id,
        setTimeout(() => {
          exitTimersRef.current.delete(id);
          setItems((prev) => prev.filter((item) => item.id !== id));
        }, TOAST_EXIT_MS),
      );
    },
    [clearItemTimers],
  );

  const scheduleAutoDismiss = useCallback(
    (id: string, durationMs: number) => {
      if (durationMs <= 0) return;
      const existing = autoTimersRef.current.get(id);
      if (existing) clearTimeout(existing);
      autoTimersRef.current.set(
        id,
        setTimeout(() => {
          autoTimersRef.current.delete(id);
          dismiss(id);
        }, durationMs),
      );
    },
    [dismiss],
  );

  const push = useCallback(
    (input: PaperToastInput): string => {
      const id = input.id?.trim() || `sp-toast-${++seqRef.current}`;
      const durationMs = input.durationMs ?? DEFAULT_TOAST_DURATION_MS;
      clearItemTimers(id);
      durationsRef.current.set(id, durationMs);
      if (input.sound) sound.play(input.sound);
      setItems((prev) => {
        const next: PaperToastItem[] = [
          ...prev.filter((item) => item.id !== id),
          { ...input, id, closing: false },
        ];
        const active = next.filter((item) => !item.closing);
        if (active.length > MAX_VISIBLE_TOASTS) {
          const dropCount = active.length - MAX_VISIBLE_TOASTS;
          const dropIds = new Set(active.slice(0, dropCount).map((item) => item.id));
          for (const dropId of dropIds) {
            clearItemTimers(dropId);
            durationsRef.current.delete(dropId);
          }
          return next.filter((item) => !dropIds.has(item.id));
        }
        return next;
      });
      scheduleAutoDismiss(id, durationMs);
      return id;
    },
    [clearItemTimers, scheduleAutoDismiss],
  );

  const clear = useCallback(() => {
    for (const timer of autoTimersRef.current.values()) clearTimeout(timer);
    for (const timer of exitTimersRef.current.values()) clearTimeout(timer);
    autoTimersRef.current.clear();
    exitTimersRef.current.clear();
    durationsRef.current.clear();
    setItems([]);
  }, []);

  const handlePauseChange = useCallback(
    (id: string, paused: boolean) => {
      if (paused) {
        const auto = autoTimersRef.current.get(id);
        if (auto) {
          clearTimeout(auto);
          autoTimersRef.current.delete(id);
        }
      } else {
        const ms = durationsRef.current.get(id);
        if (ms && ms > 0 && !exitTimersRef.current.has(id)) {
          scheduleAutoDismiss(id, ms);
        }
      }
    },
    [scheduleAutoDismiss],
  );

  useEffect(() => clear, [clear]);

  const controller = useMemo<PaperToastController>(
    () => ({ push, dismiss, clear }),
    [push, dismiss, clear],
  );

  return (
    <PaperToastContext.Provider value={controller}>
      {children}
      <PaperToastViewport
        items={items}
        onDismiss={dismiss}
        onPauseChange={handlePauseChange}
      />
    </PaperToastContext.Provider>
  );
}
