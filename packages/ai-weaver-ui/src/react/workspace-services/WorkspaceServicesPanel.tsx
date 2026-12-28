import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  WORKSPACE_SERVICES_CHANGED_EVENT,
  type WorkspacePortLease,
  type WorkspacePortRange,
  type WorkspaceServicesChangedEvent,
  type WorkspaceServiceSnapshot,
  type WorkspaceServiceSpec,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import { ConfigSectionCard } from "../config-card.js";
import { Button, ConfirmDialog, EmptyState, Notice } from "../controls.js";
import { Field, focusFormField } from "../inputs.js";
import { AnimatedCollapse } from "../motion-primitives.js";
import { PageSaveBar, usePageDraftState } from "../page-save-bar.js";
import { usePaperToast } from "../paper-toast.js";
import { resolveReadableName } from "../readable-label.js";
import { ServiceCard, type ServiceLogsState } from "./ServiceCard.js";
import { ServiceFormModal } from "./ServiceFormModal.js";
import {
  copyTextToClipboard,
  formatLogTime,
  formatServiceSystemLog,
  formatWorkspaceServiceError,
  isOpenableHttpUrl,
  isServiceRestartRequired,
  MAX_DECLARED_SERVICES,
  samePortRange,
  summarizeWorkspaceServices,
  validatePortRangeInputs,
  type WorkspacePortsListResponse,
  type WorkspacePortsReleaseResponse,
  type WorkspaceServicesListResponse,
  type WorkspaceServicesLogsResponse,
  type WorkspaceServicesPanelProps,
  type WorkspaceServicesSaveResponse,
  type WorkspaceServicesStartResponse,
  type WorkspaceServicesStopResponse,
} from "./types.js";

type ConfirmState =
  | { kind: "delete"; snapshot: WorkspaceServiceSnapshot }
  | { kind: "stop-all" }
  | { kind: "release"; lease: WorkspacePortLease }
  | null;

const DEFAULT_LOGS_TAIL = 120;

export function WorkspaceServicesPanel({
  workspaceId,
  mode = "detail",
  showGlobalPorts = false,
  readOnly = false,
  active = true,
  portRangeDraft,
  onPortRangeDraftChange,
  hidePortRangeSaveBar,
  portRangeError,
  onPortRangeLoaded,
  onSummaryChange,
  onDirtyChange,
  onOpenUrl,
  onStatus,
  className = "",
}: WorkspaceServicesPanelProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();

  const [services, setServices] = useState<WorkspaceServiceSnapshot[]>([]);
  const [ports, setPorts] = useState<WorkspacePortLease[]>([]);
  const [savedPortRange, setSavedPortRange] = useState<WorkspacePortRange | undefined>(undefined);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [rangeErrorField, setRangeErrorField] = useState<"start" | "end" | "both" | null>(null);
  const [rangeOpen, setRangeOpen] = useState(() => mode === "detail");
  const [savingRange, setSavingRange] = useState(false);

  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [hasValidSnapshot, setHasValidSnapshot] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const setActionError = useCallback(
    (msg: string | null) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );
  const [busyByService, setBusyByService] = useState<
    ReadonlyMap<string, "start" | "stop" | "restart" | "delete">
  >(() => new Map());
  const [stoppingAll, setStoppingAll] = useState(false);
  const [releasingKey, setReleasingKey] = useState<string | null>(null);

  const [expandedLogs, setExpandedLogs] = useState<ReadonlySet<string>>(() => new Set());
  const [logsByService, setLogsByService] = useState<ReadonlyMap<string, ServiceLogsState>>(
    () => new Map(),
  );

  const [modalOpen, setModalOpen] = useState(false);
  const [editingSpec, setEditingSpec] = useState<WorkspaceServiceSpec | null>(null);
  const [savingModal, setSavingModal] = useState(false);
  const modalSubmitError: string | null = null;
  const setModalSubmitError = useCallback(
    (msg: string | null) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );
  const [modalDirty, setModalDirty] = useState(false);

  const [confirmState, setConfirmState] = useState<ConfirmState>(null);

  const [globalOpen, setGlobalOpen] = useState(false);
  const [globalLeases, setGlobalLeases] = useState<WorkspacePortLease[]>([]);
  const [globalLoading, setGlobalLoading] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const activeRef = useRef(active);
  activeRef.current = active;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const globalOpenRef = useRef(globalOpen);
  globalOpenRef.current = globalOpen;
  const loadedOnceRef = useRef(false);
  const hasValidSnapshotRef = useRef(false);
  const hasGlobalSnapshotRef = useRef(false);
  const servicesRef = useRef(services);
  servicesRef.current = services;
  const portsRef = useRef(ports);
  portsRef.current = ports;
  const listSeqRef = useRef(0);
  const globalSeqRef = useRef(0);
  const globalLogSeqRef = useRef(0);
  const logSeqByServiceRef = useRef<Map<string, number>>(new Map());

  const onSummaryChangeRef = useRef(onSummaryChange);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const onOpenUrlRef = useRef(onOpenUrl);
  const onStatusRef = useRef(onStatus);
  const onPortRangeLoadedRef = useRef(onPortRangeLoaded);
  onSummaryChangeRef.current = onSummaryChange;
  onDirtyChangeRef.current = onDirtyChange;
  onOpenUrlRef.current = onOpenUrl;
  onStatusRef.current = onStatus;
  onPortRangeLoadedRef.current = onPortRangeLoaded;

  const isPortRangeControlled = portRangeDraft !== undefined && onPortRangeDraftChange !== undefined;
  const isPortRangeControlledRef = useRef(isPortRangeControlled);
  isPortRangeControlledRef.current = isPortRangeControlled;
  const showStandaloneSaveBar = !readOnly && !hidePortRangeSaveBar && !isPortRangeControlled;

  const savedRangeSnapshot = useMemo(
    () => ({
      start: savedPortRange ? String(savedPortRange.start) : "",
      end: savedPortRange ? String(savedPortRange.end) : "",
    }),
    [savedPortRange],
  );
  const portRangeState = usePageDraftState(savedRangeSnapshot, {
    entityKey: workspaceId,
    isEqual: (a, b) => a.start.trim() === b.start.trim() && a.end.trim() === b.end.trim(),
    keepAlive: !readOnly && !isPortRangeControlled,
  });
  const replacePortRangeDraft = portRangeState.replace;

  const effectiveStartText = isPortRangeControlled ? portRangeDraft.start : portRangeState.draft.start;
  const effectiveEndText = isPortRangeControlled ? portRangeDraft.end : portRangeState.draft.end;
  const effectiveRangeError = isPortRangeControlled ? (portRangeError ?? null) : rangeError;
  const effectiveRangeErrorField = isPortRangeControlled ? (portRangeError ? "both" : null) : rangeErrorField;

  const portRangeDirty = isPortRangeControlled
    ? effectiveStartText.trim() !== savedRangeSnapshot.start || effectiveEndText.trim() !== savedRangeSnapshot.end
    : portRangeState.dirty;

  const portRangeDirtyRef = useRef(portRangeDirty);
  portRangeDirtyRef.current = portRangeDirty;

  const expandedLogsRef = useRef(expandedLogs);
  expandedLogsRef.current = expandedLogs;

  const anyDirty = !readOnly && (isPortRangeControlled ? modalDirty : portRangeDirty || modalDirty);
  useEffect(() => {
    onDirtyChangeRef.current?.(anyDirty);
  }, [anyDirty]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      listSeqRef.current += 1;
      globalSeqRef.current += 1;
      logSeqByServiceRef.current.clear();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      onDirtyChangeRef.current?.(false);
    };
  }, []);

  // Cancel in-flight reads when panel becomes inactive so stale responses cannot overwrite host summaries.
  useEffect(() => {
    if (!active) {
      listSeqRef.current += 1;
      globalSeqRef.current += 1;
      logSeqByServiceRef.current.clear();
      setLoading(false);
      setGlobalLoading(false);
    }
  }, [active]);

  // Reset per-workspace transient states only on workspace change (never on mode change).
  useEffect(() => {
    generationRef.current += 1;
    listSeqRef.current += 1;
    globalSeqRef.current += 1;
    logSeqByServiceRef.current.clear();
    loadedOnceRef.current = false;
    hasValidSnapshotRef.current = false;
    setServices([]);
    setPorts([]);
    setSavedPortRange(undefined);
    setRangeError(null);
    setRangeErrorField(null);
    setRangeOpen(modeRef.current === "detail");
    setLoading(false);
    setLoadedOnce(false);
    setHasValidSnapshot(false);
    setLoadError(null);
    setActionError(null);
    setBusyByService(new Map());
    setStoppingAll(false);
    setReleasingKey(null);
    setExpandedLogs(new Set());
    setLogsByService(new Map());
    setModalOpen(false);
    setEditingSpec(null);
    setSavingModal(false);
    setModalSubmitError(null);
    setModalDirty(false);
    setConfirmState(null);
    setGlobalError(null);
  }, [workspaceId]);

  const isCurrentContext = useCallback((gen: number, wsId: string) => {
    return mountedRef.current && generationRef.current === gen && workspaceIdRef.current === wsId;
  }, []);

  const reportSummary = useCallback(
    (wsId: string, nextServices: readonly WorkspaceServiceSnapshot[], nextPorts: readonly WorkspacePortLease[]) => {
      if (!mountedRef.current || !activeRef.current || workspaceIdRef.current !== wsId) return;
      onSummaryChangeRef.current?.(summarizeWorkspaceServices(wsId, nextServices, nextPorts));
    },
    [],
  );

  const loadWorkspaceServices = useCallback(
    async (options: { silent?: boolean; forceSyncRange?: boolean } = {}) => {
      if (!bridge || !workspaceId) return;
      const gen = generationRef.current;
      const wsId = workspaceId;
      const seq = ++listSeqRef.current;
      if (!options.silent) setLoading(true);
      setLoadError(null);
      try {
        const res = await bridge.invoke<WorkspaceServicesListResponse>("workspace.services.list", {
          workspaceId: wsId,
        });
        if (!isCurrentContext(gen, wsId) || !activeRef.current || seq !== listSeqRef.current) return;
        const nextServices = Array.isArray(res?.services) ? res.services : [];
        const nextPorts = Array.isArray(res?.ports) ? res.ports : [];
        setServices(nextServices);
        setPorts(nextPorts);
        setSavedPortRange(res?.portRange);
        onPortRangeLoadedRef.current?.(res?.portRange);
        // Never clobber unsaved port-range edits on live refresh events.
        if (!isPortRangeControlledRef.current && (options.forceSyncRange || !portRangeDirtyRef.current)) {
          replacePortRangeDraft({
            start: res?.portRange ? String(res.portRange.start) : "",
            end: res?.portRange ? String(res.portRange.end) : "",
          });
          setRangeError(null);
          setRangeErrorField(null);
        }
        loadedOnceRef.current = true;
        hasValidSnapshotRef.current = true;
        setLoadedOnce(true);
        setHasValidSnapshot(true);
        reportSummary(wsId, nextServices, nextPorts);
      } catch (err) {
        if (!isCurrentContext(gen, wsId) || !activeRef.current || seq !== listSeqRef.current) return;
        const msg = formatWorkspaceServiceError(err);
        if (hasValidSnapshotRef.current) {
          toast.push({ id: "ws-services-refresh-err", tone: "error", text: msg });
        } else {
          setLoadError(msg);
        }
        loadedOnceRef.current = true;
        setLoadedOnce(true);
      } finally {
        if (isCurrentContext(gen, wsId) && seq === listSeqRef.current) setLoading(false);
      }
    },
    [bridge, workspaceId, isCurrentContext, replacePortRangeDraft, reportSummary, toast],
  );

  const loadGlobalPorts = useCallback(
    async (silent = false) => {
      if (!bridge || !showGlobalPorts) return;
      const gen = generationRef.current;
      const wsId = workspaceId;
      const seq = ++globalSeqRef.current;
      if (!silent) setGlobalLoading(true);
      setGlobalError(null);
      try {
        const res = await bridge.invoke<WorkspacePortsListResponse>("workspace.ports.list", {});
        if (!isCurrentContext(gen, wsId) || !activeRef.current || seq !== globalSeqRef.current) return;
        setGlobalLeases(Array.isArray(res?.leases) ? res.leases : []);
        hasGlobalSnapshotRef.current = true;
      } catch (err) {
        if (!isCurrentContext(gen, wsId) || !activeRef.current || seq !== globalSeqRef.current) return;
        const msg = formatWorkspaceServiceError(err);
        if (hasGlobalSnapshotRef.current) {
          if (!silent) toast.push({ id: "ws-global-ports-refresh-err", tone: "error", text: msg });
        } else {
          setGlobalError(msg);
        }
      } finally {
        if (isCurrentContext(gen, wsId) && seq === globalSeqRef.current) setGlobalLoading(false);
      }
    },
    [bridge, showGlobalPorts, workspaceId, isCurrentContext, toast],
  );

  const loadLogs = useCallback(
    async (serviceId: string, silent = false) => {
      if (!bridge || !workspaceId) return;
      const gen = generationRef.current;
      const wsId = workspaceId;
      const seq = ++globalLogSeqRef.current;
      logSeqByServiceRef.current.set(serviceId, seq);
      if (!silent) {
        setLogsByService((prev) => {
          const next = new Map(prev);
          const existing = prev.get(serviceId);
          next.set(serviceId, {
            loading: true,
            lines: existing?.lines ?? [],
            truncated: existing?.truncated ?? false,
            totalLines: existing?.totalLines ?? 0,
          });
          return next;
        });
      }
      try {
        const res = await bridge.invoke<WorkspaceServicesLogsResponse>("workspace.services.logs", {
          workspaceId: wsId,
          serviceId,
          tailLines: DEFAULT_LOGS_TAIL,
        });
        if (
          !isCurrentContext(gen, wsId) ||
          !activeRef.current ||
          logSeqByServiceRef.current.get(serviceId) !== seq
        ) {
          return;
        }
        setLogsByService((prev) => {
          const next = new Map(prev);
          next.set(serviceId, {
            loading: false,
            lines: Array.isArray(res?.lines) ? res.lines : [],
            truncated: Boolean(res?.truncated),
            totalLines: typeof res?.totalLines === "number" ? res.totalLines : 0,
          });
          return next;
        });
      } catch (err) {
        if (
          !isCurrentContext(gen, wsId) ||
          !activeRef.current ||
          logSeqByServiceRef.current.get(serviceId) !== seq
        ) {
          return;
        }
        setLogsByService((prev) => {
          const next = new Map(prev);
          const existing = prev.get(serviceId);
          next.set(serviceId, {
            loading: false,
            lines: existing?.lines ?? [],
            truncated: existing?.truncated ?? false,
            totalLines: existing?.totalLines ?? 0,
            error: formatWorkspaceServiceError(err),
          });
          return next;
        });
      }
    },
    [bridge, workspaceId, isCurrentContext],
  );

  useEffect(() => {
    if (!active || !bridge || !workspaceId) return;
    void loadWorkspaceServices({ forceSyncRange: !loadedOnceRef.current });
  }, [active, bridge, workspaceId, loadWorkspaceServices]);

  useEffect(() => {
    if (!active || !showGlobalPorts || !globalOpen || !bridge) return;
    void loadGlobalPorts(false);
  }, [active, showGlobalPorts, globalOpen, bridge, loadGlobalPorts]);

  useUiEvent<WorkspaceServicesChangedEvent>(WORKSPACE_SERVICES_CHANGED_EVENT, (payload) => {
    if (!mountedRef.current || !activeRef.current || !workspaceIdRef.current) return;
    if (payload?.workspaceId === workspaceIdRef.current) {
      void loadWorkspaceServices({ silent: true });
      const openSet = expandedLogsRef.current;
      if (payload.serviceId) {
        if (openSet.has(payload.serviceId)) void loadLogs(payload.serviceId, true);
      } else {
        for (const svcId of openSet) {
          void loadLogs(svcId, true);
        }
      }
    }
    if (showGlobalPorts && globalOpenRef.current) {
      void loadGlobalPorts(true);
    }
  });

  useUiEvent("throne.reconnected", () => {
    if (!mountedRef.current || !activeRef.current || !workspaceIdRef.current) return;
    void loadWorkspaceServices({ silent: true });
    for (const svcId of expandedLogsRef.current) {
      void loadLogs(svcId, true);
    }
    if (showGlobalPorts && globalOpenRef.current) {
      void loadGlobalPorts(true);
    }
  });

  const markCopied = useCallback((key: string, statusText?: string) => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopiedKey(key);
    if (statusText) onStatusRef.current?.(statusText, false);
    copyTimerRef.current = setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1600);
  }, []);

  const handleCopyUrl = useCallback(
    async (url: string, key: string) => {
      const ok = await copyTextToClipboard(url);
      if (ok) {
        markCopied(key, tr("shared.services.toast.urlCopied", "已复制地址：{url}", { url }));
      } else {
        onStatusRef.current?.(tr("shared.page.copyFailed", "没能复制"), true);
      }
    },
    [markCopied],
  );

  const handleOpenUrl = useCallback(
    (url: string) => {
      if (!isOpenableHttpUrl(url)) return;
      if (onOpenUrlRef.current) {
        onOpenUrlRef.current(url);
        return;
      }
      if (bridge?.openExternal) {
        void bridge.openExternal(url).catch((err) => {
          onStatusRef.current?.(formatWorkspaceServiceError(err), true);
        });
        return;
      }
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    [bridge],
  );

  const setServiceBusy = (serviceId: string, action: "start" | "stop" | "restart" | "delete" | null) => {
    setBusyByService((prev) => {
      const next = new Map(prev);
      if (action === null) next.delete(serviceId);
      else next.set(serviceId, action);
      return next;
    });
  };

  const handleStart = async (snapshot: WorkspaceServiceSnapshot) => {
    if (!bridge || readOnly) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const { id, name } = snapshot.spec;
    setActionError(null);
    setServiceBusy(id, "start");
    try {
      const res = await bridge.invoke<WorkspaceServicesStartResponse>("workspace.services.start", {
        workspaceId: wsId,
        serviceId: id,
        waitReadyMs: 0,
      });
      if (!isCurrentContext(gen, wsId)) return;
      const port = res?.lease?.port ?? res?.service?.port;
      if (res?.service?.status === "ready" && port !== undefined) {
        onStatusRef.current?.(
          tr("shared.services.toast.started", "已启动服务「{name}」（:{port}）。", { name, port }),
          false,
        );
      } else if (port !== undefined) {
        onStatusRef.current?.(
          tr("shared.services.toast.starting", "正在启动服务「{name}」（:{port}）…", { name, port }),
          false,
        );
      }
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && expandedLogsRef.current.has(id)) void loadLogs(id, true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
      await loadWorkspaceServices({ silent: true });
    } finally {
      if (isCurrentContext(gen, wsId)) setServiceBusy(id, null);
    }
  };

  const handleStop = async (snapshot: WorkspaceServiceSnapshot) => {
    if (!bridge || readOnly) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const { id, name } = snapshot.spec;
    setActionError(null);
    setServiceBusy(id, "stop");
    try {
      await bridge.invoke<WorkspaceServicesStopResponse>("workspace.services.stop", {
        workspaceId: wsId,
        serviceId: id,
      });
      if (!isCurrentContext(gen, wsId)) return;
      onStatusRef.current?.(tr("shared.services.toast.stopped", "已停止服务「{name}」。", { name }), false);
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && expandedLogsRef.current.has(id)) void loadLogs(id, true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setServiceBusy(id, null);
    }
  };

  const handleRestart = async (snapshot: WorkspaceServiceSnapshot) => {
    if (!bridge || readOnly) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const { id, name } = snapshot.spec;
    setActionError(null);
    setServiceBusy(id, "restart");
    try {
      await bridge.invoke<WorkspaceServicesStartResponse>("workspace.services.restart", {
        workspaceId: wsId,
        serviceId: id,
        waitReadyMs: 0,
      });
      if (!isCurrentContext(gen, wsId)) return;
      onStatusRef.current?.(tr("shared.services.toast.restarted", "正在重启服务「{name}」…", { name }), false);
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && expandedLogsRef.current.has(id)) void loadLogs(id, true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
      await loadWorkspaceServices({ silent: true });
    } finally {
      if (isCurrentContext(gen, wsId)) setServiceBusy(id, null);
    }
  };

  const handleStopAll = async () => {
    if (!bridge || readOnly) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    setActionError(null);
    setStoppingAll(true);
    try {
      await bridge.invoke<WorkspaceServicesStopResponse>("workspace.services.stop", {
        workspaceId: wsId,
      });
      if (!isCurrentContext(gen, wsId)) return;
      setConfirmState(null);
      onStatusRef.current?.(
        tr("shared.services.toast.stoppedAll", "已停止本工作区全部托管服务。"),
        false,
      );
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && showGlobalPorts && globalOpenRef.current) void loadGlobalPorts(true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setStoppingAll(false);
    }
  };

  const handleSaveService = async (spec: WorkspaceServiceSpec) => {
    if (!bridge || readOnly || !hasValidSnapshotRef.current) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    setModalSubmitError(null);
    setSavingModal(true);
    try {
      const currentSpecs = servicesRef.current.map((row) => row.spec);
      const existsIdx = currentSpecs.findIndex((row) => row.id === spec.id);
      const nextSpecs =
        existsIdx >= 0
          ? currentSpecs.map((row, idx) => (idx === existsIdx ? spec : row))
          : [...currentSpecs, spec];
      const res = await bridge.invoke<WorkspaceServicesSaveResponse>("workspace.services.save", {
        workspaceId: wsId,
        services: nextSpecs,
      });
      if (!isCurrentContext(gen, wsId)) return;
      const updatedServices = Array.isArray(res?.services) ? res.services : [];
      const savedSnapshot = updatedServices.find((row) => row.spec.id === spec.id);
      setServices(updatedServices);
      setModalOpen(false);
      setEditingSpec(null);
      setModalSubmitError(null);
      setModalDirty(false);
      onStatusRef.current?.(
        savedSnapshot && isServiceRestartRequired(savedSnapshot)
          ? tr(
              "shared.services.toast.savedRestartRequired",
              "已保存「{name}」的新配置；旧进程仍在运行，重启后生效。",
              { name: spec.name },
            )
          : tr("shared.services.toast.saved", "已保存服务配置。"),
        false,
      );
      reportSummary(wsId, updatedServices, portsRef.current);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setModalSubmitError(msg);
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setSavingModal(false);
    }
  };

  const handleDeleteService = async (snapshot: WorkspaceServiceSnapshot) => {
    if (!bridge || readOnly || !hasValidSnapshotRef.current) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const { id, name } = snapshot.spec;
    setActionError(null);
    setServiceBusy(id, "delete");
    try {
      const nextSpecs = servicesRef.current.map((row) => row.spec).filter((row) => row.id !== id);
      await bridge.invoke<WorkspaceServicesSaveResponse>("workspace.services.save", {
        workspaceId: wsId,
        services: nextSpecs,
      });
      if (!isCurrentContext(gen, wsId)) return;
      setConfirmState(null);
      setExpandedLogs((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      onStatusRef.current?.(tr("shared.services.toast.deleted", "已删除服务「{name}」。", { name }), false);
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && showGlobalPorts && globalOpenRef.current) void loadGlobalPorts(true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setServiceBusy(id, null);
    }
  };

  const handleReleaseExternal = async (lease: WorkspacePortLease) => {
    if (!bridge || readOnly) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const key = `${lease.workspaceId}:${lease.serviceId}`;
    setActionError(null);
    setReleasingKey(key);
    try {
      await bridge.invoke<WorkspacePortsReleaseResponse>("workspace.ports.release", {
        workspaceId: wsId,
        serviceId: lease.serviceId,
      });
      if (!isCurrentContext(gen, wsId)) return;
      setConfirmState(null);
      onStatusRef.current?.(
        tr("shared.services.toast.released", "已释放外部端口租约 :{port}（未终止进程）。", {
          port: lease.port,
        }),
        false,
      );
      await loadWorkspaceServices({ silent: true });
      if (isCurrentContext(gen, wsId) && showGlobalPorts && globalOpenRef.current) void loadGlobalPorts(true);
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setActionError(msg);
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setReleasingKey(null);
    }
  };

  const handleSavePortRange = async () => {
    if (!bridge || readOnly || !hasValidSnapshotRef.current) return;
    const gen = generationRef.current;
    const wsId = workspaceId;
    const validated = validatePortRangeInputs(portRangeState.draft.start, portRangeState.draft.end);
    if (!validated.ok) {
      setRangeError(validated.error);
      setRangeErrorField(validated.field);
      toast.push({ tone: "error", text: validated.error });
      focusFormField(validated.field === "end" ? `${idPrefix}-range-end` : `${idPrefix}-range-start`);
      return;
    }
    const nextRange = validated.value;
    setRangeError(null);
    setRangeErrorField(null);
    if (samePortRange(savedPortRange ?? null, nextRange)) {
      portRangeState.replace({
        start: nextRange ? String(nextRange.start) : "",
        end: nextRange ? String(nextRange.end) : "",
      });
      return;
    }
    setSavingRange(true);
    try {
      const payloadRange =
        nextRange && savedPortRange ? { ...savedPortRange, ...nextRange } : nextRange;
      const res = await bridge.invoke<WorkspaceServicesSaveResponse>("workspace.services.save", {
        workspaceId: wsId,
        portRange: payloadRange,
      });
      if (!isCurrentContext(gen, wsId)) return;
      setSavedPortRange(res?.portRange);
      portRangeState.replace({
        start: res?.portRange ? String(res.portRange.start) : "",
        end: res?.portRange ? String(res.portRange.end) : "",
      });
      onStatusRef.current?.(
        res?.portRange
          ? tr("shared.services.range.saved", "已保存工作区端口段。")
          : tr("shared.services.range.cleared", "已恢复使用默认端口池（4100–4999）。"),
        false,
      );
    } catch (err) {
      if (!isCurrentContext(gen, wsId)) return;
      const msg = formatWorkspaceServiceError(err);
      setRangeError(msg);
      toast.push({ tone: "error", text: msg });
      onStatusRef.current?.(msg, true);
    } finally {
      if (isCurrentContext(gen, wsId)) setSavingRange(false);
    }
  };

  const handleResetPortRange = () => {
    portRangeState.reset();
    setRangeError(null);
    setRangeErrorField(null);
  };

  const handleToggleLogs = (serviceId: string) => {
    setExpandedLogs((prev) => {
      const next = new Set(prev);
      const nextOpen = !prev.has(serviceId);
      if (nextOpen) {
        next.add(serviceId);
        void loadLogs(serviceId, false);
      } else {
        next.delete(serviceId);
      }
      return next;
    });
  };

  const handleCopyLogs = async (serviceId: string) => {
    const state = logsByService.get(serviceId);
    if (!state || state.lines.length === 0) return;
    const text = state.lines
      .map(
        (line) =>
          `${formatLogTime(line.ts)} [${line.stream}] ${
            line.stream === "system" ? formatServiceSystemLog(line.text) : line.text
          }`,
      )
      .join("\n");
    const ok = await copyTextToClipboard(text);
    if (ok) {
      markCopied(`svc-logs:${serviceId}`, tr("shared.services.logs.copied", "已复制日志内容。"));
    } else {
      onStatusRef.current?.(tr("shared.page.copyFailed", "没能复制"), true);
    }
  };

  const summary = useMemo(
    () => summarizeWorkspaceServices(workspaceId, services, ports),
    [workspaceId, services, ports],
  );
  const externalPorts = useMemo(
    () => ports.filter((lease) => lease.kind === "external"),
    [ports],
  );
  const restartRequiredCount = useMemo(
    () => services.filter(isServiceRestartRequired).length,
    [services],
  );
  const existingIds = useMemo(() => services.map((row) => row.spec.id), [services]);
  const canMutateDeclared = !readOnly && hasValidSnapshot;
  const canAddMore = canMutateDeclared && services.length < MAX_DECLARED_SERVICES;
  const showExternalSection = externalPorts.length > 0 || mode === "detail";

  if (!bridge) {
    return (
      <div className={`sp-ws-root${className ? ` ${className}` : ""}`} data-mode={mode}>
        <Notice
          tone="warn"
          text={tr("shared.services.bridgeUnavailable", "当前环境暂未连接 Hikoo 后台服务。")}
        />
      </div>
    );
  }

  return (
    <div
      className={`sp-ws-root${className ? ` ${className}` : ""}`}
      data-mode={mode}
      data-workspace-id={workspaceId}
      data-testid="workspace-services-panel"
    >
      <div className="sp-ws-toolbar">
        <div
          className="sp-ws-summary-pills"
          role="group"
          aria-label={tr("shared.services.summary.aria", "工作区服务状态概览")}
        >
          <span
            className="sp-ws-pill"
            data-tone={summary.readyCount > 0 ? "ok" : summary.runningCount > 0 ? "working" : undefined}
          >
            {summary.runningCount > 0 && <span className="sp-ws-pill-dot" aria-hidden="true" />}
            {tr("shared.services.summary.running", "{count} 运行中", { count: summary.runningCount })}
          </span>
          <span className="sp-ws-pill">
            {tr("shared.services.summary.declared", "{count} 项服务", { count: summary.totalDeclared })}
          </span>
          {summary.externalPortCount > 0 && (
            <span className="sp-ws-pill" data-tone="info">
              {tr("shared.services.summary.external", "{count} 外部端口", {
                count: summary.externalPortCount,
              })}
            </span>
          )}
          {summary.errorCount > 0 && (
            <span className="sp-ws-pill" data-tone="error">
              {tr("shared.services.summary.errors", "{count} 异常", { count: summary.errorCount })}
            </span>
          )}
          {restartRequiredCount > 0 && (
            <span className="sp-ws-pill" data-tone="waiting" data-testid="services-restart-required-summary">
              {tr("shared.services.summary.restartRequired", "{count} 待重启", {
                count: restartRequiredCount,
              })}
            </span>
          )}
        </div>

        <div className="sp-ws-toolbar-actions">
          <Button
            size="small"
            variant="quiet"
            busy={loading}
            data-action="services-refresh"
            onClick={() => {
              setActionError(null);
              void loadWorkspaceServices({ silent: false });
              if (showGlobalPorts && globalOpen) void loadGlobalPorts(false);
            }}
          >
            {tr("shared.services.action.refresh", "刷新")}
          </Button>
          {!readOnly && summary.runningCount > 0 && (
            <Button
              size="small"
              variant="danger"
              busy={stoppingAll}
              data-action="services-stop-all"
              onClick={() => setConfirmState({ kind: "stop-all" })}
            >
              {tr("shared.services.action.stopAll", "全部停止")}
            </Button>
          )}
          {!readOnly && (
            <Button
              size="small"
              variant="primary"
              disabled={!canAddMore}
              data-action="services-add"
              onClick={() => {
                setEditingSpec(null);
                setModalSubmitError(null);
                setModalOpen(true);
              }}
            >
              {tr("shared.services.action.add", "添加服务")}
            </Button>
          )}
        </div>
      </div>

      {readOnly && (
        <Notice
          tone="info"
          text={tr(
            "shared.services.readOnlyNotice",
            "当前工作区目录不可写或已缺失，服务启停与配置编辑已禁用。",
          )}
        />
      )}

      {loadError && <Notice tone="error" text={loadError} />}

      {/* 1. Managed Services */}
      <ConfigSectionCard
        title={tr("shared.services.section.managed", "托管服务")}
        count={services.length}
        subtitle={
          mode === "detail"
            ? tr(
                "shared.services.section.managedSub",
                "由工作区 .hikoo/workspace.json 声明，Hikoo 自动分配防撞端口并托管启停与日志。",
              )
            : undefined
        }
      >
        {loading && !loadedOnce ? (
          <div className="sp-skeleton" aria-label={tr("shared.services.loading", "正在加载工作区服务与端口…")}>
            <div className="sp-skeleton-line is-title" />
            <div className="sp-skeleton-line is-mid" />
            <div className="sp-skeleton-line is-short" />
          </div>
        ) : !hasValidSnapshot ? (
          loadError ? (
            <EmptyState
              inline
              title={tr("shared.services.loadFailed.title", "未能加载服务列表")}
              text={tr(
                "shared.services.loadFailed.text",
                "请先重新加载当前工作区配置，再添加或修改服务声明，以免覆盖既有配置。",
              )}
              actions={
                <Button
                  size="small"
                  variant="primary"
                  busy={loading}
                  data-action="services-retry"
                  onClick={() => {
                    setActionError(null);
                    void loadWorkspaceServices({ silent: false, forceSyncRange: true });
                  }}
                >
                  {tr("shared.services.action.retry", "重试加载")}
                </Button>
              }
            />
          ) : (
            <div className="sp-skeleton" aria-label={tr("shared.services.loading", "正在加载工作区服务与端口…")}>
              <div className="sp-skeleton-line is-title" />
              <div className="sp-skeleton-line is-mid" />
              <div className="sp-skeleton-line is-short" />
            </div>
          )
        ) : services.length === 0 ? (
          <EmptyState
            inline
            title={tr("shared.services.empty.title", "尚未声明托管服务")}
            text={
              readOnly
                ? tr("shared.services.empty.readOnlyText", "当前工作区处于只读模式，暂无声明服务。")
                : tr(
                    "shared.services.empty.text",
                    "添加开发服务器或预览服务声明，即可一键启停、自动分配不冲突端口并查看实时日志。",
                  )
            }
            actions={
              canAddMore ? (
                <Button
                  size="small"
                  variant="primary"
                  data-action="services-empty-add"
                  onClick={() => {
                    setEditingSpec(null);
                    setModalSubmitError(null);
                    setModalOpen(true);
                  }}
                >
                  {tr("shared.services.action.add", "添加服务")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="sp-ws-list" data-testid="managed-services-list">
            {services.map((snapshot) => (
              <ServiceCard
                key={snapshot.spec.id}
                snapshot={snapshot}
                readOnly={readOnly}
                busyAction={busyByService.get(snapshot.spec.id) ?? null}
                logsOpen={expandedLogs.has(snapshot.spec.id)}
                logsState={logsByService.get(snapshot.spec.id)}
                copiedKey={copiedKey}
                onStart={() => void handleStart(snapshot)}
                onStop={() => void handleStop(snapshot)}
                onRestart={() => void handleRestart(snapshot)}
                onToggleLogs={() => handleToggleLogs(snapshot.spec.id)}
                onRefreshLogs={() => void loadLogs(snapshot.spec.id, false)}
                onCopyLogs={() => void handleCopyLogs(snapshot.spec.id)}
                onEdit={() => {
                  if (!canMutateDeclared) return;
                  setEditingSpec(snapshot.spec);
                  setModalSubmitError(null);
                  setModalOpen(true);
                }}
                onDelete={() => {
                  if (!canMutateDeclared) return;
                  setConfirmState({ kind: "delete", snapshot });
                }}
                onCopyUrl={(u, k) => void handleCopyUrl(u, k)}
                onOpenUrl={handleOpenUrl}
              />
            ))}
          </div>
        )}
      </ConfigSectionCard>

      {/* 2. External Registered Ports */}
      {showExternalSection && (
        <ConfigSectionCard
          title={tr("shared.services.section.external", "外部登记端口")}
          count={externalPorts.length}
          subtitle={
            mode === "detail"
              ? tr(
                  "shared.services.section.externalSub",
                  "由项目脚本或成员 MCP 登记的外部端口租约，释放仅移除登记，绝不终止外部进程。",
                )
              : undefined
          }
        >
          {externalPorts.length === 0 ? (
            <p className="sp-field-hint">
              {tr(
                "shared.services.external.empty",
                "当前无外部登记端口。自定义脚本或成员可通过 MCP 工具 manage_port 统一登记。",
              )}
            </p>
          ) : (
            <div className="sp-ws-list" data-testid="external-ports-list">
              {externalPorts.map((lease) => {
                const key = `${lease.workspaceId}:${lease.serviceId}`;
                const copyKey = `ext-url:${key}`;
                const canOpen = isOpenableHttpUrl(lease.url, lease.protocol);
                return (
                  <div
                    key={key}
                    className="sp-ws-lease-row"
                    data-external-service-id={lease.serviceId}
                  >
                    <div className="sp-ws-lease-head">
                      <div className="sp-ws-lease-title">
                        <span>{lease.label || lease.serviceId}</span>
                        <span className="sp-ws-code-tag">{lease.serviceId}</span>
                        <span className="sp-ws-pill" data-tone="info">
                          {tr("shared.services.badge.external", "外部")}
                        </span>
                        {lease.pid !== undefined && (
                          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
                            {tr("shared.services.badge.pid", "PID {pid}", { pid: lease.pid })}
                          </span>
                        )}
                      </div>
                      {!readOnly && (
                        <Button
                          size="small"
                          variant="quiet"
                          className="sp-button--danger"
                          busy={releasingKey === key}
                          data-action="external-port-release"
                          onClick={() => setConfirmState({ kind: "release", lease })}
                        >
                          {tr("shared.services.action.release", "释放租约")}
                        </Button>
                      )}
                    </div>

                    <div className="sp-ws-endpoint">
                      <span className="sp-ws-port-badge">:{lease.port}</span>
                      <span className="sp-ws-url" title={lease.url}>
                        {lease.url}
                      </span>
                      <div className="sp-ws-endpoint-actions">
                        {canOpen && (
                          <Button
                            size="small"
                            data-action="external-port-open"
                            onClick={() => handleOpenUrl(lease.url)}
                          >
                            <svg className="sp-ws-ico" viewBox="0 0 24 24" aria-hidden="true">
                              <path d="M14 5h5v5M10 14 19 5M19 14v5H5V5h5" />
                            </svg>
                            <span>{tr("shared.services.action.open", "打开")}</span>
                          </Button>
                        )}
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="external-port-copy"
                          onClick={() => void handleCopyUrl(lease.url, copyKey)}
                        >
                          {copiedKey === copyKey
                            ? tr("shared.services.action.copied", "已复制")
                            : tr("shared.services.action.copy", "复制")}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ConfigSectionCard>
      )}

      {/* 3. Workspace Port Range */}
      <ConfigSectionCard
        title={tr("shared.services.section.portRange", "工作区端口段")}
        dirty={!readOnly && portRangeDirty}
        subtitle={
          savedPortRange
            ? tr("shared.services.meta.portRangeValue", "端口段 {start}–{end}", {
                start: savedPortRange.start,
                end: savedPortRange.end,
              })
            : tr("shared.services.meta.portDefault", "默认池 4100–4999")
        }
        actions={
          mode === "drawer" ? (
            <button
              type="button"
              className="sp-ws-global-toggle"
              aria-expanded={rangeOpen}
              onClick={() => setRangeOpen((v) => !v)}
            >
              <span>
                {rangeOpen
                  ? tr("shared.services.action.collapseGlobal", "收起")
                  : tr("shared.services.action.expandGlobal", "展开查看")}
              </span>
              <svg
                className="sp-ws-chevron"
                data-open={rangeOpen ? "true" : "false"}
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <path d="M3.5 6 8 10.5 12.5 6" />
              </svg>
            </button>
          ) : undefined
        }
      >
        <AnimatedCollapse open={mode === "detail" || rangeOpen}>
          <div className="sp-form">
            <p className="sp-field-hint">
              {tr(
                "shared.services.section.portRangeSub",
                "限定本工作区自动分配的端口区间（留空则使用默认池 4100–4999）。",
              )}
            </p>
            <div className="sp-ws-range-grid">
              <Field
                label={tr("shared.services.range.startLabel", "起始端口")}
                htmlFor={`${idPrefix}-range-start`}
              >
                <input
                  id={`${idPrefix}-range-start`}
                  name="portRangeStart"
                  type="text"
                  inputMode="numeric"
                  className="sp-input sp-input--mono"
                  maxLength={5}
                  value={effectiveStartText}
                  placeholder={tr("shared.services.range.startPlaceholder", "例如 4100")}
                  disabled={readOnly || savingRange || (!isPortRangeControlled && !hasValidSnapshot)}
                  aria-invalid={(effectiveRangeErrorField === "start" || effectiveRangeErrorField === "both") || undefined}
                  aria-describedby={effectiveRangeError ? `${idPrefix}-range-err` : undefined}
                  onChange={(e) => {
                    const nextStart = e.target.value.replace(/[^\d]/g, "");
                    if (isPortRangeControlled) {
                      onPortRangeDraftChange({ start: nextStart, end: effectiveEndText });
                    } else {
                      portRangeState.patchDraft({ start: nextStart });
                      if (rangeError) { setRangeError(null); setRangeErrorField(null); }
                    }
                  }}
                />
              </Field>
              <Field
                label={tr("shared.services.range.endLabel", "结束端口")}
                htmlFor={`${idPrefix}-range-end`}
              >
                <input
                  id={`${idPrefix}-range-end`}
                  name="portRangeEnd"
                  type="text"
                  inputMode="numeric"
                  className="sp-input sp-input--mono"
                  maxLength={5}
                  value={effectiveEndText}
                  placeholder={tr("shared.services.range.endPlaceholder", "例如 4999")}
                  disabled={readOnly || savingRange || (!isPortRangeControlled && !hasValidSnapshot)}
                  aria-invalid={(effectiveRangeErrorField === "end" || effectiveRangeErrorField === "both") || undefined}
                  aria-describedby={effectiveRangeError ? `${idPrefix}-range-err` : undefined}
                  onChange={(e) => {
                    const nextEnd = e.target.value.replace(/[^\d]/g, "");
                    if (isPortRangeControlled) {
                      onPortRangeDraftChange({ start: effectiveStartText, end: nextEnd });
                    } else {
                      portRangeState.patchDraft({ end: nextEnd });
                      if (rangeError) { setRangeError(null); setRangeErrorField(null); }
                    }
                  }}
                />
              </Field>
            </div>
            <p
              id={`${idPrefix}-range-err`}
              className={`sp-field-slot sp-field-slot--1${effectiveRangeError ? " sp-field-error" : " sp-field-slot--empty"}`}
              data-state={effectiveRangeError ? "error" : "empty"}
              aria-live="polite"
              aria-atomic="true"
              title={effectiveRangeError ?? undefined}
            >
              {effectiveRangeError ?? null}
            </p>
          </div>
        </AnimatedCollapse>
      </ConfigSectionCard>

      {/* 4. Global Cross-Workspace Port Allocations (optional, collapsed by default) */}
      {showGlobalPorts && (
        <ConfigSectionCard
          title={tr("shared.services.section.globalPorts", "跨工作区端口占用")}
          count={globalOpen ? globalLeases.length : undefined}
          subtitle={tr(
            "shared.services.section.globalPortsSub",
            "全本机活跃工作区端口租约只读视图，便于排查跨项目组冲突。",
          )}
          actions={
            <div className="sp-ws-toolbar-actions">
              {globalOpen && (
                <Button
                  size="small"
                  variant="quiet"
                  busy={globalLoading}
                  data-action="global-ports-refresh"
                  onClick={() => void loadGlobalPorts(false)}
                >
                  {tr("shared.services.action.refresh", "刷新")}
                </Button>
              )}
              <button
                type="button"
                className="sp-ws-global-toggle"
                aria-expanded={globalOpen}
                data-action="global-ports-toggle"
                onClick={() => setGlobalOpen((v) => !v)}
              >
                <span>
                  {globalOpen
                    ? tr("shared.services.action.collapseGlobal", "收起")
                    : tr("shared.services.action.expandGlobal", "展开查看")}
                </span>
                <svg
                  className="sp-ws-chevron"
                  data-open={globalOpen ? "true" : "false"}
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M3.5 6 8 10.5 12.5 6" />
                </svg>
              </button>
            </div>
          }
        >
          <AnimatedCollapse open={globalOpen} unmountOnExit>
            <div data-testid="global-ports-panel">
              {globalError ? (
                <Notice tone="error" text={globalError} />
              ) : globalLoading && globalLeases.length === 0 ? (
                <p className="sp-field-hint">
                  {tr("shared.services.global.loading", "正在读取全局端口占用…")}
                </p>
              ) : globalLeases.length === 0 ? (
                <p className="sp-field-hint">
                  {tr("shared.services.global.empty", "当前全本机没有活跃的跨工作区端口租约。")}
                </p>
              ) : (
                <div className="sp-ws-global-table-wrap">
                  <table className="sp-ws-global-table">
                    <thead>
                      <tr>
                        <th scope="col">{tr("shared.services.global.colWorkspace", "工作区")}</th>
                        <th scope="col">{tr("shared.services.global.colService", "服务")}</th>
                        <th scope="col">{tr("shared.services.global.colPort", "端口")}</th>
                        <th scope="col">{tr("shared.services.global.colKind", "类型")}</th>
                        <th scope="col">{tr("shared.services.global.colUrl", "地址")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {globalLeases.map((lease) => {
                        const rowKey = `${lease.workspaceId}:${lease.serviceId}`;
                        const copyKey = `global-url:${rowKey}`;
                        const isCurrent = lease.workspaceId === workspaceId;
                        const canOpen = isOpenableHttpUrl(lease.url, lease.protocol);
                        return (
                          <tr key={rowKey}>
                            <td>
                              <div className="sp-ws-global-cell-ws">
                                <span title={lease.workspaceId}>
                                  {resolveReadableName(
                                    lease.workspaceName,
                                    tr("shared.services.unnamedWorkspace", "未命名工作区"),
                                  )}
                                </span>
                                {isCurrent && (
                                  <span className="sp-ws-pill" data-tone="ok">
                                    {tr("shared.services.badge.currentWs", "当前工作区")}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <span className="sp-ws-code-tag" title={lease.label || lease.serviceId}>
                                {lease.label || lease.serviceId}
                              </span>
                            </td>
                            <td>
                              <span className="sp-ws-port-badge">:{lease.port}</span>
                            </td>
                            <td>
                              <span
                                className="sp-ws-pill"
                                data-tone={lease.kind === "managed" ? "working" : "info"}
                              >
                                {lease.kind === "managed"
                                  ? tr("shared.services.badge.managed", "托管")
                                  : tr("shared.services.badge.external", "外部")}
                              </span>
                            </td>
                            <td>
                              <div className="sp-ws-global-cell-url">
                                <span className="sp-ws-url" title={lease.url}>
                                  {lease.url}
                                </span>
                                {canOpen && (
                                  <Button
                                    size="small"
                                    variant="quiet"
                                    onClick={() => handleOpenUrl(lease.url)}
                                  >
                                    {tr("shared.services.action.open", "打开")}
                                  </Button>
                                )}
                                <Button
                                  size="small"
                                  variant="quiet"
                                  onClick={() => void handleCopyUrl(lease.url, copyKey)}
                                >
                                  {copiedKey === copyKey
                                    ? tr("shared.services.action.copied", "已复制")
                                    : tr("shared.services.action.copy", "复制")}
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </AnimatedCollapse>
        </ConfigSectionCard>
      )}

      {/* Standalone bottom PageSaveBar (omitted when port range is controlled by an enclosing page) */}
      {showStandaloneSaveBar && (
        <PageSaveBar
          mode="edit"
          dirty={portRangeDirty}
          saving={savingRange}
          canSave={hasValidSnapshot}
          dirtySections={
            portRangeDirty
              ? [
                  {
                    id: "port-range",
                    label: tr("shared.services.section.portRange", "工作区端口段"),
                    onJump: () => {
                      if (mode === "drawer") setRangeOpen(true);
                      focusFormField(`${idPrefix}-range-start`);
                    },
                  },
                ]
              : undefined
          }
          errorText={rangeError}
          changeToken={portRangeState.changeToken}
          onSave={() => void handleSavePortRange()}
          onReset={handleResetPortRange}
        />
      )}

      {/* Create / Edit Service Modal */}
      <ServiceFormModal
        open={modalOpen}
        initialSpec={editingSpec}
        existingIds={existingIds}
        saving={savingModal}
        submitError={modalSubmitError}
        onDirtyChange={setModalDirty}
        onSubmit={handleSaveService}
        onClose={() => {
          if (!savingModal) {
            setModalOpen(false);
            setEditingSpec(null);
            setModalSubmitError(null);
            setModalDirty(false);
          }
        }}
      />

      {/* Destructive / Safety Confirmations */}
      <ConfirmDialog
        open={confirmState !== null}
        danger
        busy={
          stoppingAll ||
          (confirmState?.kind === "delete" &&
            busyByService.get(confirmState.snapshot.spec.id) === "delete") ||
          (confirmState?.kind === "release" &&
            releasingKey === `${confirmState.lease.workspaceId}:${confirmState.lease.serviceId}`)
        }
        title={
          confirmState?.kind === "delete"
            ? tr("shared.services.confirm.deleteTitle", "删除服务「{name}」？", {
                name: confirmState.snapshot.spec.name,
              })
            : confirmState?.kind === "stop-all"
              ? tr("shared.services.confirm.stopAllTitle", "停止全部托管服务？")
              : confirmState?.kind === "release"
                ? tr("shared.services.confirm.releaseTitle", "释放外部端口租约 :{port}？", {
                    port: confirmState.lease.port,
                  })
                : undefined
        }
        text={
          confirmState?.kind === "delete"
            ? confirmState.snapshot.status === "ready" || confirmState.snapshot.status === "starting"
              ? tr(
                  "shared.services.confirm.deleteRunningText",
                  "该服务当前正在运行，删除将先安全停止其托管进程并释放端口，再移除声明。",
                )
              : tr("shared.services.confirm.deleteText", "将从 .hikoo/workspace.json 移除该服务声明。")
            : confirmState?.kind === "stop-all"
              ? tr(
                  "shared.services.confirm.stopAllText",
                  "将安全停止本工作区全部运行中的托管服务并释放其托管端口；外部登记端口的进程不受影响。",
                )
              : confirmState?.kind === "release"
                ? tr(
                    "shared.services.confirm.releaseText",
                    "仅从全局端口注册簿移除登记记录，绝不终止外部进程。",
                  )
                : undefined
        }
        confirmLabel={
          confirmState?.kind === "delete"
            ? tr("shared.services.action.delete", "删除")
            : confirmState?.kind === "stop-all"
              ? tr("shared.services.action.stopAll", "全部停止")
              : tr("shared.services.action.release", "释放租约")
        }
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          if (confirmState?.kind === "delete") void handleDeleteService(confirmState.snapshot);
          else if (confirmState?.kind === "stop-all") void handleStopAll();
          else if (confirmState?.kind === "release") void handleReleaseExternal(confirmState.lease);
        }}
      />
    </div>
  );
}
