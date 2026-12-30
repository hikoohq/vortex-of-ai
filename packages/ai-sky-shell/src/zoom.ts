import type * as Electron from "electron";
import { sanitizeUiZoom, stepUiZoom, type EmbeddedViewBounds } from "@hikoo-core/ai-law-contracts";
import type { PreferencesStore } from "./preferences.js";

export interface ZoomableContents {
  isDestroyed?(): boolean;
  setZoomFactor?(factor: number): void;
  getZoomFactor?(): number;
}

export function normalizeZoomFactor(zoom: unknown): number {
  return sanitizeUiZoom(zoom);
}

/**
 * Renderer-reported geometry is in CSS pixels; Electron `WebContentsView.setBounds` is in window
 * DIP. With a global page zoom factor these differ by exactly `zoom`, so every native view bound
 * crosses this single conversion boundary.
 */
export function scaleBoundsToDip(bounds: EmbeddedViewBounds, zoom: number): EmbeddedViewBounds {
  const factor = normalizeZoomFactor(zoom);
  if (factor === 1) {
    return {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    };
  }
  const left = Math.round(bounds.x * factor);
  const top = Math.round(bounds.y * factor);
  const right = Math.round((bounds.x + bounds.width) * factor);
  const bottom = Math.round((bounds.y + bounds.height) * factor);
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export function scaleAnchorToDip(anchor: { right: number; bottom: number }, zoom: number): { right: number; bottom: number } {
  const factor = normalizeZoomFactor(zoom);
  return { right: Math.round(anchor.right * factor), bottom: Math.round(anchor.bottom * factor) };
}

export function applyZoomFactor(contents: ZoomableContents | undefined, zoom: number): void {
  if (!contents || contents.isDestroyed?.() || typeof contents.setZoomFactor !== "function") return;
  try {
    contents.setZoomFactor(normalizeZoomFactor(zoom));
  } catch {
    // A closing webContents can reject zoom updates; the next mount applies the current factor.
  }
}

/**
 * Replaces Electron's default View zoom roles, which would otherwise scale only the focused view
 * (and bypass uiZoom / terminal isolation), with menu items that step the shared uiZoom preference.
 * Accelerators are display-only; the preload key listener routes real key presses.
 */
export function installZoomApplicationMenu(
  electron: typeof Electron,
  preferences: Pick<PreferencesStore, "get" | "update">,
): void {
  const menu = electron.Menu;
  if (!menu || typeof menu.buildFromTemplate !== "function" || typeof menu.setApplicationMenu !== "function") return;
  const isMac = process.platform === "darwin";
  const zh = preferences.get().locale === "zh-CN";
  const step = (action: "in" | "out" | "reset") => {
    const next = stepUiZoom(preferences.get().uiZoom, action);
    void preferences.update({ uiZoom: next }).catch(() => undefined);
  };
  // Only macOS shows the hint without registering the chord; elsewhere the preload owns the keys
  // so the terminal keeps its own Cmd/Ctrl +=/-/0 font shortcuts.
  const hint = (accelerator: string) => (isMac ? { accelerator, registerAccelerator: false } : {});
  const viewItems: Electron.MenuItemConstructorOptions[] = [
    { label: zh ? "放大界面" : "Zoom In", ...hint("CommandOrControl+="), click: () => step("in") },
    { label: zh ? "缩小界面" : "Zoom Out", ...hint("CommandOrControl+-"), click: () => step("out") },
    { label: zh ? "实际大小（100%）" : "Actual Size (100%)", ...hint("CommandOrControl+0"), click: () => step("reset") },
    { type: "separator" },
    { role: "reload" },
    { role: "forceReload" },
    { role: "toggleDevTools" },
    { type: "separator" },
    { role: "togglefullscreen" },
  ];
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ label: electron.app?.name ?? "Hikoo", submenu: [
      { role: "about" },
      { type: "separator" },
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      { role: "quit" },
    ] } as Electron.MenuItemConstructorOptions] : []),
    { label: zh ? "编辑" : "Edit", submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ] },
    { label: zh ? "视图" : "View", submenu: viewItems },
    ...(isMac ? [{ role: "windowMenu" } as Electron.MenuItemConstructorOptions] : []),
  ];
  menu.setApplicationMenu(menu.buildFromTemplate(template));
}
