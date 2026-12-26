import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "../i18n.js";
import { isMacShortcutPlatform } from "../quick-switch-shortcut.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";

export interface LocalMediaPlayerProps {
  kind: "video" | "audio";
  /** 受权本地媒体流 URL；远端或不支持时为空 */
  src?: string | null;
  mimeType?: string;
  fileName: string;
  fileSize?: number;
  /** 远端节点或当前壳不支持流预览时的诚实降级原因 */
  unavailableReason?: "remote" | "unsupported";
  /** 仅桌面本机环境可用时传入；未传入时不渲染对应按钮（零死按钮） */
  onOpenDefaultApp?: () => void | Promise<void>;
  onRevealInFolder?: () => void | Promise<void>;
  className?: string;
}

const MIME_TAG_LABELS: Readonly<Record<string, string>> = {
  "video/mp4": "MP4",
  "video/webm": "WEBM",
  "video/quicktime": "MOV",
  "audio/mpeg": "MP3",
  "audio/wav": "WAV",
  "audio/mp4": "M4A",
  "audio/ogg": "OGG",
  "audio/flac": "FLAC",
};

export function formatLocalMediaTag(mimeType?: string, fileName?: string): string {
  const normalizedMime = mimeType?.trim().toLowerCase();
  if (normalizedMime && MIME_TAG_LABELS[normalizedMime]) {
    return MIME_TAG_LABELS[normalizedMime];
  }
  const dot = fileName ? fileName.lastIndexOf(".") : -1;
  if (fileName && dot > 0 && dot < fileName.length - 1) {
    const ext = fileName.slice(dot + 1).trim();
    if (ext && ext.length <= 8 && /^[a-z0-9]+$/i.test(ext)) {
      return ext.toUpperCase();
    }
  }
  return normalizedMime ? normalizedMime.toUpperCase() : "";
}

export function formatLocalMediaSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatLocalMediaDuration(seconds?: number | null): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function MediaGlyph({ kind, warning = false }: { kind: "video" | "audio"; warning?: boolean }) {
  if (warning) {
    return (
      <svg className="sp-local-media-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 4.5 20.2 19H3.8L12 4.5Z" />
        <path d="M12 10v4m0 2.6h.01" />
      </svg>
    );
  }
  if (kind === "video") {
    return (
      <svg className="sp-local-media-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3.5" y="5.5" width="17" height="13" rx="2.2" />
        <path d="m10 9.4 5 2.6-5 2.6V9.4Z" />
      </svg>
    );
  }
  return (
    <svg className="sp-local-media-glyph" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M9 17.5a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0Zm0 0V6.8l10-2v9.7" />
      <circle cx="16.8" cy="14.5" r="2.2" />
    </svg>
  );
}

interface MediaMetaState {
  key: string;
  dimensions: { width: number; height: number } | null;
  duration: number | null;
}

export function LocalMediaPlayer({
  kind,
  src,
  mimeType,
  fileName,
  fileSize,
  unavailableReason,
  onOpenDefaultApp,
  onRevealInFolder,
  className = "",
}: LocalMediaPlayerProps) {
  useUiLocale();
  const bridge = useUiBridge();

  const normalizedSrc = typeof src === "string" && src.trim() ? src.trim() : "";
  const mediaKey = `${kind}\0${normalizedSrc}\0${fileName}`;

  const [errorForKey, setErrorForKey] = useState<string | null>(null);
  const [metaState, setMetaState] = useState<MediaMetaState | null>(null);
  const [openingDefault, setOpeningDefault] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const decodeError = errorForKey === mediaKey;
  const activeMeta = metaState?.key === mediaKey ? metaState : null;

  const isMac = isMacShortcutPlatform(bridge?.platform);
  const openLabel = openingDefault
    ? tr("shared.localMedia.opening", "正在打开…")
    : tr("shared.localMedia.openDefaultApp", "用系统默认应用打开");
  const revealLabel = isMac
    ? tr("shared.localMedia.revealFinder", "在访达中显示")
    : tr("shared.localMedia.revealFileManager", "在文件管理器中显示");

  const handleOpenDefault = useCallback(async () => {
    if (!onOpenDefaultApp || openingDefault) return;
    setOpeningDefault(true);
    try {
      await onOpenDefaultApp();
    } catch {
      // Caller reports user-facing error; avoid unhandled rejection inside button handler.
    } finally {
      if (mountedRef.current) setOpeningDefault(false);
    }
  }, [onOpenDefaultApp, openingDefault]);

  const handleReveal = useCallback(async () => {
    if (!onRevealInFolder || revealing) return;
    setRevealing(true);
    try {
      await onRevealInFolder();
    } catch {
      // Caller reports user-facing error; avoid unhandled rejection inside button handler.
    } finally {
      if (mountedRef.current) setRevealing(false);
    }
  }, [onRevealInFolder, revealing]);

  const kindLabel =
    kind === "video"
      ? tr("shared.localMedia.videoLabel", "视频")
      : tr("shared.localMedia.audioLabel", "音频");
  const formatTag = formatLocalMediaTag(mimeType, fileName);
  const sizeText = formatLocalMediaSize(fileSize);
  const durationText = formatLocalMediaDuration(activeMeta?.duration);
  const resolutionText = activeMeta?.dimensions
    ? `${activeMeta.dimensions.width}×${activeMeta.dimensions.height}`
    : "";

  const rootClass = `sp-local-media${className ? ` ${className}` : ""}`;

  // 1) Remote or unavailable stream fallback — never mounts <video>/<audio> (0 failed requests)
  if (unavailableReason === "remote" || unavailableReason === "unsupported" || !normalizedSrc) {
    const isRemote = unavailableReason === "remote";
    const showOpen = !isRemote && Boolean(onOpenDefaultApp);
    const showReveal = !isRemote && Boolean(onRevealInFolder);
    const hasActions = showOpen || showReveal;
    const title = isRemote
      ? tr("shared.localMedia.remoteUnavailableTitle", "当前为远端或网页环境，暂不支持本机音视频流")
      : tr("shared.localMedia.unsupportedTitle", "当前环境暂不支持直接播放该音视频");
    const text = isRemote
      ? tr(
          "shared.localMedia.remoteUnavailableText",
          "出于安全隔离，本机音视频流预览与系统默认应用打开仅在桌面端本机运行时可用。",
        )
      : hasActions
        ? tr(
            "shared.localMedia.unsupportedText",
            "未能获取本地媒体流地址，可使用系统默认应用打开或在文件管理器中查看。",
          )
        : tr(
            "shared.localMedia.unsupportedNoActionsText",
            "未能获取该文件的本地媒体流地址，当前环境暂不支持直接播放。",
          );

    return (
      <div
        className={rootClass}
        data-local-media-player=""
        data-media-kind={kind}
        data-media-state={isRemote ? "remote" : "unsupported"}
      >
        <div className="sp-local-media-fallback" role="status">
          <div className="sp-local-media-icon-badge" aria-hidden="true">
            <MediaGlyph kind={kind} />
          </div>
          <div className="sp-local-media-fallback-copy">
            <h3 className="sp-local-media-fallback-title">{title}</h3>
            <p className="sp-local-media-fallback-text">{text}</p>
          </div>
          <div className="sp-local-media-pills">
            <span className="sp-local-media-pill">{kindLabel}</span>
            {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
            {sizeText && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeText}</span>}
          </div>
          {hasActions && (
            <div className="sp-local-media-actions">
              {showOpen && (
                <Button
                  size="small"
                  variant="primary"
                  busy={openingDefault}
                  data-local-media-action="open-default"
                  onClick={() => void handleOpenDefault()}
                >
                  {openLabel}
                </Button>
              )}
              {showReveal && (
                <Button
                  size="small"
                  variant={showOpen ? "default" : "primary"}
                  busy={revealing}
                  data-local-media-action="reveal"
                  onClick={() => void handleReveal()}
                >
                  {revealLabel}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 2) Codec / decode failure fallback — unmounts <video>/<audio> immediately (no dead black frame)
  if (decodeError) {
    const hasActions = Boolean(onOpenDefaultApp || onRevealInFolder);
    return (
      <div
        className={rootClass}
        data-local-media-player=""
        data-media-kind={kind}
        data-media-state="error"
      >
        <div className="sp-local-media-fallback is-error" role="status">
          <div className="sp-local-media-icon-badge is-error" aria-hidden="true">
            <MediaGlyph kind={kind} warning />
          </div>
          <div className="sp-local-media-fallback-copy">
            <h3 className="sp-local-media-fallback-title">
              {tr("shared.localMedia.decodeErrorTitle", "内置播放器暂不支持该编码格式")}
            </h3>
            <p className="sp-local-media-fallback-text">
              {hasActions
                ? tr(
                    "shared.localMedia.decodeErrorText",
                    "「{name}」使用了浏览器内置解码器暂不支持的编码或容器（如部分 H.265/HEVC 或特殊音轨），可使用系统默认应用直接播放。",
                    { name: fileName },
                  )
                : tr(
                    "shared.localMedia.decodeErrorNoActionsText",
                    "「{name}」使用了浏览器内置解码器暂不支持的编码或容器，当前环境暂无法直接播放。",
                    { name: fileName },
                  )}
            </p>
          </div>
          <div className="sp-local-media-pills">
            <span className="sp-local-media-pill">{kindLabel}</span>
            {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
            {sizeText && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeText}</span>}
          </div>
          {hasActions && (
            <div className="sp-local-media-actions">
              {onOpenDefaultApp && (
                <Button
                  size="small"
                  variant="primary"
                  busy={openingDefault}
                  data-local-media-action="open-default"
                  onClick={() => void handleOpenDefault()}
                >
                  {openLabel}
                </Button>
              )}
              {onRevealInFolder && (
                <Button
                  size="small"
                  variant={onOpenDefaultApp ? "default" : "primary"}
                  busy={revealing}
                  data-local-media-action="reveal"
                  onClick={() => void handleReveal()}
                >
                  {revealLabel}
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  // 3) Ready playback state
  if (kind === "video") {
    return (
      <div
        className={rootClass}
        data-local-media-player=""
        data-media-kind="video"
        data-media-state="ready"
      >
        <div className="sp-local-media-video-stage">
          <video
            key={normalizedSrc}
            className="sp-local-media-video"
            controls
            preload="metadata"
            playsInline
            src={normalizedSrc}
            aria-label={tr("shared.localMedia.videoAria", "视频播放器：{name}", { name: fileName })}
            onLoadedMetadata={(event) => {
              const el = event.currentTarget;
              const dimensions =
                el.videoWidth > 0 && el.videoHeight > 0
                  ? { width: el.videoWidth, height: el.videoHeight }
                  : null;
              const duration =
                Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
              setMetaState({ key: mediaKey, dimensions, duration });
            }}
            onError={() => setErrorForKey(mediaKey)}
          />
        </div>

        <div className="sp-local-media-bar">
          <div className="sp-local-media-pills">
            <span className="sp-local-media-pill">{kindLabel}</span>
            {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
            {resolutionText && (
              <span className="sp-local-media-pill sp-local-media-pill--mono">{resolutionText}</span>
            )}
            {durationText && (
              <span className="sp-local-media-pill sp-local-media-pill--mono">{durationText}</span>
            )}
            {sizeText && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeText}</span>}
          </div>
          {onOpenDefaultApp && (
            <Button
              size="small"
              variant="quiet"
              busy={openingDefault}
              data-local-media-action="open-default"
              onClick={() => void handleOpenDefault()}
            >
              {openLabel}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={rootClass}
      data-local-media-player=""
      data-media-kind="audio"
      data-media-state="ready"
    >
      <div className="sp-local-media-audio-card">
        <div className="sp-local-media-audio-head">
          <div className="sp-local-media-icon-badge" aria-hidden="true">
            <MediaGlyph kind="audio" />
          </div>
          <div className="sp-local-media-audio-info">
            <div className="sp-local-media-audio-name" title={fileName}>
              {fileName}
            </div>
            <div className="sp-local-media-pills">
              <span className="sp-local-media-pill">{kindLabel}</span>
              {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
              {durationText && (
                <span className="sp-local-media-pill sp-local-media-pill--mono">{durationText}</span>
              )}
              {sizeText && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeText}</span>}
            </div>
          </div>
        </div>

        <audio
          key={normalizedSrc}
          className="sp-local-media-audio"
          controls
          preload="metadata"
          src={normalizedSrc}
          aria-label={tr("shared.localMedia.audioAria", "音频播放器：{name}", { name: fileName })}
          onLoadedMetadata={(event) => {
            const el = event.currentTarget;
            const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
            setMetaState({ key: mediaKey, dimensions: null, duration });
          }}
          onError={() => setErrorForKey(mediaKey)}
        />

        {onOpenDefaultApp && (
          <div className="sp-local-media-audio-foot">
            <Button
              size="small"
              variant="quiet"
              busy={openingDefault}
              data-local-media-action="open-default"
              onClick={() => void handleOpenDefault()}
            >
              {openLabel}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
