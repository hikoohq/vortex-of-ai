import { useCallback, useEffect, useRef, useState } from "react";
import { isUnsafeSystemOpenTarget } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { isMacShortcutPlatform } from "../quick-switch-shortcut.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { useSurfaceScopeActive } from "./surface-scope.js";

const EMPTY_HEADER = new Uint8Array(0);

/** L0 UI pre-check matching the backend extension/extensionless guard so blocked types never render a dead Open CTA. */
export function canOfferSystemDefaultOpen(fileNameOrPath?: string): boolean {
  const name = fileNameOrPath?.trim();
  if (!name) return false;
  return !isUnsafeSystemOpenTarget(name, EMPTY_HEADER);
}

/** Detects legacy strict-schema INVALID_ARGUMENT rejections caused solely by newly added optional keys. */
export function isUnrecognizedKeyRpcError(error: unknown, expectedKeys: readonly string[]): boolean {
  if (!error || typeof error !== "object" || expectedKeys.length === 0) return false;
  const err = error as {
    code?: unknown;
    message?: unknown;
    details?: { issues?: unknown };
  };
  if (err.code !== "INVALID_ARGUMENT") return false;
  const matchesExpected = (text: string) => expectedKeys.some((key) => text.includes(key));
  const issues = Array.isArray(err.details?.issues) ? err.details.issues : [];
  if (issues.length > 0) {
    return issues.every((issue) => {
      if (!issue || typeof issue !== "object") return false;
      const item = issue as { code?: unknown; message?: unknown; keys?: unknown };
      if (item.code !== "unrecognized_keys") return false;
      if (Array.isArray(item.keys)) {
        return item.keys.length > 0 && item.keys.every((k) => typeof k === "string" && expectedKeys.includes(k));
      }
      return typeof item.message === "string" && matchesExpected(item.message);
    });
  }
  return typeof err.message === "string" && /unrecognized key/i.test(err.message) && matchesExpected(err.message);
}

function useGuardedAsyncAction(fn?: () => void | Promise<void>): [boolean, () => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const run = useCallback(async () => {
    if (!fn || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await fn();
    } catch {
      // Caller reports user-facing error; avoid unhandled rejection inside button handler.
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [fn]);

  return [busy, run];
}

export interface LocalFileFallbackActionsProps {
  /** File name or path used for L0 unsafe-suffix filtering before showing "Open with Default App". */
  fileName?: string;
  onOpenDefaultApp?: () => void | Promise<void>;
  onRevealInFolder?: () => void | Promise<void>;
  /** When true (e.g. symlink cards), reveals the checked parent directory with matching copy. */
  revealParentFolder?: boolean;
  className?: string;
}

export function LocalFileFallbackActions({
  fileName,
  onOpenDefaultApp,
  onRevealInFolder,
  revealParentFolder = false,
  className = "",
}: LocalFileFallbackActionsProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [opening, runOpen] = useGuardedAsyncAction(onOpenDefaultApp);
  const [revealing, runReveal] = useGuardedAsyncAction(onRevealInFolder);

  const allowOpen = Boolean(onOpenDefaultApp) && (fileName === undefined || canOfferSystemDefaultOpen(fileName));
  const allowReveal = Boolean(onRevealInFolder);
  if (!allowOpen && !allowReveal) return null;

  const isMac = isMacShortcutPlatform(bridge?.platform);
  const openLabel = opening
    ? tr("shared.localMedia.opening", "正在打开…")
    : tr("shared.localMedia.openDefaultApp", "用系统默认应用打开");
  const revealLabel = revealParentFolder
    ? isMac
      ? tr("shared.localMedia.revealParentFinder", "在访达中打开所在目录")
      : tr("shared.localMedia.revealParentFileManager", "在文件管理器中打开所在目录")
    : isMac
      ? tr("shared.localMedia.revealFinder", "在访达中显示")
      : tr("shared.localMedia.revealFileManager", "在文件管理器中显示");

  return (
    <div className={`sp-local-media-actions${className ? ` ${className}` : ""}`}>
      {allowOpen && (
        <Button
          size="small"
          variant="primary"
          busy={opening}
          data-local-media-action="open-default"
          onClick={() => void runOpen()}
        >
          {openLabel}
        </Button>
      )}
      {allowReveal && (
        <Button
          size="small"
          variant={allowOpen ? "default" : "primary"}
          busy={revealing}
          data-local-media-action="reveal"
          onClick={() => void runReveal()}
        >
          {revealLabel}
        </Button>
      )}
    </div>
  );
}

/** Pauses a playing media element when its hosting pane/scope becomes inactive, preserving `currentTime`. */
export function syncMediaPlaybackOnActiveChange(
  mediaEl: { readonly paused: boolean; pause: () => void } | null,
  active: boolean,
): boolean {
  if (active || !mediaEl || mediaEl.paused) return false;
  mediaEl.pause();
  return true;
}

export type MediaPlaybackErrorDisposition = "decode" | "stream" | "refresh-then-decode";

/**
 * Classifies an HTMLMediaElement error to separate stream/grant expiry failures from genuine codec errors:
 * - `MEDIA_ERR_DECODE (3)` or missing MediaError: immediate `"decode"`.
 * - `MEDIA_ERR_NETWORK (2)` / `MEDIA_ERR_ABORTED (1)`: `"stream"` (attempt stream refresh; if still failing, show stream error).
 * - `MEDIA_ERR_SRC_NOT_SUPPORTED (4)`: `"stream"` after metadata already loaded, otherwise `"refresh-then-decode"`.
 */
export function classifyMediaPlaybackError(input: {
  errorCode?: number | null;
  hasLoadedMetadata: boolean;
}): MediaPlaybackErrorDisposition {
  const code = input.errorCode;
  if (code === 3 || code === undefined || code === null) return "decode";
  if (code === 2 || code === 1) return "stream";
  if (code === 4) return input.hasLoadedMetadata ? "stream" : "refresh-then-decode";
  return "decode";
}

export interface MediaRestoreSnapshot {
  time: number;
  shouldPlay: boolean;
}

/** Restores playback position and play/pause intent onto a refreshed media element. */
export function applyMediaRestoreSnapshot(
  mediaEl: { currentTime: number; readonly duration?: number; play?: () => Promise<void> | void },
  snapshot: MediaRestoreSnapshot,
  playbackActive: boolean,
): void {
  if (Number.isFinite(snapshot.time) && snapshot.time > 0) {
    const dur = mediaEl.duration;
    const clamped =
      typeof dur === "number" && Number.isFinite(dur) && dur > 0
        ? Math.min(snapshot.time, Math.max(0, dur - 0.1))
        : snapshot.time;
    mediaEl.currentTime = clamped;
  }
  if (snapshot.shouldPlay && playbackActive) {
    try {
      const res = mediaEl.play?.();
      if (res && typeof (res as Promise<void>).catch === "function") {
        void (res as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Autoplay/gesture guard; keep restored position cleanly.
    }
  }
}

export interface LocalMediaPlayerProps {
  kind: "video" | "audio";
  /** 受权本地媒体流 URL；远端或不支持时为空 */
  src?: string | null;
  mimeType?: string;
  fileName: string;
  /** Logical file identifier across stream URL refreshes (defaults to fileName). */
  fileKey?: string;
  /** Re-requests a fresh local media stream URL when an expired/broken stream fails. */
  onRefreshStream?: () => Promise<string | null | undefined>;
  /** 远端节点或当前壳不支持流预览时的诚实降级原因 */
  unavailableReason?: "remote" | "unsupported";
  /** 仅桌面本机环境可用时传入；未传入时不渲染对应按钮（零死按钮） */
  onOpenDefaultApp?: () => void | Promise<void>;
  onRevealInFolder?: () => void | Promise<void>;
  /** Whether the hosting pane/tab is currently visible; becoming false pauses playback while keeping currentTime. Default true. */
  active?: boolean;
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

function formatLocalMediaTag(mimeType?: string, fileName?: string): string {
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

interface MediaDimensionsState {
  key: string;
  width: number;
  height: number;
}

export function LocalMediaPlayer({
  kind,
  src,
  mimeType,
  fileName,
  fileKey,
  onRefreshStream,
  unavailableReason,
  onOpenDefaultApp,
  onRevealInFolder,
  active = true,
  className = "",
}: LocalMediaPlayerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const scopeActive = useSurfaceScopeActive();
  const playbackActive = active && scopeActive;
  const playbackActiveRef = useRef(playbackActive);
  playbackActiveRef.current = playbackActive;

  const normalizedSrc = typeof src === "string" && src.trim() ? src.trim() : "";
  const fileIdentityKey = `${kind}\0${fileKey ?? fileName}`;
  const fileIdentityKeyRef = useRef(fileIdentityKey);
  fileIdentityKeyRef.current = fileIdentityKey;
  const mediaKey = `${kind}\0${normalizedSrc}\0${fileName}`;

  const [errorState, setErrorState] = useState<{ key: string; kind: "decode" | "stream" } | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [dimensionsState, setDimensionsState] = useState<MediaDimensionsState | null>(null);
  const [openingDefault, handleOpenDefault] = useGuardedAsyncAction(onOpenDefaultApp);
  const [revealingFolder, handleRevealFolder] = useGuardedAsyncAction(onRevealInFolder);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);
  const hasLoadedMetadataRef = useRef(false);
  const lastKnownTimeRef = useRef(0);
  const intentPlayingRef = useRef(false);
  const pendingRestoreRef = useRef<{ fileKey: string; snapshot: MediaRestoreSnapshot } | null>(null);
  const lastSavedRestoreRef = useRef<MediaRestoreSnapshot>({ time: 0, shouldPlay: false });
  const autoRetriedSrcRef = useRef<string | null>(null);
  const refreshGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    refreshGenRef.current += 1;
    hasLoadedMetadataRef.current = false;
    lastKnownTimeRef.current = 0;
    intentPlayingRef.current = false;
    pendingRestoreRef.current = null;
    lastSavedRestoreRef.current = { time: 0, shouldPlay: false };
    autoRetriedSrcRef.current = null;
    setRecovering(false);
    setErrorState(null);
    setRetryNonce(0);
  }, [fileIdentityKey]);

  useEffect(() => {
    const mediaEl = kind === "video" ? videoRef.current : audioRef.current;
    syncMediaPlaybackOnActiveChange(mediaEl, playbackActive);
  }, [playbackActive, kind, normalizedSrc, retryNonce]);

  const handleGuardedPlay = useCallback(
    (mediaEl: HTMLMediaElement) => {
      if (syncMediaPlaybackOnActiveChange(mediaEl, playbackActive)) return;
      intentPlayingRef.current = true;
    },
    [playbackActive],
  );

  const handleMediaPause = useCallback((mediaEl: HTMLMediaElement) => {
    if (!mediaEl.error) intentPlayingRef.current = false;
  }, []);

  const handleMediaEnded = useCallback(() => {
    intentPlayingRef.current = false;
  }, []);

  const handleTrackTime = useCallback((mediaEl: HTMLMediaElement) => {
    if (Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime >= 0) {
      lastKnownTimeRef.current = mediaEl.currentTime;
    }
  }, []);

  const handleLoadedMetadata = useCallback(
    (el: HTMLMediaElement) => {
      hasLoadedMetadataRef.current = true;
      autoRetriedSrcRef.current = null;
      setRecovering(false);
      const videoEl = el as HTMLVideoElement;
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        setDimensionsState({ key: mediaKey, width: videoEl.videoWidth, height: videoEl.videoHeight });
      }
      const pending = pendingRestoreRef.current;
      if (pending && pending.fileKey === fileIdentityKey) {
        pendingRestoreRef.current = null;
        applyMediaRestoreSnapshot(el, pending.snapshot, playbackActiveRef.current);
      }
    },
    [fileIdentityKey, mediaKey],
  );

  const requestFreshStream = useCallback(
    async (opts: {
      snapshot: MediaRestoreSnapshot;
      allowSameUrl: boolean;
      emptyFallbackKind: "decode" | "stream";
    }) => {
      if (!onRefreshStream) {
        setErrorState({ key: mediaKey, kind: opts.emptyFallbackKind });
        return;
      }
      const gen = ++refreshGenRef.current;
      const expectedFileKey = fileIdentityKey;
      setRecovering(true);
      try {
        const nextUrlRaw = await onRefreshStream();
        if (!mountedRef.current || gen !== refreshGenRef.current || fileIdentityKeyRef.current !== expectedFileKey) {
          return;
        }
        const nextUrl = typeof nextUrlRaw === "string" && nextUrlRaw.trim() ? nextUrlRaw.trim() : "";
        if (nextUrl && (opts.allowSameUrl || nextUrl !== normalizedSrc)) {
          autoRetriedSrcRef.current = nextUrl;
          pendingRestoreRef.current = { fileKey: expectedFileKey, snapshot: opts.snapshot };
          setErrorState(null);
          if (nextUrl === normalizedSrc) setRetryNonce((n) => n + 1);
          setRecovering(false);
          return;
        }
        setRecovering(false);
        setErrorState({ key: mediaKey, kind: opts.emptyFallbackKind });
      } catch {
        if (!mountedRef.current || gen !== refreshGenRef.current || fileIdentityKeyRef.current !== expectedFileKey) {
          return;
        }
        setRecovering(false);
        setErrorState({ key: mediaKey, kind: "stream" });
      }
    },
    [fileIdentityKey, mediaKey, normalizedSrc, onRefreshStream],
  );

  const handleMediaError = useCallback(
    async (mediaEl: HTMLMediaElement) => {
      const disposition = classifyMediaPlaybackError({
        errorCode: mediaEl.error?.code,
        hasLoadedMetadata: hasLoadedMetadataRef.current,
      });
      const capturedTime =
        Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime > 0
          ? mediaEl.currentTime
          : lastKnownTimeRef.current;
      const snapshot: MediaRestoreSnapshot = {
        time: capturedTime,
        shouldPlay: (!mediaEl.paused || intentPlayingRef.current) && playbackActiveRef.current,
      };
      lastSavedRestoreRef.current = snapshot;

      if (disposition === "decode") {
        setErrorState({ key: mediaKey, kind: "decode" });
        return;
      }

      const fallbackKind: "decode" | "stream" = disposition === "refresh-then-decode" ? "decode" : "stream";
      const alreadyRetriedThisUrl =
        autoRetriedSrcRef.current !== null && autoRetriedSrcRef.current === normalizedSrc;
      if (!onRefreshStream || alreadyRetriedThisUrl) {
        setErrorState({ key: mediaKey, kind: fallbackKind });
        return;
      }
      await requestFreshStream({ snapshot, allowSameUrl: false, emptyFallbackKind: fallbackKind });
    },
    [mediaKey, normalizedSrc, onRefreshStream, requestFreshStream],
  );

  const handleManualRetry = useCallback(async () => {
    if (!onRefreshStream || recovering) return;
    await requestFreshStream({
      snapshot: lastSavedRestoreRef.current,
      allowSameUrl: true,
      emptyFallbackKind: "stream",
    });
  }, [onRefreshStream, recovering, requestFreshStream]);

  const activeError = errorState?.key === mediaKey ? errorState.kind : null;
  const activeDimensions = dimensionsState?.key === mediaKey ? dimensionsState : null;

  const canOfferOpen = Boolean(onOpenDefaultApp) && canOfferSystemDefaultOpen(fileName);
  const canOfferReveal = Boolean(onRevealInFolder);
  const openLabel = openingDefault
    ? tr("shared.localMedia.opening", "正在打开…")
    : tr("shared.localMedia.openDefaultApp", "用系统默认应用打开");
  const revealLabel = isMacShortcutPlatform(bridge?.platform)
    ? tr("shared.localMedia.revealFinder", "在访达中显示")
    : tr("shared.localMedia.revealFileManager", "在文件管理器中显示");

  const kindLabel =
    kind === "video"
      ? tr("shared.localMedia.videoLabel", "视频")
      : tr("shared.localMedia.audioLabel", "音频");
  const formatTag = formatLocalMediaTag(mimeType, fileName);
  const resolutionText = activeDimensions ? `${activeDimensions.width}×${activeDimensions.height}` : "";

  const rootClass = `sp-local-media${className ? ` ${className}` : ""}`;

  // 1) Unified fallback state: remote / unsupported stream (never mounts <video>/<audio>), stream load failure, or codec decode failure
  const isUnavailable = unavailableReason === "remote" || unavailableReason === "unsupported" || !normalizedSrc;
  if (isUnavailable || activeError !== null) {
    const state = isUnavailable
      ? unavailableReason === "remote"
        ? "remote"
        : "unsupported"
      : activeError === "stream"
        ? "stream-error"
        : "error";
    const isRemote = state === "remote";
    const isStreamError = state === "stream-error";
    const isError = state === "error" || isStreamError;
    const fallbackOpen = !isRemote && canOfferOpen ? onOpenDefaultApp : undefined;
    const fallbackReveal = !isRemote ? onRevealInFolder : undefined;
    const hasActions = Boolean(fallbackOpen || fallbackReveal);
    const title = isRemote
      ? tr("shared.localMedia.remoteUnavailableTitle", "当前为远端或网页环境，暂不支持本机音视频流")
      : isStreamError
        ? tr("shared.localMedia.streamErrorTitle", "媒体流已失效或加载失败")
        : isError
          ? tr("shared.localMedia.decodeErrorTitle", "内置播放器暂不支持该编码格式")
          : tr("shared.localMedia.unsupportedTitle", "当前环境暂不支持直接播放该音视频");
    const text = isRemote
      ? tr(
          "shared.localMedia.remoteUnavailableText",
          "出于安全隔离，本机音视频流预览与系统默认应用打开仅在桌面端本机运行时可用。",
        )
      : isStreamError
        ? hasActions || onRefreshStream
          ? tr(
              "shared.localMedia.streamErrorText",
              "「{name}」的本地媒体流已失效或读取中断，可点击重新加载恢复播放，或使用系统默认应用打开。",
              { name: fileName },
            )
          : tr(
              "shared.localMedia.streamErrorNoActionsText",
              "「{name}」的本地媒体流已失效或读取中断，请重新打开文件或检查文件是否存在。",
              { name: fileName },
            )
        : isError
          ? hasActions
            ? tr(
                "shared.localMedia.decodeErrorText",
                "「{name}」使用了浏览器内置解码器暂不支持的编码或容器（如部分 H.265/HEVC 或特殊音轨），可使用系统默认应用直接播放。",
                { name: fileName },
              )
            : tr(
                "shared.localMedia.decodeErrorNoActionsText",
                "「{name}」使用了浏览器内置解码器暂不支持的编码或容器，当前环境暂无法直接播放。",
                { name: fileName },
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
        data-media-state={state}
      >
        <div className={`sp-local-media-fallback${isError ? " is-error" : ""}`} role="status">
          <div className={`sp-local-media-icon-badge${isError ? " is-error" : ""}`} aria-hidden="true">
            <MediaGlyph kind={kind} warning={isError} />
          </div>
          <div className="sp-local-media-fallback-copy">
            <h3 className="sp-local-media-fallback-title">{title}</h3>
            <p className="sp-local-media-fallback-text">{text}</p>
          </div>
          <div className="sp-local-media-pills">
            <span className="sp-local-media-pill">{kindLabel}</span>
            {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
          </div>
          {isStreamError && onRefreshStream ? (
            <div className="sp-local-media-actions">
              <Button
                size="small"
                variant="primary"
                busy={recovering}
                data-local-media-action="retry-stream"
                onClick={() => void handleManualRetry()}
              >
                {tr("shared.localMedia.retryStream", "重新加载")}
              </Button>
              {fallbackOpen && (
                <Button
                  size="small"
                  variant="default"
                  busy={openingDefault}
                  data-local-media-action="open-default"
                  onClick={() => void handleOpenDefault()}
                >
                  {openLabel}
                </Button>
              )}
              {fallbackReveal && (
                <Button
                  size="small"
                  variant="default"
                  busy={revealingFolder}
                  data-local-media-action="reveal"
                  onClick={() => void handleRevealFolder()}
                >
                  {revealLabel}
                </Button>
              )}
            </div>
          ) : (
            <LocalFileFallbackActions
              fileName={fileName}
              onOpenDefaultApp={fallbackOpen}
              onRevealInFolder={fallbackReveal}
            />
          )}
        </div>
      </div>
    );
  }

  const readyBar = (
    <div className="sp-local-media-bar">
      <div className="sp-local-media-pills">
        <span className="sp-local-media-pill">{kindLabel}</span>
        {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
        {resolutionText && <span className="sp-local-media-pill sp-local-media-pill--mono">{resolutionText}</span>}
        {recovering && (
          <span className="sp-local-media-pill" role="status">
            {tr("shared.localMedia.recovering", "正在重新连接媒体流…")}
          </span>
        )}
      </div>
      {(canOfferOpen || canOfferReveal) && (
        <div className="sp-local-media-bar-actions">
          {canOfferOpen && (
            <Button
              size="small"
              variant="default"
              className="sp-local-media-bar-action"
              busy={openingDefault}
              data-local-media-action="open-default"
              onClick={() => void handleOpenDefault()}
            >
              {openLabel}
            </Button>
          )}
          {canOfferReveal && (
            <Button
              size="small"
              variant="default"
              busy={revealingFolder}
              data-local-media-action="reveal"
              onClick={() => void handleRevealFolder()}
            >
              {revealLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );

  const elementKey = `${normalizedSrc}\0${retryNonce}`;

  // 2) Ready playback state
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
            key={elementKey}
            ref={videoRef}
            className="sp-local-media-video"
            controls
            preload="metadata"
            playsInline
            src={normalizedSrc}
            aria-label={tr("shared.localMedia.videoAria", "视频播放器：{name}", { name: fileName })}
            onPlay={(event) => handleGuardedPlay(event.currentTarget)}
            onPause={(event) => handleMediaPause(event.currentTarget)}
            onEnded={handleMediaEnded}
            onTimeUpdate={(event) => handleTrackTime(event.currentTarget)}
            onSeeking={(event) => handleTrackTime(event.currentTarget)}
            onSeeked={(event) => handleTrackTime(event.currentTarget)}
            onLoadedMetadata={(event) => handleLoadedMetadata(event.currentTarget)}
            onError={(event) => void handleMediaError(event.currentTarget)}
          />
        </div>
        {readyBar}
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
        <audio
          key={elementKey}
          ref={audioRef}
          className="sp-local-media-audio"
          controls
          preload="metadata"
          src={normalizedSrc}
          aria-label={tr("shared.localMedia.audioAria", "音频播放器：{name}", { name: fileName })}
          onPlay={(event) => handleGuardedPlay(event.currentTarget)}
          onPause={(event) => handleMediaPause(event.currentTarget)}
          onEnded={handleMediaEnded}
          onTimeUpdate={(event) => handleTrackTime(event.currentTarget)}
          onSeeking={(event) => handleTrackTime(event.currentTarget)}
          onSeeked={(event) => handleTrackTime(event.currentTarget)}
          onLoadedMetadata={(event) => handleLoadedMetadata(event.currentTarget)}
          onError={(event) => void handleMediaError(event.currentTarget)}
        />
        {readyBar}
      </div>
    </div>
  );
}
