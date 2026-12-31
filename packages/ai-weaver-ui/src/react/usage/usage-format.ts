import { tr } from "../../i18n.js";
import type { StatusTone } from "../controls.js";
import type {
  QuotaConsumptionAttributionMode,
  RowQuotaConsumptionSummary,
  UnifiedUsageErrorKind,
  UnifiedUsagePriceSource,
  UnifiedUsageRowSource,
} from "./types.js";

export function sourceTagLabel(source: UnifiedUsageRowSource): string {
  switch (source) {
    case "gateway":
      return tr("shared.usage.src.gateway", "网关");
    case "account-pool":
      return tr("shared.usage.src.accountPool", "官方账号池");
    case "native":
      return tr("shared.usage.src.native", "本机原生");
    case "mixed":
    default:
      return tr("shared.usage.src.mixed", "混合来源");
  }
}

export function sourceTagTone(source: UnifiedUsageRowSource): StatusTone {
  switch (source) {
    case "gateway":
      return "working";
    case "account-pool":
      return "info";
    case "native":
      return "idle";
    case "mixed":
    default:
      return "waiting";
  }
}

export function localDateIso(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function shiftLocalDateIso(deltaDays: number, base = new Date()): string {
  return localDateIso(new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays));
}

export function fmtCount(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString() : "0";
}

export function fmtCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`;
  return Math.round(value).toLocaleString();
}

export function fmtToken(value: number | null | undefined, unknownCount = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return unknownCount > 0 ? tr("shared.usage.fmt.unknown", "未回报") : "—";
  }
  return unknownCount > 0 ? `${fmtCount(value)}*` : fmtCount(value);
}

export function fmtCache(read: number | null | undefined, write: number | null | undefined): string {
  if (read == null && write == null) return "—";
  const parts: string[] = [];
  if (read != null) parts.push(tr("shared.usage.fmt.cacheRead", "读 {v}", { v: fmtCompactTokens(read) }));
  if (write != null) parts.push(tr("shared.usage.fmt.cacheWrite", "写 {v}", { v: fmtCompactTokens(write) }));
  return parts.join(" / ");
}

export function fmtUsd(value: number | null | undefined, unpricedCount = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return unpricedCount > 0 ? tr("shared.usage.fmt.unpriced", "未定价") : "—";
  }
  let formatted: string;
  if (value === 0) formatted = "$0.00";
  else if (value < 0.01) formatted = `$${value.toFixed(4)}`;
  else if (value < 10) formatted = `$${value.toFixed(3)}`;
  else formatted = `$${value.toFixed(2)}`;
  return unpricedCount > 0 ? `${formatted}*` : formatted;
}

export function fmtEquivUsd(value: number | null | undefined, unpricedCount = 0): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fmtUsd(value, unpricedCount);
  }
  return tr("shared.usage.kpi.estCostValue", "约 {usd}", { usd: fmtUsd(value, unpricedCount) });
}

export function fmtQuotaDeltaPercent(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || !Number.isFinite(percent) || percent <= 0) return "0%";
  if (percent < 0.1) return "<0.1%";
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function quotaAttributionLabel(mode: QuotaConsumptionAttributionMode): string {
  switch (mode) {
    case "exact":
      return tr("shared.usage.quota.exact", "独用实测");
    case "apportioned":
      return tr("shared.usage.quota.apportioned", "共享池估算");
    case "unattributed":
    default:
      return tr("shared.usage.quota.unattributed", "账号观测");
  }
}

export function quotaAttributionTone(mode: QuotaConsumptionAttributionMode): StatusTone {
  switch (mode) {
    case "exact":
      return "ok";
    case "apportioned":
      return "waiting";
    case "unattributed":
    default:
      return "idle";
  }
}

export function quotaAttributionTip(mode: QuotaConsumptionAttributionMode): string {
  switch (mode) {
    case "exact":
      return tr("shared.usage.quota.exactTip", "观测窗内仅单一席位/会话活跃，直接记录周期额度差值。");
    case "apportioned":
      return tr("shared.usage.quota.apportionedTip", "多席位/多会话并发共用同一账号池，按同窗等效 API 费用（或 Token）占比加权分摊估算。");
    case "unattributed":
    default:
      return tr("shared.usage.quota.unattributedTip", "观测到的账号周期额度增量（区间内无对应运行时归因回合）。");
  }
}

export function formatQuotaWindowConsumption(win: {
  windowKey?: string;
  windowKind: "5h" | "7d";
  windowLabel?: string;
  consumedPercent: number;
}): string {
  const pct = fmtQuotaDeltaPercent(win.consumedPercent);
  const label = (win.windowLabel || win.windowKey || win.windowKind).trim();
  if (label === "5h") return tr("shared.usage.quota.5h", "5h 消耗 {pct}", { pct });
  if (label === "7d") return tr("shared.usage.quota.7d", "7d 消耗 {pct}", { pct });
  return tr("shared.usage.quota.window", "{window} 消耗 {pct}", { window: label, pct });
}

export function formatRowQuotaConsumption(quota?: RowQuotaConsumptionSummary | null): string | null {
  if (!quota) return null;
  const parts: string[] = [];
  if (quota.fiveHourPercent !== undefined && quota.fiveHourPercent > 0) {
    parts.push(tr("shared.usage.quota.5h", "5h 消耗 {pct}", { pct: fmtQuotaDeltaPercent(quota.fiveHourPercent) }));
  }
  if (quota.sevenDayPercent !== undefined && quota.sevenDayPercent > 0) {
    parts.push(tr("shared.usage.quota.7d", "7d 消耗 {pct}", { pct: fmtQuotaDeltaPercent(quota.sevenDayPercent) }));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function fmtBudgetUsd(value: number, unpricedRequests = 0, known = true): string {
  if (!known || unpricedRequests > 0) {
    if (value === 0) {
      return unpricedRequests > 0
        ? tr("shared.usage.fmt.unpricedCount", "未定价（{n} 次）", { n: unpricedRequests })
        : tr("shared.usage.fmt.incompleteCost", "未知（含未完整计费请求）");
    }
    return tr("shared.usage.fmt.pricedSubtotal", "已定价 {usd}（{extra}）", {
      usd: fmtUsd(value),
      extra:
        unpricedRequests > 0
          ? tr("shared.usage.fmt.extraUnpriced", "另有 {n} 次未定价", { n: unpricedRequests })
          : tr("shared.usage.fmt.extraUnknown", "含未完整计费请求"),
    });
  }
  return fmtUsd(value);
}

/** Returns `null` when billing is incomplete with no positive known burn, so callers avoid displaying `$0.00`. */
export function fmtProjectedBudgetUsd(
  projectedUsd: number,
  unpricedRequests = 0,
  known = true,
): string | null {
  const incomplete = !known || unpricedRequests > 0;
  if (incomplete && projectedUsd <= 0) return null;
  const formatted = fmtUsd(projectedUsd);
  return incomplete ? `${formatted}*` : formatted;
}

export function fmtRate(rate: number): string {
  if (rate === 0) return "$0";
  if (rate < 0.01) return `$${rate.toFixed(4)}`;
  return `$${Number(rate.toFixed(3))}`;
}

export function fmtPercent(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms >= 1_000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function fmtTps(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps)) return "—";
  if (tps >= 10_000) return `${(tps / 1_000).toFixed(1)}K tok/s`;
  if (tps >= 100) return `${Math.round(tps).toLocaleString("en-US")} tok/s`;
  return `${tps.toFixed(1)} tok/s`;
}

export interface DeltaBadge {
  text: string;
  dir: "up" | "down" | "flat";
}

export function fmtDelta(
  current: number | null | undefined,
  previous: number | null | undefined,
  mode: "pct" | "pp" = "pct",
): DeltaBadge | null {
  if (current == null || previous == null || !Number.isFinite(current) || !Number.isFinite(previous)) return null;
  if (current === 0 && previous === 0) return null;
  if (mode === "pp") {
    const diff = (current - previous) * 100;
    if (Math.abs(diff) < 0.05) return { text: tr("shared.usage.fmt.deltaFlat", "持平"), dir: "flat" };
    return { text: `${diff > 0 ? "+" : ""}${diff.toFixed(1)}pp`, dir: diff > 0 ? "up" : "down" };
  }
  if (previous === 0) {
    return { text: tr("shared.usage.fmt.deltaNew", "新增"), dir: "up" };
  }
  const ratio = ((current - previous) / Math.abs(previous)) * 100;
  if (Math.abs(ratio) < 0.1) return { text: tr("shared.usage.fmt.deltaFlat", "持平"), dir: "flat" };
  const clamped = Math.min(999, Math.abs(ratio));
  return {
    text: `${ratio > 0 ? "+" : "-"}${clamped >= 100 ? Math.round(clamped) : clamped.toFixed(1)}%`,
    dir: ratio > 0 ? "up" : "down",
  };
}

const TARGET_LABELS: Readonly<Record<string, string>> = {
  "aider-cli": "Aider",
  "amp-cli": "Amp",
  "antigravity-cli": "Antigravity CLI",
  "antigravity-desktop": "Antigravity",
  "auggie-cli": "Auggie CLI",
  "claude-code": "Claude Code",
  "claude-code-cli": "Claude Code",
  "cline-cli": "Cline CLI",
  "codebuddy-cli": "CodeBuddy",
  "codebuddy-cn-cli": "CodeBuddy CN",
  "codex-cli": "Codex",
  "copilot-cli": "GitHub Copilot CLI",
  "cursor-cli": "Cursor Agent CLI",
  "cursor-desktop": "Cursor",
  "droid-cli": "Droid CLI",
  "dsh-cli": "DeepSeek CLI",
  "gemini-cli": "Gemini CLI",
  "goose-cli": "Goose CLI",
  "grok-cli": "Grok CLI",
  "kimi-cli": "Kimi CLI",
  "kimi-desktop": "Kimi",
  "kiro-cli": "Kiro CLI",
  "kiro-desktop": "Kiro",
  "minimax-code-cli": "MiniMax Code",
  "opencode-cli": "OpenCode",
  "pi-cli": "Pi CLI",
  "qoder-cli": "Qoder",
  "qoder-cn-cli": "Qoder CN",
  "qwen-code": "Qwen Code",
  "qwen-code-cli": "Qwen Code",
  "trae-cli": "Trae",
  "trae-cn-cli": "Trae CN",
  "traework-cn-desktop": "TRAE CN",
  "traework-desktop": "TRAE",
  "vibe-cli": "Vibe CLI",
  "windsurf-desktop": "Windsurf",
  "workbuddy-ai-cli": "WorkBuddy AI",
  "workbuddy-ai-desktop": "WorkBuddy AI",
  "workbuddy-cli": "WorkBuddy",
  "workbuddy-desktop": "WorkBuddy",
  "zcode-cli": "ZCode",
  "zed-desktop": "Zed",
};

export function targetLabel(targetId?: string): string {
  if (!targetId) return tr("shared.usage.unattributed", "未归因");
  return TARGET_LABELS[targetId] ?? targetId;
}

export function errorKindLabel(kind?: UnifiedUsageErrorKind): string {
  switch (kind) {
    case "429":
      return tr("shared.usage.errKind.429", "限流 429");
    case "5xx":
      return tr("shared.usage.errKind.5xx", "上游 5xx");
    case "timeout":
      return tr("shared.usage.errKind.timeout", "超时");
    case "network":
      return tr("shared.usage.errKind.network", "网络错误");
    default:
      return tr("shared.usage.errKind.other", "其他错误");
  }
}

export function priceSourceLabel(source: UnifiedUsagePriceSource): string {
  switch (source) {
    case "custom":
      return tr("shared.usage.priceSrc.custom", "自定义价");
    case "ollama-free":
      return tr("shared.usage.priceSrc.ollama", "本地免费");
    case "subscription":
      return tr("shared.usage.priceSrc.sub", "订阅");
    case "default":
      return tr("shared.usage.priceSrc.default", "参考价");
    case "native":
      return tr("shared.usage.priceSrc.native", "原生费用");
    case "mixed":
      return tr("shared.usage.priceSrc.mixed", "混合");
    case "unpriced":
    default:
      return tr("shared.usage.priceSrc.unpriced", "未定价");
  }
}

export function priceSourceTone(source: UnifiedUsagePriceSource): StatusTone {
  switch (source) {
    case "ollama-free":
      return "ok";
    case "subscription":
      return "info";
    case "unpriced":
      return "waiting";
    default:
      return "idle";
  }
}

export function triggerBlobDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
