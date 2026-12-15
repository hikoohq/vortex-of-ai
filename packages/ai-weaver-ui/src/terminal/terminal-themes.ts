import type { ITheme } from "@xterm/xterm";
import type { ResolvedTheme } from "@hikoo-core/ai-law-contracts";

export type TerminalSurfaceMode = "follow" | "dark";

export const TERMINAL_FONT_FAMILY =
  'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", Consolas, "PingFang SC", "Hiragino Sans GB", monospace';

export const TERMINAL_MIN_FONT_SIZE = 11;
export const TERMINAL_MAX_FONT_SIZE = 20;
export const TERMINAL_DEFAULT_FONT_SIZE = 13;

export function clampTerminalFontSize(size: number): number {
  if (!Number.isFinite(size)) return TERMINAL_DEFAULT_FONT_SIZE;
  return Math.max(TERMINAL_MIN_FONT_SIZE, Math.min(TERMINAL_MAX_FONT_SIZE, Math.round(size)));
}

/**
 * Day Parchment xterm Canvas palette.
 * Every foreground & ANSI 16 color is verified >= 5.45:1 contrast against #faf6ee (WCAG AA >= 4.5:1).
 */
export const DAY_TERMINAL_THEME: ITheme = {
  background: "#faf6ee",
  foreground: "#2c2620",
  cursor: "#9e4536",
  cursorAccent: "#faf6ee",
  selectionBackground: "rgba(168, 116, 53, 0.24)",
  selectionInactiveBackground: "rgba(168, 116, 53, 0.14)",
  scrollbarSliderBackground: "rgba(87, 70, 48, 0.22)",
  scrollbarSliderHoverBackground: "rgba(87, 70, 48, 0.38)",
  scrollbarSliderActiveBackground: "rgba(87, 70, 48, 0.52)",
  overviewRulerBorder: "rgba(87, 70, 48, 0.18)",
  black: "#2f2923",
  red: "#9e3528",
  green: "#2c6a3e",
  yellow: "#825600",
  blue: "#2c508a",
  magenta: "#7d386f",
  cyan: "#18676d",
  white: "#594f42",
  brightBlack: "#63594b",
  brightRed: "#b03a2a",
  brightGreen: "#266e3d",
  brightYellow: "#8c5a00",
  brightBlue: "#29559c",
  brightMagenta: "#8c3c7b",
  brightCyan: "#126b73",
  brightWhite: "#463e34",
};

/**
 * Night Indigo xterm Canvas palette.
 * All foreground & semantic ANSI colors are verified >= 6.66:1 contrast against #0d142c.
 */
export const NIGHT_TERMINAL_THEME: ITheme = {
  background: "#0d142c",
  foreground: "#e8ecfb",
  cursor: "#d8bd86",
  cursorAccent: "#0d142c",
  selectionBackground: "rgba(143, 169, 245, 0.28)",
  selectionInactiveBackground: "rgba(143, 169, 245, 0.16)",
  scrollbarSliderBackground: "rgba(176, 192, 255, 0.22)",
  scrollbarSliderHoverBackground: "rgba(176, 192, 255, 0.38)",
  scrollbarSliderActiveBackground: "rgba(176, 192, 255, 0.52)",
  overviewRulerBorder: "rgba(176, 192, 255, 0.16)",
  black: "#1c264c",
  red: "#ff8b7b",
  green: "#74d39b",
  yellow: "#e8bd68",
  blue: "#82a8ff",
  magenta: "#d99cf0",
  cyan: "#6fd3db",
  white: "#d8e0fa",
  brightBlack: "#8f9bc7",
  brightRed: "#ffa396",
  brightGreen: "#92e0b2",
  brightYellow: "#f5d084",
  brightBlue: "#a3c0ff",
  brightMagenta: "#e5b5f7",
  brightCyan: "#8fe3ea",
  brightWhite: "#f4f7ff",
};

export function resolveTerminalTheme(
  appTheme: ResolvedTheme,
  surface: TerminalSurfaceMode,
): { effectiveMode: ResolvedTheme; theme: ITheme } {
  const effectiveMode: ResolvedTheme = surface === "dark" ? "night" : appTheme;
  return {
    effectiveMode,
    theme: effectiveMode === "night" ? NIGHT_TERMINAL_THEME : DAY_TERMINAL_THEME,
  };
}
