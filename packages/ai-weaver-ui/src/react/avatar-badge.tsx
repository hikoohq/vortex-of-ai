import { useEffect, useState, type CSSProperties } from "react";
import { avatarGlyph } from "../avatar.js";
import { useUiBridge } from "./bridge.js";

const SAFE_AVATAR_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:png|jpg|jpeg|webp)$/;
const SAFE_DATA_IMAGE_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,/;
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_HTTPS_AVATAR_LEN = 2048;
const MAX_DATA_AVATAR_BYTES = 64 * 1024;
const MAX_DATA_AVATAR_B64_LEN = Math.ceil(MAX_DATA_AVATAR_BYTES / 3) * 4;

/**
 * Resolves a stored avatar URI into a browser-safe `<img>` source:
 * - `avatar://<file>` → `vortex://avatars/<file>`
 * - `vortex://avatars/<file>` → passthrough
 * - `https://...` (≤ 2048 chars) → passthrough
 * - raster `data:image/(png|jpeg|webp);base64,...` (≤ 64 KB decoded) → passthrough
 * Anything else (`http:`, `file:`, `javascript:`, `svg`, oversized, path traversal) returns `null`.
 */
export function resolveAvatarSrc(src?: string | null): string | null {
  if (!src) return null;
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("avatar://")) {
    const file = trimmed.slice("avatar://".length);
    if (!SAFE_AVATAR_FILE.test(file) || file.includes("..")) return null;
    return `vortex://avatars/${file}`;
  }
  if (trimmed.startsWith("vortex://avatars/")) {
    const file = trimmed.slice("vortex://avatars/".length);
    if (!SAFE_AVATAR_FILE.test(file) || file.includes("..")) return null;
    return trimmed;
  }
  if (/^https:\/\//i.test(trimmed) && trimmed.length <= MAX_HTTPS_AVATAR_LEN) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" && !parsed.username && !parsed.password) return parsed.href;
    } catch {
      return null;
    }
    return null;
  }
  const prefix = SAFE_DATA_IMAGE_PREFIX.exec(trimmed)?.[0];
  if (prefix) {
    const encoded = trimmed.slice(prefix.length);
    if (encoded.length > 0 && encoded.length <= MAX_DATA_AVATAR_B64_LEN && CANONICAL_BASE64.test(encoded)) {
      const pad = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
      const decodedBytes = (encoded.length * 3) / 4 - pad;
      if (decodedBytes > 0 && decodedBytes <= MAX_DATA_AVATAR_BYTES) return trimmed;
    }
  }
  return null;
}

export type AvatarBadgeSize = "xs" | "s" | "m" | "l" | "xl" | number;
export type AvatarBadgeTone = "seal" | "gold" | "ink";
export type AvatarBadgeStatus = "idle" | "working" | "waiting" | "ok" | "error";

export interface AvatarBadgeProps {
  /** Avatar URI (`avatar://...`, `https://...`, or raster `data:image/...`). */
  src?: string | null;
  /** Display name used to derive the fallback seal/initials glyph. */
  name?: string | null;
  size?: AvatarBadgeSize;
  tone?: AvatarBadgeTone;
  status?: AvatarBadgeStatus | "";
  shape?: "seal" | "circle";
  /** Accessible label; omitted renders as decorative (`aria-hidden="true"`). */
  label?: string;
  className?: string;
}

const NAMED_SIZES: ReadonlySet<string> = new Set(["xs", "s", "m", "l", "xl"]);

export function AvatarBadge({
  src,
  name,
  size = "m",
  tone = "seal",
  status = "",
  shape = "seal",
  label,
  className = "",
}: AvatarBadgeProps) {
  const bridge = useUiBridge();
  const rawResolvedSrc = resolveAvatarSrc(src);
  const resolvedSrc = rawResolvedSrc ? (bridge?.resolveAssetUrl?.(rawResolvedSrc) ?? rawResolvedSrc) : null;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    setFailedSrc(null);
  }, [resolvedSrc]);
  const showImage = Boolean(resolvedSrc && failedSrc !== resolvedSrc);
  const glyph = avatarGlyph(name);

  const classes = ["sp-avatar"];
  if (typeof size === "string" && NAMED_SIZES.has(size) && size !== "m") {
    classes.push(`sp-avatar--${size}`);
  }
  if (tone === "gold" || tone === "ink") classes.push(`sp-avatar--${tone}`);
  if (shape === "circle") classes.push("sp-avatar--circle");
  if (!showImage && glyph.latin) classes.push("is-latin");
  if (showImage) classes.push("sp-avatar--image");
  if (className) classes.push(className);

  const style: CSSProperties | undefined =
    typeof size === "number" && Number.isFinite(size) && size > 0
      ? ({ "--sp-avatar-size": `${Math.round(size)}px` } as CSSProperties)
      : undefined;

  return (
    <span
      className={classes.join(" ")}
      style={style}
      data-status={status || undefined}
      role={label ? "img" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      {showImage ? (
        <img
          src={resolvedSrc!}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedSrc(resolvedSrc)}
        />
      ) : (
        glyph.text
      )}
    </span>
  );
}

const DATA_IMAGE_URI_PREFIX = /^data:image\/([a-z0-9.+-]+);base64,/i;

/** Returns true when `value` is a `data:image/...` string (valid or invalid). */
export function isInlineDataImageUri(value: unknown): boolean {
  return typeof value === "string" && /^data:image\//i.test(value.trim());
}

/** Returns true when a diff field path points to an `avatar` field (`avatar` or `/avatar`). */
export function isAvatarFieldPath(fieldPath?: string): boolean {
  return typeof fieldPath === "string" && fieldPath.replace(/^\//, "") === "avatar";
}

/**
 * Returns true when a field value in a preview/diff table should render as an
 * image preview instead of dumping raw text (for any `data:image/...` URI or a
 * valid avatar URI on an `avatar` field).
 */
export function shouldRenderAvatarPreview(value: unknown, fieldPath?: string): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (isInlineDataImageUri(trimmed)) return true;
  return isAvatarFieldPath(fieldPath) && resolveAvatarSrc(trimmed) !== null;
}

function formatAvatarBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 10 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

/** Produces a concise human-readable caption for an avatar URI (never dumps raw Base64). */
export function describeAvatarValue(value: string, en = false): string {
  const trimmed = value.trim();
  const dataMatch = DATA_IMAGE_URI_PREFIX.exec(trimmed);
  if (dataMatch) {
    const rawFormat = dataMatch[1].toUpperCase();
    const format = rawFormat === "JPG" ? "JPEG" : rawFormat;
    const encoded = trimmed.slice(dataMatch[0].length);
    const pad = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const decodedBytes = Math.max(0, Math.floor((encoded.length * 3) / 4) - pad);
    const sizeText = formatAvatarBytes(decodedBytes);
    if (resolveAvatarSrc(trimmed)) {
      return en ? `Embedded image (${format} · ${sizeText})` : `内嵌图片（${format} · ${sizeText}）`;
    }
    return en
      ? `Embedded image (${format} · unsupported or exceeds 64 KB)`
      : `内嵌图片（${format} · 格式不受支持或超出 64 KB 限制）`;
  }
  if (isInlineDataImageUri(trimmed)) {
    return en ? "Embedded image (unsupported format)" : "内嵌图片（格式不受支持）";
  }
  if (trimmed.startsWith("avatar://")) {
    const file = trimmed.slice("avatar://".length);
    return en ? `Local avatar (${file})` : `本机头像（${file}）`;
  }
  if (trimmed.startsWith("vortex://avatars/")) {
    const file = trimmed.slice("vortex://avatars/".length);
    return en ? `Local avatar (${file})` : `本机头像（${file}）`;
  }
  return trimmed;
}

export interface AvatarValuePreviewProps {
  value: string;
  name?: string;
  en?: boolean;
}

/** Renders an avatar/image field value directly as a clickable preview thumbnail instead of raw Base64 text. */
export function AvatarValuePreview({ value, name, en = false }: AvatarValuePreviewProps) {
  const bridge = useUiBridge();
  const rawResolvedSrc = resolveAvatarSrc(value);
  const resolvedSrc = rawResolvedSrc ? (bridge?.resolveAssetUrl?.(rawResolvedSrc) ?? rawResolvedSrc) : null;
  const [expanded, setExpanded] = useState(false);
  const summary = describeAvatarValue(value, en);

  useEffect(() => {
    setExpanded(false);
  }, [resolvedSrc]);

  if (!resolvedSrc) {
    return (
      <div className="sp-avatar-value sp-avatar-value--invalid">
        <AvatarBadge name={name} size={40} />
        <div className="sp-avatar-value-body">
          <span className="sp-avatar-value-meta">{summary}</span>
        </div>
      </div>
    );
  }

  const toggleLabel = expanded
    ? (en ? "Click to collapse avatar" : "点击收起头像")
    : (en ? "Click to enlarge avatar" : "点击放大查看");

  return (
    <div className={`sp-avatar-value${expanded ? " is-expanded" : ""}`}>
      <button
        type="button"
        className="sp-avatar-value-trigger"
        aria-expanded={expanded}
        aria-label={toggleLabel}
        title={toggleLabel}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <AvatarBadge src={resolvedSrc} name={name} size={expanded ? 160 : 48} />
      </button>
      <div className="sp-avatar-value-body">
        <span className="sp-avatar-value-meta">{summary}</span>
        <span className="sp-avatar-value-hint">
          {expanded
            ? (en ? "Click image to collapse" : "点击图片收起")
            : (en ? "Click image to enlarge" : "点击图片放大")}
        </span>
      </div>
    </div>
  );
}
