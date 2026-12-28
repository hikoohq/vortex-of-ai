import {
  isValidHikooId,
  type WorkspacePortLease,
  type WorkspacePortRange,
  type WorkspaceServiceProtocol,
  type WorkspaceServicesRpc,
  type WorkspaceServiceSnapshot,
  type WorkspaceServiceSpec,
  type WorkspaceServiceStatus,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import type { StatusTone } from "../controls.js";
import { formatVortexError, type VortexErrorLike } from "../errors.js";

export interface WorkspaceServicesSummary {
  workspaceId: string;
  totalDeclared: number;
  /** status === "ready" || status === "starting" */
  runningCount: number;
  readyCount: number;
  errorCount: number;
  /** kind === "external" active port leases */
  externalPortCount: number;
}

export interface WorkspacePortRangeDraft {
  readonly start: string;
  readonly end: string;
}

export interface WorkspaceServicesPanelProps {
  /** Target workspace ID */
  workspaceId: string;
  /** Layout mode: "drawer" (compact group drawer) | "detail" (workspace detail section) */
  mode?: "drawer" | "detail";
  /** Show collapsible read-only cross-workspace port allocations section (default false) */
  showGlobalPorts?: boolean;
  /** Read-only mode (e.g. missing workspace directory disables editing & start/stop) */
  readOnly?: boolean;
  /** Active flag: false pauses active fetching/events; true loads and tracks updates (default true) */
  active?: boolean;
  /** Controlled port-range draft merged into an enclosing page's bottom `PageSaveBar`. */
  portRangeDraft?: WorkspacePortRangeDraft;
  /** Controlled draft change callback paired with `portRangeDraft`. */
  onPortRangeDraftChange?: (next: WorkspacePortRangeDraft) => void;
  /** Hide the standalone bottom `PageSaveBar` (defaults to true when controlled via `portRangeDraft` + `onPortRangeDraftChange`). */
  hidePortRangeSaveBar?: boolean;
  /** Optional external validation error for controlled port-range inputs. */
  portRangeError?: string | null;
  /** Optional callback invoked when persisted `portRange` is loaded or refreshed. */
  onPortRangeLoaded?: (range: WorkspacePortRange | undefined) => void;
  /** Summary count callback for top-bar green dot / tab badge */
  onSummaryChange?: (summary: WorkspaceServicesSummary) => void;
  /** Unsaved form draft dirty callback */
  onDirtyChange?: (dirty: boolean) => void;
  /** Open service URL callback (defaults to bridge.openExternal -> window.open) */
  onOpenUrl?: (url: string) => void;
  /** Host status / toast feedback callback */
  onStatus?: (text: string, isError?: boolean) => void;
  className?: string;
}

export type WorkspaceServicesListResponse = WorkspaceServicesRpc["workspace.services.list"]["result"];
export type WorkspaceServicesSaveResponse = WorkspaceServicesRpc["workspace.services.save"]["result"];
export type WorkspaceServicesStartResponse = WorkspaceServicesRpc["workspace.services.start"]["result"];
export type WorkspaceServicesStopResponse = WorkspaceServicesRpc["workspace.services.stop"]["result"];
export type WorkspaceServicesLogsResponse = WorkspaceServicesRpc["workspace.services.logs"]["result"];
export type WorkspacePortsListResponse = WorkspaceServicesRpc["workspace.ports.list"]["result"];
export type WorkspacePortsReleaseResponse = WorkspaceServicesRpc["workspace.ports.release"]["result"];

export const MIN_USER_PORT = 1024;
export const MAX_USER_PORT = 65535;
export const MAX_DECLARED_SERVICES = 32;
export const MAX_SERVICE_ENV_ENTRIES = 64;

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const URL_TEMPLATE_RE = /^(?:https?|tcp):\/\//;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

export const FORBIDDEN_SERVICE_ENV_KEYS: ReadonlySet<string> = new Set([
  "HIKOO_WORKSPACE_ID",
  "HIKOO_SERVICE_ID",
  "HIKOO_MEMBER_KEY",
  "HIKOO_DAEMON_TOKEN",
  "ELECTRON_RUN_AS_NODE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "NODE_OPTIONS",
]);

/** Pure summary helper shared by WorkspaceServicesPanel and host badge counters. */
export function summarizeWorkspaceServices(
  workspaceId: string,
  services: readonly WorkspaceServiceSnapshot[],
  ports: readonly WorkspacePortLease[],
): WorkspaceServicesSummary {
  let runningCount = 0;
  let readyCount = 0;
  let errorCount = 0;
  for (const item of services) {
    if (item.status === "ready") {
      runningCount += 1;
      readyCount += 1;
    } else if (item.status === "starting") {
      runningCount += 1;
    } else if (item.status === "error") {
      errorCount += 1;
    }
  }
  let externalPortCount = 0;
  for (const lease of ports) {
    if (lease.kind === "external") externalPortCount += 1;
  }
  return {
    workspaceId,
    totalDeclared: services.length,
    runningCount,
    readyCount,
    errorCount,
    externalPortCount,
  };
}

/** Only http:// and https:// URLs (never tcp://) may render an Open button. */
export function isOpenableHttpUrl(
  url: string | undefined | null,
  protocol?: WorkspaceServiceProtocol,
): boolean {
  if (protocol === "tcp") return false;
  if (typeof url !== "string") return false;
  return /^https?:\/\/\S+$/i.test(url.trim());
}

/** Whether a running/starting service has saved config changes that require a restart to apply. */
export function isServiceRestartRequired(snapshot: WorkspaceServiceSnapshot): boolean {
  if (snapshot.status !== "ready" && snapshot.status !== "starting") return false;
  return snapshot.restartRequired === true;
}

export function serviceStatusTone(status: WorkspaceServiceStatus): StatusTone {
  switch (status) {
    case "ready":
      return "ok";
    case "starting":
      return "working";
    case "error":
      return "error";
    case "exited":
    case "stopped":
    default:
      return "idle";
  }
}

export function serviceStatusLabel(status: WorkspaceServiceStatus): string {
  switch (status) {
    case "ready":
      return tr("shared.services.status.ready", "运行就绪");
    case "starting":
      return tr("shared.services.status.starting", "启动中");
    case "exited":
      return tr("shared.services.status.exited", "已退出");
    case "error":
      return tr("shared.services.status.error", "异常");
    case "stopped":
    default:
      return tr("shared.services.status.stopped", "已停止");
  }
}

export function slugifyServiceId(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return isValidHikooId(base) ? base : "";
}

export function formatCommandDisplay(command: string | readonly string[]): string {
  if (typeof command === "string") return command;
  return command
    .map((part) => (part.length === 0 || /\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

export function isValidRelativeWorkspaceCwd(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-z]:/i.test(trimmed) ||
    /[\\\x00-\x1f\x7f-\x9f]/.test(trimmed)
  ) {
    return false;
  }
  return !trimmed.split("/").some((part) => !part || part === "." || part === "..");
}

export function isValidServiceEnvKey(key: string): boolean {
  return ENV_KEY_RE.test(key) && !FORBIDDEN_SERVICE_ENV_KEYS.has(key.toUpperCase());
}

export function parsePortNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < MIN_USER_PORT || num > MAX_USER_PORT) return null;
  return num;
}

export function validatePortRangeInputs(
  startText: string,
  endText: string,
): { ok: true; value: WorkspacePortRange | null } | { ok: false; error: string; field: "start" | "end" | "both" } {
  const startTrimmed = startText.trim();
  const endTrimmed = endText.trim();
  if (!startTrimmed && !endTrimmed) {
    return { ok: true, value: null };
  }
  if (!startTrimmed || !endTrimmed) {
    return {
      ok: false,
      field: !startTrimmed ? "start" : "end",
      error: tr(
        "shared.services.range.errBoth",
        "起始端口与结束端口需同时填写，或全部留空使用默认池。",
      ),
    };
  }
  const start = parsePortNumber(startTrimmed);
  const end = parsePortNumber(endTrimmed);
  if (start === null || end === null || start > end) {
    const field: "start" | "end" | "both" =
      start === null && end !== null
        ? "start"
        : start !== null && end === null
          ? "end"
          : "both";
    return {
      ok: false,
      field,
      error: tr(
        "shared.services.range.errBounds",
        "端口须为 1024–65535 之间的整数，且起始端口不得大于结束端口。",
      ),
    };
  }
  return { ok: true, value: { start, end } };
}

export function hasMultilineEnvValue(env?: Record<string, string>): boolean {
  if (!env) return false;
  return Object.values(env).some((v) => v.includes("\n") || v.includes("\r"));
}

export function formatEnvLines(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

export function parseEnvLines(
  text: string,
): { ok: true; env: Record<string, string> | undefined } | { ok: false; line: number } {
  const lines = text.split(/\r?\n/);
  const result: Record<string, string> = {};
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (!raw.trim()) continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) return { ok: false, line: i + 1 };
    const key = raw.slice(0, eq).trim();
    const val = raw.slice(eq + 1);
    if (!isValidServiceEnvKey(key) || val.includes("\0") || val.length > 4096) {
      return { ok: false, line: i + 1 };
    }
    if (!Object.hasOwn(result, key)) {
      count += 1;
      if (count > MAX_SERVICE_ENV_ENTRIES) return { ok: false, line: i + 1 };
    }
    result[key] = val;
  }
  return { ok: true, env: count > 0 ? result : undefined };
}

export function validateUrlTemplateInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return false;
  return URL_TEMPLATE_RE.test(trimmed);
}

export function validateHealthPathInput(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > 256 || !trimmed.startsWith("/") || /\s/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  return true;
}

export function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatServiceRuntimeError(
  input: Pick<WorkspaceServiceSnapshot, "lastError" | "exitCode" | "signal">,
): string | undefined {
  const raw = typeof input.lastError === "string" ? input.lastError.trim() : "";
  if (!raw) return undefined;
  const codeMatch = /^Service exited with code (-?\d+)\.?$/i.exec(raw);
  if (codeMatch) {
    return tr("shared.services.error.exitedCode", "服务异常退出（退出码 {code}）。", {
      code: codeMatch[1],
    });
  }
  const signalMatch = /^Service exited with ([A-Z0-9_+-]+)\.?$/.exec(raw);
  if (signalMatch) {
    return tr("shared.services.error.exitedSignal", "服务被信号 {signal} 终止。", {
      signal: signalMatch[1],
    });
  }
  if (raw === "Service health check timed out.") {
    return tr("shared.services.error.healthTimedOut", "服务健康检查超时，未能按期就绪。");
  }
  if (raw === "Service stopped before it was ready.") {
    return tr("shared.services.error.stoppedBeforeReady", "服务在就绪前已停止。");
  }
  return raw;
}

export function formatServiceSystemLog(text: string): string {
  const raw = text.trim();
  switch (raw) {
    case "Service starting.":
      return tr("shared.services.logs.sysStarting", "服务正在启动。");
    case "Service ready.":
      return tr("shared.services.logs.sysReady", "服务已就绪。");
    case "Service stopped.":
      return tr("shared.services.logs.sysStopped", "服务已停止。");
    case "Service exited.":
      return tr("shared.services.logs.sysExited", "服务已退出。");
    case "Service error.":
      return tr("shared.services.logs.sysError", "服务异常停止。");
    default:
      return formatServiceRuntimeError({ lastError: text }) ?? text;
  }
}

export function formatWorkspaceServiceError(error: unknown): string {
  return formatVortexError(error, {
    PORT_CONFLICT: (err: VortexErrorLike) => {
      const details = err.details ?? {};
      const port = typeof details.port === "number" ? details.port : "?";
      const conflictObj =
        details.conflict && typeof details.conflict === "object"
          ? (details.conflict as Record<string, unknown>)
          : undefined;
      const workspace =
        (typeof conflictObj?.workspaceId === "string" && conflictObj.workspaceId) || "—";
      const service =
        (typeof conflictObj?.label === "string" && conflictObj.label) ||
        (typeof conflictObj?.serviceId === "string" && conflictObj.serviceId) ||
        "—";
      const suggested = typeof details.suggestedPort === "number" ? details.suggestedPort : undefined;
      if (suggested !== undefined) {
        return tr(
          "shared.services.error.portConflictSuggest",
          "端口 :{port} 已被工作区「{workspace}」的 {service} 占用，建议改用空闲端口 :{suggested}。",
          { port, workspace, service, suggested },
        );
      }
      return tr(
        "shared.services.error.portConflict",
        "端口 :{port} 已被工作区「{workspace}」的 {service} 占用。",
        { port, workspace, service },
      );
    },
    PORT_RANGE_EXHAUSTED: () =>
      tr(
        "shared.services.error.portRangeExhausted",
        "当前端口段已无可用空闲端口，请扩大端口段或停止闲置服务。",
      ),
    SERVICE_NOT_FOUND: () =>
      tr("shared.services.error.serviceNotFound", "未找到该服务声明，请刷新列表。"),
    SERVICE_MANAGED_PORT: () =>
      tr(
        "shared.services.error.managedPort",
        "该端口由运行中的托管服务占用，请先停止服务再释放端口。",
      ),
    SERVICE_START_FAILED: (err: VortexErrorLike) => {
      const rawLastError =
        typeof err.details?.lastError === "string" && err.details.lastError.trim()
          ? err.details.lastError.trim()
          : "";
      const localized = formatServiceRuntimeError({
        lastError: rawLastError || undefined,
        exitCode: typeof err.details?.exitCode === "number" ? err.details.exitCode : undefined,
        signal: typeof err.details?.signal === "string" ? err.details.signal : undefined,
      });
      if (localized) {
        return tr("shared.services.error.startFailed", "服务启动失败：{detail}", {
          detail: localized,
        });
      }
      return tr(
        "shared.services.error.startFailedGeneric",
        "服务未能正常就绪，请展开日志排查启动命令或端口配置。",
      );
    },
  });
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to execCommand below.
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function samePortRange(a?: WorkspacePortRange | null, b?: WorkspacePortRange | null): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.start === b.start && a.end === b.end;
}

export function buildServiceSpecFromForm(
  base: WorkspaceServiceSpec | null,
  input: {
    id: string;
    name: string;
    commandText: string;
    preserveArgv: boolean;
    cwd: string;
    protocol: WorkspaceServiceProtocol;
    preferredPort: number | null;
    envVar: string;
    healthPath: string;
    urlTemplate: string;
    env: Record<string, string> | undefined;
    preserveEnv?: boolean;
    autoStart: boolean;
  },
): WorkspaceServiceSpec {
  const next: WorkspaceServiceSpec = {
    ...(base ?? {}),
    id: input.id,
    name: input.name,
    command: input.preserveArgv && base && Array.isArray(base.command) ? [...base.command] : input.commandText,
  };

  if (input.cwd) next.cwd = input.cwd;
  else delete next.cwd;

  if (input.preserveEnv && base?.env && Object.keys(base.env).length > 0) {
    next.env = { ...base.env };
  } else if (input.env && Object.keys(input.env).length > 0) {
    next.env = input.env;
  } else {
    delete next.env;
  }

  const basePort = base?.port && typeof base.port === "object" ? { ...base.port } : {};
  if (input.preferredPort !== null) basePort.preferred = input.preferredPort;
  else delete basePort.preferred;

  if (input.envVar && input.envVar !== "PORT") basePort.envVar = input.envVar;
  else delete basePort.envVar;

  if (input.protocol !== "http") basePort.protocol = input.protocol;
  else delete basePort.protocol;

  if (Object.keys(basePort).length > 0) next.port = basePort;
  else delete next.port;

  if (input.urlTemplate) next.urlTemplate = input.urlTemplate;
  else delete next.urlTemplate;

  if (input.protocol !== "tcp" && input.healthPath) next.healthPath = input.healthPath;
  else delete next.healthPath;

  if (input.autoStart) next.autoStart = true;
  else delete next.autoStart;

  return next;
}
