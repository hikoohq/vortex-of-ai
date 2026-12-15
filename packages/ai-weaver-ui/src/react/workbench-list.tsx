import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { useListDetailMode, type ListDetailMode } from "./layout.js";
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
  /** Maps an item to its card. Selection, flip and open are handled here. */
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
  ariaLabel?: string;
  /** Set `list` when used outside `ListDetailLayout` (which already is a list). */
  role?: string;
  className?: string;
}

const HIT = ".paper-card-hit:not(:disabled)";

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
  ariaLabel,
  role,
  className = "",
}: WorkbenchListProps<T>) {
  useUiLocale();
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const keys = items.map(getKey);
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
          {items.map((item, index) => {
            const key = keys[index];
            return (
              <div
                className="paper-cardlist-cell"
                key={key}
                data-card-key={key}
                data-just-created={justCreatedKey != null && key === justCreatedKey ? "" : undefined}
                role={role ? "none" : undefined}
              >
                <PaperCard
                  {...card(item)}
                  variant={density}
                  selected={!grid && key === selectedKey}
                  flipped={flipped === key}
                  onFlipChange={(next) => dispatch(next ? { type: "open", id: key } : { type: "close", id: key })}
                  onOpen={onOpen ? () => onOpen(item) : undefined}
                />
              </div>
            );
          })}
        </div>
      </div>
    </CardDensityContext.Provider>
  );
}
