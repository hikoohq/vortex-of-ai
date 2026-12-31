import { useCallback, useEffect, useRef, useState } from "react";
import {
  REMOTE_ENV_TASKS_CHANGED_EVENT,
  REMOTE_NODES_CHANGED_EVENT,
  REMOTE_TARGETS_CHANGED_EVENT,
  RUNTIME_ACTIVITY_CHANGED_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  type AuthorizedAssetMountSpec,
  type BoundHostProfile,
  type ConnectionTier,
  type MountedTargetEnvironment,
  type RemoteAsyncJobDeliveryState,
  type RemoteAsyncJobExecState,
  type RemoteAsyncJobSummary,
  type RemoteDeviceStatus,
  type RemoteEnvTaskSummary,
  type RemoteGatewayConfigPatch,
  type RemoteGatewayStatus,
  type RemotePairingResult,
  type RemoteTargetsListResult,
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
  validateHikooIdInput,
  type StatusTone,
} from "@hikoo-core/ai-weaver-ui/react";
import { inspectPairingCodeMutualFlag } from "./RuntimeSwitcherControl.js";
import { coreCall } from "./types.js";

interface DisplayAsyncJobSummary extends RemoteAsyncJobSummary {
  /** Optional compute node metadata when returned from Hub ledger `remote.jobs.list`. */
  nodeId?: string;
  nodeAlias?: string;
  hubError?: string;
}

type AsyncJobSource = "node" | "hub" | "node+hub";

interface MergedAsyncJobItem {
  key: string;
  source: AsyncJobSource;
  job: DisplayAsyncJobSummary;
}

const WRITTEN_PLUGIN_ID = "hikoo.as-ai-has-written";

function isAbsoluteHostMountPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  return trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed);
}

function isRpcForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; details?: { code?: unknown } };
  return e.code === "FORBIDDEN" || e.details?.code === "FORBIDDEN";
}

function isRpcUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; details?: { code?: unknown }; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const detailCode = typeof e.details?.code === "string" ? e.details.code : "";
  if (
    code === "METHOD_NOT_FOUND" ||
    code === "NOT_SUPPORTED" ||
    code === "REMOTE_FEATURE_UNSUPPORTED" ||
    code === "PLUGIN_NOT_FOUND" ||
    detailCode === "REMOTE_FEATURE_UNSUPPORTED" ||
    detailCode === "METHOD_NOT_FOUND" ||
    detailCode === "NOT_SUPPORTED"
  ) {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message : "";
  return /METHOD_NOT_FOUND|REMOTE_FEATURE_UNSUPPORTED|unknown method|not supported|async-job-v1/i.test(msg);
}

function isValidAsyncJobSummary(raw: unknown): raw is RemoteAsyncJobSummary {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.jobId === "string" &&
    r.jobId.trim().length > 0 &&
    typeof r.execState === "string" &&
    typeof r.deliveryState === "string"
  );
}

function extractAsyncJobsArray(raw: unknown): DisplayAsyncJobSummary[] | null {
  if (Array.isArray(raw)) return raw.filter(isValidAsyncJobSummary);
  if (raw && typeof raw === "object" && Array.isArray((raw as { jobs?: unknown }).jobs)) {
    return (raw as { jobs: unknown[] }).jobs.filter(isValidAsyncJobSummary);
  }
  return null;
}

function mapHubLedgerState(
  state: string,
  summary?: RemoteAsyncJobSummary,
): { execState: RemoteAsyncJobExecState; deliveryState: RemoteAsyncJobDeliveryState } | null {
  switch (state) {
    case "submitting":
    case "running":
      return {
        execState: summary?.execState ?? "running",
        deliveryState: summary?.deliveryState ?? "waiting_exec",
      };
    case "pending_collect":
      return {
        execState: summary?.execState ?? "succeeded",
        deliveryState: "pending_collect",
      };
    case "collect_failed":
      return {
        execState: summary?.execState ?? "succeeded",
        deliveryState: "collect_failed",
      };
    case "acknowledged":
      return {
        execState: summary?.execState ?? "succeeded",
        deliveryState: "acknowledged",
      };
    case "discarded":
      return {
        execState: summary?.execState ?? "succeeded",
        deliveryState: "discarded",
      };
    case "expired":
      return {
        execState: summary?.execState ?? "succeeded",
        deliveryState: "expired",
      };
    case "failed":
      return {
        execState: summary?.execState ?? "failed",
        deliveryState: summary?.deliveryState ?? "acknowledged",
      };
    default:
      return null;
  }
}

function normalizeHubLedgerJob(raw: unknown): DisplayAsyncJobSummary | null {
  if (isValidAsyncJobSummary(raw)) return raw as DisplayAsyncJobSummary;
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.jobId !== "string" || !r.jobId.trim()) return null;
  const nested = isValidAsyncJobSummary(r.summary) ? r.summary : undefined;
  const mapped = typeof r.state === "string" ? mapHubLedgerState(r.state, nested) : null;
  if (!mapped && !nested) return null;
  const nodeId = typeof r.hostId === "string" ? r.hostId : typeof r.nodeId === "string" ? r.nodeId : undefined;
  const nodeAlias = typeof r.nodeAlias === "string" ? r.nodeAlias : undefined;
  const hubError = typeof r.error === "string" && r.error.trim() ? r.error.trim() : undefined;
  return {
    jobId: r.jobId,
    hubHostId: nested?.hubHostId ?? "local",
    hubAlias: nested?.hubAlias,
    workspaceId: nested?.workspaceId ?? (typeof r.workspaceId === "string" ? r.workspaceId : ""),
    workspaceName: nested?.workspaceName,
    memberId: nested?.memberId ?? (typeof r.memberId === "string" ? r.memberId : ""),
    memberName: nested?.memberName,
    callerScope: nested?.callerScope ?? (typeof r.callerScope === "string" ? r.callerScope : ""),
    command: nested?.command ?? "",
    deviceIds: nested?.deviceIds,
    execState: mapped?.execState ?? nested!.execState,
    deliveryState: mapped?.deliveryState ?? nested!.deliveryState,
    exitCode: nested?.exitCode,
    startedAt: nested?.startedAt ?? (typeof r.submittedAt === "string" ? r.submittedAt : ""),
    finishedAt: nested?.finishedAt,
    deadlineAt: nested?.deadlineAt ?? (typeof r.deadlineAt === "string" ? r.deadlineAt : ""),
    retainUntil: nested?.retainUntil,
    ...(nodeId ? { nodeId } : {}),
    ...(nodeAlias ? { nodeAlias } : {}),
    ...(hubError ? { hubError } : {}),
  };
}

function extractHubLedgerJobs(raw: unknown): DisplayAsyncJobSummary[] | null {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { jobs?: unknown }).jobs)
      ? (raw as { jobs: unknown[] }).jobs
      : null;
  if (!list) return null;
  const out: DisplayAsyncJobSummary[] = [];
  for (const item of list) {
    const normalized = normalizeHubLedgerJob(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

function mergeAsyncJobLists(
  nodeJobs: readonly DisplayAsyncJobSummary[],
  hubJobs: readonly DisplayAsyncJobSummary[],
): MergedAsyncJobItem[] {
  const byId = new Map<string, MergedAsyncJobItem>();
  for (const job of nodeJobs) {
    byId.set(job.jobId, { key: `node:${job.jobId}`, source: "node", job });
  }
  for (const hubJob of hubJobs) {
    const existing = byId.get(hubJob.jobId);
    if (existing) {
      const mergedDelivery =
        hubJob.deliveryState === "collect_failed" && existing.job.deliveryState === "pending_collect"
          ? "collect_failed"
          : existing.job.deliveryState;
      byId.set(hubJob.jobId, {
        key: `node:${hubJob.jobId}`,
        source: "node+hub",
        job: {
          ...existing.job,
          deliveryState: mergedDelivery,
          nodeId: existing.job.nodeId ?? hubJob.nodeId,
          nodeAlias: existing.job.nodeAlias ?? hubJob.nodeAlias,
          hubError: existing.job.hubError ?? hubJob.hubError,
        },
      });
    } else {
      byId.set(hubJob.jobId, { key: `hub:${hubJob.jobId}`, source: "hub", job: hubJob });
    }
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.job.startedAt || "") - Date.parse(a.job.startedAt || ""));
}

function asyncJobExecBadge(state: RemoteAsyncJobExecState): { tone: StatusTone; label: string } {
  switch (state) {
    case "running":
      return { tone: "working", label: tr("sky.settings.remoteJobExecRunning", "运行中") };
    case "succeeded":
      return { tone: "ok", label: tr("sky.settings.remoteJobExecSucceeded", "已完成") };
    case "failed":
      return { tone: "error", label: tr("sky.settings.remoteJobExecFailed", "执行失败") };
    case "cancelled":
      return { tone: "idle", label: tr("sky.settings.remoteJobExecCancelled", "已取消") };
    case "timed_out":
      return { tone: "error", label: tr("sky.settings.remoteJobExecTimedOut", "已超时") };
    case "interrupted_by_reboot":
      return { tone: "waiting", label: tr("sky.settings.remoteJobExecReboot", "重启中断") };
  }
}

function asyncJobDeliveryBadge(state: RemoteAsyncJobDeliveryState): { tone: StatusTone; label: string } | null {
  switch (state) {
    case "pending_collect":
      return { tone: "waiting", label: tr("sky.settings.remoteJobDeliveryPending", "待主控回收产物") };
    case "collect_failed":
      return { tone: "error", label: tr("sky.settings.remoteJobDeliveryFailed", "回收失败待重试") };
    default:
      return null;
  }
}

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

function targetKindLabel(kind: MountedTargetEnvironment["kind"]): string {
  switch (kind) {
    case "android-device":
      return tr("sky.settings.remoteTargetKindAndroidDevice", "Android 真机");
    case "android-avd":
      return tr("sky.settings.remoteTargetKindAndroidAvd", "Android 模拟器");
    case "ios-simulator":
      return tr("sky.settings.remoteTargetKindIosSimulator", "iOS 模拟器");
    case "ios-device":
      return tr("sky.settings.remoteTargetKindIosDevice", "iOS 真机");
    case "docker":
      return tr("sky.settings.remoteTargetKindDocker", "Docker 容器");
    case "wsl":
      return tr("sky.settings.remoteTargetKindWsl", "WSL 子系统");
    default:
      return kind;
  }
}

function targetStateBadge(state: MountedTargetEnvironment["state"]): { tone: StatusTone; label: string } {
  switch (state) {
    case "online":
      return { tone: "ok", label: tr("sky.settings.remoteTargetStateOnline", "在线") };
    case "booted":
      return { tone: "ok", label: tr("sky.settings.remoteTargetStateBooted", "运行中") };
    case "available":
      return { tone: "info", label: tr("sky.settings.remoteTargetStateAvailable", "可用") };
    case "unauthorized":
      return { tone: "waiting", label: tr("sky.settings.remoteTargetStateUnauthorized", "待设备授权") };
    case "offline":
    default:
      return { tone: "idle", label: tr("sky.settings.remoteTargetStateOffline", "离线") };
  }
}

function formatTargetDetailLabel(key: string): string {
  switch (key.toLowerCase()) {
    case "serial":
      return tr("sky.settings.remoteTargetDetailSerial", "序列号");
    case "model":
      return tr("sky.settings.remoteTargetDetailModel", "型号");
    case "version":
    case "osversion":
    case "runtime":
      return tr("sky.settings.remoteTargetDetailVersion", "系统版本");
    case "udid":
      return tr("sky.settings.remoteTargetDetailUdid", "设备标识");
    case "distro":
      return tr("sky.settings.remoteTargetDetailDistro", "发行版");
    case "product":
      return tr("sky.settings.remoteTargetDetailProduct", "设备型号");
    default:
      return key;
  }
}

function formatDeviceDisplayName(
  deviceId: string,
  targets: readonly MountedTargetEnvironment[],
): string {
  const matched = targets.find((t) => t.id === deviceId);
  if (matched?.name) return matched.name;
  const colonIdx = deviceId.indexOf(":");
  return colonIdx > 0 && colonIdx < deviceId.length - 1 ? deviceId.slice(colonIdx + 1) : deviceId;
}

function isPrimaryTarget(target: MountedTargetEnvironment, hasSavedNote: boolean): boolean {
  if (hasSavedNote || Boolean(target.redlineNote?.trim()) || Boolean(target.lease)) return true;
  return target.state === "online" || target.state === "booted" || target.state === "unauthorized";
}

function formatElapsedDuration(startedAt: string, nowMs: number): string {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return "—";
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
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
  const [pairingAllowEnvBorrow, setPairingAllowEnvBorrow] = useState(false);
  const [runtimeState, setRuntimeState] = useState<ShellRuntimeState | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [aliasInput, setAliasInput] = useState("");
  const [portInput, setPortInput] = useState("");
  const [privateNetInput, setPrivateNetInput] = useState("");
  const [relayUrlInput, setRelayUrlInput] = useState("");
  const [storageRootInput, setStorageRootInput] = useState("");
  const [envTasks, setEnvTasks] = useState<RemoteEnvTaskSummary[]>([]);
  const [asyncJobs, setAsyncJobs] = useState<MergedAsyncJobItem[]>([]);
  const [asyncJobsUnsupported, setAsyncJobsUnsupported] = useState(false);
  const [asyncJobsError, setAsyncJobsError] = useState("");
  const [copiedJobId, setCopiedJobId] = useState<string | null>(null);
  const [interruptingRunId, setInterruptingRunId] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [mountKeyInput, setMountKeyInput] = useState("");
  const [mountPathInput, setMountPathInput] = useState("");
  const [mountModeInput, setMountModeInput] = useState<"ro" | "rw">("ro");
  const [mountFormError, setMountFormError] = useState("");
  const [savingMountKey, setSavingMountKey] = useState<string | null>(null);
  const [targetsResult, setTargetsResult] = useState<RemoteTargetsListResult | null>(null);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [deviceNoteDrafts, setDeviceNoteDrafts] = useState<Record<string, string>>({});
  const [expandedNoteIds, setExpandedNoteIds] = useState<Record<string, boolean>>({});
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [releasingLeaseId, setReleasingLeaseId] = useState<string | null>(null);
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
  const configEpochRef = useRef(0);
  const jobsEpochRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyJobTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    configEpochRef.current += 1;
    jobsEpochRef.current += 1;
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
    setPairingAllowEnvBorrow(false);
    setBindMutual(false);
    setConfirmRevokeId(null);
    setLoadError("");
    setFormError("");
    setAliasInput("");
    setPortInput("");
    setPrivateNetInput("");
    setRelayUrlInput("");
    setStorageRootInput("");
    setEnvTasks([]);
    setAsyncJobs([]);
    setAsyncJobsUnsupported(false);
    setAsyncJobsError("");
    setCopiedJobId(null);
    setInterruptingRunId(null);
    setBusyJobId(null);
    setMountKeyInput("");
    setMountPathInput("");
    setMountModeInput("ro");
    setMountFormError("");
    setSavingMountKey(null);
    setTargetsResult(null);
    setTargetsLoading(false);
    setDeviceNoteDrafts({});
    setExpandedNoteIds({});
    setSavingNoteId(null);
    setReleasingLeaseId(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (copyJobTimerRef.current !== null) {
        clearTimeout(copyJobTimerRef.current);
        copyJobTimerRef.current = null;
      }
    };
  }, []);

  const syncFormFields = useCallback((next: RemoteGatewayStatus) => {
    setAliasInput(next.hostAlias ?? "");
    setPortInput(next.port ? String(next.port) : "");
    setPrivateNetInput((next.privateNet ?? []).join("\n"));
    setRelayUrlInput(next.relayUrl ?? "");
    setStorageRootInput(next.storageRoot ?? "");
    setDeviceNoteDrafts(next.deviceNotes ? { ...next.deviceNotes } : {});
  }, []);

  const refreshTargets = useCallback(
    async (force = false) => {
      if (!bridge) return;
      const expectedNodeId = bridge.nodeId ?? "local";
      setTargetsLoading(true);
      try {
        const res = await coreCall<RemoteTargetsListResult>(bridge, "remote.targets.list", { force });
        if (!mountedRef.current || lastNodeIdRef.current !== expectedNodeId) return;
        setTargetsResult(res);
      } catch {
        // Older daemon or unsupported environment: keep empty gracefully.
      } finally {
        if (mountedRef.current && lastNodeIdRef.current === expectedNodeId) {
          setTargetsLoading(false);
        }
      }
    },
    [bridge],
  );

  const fetchAsyncJobsSnapshot = useCallback(
    async (
      expectedNodeId: string,
      opts: { preserveExistingOnError?: boolean } = {},
    ): Promise<void> => {
      if (!bridge) {
        setAsyncJobs([]);
        setAsyncJobsUnsupported(false);
        setAsyncJobsError("");
        return;
      }
      const jobEpoch = ++jobsEpochRef.current;
      const [nodeOutcome, hubOutcome] = await Promise.all([
        coreCall<unknown>(bridge, "remote.env.job.list", {}).then(
          (res) => ({ ok: true as const, list: extractAsyncJobsArray(res) }),
          (err) => ({ ok: false as const, err }),
        ),
        bridge
          .invoke<unknown>("throne.call", {
            pluginId: WRITTEN_PLUGIN_ID,
            method: "remote.jobs.list",
            params: {},
          })
          .then(
            (res) => ({ ok: true as const, list: extractHubLedgerJobs(res) }),
            (err) => ({ ok: false as const, err }),
          ),
      ]);
      if (!mountedRef.current || jobEpoch !== jobsEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }

      const nodeUnsupported = !nodeOutcome.ok && isRpcUnsupportedError(nodeOutcome.err);
      const nodeForbiddenOnRemote = isViewingRemote && !nodeOutcome.ok && isRpcForbiddenError(nodeOutcome.err);
      const hubUnsupported = !hubOutcome.ok && isRpcUnsupportedError(hubOutcome.err);
      const nodeList = nodeOutcome.ok && nodeOutcome.list ? nodeOutcome.list : [];
      const hubList = hubOutcome.ok && hubOutcome.list ? hubOutcome.list : [];

      const errors: string[] = [];
      if (!nodeOutcome.ok && !nodeUnsupported && !nodeForbiddenOnRemote) {
        errors.push(formatVortexError(nodeOutcome.err));
      }
      if (!hubOutcome.ok && !hubUnsupported) errors.push(formatVortexError(hubOutcome.err));

      if (isViewingRemote && nodeUnsupported && hubList.length === 0) {
        setAsyncJobs([]);
        setAsyncJobsUnsupported(true);
        setAsyncJobsError("");
        return;
      }

      setAsyncJobsUnsupported(false);
      if (errors.length > 0 && !nodeOutcome.ok && !hubOutcome.ok) {
        setAsyncJobsError(errors[0]!);
        if (!opts.preserveExistingOnError) setAsyncJobs([]);
        return;
      }

      setAsyncJobsError(errors[0] ?? "");
      if (nodeOutcome.ok || hubOutcome.ok || nodeForbiddenOnRemote) {
        const merged = mergeAsyncJobLists(nodeList, hubList);
        if (!opts.preserveExistingOnError || errors.length === 0 || merged.length > 0) {
          setAsyncJobs(merged);
        }
      }
    },
    [bridge, isViewingRemote],
  );

  const refreshEnvTasks = useCallback(
    async (opts: { includeEnvList?: boolean; preserveJobsOnError?: boolean } = {}) => {
      if (!bridge) {
        setEnvTasks([]);
        setAsyncJobs([]);
        setAsyncJobsUnsupported(false);
        setAsyncJobsError("");
        return;
      }
      const expectedNodeId = bridge.nodeId ?? "local";
      const jobsPromise = fetchAsyncJobsSnapshot(expectedNodeId, {
        preserveExistingOnError: opts.preserveJobsOnError,
      });
      if (opts.includeEnvList !== false && !isViewingRemote) {
        const list = await coreCall<RemoteEnvTaskSummary[]>(bridge, "remote.env.listActive", {}).catch(() => null);
        if (mountedRef.current && lastNodeIdRef.current === expectedNodeId && Array.isArray(list)) {
          setEnvTasks(list);
        }
      }
      await jobsPromise;
    },
    [bridge, fetchAsyncJobsSnapshot, isViewingRemote],
  );

  const refreshAll = useCallback(
    async (syncInputs = false) => {
      if (!bridge) return;
      const seq = ++reqSeqRef.current;
      const cfgEpoch = ++configEpochRef.current;
      const expectedNodeId = bridge.nodeId ?? "local";
      const jobsPromise = fetchAsyncJobsSnapshot(expectedNodeId);
      try {
        const [cfg, devList, act, rtState, activeEnvList, probedTargets] = await Promise.all([
          coreCall<RemoteGatewayStatus>(bridge, "remote.config.get", {}),
          coreCall<RemoteDeviceStatus[]>(bridge, "remote.devices.list", {}),
          coreCall<RuntimeActivityStatus>(bridge, "activity.status", {}).catch(() => null),
          bridge.invoke<ShellRuntimeState>("shell.runtime.getState", {}).catch(() => null),
          isViewingRemote
            ? Promise.resolve<RemoteEnvTaskSummary[]>([])
            : coreCall<RemoteEnvTaskSummary[]>(bridge, "remote.env.listActive", {}).catch(() => null),
          coreCall<RemoteTargetsListResult>(bridge, "remote.targets.list", { force: false }).catch(() => null),
        ]);
        if (!mountedRef.current || seq !== reqSeqRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        const nextDevices = Array.isArray(devList) ? devList : [];
        if (cfgEpoch === configEpochRef.current) {
          setStatus(cfg);
          if (syncInputs || !hydratedRef.current) {
            hydratedRef.current = true;
            syncFormFields(cfg);
          }
        }
        setDevices(nextDevices);
        if (act) setActivity(act);
        if (rtState) setRuntimeState(rtState);
        if (Array.isArray(activeEnvList)) setEnvTasks(activeEnvList);
        if (probedTargets && Array.isArray(probedTargets.targets)) setTargetsResult(probedTargets);
        setNodeHydrating(false);
        if (cfgEpoch === configEpochRef.current && !cfg.enabled) {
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
        await jobsPromise;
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
    [bridge, fetchAsyncJobsSnapshot, isViewingRemote, syncFormFields, toast],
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

  useUiEvent(REMOTE_ENV_TASKS_CHANGED_EVENT, (payload) => {
    if (!mountedRef.current || !active) return;
    if (!isViewingRemote) {
      if (Array.isArray(payload)) {
        setEnvTasks(payload as RemoteEnvTaskSummary[]);
        void refreshEnvTasks({ includeEnvList: false });
      } else if (payload && typeof payload === "object" && Array.isArray((payload as { tasks?: unknown }).tasks)) {
        setEnvTasks((payload as { tasks: RemoteEnvTaskSummary[] }).tasks);
        void refreshEnvTasks({ includeEnvList: false });
      } else {
        void refreshEnvTasks();
      }
    } else {
      void refreshEnvTasks({ includeEnvList: false });
    }
    void refreshTargets(false);
  });

  useUiEvent(REMOTE_TARGETS_CHANGED_EVENT, () => {
    if (!mountedRef.current || !active) return;
    void refreshTargets(false);
  });

  useUiEvent(REMOTE_NODES_CHANGED_EVENT, () => {
    if (!mountedRef.current || !active) return;
    void refreshTargets(false);
  });

  useUiEvent("throne.reconnected", () => {
    if (!mountedRef.current || !active) return;
    void refreshAll(false);
  });

  const hasRunningAsyncJobs = asyncJobs.some((item) => item.job.execState === "running");

  useEffect(() => {
    if (!pairing && envTasks.length === 0 && !hasRunningAsyncJobs) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (!pairing && envTasks.length === 0 && !hasRunningAsyncJobs) clearInterval(timer);
      if (pairing && now >= pairing.expiresAt && envTasks.length === 0 && !hasRunningAsyncJobs) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [pairing, envTasks.length, hasRunningAsyncJobs]);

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
        configEpochRef.current += 1;
        setStatus(next);
        if (patch.allowEnvBorrow === false) setPairingAllowEnvBorrow(false);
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
    const isLocalHost = capabilities.runtimeLocation === "local";
    const requestAllowMutual =
      capabilities.container === "electron" && isLocalHost && allowMutual;
    const shouldEnableEnvBorrow = isLocalHost && pairingAllowEnvBorrow && status?.allowEnvBorrow !== true;
    const epoch = saveEpochRef.current;
    const expectedNodeId = lastNodeIdRef.current;
    setPairingBusy(true);
    try {
      if (shouldEnableEnvBorrow) {
        const updated = await coreCall<RemoteGatewayStatus>(bridge, "remote.config.update", {
          allowEnvBorrow: true,
        });
        if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
          return;
        }
        configEpochRef.current += 1;
        setStatus(updated);
      }
      const res = await coreCall<RemotePairingResult>(
        bridge,
        "remote.pairing.create",
        requestAllowMutual ? { allowMutual: true } : {},
      );
      if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }
      pairingBaselineDeviceIdsRef.current = new Set(devices.map((d) => d.deviceId));
      setPairing(res);
      setPairingAllowMutual(requestAllowMutual);
      setCopiedCode(false);
      setNowMs(Date.now());
      if (shouldEnableEnvBorrow) {
        toast.push({
          tone: "ok",
          text: tr("sky.settings.remotePairingEnvBorrowEnabledToast", "已同步开启本机环境借用并生成配对码。"),
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setPairingBusy(false);
    }
  };

  const handleSaveStorageRoot = async (resetToDefault = false) => {
    if (isViewingRemote || nodeHydrating || !status) return;
    const nextVal = resetToDefault ? null : storageRootInput.trim() || null;
    await applyConfigPatch(
      { storageRoot: nextVal },
      resetToDefault
        ? tr("sky.settings.remoteStorageRootResetToast", "已恢复默认远端工作区缓存目录。")
        : tr("sky.settings.remoteStorageRootSavedToast", "远端工作区缓存目录已更新。"),
      true,
    );
  };

  const handleInterruptEnvTask = async (runId: string) => {
    if (!bridge || isViewingRemote || interruptingRunId) return;
    setInterruptingRunId(runId);
    try {
      await coreCall(bridge, "remote.env.interrupt", { runId });
      if (!mountedRef.current) return;
      toast.push({ tone: "ok", text: tr("sky.settings.remoteEnvInterruptedToast", "已中止该远端借用任务。") });
      await refreshEnvTasks();
      await refreshTargets(false);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setInterruptingRunId(null);
    }
  };

  const handleCopyJobId = async (jobId: string) => {
    const ok = await copyTextToClipboard(jobId);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedJobId(jobId);
      if (copyJobTimerRef.current !== null) clearTimeout(copyJobTimerRef.current);
      copyJobTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedJobId((prev) => (prev === jobId ? null : prev));
      }, 2000);
    } else {
      toast.push({ tone: "error", text: tr("sky.settings.remoteCopyJobIdFailed", "复制 jobId 失败，请手动选中复制。") });
    }
  };

  const handleAsyncJobAction = async (item: MergedAsyncJobItem, action: "cancel" | "discard") => {
    if (!bridge || isViewingRemote || busyJobId || item.source === "hub") return;
    const jobId = item.job.jobId;
    const epoch = saveEpochRef.current;
    const expectedNodeId = lastNodeIdRef.current;
    setBusyJobId(jobId);
    try {
      const returned = await coreCall<unknown>(
        bridge,
        action === "cancel" ? "remote.env.job.cancel" : "remote.env.job.discard",
        { jobId },
      );
      if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }
      // Invalidate any earlier in-flight list snapshot so stale data cannot overwrite the action result.
      jobsEpochRef.current += 1;

      if (isValidAsyncJobSummary(returned)) {
        setAsyncJobs((prev) =>
          prev.map((entry) =>
            entry.job.jobId === returned.jobId ? { ...entry, job: { ...entry.job, ...returned } } : entry,
          ),
        );
        if (action === "cancel") {
          if (returned.execState === "cancelled") {
            toast.push({
              tone: "ok",
              text: tr("sky.settings.remoteJobCancelledToast", "已取消该后台长作业并停止其进程树。"),
            });
          } else if (
            returned.deliveryState === "pending_collect" ||
            returned.deliveryState === "collect_failed"
          ) {
            toast.push({
              tone: "info",
              text: tr(
                "sky.settings.remoteJobCancelRacedCollectToast",
                "取消前该作业已结束（{state}），产物待主控回收，已同步最新状态。",
                { state: asyncJobExecBadge(returned.execState).label },
              ),
            });
          } else {
            toast.push({
              tone: "info",
              text: tr("sky.settings.remoteJobStateUpdatedToast", "该作业最新状态：{state}。", {
                state: asyncJobExecBadge(returned.execState).label,
              }),
            });
          }
        } else {
          if (returned.deliveryState === "discarded") {
            toast.push({
              tone: "ok",
              text: tr("sky.settings.remoteJobDiscardedToast", "已放弃该作业待收产物并释放工作目录锁。"),
            });
          } else if (returned.deliveryState === "acknowledged") {
            toast.push({
              tone: "info",
              text: tr("sky.settings.remoteJobAlreadyAckToast", "该作业产物已被主控确认回收，无需放弃。"),
            });
          } else {
            toast.push({
              tone: "info",
              text: tr("sky.settings.remoteJobStateUpdatedToast", "该作业最新状态：{state}。", {
                state: asyncJobExecBadge(returned.execState).label,
              }),
            });
          }
        }
      } else {
        toast.push({
          tone: "ok",
          text:
            action === "cancel"
              ? tr("sky.settings.remoteJobCancelledToast", "已取消该后台长作业并停止其进程树。")
              : tr("sky.settings.remoteJobDiscardedToast", "已放弃该作业待收产物并释放工作目录锁。"),
        });
      }
      await refreshEnvTasks({ preserveJobsOnError: true });
      await refreshTargets(false);
    } catch (err) {
      if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current && epoch === saveEpochRef.current) setBusyJobId(null);
    }
  };

  const updateAssetMount = async (key: string, spec: AuthorizedAssetMountSpec | null) => {
    if (!bridge || isViewingRemote || savingMountKey || nodeHydrating || !status) return;
    const epoch = saveEpochRef.current;
    const expectedNodeId = lastNodeIdRef.current;
    setMountFormError("");
    setSavingMountKey(key);
    try {
      const patch: RemoteGatewayConfigPatch = {
        authorizedAssetMounts: { [key]: spec },
      };
      const next = await coreCall<RemoteGatewayStatus>(
        bridge,
        "remote.config.update",
        patch as Record<string, unknown>,
      );
      if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }
      configEpochRef.current += 1;
      setStatus(next);
      if (spec) {
        setMountKeyInput("");
        setMountPathInput("");
        setMountModeInput("ro");
      }
      toast.push({
        tone: "ok",
        text: spec
          ? tr("sky.settings.remoteAssetMountSavedToast", "已添加本机授权资产挂载「{key}」。", { key })
          : tr("sky.settings.remoteAssetMountRemovedToast", "已移除授权资产挂载「{key}」。", { key }),
      });
    } catch (err) {
      if (!mountedRef.current || epoch !== saveEpochRef.current || lastNodeIdRef.current !== expectedNodeId) {
        return;
      }
      const msg = formatVortexError(err);
      if (spec) setMountFormError(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      if (mountedRef.current && epoch === saveEpochRef.current) setSavingMountKey(null);
    }
  };

  const handleAddAssetMount = async () => {
    if (!bridge || isViewingRemote || savingMountKey || nodeHydrating || !status) return;
    const key = mountKeyInput.trim();
    const hostPath = mountPathInput.trim();
    const idCheck = validateHikooIdInput(key, { required: true });
    if (!idCheck.valid) {
      setMountFormError(tr("sky.settings.remoteAssetMountKeyInvalid", "挂载键名须为有效 Hikoo ID：{reason}", { reason: idCheck.message }));
      return;
    }
    if (!isAbsoluteHostMountPath(hostPath)) {
      setMountFormError(tr("sky.settings.remoteAssetMountPathInvalid", "请填写本机有效绝对目录路径（不能含控制字符）。"));
      return;
    }
    await updateAssetMount(key, { hostPath, mode: mountModeInput });
  };

  const handleRemoveAssetMount = async (key: string) => {
    await updateAssetMount(key, null);
  };

  const handleSaveDeviceNote = async (deviceId: string) => {
    if (!bridge || isViewingRemote || savingNoteId || nodeHydrating || !status) return;
    const raw = (deviceNoteDrafts[deviceId] ?? "").trim();
    if (Array.from(raw).length > 280) {
      toast.push({ tone: "error", text: tr("sky.settings.remoteDeviceNoteTooLong", "设备红线备注需在 280 字以内。") });
      return;
    }
    setSavingNoteId(deviceId);
    try {
      const next = await coreCall<RemoteGatewayStatus>(bridge, "remote.config.update", {
        deviceNotes: { [deviceId]: raw ? raw : null },
      });
      if (!mountedRef.current) return;
      configEpochRef.current += 1;
      setStatus(next);
      setDeviceNoteDrafts((prev) => ({ ...prev, [deviceId]: next.deviceNotes?.[deviceId] ?? "" }));
      toast.push({ tone: "ok", text: tr("sky.settings.remoteDeviceNoteSavedToast", "已保存该设备的常驻红线备注。") });
      await refreshTargets(false);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setSavingNoteId(null);
    }
  };

  const handleForceReleaseLease = async (target: MountedTargetEnvironment) => {
    if (!bridge || isViewingRemote || releasingLeaseId) return;
    setReleasingLeaseId(target.id);
    try {
      const payload: Record<string, unknown> = {
        deviceId: target.id,
        ...(target.lease?.holderKey ? { expectedHolderKey: target.lease.holderKey } : {}),
        ...(target.lease?.acquiredAt ? { expectedAcquiredAt: target.lease.acquiredAt } : {}),
      };
      const result = await coreCall<{ released?: boolean; stale?: boolean }>(
        bridge,
        "remote.leases.forceRelease",
        payload,
      );
      if (!mountedRef.current) return;
      if (result?.stale || result?.released === false) {
        toast.push({
          tone: "info",
          text: tr(
            "sky.settings.remoteLeaseStaleToast",
            "该设备占用状态已变化，已为你刷新最新占用信息，未中断接手任务。",
          ),
        });
      } else {
        toast.push({ tone: "ok", text: tr("sky.settings.remoteLeaseReleasedToast", "已强制释放该设备的独占租约。") });
      }
      await refreshTargets(true);
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      if (mountedRef.current) setReleasingLeaseId(null);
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
  const runtimeTargetById = new Map((runtimeState?.selectedTargets ?? []).map((item) => [item.hostId, item]));
  if (runtimeState?.activeTarget) runtimeTargetById.set(runtimeState.activeTarget.hostId, runtimeState.activeTarget);
  const osSandboxSupported = status?.osSandboxSupported !== false;
  const targets = targetsResult?.targets ?? [];
  const assetMounts = Object.entries(
    status?.authorizedAssetMounts ?? {},
  );
  const visibleAsyncJobs = asyncJobs.filter(
    ({ job }) =>
      job.execState === "running" ||
      job.deliveryState === "pending_collect" ||
      job.deliveryState === "collect_failed",
  );
  const showAsyncJobsSection =
    visibleAsyncJobs.length > 0 || asyncJobsUnsupported || Boolean(asyncJobsError);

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
                {capabilities.runtimeLocation === "local" ? (
                  <div className="sky-mobile-pairing-opt-block" data-pairing-env-borrow-option="">
                    <label className="sky-runtime-mutual-opt">
                      <input
                        type="checkbox"
                        data-action="remote-pairing-allow-env-borrow"
                        checked={status.allowEnvBorrow === true || pairingAllowEnvBorrow}
                        disabled={pairingBusy || status.allowEnvBorrow === true}
                        onChange={(e) => setPairingAllowEnvBorrow(e.target.checked)}
                      />
                      <span>
                        <strong>
                          {tr(
                            "sky.settings.remotePairingAllowEnvBorrow",
                            "允许对方直接借用本机环境运行构建与真机命令（纯工具机模式）",
                          )}
                        </strong>
                      </span>
                    </label>
                    <p className="sky-ext-mcp-desc">
                      {status.allowEnvBorrow === true
                        ? tr(
                            "sky.settings.remotePairingAllowEnvBorrowAlreadyOn",
                            "本机已开启环境借用，已配对电脑可直接借用本机运行构建与真机命令；随时可在下方一键关闭。",
                          )
                        : tr(
                            "sky.settings.remotePairingAllowEnvBorrowDesc",
                            "默认关闭且仅本机可改。勾选后生成配对码时将同步在本机开启环境借用（不写入二维码），免去目标机未配 AI 账号时的反复切换。",
                          )}
                    </p>
                    {pairingAllowEnvBorrow && status.allowEnvBorrow !== true && !osSandboxSupported ? (
                      <div data-pairing-sandbox-warning="true">
                        <Notice
                          tone="warn"
                          text={tr(
                            "sky.settings.remoteEnvNoSandboxHint",
                            "当前系统暂不支持文件写沙箱隔离。借用命令将在独立工作目录中运行，受限时中止与自动清理约束，但仍拥有当前登录账户的文件访问权限；请仅对信任的自有设备开启。",
                          )}
                        />
                      </div>
                    ) : null}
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

        {/* 3.5 Pure Environment Borrowing & Custom Remote Cache Root */}
        <div className="paper-settings-row" data-setting-row="remoteEnvBorrow">
          <h2>{tr("sky.settings.remoteEnvBorrowTitle", "临时借用本机环境与工作区缓存")}</h2>
          <fieldset className="sky-mobile-form-stack">
            <div className="sky-ext-mcp-toggle-row">
              <label className="sky-ext-mcp-toggle">
                <input
                  type="checkbox"
                  data-action="remote-allow-env-borrow"
                  checked={status?.allowEnvBorrow === true}
                  disabled={loading || nodeHydrating || saving || !status || isViewingRemote}
                  onChange={(e) =>
                    void applyConfigPatch(
                      { allowEnvBorrow: e.target.checked },
                      e.target.checked
                        ? tr("sky.settings.remoteEnvBorrowOnToast", "已开启临时环境借用，已配对主控可借用本机运行构建与真机命令。")
                        : tr("sky.settings.remoteEnvBorrowOffToast", "已关闭临时环境借用。"),
                      false,
                    )
                  }
                />
                <span>
                  <strong>
                    {tr("sky.settings.remoteEnvBorrowToggle", "允许已配对电脑临时借用本机环境（无需在本机配 AI 账号）")}
                  </strong>
                </span>
              </label>
              <div className="sky-mobile-badge-group">
                {isViewingRemote ? (
                  <span className="sky-lock-pill" data-remote-local-only="envBorrow">
                    {LOCK_ICON}
                    <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                  </span>
                ) : null}
                <StatusBadge tone={status?.allowEnvBorrow ? "ok" : "idle"}>
                  {status?.allowEnvBorrow
                    ? tr("sky.settings.remoteEnvBorrowOn", "已开启")
                    : tr("sky.settings.remoteEnvBorrowOff", "默认关闭")}
                </StatusBadge>
              </div>
            </div>
            <p className="sky-ext-mcp-desc">
              {tr(
                "sky.settings.remoteEnvBorrowDesc",
                "开启后对所有已配对主控下的非只读研发席位生效，在独立缓存目录运行构建、单测或真机命令；仅本机可开启或关闭，远程端不可代开。",
              )}
            </p>
            {status && status.allowEnvBorrow === true && !osSandboxSupported ? (
              <div data-env-sandbox-notice="true">
                <Notice
                  tone="warn"
                  text={tr(
                    "sky.settings.remoteEnvNoSandboxHint",
                    "当前系统暂不支持文件写沙箱隔离。借用命令将在独立工作目录中运行，受限时中止与自动清理约束，但仍拥有当前登录账户的文件访问权限；请仅对信任的自有设备开启。",
                  )}
                />
              </div>
            ) : null}

            {!isViewingRemote && envTasks.length > 0 ? (
              <div className="sky-mobile-env-banner" role="status" data-remote-env-active-banner="">
                <div className="sky-mobile-tier-head">
                  <strong>
                    {tr("sky.settings.remoteEnvActiveTitle", "当前正在借用本机环境（{count} 个任务）", {
                      count: envTasks.length,
                    })}
                  </strong>
                  {status?.allowEnvBorrow ? (
                    <Button
                      size="small"
                      variant="danger"
                      disabled={saving}
                      data-action="remote-env-killswitch"
                      onClick={() =>
                        void applyConfigPatch(
                          { allowEnvBorrow: false },
                          tr("sky.settings.remoteEnvBorrowOffToast", "已关闭临时环境借用。"),
                          false,
                        )
                      }
                    >
                      {tr("sky.settings.remoteEnvCloseAllBtn", "关闭环境借用")}
                    </Button>
                  ) : null}
                </div>
                <div className="sky-mobile-device-list">
                  {envTasks.map((task) => (
                    <div key={task.runId} className="sky-mobile-device-card" data-env-task-id={task.runId}>
                      <div className="sky-mobile-tier-head">
                        <span>
                          <strong>{task.hubAlias || shortFingerprint(task.hubHostId)}</strong>
                          {" · "}
                          {task.workspaceName || tr("sky.settings.remoteEnvUnnamedWorkspace", "项目组")}
                          {" · "}
                          {task.memberName || tr("sky.settings.remoteEnvUnnamedMember", "成员")}
                        </span>
                        <StatusBadge tone="working">{formatElapsedDuration(task.startedAt, nowMs)}</StatusBadge>
                      </div>
                      <code className="sky-mobile-code">{task.command}</code>
                      {task.deviceIds && task.deviceIds.length > 0 ? (
                        <div className="sky-mobile-device-meta">
                          <span>
                            {tr("sky.settings.remoteEnvTaskDevices", "占用设备：{devices}", {
                              devices: task.deviceIds
                                .map((id) => formatDeviceDisplayName(id, targets))
                                .join(i18n.get() === "en" ? ", " : "、"),
                            })}
                          </span>
                        </div>
                      ) : null}
                      <div className="sky-mobile-toolbar">
                        <Button
                          size="small"
                          variant="danger"
                          busy={interruptingRunId === task.runId}
                          disabled={interruptingRunId !== null}
                          data-action="remote-env-interrupt"
                          onClick={() => void handleInterruptEnvTask(task.runId)}
                        >
                          {tr("sky.settings.remoteEnvInterruptBtn", "立即中断任务")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {showAsyncJobsSection ? (
              <div className="sky-mobile-tier-card" role="region" data-remote-async-jobs-section="">
                <div className="sky-mobile-tier-head">
                  <strong>
                    {tr("sky.settings.remoteAsyncJobsTitle", "后台异步长作业（在途 / 待收：{count}）", {
                      count: visibleAsyncJobs.length,
                    })}
                  </strong>
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="remote-async-jobs-refresh"
                    onClick={() => void refreshEnvTasks()}
                  >
                    {tr("sky.settings.remoteAsyncJobsRefresh", "刷新作业")}
                  </Button>
                </div>
                {asyncJobsUnsupported ? (
                  <div data-remote-async-jobs-unsupported="true">
                    <Notice
                      tone="warn"
                      text={tr(
                        "sky.settings.remoteAsyncJobsLegacyHint",
                        "该远端节点版本较旧，暂不支持后台异步长作业（async-job-v1），请升级该节点 Hikoo 后再查看或管理长作业。",
                      )}
                    />
                  </div>
                ) : null}
                {asyncJobsError ? (
                  <div data-remote-async-jobs-error="true">
                    <Notice tone="error" text={asyncJobsError} />
                  </div>
                ) : null}
                {visibleAsyncJobs.length > 0 ? (
                  <div className="sky-mobile-device-list">
                    {visibleAsyncJobs.map((item) => {
                      const { job, source } = item;
                      const execBadge = asyncJobExecBadge(job.execState);
                      const deliveryBadge = asyncJobDeliveryBadge(job.deliveryState);
                      const isRunning = job.execState === "running";
                      const canDiscard =
                        job.deliveryState === "pending_collect" || job.deliveryState === "collect_failed";
                      const isNodeManaged = !isViewingRemote && source !== "hub";
                      const targetNodeLabel = job.nodeAlias || (job.nodeId ? shortFingerprint(job.nodeId) : "");
                      return (
                        <div
                          key={item.key}
                          className="sky-mobile-device-card"
                          data-async-job-id={job.jobId}
                          data-async-job-source={source}
                        >
                          <div className="sky-mobile-tier-head">
                            <span>
                              <strong>
                                {source === "hub" && targetNodeLabel
                                  ? targetNodeLabel
                                  : job.hubAlias || shortFingerprint(job.hubHostId)}
                              </strong>
                              {" · "}
                              {job.workspaceName ? (
                                job.workspaceName
                              ) : (
                                <code className="sky-mobile-code" data-tech-id="">{job.workspaceId}</code>
                              )}
                              {" · "}
                              {job.memberName ? (
                                job.memberName
                              ) : (
                                <code className="sky-mobile-code" data-tech-id="">{job.memberId}</code>
                              )}
                            </span>
                            <div className="sky-mobile-badge-group">
                              <StatusBadge tone="idle">
                                {source === "hub"
                                  ? tr("sky.settings.remoteJobSourceHub", "主控账本")
                                  : tr("sky.settings.remoteJobSourceNode", "本机算力节点")}
                              </StatusBadge>
                              <StatusBadge tone={execBadge.tone}>
                                {isRunning ? `${execBadge.label} · ${formatElapsedDuration(job.startedAt, nowMs)}` : execBadge.label}
                              </StatusBadge>
                              {deliveryBadge ? (
                                <StatusBadge tone={deliveryBadge.tone}>{deliveryBadge.label}</StatusBadge>
                              ) : null}
                            </div>
                          </div>
                          <code className="sky-mobile-code">{job.command}</code>
                          <div className="sky-mobile-device-meta">
                            <span>
                              {tr("sky.settings.remoteJobIdLabel", "作业 ID：")}
                              <code className="sky-mobile-code" data-async-job-id-text={job.jobId}>{job.jobId}</code>
                            </span>
                            <span>
                              {tr("sky.settings.remoteJobStartedAt", "开始：{time}", {
                                time: formatTimestamp(job.startedAt),
                              })}
                            </span>
                            <span>
                              {tr("sky.settings.remoteJobDeadlineAt", "截止：{time}", {
                                time: formatTimestamp(job.deadlineAt),
                              })}
                            </span>
                            {job.retainUntil ? (
                              <span>
                                {tr("sky.settings.remoteJobRetainUntil", "产物保留至：{time}", {
                                  time: formatTimestamp(job.retainUntil),
                                })}
                              </span>
                            ) : null}
                            {job.deviceIds && job.deviceIds.length > 0 ? (
                              <span>
                                {tr("sky.settings.remoteEnvTaskDevices", "占用设备：{devices}", {
                                  devices: job.deviceIds
                                    .map((id) => formatDeviceDisplayName(id, targets))
                                    .join(i18n.get() === "en" ? ", " : "、"),
                                })}
                              </span>
                            ) : null}
                          </div>
                          {canDiscard ? (
                            <p className="sky-ext-mcp-desc" data-async-job-collect-hint={job.jobId}>
                              {tr(
                                "sky.settings.remoteJobCollectRetryHint",
                                "如需重试回收产物，请复制上方作业 ID，在项目组对话中交由对应成员执行 collect 重试。",
                              )}
                            </p>
                          ) : null}
                          <div className="sky-mobile-toolbar">
                            <Button
                              size="small"
                              variant="quiet"
                              data-action="remote-async-job-copy-id"
                              onClick={() => void handleCopyJobId(job.jobId)}
                            >
                              {copiedJobId === job.jobId
                                ? tr("sky.settings.remoteJobIdCopied", "已复制作业 ID")
                                : tr("sky.settings.remoteJobCopyIdBtn", "复制作业 ID")}
                            </Button>
                            {isNodeManaged && isRunning ? (
                              <Button
                                size="small"
                                variant="danger"
                                busy={busyJobId === job.jobId}
                                disabled={busyJobId !== null}
                                data-action="remote-async-job-cancel"
                                onClick={() => void handleAsyncJobAction(item, "cancel")}
                              >
                                {tr("sky.settings.remoteJobCancelBtn", "取消长作业")}
                              </Button>
                            ) : null}
                            {isNodeManaged && canDiscard ? (
                              <Button
                                size="small"
                                variant="default"
                                busy={busyJobId === job.jobId}
                                disabled={busyJobId !== null}
                                data-action="remote-async-job-discard"
                                onClick={() => void handleAsyncJobAction(item, "discard")}
                              >
                                {tr("sky.settings.remoteJobDiscardBtn", "放弃待收产物并释锁")}
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="sky-mobile-tier-card" data-authorized-asset-mounts-section="">
              <div className="sky-mobile-tier-head">
                <strong>
                  {tr("sky.settings.remoteAssetMountsTitle", "本机授权资产挂载目录（{count}）", {
                    count: assetMounts.length,
                  })}
                </strong>
                {isViewingRemote ? (
                  <span className="sky-lock-pill" data-remote-local-only="authorizedAssetMounts">
                    {LOCK_ICON}
                    <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                  </span>
                ) : null}
              </div>
              <p className="sky-ext-mcp-desc">
                {tr(
                  "sky.settings.remoteAssetMountsDesc",
                  "声明本机允许工作区按挂载键名引用的重资产目录（仅本机可增删，远端不可越权修改；自动拒绝系统根目录与凭据目录）。",
                )}
              </p>
              {assetMounts.length === 0 ? (
                <p className="sky-ext-mcp-desc" data-asset-mounts-empty="">
                  {tr("sky.settings.remoteAssetMountsEmpty", "尚未配置本机授权资产挂载目录。")}
                </p>
              ) : (
                <div className="sky-mobile-device-list" data-asset-mounts-list="">
                  {assetMounts.map(([key, spec]) => (
                    <div key={key} className="sky-mobile-device-card" data-asset-mount-key={key}>
                      <div className="sky-mobile-tier-head">
                        <div className="sky-mobile-badge-group">
                          <code className="sky-mobile-code">{key}</code>
                          <StatusBadge tone={spec.mode === "rw" ? "waiting" : "info"}>
                            {spec.mode === "rw"
                              ? tr("sky.settings.remoteAssetMountRw", "读写 (rw)")
                              : tr("sky.settings.remoteAssetMountRo", "只读 (ro)")}
                          </StatusBadge>
                        </div>
                        {!isViewingRemote ? (
                          <Button
                            size="small"
                            variant="default"
                            busy={savingMountKey === key}
                            disabled={savingMountKey !== null || saving}
                            data-action="remote-asset-mount-remove"
                            onClick={() => void handleRemoveAssetMount(key)}
                          >
                            {tr("sky.settings.remoteAssetMountRemoveBtn", "移除")}
                          </Button>
                        ) : null}
                      </div>
                      <code className="sky-mobile-code">{spec.hostPath}</code>
                    </div>
                  ))}
                </div>
              )}
              {!isViewingRemote ? (
                <div className="sky-mobile-form-stack">
                  {mountFormError ? <Notice tone="error" text={mountFormError} /> : null}
                  <div className="sky-mobile-field-grid">
                    <label className="sky-mobile-field">
                      <span>{tr("sky.settings.remoteAssetMountKeyLabel", "挂载键名")}</span>
                      <input
                        type="text"
                        className="sky-mobile-input sky-mobile-code"
                        data-field="remote-asset-mount-key"
                        disabled={loading || nodeHydrating || saving || savingMountKey !== null || !status}
                        value={mountKeyInput}
                        onChange={(e) => setMountKeyInput(e.target.value)}
                        placeholder="render-assets"
                      />
                    </label>
                    <label className="sky-mobile-field">
                      <span>{tr("sky.settings.remoteAssetMountPathLabel", "本机绝对目录路径")}</span>
                      <input
                        type="text"
                        className="sky-mobile-input sky-mobile-code"
                        data-field="remote-asset-mount-path"
                        disabled={loading || nodeHydrating || saving || savingMountKey !== null || !status}
                        value={mountPathInput}
                        onChange={(e) => setMountPathInput(e.target.value)}
                        placeholder="/Volumes/RenderAssets"
                      />
                    </label>
                  </div>
                  <div className="sky-mobile-radio-row">
                    <label className="sky-mobile-radio">
                      <input
                        type="radio"
                        name="hikoo-remote-asset-mount-mode"
                        data-field="remote-asset-mount-mode-ro"
                        checked={mountModeInput === "ro"}
                        disabled={savingMountKey !== null || !status}
                        onChange={() => setMountModeInput("ro")}
                      />
                      <span>{tr("sky.settings.remoteAssetMountRo", "只读 (ro)")}</span>
                    </label>
                    <label className="sky-mobile-radio">
                      <input
                        type="radio"
                        name="hikoo-remote-asset-mount-mode"
                        data-field="remote-asset-mount-mode-rw"
                        checked={mountModeInput === "rw"}
                        disabled={savingMountKey !== null || !status}
                        onChange={() => setMountModeInput("rw")}
                      />
                      <span>{tr("sky.settings.remoteAssetMountRw", "读写 (rw)")}</span>
                    </label>
                  </div>
                  <div className="sky-mobile-toolbar">
                    <Button
                      size="small"
                      variant="default"
                      busy={Boolean(savingMountKey && savingMountKey === mountKeyInput.trim())}
                      disabled={loading || nodeHydrating || saving || savingMountKey !== null || !status}
                      data-action="remote-asset-mount-add"
                      onClick={() => void handleAddAssetMount()}
                    >
                      {tr("sky.settings.remoteAssetMountAddBtn", "添加授权挂载")}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="sky-mobile-tier-card" data-storage-root-section="">
              <div className="sky-mobile-tier-head">
                <strong>{tr("sky.settings.remoteStorageRootTitle", "远端工作区缓存目录")}</strong>
                {isViewingRemote ? (
                  <span className="sky-lock-pill" data-remote-local-only="storageRoot">
                    {LOCK_ICON}
                    <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                  </span>
                ) : null}
              </div>
              <label className="sky-mobile-field">
                <span>
                  {tr(
                    "sky.settings.remoteStorageRootLabel",
                    "自定义绝对路径（留空使用默认目录；例如 Windows 可改放数据盘防系统盘膨胀）",
                  )}
                </span>
                <input
                  type="text"
                  className="sky-mobile-input sky-mobile-code"
                  data-field="remote-storage-root"
                  disabled={loading || nodeHydrating || saving || !status || isViewingRemote}
                  value={storageRootInput}
                  onChange={(e) => setStorageRootInput(e.target.value)}
                  placeholder={tr("sky.settings.remoteStorageRootPh", "留空使用默认工作区缓存目录")}
                />
              </label>
              {status?.resolvedStorageRoot && status.resolvedStorageRoot !== storageRootInput.trim() ? (
                <div className="sky-mobile-device-meta">
                  <span>
                    {tr("sky.settings.remoteStorageRootEffective", "当前生效目录：")}
                    <code className="sky-mobile-code">{status.resolvedStorageRoot}</code>
                  </span>
                </div>
              ) : null}
              {!isViewingRemote ? (
                <div className="sky-mobile-toolbar">
                  <Button
                    size="small"
                    variant="default"
                    busy={saving}
                    disabled={saving || loading || nodeHydrating || !status}
                    data-action="remote-storage-root-save"
                    onClick={() => void handleSaveStorageRoot(false)}
                  >
                    {tr("sky.settings.remoteStorageRootSaveBtn", "保存缓存目录")}
                  </Button>
                  {status?.storageRoot ? (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={saving || loading || nodeHydrating}
                      data-action="remote-storage-root-reset"
                      onClick={() => void handleSaveStorageRoot(true)}
                    >
                      {tr("sky.settings.remoteStorageRootResetBtn", "恢复默认目录")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </fieldset>
        </div>

        {/* 3.6 Mounted Target Environments, Redline Notes & Exclusive Device Leases */}
        <div className="paper-settings-row" data-setting-row="remoteTargets">
          <h2>
            {tr("sky.settings.remoteTargetsTitle", "本机挂载设备与运行目标（{count}）", {
              count: targets.length,
            })}
          </h2>
          <fieldset className="sky-mobile-form-stack">
            <div className="sky-mobile-tier-head">
              <p className="sky-ext-mcp-desc">
                {isViewingRemote
                  ? tr(
                      "sky.settings.remoteTargetsDescRemote",
                      "按需查看该电脑连接的手机、模拟器、Docker 与 WSL（无后台轮询耗电）。当前为只读查看；修改红线备注或释放独占占用请在该电脑本机操作。",
                    )
                  : tr(
                      "sky.settings.remoteTargetsDesc",
                      "按需探测本机连接的手机、模拟器、Docker 与 WSL（无后台轮询耗电），可为设备设置常驻红线备注或释放独占占用。",
                    )}
              </p>
              <Button
                size="small"
                variant="default"
                busy={targetsLoading}
                disabled={targetsLoading || loading}
                data-action="remote-targets-refresh"
                onClick={() => void refreshTargets(true)}
              >
                {tr("sky.settings.remoteTargetsRefreshBtn", "刷新挂载设备")}
              </Button>
            </div>

            {targets.length === 0 ? (
              <p className="sky-ext-mcp-desc" data-remote-targets-empty="">
                {tr("sky.settings.remoteTargetsEmpty", "暂未检测到在线手机、模拟器、Docker 或 WSL 目标；插入设备或启动模拟器后点「刷新挂载设备」即可发现。")}
              </p>
            ) : (() => {
              const primaryTargets = targets.filter((t) =>
                isPrimaryTarget(t, Boolean((deviceNoteDrafts[t.id] ?? "").trim())),
              );
              const secondaryTargets = targets.filter((t) =>
                !isPrimaryTarget(t, Boolean((deviceNoteDrafts[t.id] ?? "").trim())),
              );
              const renderTargetCard = (target: MountedTargetEnvironment) => {
                const stBadge = targetStateBadge(target.state);
                const savedNote = (target.redlineNote ?? status?.deviceNotes?.[target.id] ?? "").trim();
                const noteDraft = deviceNoteDrafts[target.id] ?? savedNote;
                const noteExpanded = Boolean(savedNote || noteDraft.trim() || expandedNoteIds[target.id]);
                const detailItems = target.details
                  ? Object.entries(target.details).filter(
                      ([k, v]) =>
                        Boolean(v) &&
                        !(k.toLowerCase() === "serial" && v.trim().toLowerCase() === target.name.trim().toLowerCase()),
                    )
                  : [];
                return (
                  <div key={target.id} className="sky-mobile-device-card" data-target-env-id={target.id}>
                    <div className="sky-mobile-tier-head">
                      <div className="sky-mobile-badge-group">
                        <strong>{target.name}</strong>
                        <StatusBadge tone="idle">{targetKindLabel(target.kind)}</StatusBadge>
                        {target.exclusive ? (
                          <StatusBadge tone="info">{tr("sky.settings.remoteTargetExclusive", "独占设备")}</StatusBadge>
                        ) : null}
                      </div>
                      <StatusBadge tone={stBadge.tone}>{stBadge.label}</StatusBadge>
                    </div>
                    {detailItems.length > 0 ? (
                      <div className="sky-mobile-device-meta">
                        {detailItems.map(([k, v]) => (
                          <span key={k}>
                            {tr("sky.settings.remoteTargetDetailPair", "{label}：{value}", {
                              label: formatTargetDetailLabel(k),
                              value: v,
                            })}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {target.lease ? (
                      <div className="sky-mobile-lease-bar" data-target-lease={target.id}>
                        <span>
                          {target.lease.summary?.trim()
                            ? tr("sky.settings.remoteTargetLeaseHeldSummary", "正在运行：{summary}（@{member}）", {
                                summary: target.lease.summary.trim(),
                                member: target.lease.memberId,
                              })
                            : tr("sky.settings.remoteTargetLeaseHeld", "当前被 @{member} 占用中", {
                                member: target.lease.memberId,
                              })}
                        </span>
                        {isViewingRemote ? (
                          <span className="sky-lock-pill" data-remote-local-only="forceRelease">
                            {LOCK_ICON}
                            <span>{tr("sky.settings.remoteLockedLocal", "仅本机可改")}</span>
                          </span>
                        ) : (
                          <Button
                            size="small"
                            variant="danger"
                            busy={releasingLeaseId === target.id}
                            disabled={releasingLeaseId !== null}
                            data-action="remote-lease-force-release"
                            onClick={() => void handleForceReleaseLease(target)}
                          >
                            {tr("sky.settings.remoteLeaseForceReleaseBtn", "强制释放占用")}
                          </Button>
                        )}
                      </div>
                    ) : null}
                    {isViewingRemote ? (
                      savedNote ? (
                        <div className="sky-mobile-device-meta" data-device-note-readonly={target.id}>
                          <span>
                            {tr("sky.settings.remoteDeviceNoteReadonlyLabel", "常驻红线备注：{note}", {
                              note: savedNote,
                            })}
                          </span>
                        </div>
                      ) : null
                    ) : noteExpanded ? (
                      <div className="sky-mobile-note-row">
                        <input
                          type="text"
                          maxLength={280}
                          className="sky-mobile-input"
                          data-field="remote-device-note"
                          data-device-note-id={target.id}
                          disabled={savingNoteId !== null || !status}
                          value={noteDraft}
                          onChange={(e) =>
                            setDeviceNoteDrafts((prev) => ({ ...prev, [target.id]: e.target.value }))
                          }
                          placeholder={tr(
                            "sky.settings.remoteDeviceNotePh",
                            "常驻红线备注（如：仅测 debug 包、禁止清空个人微信数据，最多 280 字）",
                          )}
                        />
                        <Button
                          size="small"
                          variant="default"
                          busy={savingNoteId === target.id}
                          disabled={savingNoteId !== null || !status}
                          data-action="remote-device-note-save"
                          onClick={() => void handleSaveDeviceNote(target.id)}
                        >
                          {tr("sky.settings.remoteDeviceNoteSaveBtn", "保存备注")}
                        </Button>
                      </div>
                    ) : (
                      <div className="sky-mobile-toolbar">
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="remote-device-note-expand"
                          onClick={() =>
                            setExpandedNoteIds((prev) => ({ ...prev, [target.id]: true }))
                          }
                        >
                          {tr("sky.settings.remoteDeviceNoteAddBtn", "+ 添加常驻红线备注")}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              };
              return (
                <div className="sky-mobile-device-list" data-remote-targets-list="">
                  {primaryTargets.map(renderTargetCard)}
                  {secondaryTargets.length > 0 ? (
                    <details className="sky-mobile-advanced" data-remote-targets-secondary="">
                      <summary className="sky-mobile-advanced-summary">
                        <span>
                          {tr("sky.settings.remoteTargetsSecondarySummary", "查看其余 {count} 台待机/离线目标", {
                            count: secondaryTargets.length,
                          })}
                        </span>
                      </summary>
                      <div className="sky-mobile-device-list">
                        {secondaryTargets.map(renderTargetCard)}
                      </div>
                    </details>
                  ) : null}
                </div>
              );
            })()}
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
                  const targetSnap = runtimeTargetById.get(node.hostId);
                  const isProtocolIncompatible = targetSnap?.errorCode === "PROTOCOL_INCOMPATIBLE";
                  const isFeatureUnsupported = targetSnap?.errorCode === "REMOTE_FEATURE_UNSUPPORTED";
                  return (
                    <div key={node.hostId} className="sky-mobile-device-card" data-bound-host-id={node.hostId}>
                      <div className="sky-mobile-tier-head">
                        <div>
                          <strong>{node.hostAlias || shortFingerprint(node.hostId)}</strong>
                        </div>
                        <StatusBadge
                          tone={
                            isProtocolIncompatible
                              ? "error"
                              : isFeatureUnsupported
                                ? "waiting"
                                : isActive
                                  ? "ok"
                                  : "idle"
                          }
                        >
                          {isProtocolIncompatible
                            ? tr("sky.runtime.statusProtocolIncompatible", "版本不兼容 · 请升级旧端")
                            : isFeatureUnsupported
                              ? tr("sky.runtime.statusFeatureUnsupported", "部分新能力需升级对端")
                              : isActive
                                ? tr("sky.runtime.currentBadge", "当前")
                                : tr("sky.settings.remoteBoundIdle", "已绑定")}
                        </StatusBadge>
                      </div>
                      {isProtocolIncompatible ? (
                        <Notice
                          tone="error"
                          text={tr(
                            "sky.settings.remoteProtocolIncompatibleHint",
                            "与该电脑的通信协议版本不兼容，请将两端 Hikoo 升级到同一主版本后再连接。",
                          )}
                        />
                      ) : isFeatureUnsupported ? (
                        <Notice
                          tone="warn"
                          text={tr(
                            "sky.settings.remoteFeatureUnsupportedHint",
                            "对端 Hikoo 版本较旧，暂不支持平台泳道或临时环境借用，请升级对端版本以获得完整体验。",
                          )}
                        />
                      ) : null}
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
