import { escapeHtml } from "./html.js";

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const STATUSES: ReadonlySet<string> = new Set(["idle", "working", "waiting", "ok", "error"]);
const ENGINE_INITIALS: Readonly<Record<string, string>> = {
  claude: "CL",
  codex: "CX",
  gemini: "GM",
  opencode: "OC",
  kimi: "KM",
  zcode: "ZC",
};
const HARNESS_DISPLAY_SUFFIX = /\s*[（(]\s*(?:desktop\s*\/\s*cli|cli\s*\/\s*desktop|desktop|cli)\s*[)）]/gi;

export function stripHarnessDisplaySuffix(name: string): string {
  const cleaned = name.replace(HARNESS_DISPLAY_SUFFIX, "").replace(/\s{2,}/g, " ").trim();
  return cleaned || name.trim();
}

export interface AvatarGlyph {
  text: string;
  latin: boolean;
}

export interface AvatarMarkupOptions {
  size?: "s" | "m" | "l";
  tone?: "seal" | "gold" | "ink";
  status?: "idle" | "working" | "waiting" | "ok" | "error" | "";
  image?: string;
  label?: string;
  className?: string;
}

export function avatarGlyph(name: unknown): AvatarGlyph {
  const text = String(name ?? "").trim();
  if (!text) return { text: "·", latin: false };
  const characters = Array.from(text);
  const cjk = characters.find((character) => CJK.test(character));
  if (cjk && CJK.test(characters[0])) return { text: characters[0], latin: false };
  const cleaned = text.replace(/[()（）[\]【】·•,，:：/]+/g, " ").trim();
  const words = cleaned.split(/[\s._-]+/).filter(Boolean);
  const firstWord = words[0]?.toLocaleLowerCase() ?? "";
  if (firstWord && ENGINE_INITIALS[firstWord]) {
    return { text: ENGINE_INITIALS[firstWord], latin: true };
  }
  const sourceChars = Array.from(cleaned || text);
  const initials =
    words.length > 1
      ? `${Array.from(words[0])[0]}${Array.from(words[1])[0]}`
      : sourceChars.slice(0, 2).join("");
  return { text: initials.toLocaleUpperCase(), latin: true };
}

export function avatarMarkup(name: unknown, options: AvatarMarkupOptions = {}): string {
  const { size = "m", tone = "seal", status = "", image = "", label = "", className = "" } = options;
  const mark = avatarGlyph(name);
  const classes = ["sp-avatar"];
  if (size === "s" || size === "l") classes.push(`sp-avatar--${size}`);
  if (tone === "gold" || tone === "ink") classes.push(`sp-avatar--${tone}`);
  if (mark.latin) classes.push("is-latin");
  if (className) classes.push(className);
  const statusAttr = STATUSES.has(status) ? ` data-status="${status}"` : "";
  const a11y = label ? ` role="img" aria-label="${escapeHtml(label)}"` : ' aria-hidden="true"';
  const content = image ? `<img src="${escapeHtml(image)}" alt="">` : escapeHtml(mark.text);
  return `<span class="${escapeHtml(classes.join(" "))}"${statusAttr}${a11y}>${content}</span>`;
}
