import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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
  /** Optional primary leading action (e.g. stream reload button) rendered before Open/Reveal buttons. */
  leadingAction?: ReactNode;
  onOpenDefaultApp?: () => void | Promise<void>;
  onRevealInFolder?: () => void | Promise<void>;
  /** When true (e.g. symlink cards), reveals the checked parent directory with matching copy. */
  revealParentFolder?: boolean;
  className?: string;
}

export function LocalFileFallbackActions({
  fileName,
  leadingAction,
  onOpenDefaultApp,
  onRevealInFolder,
  revealParentFolder = false,
  className = "",
}: LocalFileFallbackActionsProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [opening, runOpen] = useGuardedAsyncAction(onOpenDefaultApp);
  const [revealing, runReveal] = useGuardedAsyncAction(onRevealInFolder);

  const hasLeading = Boolean(leadingAction);
  const allowOpen = Boolean(onOpenDefaultApp) && (fileName === undefined || canOfferSystemDefaultOpen(fileName));
  const allowReveal = Boolean(onRevealInFolder);
  if (!hasLeading && !allowOpen && !allowReveal) return null;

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
      {leadingAction}
      {allowOpen && (
        <Button
          size="small"
          variant={hasLeading ? "default" : "primary"}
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
          variant={hasLeading || allowOpen ? "default" : "primary"}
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

export type MediaPlaybackErrorDisposition = "decode" | "stream";

/**
 * Classifies an HTMLMediaElement error into `"stream"` (network failure or post-metadata source failure)
 * vs `"decode"` (codec/container unsupported or synthetic error without MediaError).
 */
export function classifyMediaPlaybackError(input: {
  errorCode?: number | null;
  hasLoadedMetadata: boolean;
}): MediaPlaybackErrorDisposition {
  const code = input.errorCode;
  if (code === 2 || (code === 4 && input.hasLoadedMetadata)) return "stream";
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

export interface LocalMediaRemoteLoadState {
  readonly status: "idle" | "loading" | "error" | "too-large";
  readonly maxBytes?: number;
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  readonly errorMessage?: string;
  readonly onLoad?: () => void;
  readonly onCancel?: () => void;
}

export interface LocalMediaPlayerProps {
  kind: "video" | "audio";
  /** 受权本地媒体流 URL 或远端按需拼装的 blob: URL；远端未加载或不支持时为空 */
  src?: string | null;
  mimeType?: string;
  fileName: string;
  /** Optional file size in bytes (used for remote on-demand CTA label and >64 MiB notice). */
  fileSize?: number;
  /** Logical file identifier across stream URL refreshes (defaults to fileName). */
  fileKey?: string;
  /** Re-requests a fresh local media stream URL when an expired/broken stream fails. */
  onRefreshStream?: () => Promise<string | null | undefined>;
  /** 远端/手机端显式按需分块加载控制（点击前 0 媒体分块请求） */
  remoteLoad?: LocalMediaRemoteLoadState;
  /** 远端节点或当前壳不支持流预览时的诚实降级原因 */
  unavailableReason?: "remote" | "unsupported";
  /** 仅桌面本机环境可用时传入；未传入时不渲染对应按钮（零死按钮） */
  onOpenDefaultApp?: () => void | Promise<void>;
  onRevealInFolder?: () => void | Promise<void>;
  /** Whether the hosting pane/tab is currently visible; becoming false pauses playback while keeping currentTime. Default true. */
  active?: boolean;
  className?: string;
}

function formatMediaBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 102.4) return `${Math.max(1, Math.round(kb))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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
  fileSize,
  fileKey,
  onRefreshStream,
  remoteLoad,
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
  const mediaKey = `${kind}\0${normalizedSrc}\0${fileName}`;

  const [errorState, setErrorState] = useState<{
    fileKey: string;
    kind: MediaPlaybackErrorDisposition;
    failedSrc: string;
  } | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [dimensionsState, setDimensionsState] = useState<MediaDimensionsState | null>(null);
  const [openingDefault, handleOpenDefault] = useGuardedAsyncAction(onOpenDefaultApp);
  const [revealingFolder, handleRevealFolder] = useGuardedAsyncAction(onRevealInFolder);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const hasLoadedMetadataRef = useRef(false);
  const lastKnownTimeRef = useRef(0);
  const intentPlayingRef = useRef(false);
  const restoreSnapshotRef = useRef<(MediaRestoreSnapshot & { pending: boolean }) | null>(null);
  const autoRetriedSrcRef = useRef<string | null>(null);
  const refreshGenRef = useRef(0);

  useEffect(() => {
    refreshGenRef.current += 1;
    hasLoadedMetadataRef.current = false;
    lastKnownTimeRef.current = 0;
    intentPlayingRef.current = false;
    restoreSnapshotRef.current = null;
    autoRetriedSrcRef.current = null;
    setRecovering(false);
    setErrorState(null);
    return () => {
      refreshGenRef.current += 1;
    };
  }, [fileIdentityKey]);

  useEffect(() => {
    const mediaEl = kind === "video" ? videoRef.current : audioRef.current;
    syncMediaPlaybackOnActiveChange(mediaEl, playbackActive);
  }, [playbackActive, kind, normalizedSrc]);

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

  const handlePlaybackProgress = useCallback((mediaEl: HTMLMediaElement) => {
    if (mediaEl.error || mediaEl.seeking) return;
    if (Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime >= 0) {
      lastKnownTimeRef.current = mediaEl.currentTime;
    }
    autoRetriedSrcRef.current = null;
    if (restoreSnapshotRef.current && !restoreSnapshotRef.current.pending) {
      restoreSnapshotRef.current = null;
    }
  }, []);

  const handleLoadedMetadata = useCallback(
    (el: HTMLMediaElement) => {
      hasLoadedMetadataRef.current = true;
      setRecovering(false);
      const videoEl = el as HTMLVideoElement;
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        setDimensionsState({ key: mediaKey, width: videoEl.videoWidth, height: videoEl.videoHeight });
      }
      const restore = restoreSnapshotRef.current;
      if (restore?.pending) {
        restoreSnapshotRef.current = { ...restore, pending: false };
        applyMediaRestoreSnapshot(el, restore, playbackActiveRef.current);
      }
    },
    [mediaKey],
  );

  const requestFreshStream = useCallback(async () => {
    if (!onRefreshStream) {
      setErrorState({ fileKey: fileIdentityKey, kind: "stream", failedSrc: normalizedSrc });
      return;
    }
    const gen = ++refreshGenRef.current;
    setRecovering(true);
    try {
      const nextUrlRaw = await onRefreshStream();
      if (gen !== refreshGenRef.current) return;
      const nextUrl = typeof nextUrlRaw === "string" && nextUrlRaw.trim() ? nextUrlRaw.trim() : "";
      if (nextUrl && nextUrl !== normalizedSrc) {
        autoRetriedSrcRef.current = nextUrl;
        setErrorState(null);
        setRecovering(false);
        return;
      }
      setRecovering(false);
      setErrorState({ fileKey: fileIdentityKey, kind: "stream", failedSrc: normalizedSrc });
    } catch {
      if (gen !== refreshGenRef.current) return;
      setRecovering(false);
      setErrorState({ fileKey: fileIdentityKey, kind: "stream", failedSrc: normalizedSrc });
    }
  }, [fileIdentityKey, normalizedSrc, onRefreshStream]);

  const handleMediaError = useCallback(
    async (mediaEl: HTMLMediaElement) => {
      const errCode = mediaEl.error?.code;
      if (errCode === 1) return;
      const disposition = classifyMediaPlaybackError({
        errorCode: errCode,
        hasLoadedMetadata: hasLoadedMetadataRef.current,
      });

      if (disposition === "decode") {
        setErrorState({ fileKey: fileIdentityKey, kind: "decode", failedSrc: normalizedSrc });
        return;
      }

      const alreadyRetriedThisUrl =
        autoRetriedSrcRef.current !== null && autoRetriedSrcRef.current === normalizedSrc;
      if (!alreadyRetriedThisUrl || !restoreSnapshotRef.current) {
        const capturedTime =
          Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime > 0
            ? mediaEl.currentTime
            : lastKnownTimeRef.current;
        restoreSnapshotRef.current = {
          time: capturedTime,
          shouldPlay: (!mediaEl.paused || intentPlayingRef.current) && playbackActiveRef.current,
          pending: true,
        };
      } else {
        restoreSnapshotRef.current = { ...restoreSnapshotRef.current, pending: true };
      }

      if (!onRefreshStream || alreadyRetriedThisUrl) {
        setErrorState({ fileKey: fileIdentityKey, kind: "stream", failedSrc: normalizedSrc });
        return;
      }
      await requestFreshStream();
    },
    [fileIdentityKey, normalizedSrc, onRefreshStream, requestFreshStream],
  );

  const handleManualRetry = useCallback(async () => {
    if (!onRefreshStream || recovering) return;
    const prev = restoreSnapshotRef.current;
    restoreSnapshotRef.current = prev
      ? { ...prev, pending: true }
      : {
          time: lastKnownTimeRef.current,
          shouldPlay: intentPlayingRef.current && playbackActiveRef.current,
          pending: true,
        };
    await requestFreshStream();
  }, [onRefreshStream, recovering, requestFreshStream]);

  const activeError =
    errorState &&
    errorState.fileKey === fileIdentityKey &&
    (!normalizedSrc || normalizedSrc === errorState.failedSrc)
      ? errorState.kind
      : null;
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
  const sizeTag = formatMediaBytes(fileSize ?? remoteLoad?.totalBytes);
  const resolutionText = activeDimensions ? `${activeDimensions.width}×${activeDimensions.height}` : "";

  const rootClass = `sp-local-media${className ? ` ${className}` : ""}`;

  // 0) Remote/mobile on-demand chunked media load state (zero chunk traffic until user explicitly clicks)
  if (!normalizedSrc && remoteLoad) {
    const loadStatus = remoteLoad.status;
    const isLoadError = loadStatus === "error";
    const isTooLarge = loadStatus === "too-large";
    const isLoading = loadStatus === "loading";
    const totalBytes = remoteLoad.totalBytes ?? fileSize ?? 0;
    const loadedBytes = Math.min(remoteLoad.loadedBytes ?? 0, totalBytes || Number.MAX_SAFE_INTEGER);
    const pct = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
    const maxMb = Math.max(1, Math.round((remoteLoad.maxBytes ?? 64 * 1024 * 1024) / (1024 * 1024)));
    const sizeText = formatMediaBytes(totalBytes) || sizeTag;

    const loadBtnLabel =
      kind === "video"
        ? sizeText
          ? tr("shared.localMedia.remoteLoadVideoBtn", "加载视频预览（{size}）", { size: sizeText })
          : tr("shared.localMedia.remoteLoadVideoBtnNoSize", "加载视频预览")
        : sizeText
          ? tr("shared.localMedia.remoteLoadAudioBtn", "加载音频预览（{size}）", { size: sizeText })
          : tr("shared.localMedia.remoteLoadAudioBtnNoSize", "加载音频预览");

    const title = isTooLarge
      ? tr("shared.localMedia.remoteTooLargeTitle", "媒体文件超出远端预览上限")
      : isLoading
        ? tr("shared.localMedia.remoteLoadingTitle", "正在加载媒体预览…")
        : isLoadError
          ? tr("shared.localMedia.remoteLoadErrorTitle", "媒体预览加载失败")
          : kind === "video"
            ? tr("shared.localMedia.remoteIdleVideoTitle", "点击按需加载视频预览")
            : tr("shared.localMedia.remoteIdleAudioTitle", "点击按需加载音频预览");

    const text = isTooLarge
      ? tr(
          "shared.localMedia.remoteTooLargeText",
          "「{name}」（{size}）超过 {maxMb} MB 远端按需预览上限，请在桌面端审阅。",
          { name: fileName, size: sizeText || `${maxMb}+ MB`, maxMb },
        )
      : isLoading
        ? totalBytes > 0
          ? tr("shared.localMedia.remoteLoadingProgress", "已接收 {loaded} / {total}（{pct}%）", {
              loaded: formatMediaBytes(loadedBytes) || "0 KB",
              total: sizeText,
              pct,
            })
          : tr("shared.localMedia.remoteLoadingWait", "正在分块读取媒体数据…")
        : isLoadError
          ? remoteLoad.errorMessage ||
            tr("shared.localMedia.remoteLoadErrorText", "未能完整读取「{name}」的媒体分块，请重试。", {
              name: fileName,
            })
          : tr(
              "shared.localMedia.remoteIdleText",
              "「{name}」当前未预加载媒体数据，点击下方按钮后将按块拉取并在内置播放器中播放。",
              { name: fileName },
            );

    return (
      <div
        className={rootClass}
        data-local-media-player=""
        data-media-kind={kind}
        data-media-state={`remote-${loadStatus}`}
      >
        <div className={`sp-local-media-fallback${isLoadError ? " is-error" : ""}`} role="status">
          <div className={`sp-local-media-icon-badge${isLoadError ? " is-error" : ""}`} aria-hidden="true">
            <MediaGlyph kind={kind} warning={isLoadError} />
          </div>
          <div className="sp-local-media-fallback-copy">
            <h3 className="sp-local-media-fallback-title">{title}</h3>
            <p className="sp-local-media-fallback-text">{text}</p>
          </div>
          {isLoading && (
            <div
              className="sp-local-media-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
            >
              <div className="sp-local-media-progress-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
          <div className="sp-local-media-pills">
            <span className="sp-local-media-pill">{kindLabel}</span>
            {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
            {sizeText && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeText}</span>}
          </div>
          <div className="sp-local-media-actions">
            {loadStatus === "idle" && remoteLoad.onLoad && (
              <Button
                size="small"
                variant="primary"
                data-local-media-action="load-remote-media"
                onClick={() => remoteLoad.onLoad?.()}
              >
                {loadBtnLabel}
              </Button>
            )}
            {isLoading && remoteLoad.onCancel && (
              <Button
                size="small"
                variant="default"
                data-local-media-action="cancel-remote-media"
                onClick={() => remoteLoad.onCancel?.()}
              >
                {tr("shared.localMedia.remoteCancelLoad", "取消加载")}
              </Button>
            )}
            {isLoadError && remoteLoad.onLoad && (
              <Button
                size="small"
                variant="primary"
                data-local-media-action="retry-remote-media"
                onClick={() => remoteLoad.onLoad?.()}
              >
                {tr("shared.localMedia.retryStream", "重新加载")}
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 1) Unified fallback state: remote (always wins), active stream/decode failure (retained per file even on empty refresh), or unsupported
  const isRemoteUnavailable = unavailableReason === "remote";
  const isUnsupportedUnavailable = !isRemoteUnavailable && activeError === null && (unavailableReason === "unsupported" || !normalizedSrc);
  if (isRemoteUnavailable || activeError !== null || isUnsupportedUnavailable) {
    const state = isRemoteUnavailable
      ? "remote"
      : activeError === "stream"
        ? "stream-error"
        : activeError === "decode"
          ? "error"
          : "unsupported";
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
          <LocalFileFallbackActions
            fileName={fileName}
            leadingAction={
              isStreamError && (onRefreshStream || remoteLoad?.onLoad) ? (
                <Button
                  size="small"
                  variant="primary"
                  busy={recovering}
                  data-local-media-action="retry-stream"
                  onClick={() => {
                    if (onRefreshStream) void handleManualRetry();
                    else {
                      setErrorState(null);
                      remoteLoad?.onLoad?.();
                    }
                  }}
                >
                  {tr("shared.localMedia.retryStream", "重新加载")}
                </Button>
              ) : undefined
            }
            onOpenDefaultApp={fallbackOpen}
            onRevealInFolder={fallbackReveal}
          />
        </div>
      </div>
    );
  }

  const readyBar = (
    <div className="sp-local-media-bar">
      <div className="sp-local-media-pills">
        <span className="sp-local-media-pill">{kindLabel}</span>
        {formatTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{formatTag}</span>}
        {sizeTag && <span className="sp-local-media-pill sp-local-media-pill--mono">{sizeTag}</span>}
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
            key={normalizedSrc}
            ref={videoRef}
            className="sp-local-media-video"
            controls
            preload="metadata"
            playsInline
            src={normalizedSrc}
            aria-label={tr("shared.localMedia.videoAria", "视频播放器：{name}", { name: fileName })}
            onPlay={(event) => handleGuardedPlay(event.currentTarget)}
            onPlaying={(event) => handlePlaybackProgress(event.currentTarget)}
            onPause={(event) => handleMediaPause(event.currentTarget)}
            onEnded={handleMediaEnded}
            onTimeUpdate={(event) => handleTrackTime(event.currentTarget)}
            onSeeking={(event) => handleTrackTime(event.currentTarget)}
            onSeeked={(event) => handlePlaybackProgress(event.currentTarget)}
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
          key={normalizedSrc}
          ref={audioRef}
          className="sp-local-media-audio"
          controls
          preload="metadata"
          src={normalizedSrc}
          aria-label={tr("shared.localMedia.audioAria", "音频播放器：{name}", { name: fileName })}
          onPlay={(event) => handleGuardedPlay(event.currentTarget)}
          onPlaying={(event) => handlePlaybackProgress(event.currentTarget)}
          onPause={(event) => handleMediaPause(event.currentTarget)}
          onEnded={handleMediaEnded}
          onTimeUpdate={(event) => handleTrackTime(event.currentTarget)}
          onSeeking={(event) => handleTrackTime(event.currentTarget)}
          onSeeked={(event) => handlePlaybackProgress(event.currentTarget)}
          onLoadedMetadata={(event) => handleLoadedMetadata(event.currentTarget)}
          onError={(event) => void handleMediaError(event.currentTarget)}
        />
        {readyBar}
      </div>
    </div>
  );
}
