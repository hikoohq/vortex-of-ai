import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button, ConfirmDialog } from "./controls.js";
import { dialogStack, ESCAPE_PRIORITY_SAVE_BAR } from "./dialog-stack.js";
import { focusFormField } from "./inputs.js";
import { useKeepViewAlive } from "./keep-alive.js";
import { useSurfaceScopeActive } from "./surface-scope.js";

const pageSaveBarLayoutListeners = new Set<() => void>();

export function notifyPageSaveBarLayout(): void {
  for (const listener of pageSaveBarLayoutListeners) {
    try {
      listener();
    } catch {
      // Never let a layout observer break save-bar rendering.
    }
  }
}

export function subscribePageSaveBarLayout(listener: () => void): () => void {
  pageSaveBarLayoutListeners.add(listener);
  return () => {
    pageSaveBarLayoutListeners.delete(listener);
  };
}

export interface ToastSaveBarLike {
  readonly isConnected?: boolean;
  closest?: (selector: string) => Element | null;
  getBoundingClientRect?: () => {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * Computes the extra upward offset (px) needed by `.sp-toast-viewport` so bottom-right
 * desktop toasts stay clear above any visible bottom-anchored `PageSaveBar`.
 */
export function computeToastSaveBarOffset(
  bars: Iterable<ToastSaveBarLike>,
  viewportHeight: number,
  viewportWidth?: number,
  baseBottomPx = 52,
  gapPx = 12,
): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return 0;
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth <= 640) {
    return 0;
  }
  let maxOffset = 0;
  for (const bar of bars) {
    if (!bar || bar.isConnected === false) continue;
    if (typeof bar.closest === "function" && bar.closest("[hidden], [inert]")) continue;
    if (typeof bar.getBoundingClientRect !== "function") continue;
    const rect = bar.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    if (rect.top >= viewportHeight || rect.bottom <= 0) continue;
    if (rect.top < viewportHeight * 0.45) continue;
    if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 640) {
      if (rect.right <= viewportWidth - 440 || rect.left >= viewportWidth - 56) continue;
    }
    const barTopFromBottom = viewportHeight - rect.top;
    const needed = Math.ceil(barTopFromBottom + gapPx - baseBottomPx);
    if (needed > maxOffset) maxOffset = needed;
  }
  const maxAllowed = Math.max(0, Math.floor(viewportHeight * 0.35));
  return Math.min(maxAllowed, Math.max(0, maxOffset));
}

/** Measures bottom clearance (px) so bottom-right floating controls stay clear above any visible PageSaveBar. */
export function useSaveBarBottomLift(baseBottomPx = 16, gapPx = 12): number {
  const [lift, setLift] = useState(0);
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const bars = typeof document.querySelectorAll === "function"
        ? document.querySelectorAll('[data-page-save-bar="true"]')
        : [];
      const next = computeToastSaveBarOffset(bars, window.innerHeight, undefined, baseBottomPx, gapPx);
      setLift((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      measure();
      if (raf) return;
      if (typeof requestAnimationFrame === "function") {
        raf = requestAnimationFrame(measure);
      }
    };
    measure();
    const unsub = subscribePageSaveBarLayout(schedule);
    window.addEventListener?.("resize", schedule);
    return () => {
      unsub();
      window.removeEventListener?.("resize", schedule);
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    };
  }, [baseBottomPx, gapPx]);
  return lift;
}

export type PageSaveArmedAction = "save" | "reset";

export interface TwoClickStepResult {
  readonly nextArmed: PageSaveArmedAction | null;
  readonly execute: PageSaveArmedAction | null;
}

/** Pure transition for the two-click Save/Reset confirmation state machine. */
export function stepTwoClickConfirm(
  armed: PageSaveArmedAction | null,
  action: PageSaveArmedAction,
  requireConfirm: boolean,
): TwoClickStepResult {
  if (!requireConfirm) {
    return { nextArmed: null, execute: action };
  }
  if (armed === action) {
    return { nextArmed: null, execute: action };
  }
  return { nextArmed: action, execute: null };
}

/** Structural equality for page draft slices (primitives, arrays, Date, Set, Map, plain objects). */
export function deepEqualSlice(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (!b.has(k) || !deepEqualSlice(v, b.get(k))) return false;
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqualSlice(a[i], b[i])) return false;
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key) || !deepEqualSlice(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

export interface PageDraftSyncInput<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly nextServer: TDraft;
  readonly entityChanged: boolean;
  readonly isEqual?: (a: TDraft, b: TDraft) => boolean;
}

export interface PageDraftSyncOutput<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly dirty: boolean;
  readonly synced: boolean;
}

/**
 * Reconciles a page's aggregated local draft against a refreshed server snapshot:
 * - On entity switch (`entityChanged`): always resets `draft` and `baseline` to `nextServer`.
 * - When clean (`draft` equals previous `baseline`): adopts `nextServer` silently.
 * - When dirty: preserves user `draft` while advancing `baseline` to `nextServer`.
 */
export function reconcilePageDraftSync<TDraft>({
  draft,
  baseline,
  nextServer,
  entityChanged,
  isEqual = deepEqualSlice,
}: PageDraftSyncInput<TDraft>): PageDraftSyncOutput<TDraft> {
  if (entityChanged) {
    return { draft: nextServer, baseline: nextServer, dirty: false, synced: true };
  }
  const wasClean = isEqual(draft, baseline);
  if (wasClean) {
    const changed = !isEqual(baseline, nextServer);
    return { draft: nextServer, baseline: nextServer, dirty: false, synced: changed };
  }
  return {
    draft,
    baseline: nextServer,
    dirty: !isEqual(draft, nextServer),
    synced: false,
  };
}

export interface PageDraftCommitState<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly entityKey: string | number | null | undefined;
  readonly changeToken: number;
}

/**
 * Applies a save acknowledgement to page draft state:
 * - Ignores `undefined` calls so unsent local edits are never marked clean.
 * - Ignores stale acknowledgements whose `submittedEntityKey` does not match the active entity.
 * - Advances `baseline` to the saved snapshot while preserving any post-submit local edits.
 */
export function reconcilePageDraftCommit<TDraft>(
  prev: PageDraftCommitState<TDraft>,
  savedDraft: TDraft,
  submittedEntityKey?: string | number | null,
): PageDraftCommitState<TDraft> {
  if (savedDraft === undefined) return prev;
  if (submittedEntityKey !== undefined && !Object.is(submittedEntityKey, prev.entityKey)) return prev;
  return {
    ...prev,
    baseline: savedDraft,
    changeToken: prev.changeToken + 1,
  };
}

export interface UsePageDraftStateOptions<TDraft> {
  isEqual?: (a: TDraft, b: TDraft) => boolean;
  /** Entity identity key; changing it resets the draft cleanly to the new entity's server snapshot. */
  entityKey?: string | number | null;
  /** Automatically keep the enclosing embedded view alive while dirty (default true). */
  keepAlive?: boolean;
}

export interface PageDraftState<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly dirty: boolean;
  /** Monotonic sequence counter; pass to `<PageSaveBar changeToken={pageDraft.changeToken} />`. */
  readonly changeToken: number;
  setDraft: (next: TDraft | ((prev: TDraft) => TDraft)) => void;
  patchDraft: (patch: Partial<TDraft>) => void;
  /** Reverts `draft` back to `baseline`. */
  reset: () => void;
  /** Advances saved `baseline` to the committed snapshot; ignores stale entity keys and keeps post-submit edits. */
  commit: (savedDraft: TDraft, submittedEntityKey?: string | number | null) => void;
  /** Replaces both `draft` and `baseline` immediately. */
  replace: (nextSnapshot: TDraft) => void;
}

/**
 * Page-level aggregated draft state hook:
 * - Entity switches reset cleanly with zero stale-entity frame flash.
 * - Clean state silently absorbs server refreshes; dirty state preserves user edits and advances baseline.
 * - Automatically registers `useKeepViewAlive(dirty, "dirty")` so unsaved views are never reclaimed.
 */
export function usePageDraftState<TDraft>(
  serverSnapshot: TDraft,
  options: UsePageDraftStateOptions<TDraft> = {},
): PageDraftState<TDraft> {
  const { isEqual = deepEqualSlice, entityKey, keepAlive = true } = options;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const [state, setState] = useState<PageDraftCommitState<TDraft>>(() => ({
    draft: serverSnapshot,
    baseline: serverSnapshot,
    entityKey,
    changeToken: 0,
  }));

  // Synchronous reset when entityKey changes so switching items never flashes the previous entity's draft.
  if (!Object.is(state.entityKey, entityKey)) {
    setState((prev) => ({
      draft: serverSnapshot,
      baseline: serverSnapshot,
      entityKey,
      changeToken: prev.changeToken + 1,
    }));
  }

  useEffect(() => {
    setState((prev) => {
      const entityChanged = !Object.is(prev.entityKey, entityKey);
      const eq = isEqualRef.current;
      if (!entityChanged && eq(prev.baseline, serverSnapshot)) return prev;
      const next = reconcilePageDraftSync({
        draft: prev.draft,
        baseline: prev.baseline,
        nextServer: serverSnapshot,
        entityChanged,
        isEqual: eq,
      });
      return {
        draft: next.draft,
        baseline: next.baseline,
        entityKey,
        changeToken: entityChanged || next.synced ? prev.changeToken + 1 : prev.changeToken,
      };
    });
  }, [serverSnapshot, entityKey]);

  const setDraft = useCallback((next: TDraft | ((prev: TDraft) => TDraft)) => {
    setState((prev) => {
      const resolved = typeof next === "function" ? (next as (p: TDraft) => TDraft)(prev.draft) : next;
      if (Object.is(resolved, prev.draft)) return prev;
      return { ...prev, draft: resolved, changeToken: prev.changeToken + 1 };
    });
  }, []);

  const patchDraft = useCallback((patch: Partial<TDraft>) => {
    setState((prev) => {
      const current = prev.draft as Record<string, unknown>;
      const entries = Object.entries(patch as Record<string, unknown>);
      if (entries.length === 0 || entries.every(([k, v]) => Object.is(current[k], v))) {
        return prev;
      }
      return {
        ...prev,
        draft: { ...current, ...(patch as Record<string, unknown>) } as TDraft,
        changeToken: prev.changeToken + 1,
      };
    });
  }, []);

  const reset = useCallback(() => {
    setState((prev) => ({
      ...prev,
      draft: prev.baseline,
      changeToken: prev.changeToken + 1,
    }));
  }, []);

  const commit = useCallback((savedDraft: TDraft, submittedEntityKey?: string | number | null) => {
    setState((prev) => reconcilePageDraftCommit(prev, savedDraft, submittedEntityKey));
  }, []);

  const replace = useCallback((nextSnapshot: TDraft) => {
    setState((prev) => ({
      ...prev,
      draft: nextSnapshot,
      baseline: nextSnapshot,
      changeToken: prev.changeToken + 1,
    }));
  }, []);

  const dirty = Object.is(state.entityKey, entityKey) ? !isEqual(state.draft, state.baseline) : false;
  useKeepViewAlive(keepAlive && dirty, "dirty");

  return {
    draft: Object.is(state.entityKey, entityKey) ? state.draft : serverSnapshot,
    baseline: Object.is(state.entityKey, entityKey) ? state.baseline : serverSnapshot,
    dirty,
    changeToken: state.changeToken,
    setDraft,
    patchDraft,
    reset,
    commit,
    replace,
  };
}

export interface SaveBarShortcutCheckInput {
  readonly enableShortcut: boolean;
  readonly surfaceActive: boolean;
  readonly barElement: HTMLElement | null;
  readonly dialogStackSize: number;
  readonly topDialogLayer: HTMLElement | null;
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

/**
 * Pure predicate deciding whether a `Cmd/Ctrl+S` keydown event targets this `PageSaveBar`:
 * - Requires `enableShortcut` and an active `SurfaceScope`.
 * - Ignores IME composition and modified combos (Alt/Shift).
 * - Blocks when a modal/dialog sits above this save bar (`dialogStackSize > 0` and bar is not inside `topDialogLayer`).
 * - Ignores detached, `[hidden]`, or `[inert]` save bars.
 */
export function shouldHandleSaveBarShortcut({
  enableShortcut,
  surfaceActive,
  barElement,
  dialogStackSize,
  topDialogLayer,
  key,
  metaKey,
  ctrlKey,
  altKey,
  shiftKey,
  isComposing,
  keyCode,
}: SaveBarShortcutCheckInput): boolean {
  if (!enableShortcut || !surfaceActive) return false;
  if (isComposing || keyCode === 229) return false;
  if (!(metaKey || ctrlKey) || altKey || shiftKey) return false;
  if (key.toLowerCase() !== "s") return false;
  if (!barElement || !barElement.isConnected) return false;
  if (typeof barElement.closest === "function" && barElement.closest("[hidden], [inert]")) return false;
  if (dialogStackSize > 0) {
    if (!topDialogLayer || !topDialogLayer.contains(barElement)) return false;
  }
  return true;
}

export interface PageSaveBarDirtySection {
  readonly id: string;
  readonly label: string;
  /** Optional: clicking switches directly to that sub-tab or scrolls to that card. */
  readonly onJump?: () => void;
}

export interface PageSaveValidationIssue {
  /** 对应输入框 DOM id 或 [data-field-id="<fieldId>"] */
  readonly fieldId: string;
  /** 字段白话中文名，如 "默认工作区目录" / "镜像地址" */
  readonly label: string;
  /** 白话错误原因，如 "请输入以 https:// 开头的完整地址" */
  readonly message: string;
  /** 若字段位于子 Tab，填写对应 tabId 以自动亮红点并切过去 */
  readonly tabId?: string;
}

export function AutoSaveBadge({
  text,
  className = "",
}: {
  text?: ReactNode;
  className?: string;
}) {
  useUiLocale();
  return (
    <span
      className={`sp-autosave-badge${className ? ` ${className}` : ""}`}
      data-autosave-badge="true"
    >
      <span className="sp-autosave-badge-dot" aria-hidden="true" />
      <span>{text ?? tr("shared.pageSaveBar.autoSave", "本页改动即时生效")}</span>
    </span>
  );
}

export interface PageSaveBarProps {
  mode?: "edit" | "create";
  dirty: boolean;
  saving?: boolean;
  canSave?: boolean;
  /** Cross-card / cross-sub-tab dirty summary (e.g. ["基础信息", "成员", "组织架构"]). */
  dirtySections?: readonly PageSaveBarDirtySection[];
  /** Validation issues for save-time guidance: names invalid fields and jumps/focuses the first issue on Save. */
  validationIssues?: readonly PageSaveValidationIssue[];
  /** Called when clicking Save is blocked by `validationIssues` so forms can reveal empty/deferred field errors (`aria-invalid`). */
  onValidationBlocked?: () => void;
  /** Called before focusing an issue whose `tabId` is set, so hidden sub-tabs activate first. */
  onSwitchTab?: (tabId: string) => void;
  /** Clean-state or custom status copy. */
  statusText?: ReactNode;
  /** Inline validation error message when save/validation fails. */
  errorText?: ReactNode;
  saveLabel?: string;
  saveConfirmLabel?: string;
  resetLabel?: string;
  resetConfirmLabel?: string;
  cancelLabel?: string;
  onSave: () => void | Promise<void>;
  onReset?: () => void;
  onCancel?: () => void;
  /** Any change sequence token; changing it auto-disarms two-click confirmation. */
  changeToken?: unknown;
  /** Override global `confirmBeforeSave` preference (defaults to `preferences.confirmBeforeSave === true`, which defaults to `false`). */
  confirmBeforeSave?: boolean;
  /** Independently confirm destructive Reset via ConfirmDialog (default `true` in edit mode). */
  confirmBeforeReset?: boolean;
  /** Auto-disarm timeout in milliseconds (default 4000). */
  confirmTimeoutMs?: number;
  /** Enable `Cmd/Ctrl+S` shortcut (default true; gated by `SurfaceScopeActive` and `dialogStack`). */
  enableShortcut?: boolean;
  /** Default `"dirty-only"` (hidden in clean edit state so no idle save bar lingers at bottom). */
  visibility?: "always" | "dirty-only";
  className?: string;
}

function isMacPlatform(bridgePlatform?: string): boolean {
  if (bridgePlatform) return bridgePlatform === "darwin";
  if (typeof navigator !== "undefined") {
    return /mac/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

function hasRenderableContent(value: ReactNode): boolean {
  return value !== null && value !== undefined && value !== false && value !== "";
}

export function PageSaveBar({
  mode = "edit",
  dirty,
  saving = false,
  canSave = true,
  dirtySections,
  validationIssues,
  onValidationBlocked,
  onSwitchTab,
  statusText,
  errorText,
  saveLabel,
  saveConfirmLabel,
  resetLabel,
  resetConfirmLabel,
  cancelLabel,
  onSave,
  onReset,
  onCancel,
  changeToken,
  confirmBeforeSave,
  confirmBeforeReset = true,
  confirmTimeoutMs = 4000,
  enableShortcut = true,
  visibility = "dirty-only",
  className = "",
}: PageSaveBarProps) {
  useUiLocale();
  useKeepViewAlive(dirty, "dirty");
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const surfaceActive = useSurfaceScopeActive();
  const barRef = useRef<HTMLDivElement | null>(null);
  const [armed, setArmed] = useState<PageSaveArmedAction | null>(null);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const prevTokenRef = useRef(changeToken);
  const focusFrameRef = useRef<number | null>(null);

  const issues = validationIssues ?? [];
  const hasIssues = issues.length > 0;
  const hasError = hasRenderableContent(errorText);
  const visible = mode === "create" || visibility === "always" || dirty || saving || hasError || hasIssues;
  const dirtySectionCount = dirty && dirtySections ? dirtySections.length : 0;
  const requireSaveConfirm = mode !== "create" && (confirmBeforeSave ?? preferences.confirmBeforeSave === true);
  const requireResetConfirm = mode !== "create" && confirmBeforeReset !== false;

  useEffect(() => () => {
    if (focusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(focusFrameRef.current);
    }
  }, []);

  const focusValidationIssue = useCallback(
    (issue: PageSaveValidationIssue) => {
      if (focusFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(focusFrameRef.current);
        focusFrameRef.current = null;
      }
      if (issue.tabId && onSwitchTab) {
        onSwitchTab(issue.tabId);
        let remaining = 4;
        const attempt = () => {
          focusFrameRef.current = null;
          if (focusFormField(issue.fieldId)) return;
          remaining -= 1;
          if (remaining > 0 && typeof requestAnimationFrame === "function") {
            focusFrameRef.current = requestAnimationFrame(attempt);
          }
        };
        if (typeof requestAnimationFrame === "function") {
          focusFrameRef.current = requestAnimationFrame(attempt);
        } else {
          attempt();
        }
        return;
      }
      focusFormField(issue.fieldId);
    },
    [onSwitchTab],
  );

  useEffect(() => {
    if (!visible || !surfaceActive) return;
    notifyPageSaveBarLayout();
    const el = barRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => notifyPageSaveBarLayout());
      observer.observe(el);
    }
    return () => {
      observer?.disconnect();
      notifyPageSaveBarLayout();
    };
  }, [visible, surfaceActive, dirty, hasError, hasIssues, dirtySectionCount]);

  // Auto-disarm when edits continue, dirty clears, saving starts, surface becomes inactive, or confirm disables.
  useEffect(() => {
    const tokenChanged = !Object.is(prevTokenRef.current, changeToken);
    prevTokenRef.current = changeToken;
    if (
      armed !== null &&
      (tokenChanged ||
        !dirty ||
        saving ||
        !requireSaveConfirm ||
        !surfaceActive ||
        !visible ||
        (armed === "save" && !canSave))
    ) {
      setArmed(null);
    }
    if (resetConfirmOpen && (!dirty || saving || !surfaceActive || !visible)) {
      setResetConfirmOpen(false);
    }
  }, [armed, changeToken, dirty, saving, canSave, requireSaveConfirm, resetConfirmOpen, surfaceActive, visible]);

  // Auto-disarm after timeout, on Escape (prioritized before closing enclosing dialogs), or outside pointerdown.
  useEffect(() => {
    if (armed === null) return;
    const timer = setTimeout(() => setArmed(null), confirmTimeoutMs);
    const unregEsc = dialogStack.registerEscapeInterceptor(
      () => barRef.current,
      () => {
        setArmed(null);
        return true;
      },
      ESCAPE_PRIORITY_SAVE_BAR,
    );
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (barRef.current && target && !barRef.current.contains(target)) {
        setArmed(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      clearTimeout(timer);
      unregEsc();
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [armed, confirmTimeoutMs]);

  const handleAction = useCallback(
    (action: PageSaveArmedAction) => {
      if (saving) return;
      if (action === "save" && hasIssues) {
        setArmed(null);
        onValidationBlocked?.();
        focusValidationIssue(issues[0]!);
        return;
      }
      if (action === "save" && (!canSave || (mode === "edit" && !dirty))) return;
      if (action === "reset") {
        if (!dirty || !onReset) return;
        setArmed(null);
        if (requireResetConfirm) {
          setResetConfirmOpen(true);
        } else {
          onReset();
        }
        return;
      }
      const step = stepTwoClickConfirm(armed, action, requireSaveConfirm);
      setArmed(step.nextArmed);
      if (step.execute === "save") {
        void onSave();
      }
    },
    [armed, canSave, dirty, focusValidationIssue, hasIssues, issues, mode, onReset, onSave, onValidationBlocked, requireResetConfirm, requireSaveConfirm, saving],
  );

  const handleActionRef = useRef(handleAction);
  handleActionRef.current = handleAction;

  // Global Cmd/Ctrl+S shortcut, strictly scoped to active SurfaceScope and top dialog layer.
  useEffect(() => {
    if (!enableShortcut || !surfaceActive || !visible || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const matched = shouldHandleSaveBarShortcut({
        enableShortcut,
        surfaceActive,
        barElement: barRef.current,
        dialogStackSize: dialogStack.size(),
        topDialogLayer: dialogStack.topLayer(),
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
      });
      if (!matched) return;
      event.preventDefault();
      if (event.repeat) return;
      handleActionRef.current("save");
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [enableShortcut, surfaceActive, visible]);

  if (!visible) return null;

  const activeSections = dirty && dirtySections && dirtySections.length > 0 ? dirtySections : [];
  const shortcutAttr = enableShortcut ? "Meta+S Control+S" : undefined;
  const shortcutHint = isMacPlatform(bridge?.platform) ? "⌘S" : "Ctrl+S";
  const canTriggerSave = hasIssues || (canSave && (mode === "create" || dirty));
  const showShortcutHint = enableShortcut && !saving && canTriggerSave;

  const renderSections = () => {
    if (activeSections.length === 0) return null;
    return (
      <div className="sp-page-save-bar-sections">
        {activeSections.map((section) =>
          section.onJump ? (
            <button
              key={section.id}
              type="button"
              className="sp-page-save-bar-chip is-jumpable"
              title={tr("shared.pageSaveBar.jumpSection", "前往「{label}」", { label: section.label })}
              onClick={section.onJump}
            >
              {section.label}
            </button>
          ) : (
            <span key={section.id} className="sp-page-save-bar-chip" title={section.label}>
              {section.label}
            </span>
          ),
        )}
      </div>
    );
  };

  const renderStatus = () => {
    const summaryRow = (() => {
      if (mode === "create") {
        if (hasRenderableContent(statusText)) {
          return <span className="sp-page-save-bar-copy">{statusText}</span>;
        }
        return (
          <span className="sp-page-save-bar-copy is-muted">
            {saving
              ? tr("shared.pageSaveBar.saving", "正在保存…")
              : tr("shared.pageSaveBar.creating", "草稿尚未创建")}
          </span>
        );
      }

      if (saving) {
        return (
          <span className="sp-page-save-bar-copy">
            {tr("shared.pageSaveBar.saving", "正在保存…")}
          </span>
        );
      }

      if (dirty) {
        return (
          <span className="sp-page-save-bar-copy is-dirty">
            <span className="spc-dirty-dot" aria-hidden="true" />
            <span>
              {hasRenderableContent(statusText)
                ? statusText
                : activeSections.length > 0
                  ? tr("shared.pageSaveBar.dirtyCount", "有 {count} 处未保存改动", {
                      count: activeSections.length,
                    })
                  : tr("shared.config.unsaved", "有未保存改动")}
            </span>
          </span>
        );
      }

      return (
        <span className="sp-page-save-bar-copy is-saved">
          <svg className="sp-page-save-bar-check" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8.5 6.5 11.5 12.5 5" />
          </svg>
          <span>
            {hasRenderableContent(statusText)
              ? statusText
              : tr("shared.pageSaveBar.saved", "所有更改已保存")}
          </span>
        </span>
      );
    })();

    const issueNames = issues.map((item) => item.label).join(tr("shared.list.separator", "、"));

    return (
      <div className="sp-page-save-bar-status">
        {hasIssues ? (
          <div className="sp-page-save-bar-error" role="alert" data-validation-issues="true">
            <span className="sp-page-save-bar-error-dot" aria-hidden="true" />
            <span className="sp-page-save-bar-error-text">
              {tr("shared.pageSaveBar.needsAttention", "还需完善：{fields}", { fields: issueNames })}
              {issues[0]?.message ? `（${issues[0].message}）` : ""}
            </span>
          </div>
        ) : hasError ? (
          <div className="sp-page-save-bar-error" role="alert">
            <span className="sp-page-save-bar-error-dot" aria-hidden="true" />
            <span className="sp-page-save-bar-error-text">{errorText}</span>
          </div>
        ) : (
          <div className="sp-page-save-bar-summary">{summaryRow}</div>
        )}
        {hasIssues ? (
          <div className="sp-page-save-bar-sections">
            {issues.map((issue) => (
              <button
                key={`${issue.tabId ?? ""}:${issue.fieldId}`}
                type="button"
                className="sp-page-save-bar-chip sp-page-save-bar-chip--issue is-jumpable"
                data-validation-issue-chip={issue.fieldId}
                title={issue.message}
                onClick={() => focusValidationIssue(issue)}
              >
                {issue.label}
              </button>
            ))}
          </div>
        ) : (
          renderSections()
        )}
      </div>
    );
  };

  if (mode === "create") {
    const createText = saveLabel ?? tr("shared.config.create", "创建");
    return (
      <div
        ref={barRef}
        role="region"
        aria-label={tr("shared.pageSaveBar.region", "页面保存栏")}
        className={`sp-page-save-bar${className ? ` ${className}` : ""}`}
        data-page-save-bar="true"
        data-mode="create"
        data-dirty={dirty ? "true" : "false"}
        data-saving={saving ? "true" : "false"}
        data-armed="none"
        data-has-error={hasError || hasIssues ? "true" : "false"}
      >
        {renderStatus()}
        <div className="sp-page-save-bar-actions">
          {showShortcutHint && (
            <kbd className="sp-page-save-bar-kbd" aria-hidden="true">
              {shortcutHint}
            </kbd>
          )}
          {onCancel && (
            <Button size="small" disabled={saving} data-action="page-cancel" onClick={onCancel}>
              {cancelLabel ?? tr("shared.action.cancel", "取消")}
            </Button>
          )}
          <Button
            size="small"
            variant="primary"
            busy={saving}
            disabled={!canTriggerSave}
            data-action="page-save"
            aria-keyshortcuts={shortcutAttr}
            onClick={() => handleAction("save")}
          >
            {createText}
          </Button>
        </div>
      </div>
    );
  }

  const idleSave = saveLabel ?? tr("shared.config.save", "保存");
  const confirmSave = saveConfirmLabel ?? tr("shared.config.saveConfirm", "再点一次保存");
  const idleReset = resetLabel ?? tr("shared.config.reset", "恢复已保存");
  const confirmReset = resetConfirmLabel ?? tr("shared.config.resetConfirm", "再点一次恢复");
  const saveArmed = armed === "save";
  const resetArmed = armed === "reset";

  return (
    <div
      ref={barRef}
      role="region"
      aria-label={tr("shared.pageSaveBar.region", "页面保存栏")}
      className={`sp-page-save-bar${className ? ` ${className}` : ""}`}
      data-page-save-bar="true"
      data-mode="edit"
      data-dirty={dirty ? "true" : "false"}
      data-saving={saving ? "true" : "false"}
      data-armed={armed ?? "none"}
      data-has-error={hasError || hasIssues ? "true" : "false"}
    >
      {renderStatus()}
      <div className="sp-page-save-bar-actions">
        {showShortcutHint && (
          <kbd className="sp-page-save-bar-kbd" aria-hidden="true">
            {shortcutHint}
          </kbd>
        )}
        {onCancel && (
          <Button size="small" disabled={saving} data-action="page-cancel" onClick={onCancel}>
            {cancelLabel ?? tr("shared.action.cancel", "取消")}
          </Button>
        )}
        {onReset && (
          <Button
            size="small"
            className="sp-page-save-bar-reset-btn"
            disabled={!dirty || saving}
            data-action="page-reset"
            onClick={() => handleAction("reset")}
          >
            {idleReset}
          </Button>
        )}
        <Button
          size="small"
          variant="primary"
          className={`sp-page-save-bar-save-btn${saveArmed ? " is-armed" : ""}`}
          busy={saving}
          disabled={!canTriggerSave}
          data-action="page-save"
          data-confirm-armed={saveArmed ? "true" : "false"}
          aria-keyshortcuts={shortcutAttr}
          onClick={() => handleAction("save")}
        >
          {requireSaveConfirm ? (
            <span className="sp-page-save-bar-label-stack">
              <span
                className="sp-page-save-bar-label"
                data-active={saveArmed ? "false" : "true"}
                aria-hidden={saveArmed || undefined}
              >
                {idleSave}
              </span>
              <span
                className="sp-page-save-bar-label"
                data-active={saveArmed ? "true" : "false"}
                aria-hidden={!saveArmed || undefined}
              >
                {confirmSave}
              </span>
            </span>
          ) : (
            idleSave
          )}
        </Button>
      </div>
      <span className="sr-only" role="status" aria-live="polite">
        {saveArmed ? confirmSave : resetArmed ? confirmReset : ""}
      </span>
      {onReset && (
        <ConfirmDialog
          open={resetConfirmOpen}
          danger
          title={tr("shared.pageSaveBar.resetConfirmTitle", "确认放弃未保存的改动？")}
          text={tr("shared.pageSaveBar.resetConfirmText", "将丢弃当前未保存的修改并恢复为上次已保存的状态。")}
          confirmLabel={resetConfirmLabel ?? tr("shared.config.reset", "恢复已保存")}
          cancelLabel={tr("shared.action.cancel", "取消")}
          onConfirm={() => {
            setResetConfirmOpen(false);
            onReset();
          }}
          onCancel={() => setResetConfirmOpen(false)}
        />
      )}
    </div>
  );
}
