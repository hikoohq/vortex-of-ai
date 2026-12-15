import { useEffect, useRef, useState } from "react";
import { isBrowser } from "../html.js";
import { motion } from "../theme.js";

export type PresenceState = "opening" | "open" | "closing";

export interface PresenceResult {
  mounted: boolean;
  state: PresenceState;
}

/**
 * Controlled mount/unmount presence lifecycle with damped exit and reduced-motion bypass (M4-3).
 * Cancels exit timers cleanly when reopened mid-exit (rapid 20x toggle safe) and fires `onExited`
 * once after unmount completes.
 */
export function usePresence(
  open: boolean,
  exitMs = 160,
  onExited?: () => void,
): PresenceResult {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<PresenceState>(open ? "open" : "closing");
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const onExitedRef = useRef(onExited);
  onExitedRef.current = onExited;
  const pendingExitNotifyRef = useRef(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const clearTimers = () => {
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      if (openTimerRef.current !== null) {
        clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
      if (rafRef.current !== null && isBrowser()) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    clearTimers();

    if (open) {
      pendingExitNotifyRef.current = false;
      if (!mountedRef.current) {
        setMounted(true);
        if (motion.reduced() || !isBrowser()) {
          setState("open");
        } else {
          setState("opening");
          const finishOpen = () => {
            if (openTimerRef.current !== null) {
              clearTimeout(openTimerRef.current);
              openTimerRef.current = null;
            }
            if (rafRef.current !== null && isBrowser()) {
              cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            setState("open");
          };
          rafRef.current = requestAnimationFrame(finishOpen);
          openTimerRef.current = setTimeout(finishOpen, 32);
        }
      } else {
        setState("open");
      }
      return clearTimers;
    }

    if (!mountedRef.current) {
      return clearTimers;
    }

    if (motion.reduced() || exitMs <= 0 || !isBrowser()) {
      pendingExitNotifyRef.current = true;
      setMounted(false);
      setState("closing");
      return clearTimers;
    }

    setState("closing");
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      pendingExitNotifyRef.current = true;
      setMounted(false);
    }, exitMs);

    return clearTimers;
  }, [open, exitMs]);

  useEffect(() => {
    if (!mounted && pendingExitNotifyRef.current) {
      pendingExitNotifyRef.current = false;
      onExitedRef.current?.();
    }
  }, [mounted]);

  return { mounted, state };
}
