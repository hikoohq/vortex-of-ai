import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiLocale } from "./bridge.js";
import { moveDialogFocusFromAnchor } from "./dialog-stack.js";
import { PaperTooltip, PopoverPortal, useAnchoredPopover } from "./popover.js";
import { buildQuotaTooltipWindows, formatQuotaTooltipWindowsText } from "./quota-display.js";

export interface IdentityOption {
  id: string;
  name: string;
  avatar?: string | null;
  description?: string;
  /** User's private local tags (我的标签). */
  userTags?: readonly string[];
  /** Legacy fallback tags when `userTags` is not supplied. */
  tags?: readonly string[];
  /** Harness label or ID (e.g. "codex", "Claude Code"). */
  harness?: string;
  /** Configured model name. */
  model?: string;
  /** Optional gateway display label. */
  gateway?: string;
  /** Optional managed official account label. */
  accountLabel?: string;
  /** Optional reasoning effort label (e.g. "high"). */
  reasoningEffort?: string;
  /** Optional compact tool summary (e.g. "ui-polish-kit · 2 MCP"). */
  toolSummary?: string;
  /** True for native default harness identities. */
  isNativeDefault?: boolean;
  /** Optional configuration issue indicator. */
  hasIssue?: boolean;
  /** Optional sampled quota state (omit when unsampled). */
  quotaState?: "ok" | "low" | "exhausted";
  /** Optional short sampled quota label (omit when unsampled). */
  quotaText?: string;
  /** Optional identity-projected quota snapshot for inline label + hover tooltip. */
  quota?: UnifiedQuotaSnapshot | null;
  /** Optional untrimmed provider/account snapshot; hover tooltip expands every bucket with active ones pinned first. */
  quotaFullSnapshot?: UnifiedQuotaSnapshot | null;
  /** Identity single-bucket projection: omit redundant bucket prefixes in label/tooltip. */
  quotaSingleBucket?: boolean;
  /** Custom secondary summary line; defaults to `harness · model · route · tools`. */
  summary?: string;
  disabled?: boolean;
}

export interface IdentityTagBucket {
  name: string;
  count: number;
}

export function formatIdentitySummary(
  option: Pick<
    IdentityOption,
    "summary" | "harness" | "model" | "reasoningEffort" | "gateway" | "accountLabel" | "toolSummary"
  >,
): string {
  if (option.summary?.trim()) return option.summary.trim();
  const model = option.model?.trim();
  const effort = option.reasoningEffort?.trim();
  const modelPart = model ? (effort ? `${model} (${effort})` : model) : "";
  const routePart = option.gateway?.trim() || option.accountLabel?.trim() || "";
  return [option.harness, modelPart, routePart, option.toolSummary]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

export function resolveIdentityUserTags(
  option: Pick<IdentityOption, "userTags" | "tags">,
): readonly string[] {
  return option.userTags ?? option.tags ?? [];
}

export function collectIdentityTags(
  options: readonly IdentityOption[],
  preferredTags?: readonly string[],
): IdentityTagBucket[] {
  const counts = new Map<string, number>();
  for (const opt of options) {
    const seen = new Set<string>();
    for (const raw of resolveIdentityUserTags(opt)) {
      const tag = raw.trim();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  const preferred = new Map<string, number>();
  (preferredTags ?? []).forEach((name, idx) => {
    const clean = name.trim();
    if (clean && !preferred.has(clean)) preferred.set(clean, idx);
  });
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => {
      const pa = preferred.get(a.name);
      const pb = preferred.get(b.name);
      if (pa !== undefined && pb !== undefined) return pa - pb;
      if (pa !== undefined) return -1;
      if (pb !== undefined) return 1;
      return b.count - a.count || a.name.localeCompare(b.name, "zh-Hans-CN");
    });
}

export function filterIdentityOptions(
  options: readonly IdentityOption[],
  query: string,
  tag = "",
): IdentityOption[] {
  const needle = query.trim().toLowerCase();
  const wantedTag = tag.trim();
  return options.filter((opt) => {
    const tags = resolveIdentityUserTags(opt);
    if (wantedTag && !tags.some((item) => item.trim() === wantedTag)) return false;
    if (!needle) return true;
    const hay = [
      opt.name,
      opt.id,
      opt.description,
      opt.harness,
      opt.model,
      opt.reasoningEffort,
      opt.gateway,
      opt.accountLabel,
      opt.toolSummary,
      opt.summary,
      ...tags,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(needle);
  });
}

export interface IdentitySelectProps {
  /** Field label (used for accessible name and optional trigger prefix). */
  label?: string;
  options: readonly IdentityOption[];
  value: string;
  onChange: (identityId: string) => void;
  /** Allow clearing selection to `""`. */
  allowEmpty?: boolean;
  emptyLabel?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  /** Tag chips shown first when present in `options`. */
  preferredTags?: readonly string[];
  /** Hide the label text inside the trigger button. Default true. */
  hideLabel?: boolean;
  size?: "default" | "small";
  align?: "start" | "end";
  disabled?: boolean;
  /** True while the identity list is loading; hides empty/scan prompts inside the dropdown. */
  loading?: boolean;
  /** Optional status caption displayed while `loading` is true. */
  loadingText?: string;
  className?: string;
  emptyHint?: string;
  /** Shown at the top of the listbox whenever `options.length === 0` (even if `allowEmpty` is true). */
  emptyAction?: {
    label: string;
    hint?: string;
    onClick: () => void;
  };
  /** Optional pinned footer action rendered below the option list (e.g. "+ 快速派生身份"). */
  footerAction?: { label: string; onClick: () => void };
}

const CHEVRON = (
  <svg className="paper-select-chevron" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const SEARCH_ICON = (
  <svg className="sp-idselect-search-icon" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </svg>
);

const QUOTA_LOW_ICON = (
  <svg className="sp-idselect-quota-svg" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 2.4 13.7 12.6a.9.9 0 0 1-.8 1.3H3.1a.9.9 0 0 1-.8-1.3L8 2.4Z" />
    <path d="M8 6.2v3.2" />
    <circle cx="8" cy="11.5" r=".65" fill="currentColor" stroke="none" />
  </svg>
);

const QUOTA_EXHAUSTED_ICON = (
  <svg className="sp-idselect-quota-svg" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="8" cy="8" r="5.5" />
    <path d="M4.3 11.7 11.7 4.3" />
  </svg>
);

export function resolveIdentityQuotaTooltip(
  quotaState?: IdentityOption["quotaState"],
  quotaText?: string,
): string {
  const trimmed = quotaText?.trim() ?? "";
  if (!trimmed) {
    if (quotaState === "ok") return tr("shared.quota.state.ok", "额度正常");
    if (quotaState === "low") return tr("shared.quota.state.low", "额度偏低");
    if (quotaState === "exhausted") return tr("shared.quota.state.exhausted", "已耗尽");
    return "";
  }
  if (quotaState === "ok" && /^\d+(?:\.\d+)?%$/.test(trimmed)) {
    return tr("shared.quota.state.okValue", "额度正常 · 剩余 {value}", { value: trimmed });
  }
  return trimmed;
}

const MAX_VISIBLE_PILLS = 4;

/**
 * Rich, filterable identity selector displaying avatar + name + user tags +
 * Harness/model summary with live keyword and tag filtering.
 */
export function IdentitySelect({
  label,
  options,
  value,
  onChange,
  allowEmpty = false,
  emptyLabel,
  placeholder,
  searchPlaceholder,
  preferredTags,
  hideLabel = true,
  size = "default",
  align = "start",
  disabled = false,
  loading = false,
  loadingText,
  className = "",
  emptyHint,
  emptyAction,
  footerAction,
}: IdentitySelectProps) {
  useUiLocale();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState("");
  const [active, setActive] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    setActiveTag("");
    if (restoreFocus) anchorRef.current?.focus();
  };

  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align,
    matchWidth: true,
    minWidth: 360,
  });

  const fieldLabel = label ?? tr("shared.identity.selectLabel", "选择身份");
  const resolvedPlaceholder = placeholder ?? emptyLabel ?? tr("shared.identity.placeholder", "请选择底层身份…");
  const resolvedEmptyLabel = emptyLabel ?? tr("shared.identity.none", "不绑定身份");
  const resolvedSearchPlaceholder =
    searchPlaceholder ?? tr("shared.identity.searchPlaceholder", "搜索姓名、标签或模型…");
  const allLabel = tr("shared.filter.all", "全部");

  const selected = useMemo(() => options.find((opt) => opt.id === value) ?? null, [options, value]);
  const tagBuckets = useMemo(
    () => collectIdentityTags(options, preferredTags),
    [options, preferredTags],
  );
  const filtered = useMemo(
    () => filterIdentityOptions(options, query, activeTag),
    [options, query, activeTag],
  );

  const entries: Array<IdentityOption | null> = useMemo(() => {
    const showClear = allowEmpty && !query.trim() && !activeTag;
    return showClear ? [null, ...filtered] : [...filtered];
  }, [allowEmpty, query, activeTag, filtered]);

  const activeIndex = entries.length ? Math.min(Math.max(0, active), entries.length - 1) : -1;

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const node = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    node?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  const openMenu = () => {
    if (disabled) return;
    const idx = entries.findIndex((entry) => (entry === null ? value === "" : entry.id === value && !entry.disabled));
    setActive(idx >= 0 ? idx : 0);
    setOpen(true);
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const pick = (entry: IdentityOption | null | undefined) => {
    if (entry === undefined) return;
    if (entry === null) {
      onChange("");
      close(true);
      return;
    }
    if (entry.disabled) return;
    onChange(entry.id);
    close(true);
  };

  const move = (from: number, step: number) => {
    if (!entries.length) return -1;
    let next = from;
    for (let i = 0; i < entries.length; i += 1) {
      next = (next + step + entries.length) % entries.length;
      const item = entries[next];
      if (item === null || !item.disabled) return next;
    }
    return from;
  };

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (open) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(event.key)) {
        onMenuKey(event);
        return;
      }
    }
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      openMenu();
    }
  };

  const onMenuKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const inSearch = event.target === searchRef.current;
    const onInnerButton =
      event.target instanceof HTMLButtonElement && event.target !== anchorRef.current;
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((idx) => move(idx, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((idx) => move(idx, -1));
    } else if (event.key === "Home" && !inSearch) {
      event.preventDefault();
      setActive(move(-1, 1));
    } else if (event.key === "End" && !inSearch) {
      event.preventDefault();
      setActive(move(entries.length, -1));
    } else if ((event.key === "Enter" || (event.key === " " && !inSearch)) && !onInnerButton && activeIndex >= 0) {
      event.preventDefault();
      pick(entries[activeIndex]);
    } else if (event.key === "Tab") {
      close(false);
      if (moveDialogFocusFromAnchor(anchorRef.current, event.shiftKey)) {
        event.preventDefault();
      }
    }
  };

  const showEmptyAction = options.length === 0 && Boolean(emptyAction);
  const selectedSummary = selected ? formatIdentitySummary(selected) : "";
  const classes = ["sp-idselect"];
  if (size === "small") classes.push("sp-idselect--small");
  if (selected) classes.push("has-value");
  if (className) classes.push(className);

  return (
    <div className={classes.join(" ")}>
      <button
        ref={anchorRef}
        type="button"
        className="sp-idselect-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${baseId}-list` : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
        aria-label={`${fieldLabel}: ${selected ? selected.name : resolvedPlaceholder}`}
        disabled={disabled}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={onTriggerKey}
      >
        {!hideLabel && <span className="paper-select-label">{fieldLabel}</span>}
        {selected ? (
          <span className="sp-idselect-chosen">
            <AvatarBadge src={selected.avatar} name={selected.name} size="s" />
            <span className="sp-idselect-chosen-text">
              <span className="sp-idselect-chosen-name">{selected.name}</span>
              {selectedSummary && <span className="sp-idselect-chosen-meta">{selectedSummary}</span>}
            </span>
          </span>
        ) : (
          <span className="sp-idselect-placeholder">{resolvedPlaceholder}</span>
        )}
        {CHEVRON}
      </button>

      {open && (
        <PopoverPortal>
          <div ref={popoverRef} className="paper-popover sp-idselect-popover" onKeyDown={onMenuKey}>
          <div className="sp-idselect-head">
            <div className="sp-idselect-search">
              {SEARCH_ICON}
              <input
                ref={searchRef}
                type="search"
                className="sp-idselect-search-input"
                value={query}
                placeholder={resolvedSearchPlaceholder}
                aria-label={resolvedSearchPlaceholder}
                aria-controls={`${baseId}-list`}
                aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActive(0);
                }}
              />
            </div>

            {tagBuckets.length > 0 && (
              <div className="sp-idselect-cats" role="group" aria-label={tr("shared.identity.tags", "按标签筛选")}>
                <button
                  type="button"
                  className="paper-chip"
                  aria-pressed={activeTag === ""}
                  onClick={() => {
                    setActiveTag("");
                    setActive(0);
                  }}
                >
                  {allLabel}
                  <span className="paper-chip-count">{options.length}</span>
                </button>
                {tagBuckets.map((bucket) => (
                  <button
                    key={bucket.name}
                    type="button"
                    className="paper-chip"
                    aria-pressed={activeTag === bucket.name}
                    onClick={() => {
                      setActiveTag((prev) => (prev === bucket.name ? "" : bucket.name));
                      setActive(0);
                    }}
                  >
                    {bucket.name}
                    <span className="paper-chip-count">{bucket.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div
            ref={listRef}
            id={`${baseId}-list`}
            className="sp-idselect-list"
            role="listbox"
            aria-label={fieldLabel}
            aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
          >
            {loading && options.length === 0 ? (
              <div
                className="sp-idselect-loading"
                role="status"
                aria-busy="true"
                aria-label={loadingText ?? tr("shared.identity.loadingList", "正在读取身份列表…")}
                data-loading="true"
              >
                <div className="sp-skeleton" aria-hidden="true">
                  <span className="sp-skeleton-line is-mid" />
                  <span className="sp-skeleton-line is-short" />
                </div>
                <p className="sp-idselect-loading-text">
                  {loadingText ?? tr("shared.identity.loadingList", "正在读取身份列表…")}
                </p>
              </div>
            ) : (
              <>
                {showEmptyAction && emptyAction && (
                  <div className="sp-idselect-empty-action" role="presentation">
                    <button
                      type="button"
                      className="sp-idselect-scan-btn"
                      onClick={() => {
                        close(false);
                        emptyAction.onClick();
                      }}
                    >
                      {emptyAction.label}
                    </button>
                    {emptyAction.hint && <p className="sp-idselect-scan-hint">{emptyAction.hint}</p>}
                  </div>
                )}
                {entries.length === 0 ? (
                  !showEmptyAction && (
                    <div className="sp-idselect-empty">
                      {emptyHint ?? tr("shared.identity.noMatch", "没有匹配的身份")}
                    </div>
                  )
                ) : (
                  entries.map((entry, index) => {
                if (entry === null) {
                  const isSelected = value === "";
                  return (
                    <div
                      key="__empty"
                      id={`${baseId}-opt-${index}`}
                      role="option"
                      tabIndex={-1}
                      className={`sp-idselect-option sp-idselect-option--empty${index === activeIndex ? " is-active" : ""}`}
                      aria-label={resolvedEmptyLabel}
                      aria-selected={isSelected}
                      onFocus={() => setActive(index)}
                      onPointerEnter={() => setActive(index)}
                      onClick={() => pick(null)}
                    >
                      <span className="sp-idselect-option-name">{resolvedEmptyLabel}</span>
                      <span className="paper-select-check" aria-hidden="true" />
                    </div>
                  );
                }

                const isSelected = entry.id === value;
                const isActive = index === activeIndex;
                const summary = formatIdentitySummary(entry);
                const seenPills = new Set<string>();
                const tagPills: string[] = [];
                for (const raw of resolveIdentityUserTags(entry)) {
                  const clean = raw.trim();
                  if (clean && !seenPills.has(clean)) {
                    seenPills.add(clean);
                    tagPills.push(clean);
                  }
                }
                const shown = tagPills.slice(0, MAX_VISIBLE_PILLS);
                const overflow = tagPills.length - shown.length;
                const desc = entry.description?.trim() ?? "";
                const showQuota = Boolean(entry.quotaState || entry.quotaText || entry.quota);
                const baseQuotaTooltip = showQuota
                  ? resolveIdentityQuotaTooltip(entry.quotaState, entry.quotaText)
                  : "";
                const fullQuotaTip = entry.quota
                  ? buildQuotaTooltipWindows(entry.quota, entry.quotaFullSnapshot ?? null)
                  : { rows: [], expanded: false };
                const quotaTooltip = fullQuotaTip.expanded
                  ? formatQuotaTooltipWindowsText(fullQuotaTip.rows)
                  : baseQuotaTooltip;
                const fullTitle = [entry.name, summary || entry.id, desc, quotaTooltip]
                  .filter(Boolean)
                  .join(" · ");
                const optionAriaLabel = [entry.name, summary || entry.id, quotaTooltip]
                  .filter(Boolean)
                  .join(" · ");

                return (
                  <div
                    key={entry.id}
                    id={`${baseId}-opt-${index}`}
                    role="option"
                    tabIndex={-1}
                    title={fullTitle}
                    className={`sp-idselect-option${isActive ? " is-active" : ""}`}
                    aria-label={optionAriaLabel}
                    aria-selected={isSelected}
                    aria-disabled={entry.disabled || undefined}
                    onFocus={() => setActive(index)}
                    onPointerEnter={() => setActive(index)}
                    onClick={() => pick(entry)}
                  >
                    <AvatarBadge src={entry.avatar} name={entry.name} size="m" />
                    <div className="sp-idselect-option-body">
                      <div className="sp-idselect-option-top">
                        <span className="sp-idselect-option-name">{entry.name}</span>
                        {entry.isNativeDefault && (
                          <span className="sp-idselect-badge">
                            {tr("shared.identity.supplyNativeShort", "原生")}
                          </span>
                        )}
                        {entry.hasIssue && (
                          <span className="sp-idselect-badge sp-idselect-badge--warn">
                            {tr("shared.identity.filterHasIssues", "需处理")}
                          </span>
                        )}
                        {showQuota && (
                          <PaperTooltip label={quotaTooltip} className="sp-idselect-quota-tip">
                            <span
                              className={`sp-idselect-quota${entry.quotaState ? ` is-${entry.quotaState}` : ""}`}
                              role="img"
                              aria-label={quotaTooltip}
                              title=""
                              data-quota-state={entry.quotaState ?? "unknown"}
                            >
                              {entry.quotaState === "low" ? (
                                QUOTA_LOW_ICON
                              ) : entry.quotaState === "exhausted" ? (
                                QUOTA_EXHAUSTED_ICON
                              ) : (
                                <span className="sp-idselect-quota-dot" aria-hidden="true" />
                              )}
                            </span>
                          </PaperTooltip>
                        )}
                      </div>
                      {summary && <div className="sp-idselect-option-meta">{summary}</div>}
                      {isActive && (desc || shown.length > 0) && (
                        <div className="sp-idselect-option-extra">
                          {desc && <span className="sp-idselect-option-desc">{desc}</span>}
                          {shown.map((text) => (
                            <span key={text} className="sp-idselect-pill sp-idselect-pill--user">
                              {text}
                            </span>
                          ))}
                          {overflow > 0 && <span className="sp-idselect-pill sp-idselect-pill--more">+{overflow}</span>}
                        </div>
                      )}
                    </div>
                    <span className="paper-select-check" aria-hidden="true" />
                  </div>
                );
              })
            )}
              </>
            )}
          </div>
          {footerAction && (
            <div className="sp-idselect-footer">
              <button
                type="button"
                className="sp-idselect-footer-btn"
                onClick={() => {
                  close(false);
                  footerAction.onClick();
                }}
              >
                {footerAction.label}
              </button>
            </div>
          )}
        </div>
        </PopoverPortal>
      )}
    </div>
  );
}
