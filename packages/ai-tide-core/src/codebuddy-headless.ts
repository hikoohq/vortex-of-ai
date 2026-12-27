import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  isSecretRef,
  notSupported,
  type GatewayProtocol,
  type HarnessConfigureGatewayResult,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessMcpServer,
  type HarnessMessage,
  type HarnessModelEndpoint,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessSessionStatus,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@hikoo-core/ai-law-contracts";
import type { GatewayConfigureOptions } from "./adapter-rpc.js";
import { gatewayBaseUrl, reserveGatewayProfile } from "./gateway-profile.js";
import { cachedFileSize, checkNativeSessionId } from "./history.js";
import { mountHarnessSkills } from "./native-assets.js";
import { buildIsolatedEnv, spawnOwned, stopOwned } from "./process.js";
import { ensureDir, writeJsonAtomic } from "./storage.js";

type OwnedChild = Awaited<ReturnType<typeof spawnOwned>>;

const KEY_ENV = "HIKOO_CODEBUDDY_GATEWAY_KEY";
const ALLOWED_PROTOCOLS = new Set<GatewayProtocol>(["openai-chat", "openai-responses"]);

type ParsedRawUsage = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
const validUsageCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function parseRawUsage(raw: unknown): ParsedRawUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const input = validUsageCount(rec.input_tokens), output = validUsageCount(rec.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  return { input, output, cacheRead: validUsageCount(rec.cache_read_input_tokens), cacheWrite: validUsageCount(rec.cache_creation_input_tokens) };
}

function summarizeHeadlessUsage(
  source: string,
  resultUsage: ParsedRawUsage | undefined,
  stepUsages: ReadonlyMap<string, ParsedRawUsage>,
  seenIds: ReadonlySet<string>,
) {
  const ids = seenIds.size ? { responseIds: [...seenIds] } : undefined;
  const build = (input: number, output: number, cachedInputTokens?: number, cacheWriteInputTokens?: number) => {
    const inputTokens = input + (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0);
    return { source, inputTokens, outputTokens: output, cachedInputTokens, cacheWriteInputTokens, totalTokens: inputTokens + output, ...ids };
  };
  let fromSteps: ReturnType<typeof build> | undefined;
  if (stepUsages.size) {
    let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, hasRead = false, hasWrite = false;
    for (const step of stepUsages.values()) {
      input += step.input; output += step.output;
      if (step.cacheRead !== undefined) { hasRead = true; cacheRead += step.cacheRead; }
      if (step.cacheWrite !== undefined) { hasWrite = true; cacheWrite += step.cacheWrite; }
    }
    fromSteps = build(input, output, hasRead ? cacheRead : undefined, hasWrite ? cacheWrite : undefined);
  }
  const fromResult = resultUsage
    ? build(resultUsage.input, resultUsage.output, resultUsage.cacheRead, resultUsage.cacheWrite)
    : undefined;
  if (!fromResult) return fromSteps;
  if (!fromSteps) return fromResult;
  if (fromSteps.totalTokens !== fromResult.totalTokens) return fromSteps.totalTokens > fromResult.totalTokens ? fromSteps : fromResult;
  const cacheFields = (u: ReturnType<typeof build>) => Number(u.cachedInputTokens !== undefined) + Number(u.cacheWriteInputTokens !== undefined);
  return cacheFields(fromSteps) > cacheFields(fromResult) ? fromSteps : fromResult;
}

function modelsJsonEndpointUrl(baseUrl: string, protocol: GatewayProtocol): string {
  const versioned = gatewayBaseUrl(baseUrl, true).replace(/\/+$/, "");
  return protocol === "openai-responses" ? `${versioned}/responses` : `${versioned}/chat/completions`;
}

async function readModelsJsonDoc(file: string): Promise<{ raw: string | null; doc: Record<string, unknown> }> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { raw, doc: parsed as Record<string, unknown> };
    }
    return { raw, doc: {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { raw: null, doc: {} };
    throw error;
  }
}

function buildModelsJsonEntry(options: {
  id: string;
  name: string;
  baseUrl: string;
  protocol: GatewayProtocol;
  apiKey: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}): Record<string, unknown> {
  return {
    id: options.id,
    name: options.name,
    vendor: "openai",
    ...(options.protocol === "openai-responses" ? { api: "openai-responses" } : {}),
    url: modelsJsonEndpointUrl(options.baseUrl, options.protocol),
    apiKey: options.apiKey,
    maxInputTokens: options.maxInputTokens ?? 128_000,
    maxOutputTokens: options.maxOutputTokens ?? 8_192,
    supportsToolCall: true,
    supportsImages: true,
  };
}

function upsertModelsJson(doc: Record<string, unknown>, entry: Record<string, unknown>): Record<string, unknown> {
  const id = String(entry.id);
  const existingModels = Array.isArray(doc.models)
    ? doc.models.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && (item as Record<string, unknown>).id !== id))
    : [];
  const existingAvailable = Array.isArray(doc.availableModels)
    ? doc.availableModels.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const availableModels = existingAvailable.includes(id) ? existingAvailable : [...existingAvailable, id];
  return { ...doc, models: [...existingModels, entry], availableModels };
}

export type ModelsJsonGatewayConfigureOptions = GatewayConfigureOptions & {
  contextLength?: number;
  maxOutputTokens?: number;
};

/** Deterministic atomic merger for WorkBuddy / CodeBuddy `models.json` (0600). */
export async function configureModelsJsonGateway(
  configDir: string,
  options: ModelsJsonGatewayConfigureOptions,
): Promise<HarnessConfigureGatewayResult> {
  const protocol = options.protocol ?? "openai-chat";
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    return {
      ok: false,
      saved: false,
      stage: "preflight",
      stages: [{ stage: "preflight", status: "failed", detail: "models.json only supports openai-chat and openai-responses." }],
      errorCode: "UNSUPPORTED",
    };
  }
  const dir = resolve(configDir);
  await ensureDir(dir, 0o700);
  if (options.phase === "probe") {
    return {
      ok: true,
      saved: false,
      stage: "probe",
      stages: [
        { stage: "preflight", status: "done" },
        { stage: "probe", status: "done" },
      ],
    };
  }
  if (!options.apiKey) {
    return {
      ok: false,
      saved: false,
      stage: "write",
      stages: [{ stage: "write", status: "failed", detail: "Missing API key for models.json." }],
      errorCode: "FAILED",
    };
  }
  const file = join(dir, "models.json");
  const { doc } = await readModelsJsonDoc(file);
  const entry = buildModelsJsonEntry({
    id: options.modelId,
    name: options.modelName?.trim() || options.modelId,
    baseUrl: options.baseUrl,
    protocol,
    apiKey: options.apiKey,
    maxInputTokens: options.contextLength,
    maxOutputTokens: options.maxOutputTokens,
  });
  await writeJsonAtomic(file, upsertModelsJson(doc, entry), { mode: 0o600 });
  const verify = await readModelsJsonDoc(file);
  const models = Array.isArray(verify.doc.models) ? verify.doc.models : [];
  const saved = models.some(item => item && typeof item === "object" && (item as Record<string, unknown>).id === options.modelId);
  return {
    ok: saved,
    saved,
    stage: saved ? "saved" : "readback",
    stages: [
      { stage: "preflight", status: "done" },
      { stage: "write", status: "done" },
      { stage: "readback", status: saved ? "done" : "failed" },
    ],
    ...(!saved && { errorCode: "FAILED" as const }),
  };
}

function serializeMcpServers(servers: readonly HarnessMcpServer[] | undefined): Record<string, unknown> | undefined {
  if (!servers?.length) return undefined;
  const mcpServers: Record<string, unknown> = {};
  for (const server of servers) {
    if (server.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.env ?? {})) {
        if (isSecretRef(v)) throw invalidArgument("Unresolved secret ref in MCP env.");
        env[k] = v;
      }
      mcpServers[server.name] = {
        command: server.command,
        ...(server.args?.length ? { args: server.args } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };
    } else {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.headers ?? {})) {
        if (isSecretRef(v)) throw invalidArgument("Unresolved secret ref in MCP headers.");
        headers[k] = v;
      }
      mcpServers[server.name] = {
        type: server.transport,
        url: server.url,
        ...(Object.keys(headers).length ? { headers } : {}),
      };
    }
  }
  return { mcpServers };
}

export interface CodebuddyHeadlessSessionOptions {
  targetId: string;
  entryPath: string;
  profileDir: string;
  configEnvKey: "CODEBUDDY_CONFIG_DIR" | "WORKBUDDY_CONFIG_DIR";
  extraEnv?: Record<string, string>;
  sessionOptions: HarnessSessionOptions;
  endpoint: HarnessModelEndpoint;
}

export function codebuddyEndpointModel(endpoint: HarnessModelEndpoint, modelId: string) {
  const { selectedModelId, models } = endpoint;
  return models?.find(({ id }) => id === (selectedModelId ?? modelId)) ??
    models?.find(({ requestModel }) => requestModel === modelId);
}

/**
 * Headless `stream-json` gateway session for CodeBuddy / WorkBuddy bundled CLI.
 * Uses `${HIKOO_CODEBUDDY_GATEWAY_KEY}` env reference in `models.json` so zero plaintext key touches disk.
 */
export async function openCodebuddyHeadlessSession(input: CodebuddyHeadlessSessionOptions): Promise<HarnessSession> {
  const { targetId, entryPath, profileDir, configEnvKey, extraEnv, sessionOptions, endpoint } = input;
  const protocol = endpoint.protocol ?? "openai-chat";
  if (!ALLOWED_PROTOCOLS.has(protocol)) {
    throw notSupported(`Unsupported gateway protocol "${protocol}" for ${targetId}.`);
  }
  const modelId = sessionOptions.model?.trim() || endpoint.defaultModelId?.trim() || endpoint.models?.[0]?.id?.trim();
  if (!modelId) throw failedPrecondition(`A gateway model ID is required for ${targetId}.`);
  const matchedModel = codebuddyEndpointModel(endpoint, modelId);

  const profile = resolve(profileDir);
  const releaseProfile = await reserveGatewayProfile(profile);
  const modelsFile = join(profile, "models.json");
  let originalModelsRaw: string | null = null;
  let wroteModels = false;
  let cleanupSkills: (() => Promise<void>) | undefined;
  let mcpConfigFile: string | undefined;

  const cleanupResources = async () => {
    try {
      if (wroteModels) {
        if (originalModelsRaw !== null) {
          await writeJsonAtomic(modelsFile, JSON.parse(originalModelsRaw.replace(/^\uFEFF/, "")), { mode: 0o600 }).catch(() => undefined);
        } else {
          await rm(modelsFile, { force: true }).catch(() => undefined);
        }
        wroteModels = false;
      }
      if (mcpConfigFile) {
        await rm(mcpConfigFile, { force: true }).catch(() => undefined);
        mcpConfigFile = undefined;
      }
      await cleanupSkills?.().catch(() => undefined);
      cleanupSkills = undefined;
    } finally {
      releaseProfile();
    }
  };

  try {
    const existing = await readModelsJsonDoc(modelsFile);
    originalModelsRaw = existing.raw;
    const entry = buildModelsJsonEntry({
      id: modelId,
      name: modelId,
      baseUrl: endpoint.baseUrl,
      protocol,
      apiKey: `\${${KEY_ENV}}`,
      maxInputTokens: sessionOptions.contextWindowTokens ?? matchedModel?.contextLength,
      maxOutputTokens: matchedModel?.maxOutputTokens,
    });
    await writeJsonAtomic(modelsFile, upsertModelsJson(existing.doc, entry), { mode: 0o600 });
    wroteModels = true;

    cleanupSkills = await mountHarnessSkills(join(profile, "skills"), sessionOptions.skills);

    const mcpPayload = serializeMcpServers(sessionOptions.mcpServers);
    if (mcpPayload) {
      const tmpDir = join(profile, "tmp");
      await ensureDir(tmpDir, 0o700);
      mcpConfigFile = join(tmpDir, `hikoo-mcp-${randomUUID()}.json`);
      await writeJsonAtomic(mcpConfigFile, mcpPayload, { mode: 0o600 });
    }
  } catch (error) {
    await cleanupResources();
    throw error;
  }

  const id = randomUUID();
  let nativeSessionId: string | null = sessionOptions.action === "resume" ? (sessionOptions.nativeSessionId ?? null) : null;
  const projectsDir = join(profile, "projects");
  const readFileSize = cachedFileSize(async () => {
    const filename = `${checkNativeSessionId(nativeSessionId)}.jsonl`;
    if (!(await lstat(projectsDir)).isDirectory()) return null;
    let match: string | undefined;
    for (const project of await readdir(projectsDir, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const file = join(projectsDir, project.name, filename);
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile()) continue;
      if (match) return null;
      match = file;
    }
    return match;
  }, () => nativeSessionId);
  let state: HarnessSessionStatus["state"] = "idle";
  let closed = false;
  let activeChild: OwnedChild | undefined;
  const transcript: HarnessMessage[] = [];
  const listeners = new Set<(event: HarnessTurnEvent) => void>();
  const nativeListeners = new Set<(sid: string) => void>();
  const emit = (event: HarnessTurnEvent) => {
    for (const listener of listeners) listener(event);
  };
  const setNativeSession = (sid: string | null | undefined) => {
    if (!sid || sid === nativeSessionId) return;
    nativeSessionId = sid;
    for (const listener of nativeListeners) listener(sid);
  };

  const baseEnv = buildIsolatedEnv(process.env, {
    ...sessionOptions.environment?.env,
    HOME: sessionOptions.environment?.homeDir ? resolve(sessionOptions.environment.homeDir) : profile,
    CODEBUDDY_CONFIG_DIR: profile,
    [configEnvKey]: profile,
    ...(sessionOptions.environment?.tempDir ? { TMPDIR: resolve(sessionOptions.environment.tempDir) } : {}),
    ...extraEnv,
    [KEY_ENV]: endpoint.apiKey,
  });

  const effortMap = (effort: string | undefined): string | undefined => {
    if (!effort) return undefined;
    const lower = effort.trim().toLowerCase();
    return lower === "none" ? "minimal" : lower;
  };

  return {
    id,
    targetId,
    get nativeSessionId() { return nativeSessionId; },
    async status(): Promise<HarnessSessionStatus> {
      return { state, nativeSessionId };
    },
    async send(text: string, sendOptions?: HarnessSendOptions): Promise<HarnessTurnResult> {
      if (closed) throw failedPrecondition("Session is closed.");
      if (state === "running") throw failedPrecondition("Another turn is already running.");
      const messageId = sendOptions?.messageId ?? randomUUID();
      state = "running";
      emit({ type: "turn-started", messageId });

      const args = ["-p", "--output-format", "stream-json", "--model", modelId];
      if (nativeSessionId) args.push("--resume", nativeSessionId);
      const effort = effortMap(sessionOptions.reasoningEffort);
      if (effort) args.push("--effort", effort);
      if (sessionOptions.systemPrompt?.trim()) args.push("--append-system-prompt", sessionOptions.systemPrompt.trim());
      for (const dir of sessionOptions.extraDirs ?? []) args.push("--add-dir", resolve(dir));
      if (mcpConfigFile) args.push("--mcp-config", mcpConfigFile, "--strict-mcp-config");
      const multiline = /[\r\n]/.test(text);
      if (!multiline) args.push(text);
      let child: OwnedChild;
      try {
        child = await spawnOwned(entryPath, args, {
          cwd: resolve(sessionOptions.cwd),
          env: baseEnv,
          stdio: [multiline ? "pipe" : "ignore", "pipe", "pipe"],
        });
      } catch {
        state = closed ? "exited" : "idle";
        const error = "CodeBuddy 启动失败，请检查 CLI 路径和启动参数。";
        emit({ type: "turn-failed", messageId, error, ...(nativeSessionId && { nativeSessionId }) });
        return { messageId, nativeSessionId: nativeSessionId ?? id, accepted: false, complete: false, error };
      }
      activeChild = child;
      transcript.push({ id: `user-${messageId}`, role: "user", createdAt: new Date().toISOString(), parts: [{ type: "text", text }] });
      if (multiline) {
        child.stdin?.on("error", () => {}); // An early exit is reported by the close handler.
        child.stdin?.end(text);
      }

      const onAbort = () => { void stopOwned(child); };
      sendOptions?.signal?.addEventListener("abort", onAbort, { once: true });

      let buffer = "";
      let stderr = "";
      let assistantText = "";
      let resultText: string | undefined;
      let isError = false;
      let servedModel: string | undefined;
      const stepUsages = new Map<string, ParsedRawUsage>();
      const seenIds = new Set<string>();
      let anonStep = 0;
      let resultUsage: ParsedRawUsage | undefined;

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let evt: Record<string, unknown>;
        try { evt = JSON.parse(trimmed); } catch { return; }
        if (typeof evt.session_id === "string") setNativeSession(evt.session_id);
        if (evt.type === "assistant" && evt.message && typeof evt.message === "object") {
          const msg = evt.message as Record<string, unknown>;
          if (typeof msg.model === "string") servedModel = msg.model;
          const msgId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined;
          if (msgId) seenIds.add(msgId);
          const parsed = parseRawUsage(msg.usage);
          if (parsed) {
            const key = msgId ?? `__anon__${++anonStep}`;
            const prev = stepUsages.get(key);
            stepUsages.set(key, {
              input: parsed.input, output: parsed.output,
              cacheRead: parsed.cacheRead ?? prev?.cacheRead,
              cacheWrite: parsed.cacheWrite ?? prev?.cacheWrite,
            });
          }
          if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (!block || typeof block !== "object") continue;
              const rec = block as Record<string, unknown>;
              if (rec.type === "text" && typeof rec.text === "string" && rec.text) {
                assistantText += rec.text;
                emit({ type: "text-delta", messageId, delta: rec.text });
              } else if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking) {
                emit({ type: "reasoning-delta", messageId, delta: rec.thinking });
              }
            }
          }
        } else if (evt.type === "result") {
          if (evt.is_error === true || evt.subtype === "error_during_execution") isError = true;
          if (typeof evt.result === "string") resultText = evt.result;
          const parsed = parseRawUsage(evt.usage);
          if (parsed) resultUsage = parsed;
        }
      };

      const exitPromise = new Promise<number | null>((resolveExit) => {
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          buffer += chunk;
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            handleLine(buffer.slice(0, nl));
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
          }
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
        child.on("close", code => {
          if (buffer.trim()) handleLine(buffer);
          resolveExit(code);
        });
      });
      if (closed || sendOptions?.signal?.aborted) {
        void stopOwned(child);
      }
      const exitCode = await exitPromise;

      sendOptions?.signal?.removeEventListener("abort", onAbort);
      if (activeChild === child) activeChild = undefined;
      state = closed ? "exited" : "idle";

      const turnUsage = summarizeHeadlessUsage(`${targetId}:stream-json`, resultUsage, stepUsages, seenIds);
      const finalText = (resultText ?? assistantText).trim();
      if (isError || closed || Boolean(sendOptions?.signal?.aborted) || exitCode !== 0) {
        const errorMessage = (isError ? finalText : "") || stderr.trim() || `${targetId} headless turn failed (exit ${exitCode ?? "signal"}).`;
        emit({
          type: "turn-failed",
          messageId,
          error: errorMessage,
          ...(nativeSessionId ? { nativeSessionId } : {}),
          ...(servedModel ? { servedModel } : {}),
          ...(turnUsage ? { turnUsage } : {}),
        });
        return {
          messageId,
          nativeSessionId: nativeSessionId ?? id,
          accepted: true,
          complete: false,
          ...(servedModel ? { servedModel } : {}),
          error: errorMessage,
          ...(turnUsage ? { turnUsage } : {}),
        };
      }
      if (!assistantText && finalText) emit({ type: "text-delta", messageId, delta: finalText });
      const assistantMessage: HarnessMessage = {
        id: messageId,
        role: "assistant",
        createdAt: new Date().toISOString(),
        ...(servedModel ? { modelId: servedModel, observedModel: servedModel } : {}),
        parts: [{ type: "text", text: finalText }],
      };
      transcript.push(assistantMessage);
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: nativeSessionId ?? id,
        accepted: true,
        complete: true,
        text: finalText,
        ...(servedModel ? { servedModel, observedModel: servedModel } : {}),
        ...(turnUsage ? { turnUsage } : {}),
      };
      emit({ type: "turn-completed", result });
      return result;
    },
    async interrupt() {
      if (activeChild) await stopOwned(activeChild);
    },
    async history(options?: HarnessHistoryOptions): Promise<HarnessHistoryResult> {
      const limit = options?.limit ?? transcript.length;
      const messages = limit > 0 ? transcript.slice(-limit) : [];
      return { messages, truncated: messages.length < transcript.length, oldestId: messages[0]?.id };
    },
    async fileSize() {
      if (closed) return null;
      const bytes = await readFileSize();
      return closed ? null : bytes;
    },
    onNativeSession(listener) {
      nativeListeners.add(listener);
      return () => nativeListeners.delete(listener);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      state = "exited";
      if (activeChild) {
        await stopOwned(activeChild);
        activeChild = undefined;
      }
      await cleanupResources();
      emit({ type: "session-closed" });
    },
  };
}
