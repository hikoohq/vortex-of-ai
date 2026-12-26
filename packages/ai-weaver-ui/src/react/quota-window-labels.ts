import { i18n, type MessageBundle } from "../i18n.js";

const QUOTA_WINDOW_LABEL_MESSAGES: MessageBundle = {
  "shared.quota.win.3pFallback5h": { "zh-CN": "第三方 5H", en: "3P 5H" },
  "shared.quota.win.3pFallback7d": { "zh-CN": "第三方 7D", en: "3P 7D" },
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
  "gemini-5h": "Gemini 5H",
  "gemini-weekly": "Gemini 7D",
  "gemini-argon-wtu-weekly": "Gemini Argon 7D",
  "3p-5h": ["shared.quota.win.3pFallback5h", "第三方 5H"],
  "3p-weekly": ["shared.quota.win.3pFallback7d", "第三方 7D"],
  "5h": "5H",
  "five_hour": "5H",
  "five-hour": "5H",
  "7d": "7D",
  "seven_day": "7D",
  "seven-day": "7D",
  "30d": "30D",
  "thirty_day": "30D",
  "thirty-day": "30D",
  "1m": "1M",
  "one_minute": "1M",
  "one-minute": "1M",
  "1d": "1D",
  "one_day": "1D",
  "one-day": "1D",
  "rpm": "RPM",
  "rpd": "RPD",
  "tpm": "TPM",
  "tpd": "TPD",
  "tpmonth": "30D TPM",
  "itpm": "ITPM",
  "otpm": "OTPM",
  "7d-opus": "Opus 7D",
  "seven_day_opus": "Opus 7D",
  "7d-sonnet": "Sonnet 7D",
  "seven_day_sonnet": "Sonnet 7D",
  "spark-5h": "Spark 5H",
  "spark-7d": "Spark 7D",
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

const KNOWN_ADAPTER_LABELS: Readonly<Record<string, QuotaWindowLabelEntry>> = {
  "gemini 5h": "Gemini 5H",
  "gemini weekly": "Gemini 7D",
  "gemini 7d": "Gemini 7D",
  "gemini argon weekly": "Gemini Argon 7D",
  "gemini argon 7d": "Gemini Argon 7D",
  "claude 5h": "Claude 5H",
  "3p models 5h": ["shared.quota.win.3pFallback5h", "第三方 5H"],
  "claude 7d": "Claude 7D",
  "3p models weekly": ["shared.quota.win.3pFallback7d", "第三方 7D"],
  "gpt 5h": "GPT 5H",
  "gpt 7d": "GPT 7D",
  "3p 5h": ["shared.quota.win.3pFallback5h", "第三方 5H"],
  "3p 7d": ["shared.quota.win.3pFallback7d", "第三方 7D"],
  "3p weekly": ["shared.quota.win.3pFallback7d", "第三方 7D"],
  "5h window": "5H",
  "5h": "5H",
  "7d window": "7D",
  "7d": "7D",
  "30d window": "30D",
  "30d": "30D",
  "1m window": "1M",
  "1m": "1M",
  "1d window": "1D",
  "1d": "1D",
  "opus weekly": "Opus 7D",
  "opus 7d": "Opus 7D",
  "sonnet weekly": "Sonnet 7D",
  "sonnet 7d": "Sonnet 7D",
  "spark 5h": "Spark 5H",
  "spark 5h window": "Spark 5H",
  "spark 7d": "Spark 7D",
  "spark weekly": "Spark 7D",
  "spark 7d window": "Spark 7D",
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

export interface QuotaWindowLabelOptions {
  /**
   * When the visible identity-scoped projection contains windows from a single declared bucket,
   * omit the redundant bucket prefix so `Gemini 5H` / `Claude 7D` / `Gemini Argon 7D` render as
   * `5H` / `7D` / `7D`. Multi-bucket views (overview, shared + dedicated coexistence, full hover
   * tooltip) must keep the full prefix.
   */
  omitBucketPrefix?: boolean;
}

const DURATION_TAIL_RE =
  /^(.*\S)\s+((?:\d+(?:\.\d+)?[hdwm])|日额度|周额度|月额度|会话额度|daily|weekly|monthly|session)$/i;

const NUMERIC_DURATION_UNIT_RE = /(^|\s)(\d+(?:\.\d+)?)([hdwm])$/i;
const SLOT_WINDOW_KEY_RE = /^(?:(.+?)[-_])?(primary|secondary)$/i;
const PREFIXED_DURATION_KEY_RE = /^(.+?)[-_](\d+(?:\.\d+)?[hdwm])$/i;

function formatWindowMinutesDuration(minutes?: number): string {
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0) return "";
  if (minutes % 1440 === 0) return `${minutes / 1440}D`;
  if (minutes % 60 === 0) return `${minutes / 60}H`;
  return `${minutes}M`;
}

function formatSlotPrefix(rawPrefix: string): string {
  return rawPrefix
    .trim()
    .replace(/[-_]+/g, " ")
    .replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function uppercaseQuotaDurationUnit(label: string): string {
  return label.replace(
    NUMERIC_DURATION_UNIT_RE,
    (_, pre: string, num: string, unit: string) => `${pre}${num}${unit.toUpperCase()}`,
  );
}

/** Strips a leading bucket/provider prefix from a duration label (`Gemini Argon 7D` → `7D`). */
export function stripQuotaWindowBucketPrefix(label: string): string {
  const trimmed = label.trim();
  const match = trimmed.match(DURATION_TAIL_RE);
  return uppercaseQuotaDurationUnit(match ? match[2] : trimmed);
}

/**
 * Resolves a concise, human-readable, locale-aware quota window title.
 * Normalizes known adapter labels (e.g. Antigravity CLI, Claude Code, Codex, Grok)
 * into compact forms (`Claude 5H`, `Gemini 7D`, `Gemini Argon 7D`, `Opus 7D`, `Spark 5H`),
 * preserves genuinely custom adapter labels (e.g. `Custom Gemini Window`) verbatim, keeps concise bare
 * keys like `5H` / `7D` / `30D` / `1M` uppercase, and maps legacy raw machine keys cleanly.
 */
export function formatQuotaWindowLabel(
  win: { key: string; label?: string; windowMinutes?: number },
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
    if (knownKey) {
      resolved = knownKey;
    } else {
      const slotMatch = rawKey.match(SLOT_WINDOW_KEY_RE);
      const derivedDuration = slotMatch ? formatWindowMinutesDuration(win.windowMinutes) : "";
      if (slotMatch && derivedDuration) {
        const prefix = slotMatch[1] ? formatSlotPrefix(slotMatch[1]) : "";
        resolved = prefix ? `${prefix} ${derivedDuration}` : derivedDuration;
      } else {
        const prefixedDurationMatch = rawKey.match(PREFIXED_DURATION_KEY_RE);
        if (prefixedDurationMatch) {
          resolved = `${formatSlotPrefix(prefixedDurationMatch[1])} ${prefixedDurationMatch[2]}`;
        } else {
          resolved = explicit || rawKey;
        }
      }
    }
  }
  const normalized = uppercaseQuotaDurationUnit(resolved);
  return options?.omitBucketPrefix ? stripQuotaWindowBucketPrefix(normalized) : normalized;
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
