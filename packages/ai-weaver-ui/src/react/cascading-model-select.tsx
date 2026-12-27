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
  buildNavigableCascadingSlots,
  filterCascadingModels,
  partitionCascadingModels,
  resolveCascadingTarget,
  resolveCascadingViewMode,
  stepCascadingListSlot,
  toCascadingModelOptions,
  type CascadingListSlot,
  type CascadingModelGrouping,
  type CascadingModelOption,
  type NormalizedCascadingModelOption,
  type ResolvedCascadingTarget,
} from "./cascading-model-model.js";
import {
  resolveOptionReasoningEfforts,
  resolveReasoningEffortOptions,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
} from "./model-effort-model.js";
import { DIALOG_FOCUSABLE_SELECTOR } from "./dialog-stack.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export type {
  CascadingModelGroup,
  CascadingModelGrouping,
  CascadingModelOption,
  CascadingModelPartition,
  CascadingViewMode,
  NormalizedCascadingModelOption,
} from "./cascading-model-model.js";
export {
  filterCascadingModels,
  normalizeCascadingModelOptions,
  partitionCascadingModels,
  resolveCascadingViewMode,
  resolveDerivedInheritedBaseDefaults,
  toCascadingModelOptions,
} from "./cascading-model-model.js";
export { cmodelTr } from "./cascading-model-messages.js";

export interface ModelEffortSelectionMeta {
  /**
   * "explicit": user explicitly chose an effort option (including "Follow default" or clearing effort);
   *             consumers must honor an empty effort verbatim without migrating/clamping prior effort.
   * "auto":     user switched model directly without picking an effort option;
   *             consumers may migrate/clamp the previous effort to fit the new model.
   */
  readonly effortSource?: "explicit" | "auto";
}

function moveFocusRelativeToAnchor(
  anchor: HTMLElement | null,
  boundary: HTMLElement | null,
  reverse: boolean,
): boolean {
  if (!anchor) return false;
  const dialog =
    typeof anchor.closest === "function"
      ? anchor.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]')
      : null;
  const doc = anchor.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const scope = dialog ?? doc?.body ?? doc?.documentElement ?? null;
  if (!scope) {
    anchor.focus({ preventScroll: true });
    return true;
  }
  const focusables = Array.from(scope.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute("disabled") || el.tabIndex < 0) return false;
    if (el !== anchor && boundary?.contains(el)) return false;
    if (typeof el.closest === "function" && el.closest("[inert], [hidden], .paper-popover, .sp-menu-list")) {
      return false;
    }
    return true;
  });
  const idx = focusables.indexOf(anchor);
  if (idx >= 0 && focusables.length > 0) {
    const nextIdx = dialog
      ? (idx + (reverse ? -1 : 1) + focusables.length) % focusables.length
      : idx + (reverse ? -1 : 1);
    const target = focusables[nextIdx];
    if (target) {
      target.focus({ preventScroll: true });
      return true;
    }
  }
  anchor.focus({ preventScroll: true });
  return true;
}

export interface CascadingModelSelectProps {
  id?: string;
  name?: string;
  value: string;
  options: readonly CascadingModelOption[];
  /** Explicit catalog grouping declared by adapter/gateway. Defaults to "none" (zero prefix guessing). */
  grouping?: CascadingModelGrouping;
  onChange: (value: string) => void;
  /** Fired when user selects an option, applies custom ID, clears, or presses Enter. */
  onCommit?: (value: string) => void;
  /** Plan A unified reasoning effort value (optional). */
  effortValue?: string;
  /** Plan A reasoning effort change callback (optional; enables effort cascade unless explicitly disabled). */
  onEffortChange?: (effort: string) => void;
  /** Atomic callback fired when user selects (model, effort) in one step. */
  onSelectPair?: (model: string, effort: string, meta?: ModelEffortSelectionMeta) => void;
  /** Explicitly opt into/out of Plan A effort cascade. Defaults to true when onEffortChange or onSelectPair is passed. */
  enableEffortCascade?: boolean;
  /** Label for blank / default effort choice inside the effort pane. */
  effortInheritLabel?: string;
  /** Optional catalog result used when an option leaves reasoningEfforts undefined. */
  discovered?: HarnessesListModelsResult | null;
  /** Optional adapter capabilities used as final fallback when neither model nor catalog declares reasoningEfforts. */
  capabilities?: ModelEffortCapabilities | null;
  /** Effective model hint when value is blank (highlights inherited default row & resolves effort fallback). */
  defaultModelHint?: string;
  placeholder?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  maxLength?: number;
  disabled?: boolean;
  readOnly?: boolean;
  /** Allow typing and applying arbitrary custom model IDs not present in `options`. Default true. */
  allowCustom?: boolean;
  /** Show an inline clear button when a value (or effort) is present. Default false. */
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
 * Shared Plan A cascading model selector driven strictly by declared catalog metadata:
 * - Mode 1 ("model-effort"): Model list → per-model real reasoning effort cascade in one step.
 * - Mode 2 ("provider-model"): Real multi-provider rail (only when grouping === "provider" and >= 2 real providers) → models.
 * - Mode 3 ("single"): Clean single-column list with embedded search and custom model ID entry.
 */
export function CascadingModelSelect({
  id,
  name,
  value,
  options,
  grouping = "none",
  onChange,
  onCommit,
  effortValue = "",
  onEffortChange,
  onSelectPair,
  enableEffortCascade,
  effortInheritLabel,
  discovered,
  capabilities,
  defaultModelHint,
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
  const [searchQuery, setSearchQuery] = useState("");
  const [activeGroupId, setActiveGroupId] = useState<string>("");
  const [activeSlot, setActiveSlot] = useState<CascadingListSlot | null>(null);
  const [highlightedModelId, setHighlightedModelId] = useState<string>("");
  const [activeEffortIdx, setActiveEffortIdx] = useState(-1);
  const [activeInlineEffortIdx, setActiveInlineEffortIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const groupsRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const effortsRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const effortEnabled = enableEffortCascade ?? Boolean(onEffortChange || onSelectPair);

  const partition = useMemo(() => {
    void locale;
    return partitionCascadingModels(options, grouping);
  }, [options, grouping, locale]);

  const viewMode = useMemo(
    () =>
      resolveCascadingViewMode({
        partition,
        effortEnabled,
        discovered,
        capabilities,
        effortValue,
      }),
    [partition, effortEnabled, discovered, capabilities, effortValue],
  );

  const trimmedValue = value.trim();
  const trimmedEffort = effortValue.trim();
  const trimmedQuery = searchQuery.trim();
  const isSearchMode = trimmedQuery.length > 0;

  const selectedOption = useMemo(
    () => (trimmedValue ? partition.flat.find((opt) => opt.id === trimmedValue) : undefined),
    [partition.flat, trimmedValue],
  );

  const matchedGroupForValue = useMemo(() => {
    if (!trimmedValue || !partition.providerGrouped) return "";
    const hit = partition.flat.find((opt) => opt.id === trimmedValue);
    if (!hit) return "";
    const key = (hit.resolvedGroup ?? "").toLowerCase();
    return partition.groups.find((g) => g.id === key || g.items.some((i) => i.id === trimmedValue))?.id ?? "";
  }, [partition, trimmedValue]);

  const resolvedGroupId = useMemo(() => {
    if (!partition.providerGrouped || partition.groups.length === 0) return "";
    if (activeGroupId && partition.groups.some((g) => g.id === activeGroupId)) {
      return activeGroupId;
    }
    if (matchedGroupForValue && partition.groups.some((g) => g.id === matchedGroupForValue)) {
      return matchedGroupForValue;
    }
    return partition.groups[0]!.id;
  }, [partition, activeGroupId, matchedGroupForValue]);

  const activeGroup = useMemo(
    () => partition.groups.find((g) => g.id === resolvedGroupId) ?? partition.groups[0] ?? null,
    [partition.groups, resolvedGroupId],
  );

  const searchMatches = useMemo(
    () => (isSearchMode ? filterCascadingModels(partition.flat, trimmedQuery) : []),
    [isSearchMode, partition.flat, trimmedQuery],
  );

  const visibleItems: NormalizedCascadingModelOption[] = useMemo(() => {
    if (isSearchMode) return searchMatches;
    if (partition.providerGrouped) return activeGroup?.items ?? [];
    return partition.flat;
  }, [isSearchMode, searchMatches, partition.providerGrouped, partition.flat, activeGroup]);

  const exactMatchExists = useMemo(
    () => Boolean(trimmedQuery && partition.flat.some((opt) => opt.id === trimmedQuery)),
    [trimmedQuery, partition.flat],
  );

  const showCustomAction = allowCustom && isSearchMode && trimmedQuery.length > 0 && !exactMatchExists;
  const isProviderCascade = viewMode === "provider-model" && !isSearchMode && partition.groups.length >= 2;
  const isEffortCascade = viewMode === "model-effort";
  const isTwoColumn = isProviderCascade || isEffortCascade;
  const clampedActiveIndex =
    activeSlot?.kind === "option" && visibleItems.length > 0 && activeSlot.index >= 0
      ? Math.min(activeSlot.index, visibleItems.length - 1)
      : -1;

  const resolvedTarget = useMemo<ResolvedCascadingTarget | null>(
    () =>
      resolveCascadingTarget({
        activeSlot,
        visibleItems,
        isSearchMode,
        trimmedQuery,
        showCustomAction,
        highlightedModelId,
        trimmedValue,
        defaultModelHint,
        flatCount: partition.flat.length,
        isEffortCascade,
      }),
    [
      activeSlot,
      visibleItems,
      isSearchMode,
      trimmedQuery,
      showCustomAction,
      highlightedModelId,
      trimmedValue,
      defaultModelHint,
      partition.flat.length,
      isEffortCascade,
    ],
  );

  const highlightedOption = resolvedTarget?.kind === "option" ? resolvedTarget.option : undefined;
  const resolvedTargetModelId =
    resolvedTarget?.kind === "option"
      ? resolvedTarget.option.id
      : resolvedTarget
        ? resolvedTarget.id
        : null;

  const highlightedEffortState = useMemo(() => {
    if (!resolvedTarget) return null;
    return resolveOptionReasoningEfforts({
      option: resolvedTarget.kind === "option" ? resolvedTarget.option : null,
      discovered,
      capabilities,
    });
  }, [resolvedTarget, discovered, capabilities]);

  const currentEffortCheck = useMemo(() => {
    if (!effortEnabled || !trimmedEffort) return { unsupported: false };
    const effectiveId = trimmedValue || defaultModelHint?.trim() || "";
    const matched = effectiveId ? partition.flat.find((opt) => opt.id === effectiveId) : undefined;
    const state = resolveOptionReasoningEfforts({
      option: matched ?? null,
      discovered,
      capabilities,
    });
    const unsupported =
      state.mode === "unsupported" ||
      (state.mode === "select" && !state.supported.includes(trimmedEffort));
    return { unsupported };
  }, [effortEnabled, trimmedEffort, trimmedValue, defaultModelHint, partition.flat, discovered, capabilities]);

  const canShowPopover =
    !disabled &&
    !readOnly &&
    (partition.flat.length > 0 || allowCustom || loading || isEffortCascade);
  const showMenu = open && canShowPopover;

  useEffect(() => {
    if (disabled || readOnly) {
      setOpen(false);
      setSearchQuery("");
      setActiveSlot(null);
      setActiveEffortIdx(-1);
      setActiveInlineEffortIdx(-1);
    }
  }, [disabled, readOnly]);

  const restoreTriggerFocus = () => {
    anchorRef.current?.focus();
  };

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setSearchQuery("");
    setActiveSlot(null);
    setActiveEffortIdx(-1);
    setActiveInlineEffortIdx(-1);
    if (restoreFocus) restoreTriggerFocus();
  };

  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    showMenu,
    close,
    {
      align,
      matchWidth: false,
      minWidth: isTwoColumn ? 440 : 300,
      maxWidth: isTwoColumn ? 520 : 380,
      boundaryRef: rootRef,
    },
  );

  useEffect(() => {
    if (!showMenu) return;
    place();
  }, [showMenu, isTwoColumn, isSearchMode, visibleItems.length, resolvedGroupId, resolvedTargetModelId, place]);

  useEffect(() => {
    if (!showMenu) return;
    const input = searchInputRef.current;
    if (input && typeof document !== "undefined" && document.activeElement !== input) {
      input.focus({ preventScroll: true });
    }
  }, [showMenu]);

  useEffect(() => {
    if (!showMenu || !resolvedTarget) return;
    if (resolvedTarget.kind === "option") {
      const node = listRef.current?.querySelector<HTMLElement>(
        `[data-cmodel-idx="${resolvedTarget.index}"]`,
      );
      node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else if (resolvedTarget.kind === "custom") {
      const node = listRef.current?.querySelector<HTMLElement>('[data-cmodel-custom="true"]');
      node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [showMenu, resolvedTarget]);

  useEffect(() => {
    if (!showMenu || !isEffortCascade || activeEffortIdx < 0) return;
    const node = effortsRef.current?.querySelector<HTMLElement>(
      `[data-cmodel-effort-idx="${activeEffortIdx}"]`,
    );
    node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [showMenu, isEffortCascade, activeEffortIdx]);

  useEffect(() => {
    if (!showMenu || isEffortCascade || activeInlineEffortIdx < 0 || resolvedTarget?.kind !== "option") return;
    const node = listRef.current?.querySelector<HTMLElement>(
      `[data-cmodel-inline-idx="${resolvedTarget.index}-${activeInlineEffortIdx}"]`,
    );
    node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [showMenu, isEffortCascade, activeInlineEffortIdx, resolvedTarget]);

  useEffect(() => {
    if (!showMenu || !isProviderCascade || !resolvedGroupId) return;
    const node = Array.from(groupsRef.current?.querySelectorAll<HTMLElement>("[data-cmodel-group-id]") ?? []).find(
      (el) => el.getAttribute("data-cmodel-group-id") === resolvedGroupId,
    );
    node?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [showMenu, isProviderCascade, resolvedGroupId]);

  const openPopover = () => {
    if (!canShowPopover) return;
    setSearchQuery("");
    setActiveEffortIdx(-1);
    setActiveInlineEffortIdx(-1);
    const nextGroupId = matchedGroupForValue || resolvedGroupId;
    if (matchedGroupForValue) setActiveGroupId(matchedGroupForValue);
    const initialItems = partition.providerGrouped
      ? (partition.groups.find((g) => g.id === nextGroupId)?.items ?? partition.groups[0]?.items ?? [])
      : partition.flat;
    const initialId = trimmedValue || defaultModelHint?.trim() || "";
    let initialIdx = initialId ? initialItems.findIndex((o) => o.id === initialId) : -1;
    if (initialIdx < 0 && initialItems.length > 0) {
      initialIdx = initialItems.findIndex((o) => !o.disabled);
    }
    setHighlightedModelId(initialIdx >= 0 ? initialItems[initialIdx]!.id : initialId);
    setActiveSlot(initialIdx >= 0 ? { kind: "option", index: initialIdx } : null);
    setOpen(true);
  };

  const commitValueOnly = (nextVal: string) => {
    onChange(nextVal);
    onCommit?.(nextVal);
    setOpen(false);
    setSearchQuery("");
    setActiveSlot(null);
    setActiveEffortIdx(-1);
    setActiveInlineEffortIdx(-1);
    restoreTriggerFocus();
  };

  const commitPair = (
    nextModel: string,
    nextEffort: string,
    effortSource: "explicit" | "auto" = "explicit",
  ) => {
    if (onSelectPair) {
      onSelectPair(nextModel, nextEffort, { effortSource });
    } else {
      onChange(nextModel);
      onEffortChange?.(nextEffort);
    }
    onCommit?.(nextModel);
    setOpen(false);
    setSearchQuery("");
    setActiveSlot(null);
    setActiveEffortIdx(-1);
    setActiveInlineEffortIdx(-1);
    restoreTriggerFocus();
  };

  const selectModelRow = (opt: NormalizedCascadingModelOption | undefined, forceDirect = false) => {
    if (!opt || opt.disabled) return;
    if (!effortEnabled) {
      commitValueOnly(opt.id);
      return;
    }
    const rowEfforts = resolveOptionReasoningEfforts({ option: opt, discovered, capabilities });
    if (isEffortCascade && !forceDirect && rowEfforts.mode === "select") {
      const nextIdx = visibleItems.findIndex((item) => item.id === opt.id);
      if (nextIdx >= 0) setActiveSlot({ kind: "option", index: nextIdx });
      setHighlightedModelId(opt.id);
      setActiveEffortIdx(-1);
      return;
    }
    const nextEffort =
      rowEfforts.mode === "unsupported"
        ? ""
        : rowEfforts.mode === "select"
          ? (rowEfforts.supported.includes(trimmedEffort) ? trimmedEffort : "")
          : trimmedEffort;
    commitPair(opt.id, nextEffort, "auto");
  };

  const applyCustomModel = (customId: string) => {
    const clean = customId.trim();
    if (!clean) return;
    if (!effortEnabled) {
      commitValueOnly(clean);
      return;
    }
    const fallbackEfforts = resolveOptionReasoningEfforts({ option: null, discovered, capabilities });
    const nextEffort =
      fallbackEfforts.mode === "unsupported"
        ? ""
        : fallbackEfforts.mode === "select"
          ? (fallbackEfforts.supported.includes(trimmedEffort) ? trimmedEffort : "")
          : trimmedEffort;
    commitPair(clean, nextEffort, "auto");
  };

  const effortChoices = useMemo<Array<{ value: string; label: string; isDefault: boolean }>>(() => {
    if (!highlightedEffortState || highlightedEffortState.mode !== "select") return [];
    const defaultLabel = effortInheritLabel || cmodelTr("shared.cmodel.effortFollowDefault", "跟随默认");
    return [
      { value: "", label: defaultLabel, isDefault: true },
      ...highlightedEffortState.supported.map((level) => ({
        value: level,
        label: level,
        isDefault: false,
      })),
    ];
  }, [highlightedEffortState, effortInheritLabel, locale]);

  const inlineEffortChoices = useMemo<Array<{ value: string; label: string }>>(() => {
    if (isEffortCascade || !effortEnabled || resolvedTarget?.kind !== "option") return [];
    const rowState = resolveOptionReasoningEfforts({
      option: resolvedTarget.option,
      discovered,
      capabilities,
    });
    if (rowState.mode !== "select" || rowState.supported.length === 0) return [];
    return [
      { value: "", label: cmodelTr("shared.cmodel.defaultEffortChip", "默认") },
      ...rowState.supported.map((level) => ({ value: level, label: level })),
    ];
  }, [isEffortCascade, effortEnabled, resolvedTarget, discovered, capabilities, locale]);

  const activeDescendantId = useMemo(() => {
    if (!showMenu) return undefined;
    if (isEffortCascade && activeEffortIdx >= 0 && effortChoices[activeEffortIdx]) {
      return `${baseId}-effort-${activeEffortIdx}`;
    }
    if (
      !isEffortCascade &&
      activeInlineEffortIdx >= 0 &&
      resolvedTarget?.kind === "option" &&
      inlineEffortChoices[activeInlineEffortIdx]
    ) {
      return `${baseId}-inline-effort-${resolvedTarget.index}-${activeInlineEffortIdx}`;
    }
    if (resolvedTarget?.kind === "option") {
      return `${baseId}-opt-${resolvedTarget.index}`;
    }
    if (resolvedTarget?.kind === "custom") {
      return `${baseId}-custom`;
    }
    return undefined;
  }, [
    showMenu,
    isEffortCascade,
    activeEffortIdx,
    effortChoices,
    activeInlineEffortIdx,
    resolvedTarget,
    inlineEffortChoices,
    baseId,
  ]);

  const navigableSlots = useMemo<CascadingListSlot[]>(
    () => buildNavigableCascadingSlots(visibleItems, showCustomAction),
    [visibleItems, showCustomAction],
  );

  const moveListSlot = (step: 1 | -1): CascadingListSlot | null =>
    stepCascadingListSlot(navigableSlots, resolvedTarget, step);

  const stepGroup = (delta: number) => {
    if (!isProviderCascade || partition.groups.length < 2) return;
    const idx = partition.groups.findIndex((g) => g.id === resolvedGroupId);
    const nextIdx = (Math.max(0, idx) + delta + partition.groups.length) % partition.groups.length;
    const nextGroup = partition.groups[nextIdx]!;
    setActiveGroupId(nextGroup.id);
    const nextModelIdx = nextGroup.items.findIndex((item) => !item.disabled);
    setActiveSlot(nextModelIdx >= 0 ? { kind: "option", index: nextModelIdx } : null);
    setHighlightedModelId(nextModelIdx >= 0 ? nextGroup.items[nextModelIdx]!.id : "");
    setActiveInlineEffortIdx(-1);
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      if (!showMenu && canShowPopover) {
        event.preventDefault();
        openPopover();
      }
    } else if (event.key === "Escape" && showMenu) {
      event.preventDefault();
      close(true);
    }
  };

  const onPopoverKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(false);
      if (moveFocusRelativeToAnchor(anchorRef.current, rootRef.current, event.shiftKey)) {
        event.preventDefault();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (isEffortCascade && activeEffortIdx >= 0 && effortChoices.length > 0) {
        setActiveEffortIdx((idx) => (idx + 1) % effortChoices.length);
        return;
      }
      if (!isEffortCascade && activeInlineEffortIdx >= 0 && inlineEffortChoices.length > 0) {
        setActiveInlineEffortIdx((idx) => (idx + 1) % inlineEffortChoices.length);
        return;
      }
      const nextSlot = moveListSlot(1);
      if (nextSlot) {
        setActiveSlot(nextSlot);
        setHighlightedModelId(
          nextSlot.kind === "option" && visibleItems[nextSlot.index] ? visibleItems[nextSlot.index]!.id : "",
        );
        setActiveEffortIdx(-1);
        setActiveInlineEffortIdx(-1);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (isEffortCascade && activeEffortIdx >= 0 && effortChoices.length > 0) {
        setActiveEffortIdx((idx) => (idx - 1 + effortChoices.length) % effortChoices.length);
        return;
      }
      if (!isEffortCascade && activeInlineEffortIdx >= 0 && inlineEffortChoices.length > 0) {
        setActiveInlineEffortIdx((idx) => (idx - 1 + inlineEffortChoices.length) % inlineEffortChoices.length);
        return;
      }
      const nextSlot = moveListSlot(-1);
      if (nextSlot) {
        setActiveSlot(nextSlot);
        setHighlightedModelId(
          nextSlot.kind === "option" && visibleItems[nextSlot.index] ? visibleItems[nextSlot.index]!.id : "",
        );
        setActiveEffortIdx(-1);
        setActiveInlineEffortIdx(-1);
      }
      return;
    }
    if (event.key === "ArrowRight") {
      if (!isEffortCascade && activeInlineEffortIdx >= 0 && inlineEffortChoices.length > 0) {
        event.preventDefault();
        setActiveInlineEffortIdx((idx) => (idx + 1) % inlineEffortChoices.length);
        return;
      }
      const searchEl = searchInputRef.current;
      const caretAtEnd =
        !searchEl ||
        event.target !== searchEl ||
        (searchEl.selectionStart === searchEl.selectionEnd && searchEl.selectionEnd === searchEl.value.length);
      if (isEffortCascade && caretAtEnd && resolvedTarget && effortChoices.length > 0) {
        event.preventDefault();
        setActiveEffortIdx((idx) => (idx >= 0 ? (idx + 1) % effortChoices.length : 0));
        return;
      }
      if (isProviderCascade && caretAtEnd) {
        event.preventDefault();
        stepGroup(1);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      if (isEffortCascade && activeEffortIdx >= 0) {
        event.preventDefault();
        setActiveEffortIdx(-1);
        return;
      }
      if (!isEffortCascade && activeInlineEffortIdx >= 0) {
        event.preventDefault();
        setActiveInlineEffortIdx((idx) => (idx > 0 ? idx - 1 : -1));
        return;
      }
      const searchEl = searchInputRef.current;
      const caretAtStart =
        !searchEl ||
        event.target !== searchEl ||
        (searchEl.selectionStart === searchEl.selectionEnd && searchEl.selectionStart === 0);
      if (isProviderCascade && caretAtStart) {
        event.preventDefault();
        stepGroup(-1);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (isEffortCascade && activeEffortIdx >= 0 && effortChoices[activeEffortIdx]) {
        if (resolvedTargetModelId !== null) {
          commitPair(resolvedTargetModelId, effortChoices[activeEffortIdx]!.value, "explicit");
        } else {
          close(true);
        }
        return;
      }
      if (
        !isEffortCascade &&
        activeInlineEffortIdx >= 0 &&
        resolvedTarget?.kind === "option" &&
        inlineEffortChoices[activeInlineEffortIdx]
      ) {
        commitPair(resolvedTarget.option.id, inlineEffortChoices[activeInlineEffortIdx]!.value, "explicit");
        return;
      }
      if (resolvedTarget?.kind === "option") {
        const opt = resolvedTarget.option;
        if (opt.disabled) return;
        if (isEffortCascade) {
          const rowEfforts = resolveOptionReasoningEfforts({ option: opt, discovered, capabilities });
          if (rowEfforts.mode === "select") {
            setActiveSlot({ kind: "option", index: resolvedTarget.index });
            setHighlightedModelId(opt.id);
            setActiveEffortIdx(0);
            return;
          }
        } else if (effortEnabled && inlineEffortChoices.length > 0) {
          setActiveSlot({ kind: "option", index: resolvedTarget.index });
          setHighlightedModelId(opt.id);
          setActiveInlineEffortIdx(0);
          return;
        }
        selectModelRow(opt, true);
        return;
      }
      if (resolvedTarget?.kind === "custom") {
        applyCustomModel(resolvedTarget.id);
        return;
      }
      if (resolvedTarget?.kind === "inherit" && isEffortCascade && effortChoices.length > 0) {
        setActiveEffortIdx(0);
        return;
      }
      close(true);
    }
  };

  const hasClearableValue = Boolean(trimmedValue || (effortEnabled && trimmedEffort));
  const hasClear = clearable && hasClearableValue && !disabled && !readOnly;
  const hasToggle = !disabled && !readOnly && canShowPopover;

  const displayLabel = selectedOption?.label || trimmedValue;
  const useMonoTrigger = Boolean(trimmedValue && !selectedOption?.label && mono);
  const triggerClasses = [
    "sp-cmodel-trigger",
    size === "small" ? "sp-cmodel-trigger--small" : "",
    readOnly ? "is-readonly" : "",
    hasClear && hasToggle ? "has-both-actions" : hasClear || hasToggle ? "has-end-action" : "",
    inputClassName,
  ]
    .filter(Boolean)
    .join(" ");

  const defaultBadgeText = cmodelTr("shared.cmodel.defaultBadge", "默认");
  const recommendedBadgeText = cmodelTr("shared.cmodel.recommendedBadge", "推荐");
  const defaultChipText = cmodelTr("shared.cmodel.defaultEffortChip", "默认");

  const effortHeaderModelLabel =
    resolvedTarget?.kind === "option"
      ? (resolvedTarget.option.label || resolvedTarget.option.id)
      : resolvedTarget?.kind === "custom"
        ? resolvedTarget.id
        : resolvedTarget?.kind === "inherit"
          ? (resolvedTarget.id || defaultModelHint?.trim() || cmodelTr("shared.cmodel.effortFollowDefault", "跟随默认"))
          : cmodelTr("shared.cmodel.noMatches", "未找到匹配的预设模型");

  return (
    <div
      ref={rootRef}
      className={`sp-cmodel${size === "small" ? " sp-cmodel--small" : ""}${className ? ` ${className}` : ""}`}
      data-cmodel-open={showMenu ? "true" : "false"}
      data-cmodel-view={viewMode}
    >
      {name && <input type="hidden" name={name} value={value} disabled={disabled} />}
      <button
        ref={anchorRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={showMenu}
        aria-controls={showMenu ? `${baseId}-list` : undefined}
        aria-activedescendant={activeDescendantId}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid || undefined}
        className={triggerClasses}
        disabled={disabled}
        title={
          trimmedValue
            ? trimmedEffort && effortEnabled
              ? `${displayLabel} (${trimmedValue}) · ${trimmedEffort}`
              : selectedOption?.label
                ? `${selectedOption.label} (${trimmedValue})`
                : trimmedValue
            : placeholder
        }
        onClick={() => {
          if (readOnly || disabled) return;
          if (open) close(true);
          else openPopover();
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span
          className={`sp-cmodel-trigger-value${trimmedValue ? (useMonoTrigger ? " is-mono" : "") : " is-placeholder"}`}
        >
          {trimmedValue ? displayLabel : (placeholder ?? "")}
        </span>
        {effortEnabled && trimmedEffort && (
          <span
            className={`sp-cmodel-trigger-effort${currentEffortCheck.unsupported ? " is-invalid" : ""}`}
            data-cmodel-effort-pill={trimmedEffort}
          >
            {trimmedEffort}
          </span>
        )}
      </button>

      {(hasClear || hasToggle) && (
        <span className="sp-cmodel-end-actions">
          {hasClear && (
            <button
              type="button"
              className="sp-cmodel-icon-btn"
              aria-label={cmodelTr("shared.cmodel.clear", "清空")}
              title={cmodelTr("shared.cmodel.clear", "清空")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (effortEnabled) commitPair("", "", "explicit");
                else commitValueOnly("");
              }}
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
                if (open) close(true);
                else openPopover();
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
            className={`paper-popover sp-cmodel-popover${isTwoColumn ? " is-cascading" : " is-single"}${isEffortCascade ? " is-effort-cascade" : ""}`}
            onKeyDown={onPopoverKeyDown}
          >
            <div className="sp-cmodel-search-bar">
              <svg className="sp-cmodel-search-icon" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5" vectorEffect="non-scaling-stroke" />
                <path d="M10.4 10.4L13.6 13.6" vectorEffect="non-scaling-stroke" />
              </svg>
              <input
                ref={searchInputRef}
                type="text"
                className="sp-cmodel-search-input"
                value={searchQuery}
                maxLength={maxLength}
                placeholder={cmodelTr("shared.cmodel.searchPlaceholder", "搜索模型或输入自定义 ID…")}
                aria-label={cmodelTr("shared.cmodel.searchAria", "搜索模型")}
                aria-controls={isEffortCascade && activeEffortIdx >= 0 ? `${baseId}-efforts` : `${baseId}-list`}
                aria-activedescendant={activeDescendantId}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  const next = event.target.value;
                  setSearchQuery(next);
                  setHighlightedModelId("");
                  setActiveSlot(null);
                  setActiveEffortIdx(-1);
                  setActiveInlineEffortIdx(-1);
                }}
              />
              {isSearchMode && (
                <>
                  <span className="sp-cmodel-search-count">{visibleItems.length}</span>
                  <button
                    type="button"
                    className="sp-cmodel-icon-btn"
                    aria-label={cmodelTr("shared.cmodel.clearSearch", "清除搜索")}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setSearchQuery("");
                      setHighlightedModelId("");
                      setActiveSlot(null);
                      setActiveEffortIdx(-1);
                      setActiveInlineEffortIdx(-1);
                      searchInputRef.current?.focus();
                    }}
                  >
                    <svg viewBox="0 0 12 12" aria-hidden="true">
                      <path d="M3 3l6 6M9 3L3 9" vectorEffect="non-scaling-stroke" />
                    </svg>
                  </button>
                </>
              )}
            </div>

            <div className="sp-cmodel-body">
              {isProviderCascade && (
                <div
                  ref={groupsRef}
                  className="sp-cmodel-groups"
                  role="tablist"
                  aria-label={cmodelTr("shared.cmodel.groupsAria", "供应商列表")}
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
                        data-cmodel-group-id={group.id}
                        title={group.label}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => {
                          if (group.id !== activeGroup?.id) {
                            setActiveGroupId(group.id);
                            setActiveSlot(null);
                            setActiveInlineEffortIdx(-1);
                          }
                        }}
                        onClick={() => {
                          setActiveGroupId(group.id);
                          setActiveSlot(null);
                          setActiveInlineEffortIdx(-1);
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
                      : (emptyHint ?? cmodelTr("shared.cmodel.empty", "暂无预设模型，可在上方直接输入自定义模型 ID"))}
                  </div>
                ) : (
                  visibleItems.map((opt, index) => {
                    const selected = opt.id === trimmedValue;
                    const highlighted = resolvedTarget?.kind === "option" && resolvedTarget.index === index;
                    const showLabel = Boolean(opt.label && opt.label !== opt.id);
                    const rowEfforts = effortEnabled
                      ? resolveOptionReasoningEfforts({ option: opt, discovered, capabilities })
                      : null;
                    const hasRowEfforts = rowEfforts?.mode === "select" && rowEfforts.supported.length > 0;
                    const showInlineEfforts =
                      effortEnabled && !isEffortCascade && hasRowEfforts && (selected || highlighted);
                    const metaParts = [
                      opt.description ?? "",
                      isSearchMode && partition.providerGrouped && opt.resolvedGroup ? opt.resolvedGroup : "",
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
                          if (opt.disabled) return;
                          if (index !== clampedActiveIndex) setActiveInlineEffortIdx(-1);
                          setActiveSlot({ kind: "option", index });
                          setHighlightedModelId(opt.id);
                          if (isEffortCascade) {
                            setActiveEffortIdx(-1);
                          }
                        }}
                        onClick={() => selectModelRow(opt, false)}
                        onDoubleClick={() => {
                          if (isEffortCascade) selectModelRow(opt, true);
                        }}
                      >
                        <div className="sp-cmodel-option-row">
                          <div className="sp-cmodel-option-main">
                            <span className={`sp-cmodel-option-title${showLabel ? "" : " is-raw-id"}`}>
                              {showLabel ? opt.label : opt.id}
                            </span>
                            {(showLabel || metaParts.length > 0) && (
                              <span className="sp-cmodel-option-sub">
                                {showLabel && <span className="sp-cmodel-option-sub-id">{opt.id}</span>}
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
                            {isEffortCascade && hasRowEfforts && (
                              <span className="sp-cmodel-arrow" aria-hidden="true">
                                <svg viewBox="0 0 10 10">
                                  <path d="M3.5 2L6.8 5L3.5 8" vectorEffect="non-scaling-stroke" />
                                </svg>
                              </span>
                            )}
                          </div>
                        </div>

                        {showInlineEfforts && rowEfforts && (
                          <div className="sp-cmodel-inline-efforts" onClick={(event) => event.stopPropagation()}>
                            <button
                              id={`${baseId}-inline-effort-${index}-0`}
                              type="button"
                              className={`sp-cmodel-effort-chip${selected && !trimmedEffort ? " is-selected" : ""}${highlighted && activeInlineEffortIdx === 0 ? " is-active" : ""}`}
                              data-cmodel-inline-effort=""
                              data-cmodel-inline-idx={`${index}-0`}
                              aria-current={highlighted && activeInlineEffortIdx === 0 ? "true" : undefined}
                              onMouseDown={(event) => event.preventDefault()}
                              onMouseEnter={() => {
                                setActiveSlot({ kind: "option", index });
                                setHighlightedModelId(opt.id);
                                setActiveInlineEffortIdx(0);
                              }}
                              onClick={() => commitPair(opt.id, "", "explicit")}
                            >
                              {defaultChipText}
                            </button>
                            {rowEfforts.supported.map((level, levelIdx) => {
                              const chipIdx = levelIdx + 1;
                              const isChipActive = highlighted && activeInlineEffortIdx === chipIdx;
                              return (
                                <button
                                  key={level}
                                  id={`${baseId}-inline-effort-${index}-${chipIdx}`}
                                  type="button"
                                  className={`sp-cmodel-effort-chip${selected && trimmedEffort === level ? " is-selected" : ""}${isChipActive ? " is-active" : ""}`}
                                  data-cmodel-inline-effort={level}
                                  data-cmodel-inline-idx={`${index}-${chipIdx}`}
                                  aria-current={isChipActive ? "true" : undefined}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onMouseEnter={() => {
                                    setActiveSlot({ kind: "option", index });
                                    setHighlightedModelId(opt.id);
                                    setActiveInlineEffortIdx(chipIdx);
                                  }}
                                  onClick={() => commitPair(opt.id, level, "explicit")}
                                >
                                  {level}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                {showCustomAction && (
                  <button
                    id={`${baseId}-custom`}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className={`sp-cmodel-custom-row${resolvedTarget?.kind === "custom" ? " is-active" : ""}`}
                    data-cmodel-custom="true"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => {
                      setActiveSlot({ kind: "custom" });
                      setHighlightedModelId("");
                      if (isEffortCascade) setActiveEffortIdx(-1);
                      setActiveInlineEffortIdx(-1);
                    }}
                    onClick={() => applyCustomModel(trimmedQuery)}
                  >
                    <span className="sp-cmodel-custom-main">
                      <span className="sp-cmodel-custom-label">
                        {cmodelTr("shared.cmodel.useCustom", "使用自定义模型 ID：")}
                        <code className="sp-mono">{trimmedQuery}</code>
                      </span>
                      <span className="sp-cmodel-custom-hint">
                        {cmodelTr("shared.cmodel.customHint", "回车或点击直接应用自定义 ID")}
                      </span>
                    </span>
                    <span className="sp-cmodel-custom-apply">
                      {cmodelTr("shared.cmodel.applyCustom", "应用")}
                    </span>
                  </button>
                )}
              </div>

              {isEffortCascade && (
                <div
                  ref={effortsRef}
                  id={`${baseId}-efforts`}
                  className="sp-cmodel-efforts"
                  role="listbox"
                  aria-label={cmodelTr("shared.cmodel.effortsAria", "思考强度档位")}
                  data-cmodel-effort-pane="true"
                >
                  <div className="sp-cmodel-efforts-head">
                    <span className="sp-cmodel-efforts-kicker">
                      {cmodelTr("shared.cmodel.effortPaneTitle", "思考强度")}
                    </span>
                    <span className="sp-cmodel-efforts-model" title={effortHeaderModelLabel}>
                      {effortHeaderModelLabel}
                    </span>
                  </div>

                  {resolvedTarget && highlightedEffortState?.mode === "select" ? (
                    <div className="sp-cmodel-efforts-list">
                      {effortChoices.map((choice, idx) => {
                        const isTargetSelected =
                          resolvedTargetModelId === trimmedValue && trimmedEffort === choice.value;
                        const isActiveEffort = idx === activeEffortIdx;
                        return (
                          <button
                            key={choice.value || "__default__"}
                            id={`${baseId}-effort-${idx}`}
                            type="button"
                            role="option"
                            aria-selected={isTargetSelected}
                            data-cmodel-effort={choice.value || "default"}
                            data-cmodel-effort-idx={idx}
                            className={`sp-cmodel-effort-btn${isTargetSelected ? " is-selected" : ""}${isActiveEffort ? " is-active" : ""}`}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveEffortIdx(idx)}
                            onClick={() => {
                              if (resolvedTargetModelId !== null) {
                                commitPair(resolvedTargetModelId, choice.value, "explicit");
                              }
                            }}
                          >
                            <span className={`sp-cmodel-effort-btn-label${choice.isDefault ? "" : " is-level"}`}>
                              {choice.label}
                            </span>
                            {isTargetSelected && (
                              <span className="sp-cmodel-check" aria-hidden="true">
                                <svg viewBox="0 0 12 12">
                                  <path d="M2.2 6.3L4.8 9l5-5.8" vectorEffect="non-scaling-stroke" />
                                </svg>
                              </span>
                            )}
                          </button>
                        );
                      })}
                      {resolvedTargetModelId === trimmedValue && currentEffortCheck.unsupported && (
                        <div className="sp-cmodel-effort-warn" role="status">
                          <span>
                            {cmodelTr(
                              "shared.cmodel.effortOutOfRangeShort",
                              "当前档位「{value}」不受当前模型支持",
                              { value: trimmedEffort },
                            )}
                          </span>
                        </div>
                      )}
                    </div>
                  ) : resolvedTarget && highlightedEffortState?.mode === "unsupported" ? (
                    <div className="sp-cmodel-effort-unsupported" data-cmodel-effort-unsupported="true">
                      <span className="sp-cmodel-effort-unsupported-title">
                        {cmodelTr("shared.cmodel.effortUnsupportedModel", "该模型不支持思考强度调节")}
                      </span>
                      <span className="sp-cmodel-effort-unsupported-hint">
                        {cmodelTr(
                          "shared.cmodel.effortUnsupportedHint",
                          "点击模型直接选用，并自动清除思考强度覆写。",
                        )}
                      </span>
                      {highlightedOption && (
                        <button
                          type="button"
                          className="sp-cmodel-direct-btn"
                          data-cmodel-direct-select="true"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => commitPair(highlightedOption.id, "", "explicit")}
                        >
                          {cmodelTr("shared.cmodel.selectModelDirect", "直接选用此模型")}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="sp-cmodel-empty">
                      {!resolvedTarget && isSearchMode
                        ? cmodelTr("shared.cmodel.noMatches", "未找到匹配的预设模型")
                        : cmodelTr("shared.cmodel.hoverToPickEffort", "选择左侧模型以配置思考强度")}
                    </div>
                  )}
                </div>
              )}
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
  /** Optional atomic callback updating both model and effort in a single state update. */
  onPairChange?: (model: string, effort: string, meta?: ModelEffortSelectionMeta) => void;
  effortInheritLabel?: string;
  /** Explicit catalog grouping ("none" default; "provider" for multi-provider catalogs). */
  grouping?: CascadingModelGrouping;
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
 * Unified Plan A `Model → Reasoning Effort` cascading form control for base Harness
 * defaults, derived identities, and Path of AI editor forms.
 * Renders a single integrated trigger + two-column cascade popover instead of two
 * competing dropdowns; only falls back to a secondary effort input when the engine
 * is pure freeform with zero preset model candidates or when model override itself
 * is unsupported while effort override remains configurable.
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
  onPairChange,
  effortInheritLabel,
  grouping,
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
  const resolvedGrouping: CascadingModelGrouping =
    grouping ??
    (discovered && !("degraded" in discovered) ? (discovered.grouping ?? "none") : "none");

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

  const partition = useMemo(
    () => partitionCascadingModels(resolvedModelOptions, resolvedGrouping),
    [resolvedModelOptions, resolvedGrouping],
  );

  const viewMode = useMemo(
    () =>
      resolveCascadingViewMode({
        partition,
        effortEnabled: !modelUnsupported,
        discovered,
        capabilities,
        effortValue,
      }),
    [partition, modelUnsupported, discovered, capabilities, effortValue],
  );

  const resolvedEffortOptions = useMemo<SelectOptionItem[]>(() => {
    if (!effortInheritLabel) return effortState.options;
    return effortState.options.map((opt) =>
      opt.value === "" ? { ...opt, label: effortInheritLabel } : opt,
    );
  }, [effortState.options, effortInheritLabel]);

  const showSecondaryEffortField =
    (modelUnsupported && (effortState.mode === "select" || Boolean(effortValue.trim()))) ||
    (!modelUnsupported &&
      resolvedModelOptions.length === 0 &&
      effortState.mode === "freeform" &&
      Boolean(effortValue.trim()));

  const handleSelectPair = (
    nextModel: string,
    nextEffort: string,
    meta?: ModelEffortSelectionMeta,
  ) => {
    if (onPairChange) {
      onPairChange(nextModel, nextEffort, meta);
    } else {
      onModelChange(nextModel);
      onEffortChange(nextEffort);
    }
  };

  const resolvedModelLabel =
    modelLabel ??
    (viewMode === "model-effort"
      ? cmodelTr("shared.cmodel.unifiedModelEffortLabel", "模型与思考强度（可选）")
      : tr("shared.identity.fieldModel", "模型覆写（可选）"));
  const resolvedEffortLabel = effortLabel ?? tr("shared.identity.fieldEffort", "思考强度覆写（可选）");
  const resolvedModelPlaceholder = modelUnsupported
    ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
    : modelPlaceholder || defaultModelHint || tr("shared.identity.inheritPlaceholder", "留空继承基类默认");
  const resolvedEffortPlaceholder =
    effortState.mode === "unsupported" && !effortValue.trim()
      ? tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写")
      : (effortInheritLabel ?? tr("shared.identity.effortInherit", "留空继承默认"));

  const baseModelHint =
    modelHint ??
    (modelUnsupported
      ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
      : loading && resolvedModelOptions.length === 0
        ? cmodelTr("shared.cmodel.probing", "正在探测模型候选…")
        : undefined);

  const unifiedEffortWarning =
    !showSecondaryEffortField && effortState.unsupportedCurrent && effortValue.trim() ? (
      <span className="sp-me-effort-warn-row" role="status">
        <span>
          {tr("shared.identity.effortOutOfRange", "当前值「{value}」不在支持档位内，可改选或留空继承。", {
            value: effortValue.trim(),
          })}
        </span>
        {!disabled && !readOnly && (
          <button
            type="button"
            className="sp-me-effort-clear-link"
            onClick={() => handleSelectPair(modelValue, "", { effortSource: "explicit" })}
          >
            {cmodelTr("shared.cmodel.clearEffort", "清除档位")}
          </button>
        )}
      </span>
    ) : null;

  const computedModelHint = unifiedEffortWarning ?? baseModelHint;

  const effortHint = effortState.unsupportedCurrent
    ? tr("shared.identity.effortOutOfRange", "当前值「{value}」不在支持档位内，可改选或留空继承。", {
        value: effortValue.trim(),
      })
    : effortState.mode === "unsupported"
      ? tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写")
      : undefined;

  return (
    <div
      className={`sp-me-cascader sp-me-cascader--form${showSecondaryEffortField ? "" : " no-effort"}${className ? ` ${className}` : ""}`}
      data-me-cascader="form"
      data-me-view={viewMode}
    >
      <Field label={resolvedModelLabel} htmlFor={`${prefix}-model`} hint={computedModelHint}>
        <CascadingModelSelect
          id={`${prefix}-model`}
          name="model"
          size={size}
          mono
          value={modelValue}
          options={resolvedModelOptions}
          grouping={resolvedGrouping}
          onChange={onModelChange}
          effortValue={effortValue}
          onEffortChange={onEffortChange}
          onSelectPair={handleSelectPair}
          enableEffortCascade={!modelUnsupported && !showSecondaryEffortField}
          effortInheritLabel={effortInheritLabel}
          discovered={discovered}
          capabilities={capabilities}
          defaultModelHint={defaultModelHint}
          placeholder={resolvedModelPlaceholder}
          ariaLabel={resolvedModelLabel}
          ariaInvalid={Boolean(!showSecondaryEffortField && effortState.unsupportedCurrent)}
          disabled={disabled || modelUnsupported}
          readOnly={readOnly}
          clearable={clearable && !modelUnsupported}
          loading={loading}
        />
      </Field>

      {showSecondaryEffortField && (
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
