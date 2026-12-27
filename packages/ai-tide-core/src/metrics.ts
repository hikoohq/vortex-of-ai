import { resolveModelContextWindow, type HarnessSessionMetrics } from "@hikoo-core/ai-law-contracts";

export { resolveModelContextWindow, formatContextWindowTokens } from "@hikoo-core/ai-law-contracts";

export const MIN_SPEED_OUTPUT_TOKENS = 100;
export const MIN_STREAM_SPEED_MS = 200;
export const MIN_TURN_SPEED_MS = 2_000;

export interface SessionMetricsInput {
  model?: string;
  contextUsedTokens?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** "separate" (default: Antigravity/Claude/OpenCode) sums cache with input; "inclusive" (Codex) uses max(input, cacheRead + cacheWrite). */
  cacheAccounting?: "separate" | "inclusive";
  /** Tier 1 native protocol context window; always takes priority over Tier 2 static table. */
  contextWindowTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  /** "included" (default: Codex/Claude/Antigravity) uses max(output, reasoning); "separate" (OpenCode/ACP) sums output + reasoning. */
  reasoningAccounting?: "included" | "separate";
  durationMs?: number;
  speedBasis?: "stream" | "turn";
  failedOrInterrupted?: boolean;
  updatedAt?: string;
}

export interface AcpUsageUpdate {
  contextUsedTokens?: number;
  contextWindowTokens?: number;
}

export interface AcpPromptUsage {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  reasoningAccounting?: "included" | "separate";
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheAccounting?: "separate" | "inclusive";
  contextUsedTokens?: number;
  contextWindowTokens?: number;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const nonNegInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const posInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;

const computePercent = (used: number | undefined, window: number | undefined): number | undefined =>
  used !== undefined && window !== undefined && window > 0 ? Math.round(Math.min(1, used / window) * 100) : undefined;

export function computeTokensPerSec(
  outputTokens: number | undefined,
  durationMs: number | undefined,
  minDurationMs = MIN_STREAM_SPEED_MS,
): number | undefined {
  if (
    typeof outputTokens !== "number" || !Number.isFinite(outputTokens) || outputTokens < MIN_SPEED_OUTPUT_TOKENS ||
    typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0 || durationMs < minDurationMs
  ) {
    return undefined;
  }
  const rate = Math.round((outputTokens / (durationMs / 1000)) * 10) / 10;
  return rate >= 0.1 ? rate : undefined;
}

export function buildSessionMetrics(input: SessionMetricsInput): HarnessSessionMetrics | undefined {
  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;

  let contextUsedTokens = nonNegInt(input.contextUsedTokens);
  if (contextUsedTokens === undefined) {
    const inp = nonNegInt(input.inputTokens);
    const cr = nonNegInt(input.cacheReadTokens);
    const cw = nonNegInt(input.cacheWriteTokens);
    if (inp !== undefined || cr !== undefined || cw !== undefined) {
      contextUsedTokens = input.cacheAccounting === "inclusive"
        ? Math.max(inp ?? 0, (cr ?? 0) + (cw ?? 0))
        : (inp ?? 0) + (cr ?? 0) + (cw ?? 0);
    }
  }

  const nativeWindow = posInt(input.contextWindowTokens);
  const contextWindowTokens = nativeWindow ?? (contextUsedTokens !== undefined ? resolveModelContextWindow(model) : undefined);
  const contextPercent = computePercent(contextUsedTokens, contextWindowTokens);

  let tokensPerSec: number | undefined;
  let speedBasis: "stream" | "turn" | undefined;
  if (!input.failedOrInterrupted) {
    const out = nonNegInt(input.outputTokens);
    const reas = nonNegInt(input.reasoningTokens);
    if (out !== undefined || reas !== undefined) {
      const effectiveOutput = input.reasoningAccounting === "separate"
        ? (out ?? 0) + (reas ?? 0)
        : Math.max(out ?? 0, reas ?? 0);
      const basis = input.speedBasis ?? "stream";
      const computed = computeTokensPerSec(
        effectiveOutput,
        input.durationMs,
        basis === "turn" ? MIN_TURN_SPEED_MS : MIN_STREAM_SPEED_MS,
      );
      if (computed !== undefined) {
        tokensPerSec = computed;
        speedBasis = basis;
      }
    }
  }

  if (tokensPerSec === undefined && contextUsedTokens === undefined && contextWindowTokens === undefined) {
    return undefined;
  }

  return {
    ...(model !== undefined && { model }),
    ...(tokensPerSec !== undefined && { tokensPerSec }),
    ...(speedBasis !== undefined && { speedBasis }),
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    ...(contextPercent !== undefined && { contextPercent }),
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  };
}

export function mergeSessionMetrics(
  prev: HarnessSessionMetrics | undefined,
  patch: HarnessSessionMetrics | undefined,
  windowSource?: "native" | "static",
): HarnessSessionMetrics | undefined {
  if (!patch) return prev;
  if (!prev) return { ...patch };

  const model = patch.model ?? prev.model;
  const modelChanged = Boolean(patch.model && prev.model && patch.model !== prev.model);
  const tokensPerSec = patch.tokensPerSec ?? (modelChanged ? undefined : prev.tokensPerSec);
  const speedBasis = patch.tokensPerSec !== undefined ? patch.speedBasis : modelChanged ? undefined : prev.speedBasis;
  const contextUsedTokens = patch.contextUsedTokens ?? (modelChanged ? undefined : prev.contextUsedTokens);
  const staticWindow = resolveModelContextWindow(model);
  const contextWindowTokens = patch.contextWindowTokens !== undefined
    ? (windowSource === "native"
      ? patch.contextWindowTokens
      : windowSource === "static"
        ? (!modelChanged && prev.contextWindowTokens !== undefined ? prev.contextWindowTokens : patch.contextWindowTokens)
        : (!modelChanged && prev.contextWindowTokens !== undefined &&
           prev.contextWindowTokens !== staticWindow && patch.contextWindowTokens === staticWindow
          ? prev.contextWindowTokens
          : patch.contextWindowTokens))
    : modelChanged
      ? (contextUsedTokens !== undefined ? staticWindow : undefined)
      : (prev.contextWindowTokens ?? (contextUsedTokens !== undefined ? staticWindow : undefined));
  const contextPercent = computePercent(contextUsedTokens, contextWindowTokens);
  const updatedAt = patch.updatedAt ?? prev.updatedAt;

  return {
    ...(model !== undefined && { model }),
    ...(tokensPerSec !== undefined && { tokensPerSec }),
    ...(speedBasis !== undefined && { speedBasis }),
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    ...(contextPercent !== undefined && { contextPercent }),
    ...(updatedAt !== undefined && { updatedAt }),
  };
}

export function extractAcpUsageUpdate(update: unknown): AcpUsageUpdate | undefined {
  const rec = asRecord(update);
  if (!rec || (rec.sessionUpdate !== undefined && rec.sessionUpdate !== "usage_update")) return undefined;
  const contextUsedTokens = nonNegInt(rec.used);
  const contextWindowTokens = posInt(rec.size);
  if (contextUsedTokens === undefined && contextWindowTokens === undefined) return undefined;
  return {
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
  };
}

export function extractAcpPromptUsage(result: unknown): AcpPromptUsage | undefined {
  const usage = asRecord(asRecord(result)?.usage);
  if (!usage) return undefined;
  const inputTokens = nonNegInt(usage.inputTokens ?? usage.input_tokens);
  const outputTokens = nonNegInt(usage.outputTokens ?? usage.output_tokens);
  const reasoningTokens = nonNegInt(usage.thoughtTokens ?? usage.thought_tokens ?? usage.reasoningTokens ?? usage.reasoning_tokens);
  const cacheReadTokens = nonNegInt(usage.cachedReadTokens ?? usage.cached_read_tokens ?? usage.cacheReadTokens ?? usage.cache_read_input_tokens);
  const cacheWriteTokens = nonNegInt(usage.cachedWriteTokens ?? usage.cached_write_tokens ?? usage.cacheWriteTokens ?? usage.cache_creation_input_tokens);
  const contextUsedTokens = nonNegInt(usage.used);
  const contextWindowTokens = posInt(usage.size ?? usage.contextWindow ?? usage.context_window);
  const totalTokens = nonNegInt(usage.totalTokens ?? usage.total_tokens);
  if (
    totalTokens === undefined && inputTokens === undefined && outputTokens === undefined && reasoningTokens === undefined &&
    cacheReadTokens === undefined && cacheWriteTokens === undefined &&
    contextUsedTokens === undefined && contextWindowTokens === undefined
  ) {
    return undefined;
  }
  const cacheSum = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const thought = reasoningTokens ?? 0;
  let cacheAccounting: "separate" | "inclusive" | undefined;
  let reasoningAccounting: "included" | "separate" | undefined = reasoningTokens !== undefined ? "separate" : undefined;
  if (totalTokens !== undefined && inputTokens !== undefined && outputTokens !== undefined) {
    const residual = totalTokens - (inputTokens + outputTokens);
    if (residual === 0) {
      if (cacheSum > 0) cacheAccounting = "inclusive";
      if (reasoningTokens !== undefined) reasoningAccounting = "included";
    } else if (residual !== cacheSum + thought) {
      if (thought > 0 && residual === thought) {
        if (cacheSum > 0) cacheAccounting = "inclusive";
      } else if (cacheSum > 0 && residual === cacheSum) {
        if (reasoningTokens !== undefined) reasoningAccounting = "included";
      }
    }
  }
  return {
    ...(totalTokens !== undefined && { totalTokens }),
    ...(inputTokens !== undefined && { inputTokens }),
    ...(outputTokens !== undefined && { outputTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    ...(reasoningAccounting !== undefined && { reasoningAccounting }),
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(cacheAccounting !== undefined && { cacheAccounting }),
    ...(contextUsedTokens !== undefined && { contextUsedTokens }),
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
  };
}
