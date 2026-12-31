import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import {
  workspaceRootPathKey,
  type WorkspaceCreateTargetInput,
  type WorkspaceInspectTargetsResult,
  type WorkspaceTargetMode,
} from "@hikoo-core/ai-law-contracts";
import { slugifyHikooId, validateHikooIdInput } from "../hikoo-id.js";
import { tr } from "../i18n.js";
import { wct } from "../workspace-create-messages.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { dialogStack, ESCAPE_PRIORITY_POPOVER, moveDialogFocusFromAnchor } from "./dialog-stack.js";
import { TokenListInput } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { Field, focusFormField } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";
import { ResourceIdField } from "./resource-id-field.js";
import {
  buildWorkspaceCreateTargetsPayload,
  getTargetsBlockingError,
  resolveEffectiveTargetPreview,
  resolvePendingTargetInput,
  WorkspaceTargetsEditor,
  type WorkspaceTargetsInspectionState,
} from "./workspace-targets-editor.js";

export interface WorkspaceOption {
  id: string;
  name: string;
  rootPath: string;
  description?: string;
  /** User's private local tags (我的标签). */
  userTags?: readonly string[];
  /** Effective archived state (explicit workspace.archived or inferred from bound group). */
  archived?: boolean;
  /** True when this workspace is bound to a project group. */
  hasGroup?: boolean;
  /** Bound project group display name if any. */
  groupName?: string;
  /** Bound project group lifecycle if any. */
  groupLifecycle?: "active" | "paused" | "completed";
  /** Optional registered Git repo count. */
  repoCount?: number;
  /** True when the registered directory is missing on disk. */
  rootMissing?: boolean;
  disabled?: boolean;
}

export interface WorkspaceQuickCreateInput {
  name: string;
  rootPath?: string;
  id?: string;
  tags?: string[];
  targets?: WorkspaceCreateTargetInput[];
  targetMode?: WorkspaceTargetMode;
  storageParentDir?: string;
}

export interface WorkspaceQuickCreateResult {
  id: string;
  name?: string;
  rootPath?: string;
}

export interface WorkspaceTagBucket {
  name: string;
  count: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const RECENT_WORKSPACES_STORAGE_KEY = "hikoo.recentWorkspaces.v1";
export const WORKSPACE_CREATE_CARD_ESCAPE_PRIORITY = ESCAPE_PRIORITY_POPOVER - 1;
const MAX_RECENT_WORKSPACES = 20;
const MAX_VISIBLE_ROW_TAGS = 3;
const MAX_COLLAPSED_FILTER_TAGS = 6;

function resolveStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return null;
}

/** Reads the local MRU list of recently used workspace IDs (most recent first). */
export function readRecentWorkspaceIds(storage?: StorageLike | null): string[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(RECENT_WORKSPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const clean = item.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= MAX_RECENT_WORKSPACES) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Records a workspace ID at the head of the local MRU list. */
export function recordRecentWorkspace(workspaceId: string, storage?: StorageLike | null): string[] {
  const clean = workspaceId.trim();
  const prev = readRecentWorkspaceIds(storage);
  if (!clean) return prev;
  const next = [clean, ...prev.filter((id) => id !== clean)].slice(0, MAX_RECENT_WORKSPACES);
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(RECENT_WORKSPACES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore quota / privacy mode write errors.
    }
  }
  return next;
}

/** Normalizes a filesystem path for duplicate workspace detection across slashes/trailing separators. */
export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const isUnc = trimmed.startsWith("\\\\");
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (isUnc) normalized = "//" + normalized.replace(/^\/+/, "");
  if (/^[A-Za-z]:\/$/.test(normalized)) return normalized;
  if (normalized === "/") return "/";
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

/** Canonicalizes a path for duplicate-directory matching (including macOS/Windows NFC + casefold and /private/{var,tmp,etc} aliases). */
export function workspacePathMatchKey(rawPath: string, platform?: string): string {
  const normalized = normalizeWorkspacePath(rawPath);
  if (!normalized) return "";
  const effectivePlatform = platform ?? inferFallbackPlatform();
  if (effectivePlatform) return workspaceRootPathKey(normalized, effectivePlatform);
  if (/^(?:[A-Za-z]:\/|\/\/)/.test(normalized)) return normalized.normalize("NFC").toLowerCase();
  return normalized.normalize("NFC").replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/, "$1");
}

/** Finds an existing registered workspace matching `rootPath` (normalized with macOS symlink alias folding). */
export function findWorkspaceByRootPath(
  options: readonly WorkspaceOption[],
  rootPath: string,
  platform?: string,
): WorkspaceOption | undefined {
  const target = workspacePathMatchKey(rootPath, platform);
  if (!target) return undefined;
  return options.find((opt) => workspacePathMatchKey(opt.rootPath, platform) === target);
}

/** Derives a human-readable workspace display name from a chosen directory path. */
export function deriveWorkspaceNameFromPath(rootPath: string): string {
  const normalized = normalizeWorkspacePath(rootPath);
  if (!normalized || normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return "";
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/**
 * Derives a compliant Hikoo kebab-case workspace ID from a name using the shared
 * `slugifyHikooId` rules (including reserved-name avoidance, collision suffixing,
 * and deterministic `ws-xxxx` fallback for non-ASCII names).
 */
export function deriveWorkspaceIdFromName(
  name: string,
  existingIds?: readonly string[] | ReadonlySet<string>,
): string {
  if (!name.trim()) return "";
  return slugifyHikooId(name, { fallbackPrefix: "ws", existingIds });
}

/** Formats a root path compactly (tildifying homeDir and middle-truncating long middle segments). */
export function compactWorkspacePath(rootPath: string, homeDir?: string, maxLen = 46): string {
  const clean = rootPath.trim();
  if (!clean) return "";
  let display = clean;
  if (homeDir) {
    const base = normalizeWorkspacePath(homeDir);
    const norm = normalizeWorkspacePath(clean);
    if (base && base !== "/" && (norm === base || norm.startsWith(`${base}/`))) {
      display = norm === base ? "~" : `~${norm.slice(base.length)}`;
    }
  } else {
    display = display.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
  }
  if (display.length <= maxLen) return display;
  const sep = display.includes("\\") && !display.includes("/") ? "\\" : "/";
  const parts = display.split(sep).filter(Boolean);
  if (parts.length >= 3) {
    const lead = display.startsWith("~") ? "~" : display.startsWith("/") ? `/${parts[0]}` : parts[0];
    const tail = parts.slice(-2).join(sep);
    const joined = `${lead}${sep}…${sep}${tail}`;
    if (joined.length <= maxLen) return joined;
    const shortTail = `${lead}${sep}…${sep}${parts[parts.length - 1]}`;
    if (shortTail.length <= maxLen) return shortTail;
  }
  const keepEnd = Math.max(12, Math.floor((maxLen - 1) * 0.65));
  const keepStart = Math.max(6, maxLen - 1 - keepEnd);
  return `${display.slice(0, keepStart)}…${display.slice(-keepEnd)}`;
}

function cleanUserTags(option: Pick<WorkspaceOption, "userTags">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of option.userTags ?? []) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/** Collects tag buckets with counts from workspace options. */
export function collectWorkspaceTags(
  options: readonly WorkspaceOption[],
  { includeArchived = false }: { includeArchived?: boolean } = {},
): WorkspaceTagBucket[] {
  const counts = new Map<string, number>();
  for (const opt of options) {
    if (!includeArchived && opt.archived) continue;
    for (const tag of cleanUserTags(opt)) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-Hans-CN"));
}

export interface WorkspaceFilterParams {
  query?: string;
  tag?: string;
  recentIds?: readonly string[];
  showArchived?: boolean;
}

export interface WorkspaceFilterResult {
  visible: WorkspaceOption[];
  activeTotal: number;
  archivedTotal: number;
  archivedMatchCount: number;
}

function matchesWorkspaceFilter(opt: WorkspaceOption, needle: string, wantedTag: string): boolean {
  const tags = cleanUserTags(opt);
  if (wantedTag && !tags.includes(wantedTag)) return false;
  if (!needle) return true;
  const hay = [opt.name, opt.id, opt.rootPath, opt.description, opt.groupName, ...tags]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(needle);
}

/**
 * Filters and sorts workspaces:
 * - Default hides archived workspaces unless `showArchived` is true;
 * - Always places active workspaces ahead of archived workspaces (archived sink softly to bottom);
 * - Pins recently used workspaces to the top within the same archive partition.
 */
export function filterAndSortWorkspaces(
  options: readonly WorkspaceOption[],
  { query = "", tag = "", recentIds = [], showArchived = false }: WorkspaceFilterParams = {},
): WorkspaceFilterResult {
  const needle = query.trim().toLowerCase();
  const wantedTag = tag.trim();
  const recentRank = new Map<string, number>();
  recentIds.forEach((id, idx) => {
    if (!recentRank.has(id)) recentRank.set(id, idx);
  });

  let activeTotal = 0;
  let archivedTotal = 0;
  let archivedMatchCount = 0;
  const matched: WorkspaceOption[] = [];

  for (const opt of options) {
    const isArchived = Boolean(opt.archived);
    if (isArchived) archivedTotal += 1;
    else activeTotal += 1;
    if (!matchesWorkspaceFilter(opt, needle, wantedTag)) continue;
    if (isArchived) {
      archivedMatchCount += 1;
      if (!showArchived) continue;
    }
    matched.push(opt);
  }

  matched.sort((a, b) => {
    const archDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
    if (archDiff !== 0) return archDiff;
    const ra = recentRank.get(a.id);
    const rb = recentRank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.name.localeCompare(b.name, "zh-Hans-CN");
  });

  return { visible: matched, activeTotal, archivedTotal, archivedMatchCount };
}

/** Pure check for whether a workspace dropdown option cannot be directly selected. */
export function isWorkspaceOptionDisabled(
  option: Pick<WorkspaceOption, "disabled" | "archived">,
  disallowArchivedSelection = false,
): boolean {
  return Boolean(option.disabled || (disallowArchivedSelection && option.archived));
}

/** Pure check for whether picking `entry` succeeds and therefore cancels any open inline quick-create card. */
export function shouldExitQuickCreateOnWorkspacePick(
  entry: WorkspaceOption | null | undefined,
  disallowArchivedSelection = false,
): boolean {
  if (entry === undefined) return false;
  if (entry === null) return true;
  return !isWorkspaceOptionDisabled(entry, disallowArchivedSelection);
}

/** Pure check for whether a duplicate-path match requires explicit user unarchive consent before submitting. */
export function requiresExplicitUnarchiveConfirmation(
  matchedExisting: Pick<WorkspaceOption, "archived"> | undefined,
  disallowArchivedSelection = false,
): boolean {
  return Boolean(disallowArchivedSelection && matchedExisting?.archived);
}

/** Pure guard ensuring a late async unarchive resolution only applies when no newer user intent superseded it. */
export function shouldApplyUnarchiveSelection(startedSeq: number, currentSeq: number): boolean {
  return startedSeq === currentSeq;
}

export interface WorkspaceSelectHandle {
  /** True while the inline quick-create card is currently open. */
  isCreateOpen: () => boolean;
  /**
   * Validates the inline quick-create draft without submitting it.
   * Returns an error message (and displays it inline) when invalid, or `null` when ready to commit.
   */
  validatePendingCreate: () => string | null;
  /**
   * Commits the open inline quick-create card (creating a new workspace or reusing an existing match)
   * and returns the resolved workspace ID, or `null` on validation/creation failure.
   */
  commitPendingCreate: () => Promise<string | null>;
}

export interface WorkspaceSelectProps {
  /** Trigger element ID (for `<Field htmlFor>`). */
  id?: string;
  /** Accessible field label (also rendered inside trigger when `hideLabel` is false). */
  label?: string;
  options: readonly WorkspaceOption[];
  value: string;
  onChange: (workspaceId: string) => void;
  /** Allow clearing selection to `""`. */
  allowEmpty?: boolean;
  emptyLabel?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  /** Hide label text inside the trigger button. Default true. */
  hideLabel?: boolean;
  size?: "default" | "small";
  align?: "start" | "end";
  disabled?: boolean;
  /** True while the workspace list is loading; suppresses empty hints and auto quick-create. */
  loading?: boolean;
  /** Optional custom status text rendered inside the dropdown while `loading` is true. */
  loadingText?: string;
  className?: string;
  emptyHint?: string;
  /** Optional MRU workspace ID list; defaults to localStorage recent list. */
  recentIds?: readonly string[];
  /** Default false: hide archived workspaces until user toggles "显示已归档". */
  defaultShowArchived?: boolean;
  /** Show an always-visible "+ 新建工作区" button next to the selector when `onCreateWorkspace` is supplied. Default true. */
  showQuickCreateButton?: boolean;
  /** Custom label for the quick-create trigger button. */
  createLabel?: string;
  /** Optional root path to prefill when quick-create opens (e.g. handoff draft). */
  initialCreateRootPath?: string;
  /** Incrementing sequence token that programmatically opens the inline quick-create card with `initialCreateRootPath`. */
  openCreateSeq?: number;
  /** Optional inline workspace quick-create handler. */
  onCreateWorkspace?: (input: WorkspaceQuickCreateInput) => Promise<WorkspaceQuickCreateResult>;
  /** Optional target directory inspector override for inline quick-create. */
  onInspectTargets?: (input: {
    paths: string[];
    mode: WorkspaceTargetMode;
    storageParentDir?: string;
  }) => Promise<WorkspaceInspectTargetsResult>;
  /** Optional handler to unarchive an already-registered archived workspace detected by path. */
  onUnarchiveWorkspace?: (workspaceId: string) => Promise<void>;
  /**
   * When true, archived workspaces cannot be selected directly from the dropdown (and cannot be
   * silently auto-unarchived on form submit). If `onUnarchiveWorkspace` is supplied, each archived
   * row shows an explicit "Restore & Select" action; otherwise a restore hint is shown.
   */
  disallowArchivedSelection?: boolean;
  /** Full workspace catalog (including filtered-out items such as already-grouped workspaces) for path collision detection. */
  allWorkspaces?: readonly WorkspaceOption[];
  /** Optional explanation when a directory matches an entry in `allWorkspaces` that is not in `options`. */
  duplicateUnavailableHint?: (existing: WorkspaceOption) => string | null;
  /** Optional imperative handle so parent forms can validate & commit an open inline create card on submit. */
  actionRef?: MutableRefObject<WorkspaceSelectHandle | null>;
}

const CHEVRON = (
  <svg
    className="paper-select-chevron"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const SEARCH_ICON = (
  <svg
    className="sp-wsselect-search-icon"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </svg>
);

const FOLDER_ICON = (
  <svg
    className="sp-wsselect-folder-icon"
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

/**
 * Shared filterable workspace selector with live search, user-tag capsule filter,
 * MRU pinning, default-hidden archived workspaces with 1-click reveal, keyboard navigation,
 * and an inline quick-create card with smart duplicate-directory detection.
 */
export function WorkspaceSelect({
  id,
  label,
  options,
  value,
  onChange,
  allowEmpty = false,
  emptyLabel,
  placeholder,
  searchPlaceholder,
  hideLabel = true,
  size = "default",
  align = "start",
  disabled = false,
  loading = false,
  loadingText,
  className = "",
  emptyHint,
  recentIds: recentIdsProp,
  defaultShowArchived = false,
  showQuickCreateButton = true,
  createLabel,
  initialCreateRootPath,
  openCreateSeq = 0,
  onCreateWorkspace,
  onInspectTargets,
  onUnarchiveWorkspace,
  disallowArchivedSelection = false,
  allWorkspaces,
  duplicateUnavailableHint,
  actionRef,
}: WorkspaceSelectProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState("");
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [showArchived, setShowArchived] = useState(defaultShowArchived);
  const [active, setActive] = useState(0);
  const [storedRecent, setStoredRecent] = useState<string[]>(() => readRecentWorkspaceIds());

  // Inline quick-create state (inverted target-first flow)
  const [createOpen, setCreateOpen] = useState(false);
  const [unarchivingId, setUnarchivingId] = useState<string | null>(null);
  const selectionIntentSeqRef = useRef(0);
  const [draftTargetPaths, setDraftTargetPaths] = useState<string[]>([]);
  const [draftPendingTargetInput, setDraftPendingTargetInput] = useState("");
  const [draftTargetMode, setDraftTargetMode] = useState<WorkspaceTargetMode>("isolated-copy");
  const [draftStorageParentDir, setDraftStorageParentDir] = useState("");
  const [targetInspection, setTargetInspection] = useState<WorkspaceTargetsInspectionState>({
    loading: false,
    result: null,
    error: null,
  });
  const [draftName, setDraftName] = useState("");
  const [draftId, setDraftId] = useState("");
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [nameEdited, setNameEdited] = useState(false);
  const [idEdited, setIdEdited] = useState(false);
  const [createSeq, setCreateSeq] = useState(0);
  const [createSubmitted, setCreateSubmitted] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const pushCreateError = (msg: string) => {
    if (msg) toast.push({ tone: "error", text: msg });
  };

  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const createCardRef = useRef<HTMLDivElement | null>(null);
  const lastOpenCreateSeqRef = useRef(0);
  const autoOpenedEmptyRef = useRef(false);

  const recentIds = recentIdsProp ?? storedRecent;
  const recentSet = useMemo(() => new Set(recentIds), [recentIds]);
  const homeDir = bridge?.homeDir;

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    setActiveTag("");
    setTagsExpanded(false);
    if (restoreFocus) anchorRef.current?.focus();
  };

  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align,
    matchWidth: true,
    minWidth: 380,
  });

  // Intercept Escape inside the inline quick-create card before enclosing LightDialog sees it.
  useEffect(() => {
    if (!createOpen) return;
    return dialogStack.registerEscapeInterceptor(
      () => createCardRef.current,
      () => {
        if (createBusy) return true;
        setCreateOpen(false);
        setCreateSubmitted(false);
        anchorRef.current?.focus();
        return true;
      },
      WORKSPACE_CREATE_CARD_ESCAPE_PRIORITY,
    );
  }, [createOpen, createBusy, anchorRef]);

  useEffect(() => () => {
    selectionIntentSeqRef.current += 1;
  }, []);

  const fieldLabel = label ?? tr("shared.workspace.selectLabel", "选择工作区");
  const resolvedPlaceholder = placeholder ?? emptyLabel ?? tr("shared.workspace.placeholder", "请选择工作区…");
  const resolvedEmptyLabel = emptyLabel ?? tr("shared.workspace.none", "不限工作区");
  const resolvedSearchPlaceholder =
    searchPlaceholder ?? tr("shared.workspace.searchPlaceholder", "搜索工作区名称、ID、路径或标签…");
  const resolvedCreateLabel = createLabel ?? tr("shared.workspace.createBtn", "+ 新建工作区");
  const allLabel = tr("shared.filter.all", "全部");

  const catalogForDedup = allWorkspaces ?? options;
  const existingIds = useMemo(() => new Set(catalogForDedup.map((item) => item.id)), [catalogForDedup]);
  const existingRootPaths = useMemo(
    () => catalogForDedup.map((item) => item.rootPath).filter(Boolean),
    [catalogForDedup],
  );
  const selectableIds = useMemo(() => new Set(options.map((item) => item.id)), [options]);
  const allTagSuggestions = useMemo(
    () => collectWorkspaceTags(catalogForDedup, { includeArchived: true }).map((b) => b.name),
    [catalogForDedup],
  );

  const selected = useMemo(() => options.find((opt) => opt.id === value) ?? null, [options, value]);
  const tagBuckets = useMemo(
    () => collectWorkspaceTags(options, { includeArchived: showArchived }),
    [options, showArchived],
  );
  const { visible, activeTotal, archivedTotal, archivedMatchCount } = useMemo(
    () => filterAndSortWorkspaces(options, { query, tag: activeTag, recentIds, showArchived }),
    [options, query, activeTag, recentIds, showArchived],
  );

  const entries: Array<WorkspaceOption | null> = useMemo(() => {
    const showClear = allowEmpty && !query.trim() && !activeTag;
    return showClear ? [null, ...visible] : [...visible];
  }, [allowEmpty, query, activeTag, visible]);

  const activeIndex = entries.length ? Math.min(Math.max(0, active), entries.length - 1) : -1;

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-opt-index="${activeIndex}"]`);
    node?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  useEffect(() => {
    if (activeTag && !tagBuckets.some((bucket) => bucket.name === activeTag)) {
      setActiveTag("");
    }
  }, [activeTag, tagBuckets]);

  const isEntryDisabled = (entry: WorkspaceOption): boolean =>
    isWorkspaceOptionDisabled(entry, disallowArchivedSelection);

  const openMenu = () => {
    if (disabled) return;
    if (!loading && options.length === 0 && !allowEmpty && onCreateWorkspace) {
      openQuickCreate();
      return;
    }
    setStoredRecent(readRecentWorkspaceIds());
    const idx = entries.findIndex((entry) =>
      entry === null ? value === "" : entry.id === value && !isEntryDisabled(entry),
    );
    if (idx >= 0) {
      setActive(idx);
    } else {
      const firstEnabled = entries.findIndex((entry) => entry === null || !isEntryDisabled(entry));
      setActive(firstEnabled >= 0 ? firstEnabled : 0);
    }
    setOpen(true);
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const openQuickCreate = (prefillPath?: string) => {
    if (disabled || !onCreateWorkspace) return;
    selectionIntentSeqRef.current += 1;
    setOpen(false);
    setQuery("");
    setActiveTag("");
    const seedPath = (prefillPath ?? initialCreateRootPath ?? "").trim();
    const derivedName = seedPath ? deriveWorkspaceNameFromPath(seedPath) : "";
    const derivedId = derivedName ? deriveWorkspaceIdFromName(derivedName, existingIds) : "";
    setDraftTargetPaths(seedPath ? [seedPath] : []);
    setDraftPendingTargetInput("");
    setDraftTargetMode("isolated-copy");
    setDraftStorageParentDir("");
    setTargetInspection({ loading: false, result: null, error: null });
    setDraftName(derivedName);
    setDraftId(derivedId);
    setDraftTags([]);
    setNameEdited(false);
    setIdEdited(false);
    setCreateSubmitted(false);
    setCreateSeq((n) => n + 1);
    setCreateOpen(true);
  };

  const closeQuickCreate = (restoreFocus = false) => {
    if (createBusy) return;
    setCreateOpen(false);
    setCreateSubmitted(false);
    if (restoreFocus) anchorRef.current?.focus();
  };

  useEffect(() => {
    if (!openCreateSeq || openCreateSeq === lastOpenCreateSeqRef.current || !onCreateWorkspace || disabled) return;
    lastOpenCreateSeqRef.current = openCreateSeq;
    openQuickCreate(initialCreateRootPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openCreateSeq, initialCreateRootPath, disabled]);

  useEffect(() => {
    if (options.length > 0 || value) {
      autoOpenedEmptyRef.current = false;
      return;
    }
    if (loading || autoOpenedEmptyRef.current || allowEmpty || disabled || !onCreateWorkspace || createOpen) return;
    autoOpenedEmptyRef.current = true;
    openQuickCreate(initialCreateRootPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, options.length, value, allowEmpty, disabled, Boolean(onCreateWorkspace), createOpen]);

  const handleTargetPathsChange = (nextPaths: string[]) => {
    setDraftTargetPaths(nextPaths);
    if (nextPaths.length === 0) {
      setDraftTargetMode("isolated-copy");
    }
  };

  const handleSuggestedTargetName = (suggestedName: string) => {
    if (!nameEdited && suggestedName) {
      setDraftName(suggestedName);
      if (!idEdited) {
        setDraftId(deriveWorkspaceIdFromName(suggestedName, existingIds));
      }
    }
  };

  const handleDraftNameChange = (nextName: string) => {
    setDraftName(nextName);
    setNameEdited(Boolean(nextName.trim()));
    if (!idEdited) {
      setDraftId(nextName.trim() ? deriveWorkspaceIdFromName(nextName, existingIds) : "");
    }
  };

  const handleDraftIdChange = (nextId: string) => {
    setDraftId(nextId);
    setIdEdited(true);
  };

  const pendingTargetResolution = useMemo(
    () =>
      createOpen
        ? resolvePendingTargetInput(draftPendingTargetInput, draftTargetPaths, {
            homeDir: bridge?.homeDir,
            platform: bridge?.platform,
          })
        : null,
    [createOpen, draftPendingTargetInput, draftTargetPaths, bridge?.homeDir, bridge?.platform],
  );

  const effectiveTargetPaths = useMemo(() => {
    if (!createOpen) return draftTargetPaths;
    if (pendingTargetResolution && !pendingTargetResolution.error && !pendingTargetResolution.duplicate) {
      return [...draftTargetPaths, pendingTargetResolution.expanded];
    }
    return draftTargetPaths;
  }, [createOpen, draftTargetPaths, pendingTargetResolution]);

  const matchedExisting = useMemo(() => {
    if (!createOpen || pendingTargetResolution?.error) return undefined;
    return effectiveTargetPaths.length === 1 && effectiveTargetPaths[0]?.trim()
      ? findWorkspaceByRootPath(catalogForDedup, effectiveTargetPaths[0], bridge?.platform)
      : undefined;
  }, [createOpen, pendingTargetResolution?.error, effectiveTargetPaths, catalogForDedup, bridge?.platform]);
  const matchedSelectable = matchedExisting ? selectableIds.has(matchedExisting.id) : false;
  const matchedUnavailableNote =
    matchedExisting && !matchedSelectable
      ? (duplicateUnavailableHint?.(matchedExisting) ??
        tr("shared.workspace.duplicateUnavailable", "该目录已登记为「{name}」（{id}），当前上下文不可重复绑定。", {
          name: matchedExisting.name,
          id: matchedExisting.id,
        }))
      : null;

  const pick = (entry: WorkspaceOption | null | undefined) => {
    if (entry === undefined || createBusy) return;
    if (!shouldExitQuickCreateOnWorkspacePick(entry, disallowArchivedSelection)) return;
    selectionIntentSeqRef.current += 1;
    if (createOpen) {
      setCreateOpen(false);
      setCreateSubmitted(false);
    }
    if (entry === null) {
      onChange("");
      close(true);
      return;
    }
    if (!recentIdsProp) setStoredRecent(recordRecentWorkspace(entry.id));
    onChange(entry.id);
    close(true);
  };

  const handleUnarchiveAndPick = async (entry: WorkspaceOption) => {
    if (!onUnarchiveWorkspace || unarchivingId || createBusy) return;
    const intentSeq = ++selectionIntentSeqRef.current;
    setUnarchivingId(entry.id);
    try {
      await onUnarchiveWorkspace(entry.id);
      if (!shouldApplyUnarchiveSelection(intentSeq, selectionIntentSeqRef.current)) return;
      setCreateOpen(false);
      setCreateSubmitted(false);
      if (!recentIdsProp) setStoredRecent(recordRecentWorkspace(entry.id));
      onChange(entry.id);
      close(true);
    } catch (err) {
      if (shouldApplyUnarchiveSelection(intentSeq, selectionIntentSeqRef.current)) {
        pushCreateError(formatVortexError(err));
      }
    } finally {
      setUnarchivingId((prev) => (prev === entry.id ? null : prev));
    }
  };

  const handleReuseExisting = async (): Promise<string | null> => {
    if (!matchedExisting || !matchedSelectable || createBusy) return null;
    selectionIntentSeqRef.current += 1;
    setCreateBusy(true);
    try {
      if (matchedExisting.archived && onUnarchiveWorkspace) {
        await onUnarchiveWorkspace(matchedExisting.id);
      }
      if (!recentIdsProp) setStoredRecent(recordRecentWorkspace(matchedExisting.id));
      onChange(matchedExisting.id);
      setCreateOpen(false);
      setCreateSubmitted(false);
      setDraftPendingTargetInput("");
      anchorRef.current?.focus();
      return matchedExisting.id;
    } catch (err) {
      pushCreateError(formatVortexError(err));
      return null;
    } finally {
      setCreateBusy(false);
    }
  };

  const validatePendingCreate = (): string | null => {
    if (!createOpen) return null;
    setCreateSubmitted(true);
    if (pendingTargetResolution?.error) {
      pushCreateError(pendingTargetResolution.error);
      focusFormField(`${baseId}-create-targets`);
      return pendingTargetResolution.error;
    }
    if (matchedExisting) {
      if (matchedSelectable) {
        if (requiresExplicitUnarchiveConfirmation(matchedExisting, disallowArchivedSelection)) {
          const msg = tr(
            "shared.workspace.errArchivedConfirmRequired",
            "该目录对应的工作区已归档，请点击上方「取消归档并选用」恢复后再提交。",
          );
          pushCreateError(msg);
          return msg;
        }
        return null;
      }
      const msg =
        matchedUnavailableNote ??
        tr("shared.workspace.duplicateUnavailable", "该目录已登记为「{name}」（{id}），当前上下文不可重复绑定。", {
          name: matchedExisting.name,
          id: matchedExisting.id,
        });
      pushCreateError(msg);
      return msg;
    }
    const targetBlockingErr = getTargetsBlockingError(targetInspection, draftTargetPaths.length);
    if (targetBlockingErr) {
      pushCreateError(targetBlockingErr);
      return targetBlockingErr;
    }
    const cleanName = draftName.trim();
    if (!cleanName) {
      const msg = tr("shared.workspace.errNameRequired", "请填写工作区名称。");
      pushCreateError(msg);
      focusFormField(`${baseId}-create-name`);
      return msg;
    }
    const idCheck = validateHikooIdInput(draftId, { required: false, existingIds });
    if (!idCheck.valid) {
      pushCreateError(idCheck.message);
      focusFormField(`${baseId}-create-id`);
      return idCheck.message;
    }
    return null;
  };

  const handleSubmitQuickCreate = async (): Promise<string | null> => {
    if (!onCreateWorkspace || createBusy) return null;
    if (validatePendingCreate()) return null;

    const pendingRes = pendingTargetResolution;
    const addedPending = Boolean(pendingRes && !pendingRes.error && !pendingRes.duplicate);
    const effectivePaths = effectiveTargetPaths;
    let effectiveInspection = targetInspection.result;
    if (pendingRes?.duplicate) {
      setDraftPendingTargetInput("");
    }

    const cleanName = draftName.trim();
    const cleanId = draftId.trim();
    const commitPendingIntoDraft = () => {
      if (!addedPending) return;
      setDraftTargetPaths(effectivePaths);
      setDraftPendingTargetInput("");
    };
    setCreateBusy(true);
    try {
      if (addedPending) {
        if (effectivePaths.length === 1 && effectivePaths[0]?.trim()) {
          const dupExisting = findWorkspaceByRootPath(catalogForDedup, effectivePaths[0], bridge?.platform);
          if (dupExisting) {
            commitPendingIntoDraft();
            if (!selectableIds.has(dupExisting.id)) {
              const msg =
                duplicateUnavailableHint?.(dupExisting) ??
                tr("shared.workspace.duplicateUnavailable", "该目录已登记为「{name}」（{id}），当前上下文不可重复绑定。", {
                  name: dupExisting.name,
                  id: dupExisting.id,
                });
              pushCreateError(msg);
            }
            return null;
          }
        }
        const hasInspectBackend = Boolean(onInspectTargets || bridge?.invoke);
        if (hasInspectBackend) {
          const customStorage = draftStorageParentDir.trim();
          const payload = {
            paths: [...effectivePaths],
            mode: draftTargetMode,
            ...(customStorage ? { storageParentDir: customStorage } : {}),
          };
          const raw = onInspectTargets
            ? await onInspectTargets(payload)
            : await bridge!.invoke<WorkspaceInspectTargetsResult>("workspaces.inspectTargets", payload);
          const validInspect =
            Boolean(raw) &&
            typeof raw === "object" &&
            Array.isArray(raw.normalizedTargets) &&
            Array.isArray(raw.errors) &&
            Array.isArray(raw.warnings);
          if (!validInspect) {
            const invalidMsg = wct("targets.err.invalidInspect");
            commitPendingIntoDraft();
            setTargetInspection({ loading: false, result: null, error: invalidMsg });
            pushCreateError(invalidMsg);
            focusFormField(`${baseId}-create-targets`);
            return null;
          }
          const nextState: WorkspaceTargetsInspectionState = { loading: false, result: raw, error: null };
          const blockingErr = getTargetsBlockingError(nextState, effectivePaths.length);
          if (blockingErr) {
            commitPendingIntoDraft();
            setTargetInspection(nextState);
            pushCreateError(blockingErr);
            focusFormField(`${baseId}-create-targets`);
            return null;
          }
          effectiveInspection = raw;
        }
      }

      const targets = buildWorkspaceCreateTargetsPayload(effectivePaths);
      const { isDirectSingleInPlace } = resolveEffectiveTargetPreview(
        effectivePaths,
        effectiveInspection,
        draftTargetMode,
      );
      const effectiveStorageParentDir = !isDirectSingleInPlace ? draftStorageParentDir.trim() : "";
      const created = await onCreateWorkspace({
        name: cleanName,
        ...(cleanId ? { id: cleanId } : {}),
        ...(targets.length ? { targets, targetMode: draftTargetMode } : {}),
        ...(effectiveStorageParentDir ? { storageParentDir: effectiveStorageParentDir } : {}),
        ...(draftTags.length ? { tags: draftTags } : {}),
      });
      selectionIntentSeqRef.current += 1;
      if (!recentIdsProp) setStoredRecent(recordRecentWorkspace(created.id));
      onChange(created.id);
      setCreateOpen(false);
      setCreateSubmitted(false);
      setDraftPendingTargetInput("");
      anchorRef.current?.focus();
      return created.id;
    } catch (err) {
      commitPendingIntoDraft();
      pushCreateError(formatVortexError(err));
      if (addedPending) {
        focusFormField(`${baseId}-create-targets`);
      }
      return null;
    } finally {
      setCreateBusy(false);
    }
  };

  const commitPendingCreate = async (): Promise<string | null> => {
    if (!createOpen) return null;
    if (pendingTargetResolution?.error) {
      validatePendingCreate();
      return null;
    }
    if (matchedExisting) {
      if (matchedSelectable && !requiresExplicitUnarchiveConfirmation(matchedExisting, disallowArchivedSelection)) {
        return handleReuseExisting();
      }
      validatePendingCreate();
      return null;
    }
    return handleSubmitQuickCreate();
  };

  const handleRef = useRef<WorkspaceSelectHandle>({
    isCreateOpen: () => false,
    validatePendingCreate: () => null,
    commitPendingCreate: async () => null,
  });
  handleRef.current = {
    isCreateOpen: () => createOpen,
    validatePendingCreate,
    commitPendingCreate,
  };

  useEffect(() => {
    if (!actionRef) return;
    actionRef.current = {
      isCreateOpen: () => handleRef.current.isCreateOpen(),
      validatePendingCreate: () => handleRef.current.validatePendingCreate(),
      commitPendingCreate: () => handleRef.current.commitPendingCreate(),
    };
    return () => {
      actionRef.current = null;
    };
  }, [actionRef]);

  const move = (from: number, step: number) => {
    if (!entries.length) return -1;
    let next = from;
    for (let i = 0; i < entries.length; i += 1) {
      next = (next + step + entries.length) % entries.length;
      const item = entries[next];
      if (item === null || !isEntryDisabled(item)) return next;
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

  const onCreateInputKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (!matchedExisting) void handleSubmitQuickCreate();
    }
  };

  const selectedPathCompact = selected ? compactWorkspacePath(selected.rootPath, homeDir, 38) : "";
  const classes = ["sp-wsselect"];
  if (size === "small") classes.push("sp-wsselect--small");
  if (selected) classes.push("has-value");
  if (createOpen) classes.push("is-creating");
  if (className) classes.push(className);

  const visibleTags = tagsExpanded ? tagBuckets : tagBuckets.slice(0, MAX_COLLAPSED_FILTER_TAGS);
  const hiddenTagCount = tagBuckets.length - visibleTags.length;
  const scopeCount = showArchived ? options.length : activeTotal;

  return (
    <div className={classes.join(" ")}>
      <div className="sp-wsselect-row">
        <button
          id={id}
          ref={anchorRef}
          type="button"
          className="sp-wsselect-trigger"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? `${baseId}-list` : undefined}
          aria-activedescendant={open && activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
          aria-label={`${fieldLabel}: ${selected ? selected.name : resolvedPlaceholder}`}
          title={selected ? `${selected.name} (${selected.id}) · ${selected.rootPath}` : undefined}
          disabled={disabled}
          onClick={() => (open ? close(false) : openMenu())}
          onKeyDown={onTriggerKey}
        >
          {!hideLabel && <span className="paper-select-label">{fieldLabel}</span>}
          {selected ? (
            <span className="sp-wsselect-chosen">
              {FOLDER_ICON}
              <span className="sp-wsselect-chosen-text">
                <span className="sp-wsselect-chosen-name">{selected.name}</span>
                {selected.archived && (
                  <span className="sp-wsselect-badge sp-wsselect-badge--archived">
                    {tr("shared.workspace.archived", "已归档")}
                  </span>
                )}
                {selectedPathCompact && <span className="sp-wsselect-chosen-meta">{selectedPathCompact}</span>}
              </span>
            </span>
          ) : (
            <span className="sp-wsselect-placeholder">
              {FOLDER_ICON}
              <span className="sp-wsselect-placeholder-text">{resolvedPlaceholder}</span>
            </span>
          )}
          {CHEVRON}
        </button>

        {onCreateWorkspace && showQuickCreateButton && (
          <button
            type="button"
            className={`sp-wsselect-quick-btn${createOpen ? " is-active" : ""}`}
            disabled={disabled || createBusy || (loading && options.length === 0)}
            aria-expanded={createOpen}
            onClick={() => (createOpen ? closeQuickCreate(false) : openQuickCreate())}
          >
            {createOpen ? tr("shared.workspace.closeCreate", "收起新建") : resolvedCreateLabel}
          </button>
        )}
      </div>

      {open && (
        <PopoverPortal>
          <div ref={popoverRef} className="paper-popover sp-wsselect-popover" onKeyDown={onMenuKey}>
            <div className="sp-wsselect-head">
              <div className="sp-wsselect-search">
                {SEARCH_ICON}
                <input
                  ref={searchRef}
                  type="search"
                  className="sp-wsselect-search-input"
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
                {query && (
                  <button
                    type="button"
                    className="sp-wsselect-search-clear"
                    aria-label={tr("shared.form.clearSearch", "清除搜索")}
                    onClick={() => {
                      setQuery("");
                      setActive(0);
                      searchRef.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
              </div>

              {(tagBuckets.length > 0 || archivedTotal > 0) && (
                <div className="sp-wsselect-filters">
                  {tagBuckets.length > 0 && (
                    <div className="sp-wsselect-tags" role="group" aria-label={tr("shared.workspace.tags", "按标签筛选")}>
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
                        <span className="paper-chip-count">{scopeCount}</span>
                      </button>
                      {visibleTags.map((bucket) => (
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
                      {hiddenTagCount > 0 && (
                        <button
                          type="button"
                          className="paper-chip sp-wsselect-tags-more"
                          onClick={() => setTagsExpanded(true)}
                        >
                          +{hiddenTagCount}
                        </button>
                      )}
                      {tagsExpanded && tagBuckets.length > MAX_COLLAPSED_FILTER_TAGS && (
                        <button
                          type="button"
                          className="paper-chip sp-wsselect-tags-more"
                          onClick={() => setTagsExpanded(false)}
                        >
                          {tr("shared.workspace.collapseTags", "收起")}
                        </button>
                      )}
                    </div>
                  )}

                  {archivedTotal > 0 && (
                    <button
                      type="button"
                      className={`sp-wsselect-archive-toggle${showArchived ? " is-on" : ""}`}
                      aria-pressed={showArchived}
                      onClick={() => {
                        setShowArchived((prev) => !prev);
                        setActive(0);
                      }}
                    >
                      {showArchived
                        ? tr("shared.workspace.hideArchived", "隐藏已归档 ({count})", { count: archivedTotal })
                        : tr("shared.workspace.showArchived", "显示已归档 ({count})", { count: archivedTotal })}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div
              ref={listRef}
              id={`${baseId}-list`}
              className="sp-wsselect-list"
              role="listbox"
              aria-label={fieldLabel}
              aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
            >
              {loading && options.length === 0 ? (
                <div
                  className="sp-wsselect-loading"
                  role="status"
                  aria-busy="true"
                  aria-label={loadingText ?? tr("shared.workspace.loading", "正在读取工作区…")}
                  data-loading="true"
                >
                  <div className="sp-skeleton" aria-hidden="true">
                    <span className="sp-skeleton-line is-mid" />
                    <span className="sp-skeleton-line is-short" />
                  </div>
                  <p className="sp-wsselect-empty-text">
                    {loadingText ?? tr("shared.workspace.loading", "正在读取工作区…")}
                  </p>
                </div>
              ) : entries.length === 0 ? (
                <div className="sp-wsselect-empty">
                  <p className="sp-wsselect-empty-text">
                    {options.length === 0
                      ? (emptyHint ?? tr("shared.workspace.emptyNone", "尚未登记工作区"))
                      : !showArchived && archivedMatchCount > 0
                        ? tr("shared.workspace.emptyActiveHasArchived", "活跃工作区中没有匹配项，已归档工作区中有 {count} 项匹配。", {
                            count: archivedMatchCount,
                          })
                        : !showArchived && activeTotal === 0 && archivedTotal > 0
                          ? tr("shared.workspace.allArchived", "全部 {count} 个工作区已归档。", { count: archivedTotal })
                          : (emptyHint ?? tr("shared.workspace.noMatch", "没有匹配的工作区"))}
                  </p>
                  <div className="sp-wsselect-empty-actions">
                    {!showArchived && (archivedMatchCount > 0 || (activeTotal === 0 && archivedTotal > 0)) && (
                      <Button
                        size="small"
                        variant="quiet"
                        onClick={() => {
                          setShowArchived(true);
                          setActive(0);
                        }}
                      >
                        {tr("shared.workspace.showArchived", "显示已归档 ({count})", {
                          count: archivedMatchCount || archivedTotal,
                        })}
                      </Button>
                    )}
                    {onCreateWorkspace && (
                      <Button size="small" variant="primary" onClick={() => openQuickCreate()}>
                        {resolvedCreateLabel}
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {entries.map((entry, index) => {
                    if (entry === null) {
                      const isSelected = value === "";
                      return (
                        <div
                          key="__empty"
                          id={`${baseId}-opt-${index}`}
                          data-opt-index={index}
                          role="option"
                          tabIndex={-1}
                          className={`sp-wsselect-option sp-wsselect-option--empty${index === activeIndex ? " is-active" : ""}`}
                          aria-label={resolvedEmptyLabel}
                          aria-selected={isSelected}
                          onFocus={() => setActive(index)}
                          onPointerEnter={() => setActive(index)}
                          onClick={() => pick(null)}
                        >
                          <span className="sp-wsselect-option-name">{resolvedEmptyLabel}</span>
                          <span className="paper-select-check" aria-hidden="true" />
                        </div>
                      );
                    }

                    const isSelected = entry.id === value;
                    const isActive = index === activeIndex;
                    const isArchived = Boolean(entry.archived);
                    const isArchivedBlocked = Boolean(disallowArchivedSelection && isArchived);
                    const isRowDisabled = isEntryDisabled(entry);
                    const isRecent = !isArchived && !query.trim() && !activeTag && recentSet.has(entry.id);
                    const tags = cleanUserTags(entry);
                    const shownTags = tags.slice(0, MAX_VISIBLE_ROW_TAGS);
                    const overflowTags = tags.length - shownTags.length;
                    const compactPath = compactWorkspacePath(entry.rootPath, homeDir);
                    const metaLine = [
                      entry.groupName && entry.groupName !== entry.name ? entry.groupName : "",
                      compactPath || entry.rootPath,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    const kindLabel = entry.hasGroup
                      ? tr("shared.workspace.kindGroup", "项目组")
                      : tr("shared.workspace.kindPlain", "独立");
                    const fullTitle = [
                      entry.name,
                      entry.id,
                      entry.rootPath,
                      entry.groupName ? `${kindLabel}: ${entry.groupName}` : kindLabel,
                      tags.length ? tags.join(" / ") : "",
                    ]
                      .filter(Boolean)
                      .join(" · ");

                    return (
                      <div
                        key={entry.id}
                        id={`${baseId}-opt-${index}`}
                        data-opt-index={index}
                        data-ws-id={entry.id}
                        role="option"
                        tabIndex={-1}
                        title={fullTitle}
                        className={`sp-wsselect-option${isActive && !isRowDisabled ? " is-active" : ""}${isArchived ? " is-archived" : ""}${isArchivedBlocked ? " sp-wsselect-option--archived-blocked" : ""}`}
                        aria-label={
                          entry.groupName && entry.groupName !== entry.name
                            ? `${entry.name} · ${entry.groupName}`
                            : entry.name
                        }
                        aria-selected={isSelected}
                        aria-disabled={isRowDisabled || undefined}
                        onFocus={() => {
                          if (!isRowDisabled) setActive(index);
                        }}
                        onPointerEnter={() => {
                          if (!isRowDisabled) setActive(index);
                        }}
                        onClick={() => pick(entry)}
                      >
                        <div className="sp-wsselect-option-body">
                          <div className="sp-wsselect-option-top">
                            <span className="sp-wsselect-option-name">{entry.name}</span>
                            {isRecent && (
                              <span className="sp-wsselect-badge sp-wsselect-badge--recent">
                                {tr("shared.workspace.recent", "最近")}
                              </span>
                            )}
                            <span
                              className={`sp-wsselect-badge${entry.hasGroup ? " sp-wsselect-badge--group" : ""}`}
                              title={entry.groupName || kindLabel}
                            >
                              {kindLabel}
                            </span>
                            {shownTags.map((tag) => (
                              <span key={tag} className="sp-wsselect-pill sp-wsselect-pill--user">
                                {tag}
                              </span>
                            ))}
                            {overflowTags > 0 && (
                              <span className="sp-wsselect-pill sp-wsselect-pill--more">+{overflowTags}</span>
                            )}
                            {isArchived && (
                              <span className="sp-wsselect-badge sp-wsselect-badge--archived">
                                {tr("shared.workspace.archived", "已归档")}
                              </span>
                            )}
                            {entry.rootMissing && (
                              <span className="sp-wsselect-badge sp-wsselect-badge--warn">
                                {tr("shared.workspace.rootMissing", "目录异常")}
                              </span>
                            )}
                          </div>
                          <div className="sp-wsselect-option-meta">{metaLine}</div>
                        </div>
                        {isArchivedBlocked && onUnarchiveWorkspace ? (
                          <Button
                            size="small"
                            variant="default"
                            className="sp-wsselect-unarchive-btn"
                            data-wsselect-unarchive={entry.id}
                            busy={unarchivingId === entry.id}
                            disabled={Boolean(unarchivingId) || createBusy || Boolean(entry.disabled)}
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleUnarchiveAndPick(entry);
                            }}
                          >
                            {tr("shared.workspace.unarchiveAndUse", "取消归档并选用")}
                          </Button>
                        ) : (
                          <span className="paper-select-check" aria-hidden="true" />
                        )}
                      </div>
                    );
                  })}

                  {!showArchived && archivedMatchCount > 0 && (query.trim() || activeTag) && (
                    <div className="sp-wsselect-archived-hint" role="presentation">
                      <span>
                        {tr("shared.workspace.moreArchivedMatches", "另有 {count} 个已归档工作区匹配", {
                          count: archivedMatchCount,
                        })}
                      </span>
                      <button
                        type="button"
                        className="sp-wsselect-archived-hint-btn"
                        onClick={() => {
                          setShowArchived(true);
                          setActive(0);
                        }}
                      >
                        {tr("shared.workspace.reveal", "展开查看")}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            {onCreateWorkspace && entries.length > 0 && (
              <div className="sp-wsselect-footer">
                <button
                  type="button"
                  className="sp-wsselect-footer-btn"
                  onClick={() => openQuickCreate()}
                >
                  {resolvedCreateLabel}
                </button>
              </div>
            )}
          </div>
        </PopoverPortal>
      )}

      {createOpen && onCreateWorkspace && (
        <div
          ref={createCardRef}
          className="sp-wsselect-create"
          role="region"
          aria-label={tr("shared.workspace.createTitle", "就地快捷新建工作区")}
        >
          <div className="sp-wsselect-create-head">
            <span className="sp-wsselect-create-title">
              {tr("shared.workspace.createTitle", "新建工作区")}
            </span>
            <span className="sp-wsselect-create-sub">{wct("quickCreate.sub")}</span>
          </div>

          <WorkspaceTargetsEditor
            id={`${baseId}-create-targets`}
            paths={draftTargetPaths}
            onPathsChange={handleTargetPathsChange}
            inputValue={draftPendingTargetInput}
            onInputValueChange={setDraftPendingTargetInput}
            targetMode={draftTargetMode}
            onTargetModeChange={(mode) => {
              setDraftTargetMode(mode);
            }}
            storageParentDir={draftStorageParentDir}
            onStorageParentDirChange={(nextDir) => {
              setDraftStorageParentDir(nextDir);
            }}
            nameOrIdSeed={draftId.trim() || draftName}
            existingRootPaths={existingRootPaths}
            onInspectTargets={onInspectTargets}
            onInspectionChange={setTargetInspection}
            onSuggestedName={handleSuggestedTargetName}
            compact
            disabled={createBusy}
          />

          {!matchedExisting && (
            <div className="sp-wsselect-create-grid">
              <Field
                label={tr("shared.workspace.nameLabel", "工作区名称")}
                htmlFor={`${baseId}-create-name`}
                required
                reserveMessageSlot={2}
                error={
                  createSubmitted && !draftName.trim()
                    ? tr("shared.workspace.errNameRequired", "请填写工作区名称。")
                    : undefined
                }
              >
                <input
                  id={`${baseId}-create-name`}
                  type="text"
                  className="sp-input"
                  value={draftName}
                  disabled={createBusy}
                  aria-invalid={(createSubmitted && !draftName.trim()) || undefined}
                  placeholder={tr("shared.workspace.namePlaceholder", "如：客户端迭代 / my-app")}
                  onChange={(event) => handleDraftNameChange(event.target.value)}
                  onKeyDown={onCreateInputKey}
                />
              </Field>
              <ResourceIdField
                id={`${baseId}-create-id`}
                label={tr("shared.workspace.idLabel", "工作区 ID（可选）")}
                value={draftId}
                onChange={handleDraftIdChange}
                existingIds={existingIds}
                required={false}
                disabled={createBusy}
                manual={idEdited}
                onManualChange={setIdEdited}
                resetKey={`ws-create-${createSeq}`}
                placeholder={tr("shared.workspace.idPlaceholder", "留空自动生成")}
                onKeyDown={onCreateInputKey}
              />
            </div>
          )}

          {matchedExisting ? (
            <div className={`sp-wsselect-dup${matchedSelectable ? "" : " is-blocked"}`} role="status">
              <div className="sp-wsselect-dup-body">
                <strong className="sp-wsselect-dup-title">
                  {matchedExisting.archived
                    ? tr("shared.workspace.dupArchivedTitle", "该目录已登记（当前已归档）")
                    : tr("shared.workspace.dupActiveTitle", "该目录已登记为现有工作区")}
                </strong>
                <p className="sp-wsselect-dup-desc">
                  {matchedUnavailableNote ??
                    tr("shared.workspace.dupDesc", "「{name}」（{id}）已绑定此目录，无需重复创建。", {
                      name: matchedExisting.name,
                      id: matchedExisting.id,
                    })}
                </p>
              </div>
              {matchedSelectable && (
                <div className="sp-wsselect-dup-actions">
                  <Button
                    size="small"
                    variant="primary"
                    busy={createBusy}
                    onClick={() => void handleReuseExisting()}
                  >
                    {matchedExisting.archived && onUnarchiveWorkspace
                      ? tr("shared.workspace.unarchiveAndUse", "取消归档并选用")
                      : tr("shared.workspace.reuseExisting", "直接选用该工作区")}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="sp-wsselect-create-field">
              <label className="sp-wsselect-create-label" htmlFor={`${baseId}-create-tags`}>
                {tr("shared.workspace.initialTagsLabel", "初始标签（可选）")}
              </label>
              <TokenListInput
                id={`${baseId}-create-tags`}
                values={draftTags}
                options={allTagSuggestions}
                presets={allTagSuggestions.slice(0, 6)}
                onChange={setDraftTags}
                placeholder={tr("shared.workspace.tagsPlaceholder", "输入或选择标签（如 主力、前端）…")}
                ariaLabel={tr("shared.workspace.initialTagsLabel", "初始标签（可选）")}
                maxQuickPresets={6}
                disabled={createBusy}
                tone="user"
              />
            </div>
          )}

          <div className="sp-wsselect-create-actions">
            <Button size="small" disabled={createBusy} onClick={() => closeQuickCreate(true)}>
              {tr("shared.workspace.cancel", "取消")}
            </Button>
            {!matchedExisting && (
              <Button
                size="small"
                variant="primary"
                busy={createBusy}
                disabled={
                  !draftName.trim() ||
                  Boolean(getTargetsBlockingError(targetInspection, draftTargetPaths.length))
                }
                onClick={() => void handleSubmitQuickCreate()}
              >
                {tr("shared.workspace.createAndSelect", "创建并选中")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
