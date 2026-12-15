import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "../i18n.js";
import { useUiLocale, useUiPreferences } from "./bridge.js";
import { Button } from "./controls.js";
import { dialogStack, ESCAPE_PRIORITY_SAVE_BAR } from "./dialog-stack.js";
import { useKeepViewAlive } from "./keep-alive.js";

export type CardSaveArmedAction = "save" | "reset";

export interface TwoClickStepResult {
  readonly nextArmed: CardSaveArmedAction | null;
  readonly execute: CardSaveArmedAction | null;
}

/** Pure transition for the two-click Save/Reset confirmation state machine. */
export function stepTwoClickConfirm(
  armed: CardSaveArmedAction | null,
  action: CardSaveArmedAction,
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

/** Structural equality for section card slices (primitives, arrays, Date, Set, plain objects). */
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

/** Merges a single card's partial patch onto the latest server entity baseline without touching sibling card drafts. */
export function mergeCardPatch<TEntity extends Record<string, unknown>>(
  latestBaseline: TEntity,
  patch: Partial<TEntity>,
): TEntity {
  return { ...latestBaseline, ...patch };
}

export interface SectionCardSyncInput<TSlice> {
  readonly draft: TSlice;
  readonly baseline: TSlice;
  readonly nextServer: TSlice;
  readonly entityChanged: boolean;
  readonly isEqual?: (a: TSlice, b: TSlice) => boolean;
}

export interface SectionCardSyncOutput<TSlice> {
  readonly draft: TSlice;
  readonly baseline: TSlice;
  readonly dirty: boolean;
  readonly synced: boolean;
}

/**
 * Reconciles a card's local draft against a refreshed server slice:
 * - On entity switch (`entityChanged`): always resets draft & baseline to `nextServer`.
 * - When clean (`draft` matches previous `baseline`): adopts `nextServer` silently.
 * - When dirty: preserves user `draft` while advancing `baseline` to `nextServer`.
 */
export function reconcileSectionCardSync<TSlice>({
  draft,
  baseline,
  nextServer,
  entityChanged,
  isEqual = deepEqualSlice,
}: SectionCardSyncInput<TSlice>): SectionCardSyncOutput<TSlice> {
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

export interface SectionCardCommitState<TSlice> {
  readonly draft: TSlice;
  readonly baseline: TSlice;
  readonly entityKey: string | number | null | undefined;
  readonly changeToken: number;
}

/**
 * Applies a save acknowledgement to card state:
 * - Ignores no-arg/undefined calls so unsent local edits are never marked clean.
 * - Ignores stale acknowledgements whose `submittedEntityKey` does not match the active entity.
 * - Advances only `baseline` to the submitted snapshot while preserving any edits made after submit.
 */
export function reconcileSectionCardCommit<TSlice>(
  prev: SectionCardCommitState<TSlice>,
  savedSlice: TSlice,
  submittedEntityKey?: string | number | null,
): SectionCardCommitState<TSlice> {
  if (savedSlice === undefined) return prev;
  if (submittedEntityKey !== undefined && submittedEntityKey !== prev.entityKey) return prev;
  return {
    ...prev,
    baseline: savedSlice,
    changeToken: prev.changeToken + 1,
  };
}

export interface UseSectionCardStateOptions<TSlice> {
  isEqual?: (a: TSlice, b: TSlice) => boolean;
  /** Optional entity identity key; changing it resets the card cleanly to the new entity's server slice. */
  entityKey?: string | number | null;
}

export interface SectionCardState<TSlice> {
  readonly draft: TSlice;
  readonly baseline: TSlice;
  readonly dirty: boolean;
  /** Pass to `<CardSaveBar changeToken={card.changeToken} />` so continuing edits auto-disarm two-click confirmation. */
  readonly changeToken: number;
  setDraft: (next: TSlice | ((prev: TSlice) => TSlice)) => void;
  patchDraft: (patch: Partial<TSlice>) => void;
  reset: () => void;
  /** Advance saved baseline to the submitted slice snapshot; ignores stale entity keys and keeps post-submit edits. */
  commit: (savedSlice: TSlice, submittedEntityKey?: string | number | null) => void;
}

export function useSectionCardState<TSlice>(
  serverSlice: TSlice,
  options: UseSectionCardStateOptions<TSlice> = {},
): SectionCardState<TSlice> {
  const { isEqual = deepEqualSlice, entityKey } = options;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;

  const [state, setState] = useState<{
    draft: TSlice;
    baseline: TSlice;
    entityKey: string | number | null | undefined;
    changeToken: number;
  }>(() => ({
    draft: serverSlice,
    baseline: serverSlice,
    entityKey,
    changeToken: 0,
  }));

  useEffect(() => {
    setState((prev) => {
      const entityChanged = prev.entityKey !== entityKey;
      const eq = isEqualRef.current;
      if (!entityChanged && eq(prev.baseline, serverSlice)) return prev;
      const next = reconcileSectionCardSync({
        draft: prev.draft,
        baseline: prev.baseline,
        nextServer: serverSlice,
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
  }, [serverSlice, entityKey]);

  const setDraft = useCallback((next: TSlice | ((prev: TSlice) => TSlice)) => {
    setState((prev) => {
      const resolved = typeof next === "function" ? (next as (p: TSlice) => TSlice)(prev.draft) : next;
      if (Object.is(resolved, prev.draft)) return prev;
      return { ...prev, draft: resolved, changeToken: prev.changeToken + 1 };
    });
  }, []);

  const patchDraft = useCallback((patch: Partial<TSlice>) => {
    setState((prev) => ({
      ...prev,
      draft: { ...(prev.draft as Record<string, unknown>), ...(patch as Record<string, unknown>) } as TSlice,
      changeToken: prev.changeToken + 1,
    }));
  }, []);

  const reset = useCallback(() => {
    setState((prev) => ({
      ...prev,
      draft: prev.baseline,
      changeToken: prev.changeToken + 1,
    }));
  }, []);

  const commit = useCallback((savedSlice: TSlice, submittedEntityKey?: string | number | null) => {
    setState((prev) => reconcileSectionCardCommit(prev, savedSlice, submittedEntityKey));
  }, []);

  const dirty = !isEqual(state.draft, state.baseline);
  useKeepViewAlive(dirty, "dirty");

  return {
    draft: state.draft,
    baseline: state.baseline,
    dirty,
    changeToken: state.changeToken,
    setDraft,
    patchDraft,
    reset,
    commit,
  };
}

export interface CardSaveBarProps {
  dirty: boolean;
  saving?: boolean;
  canSave?: boolean;
  mode?: "edit" | "create";
  saveLabel?: string;
  saveConfirmLabel?: string;
  resetLabel?: string;
  resetConfirmLabel?: string;
  cancelLabel?: string;
  onSave: () => void | Promise<void>;
  onReset?: () => void;
  onCancel?: () => void;
  /** Change counter or field dependency; changing it auto-disarms two-click confirmation. */
  changeToken?: unknown;
  /** Optional explicit override; defaults to global `UiPreferences.confirmBeforeSave !== false`. */
  confirmBeforeSave?: boolean;
  /** Auto-disarm timeout in milliseconds (default 4000). */
  confirmTimeoutMs?: number;
  className?: string;
}

export function CardSaveBar({
  dirty,
  saving = false,
  canSave = true,
  mode = "edit",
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
  confirmTimeoutMs = 4000,
  className = "",
}: CardSaveBarProps) {
  useUiLocale();
  useKeepViewAlive(dirty, "dirty");
  const { preferences } = useUiPreferences();
  const barRef = useRef<HTMLDivElement | null>(null);
  const [armed, setArmed] = useState<CardSaveArmedAction | null>(null);
  const prevTokenRef = useRef(changeToken);

  const requireConfirm =
    mode !== "create" &&
    (confirmBeforeSave !== undefined ? confirmBeforeSave : preferences.confirmBeforeSave !== false);

  // Auto-disarm when continuing edits (changeToken changes), dirty clears, saving starts, or confirm disabled.
  useEffect(() => {
    const tokenChanged = !Object.is(prevTokenRef.current, changeToken);
    prevTokenRef.current = changeToken;
    if (armed !== null && (tokenChanged || !dirty || saving || !requireConfirm || (armed === "save" && !canSave))) {
      setArmed(null);
    }
  }, [armed, changeToken, dirty, saving, canSave, requireConfirm]);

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

  const handleAction = (action: CardSaveArmedAction) => {
    if (saving) return;
    if (action === "save" && (!canSave || (mode === "edit" && !dirty))) return;
    if (action === "reset" && (!dirty || !onReset)) return;
    const step = stepTwoClickConfirm(armed, action, requireConfirm);
    setArmed(step.nextArmed);
    if (step.execute === "save") {
      void onSave();
    } else if (step.execute === "reset") {
      onReset?.();
    }
  };

  if (mode === "create") {
    const createText = saveLabel ?? tr("shared.config.create", "创建");
    return (
      <div
        ref={barRef}
        className={`spc-save-bar${className ? ` ${className}` : ""}`}
        data-mode="create"
        data-armed="none"
      >
        {onCancel && (
          <Button size="small" disabled={saving} onClick={onCancel}>
            {cancelLabel ?? tr("shared.action.cancel", "取消")}
          </Button>
        )}
        <Button
          size="small"
          variant="primary"
          busy={saving}
          disabled={!canSave}
          onClick={() => handleAction("save")}
        >
          {createText}
        </Button>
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
      className={`spc-save-bar${className ? ` ${className}` : ""}`}
      data-mode="edit"
      data-armed={armed ?? "none"}
    >
      {onReset && (
        <Button
          size="small"
          className={`spc-reset-btn${resetArmed ? " is-armed" : ""}`}
          disabled={!dirty || saving}
          data-confirm-armed={resetArmed ? "true" : "false"}
          onClick={() => handleAction("reset")}
        >
          {requireConfirm ? (
            <span className="spc-confirm-label-stack">
              <span className="spc-confirm-label" data-active={resetArmed ? "false" : "true"} aria-hidden={resetArmed || undefined}>
                {idleReset}
              </span>
              <span className="spc-confirm-label" data-active={resetArmed ? "true" : "false"} aria-hidden={!resetArmed || undefined}>
                {confirmReset}
              </span>
            </span>
          ) : (
            idleReset
          )}
        </Button>
      )}
      <Button
        size="small"
        variant="primary"
        className={`spc-save-btn${saveArmed ? " is-armed" : ""}`}
        busy={saving}
        disabled={!dirty || !canSave}
        data-confirm-armed={saveArmed ? "true" : "false"}
        onClick={() => handleAction("save")}
      >
        {requireConfirm ? (
          <span className="spc-confirm-label-stack">
            <span className="spc-confirm-label" data-active={saveArmed ? "false" : "true"} aria-hidden={saveArmed || undefined}>
              {idleSave}
            </span>
            <span className="spc-confirm-label" data-active={saveArmed ? "true" : "false"} aria-hidden={!saveArmed || undefined}>
              {confirmSave}
            </span>
          </span>
        ) : (
          idleSave
        )}
      </Button>
      <span className="sr-only" role="status" aria-live="polite">
        {saveArmed ? confirmSave : resetArmed ? confirmReset : ""}
      </span>
    </div>
  );
}
