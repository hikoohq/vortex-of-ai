import type { EmbeddedViewBounds, ShellCapturedViewImage } from "./shell.js";

export interface PreviewState {
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
}

export interface PreviewMountInput {
  workspaceId: string;
  url: string;
}

export interface PreviewTarget {
  previewId: string;
}

export interface PreviewChangedEvent extends PreviewTarget {
  state: PreviewState;
}

export type PreviewCaptureResult = Pick<ShellCapturedViewImage, "dataUrl" | "width" | "height">;
export const PREVIEW_CHANGED_EVENT = "preview.changed";

/** Invoke parameters in CSS pixels when bounds are supplied. */
export interface PreviewRpc {
  "preview.mount": { input: PreviewMountInput; result: PreviewChangedEvent };
  "preview.navigate": { input: PreviewTarget & { url: string }; result: PreviewState };
  "preview.back": { input: PreviewTarget; result: PreviewState };
  "preview.forward": { input: PreviewTarget; result: PreviewState };
  "preview.reload": { input: PreviewTarget; result: PreviewState };
  "preview.setBounds": { input: PreviewTarget & { bounds: EmbeddedViewBounds }; result: void };
  "preview.show": { input: PreviewTarget; result: void };
  "preview.hide": { input: PreviewTarget; result: void };
  "preview.dispose": { input: PreviewTarget; result: void };
  "preview.openExternal": { input: PreviewTarget; result: void };
  "preview.capture": { input: PreviewTarget; result: PreviewCaptureResult };
}
