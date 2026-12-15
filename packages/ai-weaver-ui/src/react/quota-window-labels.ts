import { i18n, type MessageBundle } from "../i18n.js";

const QUOTA_WINDOW_LABEL_MESSAGES: MessageBundle = {
  "shared.quota.win.gemini5h": { "zh-CN": "Gemini 5h", en: "Gemini 5h" },
  "shared.quota.win.geminiWeekly": { "zh-CN": "Gemini 周额度", en: "Gemini Weekly" },
  "shared.quota.win.geminiArgonWeekly": { "zh-CN": "Gemini Argon 周额度", en: "Gemini Argon Weekly" },
  "shared.quota.win.3p5h": { "zh-CN": "第三方模型 5h", en: "3P Models 5h" },
  "shared.quota.win.3pWeekly": { "zh-CN": "第三方模型周额度", en: "3P Models Weekly" },
  "shared.quota.win.5hWindow": { "zh-CN": "5h 窗口", en: "5h Window" },
  "shared.quota.win.7dWindow": { "zh-CN": "7d 窗口", en: "7d Window" },
  "shared.quota.win.daily": { "zh-CN": "日额度", en: "Daily" },
  "shared.quota.win.weekly": { "zh-CN": "周额度", en: "Weekly" },
  "shared.quota.win.monthly": { "zh-CN": "月额度", en: "Monthly" },
  "shared.quota.win.session": { "zh-CN": "会话额度", en: "Session" },
};

function lookupWindowMessage(key: string, fallback: string): string {
  const locale = i18n.get();
  const baseLang = locale.split("-")[0] ?? locale;
  const entry = QUOTA_WINDOW_LABEL_MESSAGES[key];
  const raw = entry?.[locale] ?? entry?.[baseLang] ?? entry?.["zh-CN"] ?? fallback;
  return typeof raw === "string" ? raw : (raw?.other ?? fallback);
}

const KNOWN_WINDOW_KEYS: Readonly<Record<string, readonly [string, string] | string>> = {
  "gemini-5h": ["shared.quota.win.gemini5h", "Gemini 5h"],
  "gemini-weekly": ["shared.quota.win.geminiWeekly", "Gemini 周额度"],
  "gemini-argon-wtu-weekly": ["shared.quota.win.geminiArgonWeekly", "Gemini Argon 周额度"],
  "3p-5h": ["shared.quota.win.3p5h", "第三方模型 5h"],
  "3p-weekly": ["shared.quota.win.3pWeekly", "第三方模型周额度"],
  "five_hour": "5h",
  "five-hour": "5h",
  "seven_day": "7d",
  "seven-day": "7d",
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

const KNOWN_ADAPTER_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  "gemini 5h": ["shared.quota.win.gemini5h", "Gemini 5h"],
  "gemini weekly": ["shared.quota.win.geminiWeekly", "Gemini 周额度"],
  "gemini argon weekly": ["shared.quota.win.geminiArgonWeekly", "Gemini Argon 周额度"],
  "3p models 5h": ["shared.quota.win.3p5h", "第三方模型 5h"],
  "3p models weekly": ["shared.quota.win.3pWeekly", "第三方模型周额度"],
  "5h window": ["shared.quota.win.5hWindow", "5h 窗口"],
  "7d window": ["shared.quota.win.7dWindow", "7d 窗口"],
  "daily": ["shared.quota.win.daily", "日额度"],
  "weekly": ["shared.quota.win.weekly", "周额度"],
  "monthly": ["shared.quota.win.monthly", "月额度"],
  "session": ["shared.quota.win.session", "会话额度"],
};

/**
 * Resolves a human-readable, locale-aware quota window title.
 * Localizes known adapter labels (e.g. Antigravity CLI, Claude Code, Codex, Grok),
 * preserves genuinely custom adapter labels verbatim, keeps concise bare keys
 * like `5h` / `7d`, and maps legacy raw machine keys cleanly.
 */
export function formatQuotaWindowLabel(win: { key: string; label?: string }): string {
  const explicit = win.label?.trim();
  const rawKey = win.key.trim();
  if (explicit && explicit !== rawKey) {
    const knownLabel = KNOWN_ADAPTER_LABELS[explicit.toLowerCase()];
    if (knownLabel) return lookupWindowMessage(knownLabel[0], knownLabel[1]);
    return explicit;
  }
  const known = KNOWN_WINDOW_KEYS[rawKey.toLowerCase()];
  if (typeof known === "string") return known;
  if (known) return lookupWindowMessage(known[0], known[1]);
  return explicit || rawKey;
}
