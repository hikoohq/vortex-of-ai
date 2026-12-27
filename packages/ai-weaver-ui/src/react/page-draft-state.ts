import type { ReactElement } from "react";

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

/** Recognises rendered elements without loading React into this pure module. */
function isElement(value: unknown): value is ReactElement {
  return typeof value === "object" && value !== null && "$$typeof" in value;
}

/** Structural equality for page draft slices (primitives, arrays, Date, Set, Map, plain objects) and rendered elements. */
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
  if (isElement(a) || isElement(b)) {
    // Development builds also hang their owner on an element, so only what it draws is compared.
    return isElement(a) && isElement(b) && a.type === b.type && a.key === b.key &&
      deepEqualSlice(a.props, b.props);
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

export interface PageDraftMergeResult<TDraft> {
  readonly draft: TDraft;
  readonly synced: boolean;
  readonly conflictedKeys?: readonly string[];
}

export interface PageDraftSyncInput<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly nextServer: TDraft;
  readonly entityChanged: boolean;
  readonly isEqual?: (a: TDraft, b: TDraft) => boolean;
  readonly mergeDraft?: (input: {
    readonly draft: TDraft;
    readonly baseline: TDraft;
    readonly nextServer: TDraft;
  }) => PageDraftMergeResult<TDraft>;
}

export interface PageDraftSyncOutput<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly dirty: boolean;
  readonly synced: boolean;
  readonly conflictedKeys?: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Reconciles a page's aggregated local draft against a refreshed server snapshot:
 * - On entity switch (`entityChanged`): always resets `draft` and `baseline` to `nextServer`.
 * - When clean (`draft` equals previous `baseline`): adopts `nextServer` silently.
 * - When dirty: for plain-object drafts performs field-level three-way merge so untouched fields
 *   follow `nextServer`, locally-only edited fields keep `draft`, and dual-edited fields keep
 *   local `draft` while reporting `conflictedKeys`. Non-object drafts preserve the whole `draft`.
 */
export function reconcilePageDraftSync<TDraft>({
  draft,
  baseline,
  nextServer,
  entityChanged,
  isEqual = deepEqualSlice,
  mergeDraft,
}: PageDraftSyncInput<TDraft>): PageDraftSyncOutput<TDraft> {
  if (entityChanged) {
    return { draft: nextServer, baseline: nextServer, dirty: false, synced: true };
  }
  const wasClean = isEqual(draft, baseline);
  if (wasClean) {
    const changed = !isEqual(baseline, nextServer);
    return { draft: nextServer, baseline: nextServer, dirty: false, synced: changed };
  }
  if (mergeDraft) {
    const merged = mergeDraft({ draft, baseline, nextServer });
    return {
      draft: merged.draft,
      baseline: nextServer,
      dirty: !isEqual(merged.draft, nextServer),
      synced: merged.synced,
      ...(merged.conflictedKeys && merged.conflictedKeys.length > 0
        ? { conflictedKeys: merged.conflictedKeys }
        : {}),
    };
  }
  if (isPlainRecord(draft) && isPlainRecord(baseline) && isPlainRecord(nextServer)) {
    const keys = new Set<string>([
      ...Object.keys(draft),
      ...Object.keys(baseline),
      ...Object.keys(nextServer),
    ]);
    const merged: Record<string, unknown> = {};
    const conflictedKeys: string[] = [];
    let anyMergedFromServer = false;

    for (const key of keys) {
      const inDraft = Object.prototype.hasOwnProperty.call(draft, key);
      const inBase = Object.prototype.hasOwnProperty.call(baseline, key);
      const inNext = Object.prototype.hasOwnProperty.call(nextServer, key);
      const localChanged = inDraft !== inBase || (inDraft && !deepEqualSlice(draft[key], baseline[key]));
      const serverChanged = inNext !== inBase || (inNext && !deepEqualSlice(nextServer[key], baseline[key]));

      if (!localChanged) {
        if (inNext) merged[key] = nextServer[key];
        if (serverChanged) anyMergedFromServer = true;
      } else if (!serverChanged) {
        if (inDraft) merged[key] = draft[key];
      } else {
        const sameTarget = inDraft === inNext && (!inDraft || deepEqualSlice(draft[key], nextServer[key]));
        if (inDraft) merged[key] = draft[key];
        if (!sameTarget) conflictedKeys.push(key);
      }
    }

    const nextDraft = anyMergedFromServer ? (merged as TDraft) : draft;
    return {
      draft: nextDraft,
      baseline: nextServer,
      dirty: !isEqual(nextDraft, nextServer),
      synced: anyMergedFromServer,
      ...(conflictedKeys.length > 0 ? { conflictedKeys } : {}),
    };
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
  readonly conflictedKeys?: readonly string[];
}

export function pruneResolvedConflicts<TDraft>(
  conflictedKeys: readonly string[] | undefined,
  draft: TDraft,
  baseline: TDraft,
): string[] {
  if (!conflictedKeys || conflictedKeys.length === 0) return [];
  if (!isPlainRecord(draft) || !isPlainRecord(baseline)) return [...conflictedKeys];
  return conflictedKeys.filter((key) => {
    const inDraft = Object.prototype.hasOwnProperty.call(draft, key);
    const inBase = Object.prototype.hasOwnProperty.call(baseline, key);
    return inDraft !== inBase || (inDraft && !deepEqualSlice(draft[key], baseline[key]));
  });
}

export function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  return la.length === lb.length && la.every((v, i) => v === lb[i]);
}

/**
 * Applies a save acknowledgement to page draft state:
 * - Ignores `undefined` calls so unsent local edits are never marked clean.
 * - Ignores stale acknowledgements whose `submittedEntityKey` does not match the active entity.
 * - When `submittedDraft` is supplied, fields not modified further while the save was in flight
 *   adopt the server's normalized `savedDraft` values (e.g. expanded `~/` paths), while any
 *   post-submit local edits are preserved.
 */
export function reconcilePageDraftCommit<TDraft>(
  prev: PageDraftCommitState<TDraft>,
  savedDraft: TDraft,
  submittedEntityKey?: string | number | null,
  submittedDraft?: TDraft,
): PageDraftCommitState<TDraft> {
  if (savedDraft === undefined) return prev;
  if (submittedEntityKey !== undefined && !Object.is(submittedEntityKey, prev.entityKey)) return prev;

  let nextDraft = prev.draft;
  if (submittedDraft !== undefined) {
    if (isPlainRecord(prev.draft) && isPlainRecord(submittedDraft) && isPlainRecord(savedDraft)) {
      const keys = new Set<string>([
        ...Object.keys(prev.draft),
        ...Object.keys(submittedDraft),
        ...Object.keys(savedDraft),
      ]);
      const merged: Record<string, unknown> = {};
      let changed = false;
      for (const key of keys) {
        const inCur = Object.prototype.hasOwnProperty.call(prev.draft, key);
        const inSub = Object.prototype.hasOwnProperty.call(submittedDraft, key);
        const inSaved = Object.prototype.hasOwnProperty.call(savedDraft, key);
        const editedAfterSubmit =
          inCur !== inSub || (inCur && !deepEqualSlice(prev.draft[key], submittedDraft[key]));
        if (editedAfterSubmit) {
          if (inCur) merged[key] = prev.draft[key];
        } else {
          if (inSaved) merged[key] = savedDraft[key];
          if (inCur !== inSaved || (inSaved && !deepEqualSlice(prev.draft[key], savedDraft[key]))) {
            changed = true;
          }
        }
      }
      if (changed) nextDraft = merged as TDraft;
    } else if (deepEqualSlice(prev.draft, submittedDraft)) {
      nextDraft = savedDraft;
    }
  }

  return {
    ...prev,
    draft: nextDraft,
    baseline: savedDraft,
    changeToken: prev.changeToken + 1,
    conflictedKeys: [],
  };
}

export interface UsePageDraftStateOptions<TDraft> {
  isEqual?: (a: TDraft, b: TDraft) => boolean;
  /** Optional custom three-way merge when dirty local state receives a newer server snapshot. */
  mergeDraft?: (input: {
    readonly draft: TDraft;
    readonly baseline: TDraft;
    readonly nextServer: TDraft;
  }) => PageDraftMergeResult<TDraft>;
  /** Entity identity key; changing it resets the draft cleanly to the new entity's server snapshot. */
  entityKey?: string | number | null;
  /** Automatically keep the enclosing embedded view alive while dirty (default true). */
  keepAlive?: boolean;
}

export interface PageDraftState<TDraft> {
  readonly draft: TDraft;
  readonly baseline: TDraft;
  readonly dirty: boolean;
  /** Top-level field keys where both local draft and server changed to different values. */
  readonly conflictedKeys: readonly string[];
  /** Monotonic sequence counter; pass to `<PageSaveBar changeToken={pageDraft.changeToken} />`. */
  readonly changeToken: number;
  setDraft: (next: TDraft | ((prev: TDraft) => TDraft)) => void;
  patchDraft: (patch: Partial<TDraft>) => void;
  /** Reverts `draft` back to `baseline`. */
  reset: () => void;
  /** Advances saved `baseline` to the committed snapshot; ignores stale entity keys, absorbs normalized fields when `submittedDraft` is given, and keeps post-submit edits. */
  commit: (savedDraft: TDraft, submittedEntityKey?: string | number | null, submittedDraft?: TDraft) => void;
  /** Replaces both `draft` and `baseline` immediately. */
  replace: (nextSnapshot: TDraft) => void;
}
