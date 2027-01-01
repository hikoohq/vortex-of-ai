import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  MAX_SELECTED_RUNTIME_NODES,
  resolveNodeColorSlot,
  SHELL_RUNTIME_CHANGED_EVENT,
  type BoundHostProfile,
  type ConnectionTier,
  type MultiNodeViewMode,
  type RuntimeTargetSnapshot,
  type ShellCapabilities,
  type ShellRuntimeChanged,
  type ShellRuntimePairResult,
  type ShellRuntimeState,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  ActionMenu,
  Button,
  Notice,
  PopoverPortal,
  StatusBadge,
  dialogStack,
  formatVortexError,
  useOverlayFocusAndEscape,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type ActionMenuItem,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";

export interface RuntimeSwitcherControlProps {
  renderBannerPortal?: (banner: ReactNode) => ReactNode;
  onOpenRemoteSettings: () => void;
  onRuntimeSwitched?: (state: ShellRuntimeChanged) => void;
  onRuntimeStateChange?: (state: ShellRuntimeState) => void;
  /** Optional notification when the runtime popover opens or closes (including unmount). */
  onOpenChange?: (open: boolean) => void;
}

export type PairingCodeMutualKind = "unknown" | "one-way" | "mutual";

/** Inspects a pasted `HIKOO1-...` pairing code locally to preview whether mutual pairing was offered. */
export function inspectPairingCodeMutualFlag(rawInput: string): PairingCodeMutualKind {
  let text = rawInput.trim();
  if (!text) return "unknown";
  try {
    if (text.startsWith("hikoo-pair://")) {
      text = new URL(text).searchParams.get("code") ?? "";
    }
    if (!text.startsWith("HIKOO1-") || text.length > 4096) return "unknown";
    const b64u = text.slice(7);
    if (!/^[A-Za-z0-9_-]+$/.test(b64u)) return "unknown";
    const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown> | null;
    if (!decoded || typeof decoded !== "object" || decoded.v !== 1) return "unknown";
    return decoded.mutual === true ? "mutual" : "one-way";
  } catch {
    return "unknown";
  }
}

export function extractErrorDetailCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; details?: { code?: unknown } };
  if (typeof e.details?.code === "string") return e.details.code;
  if (typeof e.code === "string") return e.code;
  return undefined;
}

function tierShortLabel(tier?: ConnectionTier): string {
  switch (tier) {
    case "lan":
      return tr("sky.runtime.tierLanShort", "LAN");
    case "private":
      return tr("sky.runtime.tierPrivateShort", "私网");
    case "relay":
      return tr("sky.runtime.tierRelayShort", "中继");
    default:
      return "";
  }
}

function targetDisplayName(target: { kind?: string; hostId: string; hostAlias?: string }): string {
  if (target.hostId === "local" || target.kind === "local") {
    return tr("sky.runtime.localShort", "本机");
  }
  return target.hostAlias || target.hostId;
}

function statusTone(target: RuntimeTargetSnapshot | null): StatusTone {
  if (!target) return "ok";
  if (target.errorCode === "PROTOCOL_INCOMPATIBLE") return "error";
  if (target.status === "connected") return target.kind === "remote" ? "info" : "ok";
  if (target.status === "probing") return "waiting";
  if (target.status === "revoked") return "error";
  return "waiting";
}

function nodeStatusText(target?: RuntimeTargetSnapshot): { label: string; tone?: "waiting" | "error" } {
  if (!target) return { label: "" };
  if (target.errorCode === "PROTOCOL_INCOMPATIBLE") {
    return {
      label: tr("sky.runtime.statusProtocolIncompatible", "版本不兼容 · 请升级旧端"),
      tone: "error",
    };
  }
  if (target.errorCode === "REMOTE_FEATURE_UNSUPPORTED") {
    return {
      label: tr("sky.runtime.statusFeatureUnsupported", "部分新能力需升级对端"),
      tone: "waiting",
    };
  }
  if (target.status === "connected") {
    const tier = target.kind === "remote" ? tierShortLabel(target.tier) : "";
    return {
      label: tier || (target.kind === "local" ? tr("sky.runtime.statusConnectedLocal", "本机运行中") : tr("sky.runtime.statusConnectedRemote", "已连接远程")),
    };
  }
  if (target.status === "probing") return { label: tr("sky.runtime.statusProbing", "正在连接…"), tone: "waiting" };
  if (target.status === "revoked") return { label: tr("sky.runtime.statusRevoked", "已被解绑"), tone: "error" };
  return { label: tr("sky.runtime.statusOffline", "远程离线"), tone: "waiting" };
}

export interface SingleNodeScopeBarProps {
  runtimeState: ShellRuntimeState | null;
  className?: string;
  /** Optional notification when the scope switch menu opens or closes (including unmount). */
  onOpenChange?: (open: boolean) => void;
}

/**
 * Compact node-ownership bar rendered at the top of strong single-node configuration pages
 * (Settings, Credentials, Remote Access, Model Gateway, MCP/Skills, Identity/Harness)
 * whenever 2+ runtime nodes are selected simultaneously.
 */
export function SingleNodeScopeBar({ runtimeState, className = "", onOpenChange }: SingleNodeScopeBarProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [busy, setBusy] = useState(false);

  const selectedTargets = runtimeState?.selectedTargets ?? [];
  const activeTarget = runtimeState?.activeTarget ?? null;
  const boundNodes = runtimeState?.boundNodes ?? [];

  const handleSelectConfigNode = useCallback(
    async (nextHostId: string) => {
      if (!bridge || !activeTarget || nextHostId === activeTarget.hostId || busy) return;
      setBusy(true);
      try {
        await bridge.invoke("shell.runtime.switch", {
          target: nextHostId,
          keepMultiSelection: true,
        });
      } catch (err) {
        toast.push({ tone: "error", text: formatVortexError(err) });
      } finally {
        setBusy(false);
      }
    },
    [activeTarget, bridge, busy, toast],
  );

  const menuItems = useMemo<readonly ActionMenuItem[]>(
    () =>
      selectedTargets.map((target) => {
        const slot = resolveNodeColorSlot(target.hostId, boundNodes);
        const name = targetDisplayName(target);
        const statusMeta = nodeStatusText(target);
        return {
          id: target.hostId,
          label: (
            <span className="sky-runtime-item-main">
              <span className="sky-runtime-node-dot sky-runtime-node-dot--sm" data-node-slot={slot} aria-hidden="true" />
              <span>{name}</span>
            </span>
          ),
          description: statusMeta.label || undefined,
          checked: target.hostId === activeTarget?.hostId,
          disabled: busy || target.status === "revoked",
          onSelect: () => void handleSelectConfigNode(target.hostId),
        };
      }),
    [activeTarget?.hostId, boundNodes, busy, handleSelectConfigNode, selectedTargets],
  );

  if (!runtimeState || !activeTarget || runtimeState.selectedNodeIds.length < 2) return null;

  const activeSlot = resolveNodeColorSlot(activeTarget.hostId, boundNodes);
  const activeName = targetDisplayName(activeTarget);

  return (
    <div
      className={`sky-node-scope-bar${className ? ` ${className}` : ""}`}
      data-single-node-scope-bar=""
      data-node-id={activeTarget.hostId}
      data-node-slot={activeSlot}
      role="region"
      aria-label={tr("sky.runtime.scopeBarAria", "当前单机配置节点归属提示")}
    >
      <div className="sky-node-scope-main">
        <span>{tr("sky.runtime.scopeBarPrefix", "当前配置节点：")}</span>
        <span className="sky-node-scope-pill" data-node-slot={activeSlot}>
          <span className="sky-runtime-node-dot sky-runtime-node-dot--sm" data-node-slot={activeSlot} aria-hidden="true" />
          <span className="sky-node-scope-pill-name">{activeName}</span>
        </span>
        <span className="sky-node-scope-hint">
          {tr("sky.runtime.scopeBarIsolationHint", "设置与密钥严格单机隔离")}
        </span>
      </div>
      <div className="sky-node-scope-switch">
        <ActionMenu
          ariaLabel={tr("sky.runtime.scopeBarSwitchBtn", "切换配置节点")}
          align="end"
          disabled={busy}
          items={menuItems}
          onOpenChange={onOpenChange}
          trigger={
            <span data-action="scope-bar-switch">
              {tr("sky.runtime.scopeBarSwitchBtn", "切换配置节点")} ▾
            </span>
          }
        />
      </div>
    </div>
  );
}

export function RuntimeSwitcherControl({
  renderBannerPortal,
  onOpenRemoteSettings,
  onRuntimeSwitched,
  onRuntimeStateChange,
  onOpenChange,
}: RuntimeSwitcherControlProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const toast = usePaperToast();

  const [runtimeState, setRuntimeState] = useState<ShellRuntimeState | null>(null);
  const [supported, setSupported] = useState(false);
  const [open, setOpen] = useState(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  useEffect(() => () => onOpenChangeRef.current?.(false), []);
  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairMutual, setPairMutual] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionErrorCode, setActionErrorCode] = useState<string | undefined>(undefined);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const switchAttemptRef = useRef(0);
  const pairAttemptRef = useRef(0);
  const stateSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const prevHostIdRef = useRef<string | null>(null);
  const onRuntimeStateChangeRef = useRef(onRuntimeStateChange);
  onRuntimeStateChangeRef.current = onRuntimeStateChange;

  useEffect(() => {
    if (!open) {
      setPopoverPos(null);
      if (!pairingBusy) {
        setPairOpen(false);
        setPairCode("");
        setPairMutual(false);
      }
      return;
    }
    if (
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof document.getElementById !== "function"
    ) {
      return;
    }
    const updatePosition = () => {
      const trigger = document.getElementById("btn-sky-runtime");
      if (!trigger || typeof trigger.getBoundingClientRect !== "function") return;
      const rect = trigger.getBoundingClientRect();
      const viewportW = typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 1280;
      const top = Math.max(44, Math.round(rect.bottom + 6));
      // Narrow layout mirrors `@media (max-width: 540px)` in styles.css:
      // `width: calc(100vw - 16px)` pinned 8px from both sides.
      if (viewportW <= 540) {
        setPopoverPos({ top, left: 8 });
        return;
      }
      const popWidth = Math.min(400, Math.max(280, viewportW - 24));
      const desiredLeft = rect.left + rect.width / 2 - popWidth / 2;
      const clampedLeft = Math.max(12, Math.min(desiredLeft, viewportW - popWidth - 12));
      setPopoverPos({ top, left: Math.round(clampedLeft) });
    };
    updatePosition();
    if (typeof window.addEventListener === "function") {
      window.addEventListener("resize", updatePosition);
      return () => window.removeEventListener("resize", updatePosition);
    }
  }, [open, pairingBusy]);

  const commitState = useCallback((next: ShellRuntimeState) => {
    setRuntimeState(next);
    onRuntimeStateChangeRef.current?.(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchState = useCallback(async () => {
    if (!bridge) return;
    const seq = ++stateSeqRef.current;
    try {
      const state = await bridge.invoke<ShellRuntimeState>("shell.runtime.getState", {});
      if (!mountedRef.current || seq !== stateSeqRef.current || !state?.activeTarget) return;
      setSupported(true);
      const normalized: ShellRuntimeState = {
        ...state,
        selectedNodeIds: Array.isArray(state.selectedNodeIds) && state.selectedNodeIds.length > 0
          ? state.selectedNodeIds
          : [state.activeTarget.hostId],
        selectedTargets: Array.isArray(state.selectedTargets) && state.selectedTargets.length > 0
          ? state.selectedTargets
          : [state.activeTarget],
        multiViewMode: state.multiViewMode === "overview" ? "overview" : "merged",
      };
      commitState(normalized);
      prevHostIdRef.current = normalized.activeTarget.hostId;
    } catch {
      if (mountedRef.current && seq === stateSeqRef.current) setSupported(false);
    }
  }, [bridge, commitState]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  useUiEvent<ShellRuntimeChanged & { boundNodes?: BoundHostProfile[] }>(
    SHELL_RUNTIME_CHANGED_EVENT,
    (payload) => {
      if (!mountedRef.current || !payload?.activeTarget) return;
      stateSeqRef.current += 1;
      setSupported(true);
      const changedHost =
        prevHostIdRef.current !== null && prevHostIdRef.current !== payload.activeTarget.hostId;
      prevHostIdRef.current = payload.activeTarget.hostId;
      setRuntimeState((prev) => {
        const next: ShellRuntimeState = {
          activeTarget: payload.activeTarget,
          capabilities: payload.capabilities ?? prev?.capabilities ?? capabilities,
          boundNodes: Array.isArray(payload.boundNodes) ? payload.boundNodes : (prev?.boundNodes ?? []),
          selectedNodeIds: Array.isArray(payload.selectedNodeIds) && payload.selectedNodeIds.length > 0
            ? payload.selectedNodeIds
            : (prev?.selectedNodeIds ?? [payload.activeTarget.hostId]),
          selectedTargets: Array.isArray(payload.selectedTargets) && payload.selectedTargets.length > 0
            ? payload.selectedTargets
            : (prev?.selectedTargets ?? [payload.activeTarget]),
          multiViewMode: payload.multiViewMode ?? prev?.multiViewMode ?? "merged",
        };
        onRuntimeStateChangeRef.current?.(next);
        return next;
      });
      if (changedHost) {
        setOpen(false);
        onRuntimeSwitched?.({
          activeTarget: payload.activeTarget,
          capabilities: payload.capabilities ?? capabilities,
          selectedNodeIds: payload.selectedNodeIds,
          selectedTargets: payload.selectedTargets,
          multiViewMode: payload.multiViewMode,
        });
      }
      if (!Array.isArray(payload.boundNodes)) {
        void fetchState();
      }
    },
  );

  useOverlayFocusAndEscape({
    open,
    containerRef: popoverRef,
    autoFocus: true,
    onRequestClose: () => setOpen(false),
  });

  useEffect(() => {
    if (!open) return;
    return dialogStack.registerOverlay();
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      const trigger = document.getElementById("btn-sky-runtime");
      if (trigger?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const codeMutualKind = useMemo(() => inspectPairingCodeMutualFlag(pairCode), [pairCode]);
  useEffect(() => {
    if (codeMutualKind === "one-way" && pairMutual) {
      setPairMutual(false);
    }
  }, [codeMutualKind, pairMutual]);

  const handleSwitch = useCallback(
    async (target: string) => {
      if (!bridge) return;
      const attempt = ++switchAttemptRef.current;
      setSwitchingTarget(target);
      setActionError("");
      setActionErrorCode(undefined);
      try {
        await bridge.invoke("shell.runtime.switch", { target });
        if (!mountedRef.current || attempt !== switchAttemptRef.current) return;
        await fetchState();
        setOpen(false);
      } catch (err) {
        if (!mountedRef.current || attempt !== switchAttemptRef.current) return;
        const msg = formatVortexError(err);
        setActionError(msg);
        setActionErrorCode(extractErrorDetailCode(err));
        toast.push({ tone: "error", text: msg });
      } finally {
        if (mountedRef.current && attempt === switchAttemptRef.current) {
          setSwitchingTarget(null);
        }
      }
    },
    [bridge, fetchState, toast],
  );

  const handleToggleNodeSelection = useCallback(
    async (nodeId: string, checked: boolean) => {
      if (!bridge || !runtimeState || selectionBusy) return;
      const current = runtimeState.selectedNodeIds;
      let nextIds: string[];
      if (checked) {
        if (current.includes(nodeId) || current.length >= MAX_SELECTED_RUNTIME_NODES) return;
        nextIds = [...current, nodeId];
      } else {
        if (!current.includes(nodeId) || current.length <= 1) return;
        nextIds = current.filter((id) => id !== nodeId);
      }
      const nextPrimary = nextIds.includes(runtimeState.activeTarget.hostId)
        ? runtimeState.activeTarget.hostId
        : nextIds[0]!;
      setSelectionBusy(true);
      setActionError("");
      setActionErrorCode(undefined);
      try {
        const res = await bridge.invoke<ShellRuntimeState>("shell.runtime.setSelection", {
          nodeIds: nextIds,
          primaryNodeId: nextPrimary,
          multiViewMode: runtimeState.multiViewMode,
        });
        if (mountedRef.current && res?.activeTarget) {
          commitState(res);
        } else {
          await fetchState();
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = formatVortexError(err);
        setActionError(msg);
        setActionErrorCode(extractErrorDetailCode(err));
        toast.push({ tone: "error", text: msg });
      } finally {
        if (mountedRef.current) setSelectionBusy(false);
      }
    },
    [bridge, commitState, fetchState, runtimeState, selectionBusy, toast],
  );

  const handleSetViewMode = useCallback(
    async (nextMode: MultiNodeViewMode) => {
      if (!bridge || !runtimeState || runtimeState.multiViewMode === nextMode) return;
      setActionError("");
      setActionErrorCode(undefined);
      try {
        const res = await bridge.invoke<ShellRuntimeState>("shell.runtime.setViewMode", {
          multiViewMode: nextMode,
        });
        if (mountedRef.current && res?.activeTarget) {
          commitState(res);
        } else {
          await fetchState();
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = formatVortexError(err);
        setActionError(msg);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, commitState, fetchState, runtimeState, toast],
  );

  const handleOpenWindow = useCallback(
    async (target: string, label: string) => {
      if (!bridge) return;
      setActionError("");
      try {
        const res = await bridge.invoke<boolean | { opened?: boolean }>("shell.runtime.openWindow", { target });
        if (!mountedRef.current) return;
        const ok =
          res === true || (typeof res === "object" && res !== null && (res as { opened?: unknown }).opened === true);
        if (!ok) {
          const msg = tr("sky.runtime.openWindowFailed", "当前环境无法打开「{name}」的新窗口。", { name: label });
          setActionError(msg);
          toast.push({ tone: "error", text: msg });
          return;
        }
        setOpen(false);
        toast.push({
          tone: "ok",
          text: tr("sky.runtime.openWindowToast", "已在新窗口打开「{name}」。", { name: label }),
        });
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = formatVortexError(err);
        setActionError(msg);
        toast.push({ tone: "error", text: msg });
      }
    },
    [bridge, toast],
  );

  const handleOpenLocalRemoteSettings = useCallback(async () => {
    if (bridge && runtimeState && runtimeState.activeTarget.hostId !== "local") {
      try {
        const next = await bridge.invoke<ShellRuntimeState>("shell.runtime.switch", {
          target: "local",
          keepMultiSelection: runtimeState.selectedNodeIds.length >= 2,
        });
        if (!mountedRef.current) return;
        if (next?.activeTarget?.hostId !== "local") {
          toast.push({
            tone: "error",
            text: tr("sky.runtime.switchLocalFailed", "未能切换回本机配置视图，请手动切回本机后开启远程接入。"),
          });
          return;
        }
        commitState(next);
      } catch (err) {
        if (!mountedRef.current) return;
        toast.push({ tone: "error", text: formatVortexError(err) });
        return;
      }
    }
    setOpen(false);
    onOpenRemoteSettings();
  }, [bridge, commitState, onOpenRemoteSettings, runtimeState, toast]);

  const handleCancelSwitch = useCallback(() => {
    switchAttemptRef.current += 1;
    setSwitchingTarget(null);
    if (capabilities.container === "electron") {
      const keepTarget =
        runtimeState?.activeTarget.kind === "remote" ? runtimeState.activeTarget.hostId : "local";
      void bridge
        ?.invoke("shell.runtime.switch", { target: keepTarget })
        .then(() => fetchState())
        .catch(() => undefined);
    } else {
      void bridge
        ?.invoke("shell.runtime.cancelSwitch", {})
        .then(() => fetchState())
        .catch(() => undefined);
    }
  }, [
    bridge,
    capabilities.container,
    fetchState,
    runtimeState?.activeTarget.hostId,
    runtimeState?.activeTarget.kind,
  ]);

  const handlePairSubmit = async () => {
    const trimmed = pairCode.trim();
    if (!bridge || !trimmed || pairingBusy) return;
    const effectiveCaps: ShellCapabilities = runtimeState?.capabilities ?? capabilities;
    const isElectronContainer =
      capabilities.container === "electron" && effectiveCaps.container === "electron";
    const requestMutual =
      isElectronContainer && pairMutual && codeMutualKind !== "one-way";
    const attempt = ++pairAttemptRef.current;
    setPairingBusy(true);
    setActionError("");
    setActionErrorCode(undefined);
    try {
      const res = await bridge.invoke<ShellRuntimePairResult>("shell.runtime.pair", {
        code: trimmed,
        ...(requestMutual ? { mutual: true } : {}),
      });
      if (!mountedRef.current || attempt !== pairAttemptRef.current) return;
      setPairCode("");
      setPairMutual(false);
      setPairOpen(false);
      await fetchState();
      setOpen(false);
      if (res?.mutualResult?.requested) {
        if (res.mutualResult.completed) {
          toast.push({
            tone: "ok",
            text: tr("sky.runtime.mutualPairedToast", "已完成双向互连配对，双方均可独立管理与解绑。"),
          });
        } else {
          toast.push({
            tone: "info",
            text: tr("sky.runtime.mutualPartialToast", "已单向连接至对方，但反向授权未完成。"),
          });
        }
      } else {
        toast.push({
          tone: "ok",
          text: tr("sky.runtime.pairedToast", "已成功配对并切换至新运行环境。"),
        });
      }
    } catch (err) {
      if (!mountedRef.current || attempt !== pairAttemptRef.current) return;
      const msg = formatVortexError(err);
      setActionError(msg);
      setActionErrorCode(extractErrorDetailCode(err));
      toast.push({ tone: "error", text: msg });
    } finally {
      if (mountedRef.current && attempt === pairAttemptRef.current) setPairingBusy(false);
    }
  };

  const handleRetry = useCallback(
    async (hostId?: string) => {
      if (!bridge) return;
      try {
        await bridge.invoke("shell.runtime.retry", hostId ? { hostId } : {});
        await fetchState();
      } catch (err) {
        toast.push({ tone: "error", text: formatVortexError(err) });
      }
    },
    [bridge, fetchState, toast],
  );

  if (!supported || !runtimeState) return null;

  const { activeTarget, boundNodes, selectedNodeIds, selectedTargets, multiViewMode } = runtimeState;
  const effectiveCaps: ShellCapabilities = runtimeState.capabilities ?? capabilities;
  const isRemote = activeTarget.kind === "remote";
  // UX-02 / BEAR-8 guardrail: Outer non-electron container MUST NEVER be promoted to electron by runtimeState.capabilities.
  const isElectronContainer =
    capabilities.container === "electron" && effectiveCaps.container === "electron";
  const canReturnLocal = isElectronContainer;
  const isMulti = selectedNodeIds.length >= 2;
  const selectedTargetById = new Map(selectedTargets.map((t) => [t.hostId, t]));
  const onlineSelectedCount = selectedTargets.filter((t) => t.status === "connected").length;
  const hasMultiIssue = isMulti && selectedTargets.some((t) => t.status === "offline" || t.status === "revoked");
  const displayName = targetDisplayName(activeTarget);
  const activeSlot = resolveNodeColorSlot(activeTarget.hostId, boundNodes);
  const tierText = isRemote && activeTarget.status === "connected" ? tierShortLabel(activeTarget.tier) : "";
  const pillTone: StatusTone = hasMultiIssue ? "waiting" : statusTone(activeTarget);
  const showRecoveryBanner =
    isRemote && (activeTarget.status === "offline" || activeTarget.status === "revoked");
  const modeShortLabel =
    multiViewMode === "overview"
      ? tr("sky.runtime.modeOverviewShort", "总览")
      : tr("sky.runtime.modeMergedShort", "混排");

  const nodeEntries: Array<{ hostId: string; alias: string; isLocal: boolean }> = [
    ...(canReturnLocal
      ? [{ hostId: "local", alias: tr("sky.runtime.localNode", "本机运行环境（Local）"), isLocal: true }]
      : []),
    ...boundNodes.map((node) => ({
      hostId: node.hostId,
      alias: node.hostAlias || node.hostId,
      isLocal: false,
    })),
  ];

  return (
    <>
      <button
        type="button"
        id="btn-sky-runtime"
        className={`sky-utility-btn sky-runtime-pill${isRemote && !isMulti ? " is-remote" : ""}${isMulti ? " is-multi" : ""}${hasMultiIssue ? " has-issue" : ""}`}
        data-runtime-switcher=""
        data-runtime-kind={activeTarget.kind}
        data-runtime-status={activeTarget.status}
        data-multi-selected={isMulti ? "true" : undefined}
        data-selected-count={selectedNodeIds.length}
        data-multi-view-mode={multiViewMode}
        data-tone={pillTone}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          isMulti
            ? tr("sky.runtime.switcherAria", "切换运行环境（当前：{name}）", {
                name: tr("sky.runtime.multiSelectedPill", "已选 {count} 台", { count: selectedNodeIds.length }),
              })
            : tr("sky.runtime.switcherAria", "切换运行环境（当前：{name}）", { name: displayName })
        }
        title={tr("sky.runtime.switcherTitle", "当前运行环境：{name} · 点击切换或配对远程节点", {
          name: isMulti
            ? tr("sky.runtime.multiSelectedPill", "已选 {count} 台", { count: selectedNodeIds.length })
            : displayName,
        })}
        onClick={() => {
          setActionError("");
          setActionErrorCode(undefined);
          setOpen((prev) => !prev);
        }}
      >
        {isMulti ? (
          <>
            <span className="sky-runtime-dot-stack" aria-hidden="true">
              {selectedNodeIds.slice(0, 4).map((id) => (
                <span
                  key={id}
                  className="sky-runtime-node-dot sky-runtime-node-dot--sm"
                  data-node-slot={resolveNodeColorSlot(id, boundNodes)}
                />
              ))}
            </span>
            <span className="sky-runtime-name">
              {tr("sky.runtime.multiSelectedPill", "已选 {count} 台", { count: selectedNodeIds.length })}
            </span>
            <span className="sky-runtime-tier">{modeShortLabel}</span>
          </>
        ) : (
          <>
            <span
              className="sky-runtime-dot sky-runtime-node-dot"
              data-tone={pillTone}
              data-node-slot={activeSlot}
              aria-hidden="true"
            />
            <span className="sky-runtime-name">{displayName}</span>
            {tierText ? <span className="sky-runtime-tier">{tierText}</span> : null}
          </>
        )}
      </button>

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="sky-runtime-popover"
            style={popoverPos ? { top: `${popoverPos.top}px`, left: `${popoverPos.left}px`, right: "auto" } : undefined}
            role="dialog"
            aria-modal="false"
            aria-label={tr("sky.runtime.popoverTitle", "运行环境切换")}
            data-runtime-popover=""
            data-dialog-stack-layer="true"
            tabIndex={-1}
          >
            <div className="sky-runtime-popover-head">
              <strong className="sky-runtime-popover-title">
                {tr("sky.runtime.popoverTitle", "运行环境切换")}
              </strong>
              <StatusBadge tone={pillTone}>
                {isMulti
                  ? tr("sky.runtime.multiOnlineCount", "{online}/{total} 在线", {
                      online: onlineSelectedCount,
                      total: selectedTargets.length,
                    })
                  : activeTarget.status === "connected"
                    ? isRemote
                      ? tr("sky.runtime.statusConnectedRemote", "已连接远程")
                      : tr("sky.runtime.statusConnectedLocal", "本机运行中")
                    : activeTarget.status === "probing"
                      ? tr("sky.runtime.statusProbing", "正在连接…")
                      : activeTarget.status === "revoked"
                        ? tr("sky.runtime.statusRevoked", "已被解绑")
                        : tr("sky.runtime.statusOffline", "远程离线")}
              </StatusBadge>
            </div>

            {isMulti ? (
              <div
                className="sky-runtime-mode-switch"
                role="group"
                aria-label={tr("sky.runtime.popoverTitle", "运行环境切换")}
              >
                <button
                  type="button"
                  className={`sky-runtime-mode-btn${multiViewMode === "merged" ? " is-active" : ""}`}
                  data-action="runtime-view-merged"
                  aria-pressed={multiViewMode === "merged"}
                  onClick={() => void handleSetViewMode("merged")}
                >
                  {tr("sky.runtime.modeMergedLabel", "同屏混排")}
                </button>
                <button
                  type="button"
                  className={`sky-runtime-mode-btn${multiViewMode === "overview" ? " is-active" : ""}`}
                  data-action="runtime-view-overview"
                  aria-pressed={multiViewMode === "overview"}
                  onClick={() => void handleSetViewMode("overview")}
                >
                  {tr("sky.runtime.modeOverviewLabel", "多机总览与审批")}
                </button>
              </div>
            ) : nodeEntries.length >= 2 ? (
              <p className="sky-runtime-multi-hint">
                {tr("sky.runtime.multiSelectHint", "勾选多台运行环境可同屏混排或总览审批（最多 8 台）")}
              </p>
            ) : null}

            {actionError ? (
              <Notice
                tone="error"
                text={actionError}
                actions={
                  actionErrorCode === "MOBILE_GATEWAY_DISABLED" ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="runtime-open-local-remote-settings"
                      onClick={() => void handleOpenLocalRemoteSettings()}
                    >
                      {tr("sky.runtime.openLocalRemoteSettings", "前往本机远程接入设置")}
                    </Button>
                  ) : undefined
                }
              />
            ) : null}

            <div className="sky-runtime-list" role="listbox" aria-label={tr("sky.runtime.listAria", "可用运行环境")}>
              {nodeEntries.map((entry) => {
                const slot = resolveNodeColorSlot(entry.hostId, boundNodes);
                const isSelected = selectedNodeIds.includes(entry.hostId);
                const isPrimary = activeTarget.hostId === entry.hostId;
                const snap = selectedTargetById.get(entry.hostId);
                const statusMeta = nodeStatusText(snap);
                const isRevoked = snap?.status === "revoked";
                const busy = switchingTarget === entry.hostId;
                const checkboxDisabled =
                  selectionBusy ||
                  Boolean(switchingTarget) ||
                  (isSelected && selectedNodeIds.length <= 1) ||
                  (!isSelected && selectedNodeIds.length >= MAX_SELECTED_RUNTIME_NODES);
                const shortLabel = entry.isLocal ? tr("sky.runtime.localShort", "本机") : entry.alias;
                return (
                  <div
                    key={entry.hostId}
                    className={`sky-runtime-item-row${isSelected ? " is-selected" : ""}${isPrimary ? " is-active" : ""}`}
                    data-runtime-row={entry.hostId}
                    data-node-slot={slot}
                  >
                    <label className="sky-runtime-item-check">
                      <input
                        type="checkbox"
                        data-action="runtime-select-toggle"
                        data-node-id={entry.hostId}
                        aria-label={tr("sky.runtime.selectNodeAria", "勾选运行环境 {name}", { name: shortLabel })}
                        checked={isSelected}
                        disabled={checkboxDisabled}
                        onChange={(e) => void handleToggleNodeSelection(entry.hostId, e.target.checked)}
                      />
                    </label>
                    <button
                      type="button"
                      className="sky-runtime-item-btn"
                      data-runtime-option={entry.hostId}
                      disabled={isMulti ? checkboxDisabled : busy || isRevoked}
                      onClick={() => {
                        if (isMulti) {
                          void handleToggleNodeSelection(entry.hostId, !isSelected);
                        } else {
                          void handleSwitch(entry.hostId);
                        }
                      }}
                    >
                      <span className="sky-runtime-node-dot" data-node-slot={slot} aria-hidden="true" />
                      <span className="sky-runtime-item-info">
                        <span className="sky-runtime-item-name">{entry.alias}</span>
                        <span className="sky-runtime-item-sub" data-tone={statusMeta.tone}>
                          {busy
                            ? tr("sky.runtime.switching", "切换中…")
                            : isPrimary && isMulti
                              ? `${tr("sky.runtime.primaryBadge", "当前配置节点")}${statusMeta.label ? ` · ${statusMeta.label}` : ""}`
                              : isPrimary
                                ? (entry.isLocal ? tr("sky.runtime.currentBadge", "当前") : tierText || tr("sky.runtime.currentBadge", "当前"))
                                : isSelected
                                  ? statusMeta.label || tr("sky.runtime.currentBadge", "当前")
                                  : tr("sky.runtime.switchBtn", "切换")}
                        </span>
                      </span>
                    </button>
                    <div className="sky-runtime-item-controls">
                      {isSelected && snap?.status === "offline" ? (
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="runtime-node-retry"
                          onClick={() => void handleRetry(entry.hostId)}
                        >
                          {tr("sky.runtime.retryNow", "立即重连")}
                        </Button>
                      ) : null}
                      {isMulti ? (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={busy || isRevoked}
                          data-action="runtime-solo-switch"
                          onClick={() => void handleSwitch(entry.hostId)}
                        >
                          {tr("sky.runtime.soloBtn", "仅看此机")}
                        </Button>
                      ) : null}
                      {canReturnLocal ? (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={isRevoked}
                          data-action="runtime-open-window"
                          title={tr("sky.runtime.openWindowTitle", "在新窗口打开该运行环境")}
                          onClick={() => void handleOpenWindow(entry.hostId, shortLabel)}
                        >
                          {tr("sky.runtime.openWindowBtn", "新窗口")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {switchingTarget && switchingTarget !== "local" ? (
              <div className="sky-runtime-switching-bar">
                <span>{tr("sky.runtime.probingNode", "正在安全连接目标运行环境…")}</span>
                <Button size="small" variant="quiet" data-action="cancel-runtime-switch" onClick={handleCancelSwitch}>
                  {tr("sky.runtime.cancelSwitch", "取消切换")}
                </Button>
              </div>
            ) : null}

            {pairOpen ? (
              <div className="sky-runtime-pair-box">
                <textarea
                  className="sky-mobile-textarea sky-mobile-code"
                  data-field="runtime-pair-code"
                  rows={3}
                  disabled={pairingBusy}
                  value={pairCode}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (next.trim() !== pairCode.trim()) setPairMutual(false);
                    setPairCode(next);
                  }}
                  placeholder={tr("sky.runtime.pairPlaceholder", "粘贴目标运行环境的一次性配对码")}
                />
                {canReturnLocal ? (
                  <>
                    <label
                      className={`sky-runtime-mutual-opt${codeMutualKind === "one-way" ? " is-disabled" : ""}`}
                    >
                      <input
                        type="checkbox"
                        data-field="runtime-pair-mutual"
                        checked={pairMutual && codeMutualKind !== "one-way"}
                        disabled={pairingBusy || codeMutualKind === "one-way"}
                        onChange={(e) => setPairMutual(e.target.checked)}
                      />
                      <span>{tr("sky.runtime.mutualPairToggle", "同时建立反向授权（让对方也能连接本机）")}</span>
                    </label>
                    <p className="sky-runtime-mutual-hint">
                      {codeMutualKind === "one-way"
                        ? tr("sky.runtime.mutualPairOneWayOnly", "该配对码仅授予单向访问，对方未开启双向互连许可。")
                        : tr(
                            "sky.runtime.mutualPairHint",
                            "默认关闭（单向访问）。勾选前需先开启本机远程接入总开关，互连后双方可随时独立踢下线。",
                          )}
                    </p>
                  </>
                ) : null}
                <div className="sky-runtime-popover-actions">
                  <Button
                    size="small"
                    variant="primary"
                    busy={pairingBusy}
                    disabled={pairingBusy || !pairCode.trim()}
                    data-action="runtime-pair-submit"
                    onClick={() => void handlePairSubmit()}
                  >
                    {tr("sky.runtime.pairSubmit", "验证并切换")}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={pairingBusy}
                    data-action="runtime-pair-cancel"
                    onClick={() => {
                      if (pairingBusy) return;
                      setPairCode("");
                      setPairMutual(false);
                      setPairOpen(false);
                    }}
                  >
                    {tr("sky.settings.remoteCancel", "取消")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="sky-runtime-popover-actions">
                <Button
                  size="small"
                  variant="primary"
                  data-action="runtime-open-pair"
                  onClick={() => {
                    if (!isElectronContainer) {
                      setOpen(false);
                      void bridge?.invoke("shell.runtime.openPairing", {}).catch(() => {
                        setPairCode("");
                        setPairMutual(false);
                        setPairOpen(true);
                      });
                    } else {
                      setPairCode("");
                      setPairMutual(false);
                      setPairOpen(true);
                    }
                  }}
                >
                  {tr("sky.runtime.pairNew", "配对远程节点")}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  data-action="runtime-open-settings"
                  onClick={() => {
                    setOpen(false);
                    onOpenRemoteSettings();
                  }}
                >
                  {tr("sky.runtime.manageSettings", "远程接入设置")}
                </Button>
              </div>
            )}
          </div>
        </PopoverPortal>
      )}

      {showRecoveryBanner
        ? (() => {
            const recoveryBanner = (
              <div
                className={`sky-runtime-banner${activeTarget.status === "revoked" ? " is-revoked" : ""}`}
                role="alert"
                data-runtime-recovery-banner=""
              >
                <span className="sky-runtime-banner-copy">
                  {activeTarget.status === "revoked"
                    ? tr("sky.runtime.revokedBanner", "当前操作端已被远程节点「{name}」踢下线解绑，请切回本机或重新配对。", {
                        name: activeTarget.hostAlias || activeTarget.hostId,
                      })
                    : tr("sky.runtime.offlineBanner", "与远程运行环境「{name}」的连接已断开，正在尝试重连。", {
                        name: activeTarget.hostAlias || activeTarget.hostId,
                      })}
                </span>
                <div className="sky-runtime-banner-actions">
                  {canReturnLocal ? (
                    <Button
                      size="small"
                      variant="primary"
                      data-action="runtime-switch-back-local"
                      onClick={() => void handleSwitch("local")}
                    >
                      {tr("sky.runtime.switchBackLocal", "一键切回本机")}
                    </Button>
                  ) : null}
                  {activeTarget.status !== "revoked" ? (
                    <Button size="small" variant="default" data-action="runtime-retry" onClick={() => void handleRetry()}>
                      {tr("sky.runtime.retryNow", "立即重连")}
                    </Button>
                  ) : (
                    <Button
                      size="small"
                      variant="default"
                      onClick={() => {
                        setOpen(true);
                        setPairMutual(false);
                        setPairOpen(true);
                      }}
                    >
                      {tr("sky.runtime.pairAgain", "重新配对")}
                    </Button>
                  )}
                </div>
              </div>
            );
            return renderBannerPortal ? renderBannerPortal(recoveryBanner) : recoveryBanner;
          })()
        : null}
    </>
  );
}
