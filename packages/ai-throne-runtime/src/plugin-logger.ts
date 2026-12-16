import { Console } from "node:console";
import {
  appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, renameSync, statSync, truncateSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { isVortexError, type PluginLogger, type RpcHandler } from "@hikoo-core/ai-law-contracts";
import { redactLogText, hikooEnv } from "@hikoo-core/ai-tide-core";

const flushIntervalMs = 32;
const flushBytes = 64 * 1024;
const maxLogBytes = 5 * 1024 * 1024;
let currentSize = 0;
const pendingChunks: Buffer[] = [];
let pendingBytes = 0;
let flushTimer: NodeJS.Timeout | undefined;
let exitHookRegistered = false;
let batchingEnabled = false;
let processLogFile: string | undefined;
let processConsole: typeof console | undefined;
let rawStderrWrite: typeof process.stderr.write | undefined;

const logFile = (privateRoot: string, name = "daemon.log") => join(privateRoot, "logs", name);

export function openDaemonStderrLog(privateRoot: string, name?: string): number | "ignore" {
  try {
    const file = logFile(privateRoot, name);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    return openSync(file, "a", 0o600);
  } catch {
    return "ignore";
  }
}

function appendLog(line: string) {
  if (!processLogFile || !line) return;
  try {
    let entry = Buffer.from(line);
    if (entry.length > maxLogBytes) {
      const suffix = " [truncated]\n";
      // An incomplete UTF-8 character can expand by two bytes when decoded.
      entry = Buffer.from(entry.toString("utf8", 0, maxLogBytes - suffix.length - 2) + suffix);
    }
    if (pendingBytes > 0 && currentSize + pendingBytes + entry.length > maxLogBytes) flushProcessLog();
    pendingChunks.push(entry);
    pendingBytes += entry.length;
    if (!batchingEnabled || pendingBytes >= flushBytes || currentSize + pendingBytes >= maxLogBytes) flushProcessLog();
    else flushTimer ??= setTimeout(flushProcessLog, flushIntervalMs).unref();
  } catch {}
}

export function flushProcessLog(): void {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  const file = processLogFile;
  if (!file || !pendingBytes) return;
  const payload = Buffer.concat(pendingChunks, pendingBytes);
  pendingChunks.length = 0;
  pendingBytes = 0;
  try {
    if (currentSize + payload.length > maxLogBytes)
      currentSize = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (currentSize + payload.length > maxLogBytes) {
      for (let index = 3; index > 1; index--) {
        const previous = `${file}.${index - 1}`;
        if (existsSync(previous)) renameSync(previous, `${file}.${index}`);
      }
      // Keep the inherited append descriptor on daemon.log after rotation.
      copyFileSync(file, `${file}.1`);
      truncateSync(file);
      currentSize = 0;
    }
    appendFileSync(file, payload, { mode: 0o600 });
    currentSize += payload.length;
  } catch {}
}

export function setProcessLogBatching(enabled: boolean): void {
  batchingEnabled = enabled;
  if (!enabled) flushProcessLog();
}

/** Routes this process's stderr and console into `<privateRoot>/logs/<name>` with redaction and rotation. */
export function configureProcessLogFile(privateRoot: string, name?: string) {
  flushProcessLog();
  batchingEnabled = false;
  processLogFile = logFile(privateRoot, name);
  currentSize = 0;
  if (!exitHookRegistered) {
    process.on("exit", flushProcessLog);
    exitHookRegistered = true;
  }
  const fd = openDaemonStderrLog(privateRoot, name);
  if (fd === "ignore") return;
  let inheritedLog = false;
  try {
    const log = fstatSync(fd);
    currentSize = log.size;
    const stderr = fstatSync(2);
    inheritedLog = stderr.dev === log.dev && stderr.ino === log.ino;
  } catch {} finally {
    closeSync(fd);
  }
  // Keep inherited fd 2 only as pre-configure native crash fallback; route all JS stderr through redaction + rotation.
  const originalWrite = (rawStderrWrite ??= process.stderr.write.bind(process.stderr));
  process.stderr.write = ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    const enc = typeof encoding === "string" ? encoding : "utf8";
    const done = typeof encoding === "function" ? encoding : cb;
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(enc);
    const safe = redactLogText(text);
    appendLog(safe);
    if (!inheritedLog) return originalWrite(safe, enc, done);
    done?.(null);
    return true;
  }) as typeof process.stderr.write;
  globalThis.console = processConsole = new Console(process.stdout, process.stderr);
}

export function formatPluginLogText(message: string, meta?: Record<string, unknown>): string {
  const text = meta ? `${message} ${inspect(meta, {
    breakLength: Infinity, customInspect: false,
    ...(meta.rpcCode === "INTERNAL" && { maxStringLength: Infinity }),
  })}` : message;
  return redactLogText(text).replace(/[\r\n\u2028\u2029]+/g, " ");
}

type RpcLogContext = {
  method: string; targetPlugin?: unknown; targetCapability?: unknown; targetMethod?: unknown; callerRole?: unknown;
};

export function sanitizeRpcContextValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return redactLogText(value).split("?", 1)[0].replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").slice(0, 160);
}

type RpcErrorFields = {
  message?: unknown; name?: unknown; stack?: unknown; code?: unknown; detailCode?: unknown;
  details?: { code?: unknown; sysCode?: unknown }; cause?: unknown;
};
const errorFields = (value: unknown) =>
  value !== null && typeof value === "object" ? value as RpcErrorFields : undefined;

export function logRpcInternalError(
  logger: Pick<PluginLogger, "error">,
  { method, targetPlugin, targetCapability, targetMethod, callerRole }: RpcLogContext,
  error: unknown,
): void {
  try {
    if (isVortexError(error) && error.code !== "INTERNAL") return;
    const fields = errorFields(error), cause = errorFields(fields?.cause), rootCause = errorFields(cause?.cause);
    const code = fields?.detailCode ?? fields?.details?.code ?? fields?.details?.sysCode ??
      fields?.code ?? cause?.code ?? rootCause?.code ?? fields?.name;
    const message = typeof fields?.message === "string" ? fields.message
      : fields || typeof error === "function" ? "Non-Error value thrown." : String(error);
    const stack = [fields?.stack, cause?.stack, rootCause?.stack]
      .filter((value): value is string => typeof value === "string").join("\nCaused by: ");
    const meta: Record<string, unknown> = {
      rpcCode: "INTERNAL",
      errorCode: sanitizeRpcContextValue(typeof code === "number" ? String(code) : code) ?? "INTERNAL",
    };
    const replacements: [string, string][] = [];
    for (const [key, value] of Object.entries({ method, targetPlugin, targetCapability, targetMethod, callerRole })) {
      const safe = sanitizeRpcContextValue(value);
      if (typeof value !== "string" || safe === undefined) continue;
      meta[key] = safe;
      if (safe !== value) replacements.push([value, safe]);
    }
    // V8 also includes method names in stack frame aliases.
    const redact = (text: string) => {
      for (const [raw, safe] of replacements) text = text.replaceAll(raw, () => safe);
      return redactLogText(text);
    };
    meta.message = redact(message);
    if (stack) meta.stack = redact(stack);
    try { logger.error("RPC internal error", meta); }
    finally { flushProcessLog(); }
  } catch {
    // Log failures cannot alter the original RPC error.
  }
}

export function withRpcInternalLogging(
  logger: Pick<PluginLogger, "error">,
  context: (params: Record<string, unknown>) => RpcLogContext,
  handle: RpcHandler,
): RpcHandler {
  return async (params, caller) => {
    try { return await handle(params, caller); }
    catch (error) {
      logRpcInternalError(logger, context(params), error);
      throw error;
    }
  };
}

export function defaultLogger(pluginId: string): PluginLogger {
  function log(level: keyof PluginLogger, message: string, meta?: Record<string, unknown>) {
    if (level === "debug" && !hikooEnv.debug) return;
    const line = `${new Date().toISOString()} [${level.toUpperCase()}] [throne:${pluginId}] ${formatPluginLogText(message, meta)}`;
    if (console !== processConsole || level === "debug" || level === "info") appendLog(line + "\n");
    console[level](line);
  }
  return {
    debug: (message, meta) => log("debug", message, meta),
    info: (message, meta) => log("info", message, meta),
    warn: (message, meta) => log("warn", message, meta),
    error: (message, meta) => log("error", message, meta),
  };
}
