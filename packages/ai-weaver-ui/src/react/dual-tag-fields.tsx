import { useId, useMemo, useState } from "react";
import { OFFICIAL_MARKET_CATEGORIES } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { Field } from "./inputs.js";
import { PaperCombobox, type PaperComboboxEntry } from "./paper-combobox.js";

export const DEFAULT_MARKET_CATEGORY_PRESETS = OFFICIAL_MARKET_CATEGORIES;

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
  tone = "user",
  className = "",
}: TokenListInputProps) {
  useUiLocale();
  const autoId = useId();
  const inputId = id ?? autoId;
  const [draft, setDraft] = useState("");
  const [feedback, setFeedback] = useState("");

  const availableOptions = useMemo(() => {
    const chosen = new Set(values);
    const merged: PaperComboboxEntry[] = [...options];
    for (const preset of presets) merged.push(preset);
    return merged.filter((entry) => !chosen.has(typeof entry === "string" ? entry : entry.value));
  }, [options, presets, values]);

  const quickPresets = useMemo(
    () => presets.filter((item) => !values.includes(item)),
    [presets, values],
  );

  const allowedSet = useMemo(() => {
    if (allowCustom) return null;
    const set = new Set<string>();
    for (const entry of options) set.add(typeof entry === "string" ? entry : entry.value);
    for (const preset of presets) set.add(preset);
    return set;
  }, [allowCustom, options, presets]);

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
    for (const part of parts) {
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
      setFeedback(
        lastReason === "not-allowed"
          ? tr("shared.tags.officialOnly", "仅支持从预设官方分类选项中选择。")
          : "",
      );
    } else if (lastReason === "not-allowed") {
      setFeedback(tr("shared.tags.officialOnly", "仅支持从预设官方分类选项中选择。"));
    } else if (lastReason === "limit") {
      setFeedback(tr("shared.tags.limit", "最多只能添加 {max} 项。", { max: maxItems }));
    } else if (lastReason === "too-long") {
      setFeedback(tr("shared.tags.tooLong", "单条长度不超过 {max} 字。", { max: maxLength }));
    } else {
      setDraft("");
      setFeedback("");
    }
  };

  const remove = (target: string) => {
    if (disabled) return;
    setFeedback("");
    onChange(values.filter((item) => item !== target));
  };

  const tokenClass = tone === "category" ? "sp-tag sp-tag--category" : "sp-tag sp-tag--user";

  return (
    <div className={`sp-token-input${className ? ` ${className}` : ""}`}>
      {values.length > 0 && (
        <div className="sp-tags">
          {values.map((item) => (
            <span className={`${tokenClass} sp-tag-chip`} key={item}>
              <span title={item}>{item}</span>
              {!disabled && (
                <button
                  type="button"
                  className="sp-tag-remove"
                  aria-label={tr("shared.tags.remove", "移除 {item}", { item })}
                  onClick={() => remove(item)}
                >
                  ×
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {!disabled && (
        <div className="sp-token-input-row">
          <PaperCombobox
            id={inputId}
            value={draft}
            options={availableOptions}
            onChange={(val) => {
              setDraft(val);
              if (feedback) setFeedback("");
            }}
            onCommit={commit}
            placeholder={
              atLimit
                ? tr("shared.tags.limitReached", "已达上限（{max} 项）", { max: maxItems })
                : (placeholder ?? tr("shared.tags.placeholder", "输入或选择后按回车添加"))
            }
            ariaLabel={ariaLabel}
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
      )}
      {!disabled && !atLimit && quickPresets.length > 0 && (
        <div className="sp-token-presets">
          {quickPresets.slice(0, maxQuickPresets).map((preset) => (
            <button
              key={preset}
              type="button"
              className="paper-chip sp-token-preset"
              onClick={() => commit(preset)}
            >
              + {preset}
            </button>
          ))}
        </div>
      )}
      {feedback && (
        <p className="sp-tag-editor-status" data-tone="error" role="status">
          {feedback}
        </p>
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
            {clean.map((cat) => (
              <span className="sp-tag sp-tag--category" key={cat} title={cat}>
                {cat}
              </span>
            ))}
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
   * Immediate standalone save callback (recommended for all saved resources — including
   * read-only/official/market items — so adding/removing a tag persists instantly without a form Save button).
   */
  onSave?: (next: string[]) => Promise<void> | void;
  /** Draft-mode change callback (used when creating an unsaved resource without an ID yet). */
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
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const incoming = useMemo(() => sanitizeDisplayTokens(userTags), [userTags]);
  const displayed = pending ?? incoming;
  const overLimit = displayed.length > maxItems;
  const hasTooLong = displayed.some((item) => item.length > 40);
  const title = label ?? tr("shared.tags.userTags", "我的标签");
  const resolvedHint = hint ?? tr("shared.tags.userTagsHint", "仅本机生效，升级不覆盖、导出不外泄。");
  const resolvedPlaceholder = placeholder ?? tr("shared.tags.userTagsPlaceholder", "添加本机标签（如 主力、前端常用）…");
  const savingText = tr("shared.tags.saving", "正在保存本机标签…");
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
      setStatus(null);
      return;
    }
    setPending(next);
    setSaving(true);
    setStatus(null);
    try {
      await onSave(next);
      setPending(null);
      setStatus({ tone: "ok", text: savedText });
    } catch (err) {
      setPending(null);
      setStatus({
        tone: "error",
        text: err instanceof Error ? err.message : failedText,
      });
    } finally {
      setSaving(false);
    }
  };

  const statusTone = saving ? "info" : limitWarning ? "error" : (status?.tone ?? "info");
  const statusText = saving ? savingText : (limitWarning ?? status?.text);

  return (
    <Field
      label={title}
      htmlFor={fieldId}
      hint={resolvedHint}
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
      {statusText && (
        <p className="sp-tag-editor-status" data-tone={statusTone} role="status">
          {statusText}
        </p>
      )}
    </Field>
  );
}

/**
 * 「我的标签」: user's private local tags (warm paper/vermilion style).
 * Always interactive even on read-only/official/market resources; persists independently via `onSave`.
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
