import { useEffect, useRef, useState, type CSSProperties } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { dialogStack } from "./dialog-stack.js";
import type { ChatImageUploadMime } from "./image-upload.js";
import { useSurfaceScopeActive } from "./surface-scope.js";
import { LightDialog } from "./surfaces.js";

export interface ChatAttachmentItem {
  readonly id: string;
  readonly mimeType: ChatImageUploadMime;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string;
}

export type ChatAttachmentSourceState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly src: string }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly message?: string };

export interface ChatAttachmentGalleryProps {
  attachments: readonly ChatAttachmentItem[];
  resolveSrc: (attachment: ChatAttachmentItem) => ChatAttachmentSourceState;
  onRetry?: (attachment: ChatAttachmentItem) => void;
  onOpenLightbox?: (index: number) => void;
  className?: string;
}

export interface ChatImageLightboxProps {
  open: boolean;
  images: readonly ChatAttachmentItem[];
  index: number;
  resolveSrc: (attachment: ChatAttachmentItem) => ChatAttachmentSourceState;
  onIndexChange: (nextIndex: number) => void;
  onClose: () => void;
  onRetry?: (attachment: ChatAttachmentItem) => void;
}

export function formatAttachmentBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function computeSingleTileStyle(width?: number, height?: number): CSSProperties | undefined {
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  const ratio = Math.max(0.45, Math.min(2.4, width / height));
  let boxW = Math.min(260, width);
  let boxH = boxW / ratio;
  if (boxH > 220) {
    boxH = 220;
    boxW = boxH * ratio;
  }
  if (boxH < 76) {
    boxH = 76;
    boxW = Math.min(260, boxH * ratio);
  }
  const w = Math.max(1, Math.round(boxW));
  const h = Math.max(1, Math.round(boxH));
  return {
    width: `${w}px`,
    aspectRatio: `${w} / ${h}`,
  };
}

function BrokenImageIcon() {
  return (
    <svg className="spt-attach-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 15-4.5-4.5-6 6" />
      <path d="m3 3 18 18" />
    </svg>
  );
}

/**
 * Shared #10 chat image thumbnail grid compatible with both `bubble` and `editorial`
 * transcript layouts. Preserves aspect ratio to avoid layout shift and degrades gracefully
 * on missing/corrupt attachments.
 */
export function ChatAttachmentGallery({
  attachments,
  resolveSrc,
  onRetry,
  onOpenLightbox,
  className = "",
}: ChatAttachmentGalleryProps) {
  useUiLocale();
  const [brokenSrcs, setBrokenSrcs] = useState<ReadonlySet<string>>(() => new Set());

  if (attachments.length === 0) return null;
  const isSingle = attachments.length === 1;
  const isCompactGrid = attachments.length >= 5;

  return (
    <div
      className={`spt-attach-gallery${className ? ` ${className}` : ""}`}
      data-count={isSingle ? "1" : "multi"}
      data-layout={isCompactGrid ? "compact-grid" : undefined}
      data-attach-count={attachments.length}
    >
      {attachments.map((att, idx) => {
        const state = resolveSrc(att);
        const label = att.name || tr("shared.chatAttach.imageAlt", "图片 {index}", { index: idx + 1 });
        const style = isSingle ? computeSingleTileStyle(att.width, att.height) : undefined;
        const isReady = state.status === "ready" && !brokenSrcs.has(state.src);

        if (state.status === "loading") {
          return (
            <div
              key={att.id}
              className="spt-attach-tile is-loading"
              style={style}
              aria-busy="true"
              aria-label={tr("shared.chatAttach.loading", "正在加载图片…")}
            />
          );
        }

        if (state.status === "missing") {
          return (
            <div key={att.id} className="spt-attach-fallback is-missing" data-attach-state="missing">
              <BrokenImageIcon />
              <span className="spt-attach-fallback-text">
                {tr("shared.chatAttach.missing", "图片文件已不存在")}
              </span>
            </div>
          );
        }

        if (!isReady) {
          return (
            <div key={att.id} className="spt-attach-fallback is-error" data-attach-state="error">
              <BrokenImageIcon />
              <span className="spt-attach-fallback-text">
                {tr("shared.chatAttach.loadFailed", "图片加载失败")}
              </span>
              {onRetry && (
                <button
                  type="button"
                  className="spt-attach-retry"
                  onClick={() => {
                    if (state.status === "ready") {
                      setBrokenSrcs((prev) => {
                        const next = new Set(prev);
                        next.delete(state.src);
                        return next;
                      });
                    }
                    onRetry(att);
                  }}
                >
                  {tr("shared.chatAttach.retry", "重试")}
                </button>
              )}
            </div>
          );
        }

        return (
          <button
            key={att.id}
            type="button"
            className="spt-attach-tile is-ready"
            style={style}
            aria-label={tr("shared.chatAttach.openPreview", "查看大图：{name}", { name: label })}
            onClick={() => onOpenLightbox?.(idx)}
          >
            <img
              className="spt-attach-img"
              src={state.src}
              alt={label}
              loading="lazy"
              decoding="async"
              onError={() => {
                setBrokenSrcs((prev) => {
                  const next = new Set(prev);
                  next.add(state.src);
                  return next;
                });
              }}
            />
            {att.mimeType === "image/gif" && (
              <span className="spt-attach-badge" aria-hidden="true">GIF</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Shared #10 image preview lightbox built as a thin wrapper on `<LightDialog>`.
 * Inherits `#3` `SurfaceScopeProvider`, `dialogStack` (Escape, backdrop click, focus trap, inert),
 * and supports keyboard `ArrowLeft`/`ArrowRight` navigation for multi-image messages.
 */
export function ChatImageLightbox({
  open,
  images,
  index,
  resolveSrc,
  onIndexChange,
  onClose,
  onRetry,
}: ChatImageLightboxProps) {
  useUiLocale();
  const scopeActive = useSurfaceScopeActive();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const [actualSize, setActualSize] = useState(false);
  const [loadedDims, setLoadedDims] = useState<{ id: string; width: number; height: number } | null>(null);
  const safeIndex = images.length > 0 ? Math.max(0, Math.min(index, images.length - 1)) : 0;
  const current = images[safeIndex];
  const canNavigate = images.length > 1;

  useEffect(() => {
    setActualSize(false);
  }, [open, safeIndex, current?.id]);

  useEffect(() => {
    if (!open || !scopeActive || !canNavigate) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const layer = stageRef.current?.closest<HTMLElement>("[data-dialog-stack-layer='true']");
      if (!layer || layer.dataset.stackTop !== "true" || dialogStack.topLayer() !== layer || layer.hasAttribute("inert")) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onIndexChange((safeIndex - 1 + images.length) % images.length);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onIndexChange((safeIndex + 1) % images.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, scopeActive, canNavigate, safeIndex, images.length, onIndexChange]);

  const state = current ? resolveSrc(current) : { status: "missing" as const };
  const isReady = state.status === "ready" && brokenSrc !== state.src;
  const title = current?.name || tr("shared.chatAttach.previewTitle", "查看图片");
  const eyebrow = canNavigate
    ? tr("shared.chatAttach.counter", "第 {current} / {total} 张", {
        current: safeIndex + 1,
        total: images.length,
      })
    : tr("shared.chatAttach.previewEyebrow", "图片附件");
  const matchedLoadedDims = current && loadedDims && loadedDims.id === current.id ? loadedDims : null;
  const displayWidth = current?.width || matchedLoadedDims?.width;
  const displayHeight = current?.height || matchedLoadedDims?.height;
  const metaParts = [
    displayWidth && displayHeight ? `${displayWidth}×${displayHeight}` : "",
    current ? formatAttachmentBytes(current.bytes) : "",
    actualSize ? tr("shared.chatAttach.actualSizeMeta", "100% 原寸 · 可滚动查看") : "",
  ].filter(Boolean);

  return (
    <LightDialog
      open={open && Boolean(current)}
      onClose={onClose}
      size="lg"
      eyebrow={eyebrow}
      title={title}
      className="spt-lightbox-dialog"
      footer={
        <div className="spt-lightbox-foot">
          <span className="spt-lightbox-meta">{metaParts.join(" · ")}</span>
          <div className="spt-lightbox-actions">
            {isReady && (
              <Button
                size="small"
                variant="quiet"
                className={actualSize ? "spt-lightbox-zoom-btn is-active" : "spt-lightbox-zoom-btn"}
                data-lightbox-control="image-mode"
                aria-pressed={actualSize}
                onClick={() => setActualSize((v) => !v)}
              >
                {actualSize
                  ? tr("shared.chatAttach.zoomFit", "适配窗口")
                  : tr("shared.chatAttach.zoomActual", "1:1 原寸")}
              </Button>
            )}
            {canNavigate && (
              <div className="spt-lightbox-nav">
                <Button
                  size="small"
                  variant="quiet"
                  aria-label={tr("shared.chatAttach.prev", "上一张")}
                  onClick={() => onIndexChange((safeIndex - 1 + images.length) % images.length)}
                >
                  ← {tr("shared.chatAttach.prev", "上一张")}
                </Button>
                <span className="spt-lightbox-count">
                  {safeIndex + 1} / {images.length}
                </span>
                <Button
                  size="small"
                  variant="quiet"
                  aria-label={tr("shared.chatAttach.next", "下一张")}
                  onClick={() => onIndexChange((safeIndex + 1) % images.length)}
                >
                  {tr("shared.chatAttach.next", "下一张")} →
                </Button>
              </div>
            )}
          </div>
        </div>
      }
    >
      <div
        className={`spt-lightbox-stage${actualSize ? " is-actual" : ""}`}
        data-image-mode={actualSize ? "actual" : "fit"}
        ref={stageRef}
      >
        {isReady ? (
          <img
            className={`spt-lightbox-img${actualSize ? " is-actual" : ""}`}
            src={state.src}
            alt={title}
            title={
              actualSize
                ? tr("shared.chatAttach.clickZoomFit", "点击切回适配窗口")
                : tr("shared.chatAttach.clickZoomActual", "点击查看 1:1 原始分辨率")
            }
            onClick={() => setActualSize((v) => !v)}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (current && img.naturalWidth > 0 && img.naturalHeight > 0) {
                setLoadedDims({ id: current.id, width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            onError={() => setBrokenSrc(state.src)}
          />
        ) : state.status === "loading" ? (
          <div className="spt-lightbox-status" aria-busy="true">
            {tr("shared.chatAttach.loading", "正在加载图片…")}
          </div>
        ) : (
          <div className="spt-lightbox-status">
            <BrokenImageIcon />
            <span>
              {state.status === "missing"
                ? tr("shared.chatAttach.missing", "图片文件已不存在")
                : tr("shared.chatAttach.loadFailed", "图片加载失败")}
            </span>
            {state.status !== "missing" && current && onRetry && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  setBrokenSrc(null);
                  onRetry(current);
                }}
              >
                {tr("shared.chatAttach.retry", "重试")}
              </Button>
            )}
          </div>
        )}
      </div>
    </LightDialog>
  );
}
