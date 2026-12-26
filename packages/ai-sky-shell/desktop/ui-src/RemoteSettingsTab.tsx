import { useCallback, useEffect, useRef, useState } from "react";
import {
  RUNTIME_ACTIVITY_CHANGED_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  type BoundHostProfile,
  type ConnectionTier,
  type RemoteDeviceStatus,
  type RemoteGatewayConfigPatch,
  type RemoteGatewayStatus,
  type RemotePairingResult,
  type RuntimeActivityStatus,
  type ShellRuntimePairResult,
  type ShellRuntimeState,
} from "@hikoo-core/ai-law-contracts";
import { copyTextToClipboard, i18n, tr } from "@hikoo-core/ai-weaver-ui";
import {
  AutoSaveBadge,
  Button,
  Notice,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { inspectPairingCodeMutualFlag } from "./RuntimeSwitcherControl.js";
import { coreCall } from "./types.js";

export interface RemoteSettingsTabProps {
  active: boolean;
}

const LOCK_ICON = (
  <svg
    className="sky-lock-icon"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.6" />
    <path d="M5.4 7.2V5.2a2.6 2.6 0 0 1 5.2 0v2" />
  </svg>
);

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatTimestamp(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = i18n.get();
  return d.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function shortFingerprint(id?: string): string {
  if (!id) return "—";
  if (id.length <= 18) return id;
  return `${id.slice(0, 12)}…${id.slice(-4)}`;
}

function isLoopbackWsUrl(url: string): boolean {
  return /^wss?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url.trim());
}

function patchInvalidatesPairing(patch: RemoteGatewayConfigPatch): boolean {
  return (
    patch.enabled === false ||
    patch.hostAlias !== undefined ||
    patch.listenHost !== undefined ||
    patch.port !== undefined ||
    patch.privateNet !== undefined ||
    patch.relayUrl !== undefined
  );
}

function tierBadge(tier?: ConnectionTier): { tone: StatusTone; label: string } {
  switch (tier) {
    case "lan":
      return { tone: "ok", label: tr("sky.settings.remoteTierLan", "局域网直连") };
    case "private":
      return { tone: "info", label: tr("sky.settings.remoteTierPrivate", "私网直连") };
    case "relay":
      return { tone: "working", label: tr("sky.settings.remoteTierRelay", "安全中继") };
    default:
      return { tone: "idle", label: tr("sky.settings.remoteTierIdleInbound", "未连入本机") };
  }
}

function relayStateBadge(state?: RemoteGatewayStatus["relayState"]): { tone: StatusTone; label: string } {
  switch (state) {
    case "connected":
      return { tone: "ok", label: tr("sky.settings.remoteRelayConnected", "已连接") };
    case "reconnecting":
      return { tone: "waiting", label: tr("sky.settings.remoteRelayReconnecting", "重连中") };
    case "disabled":
      return { tone: "idle", label: tr("sky.settings.remoteRelayDisabled", "未启用") };
    default:
      return { tone: "idle", label: tr("sky.settings.remoteRelayUnconfigured", "未配置") };
  }
}

export function RemoteSettingsTab({ active }: RemoteSettingsTabProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();

  const [status, setStatus] = useState<RemoteGatewayStatus | null>(null);
  const [devices, setDevices] = useState<RemoteDeviceStatus[]>([]);
  const [activity, setActivity] = useState<RuntimeActivityStatus | null>(null);
  const [pairing, setPairing] = useState<RemotePairingResult | null>(null);
  const [allowMutual, setAllowMutual] = useState(false);
  const [pairingAllowMutual, setPairingAllowMutual] = useState(false);
  const [runtimeState, setRuntimeState] = useState<ShellRuntimeState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [aliasInput, setAliasInput] = useState("");
  const [portInput, setPortInput] = useState("");
  const [privateNetInput, setPrivateNetInput] = useState("");
  const [relayUrlInput, setRelayUrlInput] = useState("");
  const [bindBoxOpen, setBindBoxOpen] = useState(false);
  const [bindCodeInput, setBindCodeInput] = useState("");
  const [bindMutual, setBindMutual] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [removingNodeId, setRemovingNodeId] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [nodeHydrating, setNodeHydrating] = useState(true);
  const [saving, setSaving] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [formError, setFormError] = useState("");
  const [sleepSaving, setSleepSaving] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const saveEpochRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedRef = useRef(false);
  const activeNodeId = bridge?.nodeId ?? "local";
  const lastNodeIdRef = useRef<string>(activeNodeId);
  const pairingBaselineDeviceIdsRef = useRef<Set<string> | null>(null);
  const pairingRef = useRef<RemotePairingResult | null>(null);
  pairingRef.current = pairing;

  const isViewingRemote = capabilities.runtimeLocation === "remote";

  const resetForNodeChange = useCallback((nextNodeId: string) => {
    lastNodeIdRef.current = nextNodeId;
    reqSeqRef.current += 1;
    saveEpochRef.current += 1;
    hydratedRef.current = false;
    pairingBaselineDeviceIdsRef.current = null;
    setLoading(true);
    setNodeHydrating(true);
    setSaving(false);
    setStatus(null);
    setDevices([]);
    setActivity(null);
    setPairing(null);
    setAllowMutual(false);
    setPairingAllowMutual(false);
    setBindMutual(false);
    setConfirmRevokeId(null);
    setLoadError("");
    setFormError("");
    setAliasInput("");
    setPortInput("");
    setPrivateNetInput("");
    setRelayUrlInput("");
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const syncFormFields = useCallback((next: RemoteGatewayStatus) => {
    setAliasInput(next.hostAlias ?? "");
    setPortInput(next.port ? String(next.port) : "");
    setPrivateNetInput((next.privateNet ?? []).join("\n"));
    setRelayUrlInput(next.relayUrl ?? "");
  }, []);

  const refreshAll = useCallback(
    async (syncInputs = false) => {
      if (!bridge) return;
      const seq = ++reqSeqRef.current;
      const expectedNodeId = bridge.nodeId ?? "local";
      try {
        const [cfg, devList, act, rtState] = await Promise.all([
          coreCall<RemoteGatewayStatus>(bridge, "remote.config.get", {}),
          coreCall<RemoteDeviceStatus[]>(bridge, "remote.devices.list", {}),
          coreCall<RuntimeActivityStatus>(bridge, "activity.status", {}).catch(() => null),
          bridge.invoke<ShellRuntimeState>("shell.runtime.getState", {}).catch(() => null),
        ]);
        if (!mountedRef.current || seq !== reqSeqRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        const nextDevices = Array.isArray(devList) ? devList : [];
        setStatus(cfg);
        setDevices(nextDevices);
        if (act) setActivity(act);
        if (rtState) setRuntimeState(rtState);
        if (syncInputs || !hydratedRef.current) {
          hydratedRef.current = true;
          syncFormFields(cfg);
        }
        setNodeHydrating(false);
        if (!cfg.enabled) {
          setPairing(null);
          pairingBaselineDeviceIdsRef.current = null;
        } else if (pairingRef.current && pairingBaselineDeviceIdsRef.current) {
          const baseline = pairingBaselineDeviceIdsRef.current;
          const newlyPaired = nextDevices.some((d) => !baseline.has(d.deviceId));
          if (newlyPaired) {
            setPairing(null);
            pairingBaselineDeviceIdsRef.current = null;
            toast.push({
              tone: "ok",
              text: tr(
                "sky.settings.remotePairingCompletedToast",
                "新操作端已完成配对，当前一次性配对码已自动失效。",
              ),
            });
          }
        }
        setLoadError("");
      } catch (err) {
        if (!mountedRef.current || seq !== reqSeqRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        setLoadError(formatVortexError(err));
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current && lastNodeIdRef.current === expectedNodeId) {
          setLoading(false);
        }
      }
    },
    [bridge, syncFormFields, toast],
  );

  // BULL-1: Always clear cached config & inputs on runtime node change, even while this tab is hidden.
  useEffect(() => {
    if (lastNodeIdRef.current !== activeNodeId) {
      resetForNodeChange(activeNodeId);
    }
  }, [activeNodeId, resetForNodeChange]);

  useEffect(() => {
    if (!active || !bridge) return;
    void refreshAll(!hydratedRef.current);
  }, [active, bridge, activeNodeId, refreshAll]);

  useUiEvent(RUNTIME_ACTIVITY_CHANGED_EVENT, (payload) => {
    if (!mountedRef.current || !payload || typeof payload !== "object") return;
    const next = payload as Partial<RuntimeActivityStatus>;
    if (typeof next.hasActiveWork === "boolean") {
      setActivity({
        hasActiveWork: next.hasActiveWork,
        activeSessions: typeof next.activeSessions === "number" ? next.activeSessions : 0,
        updatedAt: typeof next.updatedAt === "string" ? next.updatedAt : new Date().toISOString(),
      });
    }
  });

  useUiEvent(SHELL_RUNTIME_CHANGED_EVENT, (payload) => {
    if (!mountedRef.current) return;
    const ev = payload && typeof payload === "object" ? (payload as { activeTarget?: { hostId?: string } }) : null;
    const nextNodeId = ev?.activeTarget?.hostId ?? bridge?.nodeId ?? "local";
    if (nextNodeId !== lastNodeIdRef.current) {
      resetForNodeChange(nextNodeId);
      if (active) void refreshAll(true);
      return;
    }
    if (!active) return;
    void refreshAll(false);
  });

  useUiEvent("throne.reconnected", () => {
    if (!mountedRef.current || !active) return;
    void refreshAll(false);
  });

  useEffect(() => {
    if (!pairing) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= pairing.expiresAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [pairing]);

  const needsLivePoll = Boolean(
    active &&
      bridge &&
      ((pairing && nowMs < pairing.expiresAt) ||
        (status?.enabled && status.relayState === "reconnecting")),
  );
  useEffect(() => {
    if (!needsLivePoll) return;
    const timer = setInterval(() => {
      void refreshAll(false);
    }, 4000);
    return () => clearInterval(timer);
  }, [needsLivePoll, refreshAll]);

  const applyConfigPatch = useCallback(
    async (patch: RemoteGatewayConfigPatch, successMessage?: string, syncInputs = false) => {
      if (!bridge || saving || nodeHydrating || !status) return;
      const epoch = saveEpochRef.current;
      const expectedNodeId = lastNodeIdRef.current;
      setSaving(true);
      setFormError("");
      try {
        const next = await coreCall<RemoteGatewayStatus>(
          bridge,
          "remote.config.update",
          patch as Record<string, unknown>,
        );
        if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        setStatus(next);
        if (syncInputs) syncFormFields(next);
        if (!next.enabled || patchInvalidatesPairing(patch)) {
          setPairing(null);
          pairingBaselineDeviceIdsRef.current = null;
        }
        if (successMessage) toast.push({ tone: "ok", text: successMessage });
      } catch (err) {
        if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        const msg = formatVortexError(err);
        setFormError(msg);
        toast.push({ tone: "error", text: msg });
      } finally {
        if (mountedRef.current && epoch === saveEpochRef.current) setSaving(false);
      }
    },
    [bridge, nodeHydrating, saving, status, syncFormFields, toast],
  );

  const handleSaveHostAndNetwork = async () => {
    if (nodeHydrating || !status) return;
    const alias = aliasInput.trim();
    if (!alias || alias.length > 32) {
      setFormError(tr("sky.settings.remoteAliasInvalid", "节点别名需为 1–32 个字符。"));
      return;
    }

    let port: number | null = null;
    const portText = portInput.trim();
    if (portText) {
      const parsed = Number(portText);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        setFormError(tr("sky.settings.remotePortInvalid", "监听端口须为 1–65535 之间的整数，留空则自动分配。"));
        return;
      }
      port = parsed;
    }

    const privateNet = privateNetInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const url of privateNet) {
      if (!/^wss?:\/\//i.test(url)) {
        setFormError(tr("sky.settings.remotePrivateUrlInvalid", "自定义私网地址须以 ws:// 或 wss:// 开头。"));
        return;
      }
    }

    const relayTrimmed = relayUrlInput.trim();
    if (relayTrimmed && !/^(?:https?|wss?):\/\//i.test(relayTrimmed)) {
      setFormError(
        tr("sky.settings.remoteRelayUrlInvalid", "中继地址须以 http://、https://、ws:// 或 wss:// 开头。"),
      );
      return;
    }

    await applyConfigPatch(
      {
        hostAlias: alias,
        port,
        privateNet,
        relayUrl: relayTrimmed ? relayTrimmed : null,
      },
      tr("sky.settings.remoteSaved", "远程接入配置已保存。"),
      true,
    );
  };

  const handleCreatePairing = async () => {
    if (!bridge || pairingBusy) return;
    const requestAllowMutual =
      capabilities.container === "electron" && capabilities.runtimeLocation === "local" && allowMutual;
    setPairingBusy(true);
    try {
      const res = await coreCall<RemotePairingResult>(
        bridge,
        "remote.pairing.create",
        requestAllowMutual ? { allowMutual: true } : {},
      );
      if (!mountedRef.current) return;
      pairingBaselineDeviceIdsRef.current = new Set(devices.map((d) => d.deviceId));
      setPairing(res);
      setPairingAllowMutual(requestAllowMutual);
      setCopiedCode(false);
      setNowMs(Date.now());
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setPairingBusy(false);
    }
  };

  const handleCancelPairing = async () => {
    if (!bridge || pairingBusy) return;
    setPairingBusy(true);
    try {
      await coreCall(bridge, "remote.pairing.cancel", {});
      if (!mountedRef.current) return;
      setPairing(null);
      pairingBaselineDeviceIdsRef.current = null;
      toast.push({ tone: "ok", text: tr("sky.settings.remotePairingCancelled", "已作废当前一次性配对码。") });
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setPairingBusy(false);
    }
  };

  const handleCopyPairingCode = async () => {
    if (!pairing) return;
    const ok = await copyTextToClipboard(pairing.code);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedCode(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedCode(false);
      }, 2000);
    } else {
      toast.push({ tone: "error", text: tr("sky.settings.remoteCopyFailed", "写入剪贴板失败，请手动复制配对码。") });
    }
  };

  const handleRevokeDevice = async (deviceId: string) => {
    if (!bridge || revokingId) return;
    setRevokingId(deviceId);
    try {
      await coreCall(bridge, "remote.devices.revoke", { deviceId });
      if (!mountedRef.current) return;
      setConfirmRevokeId(null);
      toast.push({ tone: "ok", text: tr("sky.settings.remoteRevokedToast", "已踢下线并作废该操作端访问权限。") });
      await refreshAll(false);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setRevokingId(null);
    }
  };

  const bindCodeMutualKind = inspectPairingCodeMutualFlag(bindCodeInput);
  useEffect(() => {
    if (bindCodeMutualKind === "one-way" && bindMutual) {
      setBindMutual(false);
    }
  }, [bindCodeMutualKind, bindMutual]);

  const handleBindRemoteNode = async () => {
    const trimmed = bindCodeInput.trim();
    if (!bridge || !trimmed || bindingBusy) return;
    const requestMutual =
      capabilities.container === "electron" && bindMutual && bindCodeMutualKind !== "one-way";
    setBindingBusy(true);
    try {
      const res = await bridge.invoke<ShellRuntimePairResult>("shell.runtime.pair", {
        code: trimmed,
        ...(requestMutual ? { mutual: true } : {}),
      });
      if (!mountedRef.current) return;
      setBindCodeInput("");
      setBindMutual(false);
      setBindBoxOpen(false);
      if (res?.mutualResult?.requested) {
        toast.push({
          tone: res.mutualResult.completed ? "ok" : "info",
          text: res.mutualResult.completed
            ? tr("sky.runtime.mutualPairedToast", "已完成双向互连配对，双方均可独立管理与解绑。")
            : tr("sky.runtime.mutualPartialToast", "已单向连接至对方，但反向授权未完成。"),
        });
      } else {
        toast.push({ tone: "ok", text: tr("sky.runtime.pairedToast", "已成功配对并切换至新运行环境。") });
      }
      await refreshAll(true);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setBindingBusy(false);
    }
  };

  const handleSwitchNode = async (target: string) => {
    if (!bridge) return;
    try {
      await bridge.invoke("shell.runtime.switch", { target });
      await refreshAll(true);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    }
  };

  const handleRemoveBoundNode = async (hostId: string) => {
    if (!bridge || removingNodeId) return;
    setRemovingNodeId(hostId);
    try {
      await bridge.invoke("shell.runtime.remove", { hostId });
      await refreshAll(false);
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setRemovingNodeId(null);
    }
  };

  const handleTogglePreventSleep = async (checked: boolean) => {
    if (sleepSaving) return;
    setSleepSaving(true);
    try {
      await setPreferences({ preventSleepWhileRunning: checked });
      toast.push({
        tone: "ok",
        text: checked
          ? tr("sky.settings.remoteSleepEnabledToast", "已开启运行中防系统休眠。")
          : tr("sky.settings.remoteSleepDisabledToast", "已关闭运行中防系统休眠。"),
      });
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setSleepSaving(false);
    }
  };

  const pairingRemainingMs = pairing ? Math.max(0, pairing.expiresAt - nowMs) : 0;
  const pairingExpired = Boolean(pairing && pairingRemainingMs <= 0);
  const relayBadge = relayStateBadge(status?.relayState);
  const preventSleepEnabled = preferences.preventSleepWhileRunning === true;
  const sleepActiveNow = preventSleepEnabled && Boolean(activity?.hasActiveWork);
  const boundNodes: BoundHostProfile[] = runtimeState?.boundNodes ?? [];

  return (
    <div className="paper-scroll-body sky-settings-scroll-body">
      <div className="paper-settings sp-standalone-settings sky-mobile-root">
        <div className="sp-settings-autosave-head">
          <AutoSaveBadge />
        </div>

        {loadError ? (
          <Notice
            tone="error"
            text={loadError}
            actions={
              <Button size="small" variant="default" onClick={() => void refreshAll(true)}>
                {tr("sky.settings.remoteRetry", "重试")}
              </Button>
            }
          />
        ) : null}

        {/* 1. Master Switch & Plaintext Secret Policy */}
        <div className="paper-settings-row" data-setting-row="remoteGateway">
          <h2>{tr("sky.settings.remoteGatewayTitle", "运行环境远程接入")}</h2>
          <fieldset>
            <div className="sky-ext-mcp-toggle-row">
              <label className="sky-ext-mcp-toggle">
                <input
                  type="checkbox"
                  data-action="remote-gateway-toggle"
                  checked={status?.enabled === true}
                  disabled={loading || nodeHydrating || saving || !status || (isViewingRemote && status.enabled)}
                  onChange={(e) =>
                    void applyConfigPatch(
                      { enabled: e.target.checked },
                      e.target.checked
                        ? tr("sky.settings.remoteEnabledToast", "已开启远程安全接入。")
                        : tr("sky.settings.remoteDisabledToast", "已关闭远程接入并断开活跃远程连接。"),
                      false,
                    )
                  }
                />
                <span>
                  <strong>
                    {tr("sky.settings.remoteGatewayToggle", "允许已配对设备（电脑 / 网页 / 手机）加密连接本运行环境")}
                  </strong>
                </span>
              </label>
              <div className="sky-mobile-badge-group">
                {isViewingRemote && status?.enabled ? (
                  <span className="sky-lock-pill" data-remote-locked="gateway">
                    {LOCK_ICON}
                    <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                  </span>
                ) : null}
                <StatusBadge tone={status?.enabled ? "ok" : "idle"}>
                  {status?.enabled
                    ? tr("sky.settings.remoteGatewayOn", "已开启")
                    : tr("sky.settings.remoteGatewayOff", "默认关闭")}
                </StatusBadge>
              </div>
            </div>
            <p className="sky-ext-mcp-desc">
              {tr(
                "sky.settings.remoteGatewayDesc",
                "总开关默认关闭；开启后仅已配对设备可加密访问完整工作台，并可随时一键踢下线。",
              )}
            </p>
            {isViewingRemote && status?.enabled ? (
              <p className="sky-ext-mcp-desc">
                {tr("sky.settings.remoteDisableLocalOnly", "为防止远程自锁，关闭总开关请在运行环境本机操作。")}
              </p>
            ) : null}

            <div className="sky-ext-mcp-toggle-row" style={{ marginTop: 10 }}>
              <label className="sky-ext-mcp-toggle">
                <input
                  type="checkbox"
                  data-action="remote-allow-secret-reveal"
                  checked={status?.allowSecretReveal === true}
                  disabled={loading || nodeHydrating || saving || !status || (isViewingRemote && !status.allowSecretReveal)}
                  onChange={(e) =>
                    void applyConfigPatch(
                      { allowSecretReveal: e.target.checked },
                      e.target.checked
                        ? tr("sky.settings.remoteSecretRevealOnToast", "已允许已配对远程设备查看明文密钥。")
                        : tr("sky.settings.remoteSecretRevealOffToast", "已关闭远程查看明文密钥。"),
                      false,
                    )
                  }
                />
                <span>
                  <strong>
                    {tr("sky.settings.remoteSecretRevealToggle", "允许已配对远程设备查看明文密钥")}
                  </strong>
                </span>
              </label>
              <div className="sky-mobile-badge-group">
                {isViewingRemote && !status?.allowSecretReveal ? (
                  <span className="sky-lock-pill" data-remote-locked="secretReveal">
                    {LOCK_ICON}
                    <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                  </span>
                ) : null}
                <StatusBadge tone={status?.allowSecretReveal ? "waiting" : "info"}>
                  {status?.allowSecretReveal
                    ? tr("sky.settings.remoteSecretRevealOn", "已开放")
                    : tr("sky.settings.remoteSecretRevealOff", "默认拦截")}
                </StatusBadge>
              </div>
            </div>
            <p className="sky-ext-mcp-desc">
              {isViewingRemote && !status?.allowSecretReveal
                ? tr(
                    "sky.settings.remoteSecretRevealLocalOnly",
                    "安全边界：默认保护凭据明文；如需开启，请在运行环境本机授权，远程设备不可自行放开。",
                  )
                : tr(
                    "sky.settings.remoteSecretRevealDesc",
                    "默认关闭：仅阻止远程查看明文密钥，不影响其余工作台功能。",
                  )}
            </p>

            {status ? (
              <div className="sky-mobile-meta-line">
                <details className="sky-mobile-id-details">
                  <summary>{tr("sky.settings.remoteDiagnosticsSummary", "查看运行环境诊断标识")}</summary>
                  <code className="sky-mobile-code">{status.hostId}</code>
                </details>
              </div>
            ) : null}
          </fieldset>
        </div>

        {/* 2. 3-Minute One-Time Pairing QR & Code */}
        <div className="paper-settings-row" data-setting-row="remotePairing">
          <h2>{tr("sky.settings.remotePairingTitle", "3 分钟一次性配对二维码")}</h2>
          <fieldset>
            {!status?.enabled ? (
              <Notice
                tone="info"
                text={tr("sky.settings.remotePairingNeedEnable", "请先开启上方「运行环境远程接入网关」总开关，再生成一次性配对二维码。")}
              />
            ) : (
              <div className="sky-mobile-pairing-box">
                {capabilities.container === "electron" && capabilities.runtimeLocation === "local" ? (
                  <div>
                    <label className="sky-runtime-mutual-opt">
                      <input
                        type="checkbox"
                        data-action="remote-pairing-allow-mutual"
                        checked={allowMutual}
                        disabled={pairingBusy}
                        onChange={(e) => setAllowMutual(e.target.checked)}
                      />
                      <span>
                        <strong>
                          {tr("sky.settings.remotePairingAllowMutual", "同时允许对方建立反向授权（双向互连）")}
                        </strong>
                      </span>
                    </label>
                    <p className="sky-ext-mcp-desc">
                      {tr(
                        "sky.settings.remotePairingAllowMutualDesc",
                        "默认关闭（严格单向）。仅两端均为自带运行环境的个人桌面端时可选，互连后各自独立管门锁，随时可单方踢下线。",
                      )}
                    </p>
                  </div>
                ) : null}
                <div className="sky-mobile-toolbar">
                  <Button
                    size="small"
                    variant="primary"
                    busy={pairingBusy}
                    disabled={pairingBusy}
                    data-action="remote-pairing-create"
                    onClick={() => void handleCreatePairing()}
                  >
                    {pairing
                      ? tr("sky.settings.remotePairingRefresh", "刷新配对二维码")
                      : tr("sky.settings.remotePairingGenerate", "生成配对二维码")}
                  </Button>
                  {pairing && !pairingExpired ? (
                    <>
                      <Button
                        size="small"
                        variant="default"
                        data-action="remote-pairing-copy"
                        onClick={() => void handleCopyPairingCode()}
                      >
                        {copiedCode
                          ? tr("sky.settings.remotePairingCopied", "已复制配对码")
                          : tr("sky.settings.remotePairingCopy", "复制配对码")}
                      </Button>
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={pairingBusy}
                        data-action="remote-pairing-cancel"
                        onClick={() => void handleCancelPairing()}
                      >
                        {tr("sky.settings.remotePairingCancel", "作废当前码")}
                      </Button>
                    </>
                  ) : null}
                </div>

                {pairing ? (
                  <div className="sky-mobile-qr-stage">
                    {!pairingExpired ? (
                      <div className="sky-mobile-qr-frame">
                        <img
                          className="sky-mobile-qr-img"
                          src={`data:image/svg+xml;utf8,${encodeURIComponent(pairing.qrSvg)}`}
                          alt={tr("sky.settings.remotePairingQrAlt", "Hikoo 运行环境一次性配对二维码")}
                        />
                      </div>
                    ) : null}
                    <div className="sky-mobile-qr-side">
                      <div className="sky-mobile-qr-timer-row">
                        <StatusBadge tone={pairingExpired ? "error" : "waiting"}>
                          {pairingExpired
                            ? tr("sky.settings.remotePairingExpired", "已过期，请重新生成")
                            : tr("sky.settings.remotePairingCountdown", "剩余有效期 {time}", {
                                time: formatCountdown(pairingRemainingMs),
                              })}
                        </StatusBadge>
                        <StatusBadge tone={pairingAllowMutual ? "info" : "idle"}>
                          {pairingAllowMutual
                            ? tr("sky.settings.remotePairingModeMutual", "允许双向互连")
                            : tr("sky.settings.remotePairingModeOneWay", "仅单向访问")}
                        </StatusBadge>
                      </div>
                      <p className="sky-ext-mcp-desc">
                        {tr(
                          "sky.settings.remotePairingHint",
                          "使用另一台 Hikoo 桌面端、网页端或手机端扫码/粘贴配对；单次使用后立即失效，修改网络配置也会自动作废旧码。",
                        )}
                      </p>
                      {!pairingExpired ? (
                        <textarea
                          className="sky-mobile-textarea sky-mobile-code sky-mobile-pairing-code"
                          readOnly
                          rows={5}
                          value={pairing.code}
                          aria-label={tr("sky.settings.remotePairingCodeAria", "一次性配对码文本")}
                        />
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </fieldset>
        </div>

        {/* 3. Runtime Name & Advanced Network Routing */}
        <div className="paper-settings-row" data-setting-row="remoteEndpoints">
          <h2>{tr("sky.settings.remoteEndpointsTitle", "运行环境名称与连接设置")}</h2>
          <fieldset className="sky-mobile-form-stack">
            {formError ? <Notice tone="error" text={formError} /> : null}

            <label className="sky-mobile-field">
              <span>{tr("sky.settings.remoteAliasLabel", "运行环境显示名称")}</span>
              <input
                type="text"
                className="sky-mobile-input"
                data-field="remote-alias"
                maxLength={32}
                disabled={nodeHydrating || !status}
                value={aliasInput}
                onChange={(e) => setAliasInput(e.target.value)}
                placeholder="Hikoo Mac"
              />
            </label>

            <details className="sky-mobile-advanced" data-advanced-network="">
              <summary className="sky-mobile-advanced-summary">
                <span>{tr("sky.settings.remoteAdvancedNetwork", "高级网络与中继配置")}</span>
                <StatusBadge tone={relayBadge.tone}>{relayBadge.label}</StatusBadge>
              </summary>
              <div className="sky-mobile-advanced-body">
                <label className="sky-mobile-field">
                  <span>{tr("sky.settings.remotePortLabel", "局域网监听端口（留空自动分配）")}</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    className="sky-mobile-input"
                    data-field="remote-port"
                    disabled={nodeHydrating || !status}
                    value={portInput}
                    onChange={(e) => setPortInput(e.target.value)}
                    placeholder={tr("sky.settings.remotePortAuto", "自动空闲端口")}
                  />
                </label>

                <div className="sky-mobile-tier-card">
                  <div className="sky-mobile-tier-head">
                    <strong>{tr("sky.settings.remoteTier1Head", "局域网直连（同 Wi-Fi 优先）")}</strong>
                    <StatusBadge tone={status?.mdnsActive ? "ok" : "idle"}>
                      {status?.mdnsActive
                        ? tr("sky.settings.remoteMdnsOn", "自动发现已开启")
                        : tr("sky.settings.remoteMdnsOff", "未开启自动发现")}
                    </StatusBadge>
                  </div>
                  <div className="sky-mobile-radio-row">
                    <label className="sky-mobile-radio">
                      <input
                        type="radio"
                        name="hikoo-remote-listen-host"
                        checked={(status?.listenHost ?? "0.0.0.0") === "0.0.0.0"}
                        disabled={saving || nodeHydrating || !status}
                        onChange={() =>
                          void applyConfigPatch(
                            { listenHost: "0.0.0.0" },
                            tr("sky.settings.remoteListenAllToast", "已允许同局域网设备直连。"),
                            false,
                          )
                        }
                      />
                      <span>{tr("sky.settings.remoteListenAll", "允许同局域网设备直连")}</span>
                    </label>
                    <label className="sky-mobile-radio">
                      <input
                        type="radio"
                        name="hikoo-remote-listen-host"
                        checked={status?.listenHost === "127.0.0.1"}
                        disabled={saving || nodeHydrating || !status}
                        onChange={() =>
                          void applyConfigPatch(
                            { listenHost: "127.0.0.1" },
                            tr("sky.settings.remoteListenLocalToast", "已限制仅本机监听。"),
                            false,
                          )
                        }
                      />
                      <span>{tr("sky.settings.remoteListenLocal", "仅允许本机连接")}</span>
                    </label>
                  </div>
                  <div className="sky-mobile-endpoint-list">
                    {(status?.endpoints.lan ?? []).length > 0 ? (
                      status!.endpoints.lan.map((url) => (
                        <code key={url} className="sky-mobile-code">
                          {url}
                          {isLoopbackWsUrl(url) ? ` (${tr("sky.settings.remoteLoopbackTag", "本机")})` : ""}
                        </code>
                      ))
                    ) : (
                      <span className="sky-ext-mcp-desc">
                        {!status?.enabled
                          ? tr("sky.settings.remoteNoLanEndpoints", "开启远程接入总开关后将自动探测局域网地址。")
                          : status.listenHost === "127.0.0.1"
                            ? tr("sky.settings.remoteLanLoopbackOnly", "当前仅允许本机连接，局域网设备将通过私网或安全中继接入。")
                            : tr("sky.settings.remoteNoLanDetected", "未检测到局域网直连地址，将自动通过私网或安全中继连接。")}
                      </span>
                    )}
                  </div>
                </div>

                <div className="sky-mobile-tier-card">
                  <div className="sky-mobile-tier-head">
                    <strong>{tr("sky.settings.remoteTier2Head", "私网或自有域名直连")}</strong>
                  </div>
                  <label className="sky-mobile-field">
                    <span>{tr("sky.settings.remotePrivateLabel", "自定义连接地址（每行一个，选填）")}</span>
                    <textarea
                      className="sky-mobile-textarea sky-mobile-code"
                      data-field="remote-private-net"
                      rows={2}
                      disabled={nodeHydrating || !status}
                      value={privateNetInput}
                      onChange={(e) => setPrivateNetInput(e.target.value)}
                      placeholder="wss://my-node.example.com/hikoo/v1"
                    />
                  </label>
                </div>

                <div className="sky-mobile-tier-card">
                  <div className="sky-mobile-tier-head">
                    <strong>{tr("sky.settings.remoteTier3Head", "安全中继服务")}</strong>
                    <StatusBadge tone={relayBadge.tone}>{relayBadge.label}</StatusBadge>
                  </div>
                  <label className="sky-mobile-field">
                    <span>{tr("sky.settings.remoteRelayLabel", "中继服务器地址（选填，全程端到端加密转发）")}</span>
                    <input
                      type="text"
                      className="sky-mobile-input sky-mobile-code"
                      data-field="remote-relay-url"
                      disabled={nodeHydrating || !status}
                      value={relayUrlInput}
                      onChange={(e) => setRelayUrlInput(e.target.value)}
                      placeholder="https://relay.example.com"
                    />
                  </label>
                </div>
              </div>
            </details>

            <div className="sky-mobile-toolbar">
              <Button
                size="small"
                variant="primary"
                busy={saving}
                disabled={saving || loading || nodeHydrating || !status}
                data-action="remote-save-config"
                onClick={() => void handleSaveHostAndNetwork()}
              >
                {tr("sky.settings.remoteSaveBtn", "保存连接配置")}
              </Button>
            </div>
          </fieldset>
        </div>

        {/* 4. Paired Remote Clients & Instant Revoke */}
        <div className="paper-settings-row" data-setting-row="remoteDevices">
          <h2>{tr("sky.settings.remoteDevicesTitle", "已配对设备（{count}）", { count: devices.length })}</h2>
          <fieldset>
            {devices.length === 0 ? (
              <p className="sky-ext-mcp-desc">
                {tr("sky.settings.remoteDevicesEmpty", "尚无已配对设备。开启上方总开关后生成一次性配对码即可绑定。")}
              </p>
            ) : (
              <div className="sky-mobile-device-list">
                {devices.map((dev, index) => {
                  const badge = tierBadge(dev.activeTier);
                  const isConfirming = confirmRevokeId === dev.deviceId;
                  const hasDupName =
                    devices.filter((d) => d.deviceName === dev.deviceName).length > 1;
                  return (
                    <div key={dev.deviceId} className="sky-mobile-device-card" data-device-id={dev.deviceId}>
                      <div className="sky-mobile-tier-head">
                        <div>
                          <strong>
                            {hasDupName ? `${dev.deviceName} #${index + 1}` : dev.deviceName}
                          </strong>
                        </div>
                        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      </div>
                      {!dev.activeTier && boundNodes.some((b) => (b.hostAlias || b.hostId) === dev.deviceName) ? (
                        <p className="sky-ext-mcp-desc">
                          {tr(
                            "sky.settings.remoteInboundHint",
                            "对方当前未连入本机，不影响你主动访问对方运行环境。",
                          )}
                        </p>
                      ) : null}
                      <div className="sky-mobile-device-meta">
                        <span>
                          {tr("sky.settings.remotePairedAt", "配对时间：{time}", {
                            time: formatTimestamp(dev.pairedAt),
                          })}
                        </span>
                        <span>
                          {tr("sky.settings.remoteLastSeen", "最近活跃：{time}", {
                            time: formatTimestamp(dev.lastSeenAt),
                          })}
                        </span>
                      </div>
                      <details className="sky-mobile-id-details">
                        <summary>{tr("sky.settings.remoteDeviceIdSummary", "查看设备诊断标识")}</summary>
                        <code className="sky-mobile-code">{dev.deviceId}</code>
                      </details>
                      <div className="sky-mobile-toolbar">
                        {isConfirming ? (
                          <>
                            <Button
                              size="small"
                              variant="danger"
                              busy={revokingId === dev.deviceId}
                              disabled={revokingId !== null}
                              data-action="remote-device-revoke-confirm"
                              onClick={() => void handleRevokeDevice(dev.deviceId)}
                            >
                              {tr("sky.settings.remoteRevokeConfirm", "确认踢下线并解除绑定")}
                            </Button>
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={revokingId !== null}
                              onClick={() => setConfirmRevokeId(null)}
                            >
                              {tr("sky.settings.remoteCancel", "取消")}
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="small"
                            variant="default"
                            disabled={revokingId !== null}
                            data-action="remote-device-revoke"
                            onClick={() => setConfirmRevokeId(dev.deviceId)}
                          >
                            {tr("sky.settings.remoteRevokeBtn", "踢下线并解除绑定")}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </fieldset>
        </div>

        {/* 5. Bound Remote Runtime Nodes Management */}
        <div className="paper-settings-row" data-setting-row="remoteBoundNodes">
          <h2>{tr("sky.settings.remoteBoundNodesTitle", "已绑定的远程运行环境（{count}）", { count: boundNodes.length })}</h2>
          <fieldset className="sky-mobile-form-stack">
            <p className="sky-ext-mcp-desc">
              {tr(
                "sky.settings.remoteBoundNodesDesc",
                "在此管理已绑定的桌面或云端运行环境；也可以直接从顶栏运行环境胶囊快速切换或配对。",
              )}
            </p>
            {bindBoxOpen ? (
              <div className="sky-mobile-tier-card">
                <label className="sky-mobile-field">
                  <span>{tr("sky.settings.remoteBindNewLabel", "粘贴远程运行环境的一次性配对码")}</span>
                  <textarea
                    className="sky-mobile-textarea sky-mobile-code"
                    data-field="remote-bind-code"
                    rows={2}
                    disabled={bindingBusy}
                    value={bindCodeInput}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next.trim() !== bindCodeInput.trim()) setBindMutual(false);
                      setBindCodeInput(next);
                    }}
                    placeholder={tr("sky.runtime.pairPlaceholder", "粘贴目标运行环境的一次性配对码")}
                  />
                </label>
                {capabilities.container === "electron" ? (
                  <>
                    <label
                      className={`sky-runtime-mutual-opt${bindCodeMutualKind === "one-way" ? " is-disabled" : ""}`}
                    >
                      <input
                        type="checkbox"
                        data-action="remote-bind-mutual"
                        checked={bindMutual && bindCodeMutualKind !== "one-way"}
                        disabled={bindingBusy || bindCodeMutualKind === "one-way"}
                        onChange={(e) => setBindMutual(e.target.checked)}
                      />
                      <span>{tr("sky.runtime.mutualPairToggle", "同时建立反向授权（让对方也能连接本机）")}</span>
                    </label>
                    <p className="sky-runtime-mutual-hint">
                      {bindCodeMutualKind === "one-way"
                        ? tr("sky.runtime.mutualPairOneWayOnly", "该配对码仅授予单向访问，对方未开启双向互连许可。")
                        : tr(
                            "sky.runtime.mutualPairHint",
                            "默认关闭（单向访问）。勾选前需先开启本机远程接入总开关，互连后双方可随时独立踢下线。",
                          )}
                    </p>
                  </>
                ) : null}
                <div className="sky-mobile-toolbar">
                  <Button
                    size="small"
                    variant="primary"
                    busy={bindingBusy}
                    disabled={bindingBusy || !bindCodeInput.trim()}
                    data-action="remote-bind-submit"
                    onClick={() => void handleBindRemoteNode()}
                  >
                    {tr("sky.settings.remoteBindBtn", "配对并切换")}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={bindingBusy}
                    data-action="remote-bind-cancel"
                    onClick={() => {
                      if (bindingBusy) return;
                      setBindBoxOpen(false);
                      setBindCodeInput("");
                      setBindMutual(false);
                    }}
                  >
                    {tr("sky.settings.remoteCancel", "取消")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="sky-mobile-toolbar">
                <Button
                  size="small"
                  variant="primary"
                  data-action="remote-open-pair"
                  onClick={() => {
                    if (capabilities.container !== "electron") {
                      void bridge?.invoke("shell.runtime.openPairing", {}).catch(() => {
                        setBindCodeInput("");
                        setBindMutual(false);
                        setBindBoxOpen(true);
                      });
                    } else {
                      setBindCodeInput("");
                      setBindMutual(false);
                      setBindBoxOpen(true);
                    }
                  }}
                >
                  {tr("sky.runtime.pairNew", "配对新运行环境")}
                </Button>
              </div>
            )}

            {boundNodes.length > 0 ? (
              <div className="sky-mobile-device-list">
                {boundNodes.map((node) => {
                  const isActive =
                    runtimeState?.activeTarget.kind === "remote" &&
                    runtimeState.activeTarget.hostId === node.hostId;
                  return (
                    <div key={node.hostId} className="sky-mobile-device-card" data-bound-host-id={node.hostId}>
                      <div className="sky-mobile-tier-head">
                        <div>
                          <strong>{node.hostAlias || shortFingerprint(node.hostId)}</strong>
                        </div>
                        <StatusBadge tone={isActive ? "ok" : "idle"}>
                          {isActive
                            ? tr("sky.runtime.currentBadge", "当前")
                            : tr("sky.settings.remoteBoundIdle", "已绑定")}
                        </StatusBadge>
                      </div>
                      <details className="sky-mobile-id-details">
                        <summary>{tr("sky.settings.remoteDiagnosticsSummary", "查看运行环境诊断标识")}</summary>
                        <code className="sky-mobile-code">{node.hostId}</code>
                      </details>
                      <div className="sky-mobile-toolbar">
                        {isActive && capabilities.container === "electron" ? (
                          <Button
                            size="small"
                            variant="default"
                            onClick={() => void handleSwitchNode("local")}
                          >
                            {tr("sky.runtime.switchBackLocal", "一键切回本机")}
                          </Button>
                        ) : !isActive ? (
                          <Button
                            size="small"
                            variant="primary"
                            onClick={() => void handleSwitchNode(node.hostId)}
                          >
                            {tr("sky.runtime.switchBtn", "切换")}
                          </Button>
                        ) : null}
                        <Button
                          size="small"
                          variant="danger"
                          busy={removingNodeId === node.hostId}
                          disabled={removingNodeId !== null}
                          onClick={() => void handleRemoveBoundNode(node.hostId)}
                        >
                          {tr("sky.settings.remoteRemoveBound", "移除绑定")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </fieldset>
        </div>

        {/* 6. Prevent System Sleep (only when container supports powerSaveBlocker) */}
        {capabilities.powerSaveBlocker ? (
          <div className="paper-settings-row" data-setting-row="remotePreventSleep">
            <h2>{tr("sky.settings.remoteSleepTitle", "桌面防休眠")}</h2>
            <fieldset>
              <div className="sky-ext-mcp-toggle-row">
                <label className="sky-ext-mcp-toggle">
                  <input
                    type="checkbox"
                    data-action="remote-prevent-sleep-toggle"
                    checked={preventSleepEnabled}
                    disabled={sleepSaving}
                    onChange={(e) => void handleTogglePreventSleep(e.target.checked)}
                  />
                  <span>
                    <strong>
                      {tr("sky.settings.remoteSleepToggle", "有任务运行时阻止系统自动休眠")}
                    </strong>
                  </span>
                </label>
                <StatusBadge tone={!preventSleepEnabled ? "idle" : sleepActiveNow ? "ok" : "info"}>
                  {!preventSleepEnabled
                    ? tr("sky.settings.remoteSleepBadgeOff", "已关闭")
                    : sleepActiveNow
                      ? tr("sky.settings.remoteSleepBadgeActive", "防休眠生效中（{count} 活跃）", {
                          count: Math.max(1, activity?.activeSessions ?? 0),
                        })
                      : tr("sky.settings.remoteSleepBadgeStandby", "待命（当前空闲）")}
                </StatusBadge>
              </div>
              <p className="sky-ext-mcp-desc">
                {tr(
                  "sky.settings.remoteSleepDesc",
                  "默认关闭；开启后仅在存在运行中项目组、秘书回合或工作区任务时阻止系统自动进入睡眠，全部任务空闲后立即释放，保障远程端随时连得上。",
                )}
              </p>
            </fieldset>
          </div>
        ) : null}
      </div>
    </div>
  );
}
