import { createContext, useContext, useMemo, type ReactNode } from "react";

interface SurfaceScopeValue {
  active: boolean;
  portalContainer: HTMLElement | null;
}

const SurfaceScopeContext = createContext<SurfaceScopeValue>({
  active: true,
  portalContainer: null,
});

export interface SurfaceScopeProviderProps {
  /** Whether the enclosing view/tab is currently active and visible. Nested scopes combine with logical AND. */
  active: boolean;
  /** Optional portal host for scoped modal overlays (inherited by nested scopes when omitted). */
  portalContainer?: HTMLElement | null;
  children: ReactNode;
}

/**
 * Scopes portaled overlays (`LightDialog`, `ConfirmDialog`, `PopoverPortal`, tooltips)
 * to the visibility of their owning tab/view so kept-mounted hidden tabs never leak
 * backdrops, focus traps, `inert` locks, or Escape handlers across tabs.
 */
export function SurfaceScopeProvider({ active, portalContainer, children }: SurfaceScopeProviderProps) {
  const parent = useContext(SurfaceScopeContext);
  const effectiveActive = parent.active && active;
  const effectivePortal = portalContainer !== undefined ? portalContainer : parent.portalContainer;
  const value = useMemo<SurfaceScopeValue>(
    () => ({ active: effectiveActive, portalContainer: effectivePortal }),
    [effectiveActive, effectivePortal],
  );
  return (
    <SurfaceScopeContext.Provider value={value}>
      {children}
    </SurfaceScopeContext.Provider>
  );
}

/** Returns `true` when the current surface scope (and all ancestor scopes) are active. */
export function useSurfaceScopeActive(): boolean {
  return useContext(SurfaceScopeContext).active;
}

/** Returns the scoped modal portal host configured by an ancestor `SurfaceScopeProvider`, if any. */
export function useSurfacePortalContainer(): HTMLElement | null {
  return useContext(SurfaceScopeContext).portalContainer;
}
