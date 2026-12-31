import { markdownBlockedRemoteFileTitle } from "./markdown-messages.js";

export interface FileLinkTarget {
  /** URL-decoded native absolute path (without `#hash`, preserving literal `%23` as `#`). */
  path: string;
  /** Display label (custom link text, or basename + hash by default). */
  label: string;
  /** Optional URL fragment (e.g. `#L10-L20`); omitted when absent. */
  hash?: string;
}

export interface RenderMarkdownOptions {
  /** Direct callback for non-React callers; also enables relative `.md` doc buttons. */
  onDocLink?: (docName: string) => void;
  /** Enables relative `.md` doc buttons for containers using click delegation (`data-doc-link`). */
  docLinks?: boolean;
  /** Direct callback for non-React callers; also enables clickable `file://` buttons. */
  onFileLink?: (file: FileLinkTarget) => void;
  /** Enables clickable `file://` buttons for containers using click delegation (`data-file-path`). */
  fileLinks?: boolean;
  /** Optional plain-text decorator (never invoked inside code, links, buttons, or file tags). */
  appendText?: (parent: Node, text: string) => void;
}

export interface ParsedFileLink {
  path: string;
  label: string;
}

interface ParsedFileLinkParts {
  path: string;
  displayPath: string;
  label: string;
  hash?: string;
}

const MAX_INLINE_DEPTH = 12;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const BARE_FILE_STOP_RE = /[\s"'`<>[\]{}【】「」『』《》“”‘’，。、；：！？,;!?]/;
const BARE_FILE_BOUNDARY_BEFORE_RE = /[\s([{「『（《【“‘，。、：；]/;
const MD_DEST_ESCAPE_RE = /\\([!"#$%&'()*+,-./:;<=>?@[\\\]^_`{|}~])/g;

function isBareFileBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  return BARE_FILE_BOUNDARY_BEFORE_RE.test(text[idx - 1]);
}

function hasBareFileSchemeAt(text: string, start: number): boolean {
  if (start + 7 >= text.length) return false;
  return (
    (text[start] === "f" || text[start] === "F") &&
    (text[start + 1] === "i" || text[start + 1] === "I") &&
    (text[start + 2] === "l" || text[start + 2] === "L") &&
    (text[start + 3] === "e" || text[start + 3] === "E") &&
    text[start + 4] === ":" &&
    text[start + 5] === "/" &&
    text[start + 6] === "/"
  );
}

export function scanBareFileUrl(text: string, start: number): string | null {
  if (!hasBareFileSchemeAt(text, start)) return null;
  const stack: Array<{ open: "(" | "（"; index: number }> = [];
  let end = start + 7;
  while (end < text.length) {
    const ch = text[end];
    if (BARE_FILE_STOP_RE.test(ch) && !(stack.length > 0 && (ch === "," || ch === "，"))) break;
    if (ch === "(" || ch === "（") {
      stack.push({ open: ch, index: end });
      end += 1;
      continue;
    }
    if (ch === ")" || ch === "）") {
      const expectedOpen = ch === ")" ? "(" : "（";
      if (stack.length === 0 || stack[stack.length - 1].open !== expectedOpen) break;
      stack.pop();
      end += 1;
      continue;
    }
    end += 1;
  }
  if (stack.length > 0) {
    end = stack[0].index;
  }
  const candidate = text.slice(start, end).replace(/[:.]+$/, "");
  return candidate.length > 7 ? candidate : null;
}

export function unescapeLinkDestination(rawDest: string): string {
  return rawDest.includes("\\") ? rawDest.replace(MD_DEST_ESCAPE_RE, "$1") : rawDest;
}

export function parseRelativeDocLink(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("//")) return null;
  const withoutHash = trimmed.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  if (!withoutHash) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    return null;
  }
  const stripped = decoded.replace(/^(?:\.\/)+/, "").replace(/^docs\//, "");
  if (
    !stripped ||
    !stripped.toLowerCase().endsWith(".md") ||
    stripped.includes("/") ||
    stripped.includes("\\") ||
    stripped.includes("\0") ||
    stripped.includes("..") ||
    CONTROL_CHAR_RE.test(stripped)
  ) {
    return null;
  }
  return stripped;
}

type FileUrlResolution =
  | { kind: "local"; parts: ParsedFileLinkParts }
  | { kind: "remote"; host: string }
  | { kind: "invalid" };

function resolveFileUrl(rawUrl: string): FileUrlResolution {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || !/^file:/i.test(trimmed)) {
    return { kind: "invalid" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "invalid" };
  }
  if (parsed.protocol !== "file:") return { kind: "invalid" };
  const host = parsed.hostname.toLowerCase();
  if (host !== "" && host !== "localhost") {
    return { kind: "remote", host: parsed.hostname };
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    pathname = parsed.pathname;
  }
  if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
  if (!pathname || pathname === "/" || CONTROL_CHAR_RE.test(pathname)) {
    return { kind: "invalid" };
  }
  const hash = parsed.hash && !CONTROL_CHAR_RE.test(parsed.hash) ? parsed.hash : "";
  const displayPath = `${pathname}${hash}`;
  const segments = pathname.split("/").filter(Boolean);
  const base = segments[segments.length - 1] ?? pathname;
  return {
    kind: "local",
    parts: {
      path: pathname,
      displayPath,
      label: `${base}${hash}`,
      ...(hash ? { hash } : {}),
    },
  };
}

export function parseFileLink(rawUrl: string): ParsedFileLink | null {
  const resolved = resolveFileUrl(rawUrl);
  return resolved.kind === "local"
    ? { path: resolved.parts.displayPath, label: resolved.parts.label }
    : null;
}

function createBlockedRemoteFileElement(
  host: string,
  rawUrl: string,
  customLabel?: string,
  plainOptions?: RenderMarkdownOptions,
  depth = 0,
): HTMLElement {
  const blocked = document.createElement("span");
  blocked.className = "md-blocked-link";
  blocked.title = markdownBlockedRemoteFileTitle(host);
  const trimmedLabel = customLabel?.trim() ?? "";
  if (trimmedLabel && customLabel && plainOptions && !/^file:/i.test(trimmedLabel)) {
    appendInline(blocked, customLabel, plainOptions, depth + 1);
  } else {
    blocked.textContent = trimmedLabel || rawUrl;
  }
  return blocked;
}

export function sanitizeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function createFileRefElement(
  parts: ParsedFileLinkParts,
  options: RenderMarkdownOptions,
  plainOptions: RenderMarkdownOptions,
  depth: number,
  customLabel?: string,
): HTMLElement {
  const hasFileAction = Boolean(options.onFileLink || options.fileLinks);
  const trimmedLabel = customLabel?.trim() ?? "";
  const useCustomLabel = Boolean(trimmedLabel && !/^file:/i.test(trimmedLabel));

  if (!hasFileAction) {
    const span = document.createElement("span");
    span.className = "md-file-ref";
    span.title = parts.displayPath;
    if (useCustomLabel && customLabel) {
      appendInline(span, customLabel, plainOptions, depth + 1);
    } else {
      span.textContent = parts.label;
    }
    return span;
  }

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "md-doc-link";
  btn.dataset.filePath = parts.path;
  if (parts.hash) btn.dataset.fileHash = parts.hash;
  btn.title = parts.displayPath;
  btn.setAttribute("aria-label", `打开本地文件 ${parts.displayPath}`);
  if (useCustomLabel && customLabel) {
    appendInline(btn, customLabel, plainOptions, depth + 1);
  } else {
    btn.textContent = parts.label;
  }
  if (options.onFileLink) {
    const onFileLink = options.onFileLink;
    const resolvedLabel = btn.textContent?.trim() || (useCustomLabel ? trimmedLabel : parts.label);
    const target: FileLinkTarget = parts.hash
      ? { path: parts.path, label: resolvedLabel, hash: parts.hash }
      : { path: parts.path, label: resolvedLabel };
    btn.addEventListener("click", () => onFileLink(target));
  }
  return btn;
}

export function appendInline(
  parent: Node,
  text: string,
  options: RenderMarkdownOptions,
  depth = 0,
): void {
  if (!text) return;
  if (depth >= MAX_INLINE_DEPTH) {
    parent.appendChild(document.createTextNode(text));
    return;
  }

  const plainOptions: RenderMarkdownOptions = options.appendText
    ? { ...options, appendText: undefined }
    : options;
  const hasDocAction = Boolean(options.onDocLink || options.docLinks);

  // Unmatched delimiters are searched once per text; searching again for each one is quadratic on long lines.
  const unclosed = new Set<string>();
  const findClose = (delim: string, from: number): number => {
    if (unclosed.has(delim)) return -1;
    const closeIdx = findClosingDelimiter(text, delim, from, delim.startsWith("_"));
    if (closeIdx === -1) unclosed.add(delim);
    return closeIdx;
  };
  const mayHaveLinks = text.includes("](");
  let brackets: LinkBrackets | undefined;
  const parseLink = (start: number) => {
    brackets ??= { square: matchBrackets(text, "[", "]"), round: matchBrackets(text, "(", ")") };
    return parseLinkToken(text, start, brackets);
  };

  let i = 0;
  let buf = "";
  const flush = () => {
    if (!buf) return;
    if (options.appendText) options.appendText(parent, buf);
    else parent.appendChild(document.createTextNode(buf));
    buf = "";
  };

  while (i < text.length) {
    const ch = text[i];

    // Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span (`...` or ``...``) — verbatim, never invokes appendText
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === "`") tickLen += 1;
      const opener = "`".repeat(tickLen);
      const closeIdx = text.indexOf(opener, i + tickLen);
      if (closeIdx !== -1) {
        flush();
        let codeText = text.slice(i + tickLen, closeIdx);
        if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && /\S/.test(codeText)) {
          codeText = codeText.slice(1, -1);
        }
        const codeEl = document.createElement("code");
        codeEl.className = "md-code";
        codeEl.textContent = codeText;
        parent.appendChild(codeEl);
        i = closeIdx + tickLen;
        continue;
      }
    }

    // Autolink <https://...>, <http://...>, or <file://...> (never renders raw HTML)
    if (ch === "<") {
      const rest = text.slice(i);
      const httpAuto = /^<(https?:\/\/[^\s<>]+)>/i.exec(rest);
      if (httpAuto) {
        const safe = sanitizeExternalUrl(httpAuto[1]);
        if (safe) {
          flush();
          const a = document.createElement("a");
          a.className = "md-link";
          a.href = safe;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = httpAuto[1];
          parent.appendChild(a);
          i += httpAuto[0].length;
          continue;
        }
      }
      const fileAuto = /^<(file:\/\/[^\s<>]+)>/i.exec(rest);
      if (fileAuto) {
        const fileResult = resolveFileUrl(fileAuto[1]);
        if (fileResult.kind === "local") {
          flush();
          parent.appendChild(createFileRefElement(fileResult.parts, options, plainOptions, depth));
          i += fileAuto[0].length;
          continue;
        }
        if (fileResult.kind === "remote") {
          flush();
          parent.appendChild(createBlockedRemoteFileElement(fileResult.host, fileAuto[1]));
          i += fileAuto[0].length;
          continue;
        }
      }
    }

    // Bare file://... reference in plain text -> clickable button or read-only file tag
    if ((ch === "f" || ch === "F") && isBareFileBoundaryBefore(text, i)) {
      const rawCandidate = scanBareFileUrl(text, i);
      if (rawCandidate) {
        const fileResult = resolveFileUrl(rawCandidate);
        if (fileResult.kind === "local") {
          flush();
          parent.appendChild(createFileRefElement(fileResult.parts, options, plainOptions, depth));
          i += rawCandidate.length;
          continue;
        }
        if (fileResult.kind === "remote") {
          flush();
          parent.appendChild(createBlockedRemoteFileElement(fileResult.host, rawCandidate));
          i += rawCandidate.length;
          continue;
        }
      }
    }

    // Image ![alt](url) -> safe non-fetching placeholder
    if (mayHaveLinks && ch === "!" && text[i + 1] === "[") {
      const parsed = parseLink(i + 1);
      if (parsed) {
        flush();
        const span = document.createElement("span");
        span.className = "md-image-placeholder";
        span.textContent = parsed.label ? `[图片：${parsed.label}]` : "[图片]";
        parent.appendChild(span);
        i = parsed.end;
        continue;
      }
    }

    // Link [label](url)
    if (mayHaveLinks && ch === "[") {
      const parsed = parseLink(i);
      if (parsed) {
        flush();
        const docTarget = parseRelativeDocLink(parsed.url);
        if (docTarget) {
          if (hasDocAction) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "md-doc-link";
            btn.dataset.docLink = docTarget;
            btn.title = `打开文档 ${docTarget}`;
            appendInline(btn, parsed.label || docTarget, plainOptions, depth + 1);
            if (options.onDocLink) {
              const onDocLink = options.onDocLink;
              btn.addEventListener("click", () => onDocLink(docTarget));
            }
            parent.appendChild(btn);
          } else {
            const span = document.createElement("span");
            span.className = "md-file-ref";
            span.title = docTarget;
            appendInline(span, parsed.label || docTarget, plainOptions, depth + 1);
            parent.appendChild(span);
          }
        } else {
          const fileResult = resolveFileUrl(parsed.url);
          if (fileResult.kind === "local") {
            parent.appendChild(
              createFileRefElement(fileResult.parts, options, plainOptions, depth, parsed.label),
            );
          } else if (fileResult.kind === "remote") {
            parent.appendChild(
              createBlockedRemoteFileElement(
                fileResult.host,
                parsed.url,
                parsed.label,
                plainOptions,
                depth,
              ),
            );
          } else {
            const safeUrl = sanitizeExternalUrl(parsed.url);
            if (safeUrl) {
              const a = document.createElement("a");
              a.className = "md-link";
              a.href = safeUrl;
              a.target = "_blank";
              a.rel = "noopener noreferrer";
              appendInline(a, parsed.label || safeUrl, plainOptions, depth + 1);
              parent.appendChild(a);
            } else {
              const blocked = document.createElement("span");
              blocked.className = "md-blocked-link";
              blocked.title = "已拦截不安全链接";
              appendInline(blocked, parsed.label || parsed.url, plainOptions, depth + 1);
              parent.appendChild(blocked);
            }
          }
        }
        i = parsed.end;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        flush();
        const del = document.createElement("del");
        appendInline(del, text.slice(i + 2, closeIdx), options, depth + 1);
        parent.appendChild(del);
        i = closeIdx + 2;
        continue;
      }
    }

    // Bold + Italic ***...***
    if (ch === "*" && text.startsWith("***", i) && text[i + 3] && !/\s/.test(text[i + 3])) {
      const closeIdx = findClose("***", i + 3);
      if (closeIdx !== -1) {
        flush();
        const strong = document.createElement("strong");
        const em = document.createElement("em");
        appendInline(em, text.slice(i + 3, closeIdx), options, depth + 1);
        strong.appendChild(em);
        parent.appendChild(strong);
        i = closeIdx + 3;
        continue;
      }
    }

    // Bold **...** or word-bounded __...__
    if ((ch === "*" && text[i + 1] === "*") || (ch === "_" && text[i + 1] === "_" && isWordBoundaryBefore(text, i))) {
      const delim = ch + ch;
      if (text[i + 2] && !/\s/.test(text[i + 2])) {
        const closeIdx = findClose(delim, i + 2);
        if (closeIdx !== -1) {
          flush();
          const strong = document.createElement("strong");
          appendInline(strong, text.slice(i + 2, closeIdx), options, depth + 1);
          parent.appendChild(strong);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Italic *...* or word-bounded _..._
    if ((ch === "*" && text[i + 1] !== "*") || (ch === "_" && text[i + 1] !== "_" && isWordBoundaryBefore(text, i))) {
      if (text[i + 1] && !/\s/.test(text[i + 1])) {
        const closeIdx = findClose(ch, i + 1);
        if (closeIdx !== -1) {
          flush();
          const em = document.createElement("em");
          appendInline(em, text.slice(i + 1, closeIdx), options, depth + 1);
          parent.appendChild(em);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    buf += ch;
    i += 1;
  }

  flush();
}

function isWordBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true;
  return /[\s([{「『（《，。、：；]/.test(text[idx - 1]);
}

function isWordBoundaryAfter(text: string, idx: number): boolean {
  if (idx >= text.length) return true;
  return /[\s)\]}」』）》,.;:!?，。、：；]/.test(text[idx]);
}

function findClosingDelimiter(text: string, delim: string, from: number, wordBound = false): number {
  let pos = from;
  while (pos < text.length) {
    const idx = text.indexOf(delim, pos);
    if (idx === -1) return -1;
    if (idx > from && !/\s/.test(text[idx - 1]) && text[idx - 1] !== "\\") {
      if (!wordBound || isWordBoundaryAfter(text, idx + delim.length)) {
        return idx;
      }
    }
    pos = idx + 1;
  }
  return -1;
}

interface LinkBrackets {
  square: ReadonlyMap<number, number>;
  round: ReadonlyMap<number, number>;
}

/** Position of the closing bracket for every opening one that has a match; escaped brackets do not count. */
function matchBrackets(text: string, open: string, close: string): Map<number, number> {
  const matches = new Map<number, number>();
  const pending: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i += 1;
    else if (ch === open) pending.push(i);
    else if (ch === close) {
      const start = pending.pop();
      if (start !== undefined) matches.set(start, i);
    }
  }
  return matches;
}

function parseLinkToken(text: string, start: number, brackets: LinkBrackets): { label: string; url: string; end: number } | null {
  const labelEnd = brackets.square.get(start);
  if (labelEnd === undefined || text[labelEnd + 1] !== "(") return null;
  const urlEnd = brackets.round.get(labelEnd + 1);
  if (urlEnd === undefined) return null;

  const label = text.slice(start + 1, labelEnd);
  let rawDest = text.slice(labelEnd + 2, urlEnd).trim();
  if (rawDest.startsWith("<")) {
    const closeAngle = rawDest.indexOf(">");
    if (closeAngle > 1) rawDest = rawDest.slice(1, closeAngle).trim();
  } else {
    const titleMatch = /^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/.exec(rawDest);
    if (titleMatch) rawDest = titleMatch[1].trim();
  }
  return { label, url: unescapeLinkDestination(rawDest), end: urlEnd + 1 };
}
