import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isBrowser } from "../html.js";
import { motion } from "../theme.js";
import { usePresence } from "./presence.js";

export interface AnimatedCollapseProps {
  open: boolean;
  /** Unmount inner children after the 150ms exit collapse finishes (ideal for heavy transcript tool bodies). */
  unmountOnExit?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Smooth CSS Grid `0fr -> 1fr` height collapse with zero JS height-measurement jitter.
 * Marks the collapsed subtree `inert` + `aria-hidden` so keyboard focus never traps inside.
 */
export function AnimatedCollapse({
  open,
  unmountOnExit = false,
  className = "",
  children,
}: AnimatedCollapseProps) {
  const innerRef = useRef<HTMLDivElement | null>(null);
  const presence = usePresence(open, 150);
  const shouldRender = unmountOnExit ? presence.mounted : true;
  const visualOpen = unmountOnExit ? open && presence.state !== "opening" : open;

  useEffect(() => {
    const el = innerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el && "inert" in el) {
      el.inert = !open;
    }
  }, [open, shouldRender]);

  if (!shouldRender) return null;

  return (
    <div
      className={`sp-collapse${className ? ` ${className}` : ""}`}
      data-open={visualOpen ? "true" : "false"}
      aria-hidden={!open || undefined}
    >
      <div ref={innerRef} className="sp-collapse-inner">
        {children}
      </div>
    </div>
  );
}

export interface DetailSwapProps {
  /** Changing this key triggers a lightweight 140ms Blur-Fade reveal without remounting children. */
  swapKey: string | number;
  className?: string;
  children: ReactNode;
}

/**
 * Soft 140ms Blur-Fade reveal for List-Detail content switches.
 * Skips initial mount, cancels previous in-flight animations immediately on rapid key presses,
 * and becomes a zero-cost no-op under reduced motion.
 */
export function DetailSwap({ swapKey, className = "", children }: DetailSwapProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const prevKeyRef = useRef<string | number>(swapKey);
  const animRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const prev = prevKeyRef.current;
    prevKeyRef.current = swapKey;
    if (prev === swapKey) return;
    animRef.current?.cancel();
    animRef.current = null;
    if (motion.reduced() || !isBrowser()) return;
    const el = hostRef.current;
    if (!el || typeof el.animate !== "function") return;
    const anim = el.animate(
      [
        { opacity: 0.25, transform: "translate3d(0, 4px, 0)", filter: "blur(2px)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)", filter: "blur(0px)" },
      ],
      { duration: 140, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
    );
    animRef.current = anim;
    anim.onfinish = () => {
      if (animRef.current === anim) animRef.current = null;
    };
    return () => {
      anim.cancel();
      if (animRef.current === anim) animRef.current = null;
    };
  }, [swapKey]);

  return (
    <div
      ref={hostRef}
      className={`sp-detail-swap--box${className ? ` ${className}` : ""}`}
      data-swap-key={String(swapKey)}
    >
      {children}
    </div>
  );
}

export interface CountUpMetricProps {
  value: number | null | undefined;
  format?: (value: number) => string;
  fallback?: ReactNode;
  durationMs?: number;
  className?: string;
}

export function easeOutCubic(t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return 1 - (1 - clamped) ** 3;
}

/**
 * Pure `requestAnimationFrame` tabular-nums counter (<40 lines core, zero external deps, A-3).
 * Renders immediately on mount or `null -> number`, animates only real numeric changes over
 * `durationMs` (default 320ms), cancels cleanly on unmount so idle GPU/CPU stays at 0%.
 */
export function CountUpMetric({
  value,
  format = (n) => String(Math.round(n)),
  fallback = "—",
  durationMs = 320,
  className = "",
}: CountUpMetricProps) {
  const valid = typeof value === "number" && Number.isFinite(value);
  const [display, setDisplay] = useState<number | null>(valid ? value : null);
  const displayRef = useRef<number | null>(valid ? value : null);

  useEffect(() => {
    if (!valid) {
      displayRef.current = null;
      setDisplay(null);
      return;
    }
    const from = displayRef.current;
    if (
      from === null ||
      from === value ||
      motion.reduced() ||
      durationMs <= 0 ||
      !isBrowser() ||
      document.visibilityState === "hidden"
    ) {
      displayRef.current = value;
      setDisplay(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / durationMs);
      const next = from + (value - from) * easeOutCubic(progress);
      displayRef.current = next;
      setDisplay(next);
      if (progress < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [valid, value, durationMs]);

  return (
    <span className={`sp-countup${className ? ` ${className}` : ""}`}>
      {valid && display !== null ? format(display) : fallback}
    </span>
  );
}
