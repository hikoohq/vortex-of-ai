/**
 * Pure state helpers behind the 2.0 workbench components. They hold no React
 * state, so plugins can reuse them in their own controllers and the node test
 * runner can cover them without a DOM.
 */
import { isBrowser } from "../html.js";

/* ---- Host surface ------------------------------------------------------ */

/** Where a plugin page runs: inside the main book window, or in its own window. */
export type HostSurface = "embedded" | "standalone";

/** True when a hash marks an embedded plugin view (`#embedded` or `#embedded?...`). */
export function isEmbeddedHash(hash: string): boolean {
  return hash === "#embedded" || hash.startsWith("#embedded?") || hash.startsWith("#embedded/");
}

/**
 * Plugin pages embedded in the main app are opened with `#embedded` (optionally
 * `#embedded?section=...`) and tag the document root with `is-embedded`.
 * Everything else is a standalone window.
 */
export function detectHostSurface(): HostSurface {
  if (!isBrowser()) return "standalone";
  if (document.documentElement?.classList?.contains?.("is-embedded")) return "embedded";
  return isEmbeddedHash(window.location?.hash ?? "") ? "embedded" : "standalone";
}

export interface ZonedTab {
  id: string;
  align?: "start" | "end";
  standaloneOnly?: boolean;
  disabled?: boolean;
}

/** Drops `standaloneOnly` tabs when the page is embedded in the main app. */
export function visibleZonedTabs<T extends ZonedTab>(
  tabs: readonly T[],
  surface: HostSurface,
): T[] {
  return tabs.filter((tab) => surface === "standalone" || !tab.standaloneOnly);
}

/**
 * Keeps `activeId` when it is still visible and enabled. Otherwise falls back
 * to the first enabled tab of the start zone, then to any enabled tab.
 */
export function resolveZonedActiveId<T extends ZonedTab>(
  tabs: readonly T[],
  surface: HostSurface,
  activeId: string,
): string | undefined {
  const visible = visibleZonedTabs(tabs, surface).filter((tab) => !tab.disabled);
  if (visible.some((tab) => tab.id === activeId)) return activeId;
  return (visible.find((tab) => tab.align !== "end") ?? visible[0])?.id;
}

/* ---- Card flip (one card face-down at a time) -------------------------- */

export type FlipState = string | null;

export type FlipAction =
  | { type: "toggle"; id: string }
  | { type: "open"; id: string }
  | { type: "close"; id?: string }
  | { type: "prune"; ids: readonly string[] };

export function flipReducer(state: FlipState, action: FlipAction): FlipState {
  switch (action.type) {
    case "toggle":
      return state === action.id ? null : action.id;
    case "open":
      return action.id;
    case "close":
      return action.id === undefined || action.id === state ? null : state;
    case "prune":
      return state !== null && action.ids.includes(state) ? state : null;
    default:
      return state;
  }
}

/* ---- Card density (per view, with sensible defaults) ------------------- */

/** `compact` = one-line slip; `expanded` = summary, tags and readings. */
export type CardDensity = "compact" | "expanded";
export type DensityView = "split" | "list";
export type CardDensityPrefs = Partial<Record<DensityView, CardDensity>>;

/** Browsing the full-width list shows details; the narrow split column stays brief. */
export const DEFAULT_CARD_DENSITY: Readonly<Record<DensityView, CardDensity>> = Object.freeze({
  split: "compact",
  list: "expanded",
});

export function densityView(mode: "split" | "list" | "detail"): DensityView {
  return mode === "list" ? "list" : "split";
}

/** The user's choice for this view, else the view's default. */
export function resolveCardDensity(
  mode: "split" | "list" | "detail",
  prefs: CardDensityPrefs = {},
  defaults: Readonly<Record<DensityView, CardDensity>> = DEFAULT_CARD_DENSITY,
): CardDensity {
  const view = densityView(mode);
  return prefs[view] ?? defaults[view];
}

/** Records a choice for the current view only; the other view keeps its own. */
export function setCardDensity(
  prefs: CardDensityPrefs,
  mode: "split" | "list" | "detail",
  density: CardDensity,
): CardDensityPrefs {
  return { ...prefs, [densityView(mode)]: density };
}

/* ---- List / detail split (drag to resize) ------------------------------ */

export interface SplitBounds {
  /** Width shared by list and detail (container minus the rail), in px. */
  available: number;
  minList: number;
  minDetail: number;
}

/** Smallest and largest list share (percent) that keep both panes usable. */
export function splitShareRange({ available, minList, minDetail }: SplitBounds): [number, number] {
  if (available <= 0) return [10, 90];
  const min = Math.min(90, Math.max(10, (minList / available) * 100));
  const max = Math.max(min, Math.min(90, 100 - (minDetail / available) * 100));
  return [min, max];
}

/** Clamps a requested list share (percent) into the usable range. */
export function clampSplitShare(share: number, bounds: SplitBounds): number {
  const [min, max] = splitShareRange(bounds);
  return Math.round(Math.min(max, Math.max(min, share)) * 10) / 10;
}

/**
 * Dragging the rail to within `snapDistance` px of an edge snaps to a full
 * view: near the left edge the detail takes everything, near the right edge
 * the list does. `listPx` is the raw, unclamped list width under the pointer.
 */
export function resolveSplitSnap(
  listPx: number,
  available: number,
  snapDistance: number,
): "detail" | "list" | null {
  if (snapDistance <= 0 || available <= 0) return null;
  if (listPx <= snapDistance) return "detail";
  if (available - listPx <= snapDistance) return "list";
  return null;
}

/* ---- Filter state (shared by split and list headers) ------------------- */

export interface FilterState {
  query: string;
  values: Readonly<Record<string, readonly string[]>>;
  sort?: string;
}

export const EMPTY_FILTER_STATE: FilterState = Object.freeze({ query: "", values: {} });

export function setFilterQuery(state: FilterState, query: string): FilterState {
  return { ...state, query };
}

export function setFilterValues(
  state: FilterState,
  field: string,
  values: readonly string[],
): FilterState {
  const next: Record<string, readonly string[]> = { ...state.values };
  if (values.length) next[field] = [...values];
  else delete next[field];
  return { ...state, values: next };
}

export function toggleFilterValue(
  state: FilterState,
  field: string,
  value: string,
  multiple = true,
): FilterState {
  const current = state.values[field] ?? [];
  const has = current.includes(value);
  const next = multiple
    ? has ? current.filter((item) => item !== value) : [...current, value]
    : has ? [] : [value];
  return setFilterValues(state, field, next);
}

export function setFilterSort(state: FilterState, sort: string | undefined): FilterState {
  return { ...state, sort };
}

/** Clears the query and every field; the chosen sort order stays. */
export function resetFilterState(state: FilterState): FilterState {
  return { query: "", values: {}, sort: state.sort };
}

export function countActiveFilters(state: FilterState): number {
  return Object.values(state.values).reduce((sum, list) => sum + list.length, 0);
}

export function hasActiveFilters(state: FilterState): boolean {
  return state.query.trim() !== "" || countActiveFilters(state) > 0;
}

export interface FilterAccessors<T> {
  /** Text the query is matched against (case-insensitive substring). */
  search?: (item: T) => string | readonly (string | undefined)[];
  /** Field id → the item's value(s). A field matches when any value is selected. */
  fields?: Readonly<Record<string, (item: T) => string | readonly string[] | undefined>>;
  /** Sort id → comparator. Unknown or missing sort keeps the input order. */
  sorters?: Readonly<Record<string, (a: T, b: T) => number>>;
}

export function applyFilterState<T>(
  items: readonly T[],
  state: FilterState,
  accessors: FilterAccessors<T> = {},
): T[] {
  const needle = state.query.trim().toLowerCase();
  const active = Object.entries(state.values).filter(([, list]) => list.length);
  const result = items.filter((item) => {
    if (needle && accessors.search) {
      const raw = accessors.search(item);
      const hay = (typeof raw === "string" ? raw : raw.filter(Boolean).join(" ")).toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return active.every(([field, wanted]) => {
      const read = accessors.fields?.[field];
      if (!read) return true;
      const got = read(item);
      const values = got === undefined ? [] : typeof got === "string" ? [got] : got;
      return values.some((value) => wanted.includes(value));
    });
  });
  const sorter = state.sort ? accessors.sorters?.[state.sort] : undefined;
  return sorter ? result.sort(sorter) : result;
}

export interface FilterFieldPlanInput {
  id: string;
  quick?: boolean;
}

export interface FilterBarPlan {
  /** Fields drawn inline in the header row. */
  inline: string[];
  /** Fields tucked into the compact 「筛选」 popover. */
  tucked: string[];
  /** Selected values that are not visible inline (badge on the 筛选 button). */
  hiddenCount: number;
}

/**
 * Split mode shows at most `quickLimit` quick fields inline and tucks the rest
 * behind one button; list mode lays every field out. The state itself is never
 * touched, so switching views keeps every choice and the query.
 */
export function planFilterBar(
  mode: "split" | "list" | "detail",
  fields: readonly FilterFieldPlanInput[],
  state: FilterState,
  quickLimit = 1,
): FilterBarPlan {
  if (mode === "list") {
    return { inline: fields.map((field) => field.id), tucked: [], hiddenCount: 0 };
  }
  const inline = fields.filter((field) => field.quick).slice(0, Math.max(0, quickLimit)).map((field) => field.id);
  const tucked = fields.map((field) => field.id).filter((id) => !inline.includes(id));
  const hiddenCount = tucked.reduce((sum, id) => sum + (state.values[id]?.length ?? 0), 0);
  return { inline, tucked, hiddenCount };
}
