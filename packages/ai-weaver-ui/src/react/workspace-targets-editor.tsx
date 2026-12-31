import { useCallback, useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import {
  hasAsciiWorkspaceSlug,
  resolveDefaultWorkspacesDir,
  suggestWorkspaceRootPath,
  workspaceRootPathKey,
  type WorkspaceCreateTargetInput,
  type WorkspaceInspectTargetsResult,
  type WorkspaceTargetMode,
} from "@hikoo-core/ai-law-contracts";
import { wct } from "../workspace-create-messages.js";
import { useUiBridge, useUiLocale, useUiPreferences } from "./bridge.js";
import { Button } from "./controls.js";
import { dialogStack, ESCAPE_PRIORITY_POPOVER } from "./dialog-stack.js";
import { formatVortexError } from "./errors.js";
import {
  expandDirectoryTilde,
  focusFormField,
  normalizePastedDirectoryPath,
  validateDirectoryPathFormat,
} from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";

export type WorkspaceInspectedTarget = WorkspaceInspectTargetsResult["normalizedTargets"][number];

/** Higher than WorkspaceSelect's inline quick-create card (`ESCAPE_PRIORITY_POPOVER - 1`) so Esc exits location editing first. */
export const WORKSPACE_STORAGE_EDIT_ESCAPE_PRIORITY = ESCAPE_PRIORITY_POPOVER;

export interface WorkspaceTargetsInspectionState {
  loading: boolean;
  result: WorkspaceInspectTargetsResult | null;
  error: string | null;
}

export interface WorkspaceTargetsEditorProps {
  id?: string;
  /** Target project / code directory paths (0 = blank workspace, 1+ = single or multi-root). */
  paths: readonly string[];
  onPathsChange: (nextPaths: string[]) => void;
  /** How Hikoo should handle selected targets. Default "isolated-copy". */
  targetMode: WorkspaceTargetMode;
  onTargetModeChange: (mode: WorkspaceTargetMode) => void;
  /** Optional one-off parent directory override for Hikoo's managed workspace storage. */
  storageParentDir: string;
  onStorageParentDirChange: (nextDir: string) => void;
  /** Workspace name or ID seed used to preview `<storageParentDir>/<slug>`. */
  nameOrIdSeed: string;
  /** Existing registered workspace root paths for slug collision preview (-2/-3). */
  existingRootPaths?: readonly string[];
  /** Optional inspect override; defaults to `bridge.invoke("workspaces.inspectTargets", ...)`. */
  onInspectTargets?: (input: {
    paths: string[];
    mode: WorkspaceTargetMode;
    storageParentDir?: string;
  }) => Promise<WorkspaceInspectTargetsResult>;
  /** Fires whenever live inspection state changes. */
  onInspectionChange?: (state: WorkspaceTargetsInspectionState) => void;
  /** Fires with a derived default workspace name whenever targets or inspection update. */
  onSuggestedName?: (suggestedName: string) => void;
  /** Optional controlled value for the manual path input (syncs typed & pasted pending text). */
  inputValue?: string;
  /** Fires whenever the manual path input changes (typing, paste, or cleared after adding). */
  onInputValueChange?: (nextValue: string) => void;
  /** Compact density for inline WorkspaceSelect quick-create card. */
  compact?: boolean;
  disabled?: boolean;
}

function normalizePathSlashes(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const isUnc = trimmed.startsWith("\\\\");
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (isUnc) normalized = "//" + normalized.replace(/^\/+/, "");
  if (/^[A-Za-z]:\/$/.test(normalized) || normalized === "/") return normalized;
  return normalized.replace(/\/+$/, "");
}

function inferFallbackPlatform(): string | undefined {
  if (typeof navigator !== "undefined" && typeof navigator.platform === "string") {
    if (/mac/i.test(navigator.platform)) return "darwin";
    if (/win/i.test(navigator.platform)) return "win32";
  }
  if (typeof process !== "undefined" && typeof process.platform === "string") {
    return process.platform;
  }
  return undefined;
}

function targetMatchKey(rawPath: string, platform?: string): string {
  const clean = normalizePathSlashes(rawPath);
  if (!clean) return "";
  const effectivePlatform = platform ?? inferFallbackPlatform();
  if (effectivePlatform) return workspaceRootPathKey(clean, effectivePlatform);
  if (/^(?:[A-Za-z]:\/|\/\/)/.test(clean)) return clean.normalize("NFC").toLowerCase();
  return clean.normalize("NFC").replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/, "$1");
}

function baseNameOfPath(rawPath: string): string {
  const normalized = normalizePathSlashes(rawPath);
  if (!normalized || normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return "";
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

function isValidInspectResult(value: unknown): value is WorkspaceInspectTargetsResult {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<WorkspaceInspectTargetsResult>;
  return Array.isArray(candidate.normalizedTargets) && Array.isArray(candidate.errors) && Array.isArray(candidate.warnings);
}

/** Derives a friendly workspace display name from selected target directories and optional inspection results. */
export function deriveWorkspaceNameFromTargets(
  paths: readonly string[],
  inspection?: WorkspaceInspectTargetsResult | null,
  platform?: string,
): string {
  if (paths.length === 0) return "";
  const byKey = new Map<string, WorkspaceInspectedTarget>();
  for (const row of inspection?.normalizedTargets ?? []) {
    byKey.set(targetMatchKey(row.sourcePath, platform), row);
  }
  const labels: string[] = [];
  for (const raw of paths) {
    const row = byKey.get(targetMatchKey(raw, platform));
    const label = baseNameOfPath(raw) || row?.suggestedName || "";
    if (label) labels.push(label);
  }
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} + ${labels[1]}`;
  return `${labels[0]} + ${labels[1]} (+${labels.length - 2})`;
}

/** Resolves the effective physical target count and direct in-place preview path after alias deduplication. */
export function resolveEffectiveTargetPreview(
  paths: readonly string[],
  inspection: WorkspaceInspectTargetsResult | null,
  targetMode: WorkspaceTargetMode,
): {
  effectiveCount: number;
  isDirectSingleInPlace: boolean;
  directInPlacePath: string | null;
  mergedAliasesToSingle: boolean;
} {
  const normalized = inspection?.normalizedTargets ?? null;
  const effectiveCount = normalized ? normalized.length : paths.length;
  const isDirectSingleInPlace = effectiveCount === 1 && targetMode === "in-place";
  const directInPlacePath = isDirectSingleInPlace ? (normalized?.[0]?.sourcePath ?? paths[0] ?? null) : null;
  const mergedAliasesToSingle = Boolean(normalized && paths.length > 1 && normalized.length === 1);
  return { effectiveCount, isDirectSingleInPlace, directInPlacePath, mergedAliasesToSingle };
}

/** Returns true when selected targets still have blocking errors or unresolved nested overlaps. */
export function hasBlockingTargetIssues(
  inspection: WorkspaceInspectTargetsResult | null,
  targetsCount: number,
): boolean {
  if (targetsCount === 0 || !inspection) return false;
  if (inspection.errors.length > 0) return true;
  return inspection.normalizedTargets.some((row) => Boolean(row.parentSourcePath));
}

/** Localizes structured inspectTargets row errors so English UI never leaks raw Chinese messages (M-13b). */
export function formatInspectTargetError(
  error: Pick<WorkspaceInspectTargetsResult["errors"][number], "code" | "message">,
): string {
  if (error.code === "TARGET_PROTECTED") return wct("targets.err.protected");
  return error.message || wct("targets.err.targetErrors");
}

/** Returns the exact blocking error message (or null) when validating selected targets before submission. */
export function getTargetsBlockingError(
  state: WorkspaceTargetsInspectionState,
  targetsCount: number,
): string | null {
  if (targetsCount === 0) return null;
  if (state.loading) return wct("targets.err.waitInspect");
  if (state.error) return wct("targets.inspectFailed", { error: state.error });
  if (!state.result) return null;
  if (state.result.errors.length > 0) {
    return formatInspectTargetError(state.result.errors[0]);
  }
  if (state.result.normalizedTargets.some((row) => Boolean(row.parentSourcePath))) {
    return wct("targets.err.unresolvedOverlap");
  }
  return null;
}

/** Converges nested selection to keep the parent directory and drop any selected paths nested under it. */
export function convergeKeepParentOnly(
  paths: readonly string[],
  inspection: WorkspaceInspectTargetsResult,
  parentSourcePath: string,
  platform?: string,
): string[] {
  const parentKey = targetMatchKey(parentSourcePath, platform);
  const nestedKeys = new Set<string>();
  for (const row of inspection.normalizedTargets) {
    if (row.parentSourcePath && targetMatchKey(row.parentSourcePath, platform) === parentKey) {
      nestedKeys.add(targetMatchKey(row.sourcePath, platform));
    }
  }
  return paths.filter((p) => !nestedKeys.has(targetMatchKey(p, platform)));
}

/** Converges nested selection to drop the parent directory and keep selected child directories (plus optional extra children). */
export function convergeKeepChildrenOnly(
  paths: readonly string[],
  parentSourcePath: string,
  chosenChildPaths?: readonly string[],
  platform?: string,
): string[] {
  const parentKey = targetMatchKey(parentSourcePath, platform);
  const next: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    const key = targetMatchKey(p, platform);
    if (key === parentKey || seen.has(key)) continue;
    seen.add(key);
    next.push(p);
  }
  for (const child of chosenChildPaths ?? []) {
    const key = targetMatchKey(child, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(child);
  }
  return next;
}

/** Replaces an aggregate folder entry with explicitly selected child repository paths, preserving order and deduplicating. */
export function convergeExpandAggregate(
  paths: readonly string[],
  aggregateSourcePath: string,
  selectedChildPaths: readonly string[],
  platform?: string,
): string[] {
  if (selectedChildPaths.length === 0) return [...paths];
  const aggKey = targetMatchKey(aggregateSourcePath, platform);
  const childSet = new Set(selectedChildPaths.map((c) => targetMatchKey(c, platform)));
  const out: string[] = [];
  const seen = new Set<string>();
  let inserted = false;
  for (const p of paths) {
    const key = targetMatchKey(p, platform);
    if (key === aggKey) {
      if (!inserted) {
        inserted = true;
        for (const child of selectedChildPaths) {
          const ck = targetMatchKey(child, platform);
          if (!ck || seen.has(ck)) continue;
          seen.add(ck);
          out.push(child);
        }
      }
      continue;
    }
    if (childSet.has(key)) {
      if (!seen.has(key)) {
        seen.add(key);
        out.push(p);
      }
      continue;
    }
    if (!seen.has(key)) {
      seen.add(key);
      out.push(p);
    }
  }
  if (!inserted) {
    for (const child of selectedChildPaths) {
      const ck = targetMatchKey(child, platform);
      if (!ck || seen.has(ck)) continue;
      seen.add(ck);
      out.push(child);
    }
  }
  return out;
}

export interface PendingTargetInputResolution {
  expanded: string;
  error: string | null;
  duplicate: boolean;
}

/**
 * Resolves an unsubmitted manual target path (typed or pasted without pressing Enter):
 * returns `null` for blank input, normalizes quotes/tilde, validates absolute path format,
 * and detects duplicates against `currentPaths` (macOS `/var` <-> `/private/var` aware).
 */
export function resolvePendingTargetInput(
  rawInput: string,
  currentPaths: readonly string[],
  options?: { homeDir?: string; platform?: string },
): PendingTargetInputResolution | null {
  const cleaned = normalizePastedDirectoryPath(rawInput);
  const expanded = expandDirectoryTilde(cleaned, options?.homeDir, true, options?.platform).trim();
  if (!expanded) return null;
  const error = validateDirectoryPathFormat(expanded, options?.homeDir, options?.platform);
  if (error) {
    return { expanded, error, duplicate: false };
  }
  const key = targetMatchKey(expanded, options?.platform);
  const duplicate = currentPaths.some((p) => targetMatchKey(p, options?.platform) === key);
  return { expanded, error: null, duplicate };
}

/** Converts selected paths into structured `WorkspaceCreateTargetInput[]` for `workspaces.create` / `workspaces.quickCreate`. */
export function buildWorkspaceCreateTargetsPayload(paths: readonly string[]): WorkspaceCreateTargetInput[] {
  return paths
    .map((p) => p.trim())
    .filter(Boolean)
    .map((sourcePath) => ({ sourcePath }));
}

const FOLDER_ICON = (
  <svg
    className="sp-wstargets-icon"
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4.8 5.5h5l2 2h7.4a1.8 1.8 0 0 1 1.8 1.8v7.9a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 17.2V7.3a1.8 1.8 0 0 1 1.8-1.8Z" />
  </svg>
);

const ALERT_ICON = (
  <svg
    className="sp-wstargets-xvol-icon"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M10.3 4.3 2.6 18a1.9 1.9 0 0 0 1.7 2.8h15.4a1.9 1.9 0 0 0 1.7-2.8L13.7 4.3a1.9 1.9 0 0 0-3.4 0Z" />
    <path d="M12 9.5v4.5" />
    <circle cx="12" cy="17" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

/**
 * Inverted workspace target selector for TODO #11:
 * - Target project / code directories (0, 1, or multi-root) as primary input
 * - Live `workspaces.inspectTargets` disambiguation + Rule A / Rule B 1-click convergence
 * - Default isolated CoW copy mode vs explicit secondary in-place mode
 * - Demoted system storage location hint line with optional one-off location override
 */
export function WorkspaceTargetsEditor({
  id,
  paths,
  onPathsChange,
  targetMode,
  onTargetModeChange,
  storageParentDir,
  onStorageParentDirChange,
  nameOrIdSeed,
  existingRootPaths = [],
  onInspectTargets,
  onInspectionChange,
  onSuggestedName,
  inputValue,
  onInputValueChange,
  compact = false,
  disabled = false,
}: WorkspaceTargetsEditorProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences } = useUiPreferences();
  const baseId = useId();
  const fieldId = id ?? `${baseId}-target-input`;

  const homeDir = bridge?.homeDir;
  const platform = bridge?.platform;
  const canPickDir = typeof bridge?.chooseDirectory === "function";

  const [uncontrolledManualInput, setUncontrolledManualInput] = useState("");
  const isInputControlled = inputValue !== undefined;
  const manualInput = isInputControlled ? inputValue : uncontrolledManualInput;
  const [inputError, setInputError] = useState<string | null>(null);
  const [inspectState, setInspectState] = useState<WorkspaceTargetsInspectionState>({
    loading: false,
    result: null,
    error: null,
  });
  const [expandedAggregates, setExpandedAggregates] = useState<Record<string, boolean>>({});
  const [aggregateChecks, setAggregateChecks] = useState<Record<string, Record<string, boolean>>>({});
  const [editingStorage, setEditingStorage] = useState(false);
  const [storageDraft, setStorageDraft] = useState("");
  const [storageDraftError, setStorageDraftError] = useState<string | null>(null);
  const changeStorageBtnRef = useRef<HTMLButtonElement | null>(null);
  const storageEditRef = useRef<HTMLDivElement | null>(null);
  const storageInputRef = useRef<HTMLInputElement | null>(null);

  const reqSeqRef = useRef(0);
  const lastResultRef = useRef<WorkspaceInspectTargetsResult | null>(null);
  const onInspectionChangeRef = useRef(onInspectionChange);
  onInspectionChangeRef.current = onInspectionChange;
  const onSuggestedNameRef = useRef(onSuggestedName);
  onSuggestedNameRef.current = onSuggestedName;
  const onInspectTargetsRef = useRef(onInspectTargets);
  onInspectTargetsRef.current = onInspectTargets;
  const onInputValueChangeRef = useRef(onInputValueChange);
  onInputValueChangeRef.current = onInputValueChange;

  const updateManualInput = (nextValue: string) => {
    if (!isInputControlled) {
      setUncontrolledManualInput(nextValue);
    }
    onInputValueChangeRef.current?.(nextValue);
  };

  useEffect(() => {
    if (!manualInput && inputError) {
      setInputError(null);
    }
  }, [manualInput, inputError]);

  const effectiveDefaultDir = useMemo(
    () => resolveDefaultWorkspacesDir(preferences.defaultWorkspacesDir, homeDir, platform),
    [preferences.defaultWorkspacesDir, homeDir, platform],
  );
  const customStorage = storageParentDir.trim();
  const effectiveParentDir = customStorage || effectiveDefaultDir;

  const pathsKey = paths.join("\0");
  const hasInspectBackend = Boolean(onInspectTargets || bridge?.invoke);

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    if (paths.length === 0 || !hasInspectBackend) {
      lastResultRef.current = null;
      const idle: WorkspaceTargetsInspectionState = { loading: false, result: null, error: null };
      setInspectState(idle);
      onInspectionChangeRef.current?.(idle);
      return () => {
        reqSeqRef.current += 1;
      };
    }

    const loadingState: WorkspaceTargetsInspectionState = {
      loading: true,
      result: lastResultRef.current,
      error: null,
    };
    setInspectState(loadingState);
    onInspectionChangeRef.current?.(loadingState);

    const runInspect = async () => {
      try {
        const payload = {
          paths: [...paths],
          mode: targetMode,
          ...(customStorage ? { storageParentDir: customStorage } : {}),
        };
        const raw = onInspectTargetsRef.current
          ? await onInspectTargetsRef.current(payload)
          : await bridge!.invoke<WorkspaceInspectTargetsResult>("workspaces.inspectTargets", payload);
        if (seq !== reqSeqRef.current) return;
        if (!isValidInspectResult(raw)) {
          lastResultRef.current = null;
          const invalid: WorkspaceTargetsInspectionState = {
            loading: false,
            result: null,
            error: wct("targets.err.invalidInspect"),
          };
          setInspectState(invalid);
          onInspectionChangeRef.current?.(invalid);
          return;
        }
        lastResultRef.current = raw;
        const next: WorkspaceTargetsInspectionState = { loading: false, result: raw, error: null };
        setInspectState(next);
        onInspectionChangeRef.current?.(next);
        const suggested = deriveWorkspaceNameFromTargets(paths, raw, platform);
        if (suggested) onSuggestedNameRef.current?.(suggested);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        lastResultRef.current = null;
        const next: WorkspaceTargetsInspectionState = {
          loading: false,
          result: null,
          error: formatVortexError(err),
        };
        setInspectState(next);
        onInspectionChangeRef.current?.(next);
      }
    };

    void runInspect();
    return () => {
      reqSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathsKey, targetMode, effectiveParentDir, hasInspectBackend, bridge, platform]);

  // Seed aggregate child repo selections when aggregate rows appear
  useEffect(() => {
    const result = inspectState.result;
    if (!result) return;
    const selectedKeys = new Set(paths.map((p) => targetMatchKey(p, platform)));
    setAggregateChecks((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const row of result.normalizedTargets) {
        if (row.relation !== "aggregate-parent" || !row.childRepos?.length) continue;
        const aggKey = targetMatchKey(row.sourcePath, platform);
        if (next[aggKey]) continue;
        const hasOverlapChild = row.childRepos.some((c) => selectedKeys.has(targetMatchKey(c.sourcePath, platform)));
        const map: Record<string, boolean> = {};
        for (const child of row.childRepos) {
          map[child.sourcePath] = hasOverlapChild
            ? selectedKeys.has(targetMatchKey(child.sourcePath, platform))
            : true;
        }
        next[aggKey] = map;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [inspectState.result, paths, platform]);

  const trimmedSeed = nameOrIdSeed.trim();
  const isDynamicAuto = Boolean(trimmedSeed) && !hasAsciiWorkspaceSlug(trimmedSeed);
  const effectivePreview = useMemo(
    () => resolveEffectiveTargetPreview(paths, inspectState.result, targetMode),
    [paths, inspectState.result, targetMode],
  );
  const { isDirectSingleInPlace, directInPlacePath, effectiveCount, mergedAliasesToSingle } = effectivePreview;
  const activeCrossVolume =
    targetMode === "isolated-copy" &&
    paths.length > 0 &&
    inspectState.result?.crossVolume &&
    inspectState.result.crossVolume.crossVolumeSourcePaths.length > 0
      ? inspectState.result.crossVolume
      : null;
  const actionsStale = disabled || inspectState.loading;

  const previewStoragePath = useMemo(() => {
    if (isDynamicAuto) {
      const windows =
        platform === "win32" || (platform === undefined && /^(?:[a-z]:|\\\\)/i.test(effectiveParentDir));
      const sep = windows ? "\\" : "/";
      const base = effectiveParentDir.replace(/[\\/]+$/, "");
      return `${base}${sep}${wct("targets.storage.dynamicSlug")}`;
    }
    return suggestWorkspaceRootPath(effectiveParentDir, trimmedSeed, {
      existingPaths: existingRootPaths,
      platform,
    });
  }, [effectiveParentDir, existingRootPaths, isDynamicAuto, platform, trimmedSeed]);

  const inspectedByKey = useMemo(() => {
    const map = new Map<string, WorkspaceInspectedTarget>();
    for (const row of inspectState.result?.normalizedTargets ?? []) {
      map.set(targetMatchKey(row.sourcePath, platform), row);
    }
    return map;
  }, [inspectState.result, platform]);

  const errorsByKey = useMemo(() => {
    const map = new Map<string, WorkspaceInspectTargetsResult["errors"][number]>();
    for (const err of inspectState.result?.errors ?? []) {
      map.set(targetMatchKey(err.sourcePath, platform), err);
    }
    return map;
  }, [inspectState.result, platform]);

  const appendTargetPath = (rawPath: string) => {
    const resolved = resolvePendingTargetInput(rawPath, paths, { homeDir, platform });
    if (!resolved) return;
    if (resolved.error) {
      setInputError(resolved.error);
      toast.push({ tone: "error", text: resolved.error });
      focusFormField(fieldId);
      return;
    }
    if (resolved.duplicate) {
      const dupMsg = wct("targets.err.duplicatePath");
      setInputError(dupMsg);
      toast.push({ tone: "error", text: dupMsg });
      focusFormField(fieldId);
      return;
    }
    const next = [...paths, resolved.expanded];
    updateManualInput("");
    setInputError(null);
    onPathsChange(next);
    const suggested = deriveWorkspaceNameFromTargets(next, null, platform);
    if (suggested) onSuggestedNameRef.current?.(suggested);
  };

  const handleChooseTargetDir = async () => {
    if (!bridge?.chooseDirectory || disabled) return;
    const chosen = await bridge
      .chooseDirectory({
        title: wct("targets.chooseTitle"),
        defaultPath: paths.at(-1) || homeDir || undefined,
      })
      .catch(() => null);
    if (chosen) {
      appendTargetPath(chosen);
    }
  };

  const handleRemoveTarget = (targetPath: string) => {
    if (disabled) return;
    const key = targetMatchKey(targetPath, platform);
    const next = paths.filter((p) => targetMatchKey(p, platform) !== key);
    setInputError(null);
    onPathsChange(next);
  };

  const handleInputPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = disabled ? "" : event.clipboardData?.getData("text") ?? "";
    if (!pasted) return;
    event.preventDefault();
    const cleaned = normalizePastedDirectoryPath(pasted);
    const expanded = expandDirectoryTilde(cleaned, homeDir, false, platform);
    updateManualInput(expanded);
    setInputError(null);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      appendTargetPath(manualInput);
    }
  };

  const applyStorageParentDir = (rawDir: string, restoreFocus = false) => {
    const clean = rawDir.trim();
    const sameAsDefault =
      Boolean(clean) &&
      Boolean(effectiveDefaultDir) &&
      targetMatchKey(clean, platform) === targetMatchKey(effectiveDefaultDir, platform);
    onStorageParentDirChange(sameAsDefault ? "" : clean);
    setEditingStorage(false);
    setStorageDraftError(null);
    if (restoreFocus) {
      changeStorageBtnRef.current?.focus({ preventScroll: true });
    }
  };

  const cancelStorageEdit = useCallback(
    (restoreFocus = false) => {
      setEditingStorage(false);
      setStorageDraft(customStorage);
      setStorageDraftError(null);
      if (restoreFocus) {
        changeStorageBtnRef.current?.focus({ preventScroll: true });
      }
    },
    [customStorage],
  );

  useEffect(() => {
    if (isDirectSingleInPlace && editingStorage) {
      setEditingStorage(false);
      setStorageDraftError(null);
    }
  }, [isDirectSingleInPlace, editingStorage]);

  useEffect(() => {
    if (!editingStorage) return;
    storageInputRef.current?.focus({ preventScroll: true });
  }, [editingStorage]);

  useEffect(() => {
    if (!editingStorage) return;
    return dialogStack.registerEscapeInterceptor(
      () => storageEditRef.current,
      () => {
        if (disabled) return true;
        cancelStorageEdit(true);
        return true;
      },
      WORKSPACE_STORAGE_EDIT_ESCAPE_PRIORITY,
    );
  }, [editingStorage, disabled, cancelStorageEdit]);

  const handleChooseStorageParent = async () => {
    if (disabled) return;
    if (canPickDir && bridge?.chooseDirectory) {
      const chosen = await bridge
        .chooseDirectory({
          title: wct("targets.storage.chooseTitle"),
          defaultPath: effectiveParentDir,
          createDirectory: true,
        })
        .catch(() => null);
      if (chosen) applyStorageParentDir(chosen);
      return;
    }
    setStorageDraft(customStorage);
    setStorageDraftError(null);
    setEditingStorage(true);
  };

  const handleApplyStorageDraft = () => {
    const trimmed = expandDirectoryTilde(normalizePastedDirectoryPath(storageDraft), homeDir, true, platform).trim();
    if (!trimmed) {
      applyStorageParentDir("", true);
      return;
    }
    const formatErr = validateDirectoryPathFormat(trimmed, homeDir, platform);
    if (formatErr) {
      setStorageDraftError(formatErr);
      toast.push({ tone: "error", text: formatErr });
      focusFormField(`${fieldId}-storage`);
      return;
    }
    applyStorageParentDir(trimmed, true);
  };

  const handleQuickSwitchStorage = (targetDir: string) => {
    if (actionsStale) return;
    applyStorageParentDir(targetDir);
  };

  const rootModeAttr = isDirectSingleInPlace
    ? "in-place"
    : customStorage
      ? "custom"
      : isDynamicAuto
        ? "auto-dynamic"
        : "auto";

  return (
    <div
      className={`sp-wstargets${compact ? " sp-wstargets--compact" : ""}`}
      data-ws-targets-editor=""
    >
      {/* 1. Primary section: Target project / code directories */}
      <div className="sp-wstargets-section">
        <div className="sp-wstargets-head">
          <div className="sp-wstargets-head-left">
            <label className={compact ? "sp-wsselect-create-label" : "sp-field-label"} htmlFor={fieldId}>
              {wct("targets.label")}
            </label>
            <span className="sp-wstargets-count" data-ws-targets-count={paths.length}>
              {paths.length === 0
                ? wct("targets.countEmpty")
                : wct("targets.countSome", { count: paths.length })}
            </span>
          </div>
          {canPickDir && (
            <Button
              size="small"
              variant={paths.length === 0 ? "primary" : "quiet"}
              disabled={disabled}
              data-action="choose-workspace-target"
              onClick={() => void handleChooseTargetDir()}
            >
              {wct("targets.chooseFolder")}
            </Button>
          )}
        </div>

        <div className="sp-wstargets-add-row">
          <input
            id={fieldId}
            type="text"
            className="sp-input sp-input--mono sp-wstargets-add-input"
            value={manualInput}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder={wct("targets.inputPlaceholder")}
            aria-label={wct("targets.label")}
            aria-invalid={Boolean(inputError) || undefined}
            aria-describedby={`${fieldId}-err`}
            onChange={(event) => {
              updateManualInput(expandDirectoryTilde(event.target.value, homeDir, false, platform));
              if (inputError) setInputError(null);
            }}
            onPaste={handleInputPaste}
            onKeyDown={handleInputKeyDown}
          />
          <Button
            size="small"
            variant="quiet"
            disabled={disabled || !manualInput.trim()}
            data-action="add-workspace-target"
            onClick={() => appendTargetPath(manualInput)}
          >
            {wct("targets.addBtn")}
          </Button>
        </div>
        <p
          id={`${fieldId}-err`}
          className={`sp-field-slot sp-field-slot--1${inputError ? " sp-field-error" : " sp-field-slot--empty"}`}
          data-state={inputError ? "error" : "empty"}
          aria-live="polite"
          aria-atomic="true"
          title={inputError ?? undefined}
        >
          {inputError ?? null}
        </p>

        {paths.length === 0 ? (
          <p className="sp-wstargets-empty" data-ws-targets-empty="">
            {wct("targets.emptyHint")}
          </p>
        ) : (
          <div className="sp-wstargets-list" role="list">
            {paths.map((targetPath) => {
              const key = targetMatchKey(targetPath, platform);
              const row = inspectedByKey.get(key);
              const rowErr = errorsByKey.get(key);
              const isOverlap = Boolean(row?.parentSourcePath);
              const parentRow = row?.parentSourcePath
                ? inspectedByKey.get(targetMatchKey(row.parentSourcePath, platform))
                : undefined;
              const isAggregate = row?.relation === "aggregate-parent" && Boolean(row.childRepos?.length);
              const aggKey = row ? targetMatchKey(row.sourcePath, platform) : key;
              const aggHasSelectedChild = Boolean(
                isAggregate &&
                  inspectState.result?.normalizedTargets.some(
                    (other) =>
                      other.parentSourcePath && targetMatchKey(other.parentSourcePath, platform) === aggKey,
                  ),
              );
              const aggExpanded = Boolean(expandedAggregates[aggKey] || aggHasSelectedChild);
              const aggMap = aggregateChecks[aggKey] ?? {};
              const checkedChildPaths = (row?.childRepos ?? [])
                .filter((child) => aggMap[child.sourcePath])
                .map((child) => child.sourcePath);

              const badgeText = rowErr
                ? wct("targets.badge.error")
                : isOverlap
                  ? wct("targets.badge.overlap")
                  : row?.relation === "monorepo-parent"
                    ? wct("targets.badge.monorepo")
                    : isAggregate
                      ? wct("targets.badge.aggregate", { count: row?.childRepos?.length ?? 0 })
                      : row?.isGitRepo
                        ? wct("targets.badge.git")
                        : row
                          ? wct("targets.badge.folder")
                          : null;

              const badgeTone = rowErr
                ? "error"
                : isOverlap
                  ? "warn"
                  : row?.isGitRepo || isAggregate
                    ? "accent"
                    : "neutral";

              return (
                <div
                  key={targetPath}
                  role="listitem"
                  data-ws-target-row=""
                  data-target-relation={row?.relation ?? (rowErr ? "error" : "pending")}
                  className={[
                    "sp-wstargets-item",
                    rowErr ? "is-error" : "",
                    isOverlap ? "is-overlap" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <div className="sp-wstargets-item-main">
                    <div className="sp-wstargets-item-head">
                      {FOLDER_ICON}
                      <span className="sp-wstargets-item-name" title={targetPath}>
                        {baseNameOfPath(targetPath) || targetPath}
                      </span>
                      {row?.suggestedName && (
                        <span
                          className="sp-wstargets-slug sp-mono"
                          title={wct("targets.targetNamePreview", { name: row.suggestedName })}
                        >
                          → {row.suggestedName}
                        </span>
                      )}
                      {badgeText && (
                        <span className={`sp-wstargets-badge sp-wstargets-badge--${badgeTone}`}>
                          {badgeText}
                        </span>
                      )}
                      {targetMode === "isolated-copy" && row?.crossVolume && !rowErr && (
                        <span
                          className="sp-wstargets-badge sp-wstargets-badge--warn"
                          data-ws-target-cross-volume=""
                        >
                          {wct("targets.badge.crossVolume")}
                        </span>
                      )}
                      <button
                        type="button"
                        className="sp-wstargets-remove"
                        disabled={disabled}
                        aria-label={wct("targets.remove", { path: targetPath })}
                        onClick={() => handleRemoveTarget(targetPath)}
                      >
                        ×
                      </button>
                    </div>

                    <div className="sp-wstargets-item-path sp-mono" title={targetPath}>
                      {targetPath}
                    </div>

                    {rowErr && (
                      <div className="sp-wstargets-callout sp-wstargets-callout--error" role="alert">
                        <span>{formatInspectTargetError(rowErr)}</span>
                        {rowErr.code === "TARGET_GIT_POINTER" && targetMode === "isolated-copy" && (
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={disabled}
                            onClick={() => onTargetModeChange("in-place")}
                          >
                            {wct("targets.action.switchInPlace")}
                          </Button>
                        )}
                      </div>
                    )}

                    {/* Rule A: Nested inside selected Git parent */}
                    {isOverlap && row?.parentSourcePath && inspectState.result && row.relation === "nested-in-git-parent" && (
                      <div className="sp-wstargets-callout sp-wstargets-callout--warn" role="status">
                        <p className="sp-wstargets-callout-text">
                          {row.conflictNote || wct("targets.overlapGitNote")}
                        </p>
                        <div className="sp-wstargets-callout-actions">
                          <Button
                            size="small"
                            variant="primary"
                            disabled={actionsStale}
                            data-action="converge-keep-parent"
                            onClick={() => {
                              if (actionsStale) return;
                              onPathsChange(
                                convergeKeepParentOnly(paths, inspectState.result!, row.parentSourcePath!, platform),
                              );
                            }}
                          >
                            {wct("targets.action.keepParentRecommended")}
                          </Button>
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={actionsStale}
                            data-action="converge-keep-child"
                            onClick={() => {
                              if (actionsStale) return;
                              onPathsChange(convergeKeepChildrenOnly(paths, row.parentSourcePath!, undefined, platform));
                            }}
                          >
                            {wct("targets.action.keepChildOnly")}
                          </Button>
                        </div>
                      </div>
                    )}

                    {/* Rule B (child side): Nested inside selected aggregate / non-git parent */}
                    {isOverlap &&
                      row?.parentSourcePath &&
                      inspectState.result &&
                      row.relation !== "nested-in-git-parent" && (
                        <div className="sp-wstargets-callout sp-wstargets-callout--warn" role="status">
                          <p className="sp-wstargets-callout-text">
                            {row.conflictNote || wct("targets.overlapAggregateNote")}
                          </p>
                          <div className="sp-wstargets-callout-actions">
                            <Button
                              size="small"
                              variant="primary"
                              disabled={actionsStale}
                              data-action="converge-keep-selected-children"
                              onClick={() => {
                                if (actionsStale) return;
                                onPathsChange(
                                  convergeKeepChildrenOnly(paths, row.parentSourcePath!, undefined, platform),
                                );
                              }}
                            >
                              {wct("targets.action.keepSelectedChildrenRecommended")}
                            </Button>
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={actionsStale}
                              data-action="converge-keep-aggregate"
                              onClick={() => {
                                if (actionsStale) return;
                                onPathsChange(
                                  convergeKeepParentOnly(
                                    paths,
                                    inspectState.result!,
                                    parentRow?.sourcePath ?? row.parentSourcePath!,
                                    platform,
                                  ),
                                );
                              }}
                            >
                              {wct("targets.action.keepAggregateOnly")}
                            </Button>
                          </div>
                        </div>
                      )}

                    {/* Rule B (parent side): Aggregate folder with >=2 independent child Git repos */}
                    {isAggregate && row?.childRepos && row.childRepos.length >= 2 && (
                      <div className="sp-wstargets-aggregate">
                        <div className="sp-wstargets-aggregate-head">
                          <span className="sp-wstargets-aggregate-text">
                            {wct("targets.aggregate.summary", { count: row.childRepos.length })}
                          </span>
                          <button
                            type="button"
                            className="sp-wstargets-link-btn"
                            aria-expanded={aggExpanded}
                            onClick={() =>
                              setExpandedAggregates((prev) => ({ ...prev, [aggKey]: !aggExpanded }))
                            }
                          >
                            {aggExpanded ? wct("targets.aggregate.collapse") : wct("targets.aggregate.expand")}
                          </button>
                        </div>

                        {aggExpanded && (
                          <div className="sp-wstargets-aggregate-body">
                            <div className="sp-wstargets-aggregate-list">
                              {row.childRepos.map((child) => (
                                <label key={child.sourcePath} className="sp-wstargets-child-check">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(aggMap[child.sourcePath])}
                                    disabled={disabled}
                                    onChange={(e) =>
                                      setAggregateChecks((prev) => ({
                                        ...prev,
                                        [aggKey]: {
                                          ...(prev[aggKey] ?? {}),
                                          [child.sourcePath]: e.target.checked,
                                        },
                                      }))
                                    }
                                  />
                                  <span className="sp-wstargets-child-name">{child.name}</span>
                                  <span className="sp-wstargets-child-path sp-mono" title={child.sourcePath}>
                                    {child.sourcePath}
                                  </span>
                                </label>
                              ))}
                            </div>
                            <div className="sp-wstargets-callout-actions">
                              <Button
                                size="small"
                                variant="primary"
                                disabled={actionsStale || checkedChildPaths.length === 0}
                                data-action="expand-aggregate-children"
                                onClick={() => {
                                  if (actionsStale) return;
                                  onPathsChange(
                                    convergeExpandAggregate(paths, row.sourcePath, checkedChildPaths, platform),
                                  );
                                }}
                              >
                                {wct("targets.aggregate.apply", { count: checkedChildPaths.length })}
                              </Button>
                              {aggHasSelectedChild && inspectState.result && (
                                <Button
                                  size="small"
                                  variant="quiet"
                                  disabled={actionsStale}
                                  onClick={() => {
                                    if (actionsStale) return;
                                    onPathsChange(
                                      convergeKeepParentOnly(paths, inspectState.result!, row.sourcePath, platform),
                                    );
                                  }}
                                >
                                  {wct("targets.action.keepAggregateOnly")}
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {inspectState.loading && !inspectState.result && (
          <p className="sp-wstargets-status" role="status">
            {wct("targets.inspecting")}
          </p>
        )}

        {inspectState.error && (
          <p className="sp-wstargets-inline-err" role="alert">
            {wct("targets.inspectFailed", { error: inspectState.error })}
          </p>
        )}

        {inspectState.result && inspectState.result.warnings.length > 0 && (
          <div className="sp-wstargets-warnings" role="status">
            {inspectState.result.warnings.map((w, idx) => (
              <p key={`${idx}-${w}`} className="sp-wstargets-warning-line">
                {w}
              </p>
            ))}
          </div>
        )}
      </div>

      {/* 2. Mode selection (only relevant when >= 1 target folder is selected) */}
      {paths.length > 0 && (
        <div className="sp-wstargets-section">
          <span className={compact ? "sp-wsselect-create-label" : "sp-field-label"}>
            {wct("targets.mode.label")}
          </span>
          <div className="sp-wstargets-modes" role="radiogroup" aria-label={wct("targets.mode.label")}>
            <button
              type="button"
              role="radio"
              aria-checked={targetMode === "isolated-copy"}
              disabled={disabled}
              data-ws-target-mode="isolated-copy"
              className={`sp-wstargets-mode${targetMode === "isolated-copy" ? " is-selected" : ""}`}
              onClick={() => onTargetModeChange("isolated-copy")}
            >
              <span className="sp-wstargets-mode-head">
                <span className="sp-wstargets-radio-dot" aria-hidden="true" />
                <span className="sp-wstargets-mode-title">{wct("targets.mode.isolatedTitle")}</span>
                <span className="sp-wstargets-badge sp-wstargets-badge--accent">
                  {wct("targets.mode.isolatedTag")}
                </span>
              </span>
              <span className="sp-wstargets-mode-desc">{wct("targets.mode.isolatedDesc")}</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={targetMode === "in-place"}
              disabled={disabled}
              data-ws-target-mode="in-place"
              className={`sp-wstargets-mode${targetMode === "in-place" ? " is-selected" : ""}`}
              onClick={() => onTargetModeChange("in-place")}
            >
              <span className="sp-wstargets-mode-head">
                <span className="sp-wstargets-radio-dot" aria-hidden="true" />
                <span className="sp-wstargets-mode-title">{wct("targets.mode.inPlaceTitle")}</span>
              </span>
              <span className="sp-wstargets-mode-desc">
                {effectiveCount === 1
                  ? wct("targets.mode.inPlaceSingleDesc")
                  : wct("targets.mode.inPlaceMultiDesc")}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* 3. Demoted system storage location hint line */}
      <div className="sp-wstargets-storage" data-root-mode={rootModeAttr}>
        {isDirectSingleInPlace ? (
          <>
            <div className="sp-wstargets-storage-line">
              <span className="sp-wstargets-storage-label">{wct("targets.storage.directInPlace")}</span>
              <code
                className="sp-wstargets-storage-path sp-mono"
                data-ws-storage-preview=""
                title={directInPlacePath ?? paths[0]}
              >
                {directInPlacePath ?? paths[0]}
              </code>
            </div>
            {mergedAliasesToSingle && (
              <p className="sp-wstargets-storage-note" data-ws-merged-inplace-hint="">
                {wct("targets.storage.directInPlaceMergedHint")}
              </p>
            )}
          </>
        ) : (
          <>
            <div className="sp-wstargets-storage-line">
              <span className="sp-wstargets-storage-label">{wct("targets.storage.willCreateAt")}</span>
              <code
                className="sp-wstargets-storage-path sp-mono"
                data-ws-storage-preview=""
                title={previewStoragePath}
              >
                {previewStoragePath}
              </code>
              <span className="sp-wstargets-storage-actions">
                <button
                  ref={changeStorageBtnRef}
                  type="button"
                  className="sp-wstargets-link-btn"
                  disabled={disabled}
                  data-action="change-workspace-storage"
                  onClick={() => void handleChooseStorageParent()}
                >
                  {wct("targets.storage.changeBtn")}
                </button>
                {customStorage && (
                  <button
                    type="button"
                    className="sp-wstargets-link-btn"
                    disabled={disabled}
                    data-action="reset-workspace-storage"
                    onClick={() => applyStorageParentDir("")}
                  >
                    {wct("targets.storage.resetBtn")}
                  </button>
                )}
              </span>
            </div>

            {editingStorage && (
              <>
                <div ref={storageEditRef} className="sp-wstargets-storage-edit">
                  <input
                    ref={storageInputRef}
                    id={`${fieldId}-storage`}
                    type="text"
                    className="sp-input sp-input--mono sp-wstargets-storage-input"
                    value={storageDraft}
                    disabled={disabled}
                    aria-invalid={Boolean(storageDraftError) || undefined}
                    aria-describedby={`${fieldId}-storage-err`}
                    placeholder={wct("targets.storage.customInputPlaceholder")}
                    aria-label={wct("targets.storage.chooseTitle")}
                    onChange={(e) => {
                      setStorageDraft(expandDirectoryTilde(e.target.value, homeDir, false, platform));
                      setStorageDraftError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        handleApplyStorageDraft();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelStorageEdit(true);
                      }
                    }}
                  />
                  <Button size="small" variant="primary" disabled={disabled} onClick={handleApplyStorageDraft}>
                    {wct("targets.storage.applyBtn")}
                  </Button>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={disabled}
                    onClick={() => cancelStorageEdit(true)}
                  >
                    {wct("targets.storage.cancelBtn")}
                  </Button>
                </div>
                <p
                  id={`${fieldId}-storage-err`}
                  className={`sp-field-slot sp-field-slot--1${storageDraftError ? " sp-field-error" : " sp-field-slot--empty"}`}
                  data-state={storageDraftError ? "error" : "empty"}
                  aria-live="polite"
                  aria-atomic="true"
                  title={storageDraftError ?? undefined}
                >
                  {storageDraftError ?? null}
                </p>
              </>
            )}

            {activeCrossVolume && (
              <div
                className="sp-wstargets-callout sp-wstargets-callout--warn sp-wstargets-xvol"
                role="status"
                data-ws-cross-volume=""
                data-multi-volume={activeCrossVolume.multipleSourceVolumes ? "true" : "false"}
              >
                <div className="sp-wstargets-xvol-head">
                  {ALERT_ICON}
                  <span className="sp-wstargets-xvol-title">{wct("targets.crossVolume.title")}</span>
                </div>
                <p className="sp-wstargets-callout-text">
                  {activeCrossVolume.multipleSourceVolumes
                    ? wct("targets.crossVolume.multiDesc")
                    : wct("targets.crossVolume.singleDesc")}
                </p>

                {activeCrossVolume.multipleSourceVolumes ? (
                  <ul className="sp-wstargets-xvol-volumes">
                    {activeCrossVolume.volumes.map((vol) => {
                      const count = vol.sourcePaths.length;
                      const countLabel =
                        count === 1
                          ? wct("targets.crossVolume.volumeCountOne")
                          : wct("targets.crossVolume.volumeCountMany", { count });
                      const isRecommended =
                        !vol.matchesStorage &&
                        Boolean(vol.suggestedStorageParentDir) &&
                        vol.suggestedStorageParentDir === activeCrossVolume.suggestedStorageParentDir;
                      return (
                        <li key={vol.volumeRoot} className="sp-wstargets-xvol-volume" data-ws-cross-volume-row="">
                          <div className="sp-wstargets-xvol-volume-meta">
                            <code className="sp-wstargets-xvol-root sp-mono" title={vol.volumeRoot}>
                              {vol.volumeRoot}
                            </code>
                            <span className="sp-wstargets-xvol-count">{countLabel}</span>
                            {vol.matchesStorage && (
                              <span className="sp-wstargets-badge sp-wstargets-badge--neutral">
                                {wct("targets.crossVolume.volumeCurrent")}
                              </span>
                            )}
                            {!vol.matchesStorage && !vol.suggestedStorageParentDir && (
                              <span className="sp-wstargets-xvol-readonly">
                                {wct("targets.crossVolume.volumeReadonly")}
                              </span>
                            )}
                          </div>
                          {!vol.matchesStorage && vol.suggestedStorageParentDir && (
                            <Button
                              size="small"
                              variant={isRecommended ? "primary" : "quiet"}
                              disabled={actionsStale}
                              className="sp-wstargets-xvol-btn"
                              data-action="switch-same-volume-storage"
                              data-target-storage={vol.suggestedStorageParentDir}
                              onClick={() => handleQuickSwitchStorage(vol.suggestedStorageParentDir!)}
                            >
                              {isRecommended
                                ? wct("targets.crossVolume.switchToRecommended", {
                                    dir: vol.suggestedStorageParentDir,
                                  })
                                : wct("targets.crossVolume.switchTo", { dir: vol.suggestedStorageParentDir })}
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : activeCrossVolume.suggestedStorageParentDir ? (
                  <div className="sp-wstargets-callout-actions">
                    <Button
                      size="small"
                      variant="primary"
                      disabled={actionsStale}
                      className="sp-wstargets-xvol-btn"
                      data-action="switch-same-volume-storage"
                      data-target-storage={activeCrossVolume.suggestedStorageParentDir}
                      onClick={() => handleQuickSwitchStorage(activeCrossVolume.suggestedStorageParentDir!)}
                    >
                      {wct("targets.crossVolume.switchTo", {
                        dir: activeCrossVolume.suggestedStorageParentDir,
                      })}
                    </Button>
                  </div>
                ) : (
                  <p className="sp-wstargets-callout-text">{wct("targets.crossVolume.readonlyHint")}</p>
                )}
              </div>
            )}

            {!compact && !customStorage && (
              <p className="sp-wstargets-storage-note">{wct("targets.storage.defaultHint")}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
