import { useId, useMemo, useState } from "react";
import { OFFICIAL_MARKET_CATEGORIES } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { formatVortexError } from "./errors.js";
import { Field } from "./inputs.js";
import { PaperCombobox, type PaperComboboxEntry } from "./paper-combobox.js";
import { usePaperToast } from "./paper-toast.js";

export const DEFAULT_MARKET_CATEGORY_PRESETS = OFFICIAL_MARKET_CATEGORIES;

const MARKET_CATEGORY_I18N_KEYS: Readonly<Record<string, string>> = {
  "秘书": "shared.market.cat.secretary",
  "忆庭": "shared.market.cat.historian",
  "协作管理": "shared.market.cat.coordination",
  "知识沉淀": "shared.market.cat.knowledge",
  "研发": "shared.market.cat.rnd",
  "架构": "shared.market.cat.architecture",
  "工程": "shared.market.cat.engineering",
  "设计": "shared.market.cat.design",
  "产品": "shared.market.cat.product",
  "审校": "shared.market.cat.review",
  "运维": "shared.market.cat.ops",
  "测试": "shared.market.cat.testing",
  "模型网关": "shared.market.cat.gateway",
  "外部渠道": "shared.market.cat.channel",
  "Harness 适配器": "shared.market.cat.adapter",
  "通用": "shared.market.cat.general",
};

const MARKET_CATEGORY_EN_LABELS: Readonly<Record<string, string>> = {
  "秘书": "Secretary",
  "忆庭": "Historian",
  "协作管理": "Coordination",
  "知识沉淀": "Knowledge",
  "研发": "R&D",
  "架构": "Architecture",
  "工程": "Engineering",
  "设计": "Design",
  "产品": "Product",
  "审校": "Review",
  "运维": "Operations",
  "测试": "Testing",
  "模型网关": "Model Gateway",
  "外部渠道": "Channel",
  "Harness 适配器": "Harness Adapter",
  "通用": "General",
};

const MARKET_GROUP_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  extensions: ["扩展能力", "Extensions"],
  gear: ["工具与网关", "Tools & Gateways"],
  team: ["团队协作", "Team & Collaboration"],
  roles: ["身份与角色", "Identities & Roles"],
  identity: ["身份模板", "Identity templates"],
  skills: ["Skill 技能", "Skills"],
  skill: ["Skill 技能", "Skills"],
  mcp: ["MCP 工具", "MCP tools"],
  channels: ["外部渠道", "External channels"],
  channel: ["外部渠道", "External channels"],
  harnesses: ["AI 引擎", "AI engines"],
  harness: ["AI 引擎", "AI engines"],
  providers: ["模型网关", "Model gateways"],
  gateway: ["模型网关", "Model gateways"],
  templates: ["项目组模板", "Group templates"],
  secretary: ["秘书模板", "Secretary templates"],
  system: ["系统功能", "System features"],
};

const MARKET_INTERNAL_TAG_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  bundled: ["随壳内置", "Bundled"],
  available: ["可安装", "Available"],
  installed: ["已安装", "Installed"],
  updatable: ["可更新", "Update available"],
  not_installed: ["未安装", "Not installed"],
  disabled: ["已停用", "Disabled"],
  error: ["加载异常", "Load error"],
  official: ["官方", "Official"],
  community: ["社区", "Community"],
  system_plugin: ["系统功能插件", "System plugin"],
  identity_template: ["身份模板", "Identity template"],
  group_template: ["项目组模板", "Group template"],
  secretary_template: ["秘书模板", "Secretary template"],
  provider_preset: ["模型供应商预设", "Provider preset"],
  harness_adapter: ["AI 引擎适配器", "AI engine adapter"],
};

/** Display-only localized label for official market category tokens; stored values stay canonical. */
export function formatMarketCategoryLabel(category: string, english?: boolean): string {
  if (english === true) return MARKET_CATEGORY_EN_LABELS[category] ?? category;
  if (english === false) return category;
  const key = MARKET_CATEGORY_I18N_KEYS[category];
  return key ? tr(key, category) : category;
}

/** Display-only localized label for market group slugs (e.g. `extensions` / `gear`). */
export function formatMarketGroupLabel(group: string, english = false): string {
  const clean = group.trim().replace(/^group:/i, "");
  const pair = MARKET_GROUP_LABELS[clean.toLowerCase()];
  if (pair) return pair[english ? 1 : 0];
  return clean.replace(/[-_]+/g, " ");
}

/** Display-only localized label for market catalog tags, stripping raw internal keys such as `group:extensions` or `bundled`. */
export function formatMarketTagLabel(raw: string, english?: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed in MARKET_CATEGORY_I18N_KEYS) return formatMarketCategoryLabel(trimmed, english);
  const useEn = english ?? false;
  if (/^group:/i.test(trimmed)) return formatMarketGroupLabel(trimmed, useEn);
  const typeMatch = /^type:(.+)$/i.exec(trimmed);
  if (typeMatch) {
    const slug = typeMatch[1].trim().toLowerCase();
    const pair = MARKET_INTERNAL_TAG_LABELS[slug] ?? MARKET_GROUP_LABELS[slug];
    return pair ? pair[useEn ? 1 : 0] : slug.replace(/[-_]+/g, " ");
  }
  const internal = MARKET_INTERNAL_TAG_LABELS[trimmed.toLowerCase()];
  if (internal) return internal[useEn ? 1 : 0];
  return trimmed;
}

export function normalizeTokenList(
  raw: readonly string[],
  maxItems = 32,
  maxLength = 40,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
    if (!clean || clean.length > maxLength || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function appendToken(
  current: readonly string[],
  raw: string,
  maxItems = 32,
  maxLength = 40,
): { next: string[]; added: boolean; reason?: "empty" | "duplicate" | "limit" | "too-long" } {
  const clean = raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
  if (!clean) return { next: [...current], added: false, reason: "empty" };
  if (clean.length > maxLength) return { next: [...current], added: false, reason: "too-long" };
  if (current.includes(clean)) return { next: [...current], added: false, reason: "duplicate" };
  if (current.length >= maxItems) return { next: [...current], added: false, reason: "limit" };
  return { next: [...current, clean], added: true };
}

export interface TokenListInputProps {
  id?: string;
  values: readonly string[];
  options?: readonly PaperComboboxEntry[];
  presets?: readonly string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  addLabel?: string;
  ariaLabel?: string;
  maxItems?: number;
  maxLength?: number;
  maxQuickPresets?: number;
  /** When false, only entries present in `options` or `presets` may be committed (e.g. official market shelf categories). */
  allowCustom?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  ariaDescribedBy?: string;
  formatLabel?: (value: string) => string;
  tone?: "category" | "user";
  className?: string;
}

/**
 * Paper-and-ink multi-token input built on `<PaperCombobox>` (zero native `<datalist>`).
 */
export function TokenListInput({
  id,
  values,
  options = [],
  presets = [],
  onChange,
  placeholder,
  addLabel,
  ariaLabel,
  maxItems = 32,
  maxLength = 40,
  maxQuickPresets = 12,
  allowCustom = true,
  disabled = false,
  invalid = false,
  ariaDescribedBy,
  formatLabel,
  tone = "user",
  className = "",
}: TokenListInputProps) {
  const locale = useUiLocale();
  const toast = usePaperToast();
  const autoId = useId();
  const inputId = id ?? autoId;
  const [draft, setDraft] = useState("");
  const labelOf = (val: string) => (formatLabel ? formatLabel(val) : val);

  const availableOptions = useMemo(() => {
    const chosen = new Set(values);
    const merged: PaperComboboxEntry[] = [];
    const seen = new Set<string>();
    for (const entry of options) {
      const val = typeof entry === "string" ? entry : entry.value;
      if (chosen.has(val) || seen.has(val)) continue;
      seen.add(val);
      merged.push(typeof entry === "string" ? (formatLabel ? formatLabel(entry) : entry) : entry);
    }
    for (const preset of presets) {
      if (chosen.has(preset) || seen.has(preset)) continue;
      seen.add(preset);
      merged.push(formatLabel ? formatLabel(preset) : preset);
    }
    return merged;
  }, [options, presets, values, formatLabel, locale]);

  const quickPresets = useMemo(
    () => presets.filter((item) => !values.includes(item)),
    [presets, values],
  );

  const { allowedSet, labelToValue } = useMemo(() => {
    const map = new Map<string, string>();
    const set = allowCustom ? null : new Set<string>();
    for (const entry of options) {
      const val = typeof entry === "string" ? entry : entry.value;
      const lbl = typeof entry === "string" ? (formatLabel ? formatLabel(entry) : entry) : (entry.label ?? val);
      set?.add(val);
      map.set(lbl.toLowerCase(), val);
    }
    for (const preset of presets) {
      set?.add(preset);
      map.set((formatLabel ? formatLabel(preset) : preset).toLowerCase(), preset);
    }
    return { allowedSet: set, labelToValue: map };
  }, [allowCustom, options, presets, formatLabel, locale]);

  const atLimit = values.length >= maxItems;

  const commit = (raw: string) => {
    if (disabled) return;
    const parts = raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) {
      setDraft("");
      return;
    }
    let next = [...values];
    let lastReason: string | undefined;
    for (const rawPart of parts) {
      const part = labelToValue.get(rawPart.toLowerCase()) ?? rawPart;
      if (allowedSet && !allowedSet.has(part)) {
        lastReason = "not-allowed";
        continue;
      }
      const res = appendToken(next, part, maxItems, maxLength);
      next = res.next;
      if (!res.added) lastReason = res.reason;
    }
    if (next.length !== values.length) {
      onChange(next);
      setDraft("");
      if (lastReason === "not-allowed") {
        toast.push({
          id: "token-list-input-warn",
          tone: "warn",
          text: tr("shared.tags.officialOnly", "仅支持从预设官方分类选项中选择。"),
        });
      }
    } else if (lastReason === "not-allowed") {
      toast.push({
        id: "token-list-input-warn",
        tone: "warn",
        text: tr("shared.tags.officialOnly", "仅支持从预设官方分类选项中选择。"),
      });
    } else if (lastReason === "limit") {
      toast.push({
        id: "token-list-input-warn",
        tone: "warn",
        text: tr("shared.tags.limit", "最多只能添加 {max} 项。", { max: maxItems }),
      });
    } else if (lastReason === "too-long") {
      toast.push({
        id: "token-list-input-warn",
        tone: "warn",
        text: tr("shared.tags.tooLong", "单条长度不超过 {max} 字。", { max: maxLength }),
      });
    } else {
      setDraft("");
    }
  };

  const remove = (target: string) => {
    if (disabled) return;
    onChange(values.filter((item) => item !== target));
  };

  const tokenClass = tone === "category" ? "sp-tag sp-tag--category" : "sp-tag sp-tag--user";

  return (
    <div className={`sp-token-input${className ? ` ${className}` : ""}`}>
      {values.length > 0 && (
        <div className="sp-tags">
          {values.map((item) => {
            const display = labelOf(item);
            return (
              <span className={`${tokenClass} sp-tag-chip`} key={item}>
                <span title={display}>{display}</span>
                <button
                  type="button"
                  className="sp-tag-remove"
                  disabled={disabled}
                  aria-label={tr("shared.tags.remove", "移除 {item}", { item: display })}
                  onClick={() => remove(item)}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className="sp-token-input-row">
        <PaperCombobox
          id={inputId}
          value={draft}
          options={availableOptions}
          onChange={(val) => {
            setDraft(val);
          }}
          onCommit={commit}
          placeholder={
            atLimit
              ? tr("shared.tags.limitReached", "已达上限（{max} 项）", { max: maxItems })
              : (placeholder ?? tr("shared.tags.placeholder", "输入或选择后按回车添加"))
          }
          ariaLabel={ariaLabel}
          ariaInvalid={invalid || undefined}
          ariaDescribedBy={ariaDescribedBy}
          maxLength={maxLength}
          disabled={disabled || atLimit}
          size="small"
        />
        <Button
          size="small"
          disabled={disabled || atLimit || !draft.trim()}
          onClick={() => commit(draft)}
        >
          {addLabel ?? tr("shared.tags.add", "添加")}
        </Button>
      </div>
      {!atLimit && quickPresets.length > 0 && (
        <div className="sp-token-presets">
          {quickPresets.slice(0, maxQuickPresets).map((preset) => (
            <button
              key={preset}
              type="button"
              className="paper-chip sp-token-preset"
              disabled={disabled}
              onClick={() => commit(preset)}
            >
              + {labelOf(preset)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MarketCategoryListProps {
  /** Strictly read-only market shelf categories (市场分类). Never editable on local detail pages. */
  categories: readonly string[];
  /** Optional upstream market label (e.g. "市场"). */
  sourceLabel?: string;
  /** Optional upstream base version (e.g. "1.0.0"). */
  version?: string;
  label?: string;
  hint?: string;
  emptyText?: string;
  /** Omit rendering completely when categories, sourceLabel, and version are all empty. */
  hideWhenEmpty?: boolean;
  maxItems?: number;
  className?: string;
}

/**
 * Read-only market shelf metadata strip (「市场分类」).
 * Compile-time locked to read-only so local detail views can never render an editable market taxonomy input.
 */
export function MarketCategoryList({
  categories,
  sourceLabel,
  version,
  label,
  hint,
  emptyText,
  hideWhenEmpty = false,
  maxItems = 16,
  className = "",
}: MarketCategoryListProps) {
  useUiLocale();
  const clean = normalizeTokenList(categories, maxItems);
  const sourceText = sourceLabel?.trim() || "";
  const versionText = version?.trim() || "";
  if (hideWhenEmpty && clean.length === 0 && !sourceText && !versionText) return null;

  const title = label ?? tr("shared.tags.marketCategories", "市场分类");
  const resolvedHint =
    hint ?? tr("shared.tags.marketCategoriesHint", "来自市场的只读分类；本机归类请在「我的标签」管理。");

  return (
    <Field
      label={title}
      hint={resolvedHint}
      className={`sp-dual-field sp-dual-field--category${className ? ` ${className}` : ""}`}
    >
      <div className="sp-market-source-row">
        {(sourceText || versionText) && (
          <span className="sp-market-source-pill">
            {sourceText || tr("shared.tags.marketSource", "来自市场")}
            {versionText ? ` · v${versionText.replace(/^v/i, "")}` : ""}
          </span>
        )}
        {clean.length > 0 ? (
          <div className="sp-tags">
            {clean.map((cat) => {
              const display = formatMarketCategoryLabel(cat);
              return (
                <span className="sp-tag sp-tag--category" key={cat} title={display}>
                  {display}
                </span>
              );
            })}
          </div>
        ) : (
          <span className="sp-tag-editor-empty">
            {emptyText ?? tr("shared.tags.marketCategoriesEmpty", "未设市场分类")}
          </span>
        )}
      </div>
    </Field>
  );
}

export interface UserTagEditorProps {
  /** Stable resource key so inline status resets cleanly when switching items. */
  itemKey: string;
  /** User's private local tags (我的标签). */
  userTags: readonly string[];
  /** Suggested existing user tags across the catalog. */
  suggestions?: readonly string[];
  /** Optional quick presets shown beneath the combobox; defaults to first 6 suggestions. */
  presets?: readonly string[];
  /**
   * Immediate standalone save callback (for non-form contexts without a page-level `PageSaveBar`).
   */
  onSave?: (next: string[]) => Promise<void> | void;
  /** Draft-mode change callback (recommended for detail/create pages saved via the bottom `PageSaveBar`). */
  onChange?: (next: string[]) => void;
  label?: string;
  hint?: string;
  placeholder?: string;
  maxItems?: number;
  className?: string;
}

function sanitizeDisplayTokens(raw: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = item.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function UserTagEditorInner({
  userTags,
  suggestions = [],
  presets,
  onSave,
  onChange,
  label,
  hint,
  placeholder,
  maxItems = 32,
  className = "",
}: UserTagEditorProps) {
  useUiLocale();
  const fieldId = useId();
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<string[] | null>(null);
  const incoming = useMemo(() => sanitizeDisplayTokens(userTags), [userTags]);
  const displayed = pending ?? incoming;
  const overLimit = displayed.length > maxItems;
  const hasTooLong = displayed.some((item) => item.length > 40);
  const title = label ?? tr("shared.tags.userTags", "我的标签");
  const toast = usePaperToast();
  const isDraftMode = Boolean(onChange && !onSave);
  const resolvedHint =
    hint ??
    (isDraftMode
      ? tr("shared.tags.userTagsDraftHint", "随底部「保存」一并落盘本机；升级不覆盖、导出不外泄。")
      : tr("shared.tags.userTagsHint", "仅本机生效，升级不覆盖、导出不外泄。"));
  const resolvedPlaceholder = placeholder ?? tr("shared.tags.userTagsPlaceholder", "添加本机标签（如 主力、前端常用）…");
  const savedText = tr("shared.tags.savedInstant", "已即时保存到本机");
  const failedText = tr("shared.tag.failed", "标签没有保存，请重试。");

  const limitWarning = overLimit
    ? tr("shared.tags.overLimitWarning", "旧数据共 {count} 项，最多保存 {max} 项，请先移除至上限内。", {
        count: displayed.length,
        max: maxItems,
      })
    : hasTooLong
      ? tr("shared.tags.tooLongWarning", "存在超过 40 字的旧标签，请先移除后再保存。")
      : null;

  const handleUpdate = async (next: string[]) => {
    if (onChange) {
      setPending(null);
      onChange(next);
      return;
    }
    if (!onSave || saving) return;
    if (next.length > maxItems || next.some((item) => item.length > 40)) {
      setPending(next);
      return;
    }
    setPending(next);
    setSaving(true);
    try {
      await onSave(next);
      setPending(null);
      toast.push({ id: `user-tags-${fieldId}`, tone: "ok", text: savedText });
    } catch (err) {
      setPending(null);
      toast.push({
        id: `user-tags-${fieldId}`,
        tone: "error",
        text: err ? formatVortexError(err) : failedText,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Field
      label={title}
      htmlFor={fieldId}
      hint={resolvedHint}
      error={limitWarning ?? undefined}
      className={`sp-dual-field sp-dual-field--user${className ? ` ${className}` : ""}`}
    >
      <TokenListInput
        id={fieldId}
        values={displayed}
        options={suggestions}
        presets={presets ?? suggestions.slice(0, 6)}
        onChange={(next) => void handleUpdate(next)}
        placeholder={resolvedPlaceholder}
        ariaLabel={title}
        maxItems={maxItems}
        disabled={saving}
        tone="user"
      />
    </Field>
  );
}

/**
 * 「我的标签」: user's private local tags (warm paper/vermilion style).
 * Always interactive even on read-only/official/market resources; pass `onChange` to join page-level `PageSaveBar` draft state,
 * or `onSave` for standalone immediate persistence.
 */
export function UserTagEditor(props: UserTagEditorProps) {
  return <UserTagEditorInner key={props.itemKey} {...props} />;
}

export interface DualTagStripProps {
  /** Read-only market shelf categories (市场分类), used on market cards or source headers. */
  marketCategories?: readonly string[];
  /** User's private local tags (我的标签). */
  userTags?: readonly string[];
  max?: number;
  nowrap?: boolean;
  className?: string;
}

/**
 * Compact strip for cards and headers separating read-only market categories (市场分类)
 * and private local tags (我的标签).
 */
export function DualTagStrip({
  marketCategories = [],
  userTags = [],
  max,
  nowrap = false,
  className = "",
}: DualTagStripProps) {
  const marketCats = normalizeTokenList(marketCategories, 16);
  const tags = normalizeTokenList(userTags, 32);
  const combined: Array<{ text: string; kind: "category" | "user" }> = [
    ...marketCats.map((text) => ({ text, kind: "category" as const })),
    ...tags.map((text) => ({ text, kind: "user" as const })),
  ];
  if (!combined.length) return null;
  const shown = max !== undefined ? combined.slice(0, Math.max(0, max)) : combined;
  const hidden = combined.length - shown.length;

  const titleFor = (item: { text: string; kind: "category" | "user" }) => {
    if (item.kind === "category") return `${tr("shared.tags.marketCategories", "市场分类")}：${item.text}`;
    return `${tr("shared.tags.userTags", "我的标签")}：${item.text}`;
  };

  return (
    <span className={`sp-tags sp-dual-strip${nowrap ? " sp-tags--nowrap" : ""}${className ? ` ${className}` : ""}`}>
      {shown.map((item) => (
        <span
          key={`${item.kind}:${item.text}`}
          className={`sp-tag sp-tag--${item.kind}`}
          title={titleFor(item)}
        >
          <span className="sp-tag-text">{item.text}</span>
        </span>
      ))}
      {hidden > 0 && (
        <span
          className="sp-tag sp-tag-more"
          title={combined.slice(shown.length).map((i) => i.text).join("、")}
        >
          +{hidden}
        </span>
      )}
    </span>
  );
}
