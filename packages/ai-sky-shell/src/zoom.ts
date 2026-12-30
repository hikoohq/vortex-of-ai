import { sanitizeUiZoom, type EmbeddedViewBounds } from "@hikoo-core/ai-law-contracts";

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
