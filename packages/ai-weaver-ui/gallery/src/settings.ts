import { i18n, motion, sound, theme } from "../../src/index.js";
import { useUiLocale, type HostSurface } from "../../src/react/index.js";
import type { Pair } from "./data.js";

export type GalleryWidth = 1440 | 900 | 390;

export interface GallerySettings {
  theme: "day" | "night";
  locale: "zh-CN" | "en";
  surface: HostSurface;
  width: GalleryWidth;
  motion: "system" | "reduced";
  sound: boolean;
}

/** Frame-only start state, handy for reproducible screenshots. */
export interface FrameStart {
  tab?: string;
  view?: "split" | "list" | "detail";
  flip?: string;
  select?: string;
  filters?: boolean;
  density?: "compact" | "expanded";
}

export const SETTINGS_MESSAGE = "weaver-gallery:settings";

export function readSettings(params: URLSearchParams): GallerySettings {
  const width = Number(params.get("width"));
  return {
    theme: params.get("theme") === "night" ? "night" : "day",
    locale: params.get("lang") === "en" ? "en" : "zh-CN",
    surface: params.get("surface") === "embedded" ? "embedded" : "standalone",
    width: width === 900 || width === 390 ? width : 1440,
    motion: params.get("motion") === "reduced" ? "reduced" : "system",
    sound: params.get("sound") === "on",
  };
}

export function readFrameStart(params: URLSearchParams): FrameStart {
  const view = params.get("view");
  return {
    tab: params.get("tab") ?? undefined,
    view: view === "list" || view === "detail" || view === "split" ? view : undefined,
    flip: params.get("flip") ?? undefined,
    select: params.get("select") ?? undefined,
    filters: params.has("filters"),
    density: params.get("density") === "compact" ? "compact" : params.get("density") === "expanded" ? "expanded" : undefined,
  };
}

export function settingsQuery(settings: GallerySettings): string {
  const params = new URLSearchParams({
    theme: settings.theme,
    lang: settings.locale === "en" ? "en" : "zh",
    surface: settings.surface,
    width: String(settings.width),
    motion: settings.motion,
    sound: settings.sound ? "on" : "off",
  });
  return params.toString();
}

/** Applies theme / locale / motion / sound / host class to this document. */
export function applySettings(settings: GallerySettings, frame: boolean): void {
  theme.set(settings.theme);
  i18n.set(settings.locale);
  motion.set(settings.motion);
  sound.set(settings.sound);
  const root = document.documentElement;
  root.lang = settings.locale;
  if (frame) root.classList.toggle("is-embedded", settings.surface === "embedded");
}

/** Picks the current-locale half of a [中文, English] pair and re-renders on change. */
export function useT(): (pair: Pair | readonly [string, string]) => string {
  const locale = useUiLocale();
  const en = locale.startsWith("en");
  return (pair) => (en ? pair[1] : pair[0]);
}

export function formatUpdated(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
}
