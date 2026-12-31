import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DETAIL_CODES,
  HARNESS_STEER_REASONS,
  VortexError,
  conflict,
  failedPrecondition,
  invalidArgument,
  isSecretRef,
  isVortexError,
  notSupported,
  timeoutError,
  unavailable,
  type ExecutionPermissionMode,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessMessage,
  type HarnessMessagePart,
  type HarnessNativeCommand,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionMetrics,
  type HarnessSessionOptions,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import { createActivityWatchdog, DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS } from "./activity-watchdog.js";
import { cachedFileSize, pageHistory } from "./history.js";
import { JsonRpcPeer } from "./json-rpc.js";
import { resolveElectronNodeExecPath, resolveMacMainAppExecPath } from "./macos-bundle.js";
import {
  buildSessionMetrics,
  extractAcpPromptUsage,
  extractAcpUsageUpdate,
  mergeSessionMetrics,
  type AcpUsageUpdate,
  type AcpPromptUsage,
} from "./metrics.js";
import { findPathExecutables, spawnOwned, stopOwned } from "./process.js";
import { isPathWithin } from "./storage.js";
import { LineTransport } from "./transport.js";

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;

export const DEFAULT_ACP_INIT_TIMEOUT_MS = 15_000;
export const DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS = 60_000;
export const DEFAULT_ACP_COLD_START_RETRY_BACKOFF_MS = 1_200;

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http" | "sse"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface AcpConnection {
  peer: JsonRpcPeer;
  steering: boolean;
  closeSession: boolean;
  agentCapabilities: Record<string, unknown>;
  authMethods?: unknown[];
  failureContext(): string | undefined;
  stop(): Promise<void>;
  /** Confirms that the owned process tree and launch resources are gone before another attempt. */
  stopAndConfirmCleanup?(): Promise<boolean>;
}

export interface ConnectAcpOptions {
  label: string;
  timeoutMs?: number;
  diagnostics?: ReadonlyArray<readonly [RegExp, string]>;
  onStop?: () => Promise<void>;
}

export interface BuildAcpMcpServersOptions {
  label: string;
  cwd?: string;
  env?: Record<string, string>;
  extraDirs?: string[];
  agentCapabilities?: Record<string, unknown>;
}

export interface AcpSessionOpenOptions {
  label: string;
  targetId: string;
  cwd: string;
  sessionOpenTimeoutMs?: number;
  resume?: boolean;
  nativeSessionId?: string;
  mcpServers?: AcpMcpServer[];
  rawMcpServers?: HarnessSessionOptions["mcpServers"];
  mcpEnv?: Record<string, string>;
  mcpExtraDirs?: string[];
  systemPrompt?: string;
  extraDirs?: string[];
  model?: { provider?: string; model: string };
  requireAdvertisedModel?: boolean;
  reasoningEffort?: string;
  /** Alternate effort selector whose advertised choices and applied value are verified. */
  reasoningEffortConfigId?: string;
  mode?: string;
  requireMode?: boolean;
  usingGateway?: boolean;
  permissionPolicy?: "reject" | "allow-once";
  approvePermissionOnce?: (params: Record<string, unknown>) => boolean;
  readHistory?: (options: HarnessHistoryOptions & { nativeSessionId: string }) => Promise<HarnessHistoryResult>;
  locateFile?: (nativeSessionId: string) => Promise<string | null | undefined>;
}

type SessionPermissionOptions = Pick<HarnessSessionOptions, "permissionMode" | "omitTools" | "assessmentWorkspace">;

export function effectiveSessionPermissionMode(options: SessionPermissionOptions): ExecutionPermissionMode {
  return options.omitTools || options.assessmentWorkspace ? "inherit" : options.permissionMode ?? "inherit";
}

export function acpSessionPermissions(
  options: SessionPermissionOptions,
  approveConfiguredMcp?: AcpSessionOpenOptions["approvePermissionOnce"],
): Pick<AcpSessionOpenOptions, "permissionPolicy" | "approvePermissionOnce"> {
  const mode = effectiveSessionPermissionMode(options);
  if (mode === "full-access") return { permissionPolicy: "allow-once" };
  if (mode === "read-only") return { permissionPolicy: "reject", approvePermissionOnce: approveConfiguredMcp };
  if (mode === "edits") {
    return {
      permissionPolicy: "reject",
      approvePermissionOnce: params => {
        const kind = asRecord(params.toolCall)?.kind;
        return kind === "edit" || kind === "read" || kind === "search" || approveConfiguredMcp?.(params) === true;
      },
    };
  }
  return { permissionPolicy: "reject", approvePermissionOnce: approveConfiguredMcp };
}

export interface AcpSendOptions extends HarnessSendOptions {
  /** Observe native progress that is not mirrored in ACP updates for this prompt. */
  watchPromptActivity?: (touch: () => void) => (() => void) | void;
}

export interface AcpStdioSessionOptions {
  label: string;
  targetId: string;
  connection: AcpConnection;
  nativeSessionId: string;
  configOptions?: unknown;
  expectedModel?: AcpSessionOpenOptions["model"];
  initialModelUpdate?: unknown[];
  initialTranscript?: HarnessMessage[];
  initialUsage?: AcpUsageUpdate;
  initialCommands?: readonly HarnessNativeCommand[];
  pendingSystemPrompt?: string;
  usingGateway?: boolean;
  blockingToolWarnDelayMs?: number;
  promptIdleTimeoutMs?: number;
  permissionPolicy?: "reject" | "allow-once";
  approvePermissionOnce?: (params: Record<string, unknown>) => boolean;
  readHistory?: (options: HarnessHistoryOptions & { nativeSessionId: string }) => Promise<HarnessHistoryResult>;
  locateFile?: (nativeSessionId: string) => Promise<string | null | undefined>;
}

const STDERR_LIMIT = 4 * 1024;
const MAX_ACP_COMMANDS = 256;
const COMPLETE_STOPS = new Set(["end_turn", "refusal"]);
const AUTH_ERROR_PATTERN = /\b(?:authentication required|not logged in|unauthorized|auth_required|authentication_error|invalid_api_key|incorrect api key|invalid (?:x-)?api[- ]?key|missing api key)\b|(?:^|[\s:(])(?:http\s*|status(?:\s+code)?[:=\s]+)401\b|\b401\s+(?:unauthorized|authentication|invalid)\b/i;

// Inline Node wrapper so every stdio MCP server honors server.cwd and strips parent gateway/sibling credentials,
// matching opencode/src/mcp-stdio.ts even inside esbuild single-file bundles.
const MCP_STDIO_WRAPPER = [
  'const { spawn } = require("node:child_process");',
  'const fs = require("node:fs");',
  'const [cwd, keysJson, electronNode, rawCmd, ...args] = process.argv.slice(1);',
  'const ownKeys = JSON.parse(keysJson || "[]");',
  'if (!cwd || !rawCmd || !Array.isArray(ownKeys)) process.exit(2);',
  'const allow = /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|SHELL|LANG|LC_[A-Z_]+|TZ|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|(?:HTTPS?|ALL|NO)_PROXY|HOME|USERPROFILE|XDG_(?:CONFIG|DATA|STATE|CACHE)_HOME|TMPDIR|TEMP|TMP)$/i;',
  'const keep = new Set(ownKeys.filter(k => typeof k === "string"));',
  'const env = {};',
  'for (const [k, v] of Object.entries(process.env)) { if (typeof v === "string" && (allow.test(k) || keep.has(k))) env[k] = v; }',
  'let cmd = rawCmd;',
  'if (process.platform === "win32" && /\\.(?:cmd|bat)$/i.test(cmd)) {',
  '  const exe = cmd.replace(/\\.(?:cmd|bat)$/i, ".exe");',
  '  if (fs.existsSync(exe)) cmd = exe;',
  '}',
  'if (electronNode === "1" || (cmd === process.execPath && process.versions.electron)) env.ELECTRON_RUN_AS_NODE = "1";',
  'let child;',
  'if (process.platform === "win32" && /\\.(?:cmd|bat)$/i.test(cmd)) {',
  '  if ([cmd, ...args].some(a => /[\\r\\n]/.test(a))) process.exit(2);',
  '  const escMeta = s => s.replace(/([()%!^"<>&|;, ])/g, "^$1");',
  '  const escArg = s => escMeta(`"${s.replace(/(\\\\*)"/g, "$1$1\\\\\\"").replace(/(\\\\*)$/, "$1$1")}"`);',
  '  const cmdLine = [escMeta(cmd), ...args.map(escArg)].join(" ");',
  '  const comspec = env.COMSPEC || process.env.COMSPEC || "cmd.exe";',
  '  child = spawn(comspec, ["/d", "/s", "/c", `"${cmdLine}"`], { cwd, env, stdio: "inherit", windowsHide: true, windowsVerbatimArguments: true, shell: false });',
  '} else {',
  '  child = spawn(cmd, args, { cwd, env, stdio: "inherit", windowsHide: true, shell: false });',
  '}',
  'for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { child.kill(sig); } catch {} });',
  'child.once("error", () => process.exit(1));',
  'child.once("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));',
].join(" ");

export const DEFAULT_ACP_DIAGNOSTICS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:SyntaxError|YAMLParseError|ConfigInvalidError|ConfigJsonError)\b|invalid (?:inline )?config(?:uration)?|failed to (?:read|parse|load) (?:the )?(?:config|patch)/i,
    "invalid or unreadable configuration"],
  [/\b(?:EACCES|EPERM|SQLITE_READONLY)\b|permission denied/i, "permission denied"],
  [/\b(?:ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|cannot find (?:module|package)/i, "required file or dependency missing"],
  [/\b(?:MISSING_CREDENTIAL|authentication_error|invalid_api_key)\b|missing (?:api key|credential)|unauthorized|authentication required|(?:http|status)[^\n]*\b401\b/i, "missing or invalid credential"],
  [/\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked/i, "database locked"],
  [/\b(?:ENOSPC|SQLITE_FULL)\b|no space left on device/i, "storage full"],
  [/requires Node/i, "incompatible Node.js runtime"],
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readAcpPermissionOptions(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(value => {
    const option = asRecord(value);
    const kind = option?.kind;
    const optionId = asString(option?.optionId);
    if (!optionId || (kind !== "allow_once" && kind !== "reject_once" && kind !== "allow_always" && kind !== "reject_always")) return [];
    return [{ kind, optionId }];
  });
}

function acpCommandText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, limit).trimEnd() || undefined;
}

function acpCommandSource(value: unknown): HarnessNativeCommand["source"] {
  if (value === "builtin" || value === "project" || value === "skill") return value;
  if (value === "command" || value === "user" || value === "workspace") return "project";
}

function isAcpCommandName(name: string): boolean {
  return name.length > 0 && name.length <= 128 && !/[\s/\p{Cc}]/u.test(name);
}

export function readAcpCommands(raw: unknown): HarnessNativeCommand[] | undefined {
  if (!Array.isArray(raw)) return;
  const names = new Set<string>();
  const commands: HarnessNativeCommand[] = [];
  for (const item of raw) {
    const command = asRecord(item);
    if (!command || typeof command.name !== "string") continue;
    const name = command.name.replace(/^\//, "");
    if (!isAcpCommandName(name)) continue;
    const key = name.toLowerCase();
    if (names.has(key)) continue;
    names.add(key);
    const description = acpCommandText(command.description, 240);
    const argHint = acpCommandText(asRecord(command.input)?.hint, 120) ?? acpCommandText(command.argHint, 120);
    const source = acpCommandSource(command.source) ?? acpCommandSource(asRecord(command._meta)?.source);
    commands.push({ name, dispatch: "prompt", ...(description && { description }), ...(argHint && { argHint }), ...(source && { source }) });
    if (commands.length === MAX_ACP_COMMANDS) break;
  }
  return commands;
}

export function acpCommandsUpdate(update: unknown) {
  const frame = asRecord(update);
  if (frame?.sessionUpdate === "available_commands_update") return readAcpCommands(frame.availableCommands);
}

const observedAcpSessions = new WeakSet<JsonRpcPeer>();

export function captureAcpCommands(peer: JsonRpcPeer) {
  const pending = new Map<string, HarnessNativeCommand[]>();
  const models = new Map<string, unknown[]>();
  const observeSession = (params: Record<string, unknown>) => {
    if ([params.sessionId, asRecord(params.session)?.sessionId].some(id => typeof id === "string" && id.trim().length > 0)) {
      observedAcpSessions.add(peer);
    }
  };
  const offNotifications = peer.onAnyNotification((_, params) => observeSession(params));
  const offPermission = peer.onRequest("session/request_permission", (params) => {
    observeSession(params);
    return { outcome: { outcome: "cancelled" } };
  });
  const offCommands = peer.onNotification("session/update", (params) => {
    if (typeof params.sessionId !== "string") return;
    const commands = acpCommandsUpdate(params.update);
    if (commands) pending.set(params.sessionId, commands);
    const update = asRecord(params.update);
    if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)
        && update.configOptions.some(opt => asRecord(opt)?.id === "model"))
      models.set(params.sessionId, update.configOptions);
  });
  return {
    modelUpdate: (sessionId: string) => models.get(sessionId),
    read: (sessionId: string, response: unknown) => pending.get(sessionId) ?? readAcpCommands(asRecord(response)?.availableCommands),
    dispose: () => { offNotifications(); offPermission(); offCommands(); },
  };
}

function displayValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((item) => {
    const block = asRecord(item);
    const inner = asRecord(block?.content) ?? block;
    return typeof inner?.text === "string" ? [inner.text] : [];
  }).join("\n") || undefined;
}

function mapAcpToolStatus(status: unknown): ToolPart["status"] {
  switch (status) {
    case "streaming":
    case "pending":
      return "pending";
    case "running":
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "error";
    default:
      return undefined;
  }
}

const RUNTIME_MODEL_PREFIX = /^\$runtime\|[^|]+\|/;
const MODEL_AUTH_SUFFIX = /\((?:openai|anthropic|gemini|vertex-ai|qwen-oauth|dashscope|bailian)\)$/;

export function extractServedModel(raw: string): string {
  let value = raw.trim();
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && typeof parsed[1] === "string" && parsed[1].trim()) {
      value = parsed[1].trim();
    }
  } catch {
    // Plain or provider-qualified model string.
  }
  value = value.replace(RUNTIME_MODEL_PREFIX, "").replace(MODEL_AUTH_SUFFIX, "").trim();
  return value || raw.trim();
}

async function resolveSpawnCwd(cwd: string): Promise<string> {
  const isDir = await stat(cwd)
    .then((info) => info.isDirectory())
    .catch(() => false);
  return isDir ? cwd : tmpdir();
}

function collectErrorDetailText(value: unknown, budget = { remaining: 2048 }): string {
  if (budget.remaining <= 0 || value === null || value === undefined) return "";
  if (typeof value === "string") {
    const chunk = value.slice(0, budget.remaining);
    budget.remaining -= chunk.length;
    return chunk;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    const chunk = String(value);
    budget.remaining -= chunk.length;
    return chunk;
  }
  if (Array.isArray(value)) {
    return value.map((item) => collectErrorDetailText(item, budget)).filter(Boolean).join(" ");
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => {
        const text = collectErrorDetailText(v, budget);
        return text ? `${k}: ${text}` : "";
      })
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

export function classifyAcpError(
  error: unknown,
  options: { label: string; usingGateway?: boolean },
): Error {
  if (isVortexError(error) && error.code === "INTERNAL") {
    const detailText = collectErrorDetailText(error.details);
    const haystack = detailText ? `${error.message}\n${detailText}` : error.message;
    if (AUTH_ERROR_PATTERN.test(haystack)) {
      if (options.usingGateway) {
        return failedPrecondition(
          `${options.label} rejected authentication while using the configured gateway.`,
          { code: "GATEWAY_AUTH_FAILED" },
        );
      }
      return failedPrecondition(
        `${options.label} requires account login before starting a session.`,
        { code: DETAIL_CODES.LOGIN_REQUIRED },
      );
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function commonCliExtraDirs(): string[] {
  if (process.platform === "win32") return [];
  const home = homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export async function buildAcpMcpServers(
  mcpServers: HarnessSessionOptions["mcpServers"],
  options: BuildAcpMcpServersOptions,
): Promise<AcpMcpServer[]> {
  if (!mcpServers?.length) return [];
  const mcpCaps = asRecord(options.agentCapabilities?.mcpCapabilities);
  const sessionCwd = options.cwd ? resolve(options.cwd) : undefined;
  const nodeExecPath = resolveElectronNodeExecPath(), mainExecPath = resolveMacMainAppExecPath();
  const electron = Boolean(process.versions.electron) || nodeExecPath !== mainExecPath;
  const result: AcpMcpServer[] = [];

  for (const server of mcpServers) {
    if (server.transport === "stdio") {
      let command = server.command;
      if (!isAbsolute(command)) {
        const found = (await findPathExecutables([command], {
          env: options.env,
          extraDirs: options.extraDirs ?? commonCliExtraDirs(),
        }))[0];
        if (!found) {
          throw failedPrecondition(`Could not resolve absolute path for MCP command "${command}" on server "${server.name}".`);
        }
        command = found;
      }
      const envEntries: Array<{ name: string; value: string }> = [];
      for (const [name, value] of Object.entries(server.env ?? {})) {
        if (isSecretRef(value)) {
          throw failedPrecondition(`Unresolved SecretRef "${name}" on ${options.label} MCP server "${server.name}".`);
        }
        envEntries.push({ name, value });
      }
      const ownKeys = envEntries.map((entry) => entry.name);
      const effectiveCwd = server.cwd ? resolve(server.cwd) : (sessionCwd ?? process.cwd());
      const electronNode = electron && (command === nodeExecPath || command === process.execPath || command === mainExecPath);
      if (electronNode) command = nodeExecPath;
      if (electron && !envEntries.some((entry) => entry.name === "ELECTRON_RUN_AS_NODE")) {
        envEntries.push({ name: "ELECTRON_RUN_AS_NODE", value: "1" });
      }
      result.push({
        name: server.name,
        command: nodeExecPath,
        args: ["-e", MCP_STDIO_WRAPPER, "--", effectiveCwd, JSON.stringify(ownKeys), electronNode ? "1" : "", command, ...(server.args ?? [])],
        env: envEntries,
      });
    } else if (server.transport === "http" || server.transport === "sse") {
      if (server.transport === "sse" && mcpCaps?.sse !== true) {
        throw notSupported(
          `${options.label} does not support SSE MCP servers ("${server.name}").`,
          { code: "ADAPTER_MCP_TRANSPORT_UNSUPPORTED", transport: "sse", server: server.name },
        );
      }
      if (server.transport === "http" && mcpCaps && mcpCaps.http === false) {
        throw notSupported(
          `${options.label} does not support HTTP MCP servers ("${server.name}").`,
          { code: "ADAPTER_MCP_TRANSPORT_UNSUPPORTED", transport: "http", server: server.name },
        );
      }
      const headers: Array<{ name: string; value: string }> = [];
      for (const [name, value] of Object.entries(server.headers ?? {})) {
        if (isSecretRef(value)) {
          throw failedPrecondition(`Unresolved SecretRef header "${name}" on ${options.label} MCP server "${server.name}".`);
        }
        headers.push({ name, value });
      }
      result.push({
        type: server.transport,
        name: server.name,
        url: server.url,
        headers,
      });
    } else {
      throw notSupported(
        `${options.label} does not support MCP transport "${String((server as { transport?: unknown }).transport)}".`,
        { code: "ADAPTER_MCP_TRANSPORT_UNSUPPORTED" },
      );
    }
  }
  return result;
}

export function findAcpModelOptionValue(
  configOptions: unknown[],
  target: { provider?: string; model: string },
  requiredBy?: string,
): string | undefined {
  const modelOption = configOptions.map(asRecord).find((opt) => opt?.id === "model");
  if (!modelOption || !Array.isArray(modelOption.options)) return undefined;
  const exactTuple = target.provider ? JSON.stringify([target.provider, target.model]) : undefined;
  const exactSlash = target.provider ? `${target.provider}/${target.model}` : undefined;
  const candidates: Array<{ value: string; name?: string }> = [];
  for (const entry of modelOption.options) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        const item = asRecord(nested);
        const val = asString(item?.value);
        if (val) candidates.push({ value: val, name: asString(item?.name) ?? undefined });
      }
    } else {
      const val = asString(rec.value);
      if (val) candidates.push({ value: val, name: asString(rec.name) ?? undefined });
    }
  }
  if (exactTuple && candidates.some((c) => c.value === exactTuple)) return exactTuple;
  if (exactSlash && candidates.some((c) => c.value === exactSlash)) return exactSlash;
  if (target.provider) {
    const qualified = `${target.model}(${target.provider})`;
    const match = candidates.find(c => c.value.replace(RUNTIME_MODEL_PREFIX, "") === qualified);
    if (match) return match.value;
  }
  const matches = candidates.filter(c => {
    if (c.value === target.model) return true;
    if (target.provider && MODEL_AUTH_SUFFIX.test(c.value)) return false;
    return c.name === target.model || extractServedModel(c.value) === target.model || c.value.endsWith(`/${target.model}`);
  });
  const current = asString(modelOption.currentValue);
  const matched = matches.length > 1 ? matches.find(c => c.value === current) : matches[0];
  if (!matched && candidates.length && requiredBy)
    throw failedPrecondition(`${requiredBy} does not offer the selected model. Refresh the model list and select again.`);
  return matched?.value;
}

export function unwrapWorkspaceSandboxPlan<T extends HarnessLaunchPlan>(plan: T): T {
  const wrapper = plan.env.HIKOO_SANDBOX_EXEC;
  const env = Object.fromEntries(Object.entries(plan.env).filter(([key]) => !key.startsWith("HIKOO_SANDBOX_")));
  if (wrapper && wrapper !== plan.command) return { ...plan, command: wrapper, args: [plan.command, ...plan.args], env };
  return { ...plan, env };
}

export async function connectAcpStdio(
  plan: HarnessLaunchPlan,
  options: ConnectAcpOptions,
): Promise<AcpConnection> {
  const { label, timeoutMs = DEFAULT_ACP_INIT_TIMEOUT_MS, diagnostics = DEFAULT_ACP_DIAGNOSTICS, onStop } = options;
  plan = unwrapWorkspaceSandboxPlan(plan);
  const child = await spawnOwned(plan.command, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stopped: Promise<boolean> | undefined;
  const stopChild = () => stopped ??= Promise.resolve().then(async () => {
    const terminated = await stopOwned(child).catch(() => false);
    try { await onStop?.(); } catch { return false; }
    return terminated;
  });

  if (!child.stdout || !child.stdin || !child.stderr) {
    await stopChild();
    throw unavailable(`${label} ACP did not open its stdio pipes.`);
  }

  let stderr: Buffer = Buffer.alloc(0);
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk.subarray(-STDERR_LIMIT)]).subarray(-STDERR_LIMIT);
  });
  child.stderr.on("error", () => {});

  const failureContext = () => {
    const tail = stderr.toString("utf8");
    const matched = diagnostics.filter(([pattern]) => pattern.test(tail)).map(([, diag]) => diag);
    const exit = child.exitCode !== null ? `exit code ${child.exitCode}` : child.signalCode ?? undefined;
    const parts = [...matched, exit].filter(Boolean);
    return parts.length ? `${label} ACP diagnostic: ${parts.join(", ")}.` : undefined;
  };

  const peer = new JsonRpcPeer(
    new LineTransport({ input: child.stdout, output: child.stdin }),
    { defaultTimeoutMs: timeoutMs },
  );
  const stopAndConfirmCleanup = () => {
    peer.close();
    return stopChild();
  };
  const stop = async () => { await stopAndConfirmCleanup(); };
  peer.onClose(() => void stopChild());
  child.once("error", () => peer.close());
  child.once("exit", () => peer.close());

  try {
    const info = asRecord(await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} }, timeoutMs));
    if (info?.protocolVersion !== 1) {
      throw unavailable(`${label} did not negotiate ACP protocol version 1.`);
    }
    const agentCapabilities = asRecord(info.agentCapabilities) ?? {};
    const sessionCaps = asRecord(agentCapabilities.sessionCapabilities);
    return {
      peer,
      stop,
      stopAndConfirmCleanup,
      failureContext,
      agentCapabilities,
      authMethods: Array.isArray(info.authMethods) ? info.authMethods : undefined,
      steering: asRecord(asRecord(info._meta)?.steering)?.supported === true,
      closeSession: asRecord(sessionCaps?.close) !== null,
    };
  } catch (error) {
    const diagnostic = failureContext();
    await stop();
    if (isVortexError(error) && error.code === "TIMEOUT" && error.details?.method === "initialize") {
      throw timeoutError(
        `${label} ACP process did not respond to initialize within ${timeoutMs} ms. Check local CLI startup.`
          + (diagnostic ? ` ${diagnostic}` : ""),
        { code: "ACP_INITIALIZE_TIMEOUT", phase: "initialize", method: "initialize", timeoutMs, ...(diagnostic && { diagnostic }) },
      );
    }
    if (!diagnostic) throw error;
    if (isVortexError(error)) throw new VortexError(error.code, `${error.message} ${diagnostic}`, error.details);
    throw unavailable(`${label} ACP initialization failed. ${diagnostic}`);
  }
}

type AcpSessionOpenFailureOptions = Pick<AcpSessionOpenOptions, "label" | "sessionOpenTimeoutMs" | "usingGateway"> & {
  mcpServers?: readonly { name: string }[];
};

function acpSessionOpenFailure(error: unknown, options: AcpSessionOpenFailureOptions, diagnostic?: string,
  cleaned = false, sessionObserved = false) {
  const method = isVortexError(error) && error.code === "TIMEOUT" ? error.details?.method : undefined;
  if (method === "session/new" || method === "session/load" || method === "session/resume") {
    const { label, sessionOpenTimeoutMs: timeoutMs = DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS } = options;
    const mcpServers = options.mcpServers?.map(({ name }) => name) ?? [];
    return timeoutError(
      `${label} ACP initialized, but ${method} timed out after ${timeoutMs} ms. Check the remote connection and MCP startup (configured MCP: ${mcpServers.join(", ") || "none"}).`
        + (diagnostic ? ` ${diagnostic}` : "")
        + (sessionObserved ? " A session event arrived before cleanup. Automatic retry was skipped to avoid creating a duplicate session." : ""),
      { code: "ACP_SESSION_OPEN_TIMEOUT", phase: "session-open", method, timeoutMs, mcpServers,
        retryable: method === "session/new" && cleaned && !sessionObserved, ...(sessionObserved && { sessionObserved }),
        ...(diagnostic && { diagnostic }) },
    );
  }
  const classified = classifyAcpError(error, options);
  return diagnostic && isVortexError(classified)
    ? new VortexError(classified.code, `${classified.message} ${diagnostic}`, classified.details)
    : classified;
}

/** Adapters that open ACP sessions directly can share the same diagnostic and cleanup contract. */
export async function stopAcpAfterSessionOpenFailure(
  connection: Pick<AcpConnection, "failureContext" | "stop" | "stopAndConfirmCleanup"> & { peer?: JsonRpcPeer },
  error: unknown,
  options: AcpSessionOpenFailureOptions,
): Promise<Error> {
  const diagnostic = connection.failureContext();
  const cleaned = await (connection.stopAndConfirmCleanup?.() ?? connection.stop()).catch(() => false);
  const sessionObserved = connection.peer !== undefined && observedAcpSessions.has(connection.peer);
  return acpSessionOpenFailure(error, options, diagnostic, cleaned === true, sessionObserved);
}

/** Use only for cold starts whose driver can safely repeat session/new after cleanup. */
export async function withAcpColdStartRetry<T>(
  openAttempt: (attempt: number) => Promise<T>,
  { resume, backoffMs = DEFAULT_ACP_COLD_START_RETRY_BACKOFF_MS, signal }: {
    resume?: boolean; backoffMs?: number; signal?: AbortSignal;
  } = {},
): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await openAttempt(1);
  } catch (error) {
    if (resume || !isVortexError(error) || error.code !== "TIMEOUT" || error.details?.code !== "ACP_SESSION_OPEN_TIMEOUT" ||
        error.details.method !== "session/new" || error.details.retryable !== true) throw error;
    await delay(backoffMs, undefined, { signal });
    signal?.throwIfAborted();
    return openAttempt(2);
  }
}

export class AcpTurnStream {
  readonly text: string[] = [];
  readonly reasoning: string[] = [];
  readonly tools = new Map<string, ToolPart>();

  constructor(
    private readonly messageId: string,
    private readonly emit: (event: HarnessTurnEvent) => void,
  ) {}

  update(update: Record<string, unknown>): void {
    const type = update.sessionUpdate;
    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
      if (type === "agent_message_chunk") {
        this.text.push(content.text);
      } else {
        this.reasoning.push(content.text);
      }
      this.emit({
        type: type === "agent_message_chunk" ? "text-delta" : "reasoning-delta",
        messageId: this.messageId,
        delta: content.text,
      });
    } else if (type === "tool_call" || type === "tool_call_update") {
      const callId = asString(update.toolCallId);
      if (!callId) return;
      const previous = this.tools.get(callId);
      const tool: ToolPart = {
        type: "tool",
        callId,
        name: asString(update.name) ?? previous?.name ?? asString(update.kind) ?? "tool",
        title: asString(update.title) ?? previous?.title,
        status: mapAcpToolStatus(update.status) ?? previous?.status ?? "pending",
        input: displayValue(update.rawInput) ?? previous?.input,
        output: contentText(update.content) ?? displayValue(update.rawOutput) ?? previous?.output,
      };
      this.tools.set(callId, tool);
      const { type: _type, ...fields } = tool;
      this.emit({ ...fields, type: "tool-update", messageId: this.messageId, status: tool.status ?? "pending" });
    }
  }

  toAssistantParts(): HarnessMessagePart[] {
    const parts: HarnessMessagePart[] = [];
    const thought = this.reasoning.join("");
    if (thought) parts.push({ type: "reasoning", text: thought });
    for (const tool of this.tools.values()) parts.push(tool);
    const reply = this.text.join("");
    if (reply) parts.push({ type: "text", text: reply });
    return parts;
  }
}

export const ACP_BLOCKING_TOOL_WARN_DELAY_MS = 1_500;
export type AcpBlockingToolKind = "question" | "schedule";

export function classifyAcpBlockingTool(name: string, rawInput?: unknown): AcpBlockingToolKind | undefined {
  const toolName = name.trim();
  if (/^mcp__/i.test(toolName)) return;
  if (/(?:^|[:./])(?:ask_question|AskUserQuestion)$/i.test(toolName)) return "question";
  if (!/(?:^|[:./])(?:schedule|CronCreate|ScheduleWakeup)$/i.test(toolName)) return;
  if (/(?:^|[:./])schedule$/i.test(toolName)) {
    if (typeof rawInput === "string") {
      try { rawInput = JSON.parse(rawInput); } catch { rawInput = undefined; }
    }
    const input = asRecord(rawInput);
    if (input?.IsDaemon === true || input?.isDaemon === true) return;
  }
  return "schedule";
}

export class AcpBlockingToolWatchdog {
  private readonly calls = new Map<string, NodeJS.Timeout | undefined>();

  constructor(
    private readonly emit: (event: HarnessTurnEvent) => void,
    private readonly clientName: string,
    private readonly delayMs = ACP_BLOCKING_TOOL_WARN_DELAY_MS,
  ) {}

  observeToolUpdate({ messageId, callId, name, status, rawInput }: {
    messageId: string; callId?: string; name: string; status: string; rawInput?: unknown;
  }): void {
    const key = callId ?? name;
    const kind = classifyAcpBlockingTool(name, rawInput);
    if (!kind || (status !== "pending" && status !== "running")) {
      const timer = this.calls.get(key);
      if (timer) {
        clearTimeout(timer);
        this.calls.delete(key);
      }
      return;
    }
    if (this.calls.has(key)) return;
    this.calls.set(key, setTimeout(() => {
      this.calls.set(key, undefined);
      const text = kind === "question"
        ? `${this.clientName} 正在等待交互式提问（${name}）的答复。请在 Hikoo 中断本轮后改用纯文本回复或已挂载的 ask_user。`
        : `${this.clientName} 正在等待引擎私有定时工具（${name}），可能阻塞当前回合。请中断本轮并改用 Hikoo 原生定时工具（schedule_task）或直接结束本轮等待唤醒。`;
      this.emit({ type: "notice", messageId, level: "warn", text });
    }, this.delayMs).unref());
  }

  clear(): void {
    for (const timer of this.calls.values()) clearTimeout(timer);
    this.calls.clear();
  }
}

function transcriptPartBytes(parts: readonly HarnessMessagePart[]): number {
  let bytes = 0;
  for (const part of parts) {
    if ("text" in part) bytes += Buffer.byteLength(part.text);
    else if (part.type === "tool") bytes += Buffer.byteLength(part.input ?? "") + Buffer.byteLength(part.output ?? "");
  }
  return bytes;
}

function extractReplayBoundaryKey(update: Record<string, unknown>, role: "user" | "assistant"): string | null {
  const messageId = asString(update.messageId);
  if (messageId) return `msg:${messageId}`;
  if (role === "user") {
    const meta = asRecord(update._meta);
    const qt = asRecord(meta?.qwenTranscript);
    const idList = Array.isArray(qt?.sourceRecordIds)
      ? qt.sourceRecordIds
      : Array.isArray(qt?.sourceIds)
        ? qt.sourceIds
        : undefined;
    if (idList) {
      const firstId = asString(idList[0]);
      if (firstId) return `qwen:${firstId}`;
    }
    const segment = asString(qt?.segmentId) ?? asString(qt?.segment);
    if (segment) {
      const colon = segment.indexOf(":");
      return `qwen-seg:${colon > 0 ? segment.slice(0, colon) : segment}`;
    }
    const ts = asString(meta?.timestamp) ?? (typeof meta?.timestamp === "number" && Number.isFinite(meta.timestamp) ? String(meta.timestamp) : null);
    if (ts) return `ts:${ts}`;
  }
  return null;
}

export class AcpReplayCollector {
  private readonly messages: HarnessMessage[] = [];
  private seq = 0;
  private activeRole: "user" | "assistant" | null = null;
  private activeBoundaryKey: string | null = null;
  private textChunks: string[] = [];
  private reasoningChunks: string[] = [];
  private tools = new Map<string, ToolPart>();

  private flush(): void {
    if (!this.activeRole) return;
    const parts: HarnessMessagePart[] = [];
    if (this.activeRole === "user") {
      const text = this.textChunks.join("");
      if (text) parts.push({ type: "text", text });
    } else {
      const thought = this.reasoningChunks.join("");
      if (thought) parts.push({ type: "reasoning", text: thought });
      for (const tool of this.tools.values()) parts.push(tool);
      const text = this.textChunks.join("");
      if (text) parts.push({ type: "text", text });
    }
    if (parts.length > 0) {
      this.messages.push({
        id: `acp-${this.seq++}`,
        role: this.activeRole,
        parts,
      });
    }
    this.activeRole = null;
    this.activeBoundaryKey = null;
    this.textChunks = [];
    this.reasoningChunks = [];
    this.tools = new Map();
  }

  private enterRole(role: "user" | "assistant", boundaryKey: string | null): void {
    if (
      this.activeRole !== role ||
      (boundaryKey !== null && this.activeBoundaryKey !== null && boundaryKey !== this.activeBoundaryKey)
    ) {
      this.flush();
      this.activeRole = role;
      this.activeBoundaryKey = boundaryKey;
    } else if (this.activeBoundaryKey === null && boundaryKey !== null) {
      this.activeBoundaryKey = boundaryKey;
    }
  }

  update(update: Record<string, unknown>): void {
    const type = update.sessionUpdate;
    if (type === "user_message_chunk") {
      const content = asRecord(update.content);
      const text = content?.type === "text" && typeof content.text === "string"
        ? content.text
        : typeof update.text === "string"
          ? update.text
          : undefined;
      if (!text) return;
      this.enterRole("user", extractReplayBoundaryKey(update, "user"));
      this.textChunks.push(text);
    } else if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
      this.enterRole("assistant", extractReplayBoundaryKey(update, "assistant"));
      if (type === "agent_message_chunk") {
        this.textChunks.push(content.text);
      } else {
        this.reasoningChunks.push(content.text);
      }
    } else if (type === "tool_call" || type === "tool_call_update") {
      const callId = asString(update.toolCallId);
      if (!callId) return;
      this.enterRole("assistant", extractReplayBoundaryKey(update, "assistant"));
      const previous = this.tools.get(callId);
      const tool: ToolPart = {
        type: "tool",
        callId,
        name: asString(update.name) ?? previous?.name ?? asString(update.kind) ?? "tool",
        title: asString(update.title) ?? previous?.title,
        status: mapAcpToolStatus(update.status) ?? previous?.status ?? "pending",
        input: displayValue(update.rawInput) ?? previous?.input,
        output: contentText(update.content) ?? displayValue(update.rawOutput) ?? previous?.output,
      };
      this.tools.set(callId, tool);
    }
  }

  finish(): HarnessMessage[] {
    this.flush();
    return [...this.messages];
  }
}

const METRICS_THROTTLE_MS = 490;

function acpTurnUsage(usage: AcpPromptUsage): HarnessTurnResult["turnUsage"] {
  const { inputTokens, outputTokens, totalTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens } = usage;
  if ([inputTokens, outputTokens, totalTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens].every(n => n === undefined)) return;
  const extraInput = usage.cacheAccounting === "inclusive" ? 0 : (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const extraOutput = usage.reasoningAccounting === "separate" ? reasoningTokens ?? 0 : 0;
  return {
    source: "acp",
    ...(inputTokens !== undefined && { inputTokens: inputTokens + extraInput }),
    ...(outputTokens !== undefined && { outputTokens: outputTokens + extraOutput }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(cacheReadTokens !== undefined && { cachedInputTokens: cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteInputTokens: cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoningOutputTokens: reasoningTokens }),
  };
}

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined
    ? rest
    : undefined;
}

function watchPromptIdle(response: Promise<unknown>, label: string, timeoutMs: number) {
  let idleError: Error | undefined;
  let rejectIdle!: (error: Error) => void;
  const idle = new Promise<never>((_, reject) => { rejectIdle = reject; });
  const watchdog = createActivityWatchdog(timeoutMs, () => {
    idleError = timeoutError(`${label} ACP prompt timed out after ${timeoutMs} ms without session activity.`, {
      method: "session/prompt",
    });
    rejectIdle(idleError);
  });
  return {
    response: Promise.race([response, idle]).finally(watchdog.clear),
    refresh: watchdog.touch,
    clear: watchdog.clear,
    isTimeout: (error: unknown) => idleError !== undefined && error === idleError,
  };
}

type ActiveTurn = {
  messageId: string;
  stream: AcpTurnStream;
  prompt: ReturnType<typeof watchPromptIdle>;
  cancellation?: Promise<void>;
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  sawUsageUpdate?: boolean;
};

export class AcpStdioSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId: string;
  readonly nativeSessionId: string;
  private readonly label: string;
  private readonly connection: AcpConnection;
  private readonly usingGateway: boolean;
  private readonly promptIdleTimeoutMs: number;
  private readonly readHistoryFn?: (options: HarnessHistoryOptions & { nativeSessionId: string }) => Promise<HarnessHistoryResult>;
  private readonly readFileSize?: () => Promise<number | null>;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly transcript: HarnessMessage[] = [];
  private transcriptBytes = 0;
  private readonly toolCallNames = new Map<string, string>();
  private readonly blockingTools: AcpBlockingToolWatchdog;
  private nextHistorySeq = 0;
  private readonly injectedMessageIds = new Set<string>();
  private activeTurn?: ActiveTurn;
  private pendingSystemPrompt?: string;
  private closing?: Promise<void>;
  private servedModel?: string;
  private expectedModel?: AcpSessionOpenOptions["model"];
  private modelUpdate?: unknown[];
  private nativeContextWindow?: number;
  private lastMetrics?: HarnessSessionMetrics;
  private lastCommands?: readonly HarnessNativeCommand[];
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;

  constructor(options: AcpStdioSessionOptions) {
    this.label = options.label;
    this.targetId = options.targetId;
    this.connection = options.connection;
    this.nativeSessionId = options.nativeSessionId;
    this.blockingTools = new AcpBlockingToolWatchdog(event => this.emit(event), options.label, options.blockingToolWarnDelayMs);
    this.usingGateway = Boolean(options.usingGateway);
    this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_ACTIVITY_IDLE_TIMEOUT_MS;
    this.readHistoryFn = options.readHistory;
    this.lastCommands = options.initialCommands;
    this.pendingSystemPrompt = options.pendingSystemPrompt;
    const { locateFile } = options;
    if (locateFile) this.readFileSize = cachedFileSize(() => locateFile(this.nativeSessionId));
    if (options.initialTranscript?.length) {
      if (!this.readHistoryFn) {
        this.transcript.push(...options.initialTranscript);
        this.nextHistorySeq = this.transcript.length;
      }
      if (!this.readFileSize) {
        for (const message of options.initialTranscript) this.transcriptBytes += transcriptPartBytes(message.parts);
      }
    }
    this.updateModel(options.configOptions);
    this.expectedModel = options.expectedModel;
    this.updateModel(options.initialModelUpdate);
    if (options.initialUsage) {
      if (options.initialUsage.contextWindowTokens !== undefined) {
        this.nativeContextWindow = options.initialUsage.contextWindowTokens;
      }
      this.lastMetrics = buildSessionMetrics({ model: this.servedModel, ...options.initialUsage });
    }

    this.connection.peer.onNotification("session/update", (params) => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      if (!update || !asString(update.sessionUpdate)) return;
      this.activeTurn?.prompt.refresh();
      const commands = acpCommandsUpdate(update);
      if (commands) {
        this.lastCommands = commands;
        this.emit({ type: "commands", commands });
        return;
      }
      if (update.sessionUpdate === "config_option_update") this.updateModel(update.configOptions);
      if (update.sessionUpdate === "usage_update") {
        const extracted = extractAcpUsageUpdate(update);
        if (extracted) {
          if (this.activeTurn) this.activeTurn.sawUsageUpdate = true;
          if (extracted.contextWindowTokens !== undefined) this.nativeContextWindow = extracted.contextWindowTokens;
          const window = extracted.contextWindowTokens ?? this.nativeContextWindow;
          const patch = buildSessionMetrics({
            model: this.servedModel,
            ...extracted,
            contextWindowTokens: window,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
          if (this.lastMetrics) {
            this.metricsDirty = true;
            this.metricsPendingMessageId = this.activeTurn?.messageId;
            const elapsed = Date.now() - this.lastMetricsEmitAt;
            if (elapsed >= METRICS_THROTTLE_MS) {
              this.flushMetrics();
            } else if (!this.metricsTimer) {
              this.metricsTimer = setTimeout(() => {
                this.metricsTimer = undefined;
                this.flushMetrics();
              }, METRICS_THROTTLE_MS - elapsed);
              this.metricsTimer.unref();
            }
          }
        }
        return;
      }
      if (
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
        this.activeTurn
      ) {
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string" && content.text) {
          const now = Date.now();
          if (this.activeTurn.firstDeltaAt === undefined) this.activeTurn.firstDeltaAt = now;
          this.activeTurn.lastDeltaAt = now;
        }
      }
      const turn = this.activeTurn;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const callId = asString(update.toolCallId);
        const meta = asRecord(update._meta);
        const name =
          asString(meta?.toolName) ??
          asString(meta?.["codebuddy.ai/toolName"]) ??
          asString(update.name) ??
          (update.sessionUpdate === "tool_call_update" && callId ? this.toolCallNames.get(callId) : undefined) ??
          asString(update.title);
        if (turn && callId && name) this.toolCallNames.set(callId, name);
        turn?.stream.update(update);
        const tool = callId && turn?.stream.tools.get(callId);
        if (turn && tool && !this.closing && !this.connection.peer.isClosed) {
          this.blockingTools.observeToolUpdate({ messageId: turn.messageId, callId, name: name ?? tool.name,
            status: tool.status ?? "pending", rawInput: tool.input });
        }
        return;
      }
      turn?.stream.update(update);
    });

    const policy = options.permissionPolicy ?? "reject";
    const approveOnce = options.approvePermissionOnce;
    this.connection.peer.onRequest("session/request_permission", (params) => {
      if (
        params.sessionId !== this.nativeSessionId ||
        !this.activeTurn ||
        this.activeTurn.cancellation ||
        this.closing
      ) {
        return { outcome: { outcome: "cancelled" } };
      }
      const opts = readAcpPermissionOptions(params.options);
      if (opts.length === 0) return { outcome: { outcome: "cancelled" } };
      this.activeTurn.prompt.refresh();
      const toolCall = asRecord(params.toolCall);
      const callId = asString(toolCall?.toolCallId);
      const trackedName = callId ? this.toolCallNames.get(callId) : undefined;
      const enrichedParams = trackedName && toolCall && !asString(toolCall.name)
        ? { ...params, toolCall: { ...toolCall, name: trackedName } }
        : params;
      if (policy === "allow-once" || approveOnce?.(enrichedParams) === true) {
        // Single-turn policy must never select permanent allow_always.
        const optionId = opts.find(opt => opt.kind === "allow_once")?.optionId;
        return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
      }
      // Default reject policy must never select permanent reject_always.
      const optionId = opts.find(opt => opt.kind === "reject_once")?.optionId;
      this.emit({
        type: "notice",
        messageId: this.activeTurn?.messageId,
        level: "warn",
        text: `${this.label} requested a tool permission that could not be approved in this session.`,
      });
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });

    this.connection.peer.onClose((error) => {
      this.activeTurn?.prompt.clear();
      this.blockingTools.clear();
      this.flushMetrics();
      const reason = this.closing
        ? undefined
        : [error?.message ?? `${this.label} ACP disconnected.`, this.connection.failureContext()].filter(Boolean).join(" ");
      this.emit({ type: "session-closed", reason });
      this.listeners.clear();
    });
  }

  private clearMetricsThrottle(): void {
    this.metricsDirty = false;
    this.metricsPendingMessageId = undefined;
    if (this.metricsTimer) {
      clearTimeout(this.metricsTimer);
      this.metricsTimer = undefined;
    }
  }

  private flushMetrics(): void {
    if (!this.metricsDirty || !this.lastMetrics) {
      this.clearMetricsThrottle();
      return;
    }
    const messageId = this.activeTurn?.messageId ?? this.metricsPendingMessageId;
    this.clearMetricsThrottle();
    this.lastMetricsEmitAt = Date.now();
    this.emit({ type: "metrics", messageId, metrics: this.lastMetrics });
  }

  private updateModel(options: unknown): void {
    if (!Array.isArray(options)) return;
    const model = options.map(asRecord).find(opt => opt?.id === "model");
    if (model && this.expectedModel) this.modelUpdate = options;
    const raw = asString(model?.currentValue);
    if (!raw) return;
    const next = extractServedModel(raw);
    if (next === this.servedModel) return;
    const switched = this.servedModel !== undefined;
    this.servedModel = next;
    this.nativeContextWindow = undefined;
    if (switched && this.lastMetrics) {
      this.clearMetricsThrottle();
      this.lastMetricsEmitAt = 0;
      this.lastMetrics = { model: next, updatedAt: new Date().toISOString() };
      this.emit({ type: "metrics", messageId: this.activeTurn?.messageId, metrics: this.lastMetrics });
    }
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId, ...(this.lastMetrics && { metrics: this.lastMetrics }),
      ...(this.lastCommands && { availableCommands: this.lastCommands }) };
  }

  private recordUserText(text: string) {
    if (!this.readFileSize) this.transcriptBytes += Buffer.byteLength(text);
    if (!this.readHistoryFn) this.transcript.push({
      id: `acp-${this.nextHistorySeq++}`, role: "user", createdAt: new Date().toISOString(),
      parts: [{ type: "text", text }],
    });
  }

  async send(text: string, options: AcpSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const userText = text.trim();
    if (!userText) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict(`${this.label} session already has an active turn.`);
    if (this.closing || this.connection.peer.isClosed) throw unavailable(`${this.label} session is closed.`);

    if (this.pendingSystemPrompt && userText.startsWith("/")) {
      const name = userText.slice(1).split(/\s/u, 1)[0];
      const key = name.toLowerCase();
      if (isAcpCommandName(name) && (options.nativeCommand === true ||
          this.lastCommands?.some(command => command.name.toLowerCase() === key))) {
        throw failedPrecondition(`${this.label} requires an initial regular message before running /${name}.`, { deliveryUncertain: false });
      }
    }

    // Only use reports already received. Older peers may never echo the selected model.
    if (this.expectedModel && this.modelUpdate) {
      try {
        const matched = findAcpModelOptionValue(this.modelUpdate, this.expectedModel, this.label);
        const current = asString(this.modelUpdate.map(asRecord).find(opt => opt?.id === "model")?.currentValue);
        const applied = matched ? current === matched : current && findAcpModelOptionValue(
          [{ id: "model", options: [{ value: current }] }], this.expectedModel);
        if (current && !applied)
          throw failedPrecondition(`${this.label} did not apply the selected model. Refresh the model list and select again.`);
      } catch (error) {
        await this.close();
        throw error;
      }
    }
    this.expectedModel = undefined;
    this.modelUpdate = undefined;
    const messageId = options.messageId ?? randomUUID();
    this.recordUserText(userText);

    const stream = new AcpTurnStream(messageId, (event) => this.emit(event));
    const promptText = this.pendingSystemPrompt ? `[System Instructions]\n${this.pendingSystemPrompt}\n\n${userText}` : userText;
    const request = this.connection.peer.call("session/prompt", {
      sessionId: this.nativeSessionId,
      prompt: [{ type: "text", text: promptText }],
    }, 0);
    const turn: ActiveTurn = {
      messageId,
      stream,
      prompt: watchPromptIdle(request, this.label, this.promptIdleTimeoutMs),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let finalized = false;
    const finishTranscript = (incomplete: boolean) => {
      if (finalized || (this.readHistoryFn && this.readFileSize && !this.pendingSystemPrompt)) return;
      finalized = true;
      const parts = stream.toAssistantParts();
      if (!parts.length) return;
      // Any output confirms the peer consumed the system prompt, even if the RPC failed.
      this.pendingSystemPrompt = undefined;
      if (!this.readFileSize) this.transcriptBytes += transcriptPartBytes(parts);
      if (!this.readHistoryFn) {
        if (incomplete) parts.push({ type: "notice", level: "warn", text: "本轮回答未完成。" });
        this.transcript.push({ id: `acp-${this.nextHistorySeq++}`, role: "assistant", createdAt: new Date().toISOString(), parts });
      }
    };
    let disposeActivity: (() => void) | void = undefined;
    try {
      disposeActivity = options.watchPromptActivity?.(turn.prompt.refresh);
      this.emit({ type: "turn-started", messageId });
      const response = asRecord(await turn.prompt.response);
      this.pendingSystemPrompt = undefined;
      const reason = asString(response?.stopReason);
      const stopReason = reason === "max_tokens" || reason === "max_turn_requests" ? reason : undefined;
      const error = stopReason ? `${this.label} reached ${stopReason}. The response is incomplete.`
        : reason === "cancelled" ? "Turn interrupted."
        : !reason || !COMPLETE_STOPS.has(reason) ? `${this.label} did not report a completed turn.` : undefined;
      finishTranscript(Boolean(error));
      let turnUsage: HarnessTurnResult["turnUsage"];
      if (!error || stopReason) {
        const promptUsage = extractAcpPromptUsage(response);
        if (stopReason && promptUsage) turnUsage = acpTurnUsage(promptUsage);
        let patch: HarnessSessionMetrics | undefined;
        if (promptUsage) {
          if (promptUsage.contextWindowTokens !== undefined) this.nativeContextWindow = promptUsage.contextWindowTokens;
          const singleStep = stream.tools.size === 0;
          const durationMs =
            singleStep &&
            turn.firstDeltaAt !== undefined &&
            turn.lastDeltaAt !== undefined &&
            turn.lastDeltaAt > turn.firstDeltaAt
              ? turn.lastDeltaAt - turn.firstDeltaAt
              : undefined;
          const useInputForContext = !turn.sawUsageUpdate && singleStep;
          const window = promptUsage.contextWindowTokens ?? this.nativeContextWindow;
          patch = buildSessionMetrics({
            model: this.servedModel,
            contextUsedTokens: promptUsage.contextUsedTokens,
            ...(useInputForContext
              ? {
                  inputTokens: promptUsage.inputTokens,
                  cacheReadTokens: promptUsage.cacheReadTokens,
                  cacheWriteTokens: promptUsage.cacheWriteTokens,
                  cacheAccounting: promptUsage.cacheAccounting,
                }
              : {}),
            contextWindowTokens: window,
            outputTokens: promptUsage.outputTokens,
            reasoningTokens: promptUsage.reasoningTokens,
            reasoningAccounting: promptUsage.reasoningAccounting,
            durationMs,
            speedBasis: durationMs !== undefined ? "stream" : undefined,
          });
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, window !== undefined ? "native" : "static");
        }
        if (stopReason || patch?.tokensPerSec === undefined) this.lastMetrics = stripSpeed(this.lastMetrics);
        if (stopReason) {
          this.metricsDirty ||= Boolean(patch);
          this.flushMetrics();
        } else this.clearMetricsThrottle();
      } else {
        this.flushMetrics();
      }
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: stream.text.join("") || undefined,
        servedModel: this.servedModel,
        ...(error && { error }),
        ...(stopReason && { stopReason }),
        ...(turnUsage && { turnUsage }),
        ...((!error || stopReason) && this.lastMetrics && { metrics: this.lastMetrics }),
      };
      this.emit(error ? { type: "turn-failed", messageId, error,
        ...(stopReason && { stopReason, nativeSessionId: this.nativeSessionId, servedModel: this.servedModel }),
        ...(turnUsage && { turnUsage }),
      } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      finishTranscript(true);
      this.flushMetrics();
      const classified = classifyAcpError(error, { label: this.label, usingGateway: this.usingGateway });
      this.emit({ type: "turn-failed", messageId, error: classified.message });
      if (turn.prompt.isTimeout(error)) await this.connection.stop();
      throw classified;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.blockingTools.clear();
      this.toolCallNames.clear();
      this.activeTurn = undefined;
      disposeActivity?.();
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (!this.activeTurn || this.activeTurn.cancellation || this.closing || this.connection.peer.isClosed) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }
    if (!this.connection.steering) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
    }
    try {
      const res = asRecord(await this.connection.peer.call("_session/steering", {
        sessionId: this.nativeSessionId,
        prompt: [{ type: "text", text: text.trim() }],
      }));
      if (res?.outcome === "injected") {
        if (!options.messageId || !this.injectedMessageIds.has(options.messageId)) {
          if (options.messageId) this.injectedMessageIds.add(options.messageId);
          this.recordUserText(text.trim());
        }
        return { accepted: true, mode: "native" };
      }
      if (res?.outcome === "promptRequired") {
        return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
      }
    } catch (error) {
      if ((error as { code?: string })?.code === "NOT_SUPPORTED") {
        return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
      }
    }
    return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= this.cancelTurn(turn);
  }

  private async cancelTurn(turn: ActiveTurn): Promise<void> {
    turn.prompt.clear();
    let timer: NodeJS.Timeout | undefined;
    try {
      this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
      await Promise.race([
        turn.prompt.response.catch(() => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError(`${this.label} did not acknowledge the interruption.`)), 5_000);
          timer.unref();
        }),
      ]);
    } catch (error) {
      await this.connection.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    if (this.readHistoryFn) {
      return this.readHistoryFn({ ...options, nativeSessionId: this.nativeSessionId });
    }
    return pageHistory(this.transcript, options);
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.connection.peer.isClosed) return null;
    if (!this.readFileSize) return this.transcriptBytes;
    const bytes = await this.readFileSize();
    return this.closing || this.connection.peer.isClosed ? null : bytes;
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close(): Promise<void> {
    return this.closing ??= this.closeConnection();
  }

  private async closeConnection(): Promise<void> {
    const { peer, closeSession, stop } = this.connection;
    this.activeTurn?.prompt.clear();
    this.blockingTools.clear();
    try {
      if (!peer.isClosed && closeSession) {
        await peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
      }
    } catch {
      // Always release the owned child process.
    } finally {
      await stop();
    }
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
}

const UNAMBIGUOUS_MCP_SERVER_NAME_RE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;

/**
 * Allows single-turn approval ONLY when an ACP permission request unambiguously attributes
 * the tool call to one of the host-configured MCP servers (`mcp__<server>__<tool>`).
 */
export function isConfiguredAcpMcpPermission(
  params: Record<string, unknown>,
  configuredServers: ReadonlySet<string>,
  fallbackToolName?: string,
): boolean {
  if (configuredServers.size === 0) return false;
  const toolCall = asRecord(params.toolCall);
  const meta = asRecord(toolCall?._meta);
  const candidates = [
    asString(meta?.toolName),
    asString(meta?.["codebuddy.ai/toolName"]),
    asString(toolCall?.name),
    asString(toolCall?.title),
    asString(fallbackToolName),
  ].filter((name): name is string => Boolean(name && name.startsWith("mcp__")));
  for (const toolName of candidates) {
    for (const server of configuredServers) {
      if (!UNAMBIGUOUS_MCP_SERVER_NAME_RE.test(server)) continue;
      const prefix = `mcp__${server}__`;
      if (
        toolName.startsWith(prefix) &&
        toolName.length > prefix.length &&
        !toolName.slice(prefix.length).startsWith("_")
      ) {
        return true;
      }
    }
  }
  return false;
}

function findAcpModeConfigOption(
  configOptions: unknown[],
  target: string,
): { configId: string; value: string } | undefined {
  const option = configOptions.map(asRecord).find((opt) => opt?.category === "mode" || opt?.id === "mode");
  const configId = asString(option?.id);
  if (!option || !configId || !Array.isArray(option.options)) return undefined;
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const candidates: Array<{ value: string; name?: string }> = [];
  for (const entry of option.options) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        const item = asRecord(nested);
        const val = asString(item?.value);
        if (val) candidates.push({ value: val, name: asString(item?.name) ?? undefined });
      }
    } else {
      const val = asString(rec.value);
      if (val) candidates.push({ value: val, name: asString(rec.name) ?? undefined });
    }
  }
  const value =
    candidates.find((c) => c.value === trimmed)?.value ??
    candidates.find((c) => c.value.toLowerCase() === lower || c.name?.toLowerCase() === lower)?.value;
  return value ? { configId, value } : undefined;
}

function findAcpSessionModeId(modesRaw: unknown, target: string): { modeId: string; currentModeId?: string } | undefined {
  const modes = asRecord(modesRaw);
  const available = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
  if (!available.length) return undefined;
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const items = available
    .map(asRecord)
    .map((item) => ({ id: asString(item?.id), name: asString(item?.name) }))
    .filter((item): item is { id: string; name: string | null } => Boolean(item.id));
  const match =
    items.find((m) => m.id === trimmed) ??
    items.find((m) => m.id.toLowerCase() === lower || m.name?.toLowerCase() === lower);
  if (!match) return undefined;
  return { modeId: match.id, currentModeId: asString(modes?.currentModeId) ?? undefined };
}

export async function openAcpSession(
  connection: AcpConnection,
  options: AcpSessionOpenOptions,
): Promise<AcpStdioSession> {
  const { peer, agentCapabilities } = connection;
  const sessionCaps = asRecord(agentCapabilities.sessionCapabilities);
  const antigravity = asRecord(asRecord(agentCapabilities._meta)?.antigravity);
  const supportsSessionSystemPrompt = asRecord(sessionCaps?.systemPrompt) !== null;
  const supportsAntigravitySystemPrompt = Boolean(asRecord(antigravity?.systemPrompt)?.append);
  const supportsSystemPrompt = supportsSessionSystemPrompt || supportsAntigravitySystemPrompt;
  const systemPrompt = options.systemPrompt?.trim();
  const resume = Boolean(options.resume && options.nativeSessionId?.trim());
  const requestedId = resume ? options.nativeSessionId!.trim() : undefined;
  const sessionOpenTimeoutMs = options.sessionOpenTimeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS;
  const commands = captureAcpCommands(peer);
  let mcpServers: AcpMcpServer[] | undefined;

  try {
    mcpServers = options.mcpServers ?? await buildAcpMcpServers(options.rawMcpServers, {
      label: options.label,
      cwd: options.cwd,
      env: options.mcpEnv,
      extraDirs: options.mcpExtraDirs,
      agentCapabilities,
    });

    const params: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers,
    };
    if (options.extraDirs?.length && asRecord(sessionCaps?.additionalDirectories) !== null) {
      params.additionalDirectories = options.extraDirs.map((dir) => resolve(dir));
    }
    if (systemPrompt && supportsSessionSystemPrompt) {
      params.systemPrompt = {
        mode: "append",
        content: [{ type: "text", text: systemPrompt }],
      };
    } else if (systemPrompt && supportsAntigravitySystemPrompt) {
      const existingMeta = asRecord(params._meta);
      const existingAntigravity = asRecord(existingMeta?.antigravity);
      params._meta = {
        ...existingMeta,
        antigravity: {
          ...existingAntigravity,
          systemPrompt: { append: systemPrompt },
        },
      };
    }

    let initialTranscript: HarnessMessage[] = [];
    let initialUsage: AcpUsageUpdate | undefined;
    let attached: Record<string, unknown> | null = null;

    if (resume && requestedId) {
      const collector = new AcpReplayCollector();
      // Register replay listener BEFORE calling session/load or session/resume so replayed updates are captured.
      const offReplay = peer.onNotification("session/update", (notif) => {
        if (notif.sessionId !== requestedId) return;
        const update = asRecord(notif.update);
        if (!update) return;
        if (update.sessionUpdate === "usage_update") {
          const extracted = extractAcpUsageUpdate(update);
          if (extracted) initialUsage = { ...initialUsage, ...extracted };
          return;
        }
        collector.update(update);
      });
      try {
        const supportsLoad = agentCapabilities.loadSession === true;
        const primary = supportsLoad ? "session/load" : "session/resume";
        const fallback = supportsLoad ? "session/resume" : "session/load";
        attached = asRecord(
          await peer.call(primary, { ...params, sessionId: requestedId }, sessionOpenTimeoutMs)
            .catch(async (err) => {
              if ((err as { code?: string })?.code === "NOT_SUPPORTED") {
                return peer.call(fallback, { ...params, sessionId: requestedId }, sessionOpenTimeoutMs);
              }
              throw err;
            }),
        );
      } finally {
        offReplay();
      }
      initialTranscript = collector.finish();
    } else {
      attached = asRecord(await peer.call("session/new", params, sessionOpenTimeoutMs));
    }

    const nativeSessionId = requestedId ?? asString(attached?.sessionId);
    if (!attached || !nativeSessionId) {
      throw unavailable(`${options.label} returned an invalid ACP session response.`);
    }

    let configOptions = Array.isArray(attached.configOptions) ? attached.configOptions : [];
    const setOption = async (configId: string, value?: string): Promise<boolean> => {
      if (!value || !configOptions.length) return false;
      const option = configOptions.map(asRecord).find((item) => item?.id === configId);
      if (!option || option.currentValue === value) return false;
      const updated = asRecord(await peer.call("session/set_config_option", {
        sessionId: nativeSessionId,
        configId,
        value,
      }));
      if (Array.isArray(updated?.configOptions)) {
        configOptions = updated.configOptions;
        if (configId === "model" && options.requireAdvertisedModel) {
          const applied = asString(currentConfigValue("model"));
          if (applied && applied !== value)
            throw failedPrecondition(`${options.label} did not apply the selected model. Refresh the model list and select again.`);
        }
      }
      return true;
    };

    const currentConfigValue = (id: string) => configOptions.map(asRecord).find(item => item?.id === id)?.currentValue;
    if (options.model) {
      const matched = findAcpModelOptionValue(configOptions, options.model, options.requireAdvertisedModel ? options.label : undefined);
      if (matched && await setOption("model", matched)) initialUsage = undefined;
      if (options.reasoningEffortConfigId && currentConfigValue("model") !== (matched ?? options.model.model))
        throw failedPrecondition(`${options.label} did not apply the selected model.`);
    }
    if (options.reasoningEffort && options.reasoningEffort !== "default") {
      const configId = options.reasoningEffortConfigId ?? "reasoning_effort";
      if (options.reasoningEffortConfigId) {
        const option = configOptions.map(asRecord).find(item => item?.id === configId);
        const choices = Array.isArray(option?.options) ? option.options.map(asRecord).map(item => item?.value) : [];
        if (!choices.includes(options.reasoningEffort))
          throw failedPrecondition(`${options.label} does not offer the requested reasoning effort for the selected model.`);
      }
      await setOption(configId, options.reasoningEffort);
      if (options.reasoningEffortConfigId && currentConfigValue(configId) !== options.reasoningEffort)
        throw failedPrecondition(`${options.label} did not apply the selected reasoning effort.`);
    }
    if (options.mode?.trim()) {
      const targetMode = options.mode.trim();
      const modeConfigOption = configOptions.map(asRecord).find((opt) => opt?.category === "mode" || opt?.id === "mode");
      const matchedOption = findAcpModeConfigOption(configOptions, targetMode);
      if (matchedOption) {
        const changed = await setOption(matchedOption.configId, matchedOption.value);
        if (changed) {
          const applied = configOptions.map(asRecord).find((item) => item?.id === matchedOption.configId);
          if (asString(applied?.currentValue) !== matchedOption.value) {
            throw failedPrecondition(
              `${options.label} did not apply requested mode "${targetMode}" (reported "${asString(applied?.currentValue) ?? "unknown"}").`,
            );
          }
        }
      } else {
        const modesRecord = asRecord(attached.modes);
        const availableModes = Array.isArray(modesRecord?.availableModes) ? modesRecord.availableModes : [];
        const matchedMode = findAcpSessionModeId(attached.modes, targetMode);
        if (matchedMode) {
          if (matchedMode.currentModeId !== matchedMode.modeId) {
            const res = asRecord(await peer.call("session/set_mode", {
              sessionId: nativeSessionId,
              modeId: matchedMode.modeId,
            }));
            const reportedMode =
              asString(res?.currentModeId) ??
              asString(asRecord(res?.modes)?.currentModeId);
            if (reportedMode !== null && reportedMode !== matchedMode.modeId) {
              throw failedPrecondition(
                `${options.label} did not apply requested mode "${targetMode}" (reported "${reportedMode}").`,
              );
            }
          }
        } else if (modeConfigOption || availableModes.length > 0 || options.requireMode) {
          throw failedPrecondition(`${options.label} does not advertise requested mode "${targetMode}".`);
        }
      }
    }

    return new AcpStdioSession({
      label: options.label,
      targetId: options.targetId,
      connection,
      nativeSessionId,
      configOptions,
      expectedModel: options.requireAdvertisedModel ? options.model : undefined,
      initialModelUpdate: options.requireAdvertisedModel ? commands.modelUpdate(nativeSessionId) : undefined,
      initialTranscript,
      initialUsage,
      initialCommands: commands.read(nativeSessionId, attached),
      pendingSystemPrompt: resume || supportsSystemPrompt ? undefined : systemPrompt,
      usingGateway: options.usingGateway,
      permissionPolicy: options.permissionPolicy,
      approvePermissionOnce: options.approvePermissionOnce,
      readHistory: options.readHistory,
      locateFile: options.locateFile,
    });
  } catch (error) {
    throw await stopAcpAfterSessionOpenFailure(connection, error, {
      label: options.label, usingGateway: options.usingGateway, sessionOpenTimeoutMs, mcpServers,
    });
  } finally {
    commands.dispose();
  }
}

export async function readAcpHistory(
  plan: HarnessLaunchPlan,
  options: HarnessReadHistoryOptions & { label: string; timeoutMs?: number; sessionOpenTimeoutMs?: number; retryInSpawnCwd?: boolean },
): Promise<HarnessHistoryResult> {
  const sessionId = options.nativeSessionId?.trim();
  if (!sessionId) throw invalidArgument("Missing nativeSessionId for ACP history read.");
  const spawnCwd = await resolveSpawnCwd(plan.cwd);
  const sessionOpenTimeoutMs = options.sessionOpenTimeoutMs ?? DEFAULT_ACP_SESSION_OPEN_TIMEOUT_MS;
  const connection = await connectAcpStdio({ ...plan, cwd: spawnCwd }, {
    label: options.label,
    timeoutMs: options.timeoutMs,
  });
  let collector = new AcpReplayCollector();
  const offReplay = connection.peer.onNotification("session/update", (notif) => {
    if (notif.sessionId !== sessionId) return;
    const update = asRecord(notif.update);
    if (update) collector.update(update);
  });
  try {
    try {
      await connection.peer.call("session/load", {
        cwd: plan.cwd,
        sessionId,
        mcpServers: [],
      }, sessionOpenTimeoutMs);
    } catch (error) {
      // Adapters whose CLI persists the load cwd must explicitly handle moved workspaces.
      if (options.retryInSpawnCwd !== false && spawnCwd !== plan.cwd && isVortexError(error) && error.code === "INVALID_ARGUMENT") {
        collector = new AcpReplayCollector();
        await connection.peer.call("session/load", {
          cwd: spawnCwd,
          sessionId,
          mcpServers: [],
        }, sessionOpenTimeoutMs);
      } else {
        throw error;
      }
    }
    const messages = collector.finish();
    return pageHistory(messages, options);
  } catch (error) {
    throw acpSessionOpenFailure(error, options, connection.failureContext());
  } finally {
    offReplay();
    if (!connection.peer.isClosed && connection.closeSession) {
      await connection.peer.call("session/close", { sessionId }, 2_000).catch(() => undefined);
    }
    await connection.stop();
  }
}

/** The same native ID can be present in both a current store and a legacy store. */
export function mergeNativeSessionLists(lists: HarnessNativeSessionSummary[][], limit?: number): HarnessNativeSessionSummary[] {
  const byId = new Map<string, HarnessNativeSessionSummary>();
  for (const list of lists) {
    for (const row of list) {
      if (!byId.has(row.nativeSessionId)) byId.set(row.nativeSessionId, row);
    }
  }
  const rows = [...byId.values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  return limit && limit > 0 ? rows.slice(0, limit) : rows;
}

export async function listAcpNativeSessions(
  plan: HarnessLaunchPlan,
  options: HarnessListNativeSessionsOptions & {
    label: string;
    targetId: string;
    timeoutMs?: number;
    filterCwdLocally?: boolean;
    cwds?: string[];
  },
): Promise<HarnessNativeSessionSummary[]> {
  const spawnCwd = await resolveSpawnCwd(plan.cwd);
  const connection = await connectAcpStdio({ ...plan, cwd: spawnCwd }, {
    label: options.label,
    timeoutMs: options.timeoutMs ?? 12_000,
  });
  try {
    const sessionCaps = asRecord(connection.agentCapabilities.sessionCapabilities);
    if (asRecord(sessionCaps?.list) === null) return [];
    const targetCwd = options.cwd ? resolve(options.cwd) : undefined;
    const limit = typeof options.limit === "number" && options.limit > 0 ? options.limit : undefined;
    const summaries: HarnessNativeSessionSummary[] = [];
    const seenSessionIds = new Set<string>();

    const queryCwds: Array<string | undefined> =
      options.cwds !== undefined
        ? options.cwds
        : options.filterCwdLocally
          ? [undefined]
          : [targetCwd];

    const needsLocalFilter = Boolean(targetCwd && (options.filterCwdLocally || options.cwds !== undefined));
    const sortAndSliceAtEnd = options.cwds !== undefined && options.cwds.length > 1;

    for (const queryCwd of queryCwds) {
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (;;) {
        const res = asRecord(await connection.peer.call("session/list", {
          ...(queryCwd ? { cwd: queryCwd } : {}),
          ...(cursor ? { cursor } : {}),
        }));
        const rows = Array.isArray(res?.sessions) ? res.sessions : [];
        for (const row of rows) {
          const rec = asRecord(row);
          const nativeSessionId = asString(rec?.sessionId) ?? asString(rec?.id);
          if (!nativeSessionId || seenSessionIds.has(nativeSessionId)) continue;
          const rowCwd = asString(rec?.cwd) ?? undefined;
          if (needsLocalFilter && targetCwd) {
            if (!rowCwd || !isAbsolute(rowCwd) || !isPathWithin(targetCwd, rowCwd)) continue;
          }
          seenSessionIds.add(nativeSessionId);
          summaries.push({
            targetId: options.targetId,
            nativeSessionId,
            title: asString(rec?.title) ?? undefined,
            cwd: rowCwd,
            updatedAt: asString(rec?.updatedAt) ?? undefined,
          });
          if (!sortAndSliceAtEnd && limit && summaries.length >= limit) {
            return summaries;
          }
        }
        const nextCursor = asString(res?.nextCursor);
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    }

    if (sortAndSliceAtEnd) {
      summaries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    }
    return limit ? summaries.slice(0, limit) : summaries;
  } catch (error) {
    throw classifyAcpError(error, { label: options.label });
  } finally {
    await connection.stop();
  }
}
