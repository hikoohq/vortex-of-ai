import { useCallback, useState, type KeyboardEvent, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import type { ListDetailMode } from "./layout.js";
import {
  DEFAULT_CARD_DENSITY,
  resolveCardDensity,
  setCardDensity,
  type CardDensity,
  type CardDensityPrefs,
  type DensityView,
} from "./workbench-model.js";

/**
 * Card density for the current view. The full list starts with details, the
 * split column starts brief; a user choice sticks to the view it was made in.
 */
export function useCardDensity(
  mode: ListDetailMode,
  defaults: Readonly<Record<DensityView, CardDensity>> = DEFAULT_CARD_DENSITY,
  initial: CardDensityPrefs = {},
) {
  const [prefs, setPrefs] = useState<CardDensityPrefs>(initial);
  const density = resolveCardDensity(mode, prefs, defaults);
  const setDensity = useCallback(
    (next: CardDensity) => setPrefs((cur) => setCardDensity(cur, mode, next)),
    [mode],
  );
  return { density, setDensity, prefs };
}

const ICONS: Record<CardDensity, ReactNode> = {
  compact: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 7h14M5 12h14M5 17h14" />
    </svg>
  ),
  expanded: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="4.5" y="4.5" width="15" height="6" rx="1.5" />
      <rect x="4.5" y="13.5" width="15" height="6" rx="1.5" />
    </svg>
  ),
};

const ORDER: readonly CardDensity[] = ["compact", "expanded"];

export interface CardDensityToggleProps {
  value: CardDensity;
  onChange: (density: CardDensity) => void;
  className?: string;
}

/** Two-way 简略 / 详情 switch for card lists. */
export function CardDensityToggle({ value, onChange, className = "" }: CardDensityToggleProps) {
  useUiLocale();
  const label = (density: CardDensity) =>
    density === "compact" ? tr("shared.density.compact", "简略") : tr("shared.density.expanded", "详情");
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const next = value === "compact" ? "expanded" : "compact";
    onChange(next);
    const group = event.currentTarget.parentElement;
    requestAnimationFrame(() => group?.querySelector<HTMLButtonElement>(`[data-density="${next}"]`)?.focus());
  };
  return (
    <div
      className={`paper-density${className ? ` ${className}` : ""}`}
      role="radiogroup"
      aria-label={tr("shared.density.label", "卡片密度")}
    >
      {ORDER.map((density) => (
        <button
          key={density}
          type="button"
          role="radio"
          data-density={density}
          className="paper-density-option"
          aria-checked={value === density}
          aria-label={label(density)}
          title={label(density)}
          tabIndex={value === density ? 0 : -1}
          onClick={() => onChange(density)}
          onKeyDown={onKeyDown}
        >
          {ICONS[density]}
        </button>
      ))}
    </div>
  );
}
