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

/**
 * Resolves a concise, human-readable, locale-aware quota window title.
 * Normalizes known adapter labels (e.g. Antigravity CLI, Claude Code, Codex, Grok)
 * into compact forms (`Claude 5h`, `Gemini 7d`, `Gemini Argon 7d`, `Opus 7d`, `Spark 5h`),
 * preserves genuinely custom adapter labels (e.g. `GPT 5h`) verbatim, keeps concise bare
 * keys like `5h` / `7d`, and maps legacy raw machine keys cleanly.
 */
export function formatQuotaWindowLabel(win: { key: string; label?: string }): string {
  const explicit = win.label?.trim();
  const rawKey = win.key.trim();
  const lowerKey = rawKey.toLowerCase();
  if (explicit && explicit.toLowerCase() !== lowerKey) {
    const knownLabel = resolveWindowEntry(KNOWN_ADAPTER_LABELS[explicit.toLowerCase()]);
    if (knownLabel) return knownLabel;
    return explicit;
  }
  const knownKey = resolveWindowEntry(KNOWN_WINDOW_KEYS[lowerKey] ?? KNOWN_ADAPTER_LABELS[lowerKey]);
  if (knownKey) return knownKey;
  return explicit || rawKey;
}
