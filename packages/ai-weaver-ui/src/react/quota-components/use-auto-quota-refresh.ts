import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useUiBridge, useUiPreferences } from "../bridge.js";
import {
  createAutoQuotaScheduler,
  type AutoQuotaRefreshHandle,
  type AutoQuotaRefreshTarget,
  type AutoQuotaScheduler,
  type QuotaAutoRefreshTier,
} from "./auto-refresh-scheduler.js";

export interface AutoQuotaRefreshOptions {
  /** Whether the current view/tab is active (default true). */
  active?: boolean;
  /** Explicit override; when omitted, reads `preferencesReady && preferences.quotaAutoRefresh !== false`. */
  enabled?: boolean;
  targets: readonly AutoQuotaRefreshTarget[];
  /** Client-side concurrency cap (default 3). */
  maxConcurrency?: number;
  intervalsMs?: Partial<Record<QuotaAutoRefreshTier, number>>;
}

function readDocumentHidden(): boolean {
  return typeof document !== "undefined" ? Boolean(document.hidden) : false;
}

function readShellVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement?.dataset?.spViewHidden !== "true";
}

export function useAutoQuotaRefresh({
  active = true,
  enabled,
  targets,
  maxConcurrency,
  intervalsMs,
}: AutoQuotaRefreshOptions): AutoQuotaRefreshHandle {
  const bridge = useUiBridge();
  const { preferences, preferencesReady } = useUiPreferences();

  const [docHidden, setDocHidden] = useState<boolean>(readDocumentHidden);
  const [shellVisible, setShellVisible] = useState<boolean>(readShellVisible);

  useEffect(() => {
    if (!active) return;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onVisibility = () => {
      setDocHidden(readDocumentHidden());
    };
    setDocHidden(readDocumentHidden());
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    setShellVisible(readShellVisible());
    if (!bridge) return;
    return bridge.onEvent("shell.visibility", (payload) => {
      const visible = (payload as { visible?: unknown } | null)?.visible;
      if (typeof visible === "boolean") {
        setShellVisible(visible);
      }
    });
  }, [active, bridge]);

  const prefEnabled =
    enabled !== undefined
      ? enabled
      : preferencesReady && preferences.quotaAutoRefresh !== false;
  const effectiveActive = active && prefEnabled && !docHidden && shellVisible;

  const schedulerRef = useRef<AutoQuotaScheduler | null>(null);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const effectiveActiveRef = useRef(effectiveActive);
  effectiveActiveRef.current = effectiveActive;

  const offlineMs = intervalsMs?.offline;
  const onlineMs = intervalsMs?.online;

  useEffect(() => {
    const scheduler = createAutoQuotaScheduler({
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(offlineMs !== undefined || onlineMs !== undefined
        ? {
            intervalsMs: {
              ...(offlineMs !== undefined ? { offline: offlineMs } : {}),
              ...(onlineMs !== undefined ? { online: onlineMs } : {}),
            },
          }
        : {}),
    });
    schedulerRef.current = scheduler;
    scheduler.setTargets(targetsRef.current);
    scheduler.setActive(effectiveActiveRef.current);
    return () => {
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [maxConcurrency, offlineMs, onlineMs]);

  useEffect(() => {
    schedulerRef.current?.setTargets(targets);
  }, [targets]);

  useEffect(() => {
    schedulerRef.current?.setActive(effectiveActive);
  }, [effectiveActive]);

  const markRefreshed = useCallback((key?: string, refreshedAtMs?: number) => {
    schedulerRef.current?.markRefreshed(key, refreshedAtMs);
  }, []);

  return useMemo<AutoQuotaRefreshHandle>(() => ({ markRefreshed }), [markRefreshed]);
}
