export const MIN_CONTEXT_WINDOW_TOKENS = 1_024;
export const MAX_CONTEXT_WINDOW_TOKENS = 100_000_000;

const MODEL_CONTEXT_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^claude-(?:(?:3[.-][57]|4|5)(?:[.\-_]|$)|(?:sonnet|opus|haiku)-[345](?:[.\-_]|$))/, 200_000],
  [/^gemini-(?:2\.5|3|4)(?:[.\-_]|$)/, 1_000_000],
  [/^gpt-5(?:\.\d+)?-codex(?:[.\-_]|$)/, 272_000],
  [/^gpt-5(?:\.\d+)?(?:[-_]|$)/, 400_000],
  [/^gpt-4\.1(?:[.\-_]|$)/, 1_047_576],
  [/^(?:gpt-4o|gpt-4-turbo)(?:[.\-_]|$)/, 128_000],
  [/^o[134](?:[-_.]|$)/, 200_000],
  [/^deepseek-v4(?:[.\-_]|$)/, 1_000_000],
  [/^deepseek-/, 128_000],
  [/^kimi-k[23](?:[.\-_]|$)/, 256_000],
  [/^qwen3-coder(?:[.\-_]|$)/, 256_000],
  [/^qwen(?:3(?:\.\d+)?|4)(?:[.\-_]|$)/, 128_000],
  [/^glm-(?:4\.[67]|5)(?:[.\-_]|$)/, 200_000],
  [/^glm-4\.5(?:[.\-_]|$)/, 128_000],
  [/^minimax-m(?:2(?:\.\d+)?|3|4)(?:[.\-_]|$)/, 204_800],
  [/^grok-4(?:[.\-_]|$)/, 256_000],
  [/^grok-3(?:[.\-_]|$)/, 131_072],
];

const CLAUDE_1M_SUFFIX_RE = /(?:\[1m\]|\(1m\)|[-_ @]1m\b)/;

export function resolveModelContextWindow(model?: string): number | undefined {
  if (typeof model !== "string") return undefined;
  let normalized = model.trim().toLowerCase().replace(/^\$runtime\|[^|]+\|/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash >= 0) normalized = normalized.slice(slash + 1);
  if (!normalized) return undefined;
  if (normalized.startsWith("claude-") && CLAUDE_1M_SUFFIX_RE.test(normalized)) return 1_000_000;
  normalized = normalized.replace(/\([a-z0-9._-]+\)$/, "").trim();
  for (const [pattern, window] of MODEL_CONTEXT_WINDOWS) {
    if (pattern.test(normalized)) return window;
  }
  return undefined;
}

export function formatContextWindowTokens(tokens?: number): string | null {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    const rounded = Math.round(millions);
    return `${Math.abs(millions - rounded) < 0.05 ? rounded : Number(millions.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens % 1024 === 0 && tokens % 1000 !== 0 ? tokens / 1024 : Math.round(tokens / 1000);
    return `${thousands}K`;
  }
  return String(Math.trunc(tokens));
}
