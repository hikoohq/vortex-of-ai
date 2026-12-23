import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { useListDetailMode, type ListDetailMode } from "./layout.js";
import { deepEqualSlice } from "./page-draft-state.js";
import { CardDensityContext, PaperCard, type PaperCardProps } from "./paper-card.js";
import {
  flipReducer,
  resolveCardDensity,
  type CardDensity,
  type FlipAction,
  type FlipState,
} from "./workbench-model.js";

export type WorkbenchCardProps = Omit<
  PaperCardProps,
  "variant" | "selected" | "flipped" | "onFlipChange" | "onOpen" | "role"
>;

export interface WorkbenchListProps<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  /**
   * Maps an item to its card. Selection, flip and open are handled here.
   * With a stable function (`useCallback`) built cards are reused until it or `items` changes.
   */
  card: (item: T) => WorkbenchCardProps;
  selectedKey?: string | null;
  onOpen?: (item: T) => void;
  /** Defaults to the nearest `ListDetailLayout` mode, else `split`. */
  mode?: ListDetailMode;
  /** Card density; defaults to details in `list` and brief slips in `split`. */
  density?: CardDensity;
  /** Controlled flipped card (at most one). Omit to let the list manage it. */
  flippedKey?: string | null;
  onFlippedChange?: (key: string | null) => void;
  /** Optional unsaved-draft placeholder card rendered as the first aligned grid cell (even when `items` is empty). */
  draft?: ReactNode;
  /** Key of a newly saved item whose cell receives `data-just-created` settle highlight. */
  justCreatedKey?: string | null;
  empty?: ReactNode;
  /** When true and there are no items or draft, renders skeleton cards instead of `empty`. */
  loading?: boolean;
  /** Number of skeleton cards rendered while loading (default 4 in split, 6 in grid; clamped 1..12). */
  skeletonCards?: number;
  /** Accessible status label announced while loading. */
  loadingLabel?: string;
  ariaLabel?: string;
  /** Set `list` when used outside `ListDetailLayout` (which already is a list). */
  role?: string;
  className?: string;
}

const HIT = ".paper-card-hit:not(:disabled)";

/** paper-card.css always draws this many cells and skips later ones while they are off screen. */
const DRAWN_CELLS = 24;

interface WorkbenchCellProps {
  cardKey: string;
  card: WorkbenchCardProps;
  density: CardDensity;
  selected: boolean;
  flipped: boolean;
  justCreated: boolean;
  grouping: boolean;
  onFlip: (key: string, flipped: boolean) => void;
  onOpen?: (key: string) => void;
}

/** Pages rebuild every card on every render; only cells whose content differs are drawn again. */
const WorkbenchCell = memo(function WorkbenchCell({
  cardKey,
  card,
  density,
  selected,
  flipped,
  justCreated,
  grouping,
  onFlip,
  onOpen,
}: WorkbenchCellProps) {
  return (
    <div
      className="paper-cardlist-cell"
      data-card-key={cardKey}
      data-just-created={justCreated ? "" : undefined}
      role={grouping ? "none" : undefined}
    >
      <PaperCard
        {...card}
        variant={density}
        selected={selected}
        flipped={flipped}
        onFlipChange={(next) => onFlip(cardKey, next)}
        onOpen={onOpen ? () => onOpen(cardKey) : undefined}
      />
    </div>
  );
}, deepEqualSlice);

/**
 * Unified paper card list. In `split` it is one column, in `list` a
 * responsive grid. Density defaults to brief slips in `split` and detailed
 * cards (summary, tags, readings) in `list`; either can be switched with
 * `density` (see `useCardDensity` / `CardDensityToggle`). Only one card is
 * flipped at a time; a click on blank space or Esc turns it back.
 */
export function WorkbenchList<T>({
  items,
  getKey,
  card,
  selectedKey = null,
  onOpen,
  mode: modeProp,
  density: densityProp,
  flippedKey,
  onFlippedChange,
  draft,
  justCreatedKey,
  empty,
  loading = false,
  skeletonCards,
  loadingLabel,
  ariaLabel,
  role,
  className = "",
}: WorkbenchListProps<T>) {
  const locale = useUiLocale();
  const cards = useMemo(() => items.map((item) => card(item)), [items, card, locale]);
  const contextMode = useListDetailMode();
  const mode = modeProp ?? contextMode ?? "split";
  const grid = mode === "list";
  const density = densityProp ?? resolveCardDensity(mode);
  const [innerFlipped, setInnerFlipped] = useState<FlipState>(null);
  const flipped = flippedKey === undefined ? innerFlipped : flippedKey;
  const flippedRef = useRef(flipped);
  flippedRef.current = flipped;
  const changeRef = useRef(onFlippedChange);
  changeRef.current = onFlippedChange;
  const controlled = flippedKey !== undefined;
  const dispatch = useCallback((action: FlipAction) => {
    const next = flipReducer(flippedRef.current, action);
    if (next === flippedRef.current) return;
    flippedRef.current = next;
    if (!controlled) setInnerFlipped(next);
    changeRef.current?.(next);
  }, [controlled]);
  const flip = useCallback(
    (id: string, next: boolean) => dispatch({ type: next ? "open" : "close", id }),
    [dispatch],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const keys = items.map(getKey);
  const openRef = useRef<(key: string) => void>(() => {});
  openRef.current = (key) => {
    const index = keys.indexOf(key);
    if (index >= 0) onOpen?.(items[index]);
  };
  const open = useMemo(() => (onOpen ? (key: string) => openRef.current(key) : undefined), [Boolean(onOpen)]);
  const keySignature = keys.join("\u0000");

  useEffect(() => {
    dispatch({ type: "prune", ids: keySignature ? keySignature.split("\u0000") : [] });
  }, [keySignature, dispatch]);

  const lastGrid = useRef(grid);
  useEffect(() => {
    if (lastGrid.current === grid) return;
    lastGrid.current = grid;
    dispatch({ type: "close" });
  }, [grid, dispatch]);

  useEffect(() => {
    if (flipped === null) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const holder = target?.closest<HTMLElement>("[data-card-key]");
      if (holder?.dataset.cardKey === flipped && rootRef.current?.contains(holder)) return;
      dispatch({ type: "close" });
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [flipped, dispatch]);

  // Skipped cells count with the height of the drawn ones, so scrolling to a card lands on it.
  const skipsCells = items.length > DRAWN_CELLS;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !skipsCells) return;
    const drawn = Array.from(root.querySelectorAll<HTMLElement>(".paper-cardlist-cell")).slice(0, DRAWN_CELLS);
    const height = Math.round(drawn.reduce((sum, cell) => sum + cell.offsetHeight, 0) / drawn.length);
    if (height > 0) root.style.setProperty("--paper-cell-height", `${height}px`);
  }, [skipsCells, grid, density]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    const target = event.target as HTMLElement;
    if (!root || !target.matches(HIT)) return;
    const hits = Array.from(root.querySelectorAll<HTMLButtonElement>(HIT));
    const index = hits.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    const columns = grid
      ? Math.max(1, getComputedStyle(root).gridTemplateColumns.split(" ").filter(Boolean).length)
      : 1;
    let next = index;
    if (event.key === "ArrowDown") next = index + columns;
    else if (event.key === "ArrowUp") next = index - columns;
    else if (event.key === "ArrowRight" && grid) next = index + 1;
    else if (event.key === "ArrowLeft" && grid) next = index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = hits.length - 1;
    else return;
    event.preventDefault();
    hits[Math.min(hits.length - 1, Math.max(0, next))]?.focus();
  };

  if (loading && !draft && !items.length) {
    const count = Math.max(1, Math.min(12, Math.round(skeletonCards ?? (grid ? 6 : 4))));
    const resolvedLabel = loadingLabel ?? tr("shared.feedback.loading", "正在载入");
    return (
      <CardDensityContext.Provider value={density}>
        <div
          className="paper-cardlist-frame"
          role="status"
          aria-busy="true"
          aria-label={resolvedLabel}
          data-loading="true"
        >
          <div
            className={`paper-cardlist paper-cardlist--loading${className ? ` ${className}` : ""}`}
            data-layout={grid ? "grid" : "column"}
            data-density={density}
            data-loading="true"
            aria-hidden="true"
          >
            {Array.from({ length: count }, (_, idx) => (
              <div className="paper-cardlist-cell" key={`skeleton-${idx}`}>
                <div className="paper-card-skeleton">
                  <span className="sp-skeleton-line is-title" />
                  <span className="sp-skeleton-line is-mid" />
                  {density === "expanded" && <span className="sp-skeleton-line is-short" />}
                </div>
              </div>
            ))}
          </div>
        </div>
      </CardDensityContext.Provider>
    );
  }

  if (!draft && !items.length) {
    return (
      <div className="paper-cardlist-empty" role="status">
        {empty ?? tr("shared.card.empty", "没有符合条件的条目")}
      </div>
    );
  }

  return (
    <CardDensityContext.Provider value={density}>
      <div className="paper-cardlist-frame">
        <div
          ref={rootRef}
          className={`paper-cardlist${className ? ` ${className}` : ""}`}
          data-layout={grid ? "grid" : "column"}
          data-density={density}
          role={role}
          aria-label={ariaLabel}
          onKeyDown={onKeyDown}
        >
          {draft && (
            <div className="paper-cardlist-cell" data-draft-card="" role={role ? "none" : undefined}>
              {draft}
            </div>
          )}
          {keys.map((key, index) => {
            return (
              <WorkbenchCell
                key={key}
                cardKey={key}
                card={cards[index]}
                density={density}
                selected={!grid && key === selectedKey}
                flipped={flipped === key}
                justCreated={justCreatedKey != null && key === justCreatedKey}
                grouping={Boolean(role)}
                onFlip={flip}
                onOpen={open}
              />
            );
          })}
        </div>
      </div>
    </CardDensityContext.Provider>
  );
}
