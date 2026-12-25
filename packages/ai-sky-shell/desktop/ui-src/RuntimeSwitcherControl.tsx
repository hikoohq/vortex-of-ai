import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  SHELL_RUNTIME_CHANGED_EVENT,
  type BoundHostProfile,
  type ConnectionTier,
  type RuntimeTargetSnapshot,
  type ShellCapabilities,
  type ShellRuntimeChanged,
  type ShellRuntimeState,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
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
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";

export interface RuntimeSwitcherControlProps {
  renderBannerPortal?: (banner: ReactNode) => ReactNode;
  onOpenRemoteSettings: () => void;
  onRuntimeSwitched?: (state: ShellRuntimeChanged) => void;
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

function statusTone(target: RuntimeTargetSnapshot | null): StatusTone {
  if (!target) return "ok";
  if (target.status === "connected") return target.kind === "remote" ? "info" : "ok";
  if (target.status === "probing") return "waiting";
  if (target.status === "revoked") return "error";
  return "waiting";
}

export function RuntimeSwitcherControl({
  renderBannerPortal,
  onOpenRemoteSettings,
  onRuntimeSwitched,
}: RuntimeSwitcherControlProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const toast = usePaperToast();

  const [runtimeState, setRuntimeState] = useState<ShellRuntimeState | null>(null);
  const [supported, setSupported] = useState(false);
  const [open, setOpen] = useState(false);
  const [switchingTarget, setSwitchingTarget] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [pairCode, setPairCode] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const switchAttemptRef = useRef(0);
  const pairAttemptRef = useRef(0);
  const stateSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const prevHostIdRef = useRef<string | null>(null);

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
      setRuntimeState(state);
      prevHostIdRef.current = state.activeTarget.hostId;
    } catch {
      if (mountedRef.current && seq === stateSeqRef.current) setSupported(false);
    }
  }, [bridge]);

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
      setRuntimeState((prev) => ({
        activeTarget: payload.activeTarget,
        capabilities: payload.capabilities ?? prev?.capabilities ?? capabilities,
        boundNodes: Array.isArray(payload.boundNodes) ? payload.boundNodes : (prev?.boundNodes ?? []),
      }));
      if (changedHost) {
        onRuntimeSwitched?.({
          activeTarget: payload.activeTarget,
          capabilities: payload.capabilities ?? capabilities,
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

  const handleSwitch = useCallback(
    async (target: string) => {
      if (!bridge) return;
      const attempt = ++switchAttemptRef.current;
      setSwitchingTarget(target);
      setActionError("");
      try {
        await bridge.invoke("shell.runtime.switch", { target });
        if (!mountedRef.current || attempt !== switchAttemptRef.current) return;
        await fetchState();
        setOpen(false);
      } catch (err) {
        if (!mountedRef.current || attempt !== switchAttemptRef.current) return;
        const msg = formatVortexError(err);
        setActionError(msg);
        toast.push({ tone: "error", text: msg });
      } finally {
        if (mountedRef.current && attempt === switchAttemptRef.current) {
          setSwitchingTarget(null);
        }
      }
    },
    [bridge, fetchState, toast],
  );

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
    const attempt = ++pairAttemptRef.current;
    setPairingBusy(true);
    setActionError("");
    try {
      await bridge.invoke("shell.runtime.pair", { code: trimmed });
      if (!mountedRef.current || attempt !== pairAttemptRef.current) return;
      setPairCode("");
      setPairOpen(false);
      await fetchState();
      setOpen(false);
      toast.push({
        tone: "ok",
        text: tr("sky.runtime.pairedToast", "已成功配对并切换至新运行环境。"),
      });
    } catch (err) {
      if (!mountedRef.current || attempt !== pairAttemptRef.current) return;
      const msg = formatVortexError(err);
      setActionError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      if (mountedRef.current && attempt === pairAttemptRef.current) setPairingBusy(false);
    }
  };

  const handleRetry = useCallback(async () => {
    if (!bridge) return;
    try {
      await bridge.invoke("shell.runtime.retry", {});
      await fetchState();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    }
  }, [bridge, fetchState, toast]);

  if (!supported || !runtimeState) return null;

  const { activeTarget, boundNodes } = runtimeState;
  const effectiveCaps: ShellCapabilities = runtimeState.capabilities ?? capabilities;
  const isRemote = activeTarget.kind === "remote";
  const canReturnLocal = effectiveCaps.container === "electron";
  const displayName = isRemote
    ? activeTarget.hostAlias || activeTarget.hostId
    : tr("sky.runtime.localShort", "本机");
  const tierText = isRemote && activeTarget.status === "connected" ? tierShortLabel(activeTarget.tier) : "";
  const pillTone = statusTone(activeTarget);
  const showRecoveryBanner =
    isRemote && (activeTarget.status === "offline" || activeTarget.status === "revoked");

  return (
    <>
      <button
        type="button"
        id="btn-sky-runtime"
        className={`sky-utility-btn sky-runtime-pill${isRemote ? " is-remote" : ""}`}
        data-runtime-switcher=""
        data-runtime-kind={activeTarget.kind}
        data-runtime-status={activeTarget.status}
        data-tone={pillTone}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={tr("sky.runtime.switcherAria", "切换运行环境（当前：{name}）", { name: displayName })}
        title={tr("sky.runtime.switcherTitle", "当前运行环境：{name} · 点击切换或配对远程节点", {
          name: displayName,
        })}
        onClick={() => {
          setActionError("");
          setOpen((prev) => !prev);
        }}
      >
        <span className="sky-runtime-dot" data-tone={pillTone} aria-hidden="true" />
        <span className="sky-runtime-name">{displayName}</span>
        {tierText ? <span className="sky-runtime-tier">{tierText}</span> : null}
      </button>

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="sky-runtime-popover"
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
                {activeTarget.status === "connected"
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

            {actionError ? <Notice tone="error" text={actionError} /> : null}

            <div className="sky-runtime-list" role="listbox" aria-label={tr("sky.runtime.listAria", "可用运行环境")}>
              {canReturnLocal ? (
                <button
                  type="button"
                  className={`sky-runtime-item${!isRemote ? " is-active" : ""}`}
                  data-runtime-option="local"
                  disabled={switchingTarget === "local"}
                  onClick={() => void handleSwitch("local")}
                >
                  <span className="sky-runtime-item-main">
                    <span className="sky-runtime-dot" data-tone="ok" aria-hidden="true" />
                    <span className="sky-runtime-item-name">
                      {tr("sky.runtime.localNode", "本机运行环境（Local）")}
                    </span>
                  </span>
                  <span className="sky-runtime-item-meta">
                    {!isRemote
                      ? tr("sky.runtime.currentBadge", "当前")
                      : switchingTarget === "local"
                        ? tr("sky.runtime.switching", "切换中…")
                        : tr("sky.runtime.switchBtn", "切换")}
                  </span>
                </button>
              ) : null}

              {boundNodes.map((node) => {
                const selected = isRemote && activeTarget.hostId === node.hostId;
                const busy = switchingTarget === node.hostId;
                return (
                  <button
                    key={node.hostId}
                    type="button"
                    className={`sky-runtime-item${selected ? " is-active" : ""}`}
                    data-runtime-option={node.hostId}
                    disabled={busy}
                    onClick={() => void handleSwitch(node.hostId)}
                  >
                    <span className="sky-runtime-item-main">
                      <span
                        className="sky-runtime-dot"
                        data-tone={selected ? pillTone : "idle"}
                        aria-hidden="true"
                      />
                      <span className="sky-runtime-item-name">{node.hostAlias || node.hostId}</span>
                    </span>
                    <span className="sky-runtime-item-meta">
                      {busy
                        ? tr("sky.runtime.switching", "切换中…")
                        : selected
                          ? tierText || tr("sky.runtime.currentBadge", "当前")
                          : tr("sky.runtime.switchBtn", "切换")}
                    </span>
                  </button>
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
                  value={pairCode}
                  onChange={(e) => setPairCode(e.target.value)}
                  placeholder={tr("sky.runtime.pairPlaceholder", "粘贴目标运行环境的一次性配对码")}
                />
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
                    onClick={() => {
                      pairAttemptRef.current += 1;
                      setPairingBusy(false);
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
                    if (effectiveCaps.container !== "electron") {
                      setOpen(false);
                      void bridge?.invoke("shell.runtime.openPairing", {}).catch(() => setPairOpen(true));
                    } else {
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
