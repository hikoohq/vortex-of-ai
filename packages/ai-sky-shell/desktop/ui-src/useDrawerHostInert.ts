import { useEffect, useRef } from "react";

/**
 * Manages background inertness and focus save/restore for a `.paper-drawer-host` panel.
 */
export function useDrawerHostInert(panel: HTMLElement | null | undefined, open: boolean): void {
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!panel) return;
    panel.classList.toggle("is-drawer-open", open);
    for (const child of Array.from(panel.children)) {
      if (child instanceof HTMLElement && !child.classList.contains("paper-drawer-layer")) {
        child.inert = open;
      }
    }
    if (open) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !active.closest(".paper-drawer-layer")) {
        triggerRef.current = active;
      }
      const focusTarget = panel.querySelector<HTMLElement>(
        ".paper-drawer select, .paper-drawer input:not([type='hidden']), .paper-drawer textarea, .paper-drawer button, .paper-drawer-close",
      );
      focusTarget?.focus({ preventScroll: true });
    } else {
      const prev = triggerRef.current;
      triggerRef.current = null;
      if (prev?.isConnected && !prev.closest("[inert], [hidden]")) {
        prev.focus({ preventScroll: true });
      }
    }
    return () => {
      for (const child of Array.from(panel.children)) {
        if (child instanceof HTMLElement && !child.classList.contains("paper-drawer-layer")) {
          child.inert = false;
        }
      }
    };
  }, [panel, open]);
}
