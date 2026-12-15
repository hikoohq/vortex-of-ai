import {
  normalizeAiContextBadgeIcon,
  VORTEX_BRIDGE_GLOBAL,
  type DensityMode,
  type MotionPreference,
  type ResolvedTheme,
  type ThemeMode,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { isBrowser } from "./html.js";
import { i18n, type I18nStore } from "./i18n.js";
import { sound, type SoundController } from "./sound.js";

const THEME_VALUES: readonly ThemeMode[] = ["day", "night", "system"];
const DENSITY_VALUES: readonly DensityMode[] = ["compact", "comfortable"];
const THEME_STORAGE_KEY = "vortex.theme";
const DENSITY_STORAGE_KEY = "vortex.density";

function readSession(key: string): string | null {
  if (!isBrowser()) return null;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string): void {
  if (!isBrowser()) return;
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export interface ThemeController {
  readonly values: readonly ThemeMode[];
  get(): ThemeMode;
  mode(): ResolvedTheme;
  set(value: ThemeMode | string): ThemeMode;
  apply(root?: HTMLElement): void;
  subscribe(listener: (resolved: ResolvedTheme, choice: ThemeMode) => void): () => void;
  destroy(): void;
}

export function createThemeController(initial?: ThemeMode): ThemeController {
  const listeners = new Set<(resolved: ResolvedTheme, choice: ThemeMode) => void>();
  const normalize = (value: unknown): ThemeMode =>
    THEME_VALUES.includes(value as ThemeMode) ? (value as ThemeMode) : "day";
  const darkMedia =
    isBrowser() && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;

  let choice: ThemeMode = normalize(initial ?? readSession(THEME_STORAGE_KEY));
  const resolve = (): ResolvedTheme =>
    choice === "system" ? (darkMedia?.matches ? "night" : "day") : choice;
  let resolved: ResolvedTheme = resolve();

  function apply(root?: HTMLElement): void {
    if (!isBrowser()) return;
    (root ?? document.documentElement).dataset.spTheme = resolved;
  }

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener(resolved, choice);
      } catch (error) {
        console.error("Theme update failed", error);
      }
    }
  }

  function refresh(): void {
    resolved = resolve();
    apply();
    notify();
  }

  function set(value: ThemeMode | string): ThemeMode {
    const next = normalize(value);
    writeSession(THEME_STORAGE_KEY, next);
    if (next === choice) return choice;
    choice = next;
    refresh();
    return choice;
  }

  const onMediaChange = (): void => {
    if (choice === "system") refresh();
  };
  darkMedia?.addEventListener?.("change", onMediaChange);
  apply();

  return {
    values: THEME_VALUES,
    get: () => choice,
    mode: () => resolved,
    set,
    apply,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      darkMedia?.removeEventListener?.("change", onMediaChange);
      listeners.clear();
    },
  };
}

export interface DensityController {
  readonly values: readonly DensityMode[];
  get(): DensityMode;
  set(value: DensityMode | string): DensityMode;
  apply(root?: HTMLElement): void;
  subscribe(listener: (density: DensityMode) => void): () => void;
  destroy(): void;
}

export function createDensityController(initial?: DensityMode): DensityController {
  const listeners = new Set<(density: DensityMode) => void>();
  const normalize = (value: unknown): DensityMode =>
    DENSITY_VALUES.includes(value as DensityMode) ? (value as DensityMode) : "compact";
  let current: DensityMode = normalize(initial ?? readSession(DENSITY_STORAGE_KEY));

  function apply(root?: HTMLElement): void {
    if (!isBrowser()) return;
    (root ?? document.documentElement).dataset.spDensity = current;
  }

  function set(value: DensityMode | string): DensityMode {
    const next = normalize(value);
    writeSession(DENSITY_STORAGE_KEY, next);
    if (next === current) return current;
    current = next;
    apply();
    for (const listener of listeners) {
      try {
        listener(current);
      } catch (error) {
        console.error("Density update failed", error);
      }
    }
    return current;
  }

  apply();

  return {
    values: DENSITY_VALUES,
    get: () => current,
    set,
    apply,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      listeners.clear();
    },
  };
}

export interface MotionState {
  preference: MotionPreference;
  reduced: boolean;
}

export interface MotionController {
  get(): MotionPreference;
  set(value: MotionPreference | string): MotionPreference;
  reduced(): boolean;
  matches(): boolean;
  subscribe(listener: (state: MotionState) => void): () => void;
  destroy(): void;
}

export function createMotionController(initial?: MotionPreference): MotionController {
  const media =
    isBrowser() && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  const listeners = new Set<(state: MotionState) => void>();
  const normalize = (value: unknown): MotionPreference =>
    value === "reduced" ? "reduced" : "system";
  let preference: MotionPreference = normalize(initial);

  const reduced = (): boolean =>
    preference === "reduced" || (preference === "system" && Boolean(media?.matches));

  function publish(): void {
    if (isBrowser()) {
      const root = document.documentElement;
      root.dataset.spMotionPreference = preference;
      root.dataset.spReducedMotion = reduced() ? "true" : "false";
    }
    const state: MotionState = { preference, reduced: reduced() };
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // Motion subscribers must not disrupt sibling UI.
      }
    }
  }

  function set(value: MotionPreference | string): MotionPreference {
    preference = normalize(value);
    publish();
    return preference;
  }

  const onMediaChange = (): void => {
    if (preference === "system") publish();
  };
  media?.addEventListener?.("change", onMediaChange);
  publish();

  return {
    get: () => preference,
    set,
    reduced,
    matches: reduced,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      media?.removeEventListener?.("change", onMediaChange);
      listeners.clear();
    },
  };
}

export const theme: ThemeController = createThemeController();
export const density: DensityController = createDensityController();
export const motion: MotionController = createMotionController();

export interface BindPreferencesTargets {
  i18nStore?: I18nStore;
  themeController?: ThemeController;
  densityController?: DensityController;
  motionController?: MotionController;
  soundController?: SoundController;
}

export function applyUiPreferences(
  prefs: Partial<UiPreferences>,
  targets: BindPreferencesTargets = {},
): void {
  const i18nStore = targets.i18nStore ?? i18n;
  const themeController = targets.themeController ?? theme;
  const densityController = targets.densityController ?? density;
  const motionController = targets.motionController ?? motion;
  const soundController = targets.soundController ?? sound;
  if (prefs.locale) i18nStore.set(prefs.locale);
  if (prefs.theme) themeController.set(prefs.theme);
  if (prefs.density) densityController.set(prefs.density);
  if (prefs.motion) motionController.set(prefs.motion);
  if (typeof prefs.sound === "boolean") soundController.set(prefs.sound);
  if (
    isBrowser() &&
    (prefs.tabTransition === "partition" ||
      prefs.tabTransition === "focusEdge" ||
      prefs.tabTransition === "none")
  ) {
    document.documentElement.dataset.spTabTransition = prefs.tabTransition;
  }
  if (
    isBrowser() &&
    (prefs.windowFrame === "book" || prefs.windowFrame === "borderless")
  ) {
    document.documentElement.dataset.spFrame = prefs.windowFrame;
  }
  if (
    isBrowser() &&
    (prefs.transcriptLayout === "bubble" || prefs.transcriptLayout === "editorial")
  ) {
    document.documentElement.dataset.spTranscriptLayout = prefs.transcriptLayout;
  }
  if (isBrowser() && prefs.aiContextBadgeIcon !== undefined) {
    document.documentElement.dataset.spAiContextIcon = normalizeAiContextBadgeIcon(prefs.aiContextBadgeIcon);
  }
}

/**
 * Connects Weaver UI theme/density/motion/locale controllers to a UiBridge
 * (defaults to `window.__vortexShell` injected by `@hikoo-core/ai-sky-shell`).
 */
export function bindShellPreferences(
  bridge?: UiBridge | null,
  targets: BindPreferencesTargets = {},
): () => void {
  const resolvedBridge =
    bridge ??
    (isBrowser()
      ? ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
          | UiBridge
          | undefined)
      : undefined);
  if (!resolvedBridge) return () => undefined;

  void resolvedBridge
    .getPreferences()
    .then((prefs) => applyUiPreferences(prefs, targets))
    .catch(() => undefined);

  return resolvedBridge.onPreferencesChange((prefs) => {
    applyUiPreferences(prefs, targets);
  });
}
