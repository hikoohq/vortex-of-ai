import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { isBrowser } from "../html.js";
import { tr } from "../i18n.js";
import { motion } from "../theme.js";
import { useUiBridge, useUiPreferences } from "./bridge.js";
import { useSlidingIndicator } from "./sliding-indicator.js";
import { SurfaceScopeProvider } from "./surface-scope.js";
import { useTabDissolve, type TabDissolveMode } from "./tab-dissolve.js";
import {
  detectHostSurface,
  resolveZonedActiveId,
  visibleZonedTabs,
  type HostSurface,
} from "./workbench-model.js";

export interface PaperTabItem {
  id: string;
  label: string;
  icon?: ReactNode;
  badge?: number | string;
  /** Render a red error indicator dot when this sub-tab contains invalid/missing fields. */
  hasError?: boolean;
  /** `start` (default) holds the business tabs and 市场; `end` sits flush right. */
  align?: "start" | "end";
  /** Only shown in the plugin's own window (e.g. Harness 管理 / 设置). */
  standaloneOnly?: boolean;
  disabled?: boolean;
  content: ReactNode;
}

export interface PaperTabsProps {
  tabs: readonly PaperTabItem[];
  activeId: string;
  onChange: (id: string) => void;
  ariaLabel?: string;
  className?: string;
  /** Overrides the detected host surface (`#embedded` hash / `.is-embedded` root). */
  surface?: HostSurface;
  /** Real-capture dissolve when the panel changes; reduced motion turns it off. Default true. */
  animated?: boolean;
  /** Override the user's preferred dissolve mode (`partition` | `focusEdge` | `none`). */
  transition?: TabDissolveMode;
  /** Optional trailing controls rendered outside `role="tablist"` on the right (M7-6). */
  trailing?: ReactNode;
}

/**
 * Every panel stays mounted, so a hidden one would redraw with each update of its page.
 * It keeps its last drawing instead and catches up in the render that shows it; its own
 * state, events and contexts keep working, and leaving a tab still delivers that render.
 */
const TabPanelContent = memo(
  function TabPanelContent({ active, children }: { active: boolean; children: ReactNode }) {
    return <SurfaceScopeProvider active={active}>{children}</SurfaceScopeProvider>;
  },
  (prev, next) => !prev.active && !next.active,
);

/** The host surface of this page; follows `#embedded` hash changes. */
export function useHostSurface(override?: HostSurface): HostSurface {
  const [detected, setDetected] = useState<HostSurface>(detectHostSurface);
  useEffect(() => {
    if (override || !isBrowser()) return;
    const update = () => setDetected(detectHostSurface());
    update();
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, [override]);
  return override ?? detected;
}

export function PaperTabs({
  tabs,
  activeId,
  onChange,
  ariaLabel,
  className = "",
  surface: surfaceOverride,
  animated = true,
  transition,
  trailing,
}: PaperTabsProps) {
  const baseId = useId();
  const surface = useHostSurface(surfaceOverride);
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const internalSwitchTargetRef = useRef<string | null>(null);
  const keyboardTargetRef = useRef<string | null>(null);
  const pendingFocusTargetRef = useRef<string | null>(null);
  const prevIdRef = useRef<string | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const visible = useMemo(() => visibleZonedTabs(tabs, surface), [tabs, surface]);
  // Only a tab hidden by the surface is re-routed; any other id behaves as in 1.0.
  const hiddenActive =
    tabs.some((tab) => tab.id === activeId) && !visible.some((tab) => tab.id === activeId);
  const currentId = hiddenActive
    ? resolveZonedActiveId(tabs, surface, activeId) ?? activeId
    : activeId;
  const currentIdRef = useRef(currentId);
  currentIdRef.current = currentId;
  const endGroupStart = visible.findIndex((tab) => tab.align === "end");

  const effectiveTransition: TabDissolveMode =
    !animated || preferences.motion === "reduced" || motion.reduced()
      ? "none"
      : (transition ?? preferences.tabTransition ?? "partition");

  const tabSignature = visible.map((tab) => `${tab.id}:${tab.label}`).join("|");
  const dissolve = useTabDissolve(bridge, effectiveTransition, groupRef);
  useSlidingIndicator(listRef, currentId, [tabSignature, surface, preferences.locale], {
    inset: 8,
  });

  useEffect(() => {
    if (currentId !== activeId) onChangeRef.current(currentId);
  }, [currentId, activeId]);

  // Cancel any in-flight dissolve when activeId changes externally (e.g. shell.focus).
  useEffect(() => {
    const prev = prevIdRef.current;
    prevIdRef.current = currentId;
    if (prev === null || prev === currentId) return;
    if (internalSwitchTargetRef.current === currentId) {
      internalSwitchTargetRef.current = null;
      return;
    }
    internalSwitchTargetRef.current = null;
    keyboardTargetRef.current = null;
    pendingFocusTargetRef.current = null;
    dissolve.cancel();
  }, [currentId, dissolve]);

  useLayoutEffect(() => {
    if (pendingFocusTargetRef.current === currentId) {
      pendingFocusTargetRef.current = null;
      buttonRefs.current.get(currentId)?.focus();
    }
  }, [currentId]);

  const switchTab = useCallback(
    (
      targetId: string,
      origin: { clientX: number; clientY: number },
      focusTarget = false,
    ) => {
      if (targetId === currentIdRef.current) {
        keyboardTargetRef.current = null;
        pendingFocusTargetRef.current = null;
        dissolve.cancel();
        if (focusTarget) buttonRefs.current.get(targetId)?.focus();
        return;
      }
      dissolve.trigger(
        origin.clientX,
        origin.clientY,
        () => {
          internalSwitchTargetRef.current = targetId;
          if (keyboardTargetRef.current === targetId) keyboardTargetRef.current = null;
          pendingFocusTargetRef.current = focusTarget ? targetId : null;
          onChangeRef.current(targetId);
        },
        () => {
          const committed = currentIdRef.current === targetId;
          if (!committed && pendingFocusTargetRef.current === targetId) {
            pendingFocusTargetRef.current = null;
          }
          return committed;
        },
      );
    },
    [dissolve],
  );

  const buttonCenterOrigin = (targetId: string) => {
    const rect = buttonRefs.current.get(targetId)?.getBoundingClientRect();
    return {
      clientX: rect ? rect.left + rect.width / 2 : window.innerWidth / 2,
      clientY: rect ? rect.top + rect.height / 2 : 20,
    };
  };

  const resolveClickOrigin = (targetId: string, event: MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) {
      return { clientX: event.clientX, clientY: event.clientY };
    }
    return buttonCenterOrigin(targetId);
  };

  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const start = list.scrollLeft > 1;
    const end = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  const ensureTabVisible = useCallback(
    (targetId: string, instant = false) => {
      const list = listRef.current;
      const button = buttonRefs.current.get(targetId);
      if (list && list.clientWidth > 0) {
        if (list.scrollWidth <= list.clientWidth + 1) {
          if (list.scrollLeft !== 0) list.scrollLeft = 0;
        } else if (button) {
          const left = button.offsetLeft;
          const right = left + button.offsetWidth;
          const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
          const edgeClearance = 32;
          let nextLeft: number | null = null;
          if (left < list.scrollLeft + 28) nextLeft = Math.max(0, left - edgeClearance);
          else if (right > list.scrollLeft + list.clientWidth - 28) {
            nextLeft = Math.min(maxScroll, right - list.clientWidth + edgeClearance);
          }
          if (nextLeft !== null && Math.abs(nextLeft - list.scrollLeft) > 1) {
            if (instant) {
              const prevBehavior = list.style.scrollBehavior;
              list.style.scrollBehavior = "auto";
              list.scrollLeft = nextLeft;
              list.style.scrollBehavior = prevBehavior;
            } else {
              list.scrollLeft = nextLeft;
            }
          }
        }
      }
      measure();
    },
    [measure],
  );

  // Keep the selected tab in view on narrow pages without scrolling ancestors.
  useLayoutEffect(() => {
    ensureTabVisible(currentId, true);
  }, [currentId, visible, preferences.locale, ensureTabVisible]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || !isBrowser()) return;
    let prevWidth = list.clientWidth;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => {
        const nextWidth = list.clientWidth;
        if (nextWidth > 0 && (prevWidth === 0 || Math.abs(nextWidth - prevWidth) > 2)) {
          prevWidth = nextWidth;
          ensureTabVisible(currentIdRef.current, true);
          return;
        }
        prevWidth = nextWidth;
        measure();
      });
      observer.observe(list);
    }
    window.addEventListener("resize", measure);
    let active = true;
    const fontsReady = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
    if (fontsReady) {
      void fontsReady.then(() => {
        if (active) measure();
      });
    }
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [ensureTabVisible, measure, tabSignature, surface, preferences.locale]);

  const scrollTabsBy = useCallback(
    (direction: -1 | 1) => {
      const list = listRef.current;
      if (!list) return;
      const step = Math.max(120, Math.round(list.clientWidth * 0.65));
      const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
      const nextLeft = Math.max(0, Math.min(maxScroll, list.scrollLeft + direction * step));
      if (typeof list.scrollTo === "function") {
        list.scrollTo({ left: nextLeft, behavior: motion.reduced() ? "auto" : "smooth" });
      } else {
        list.scrollLeft = nextLeft;
      }
      measure();
    },
    [measure],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    const enabled = visible.filter((tab) => !tab.disabled);
    if (!enabled.length) return;
    const anchorId =
      keyboardTargetRef.current && enabled.some((tab) => tab.id === keyboardTargetRef.current)
        ? keyboardTargetRef.current
        : id;
    const pos = enabled.findIndex((tab) => tab.id === anchorId);
    if (pos < 0) return;
    let target: PaperTabItem | undefined;
    if (event.key === "ArrowRight") target = enabled[(pos + 1) % enabled.length];
    else if (event.key === "ArrowLeft") target = enabled[(pos - 1 + enabled.length) % enabled.length];
    else if (event.key === "Home") target = enabled[0];
    else if (event.key === "End") target = enabled[enabled.length - 1];
    if (!target) return;
    event.preventDefault();
    keyboardTargetRef.current = target.id;
    ensureTabVisible(target.id, true);
    switchTab(target.id, buttonCenterOrigin(target.id), true);
  };

  const groupClass = ["paper-tabgroup"];
  if (className) groupClass.push(className);

  return (
    <div
      ref={groupRef}
      className={groupClass.join(" ")}
      data-surface={surface}
      data-tab-transition={effectiveTransition}
    >
      <div className="paper-tabbar">
        {edges.start && (
          <button
            type="button"
            className="paper-tabbar-scroll is-start"
            data-tab-scroll="start"
            aria-label={tr("shared.tabs.scrollPrev", "向左查看更多标签页")}
            title={tr("shared.tabs.scrollPrev", "向左查看更多标签页")}
            onClick={() => scrollTabsBy(-1)}
          >
            <span aria-hidden="true">‹</span>
          </button>
        )}
        <div
          ref={listRef}
          className="paper-tablist"
          role="tablist"
          aria-label={ariaLabel}
          data-overflow-start={edges.start || undefined}
          data-overflow-end={edges.end || undefined}
          onScroll={measure}
        >
          {visible.map((tab, index) => {
            const selected = tab.id === currentId;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  if (el) buttonRefs.current.set(tab.id, el);
                  else buttonRefs.current.delete(tab.id);
                }}
                id={`${baseId}-tab-${tab.id}`}
                type="button"
                role="tab"
                className={`paper-tab${index === endGroupStart ? " paper-tab--end-group-start" : ""}`}
                data-indicator-key={tab.id}
                data-zone={tab.align === "end" ? "end" : "start"}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                disabled={tab.disabled}
                onClick={(event) => {
                  keyboardTargetRef.current = null;
                  switchTab(tab.id, resolveClickOrigin(tab.id, event));
                }}
                onKeyDown={(event) => onKeyDown(event, tab.id)}
              >
                {tab.icon && <span className="paper-tab-icon" aria-hidden="true">{tab.icon}</span>}
                <span>{tab.label}</span>
                {tab.hasError && (
                  <span
                    className="paper-tab-error-dot"
                    data-tab-error="true"
                    aria-hidden="true"
                  />
                )}
                {tab.badge !== undefined && tab.badge !== "" && tab.badge !== 0 && (
                  <span className="paper-tab-badge" data-tab-badge="">{tab.badge}</span>
                )}
              </button>
            );
          })}
          <span className="paper-tab-ink" aria-hidden="true" />
        </div>
        {edges.end && (
          <button
            type="button"
            className="paper-tabbar-scroll is-end"
            data-tab-scroll="end"
            aria-label={tr("shared.tabs.scrollNext", "向右查看更多标签页")}
            title={tr("shared.tabs.scrollNext", "向右查看更多标签页")}
            onClick={() => scrollTabsBy(1)}
          >
            <span aria-hidden="true">›</span>
          </button>
        )}
        {trailing ? <div className="paper-tabbar-trailing">{trailing}</div> : null}
      </div>
      {visible.map((tab) => {
        const isCurrent = tab.id === currentId;
        return (
          <div
            key={tab.id}
            id={`${baseId}-panel-${tab.id}`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-${tab.id}`}
            className="paper-tabpanel"
            hidden={!isCurrent}
          >
            <TabPanelContent active={isCurrent}>{tab.content}</TabPanelContent>
          </div>
        );
      })}
    </div>
  );
}
