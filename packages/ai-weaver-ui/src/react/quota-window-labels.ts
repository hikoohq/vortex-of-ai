import { i18n, type MessageBundle } from "../i18n.js";

const QUOTA_WINDOW_LABEL_MESSAGES: MessageBundle = {
  "shared.quota.win.3pFallback5h": { "zh-CN": "第三方 5h", en: "3P 5h" },
  "shared.quota.win.3pFallback7d": { "zh-CN": "第三方 7d", en: "3P 7d" },
  "shared.quota.win.daily": { "zh-CN": "日额度", en: "Daily" },
  "shared.quota.win.weekly": { "zh-CN": "周额度", en: "Weekly" },
  "shared.quota.win.monthly": { "zh-CN": "月额度", en: "Monthly" },
  "shared.quota.win.session": { "zh-CN": "会话额度", en: "Session" },
};

type QuotaWindowLabelEntry = readonly [string, string] | string;

function lookupWindowMessage(key: string, fallback: string): string {
  const locale = i18n.get();
  const baseLang = locale.split("-")[0] ?? locale;
  const entry = QUOTA_WINDOW_LABEL_MESSAGES[key];
  const raw = entry?.[locale] ?? entry?.[baseLang] ?? entry?.["zh-CN"] ?? fallback;
  return typeof raw === "string" ? raw : (raw?.other ?? fallback);
}

function resolveWindowEntry(entry: QuotaWindowLabelEntry | undefined): string | undefined {
  if (!entry) return undefined;
  return typeof entry === "string" ? entry : lookupWindowMessage(entry[0], entry[1]);
}

const KNOWN_WINDOW_KEYS: Readonly<Record<string, QuotaWindowLabelEntry>> = {
  "gemini-5h": "Gemini 5h",
  "gemini-weekly": "Gemini 7d",
  "gemini-argon-wtu-weekly": "Gemini Argon 7d",
  "3p-5h": ["shared.quota.win.3pFallback5h", "第三方 5h"],
  "3p-weekly": ["shared.quota.win.3pFallback7d", "第三方 7d"],
  "5h": "5h",
  "five_hour": "5h",
  "five-hour": "5h",
  "7d": "7d",
  "seven_day": "7d",
  "seven-day": "7d",
  "7d-opus": "Opus 7d",
  "seven_day_opus": "Opus 7d",
  "7d-sonnet": "Sonnet 7d",
  "seven_day_sonnet": "Sonnet 7d",
  "spark-5h": "Spark 5h",
  "spark-7d": "Spark 7d",
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

const KNOWN_ADAPTER_LABELS: Readonly<Record<string, QuotaWindowLabelEntry>> = {
  "gemini 5h": "Gemini 5h",
  "gemini weekly": "Gemini 7d",
  "gemini 7d": "Gemini 7d",
  "gemini argon weekly": "Gemini Argon 7d",
  "gemini argon 7d": "Gemini Argon 7d",
  "claude 5h": "Claude 5h",
  "3p models 5h": ["shared.quota.win.3pFallback5h", "第三方 5h"],
  "claude 7d": "Claude 7d",
  "3p models weekly": ["shared.quota.win.3pFallback7d", "第三方 7d"],
  "gpt 5h": "GPT 5h",
  "gpt 7d": "GPT 7d",
  "3p 5h": ["shared.quota.win.3pFallback5h", "第三方 5h"],
  "3p 7d": ["shared.quota.win.3pFallback7d", "第三方 7d"],
  "3p weekly": ["shared.quota.win.3pFallback7d", "第三方 7d"],
  "5h window": "5h",
  "5h": "5h",
  "7d window": "7d",
  "7d": "7d",
  "opus weekly": "Opus 7d",
  "opus 7d": "Opus 7d",
  "sonnet weekly": "Sonnet 7d",
  "sonnet 7d": "Sonnet 7d",
  "spark 5h": "Spark 5h",
  "spark 5h window": "Spark 5h",
  "spark 7d": "Spark 7d",
  "spark weekly": "Spark 7d",
  "spark 7d window": "Spark 7d",
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

export interface QuotaWindowLabelOptions {
  /**
   * When the visible identity-scoped projection contains windows from a single declared bucket,
   * omit the redundant bucket prefix so `Gemini 5h` / `Claude 7d` / `Gemini Argon 7d` render as
   * `5h` / `7d` / `7d`. Multi-bucket views (overview, shared + dedicated coexistence, full hover
   * tooltip) must keep the full prefix.
   */
  omitBucketPrefix?: boolean;
}

const DURATION_TAIL_RE =
  /^(.*\S)\s+((?:\d+(?:\.\d+)?[hdwm])|日额度|周额度|月额度|会话额度|daily|weekly|monthly|session)$/i;

/** Strips a leading bucket/provider prefix from a duration label (`Gemini Argon 7d` → `7d`). */
export function stripQuotaWindowBucketPrefix(label: string): string {
  const trimmed = label.trim();
  const match = trimmed.match(DURATION_TAIL_RE);
  return match ? match[2] : trimmed;
}

/**
 * Resolves a concise, human-readable, locale-aware quota window title.
 * Normalizes known adapter labels (e.g. Antigravity CLI, Claude Code, Codex, Grok)
 * into compact forms (`Claude 5h`, `Gemini 7d`, `Gemini Argon 7d`, `Opus 7d`, `Spark 5h`),
 * preserves genuinely custom adapter labels (e.g. `GPT 5h`) verbatim, keeps concise bare
 * keys like `5h` / `7d`, and maps legacy raw machine keys cleanly.
 */
export function formatQuotaWindowLabel(
  win: { key: string; label?: string },
  options?: QuotaWindowLabelOptions,
): string {
  const explicit = win.label?.trim();
  const rawKey = win.key.trim();
  const lowerKey = rawKey.toLowerCase();
  let resolved: string;
  if (explicit && explicit.toLowerCase() !== lowerKey) {
    const knownLabel = resolveWindowEntry(KNOWN_ADAPTER_LABELS[explicit.toLowerCase()]);
    resolved = knownLabel ?? explicit;
  } else {
    const knownKey = resolveWindowEntry(KNOWN_WINDOW_KEYS[lowerKey] ?? KNOWN_ADAPTER_LABELS[lowerKey]);
    resolved = knownKey ?? (explicit || rawKey);
  }
  return options?.omitBucketPrefix ? stripQuotaWindowBucketPrefix(resolved) : resolved;
}

/**
 * Generic single-bucket rule: returns true only when every visible window belongs to the same
 * declared non-empty bucket. Shared windows (no `bucket`) count as their own group, so a shared
 * window coexisting with a dedicated sub-bucket yields `false` and keeps full prefixes.
 */
export function shouldOmitQuotaBucketPrefix(
  windows: readonly { bucket?: string }[] | undefined | null,
  buckets?: readonly string[] | null,
): boolean {
  if (!windows?.length) return false;
  const normalizedBuckets = buckets
    ?.map((bucket) => (typeof bucket === "string" ? bucket.trim() : ""))
    .filter(Boolean);
  const visible = normalizedBuckets?.length
    ? windows.filter((win) => !win.bucket || normalizedBuckets.includes(win.bucket))
    : windows;
  if (!visible.length) return false;
  let sharedBucket: string | undefined;
  for (const win of visible) {
    const bucket = win.bucket?.trim() || "";
    if (!bucket) return false;
    if (sharedBucket === undefined) sharedBucket = bucket;
    else if (sharedBucket !== bucket) return false;
  }
  return sharedBucket !== undefined;
}
