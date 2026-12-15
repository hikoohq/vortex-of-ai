import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { HarnessesListModelsResult } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { cmodelTr } from "./cascading-model-messages.js";
import { useUiLocale } from "./bridge.js";
import { Field, Select, type SelectOptionItem } from "./inputs.js";
import {
  filterCascadingModels,
  partitionCascadingModels,
  resolveCascadingEnterAction,
  toCascadingModelOptions,
  type CascadingModelOption,
  type NormalizedCascadingModelOption,
} from "./cascading-model-model.js";
import {
  resolveReasoningEffortOptions,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
} from "./model-effort-model.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export type {
  CascadingEnterAction,
  CascadingModelGroup,
  CascadingModelOption,
  CascadingModelPartition,
  NormalizedCascadingModelOption,
} from "./cascading-model-model.js";
export {
  filterCascadingModels,
  inferModelGroup,
  normalizeCascadingModelOptions,
  partitionCascadingModels,
  resolveCascadingEnterAction,
  resolveDerivedInheritedBaseDefaults,
  toCascadingModelOptions,
} from "./cascading-model-model.js";
export { cmodelTr } from "./cascading-model-messages.js";

export interface CascadingModelSelectProps {
  id?: string;
  name?: string;
  value: string;
  options: readonly CascadingModelOption[];
  onChange: (value: string) => void;
  /** Fired when user selects an option, clicks custom apply, clears, or presses Enter. */
  onCommit?: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  maxLength?: number;
  disabled?: boolean;
  readOnly?: boolean;
  /** Allow typing and committing arbitrary custom model IDs not present in `options`. Default true. */
  allowCustom?: boolean;
  /** Show an inline clear button when a value is present. Default false. */
  clearable?: boolean;
  loading?: boolean;
  emptyHint?: string;
  size?: "default" | "small";
  mono?: boolean;
  align?: "start" | "end";
  className?: string;
  inputClassName?: string;
}

/**
 * Shared cascading model selector:
 * - Two-column provider/family → model browse view when 2+ groups exist (degrades to
 *   horizontal group chips + list on <= 520px mobile viewports).
 * - Automatically degrades to a crisp single-column list for single-group catalogs.
 * - Immediately switches to flat fuzzy search across all groups while typing.
 * - Supports custom manual model ID entry and full keyboard accessibility.
 */
export function CascadingModelSelect({
  id,
  name,
  value,
  options,
  onChange,
  onCommit,
  placeholder,
  ariaLabel,
  ariaInvalid = false,
  maxLength,
  disabled = false,
  readOnly = false,
  allowCustom = true,
  clearable = false,
  loading = false,
  emptyHint,
  size = "default",
  mono = true,
  align = "start",
  className = "",
  inputClassName = "",
}: CascadingModelSelectProps) {
  const locale = useUiLocale();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [typedSinceOpen, setTypedSinceOpen] = useState(false);
  const [activeGroupId, setActiveGroupId] = useState<string>("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const suppressFocusOpenRef = useRef(false);

  const partition = useMemo(() => {
    void locale;
    return partitionCascadingModels(options);
  }, [options, locale]);

  const trimmedValue = value.trim();
  const isSearchMode = typedSinceOpen && trimmedValue.length > 0;

  const matchedGroupForValue = useMemo(() => {
    if (!trimmedValue) return "";
    const hit = partition.flat.find((opt) => opt.id === trimmedValue);
    return hit ? hit.resolvedGroup.toLowerCase() : "";
  }, [partition.flat, trimmedValue]);

  const resolvedGroupId = useMemo(() => {
    if (partition.groups.length === 0) return "";
    if (activeGroupId && partition.groups.some((g) => g.id === activeGroupId)) {
      return activeGroupId;
    }
    if (matchedGroupForValue && partition.groups.some((g) => g.id === matchedGroupForValue)) {
      return matchedGroupForValue;
    }
    return partition.groups[0]!.id;
  }, [partition.groups, activeGroupId, matchedGroupForValue]);

  const activeGroup = useMemo(
    () => partition.groups.find((g) => g.id === resolvedGroupId) ?? partition.groups[0] ?? null,
    [partition.groups, resolvedGroupId],
  );

  const searchMatches = useMemo(
    () => (isSearchMode ? filterCascadingModels(partition.flat, trimmedValue) : []),
    [isSearchMode, partition.flat, trimmedValue],
  );

  const visibleItems: NormalizedCascadingModelOption[] = useMemo(() => {
    if (isSearchMode) return searchMatches;
    if (partition.singleColumn) return partition.flat;
    return activeGroup?.items ?? [];
  }, [isSearchMode, searchMatches, partition.singleColumn, partition.flat, activeGroup]);

  const exactMatchExists = useMemo(
    () => Boolean(trimmedValue && partition.flat.some((opt) => opt.id === trimmedValue)),
    [trimmedValue, partition.flat],
  );

  const showCustomAction = allowCustom && isSearchMode && trimmedValue.length > 0 && !exactMatchExists;
  const isTwoColumn = !isSearchMode && !partition.singleColumn && partition.groups.length >= 2;

  const canShowPopover =
    !disabled &&
    !readOnly &&
    (partition.flat.length > 0 || showCustomAction || loading);
  const showMenu = open && canShowPopover;

  useEffect(() => {
    if (disabled || readOnly) {
      setOpen(false);
      setTypedSinceOpen(false);
      setActiveIndex(-1);
    }
  }, [disabled, readOnly]);

  const restoreInputFocus = () => {
    const input = anchorRef.current;
    if (!input) return;
    if (typeof document !== "undefined" && document.activeElement !== input) {
      suppressFocusOpenRef.current = true;
      try {
        input.focus();
      } finally {
        suppressFocusOpenRef.current = false;
      }
      return;
    }
    input.focus();
  };

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setTypedSinceOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) restoreInputFocus();
  };

  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLInputElement, HTMLDivElement>(
    showMenu,
    close,
    {
      align,
      matchWidth: true,
      minWidth: isTwoColumn ? 420 : 240,
    },
  );

  const clampedActiveIndex = visibleItems.length ? Math.min(activeIndex, visibleItems.length - 1) : -1;

  useEffect(() => {
    if (showMenu) place();
  }, [showMenu, isTwoColumn, isSearchMode, visibleItems.length, resolvedGroupId, place]);

  useEffect(() => {
    if (!showMenu || clampedActiveIndex < 0) return;
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-cmodel-idx="${clampedActiveIndex}"]`,
    );
    node?.scrollIntoView?.({ block: "nearest" });
  }, [showMenu, clampedActiveIndex]);

  const moveSelection = (from: number, step: number): number => {
    if (!visibleItems.length) return -1;
    let next = from < 0 ? (step > 0 ? -1 : visibleItems.length) : from;
    for (let i = 0; i < visibleItems.length; i += 1) {
      next = (next + step + visibleItems.length) % visibleItems.length;
      if (!visibleItems[next]!.disabled) return next;
    }
    return from;
  };

  const stepGroup = (delta: number) => {
    if (!isTwoColumn || partition.groups.length < 2) return;
    const idx = partition.groups.findIndex((g) => g.id === resolvedGroupId);
    const nextIdx = (Math.max(0, idx) + delta + partition.groups.length) % partition.groups.length;
    setActiveGroupId(partition.groups[nextIdx]!.id);
    setActiveIndex(0);
  };

  const commitValue = (nextVal: string) => {
    onChange(nextVal);
    onCommit?.(nextVal);
    setOpen(false);
    setTypedSinceOpen(false);
    setActiveIndex(-1);
    restoreInputFocus();
  };

  const selectOption = (opt: NormalizedCascadingModelOption | undefined) => {
    if (!opt || opt.disabled) return;
    commitValue(opt.id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (showMenu) {
        event.preventDefault();
        close(true);
      } else if (open) {
        setOpen(false);
        setTypedSinceOpen(false);
        setActiveIndex(-1);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      if (!visibleItems.length) {
        if (!open && canShowPopover) setOpen(true);
        return;
      }
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(moveSelection(-1, 1));
      } else {
        setActiveIndex((idx) => moveSelection(idx, 1));
      }
      return;
    }
    if (event.key === "ArrowUp") {
      if (!visibleItems.length) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(moveSelection(-1, -1));
      } else {
        setActiveIndex((idx) => moveSelection(idx, -1));
      }
      return;
    }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && showMenu && isTwoColumn && !typedSinceOpen) {
      const input = anchorRef.current;
      const caretAtEdge =
        !input ||
        (event.target !== input) ||
        (input.selectionStart === input.selectionEnd &&
          ((event.key === "ArrowLeft" && input.selectionStart === 0) ||
            (event.key === "ArrowRight" && input.selectionEnd === input.value.length)));
      if (caretAtEdge) {
        event.preventDefault();
        stepGroup(event.key === "ArrowRight" ? 1 : -1);
      }
      return;
    }
    if (event.key === "Enter") {
      const action = resolveCascadingEnterAction({
        isComposing: Boolean(event.nativeEvent.isComposing || event.keyCode === 229),
        showMenu,
        activeIndex: clampedActiveIndex,
        visibleCount: visibleItems.length,
        allowCustom,
        trimmedValue,
        hasOnCommit: Boolean(onCommit),
      });
      if (action.kind === "select") {
        event.preventDefault();
        selectOption(visibleItems[action.index]);
      } else if (action.kind === "commit-custom") {
        event.preventDefault();
        commitValue(action.value);
      } else if (action.kind === "close") {
        event.preventDefault();
        setOpen(false);
        setTypedSinceOpen(false);
        setActiveIndex(-1);
      }
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      setTypedSinceOpen(false);
      setActiveIndex(-1);
    }
  };

  const hasClear = clearable && Boolean(trimmedValue) && !disabled && !readOnly;
  const hasToggle = !disabled && !readOnly && (partition.flat.length > 0 || loading);
  const inputClasses = [
    "sp-input",
    "sp-cmodel-input",
    size === "small" ? "sp-cmodel-input--small" : "",
    mono ? "sp-input--mono" : "",
    hasClear && hasToggle ? "has-both-actions" : hasClear || hasToggle ? "has-end-action" : "",
    inputClassName,
  ]
    .filter(Boolean)
    .join(" ");

  const defaultBadgeText = cmodelTr("shared.cmodel.defaultBadge", "默认");
  const recommendedBadgeText = cmodelTr("shared.cmodel.recommendedBadge", "推荐");

  return (
    <div
      className={`sp-cmodel${size === "small" ? " sp-cmodel--small" : ""}${className ? ` ${className}` : ""}`}
      data-cmodel-open={showMenu ? "true" : "false"}
    >
      <input
        ref={anchorRef}
        id={id}
        name={name}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showMenu}
        aria-controls={showMenu ? `${baseId}-list` : undefined}
        aria-activedescendant={
          showMenu && clampedActiveIndex >= 0 ? `${baseId}-opt-${clampedActiveIndex}` : undefined
        }
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid || undefined}
        className={inputClasses}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        readOnly={readOnly}
        autoComplete="off"
        spellCheck={false}
        onFocus={() => {
          setTypedSinceOpen(false);
          if (suppressFocusOpenRef.current) {
            suppressFocusOpenRef.current = false;
            return;
          }
          if (canShowPopover) {
            if (matchedGroupForValue) setActiveGroupId(matchedGroupForValue);
            setOpen(true);
          }
        }}
        onClick={() => {
          if (canShowPopover && !open) {
            setTypedSinceOpen(false);
            if (matchedGroupForValue) setActiveGroupId(matchedGroupForValue);
            setOpen(true);
          }
        }}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && (anchorRef.current?.contains(next) || popoverRef.current?.contains(next))) return;
          if (!showMenu || next !== null) {
            setOpen(false);
            setTypedSinceOpen(false);
            setActiveIndex(-1);
          }
        }}
        onChange={(event) => {
          onChange(event.target.value);
          if (!disabled && !readOnly) {
            setTypedSinceOpen(true);
            setOpen(true);
            setActiveIndex(-1);
          }
        }}
        onKeyDown={onKeyDown}
      />

      {(hasClear || hasToggle) && (
        <span className="sp-cmodel-end-actions">
          {hasClear && (
            <button
              type="button"
              className="sp-cmodel-icon-btn"
              aria-label={cmodelTr("shared.cmodel.clear", "清空")}
              title={cmodelTr("shared.cmodel.clear", "清空")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => commitValue("")}
            >
              <svg viewBox="0 0 12 12" aria-hidden="true">
                <path d="M3 3l6 6M9 3L3 9" vectorEffect="non-scaling-stroke" />
              </svg>
            </button>
          )}
          {hasToggle && (
            <button
              type="button"
              className={`sp-cmodel-icon-btn sp-cmodel-chevron-btn${showMenu ? " is-open" : ""}`}
              tabIndex={-1}
              aria-label={cmodelTr("shared.cmodel.toggle", "展开模型列表")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (open) {
                  close(true);
                } else {
                  setTypedSinceOpen(false);
                  if (matchedGroupForValue) setActiveGroupId(matchedGroupForValue);
                  setOpen(true);
                  anchorRef.current?.focus();
                }
              }}
            >
              <svg viewBox="0 0 12 12" aria-hidden="true">
                <path d="M2.5 4.5L6 8l3.5-3.5" vectorEffect="non-scaling-stroke" />
              </svg>
            </button>
          )}
        </span>
      )}

      {showMenu && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className={`paper-popover sp-cmodel-popover${isTwoColumn ? " is-cascading" : " is-single"}${isSearchMode ? " is-searching" : ""}`}
            data-cmodel-mode={isSearchMode ? "search" : isTwoColumn ? "cascade" : "single"}
            onKeyDown={onKeyDown}
          >
            {isSearchMode && (
              <div className="sp-cmodel-search-head">
                <span className="sp-cmodel-search-title">
                  {cmodelTr("shared.cmodel.searchResults", "匹配结果（{count}）", {
                    count: visibleItems.length,
                  })}
                </span>
              </div>
            )}

            <div className="sp-cmodel-body">
              {isTwoColumn && (
                <div
                  className="sp-cmodel-groups"
                  role="tablist"
                  aria-label={cmodelTr("shared.cmodel.groupsAria", "供应商与模型家族")}
                >
                  {partition.groups.map((group) => {
                    const isActive = group.id === activeGroup?.id;
                    const hasSelectedItem = group.items.some((opt) => opt.id === trimmedValue);
                    return (
                      <button
                        key={group.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className={`sp-cmodel-group-btn${isActive ? " is-active" : ""}${hasSelectedItem ? " has-selected" : ""}`}
                        data-cmodel-group={group.label}
                        title={group.label}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          setActiveGroupId(group.id);
                          setActiveIndex(-1);
                        }}
                      >
                        <span className="sp-cmodel-group-name">{group.label}</span>
                        <span className="sp-cmodel-group-count">{group.items.length}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div
                ref={listRef}
                id={`${baseId}-list`}
                className="sp-cmodel-list"
                role="listbox"
                aria-label={ariaLabel ?? cmodelTr("shared.cmodel.modelsAria", "模型列表")}
              >
                {loading && visibleItems.length === 0 ? (
                  <div className="sp-cmodel-empty">
                    {cmodelTr("shared.cmodel.probing", "正在探测模型候选…")}
                  </div>
                ) : visibleItems.length === 0 ? (
                  <div className="sp-cmodel-empty">
                    {isSearchMode
                      ? cmodelTr("shared.cmodel.noMatches", "未找到匹配的预设模型")
                      : (emptyHint ?? cmodelTr("shared.cmodel.empty", "暂无预设模型，可直接手动输入模型 ID"))}
                  </div>
                ) : (
                  visibleItems.map((opt, index) => {
                    const selected = opt.id === trimmedValue;
                    const highlighted = index === clampedActiveIndex;
                    const showLabel = Boolean(opt.label && opt.label !== opt.id);
                    const metaParts = [
                      opt.description ?? "",
                      isSearchMode && partition.groups.length > 1 ? opt.resolvedGroup : "",
                    ].filter(Boolean);
                    return (
                      <div
                        key={opt.id}
                        id={`${baseId}-opt-${index}`}
                        role="option"
                        aria-selected={selected}
                        aria-disabled={opt.disabled || undefined}
                        data-cmodel-idx={index}
                        data-cmodel-id={opt.id}
                        className={`sp-cmodel-option${selected ? " is-selected" : ""}${highlighted ? " is-active" : ""}${opt.disabled ? " is-disabled" : ""}`}
                        title={showLabel ? `${opt.label} (${opt.id})` : opt.id}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => {
                          if (!opt.disabled) setActiveIndex(index);
                        }}
                        onClick={() => selectOption(opt)}
                      >
                        <div className="sp-cmodel-option-main">
                          <span className="sp-cmodel-option-id sp-mono">
                            {showLabel ? opt.label : opt.id}
                          </span>
                          {(showLabel || metaParts.length > 0) && (
                            <span className="sp-cmodel-option-sub">
                              {showLabel && <span className="sp-mono">{opt.id}</span>}
                              {showLabel && metaParts.length > 0 && <span aria-hidden="true">·</span>}
                              {metaParts.length > 0 && <span>{metaParts.join(" · ")}</span>}
                            </span>
                          )}
                        </div>
                        <div className="sp-cmodel-option-badges">
                          {opt.contextBadge && (
                            <span className="sp-cmodel-pill sp-mono">{opt.contextBadge}</span>
                          )}
                          {opt.isDefault && (
                            <span className="sp-cmodel-pill is-default">{defaultBadgeText}</span>
                          )}
                          {!opt.isDefault && opt.recommended && (
                            <span className="sp-cmodel-pill is-recommended">{recommendedBadgeText}</span>
                          )}
                          {selected && (
                            <span className="sp-cmodel-check" aria-hidden="true">
                              <svg viewBox="0 0 12 12">
                                <path d="M2.2 6.3L4.8 9l5-5.8" vectorEffect="non-scaling-stroke" />
                              </svg>
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}

                {showCustomAction && (
                  <button
                    type="button"
                    className="sp-cmodel-custom-row"
                    data-cmodel-custom="true"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => commitValue(trimmedValue)}
                  >
                    <span className="sp-cmodel-custom-label">
                      {cmodelTr("shared.cmodel.useCustom", "使用自定义模型 ID：")}
                      <code className="sp-mono">{trimmedValue}</code>
                    </span>
                    <span className="sp-cmodel-custom-hint">
                      {cmodelTr("shared.cmodel.customHint", "回车直接应用自定义 ID")}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}

export interface ModelEffortCascaderProps {
  idPrefix?: string;
  /** Model selection */
  modelLabel?: string;
  modelValue: string;
  onModelChange: (value: string) => void;
  modelPlaceholder?: string;
  modelHint?: string;
  /** Effort selection */
  effortLabel?: string;
  effortValue: string;
  onEffortChange: (value: string) => void;
  effortInheritLabel?: string;
  /** Candidate data & capability matrix */
  candidates: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  defaultModelHint?: string;
  /** Effective model used to compute reasoning effort support when `modelValue` is blank. */
  effectiveModel?: string;
  loading?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  clearable?: boolean;
  size?: "default" | "small";
  className?: string;
}

/**
 * Unified `Model → Reasoning Effort` cascading form control for base Harness
 * defaults, derived identities, and Path of AI editor forms.
 */
export function ModelEffortCascader({
  idPrefix,
  modelLabel,
  modelValue,
  onModelChange,
  modelPlaceholder,
  modelHint,
  effortLabel,
  effortValue,
  onEffortChange,
  effortInheritLabel,
  candidates,
  discovered,
  capabilities,
  defaultModelHint,
  effectiveModel,
  loading = false,
  disabled = false,
  readOnly = false,
  clearable = true,
  size = "default",
  className = "",
}: ModelEffortCascaderProps) {
  useUiLocale();
  const autoId = useId();
  const prefix = idPrefix ?? autoId;

  const modelUnsupported = capabilities?.modelOverride === false;
  const resolvedModelOptions = useMemo(
    () => (modelUnsupported ? [] : toCascadingModelOptions(candidates, defaultModelHint)),
    [modelUnsupported, candidates, defaultModelHint],
  );

  const modelForEffort = (effectiveModel ?? modelValue).trim() || defaultModelHint?.trim() || "";
  const effortState = useMemo(
    () =>
      resolveReasoningEffortOptions({
        model: modelForEffort,
        candidates,
        discovered,
        capabilities,
        currentValue: effortValue,
      }),
    [modelForEffort, candidates, discovered, capabilities, effortValue],
  );

  const resolvedEffortOptions = useMemo<SelectOptionItem[]>(() => {
    if (!effortInheritLabel) return effortState.options;
    return effortState.options.map((opt) =>
      opt.value === "" ? { ...opt, label: effortInheritLabel } : opt,
    );
  }, [effortState.options, effortInheritLabel]);

  const resolvedModelLabel = modelLabel ?? tr("shared.identity.fieldModel", "模型覆写（可选）");
  const resolvedEffortLabel = effortLabel ?? tr("shared.identity.fieldEffort", "思考强度覆写（可选）");
  const resolvedModelPlaceholder = modelUnsupported
    ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
    : modelPlaceholder || defaultModelHint || tr("shared.identity.inheritPlaceholder", "留空继承基类默认");
  const resolvedEffortPlaceholder =
    effortState.mode === "unsupported" && !effortValue.trim()
      ? tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写")
      : (effortInheritLabel ?? tr("shared.identity.effortInherit", "留空继承默认"));

  const computedModelHint =
    modelHint ??
    (modelUnsupported
      ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
      : loading && resolvedModelOptions.length === 0
        ? cmodelTr("shared.cmodel.probing", "正在探测模型候选…")
        : undefined);

  const effortHint = effortState.unsupportedCurrent
    ? tr("shared.identity.effortOutOfRange", "当前值「{value}」不在支持档位内，可改选或留空继承。", {
        value: effortValue.trim(),
      })
    : effortState.mode === "unsupported"
      ? tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写")
      : undefined;

  const showFormEffort = effortState.mode === "select" || Boolean(effortValue.trim());

  return (
    <div
      className={`sp-me-cascader sp-me-cascader--form${showFormEffort ? "" : " no-effort"}${className ? ` ${className}` : ""}`}
      data-me-cascader="form"
    >
      <Field label={resolvedModelLabel} htmlFor={`${prefix}-model`} hint={computedModelHint}>
        <CascadingModelSelect
          id={`${prefix}-model`}
          name="model"
          size={size}
          mono
          value={modelValue}
          options={resolvedModelOptions}
          onChange={onModelChange}
          placeholder={resolvedModelPlaceholder}
          ariaLabel={resolvedModelLabel}
          disabled={disabled || modelUnsupported}
          readOnly={readOnly}
          clearable={clearable && !modelUnsupported}
          loading={loading}
        />
      </Field>

      {showFormEffort && (
        <Field label={resolvedEffortLabel} htmlFor={`${prefix}-effort`} hint={effortHint}>
          {effortState.mode === "freeform" ? (
            <input
              id={`${prefix}-effort`}
              name="reasoningEffort"
              className="sp-input"
              value={effortValue}
              placeholder={resolvedEffortPlaceholder}
              aria-label={resolvedEffortLabel}
              disabled={disabled}
              readOnly={readOnly}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onEffortChange(event.target.value)}
            />
          ) : (
            <Select
              id={`${prefix}-effort`}
              size={size}
              ariaLabel={resolvedEffortLabel}
              options={resolvedEffortOptions}
              value={effortValue}
              placeholder={resolvedEffortPlaceholder}
              disabled={disabled || readOnly || effortState.disabled}
              onChange={onEffortChange}
            />
          )}
        </Field>
      )}
    </div>
  );
}
