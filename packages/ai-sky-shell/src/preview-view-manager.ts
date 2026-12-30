import { randomUUID } from "node:crypto";
import type { WebContentsView } from "electron";
import {
  failedPrecondition, forbidden, invalidArgument, isValidHikooId, unavailable,
  type EmbeddedViewBounds, type PreviewChangedEvent, type PreviewState,
} from "@hikoo-core/ai-law-contracts";
import { parseWithSchema, z } from "@hikoo-core/ai-tide-core";
import { sharedCaptureGate, type CaptureGate } from "./capture-image.js";
import { applyZoomFactor, normalizeZoomFactor } from "./zoom.js";

interface PreviewOwner {
  webContentsId: number;
  documentId: string;
}

interface PreviewSurface {
  parent: EmbeddedViewBounds;
  window: EmbeddedViewBounds;
  zoom: number;
}

interface Preview {
  previewId: string;
  workspaceId: string;
  owner: PreviewOwner;
  state: PreviewState;
  bounds?: EmbeddedViewBounds;
  requested: boolean;
  visible: boolean;
  loaded: boolean;
  revision: number;
}

const boundsInput = z.strictObject({ x: z.number(), y: z.number(), width: z.number().nonnegative(), height: z.number().nonnegative() });
const targetInput = z.strictObject({ previewId: z.uuid() });
const navigateInput = { url: z.string().min(1) };
const MAX_PNG_BYTES = 2 * 1024 * 1024;

function httpUrl(value: string) {
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password) return url.href;
  } catch {}
}

function requireUrl(value: string): string {
  const url = httpUrl(value);
  if (!url) throw invalidArgument("Preview requires an HTTP or HTTPS URL without credentials.");
  return url;
}

export function previewBounds({ x, y, width, height }: EmbeddedViewBounds, { parent, window, zoom }: PreviewSurface): EmbeddedViewBounds {
  const left = Math.ceil(Math.max(parent.x + x * zoom, parent.x, window.x));
  const top = Math.ceil(Math.max(parent.y + y * zoom, parent.y, window.y));
  const right = Math.floor(Math.min(parent.x + (x + width) * zoom, parent.x + parent.width, window.x + window.width));
  const bottom = Math.floor(Math.min(parent.y + (y + height) * zoom, parent.y + parent.height, window.y + window.height));
  return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export class PreviewViewManager {
  private current?: Preview;
  private view?: WebContentsView;
  private removeDownloadGuard?: () => void;

  constructor(private readonly options: {
    create(partition: string): WebContentsView;
    mount(view: WebContentsView): void;
    unmount(view: WebContentsView): void;
    isCurrent(owner: PreviewOwner): boolean;
    surface(owner: PreviewOwner): PreviewSurface | undefined;
    changed(owner: PreviewOwner, event: PreviewChangedEvent): void;
    openExternal(url: string): Promise<void>;
    capture?: CaptureGate;
    getZoom?: () => number;
  }) {}

  private currentZoom(): number {
    return normalizeZoomFactor(this.options.getZoom?.() ?? 1);
  }

  /** Keeps the preview page aligned with the global page zoom. */
  setZoomFactor(zoom: number): void {
    const factor = normalizeZoomFactor(zoom);
    if (this.view && !this.view.webContents.isDestroyed()) applyZoomFactor(this.view.webContents, factor);
    this.refresh();
  }

  private ensureView() {
    if (this.view) return this.view;
    const view = this.options.create("hikoo-preview-" + randomUUID());
    const contents = view.webContents;
    applyZoomFactor(contents, this.currentZoom());
    contents.on("did-finish-load", () => applyZoomFactor(contents, this.currentZoom()));
    view.setVisible(false);
    const cancelDownload = (event: Electron.Event) => event.preventDefault();
    const session = contents.session;
    session.on("will-download", cancelDownload);
    this.removeDownloadGuard = () => session.off("will-download", cancelDownload);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    const guard = (event: Electron.Event & { url: string }) => {
      if (!httpUrl(event.url)) event.preventDefault();
    };
    contents.on("will-frame-navigate", guard);
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("did-start-navigation", (_event, url, inPage, isMainFrame) => {
      if (this.view === view && this.current && isMainFrame && !inPage) {
        this.current.revision++;
        this.update(this.current, { loading: true, ...(httpUrl(url) && { url }), error: undefined });
      }
    });
    const readState = (committed = false) => {
      if (this.view !== view || !this.current || contents.isDestroyed()) return;
      this.update(this.current, {
        url: committed ? httpUrl(contents.getURL()) ?? this.current.state.url : this.current.state.url,
        loading: contents.isLoadingMainFrame(),
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
      });
    };
    contents.on("did-navigate", () => readState(true));
    contents.on("did-navigate-in-page", () => readState(true));
    contents.on("did-stop-loading", () => readState());
    contents.on("did-fail-load", (_event, code, _description, url, mainFrame) => {
      if (this.view === view && this.current && mainFrame && code !== -3 && url === this.current.state.url) {
        this.update(this.current, { loading: false, error: "Preview navigation failed." });
      }
    });
    contents.on("render-process-gone", () => {
      if (this.view !== view || !this.current) return;
      this.update(this.current, { loading: false, error: "The preview renderer exited." });
      this.dispose();
    });
    this.options.mount(view);
    this.view = view;
    return view;
  }

  private update(preview: Preview, patch: Partial<PreviewState>) {
    if (this.current !== preview) return;
    preview.state = { ...preview.state, ...patch };
    this.options.changed(preview.owner, { previewId: preview.previewId, state: preview.state });
  }

  private target(owner: PreviewOwner, previewId: string) {
    const active = this.current;
    if (!active || active.previewId !== previewId || active.owner.documentId !== owner.documentId ||
      active.owner.webContentsId !== owner.webContentsId || !this.view) throw forbidden("Preview no longer belongs to this document.");
    return { active, view: this.view };
  }

  private async navigate(active: Preview, view: WebContentsView, url: string) {
    active.revision++;
    this.update(active, { url, loading: true, error: undefined });
    const loaded = await view.webContents.loadURL(url).then(() => true, () => false);
    if (!this.options.isCurrent(active.owner)) {
      if (this.current === active) this.dispose();
      throw forbidden("Preview no longer belongs to this document.");
    }
    this.target(active.owner, active.previewId);
    if (loaded) {
      active.loaded = true;
      this.refresh();
    } else if (active.state.url === url && view.webContents.getURL() !== url) {
      this.update(active, { loading: false, error: "Preview navigation failed." });
    }
    return active.state;
  }

  async invoke(owner: PreviewOwner, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.options.isCurrent(owner)) throw forbidden("Preview no longer belongs to this document.");
    if (method === "preview.mount") {
      const { workspaceId, url } = parseWithSchema(z.strictObject({ workspaceId: z.string(), ...navigateInput }), params, method);
      if (!isValidHikooId(workspaceId)) throw invalidArgument("Expected a workspace ID.");
      const target = requireUrl(url);
      const previous = this.current;
      this.hide();
      const view = this.ensureView(), contents = view.webContents;
      const active = this.current = {
        previewId: randomUUID(), workspaceId, owner, requested: false, visible: false, loaded: false, revision: 0,
        state: { url: target, loading: true, canGoBack: false, canGoForward: false },
      };
      await this.navigate(active, view, target);
      if (previous && (previous.workspaceId !== workspaceId || previous.owner.documentId !== owner.documentId)) {
        contents.navigationHistory.clear();
        this.update(active, { canGoBack: false, canGoForward: false });
      }
      return { previewId: active.previewId, state: active.state };
    }
    const schema = method === "preview.navigate" ? targetInput.extend(navigateInput)
      : method === "preview.setBounds" ? targetInput.extend({ bounds: boundsInput }) : targetInput;
    const { previewId } = parseWithSchema(schema, params, method);
    const { active, view } = this.target(owner, previewId);
    const contents = view.webContents, history = contents.navigationHistory;
    switch (method) {
      case "preview.navigate": return this.navigate(active, view, requireUrl(String(params.url)));
      case "preview.back": if (active.loaded && history.canGoBack()) history.goBack(); return active.state;
      case "preview.forward": if (active.loaded && history.canGoForward()) history.goForward(); return active.state;
      case "preview.reload":
        if (!active.loaded) return this.navigate(active, view, active.state.url);
        contents.reload();
        return active.state;
      case "preview.setBounds": active.bounds = parseWithSchema(boundsInput, params.bounds, method); this.refresh(); return;
      case "preview.show": active.requested = true; this.refresh(); return;
      case "preview.hide": this.hide(); return;
      case "preview.dispose": this.dispose(); return;
      case "preview.openExternal": return this.options.openExternal(requireUrl(active.state.url));
      case "preview.capture": return this.capture(active, view);
      default: throw invalidArgument("Unknown preview method.");
    }
  }

  private async capture(active: Preview, view: WebContentsView) {
    if (!active.visible || active.state.loading) throw failedPrecondition("Open the preview before taking a screenshot.");
    const { revision } = active;
    const contents = view.webContents;
    let image = await (this.options.capture ?? sharedCaptureGate)(() => contents.capturePage(), contents.id);
    if (this.current !== active || !active.visible || active.revision !== revision) throw unavailable("The preview changed during capture.");
    if (!image || image.isEmpty()) throw unavailable("Preview capture is unavailable.");
    let png = image.toPNG();
    while (png.length > MAX_PNG_BYTES) {
      const { width } = image.getSize();
      if (width <= 1) throw unavailable("The preview image exceeds the attachment limit.");
      image = image.resize({ width: Math.max(1, Math.floor(width * 0.75)) });
      png = image.toPNG();
    }
    return { dataUrl: "data:image/png;base64," + png.toString("base64"), ...image.getSize() };
  }

  refresh() {
    const active = this.current, view = this.view;
    if (!active || !view) return;
    const surface = active.loaded && active.requested && active.bounds ? this.options.surface(active.owner) : undefined;
    const bounds = surface && active.bounds && previewBounds(active.bounds, surface);
    const visible = Boolean(bounds && bounds.width > 0 && bounds.height > 0);
    if (bounds && visible) view.setBounds(bounds);
    if (visible !== active.visible) {
      active.revision++;
      active.visible = visible;
      view.setVisible(visible);
    }
  }

  hide() {
    if (!this.current) return;
    this.current.requested = false;
    this.refresh();
  }

  releaseOwner(webContentsId: number) {
    if (this.current?.owner.webContentsId === webContentsId) this.dispose();
  }

  dispose() {
    const view = this.view;
    this.current = this.view = undefined;
    if (!view) return;
    this.removeDownloadGuard?.();
    this.removeDownloadGuard = undefined;
    this.options.unmount(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }
}
