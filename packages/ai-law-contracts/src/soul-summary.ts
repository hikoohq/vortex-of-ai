export interface SecretarySoulSummary {
  readonly source: "soul" | "memory";
  title?: string;
  persona?: string;
  guidelines: string[];
}

const titleHeading = /^#{1,2}\s+(.+?)(?:\s+#+)?$/u;
const listItem = /^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/u;
const blockMarker = /^(?:#{1,6}(?:\s|$)|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/u;

function plainText(markdown: string): string {
  return markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/`+([^`]+)`+/gu, "$1")
    .replace(/(\*\*|__|~~|\*|_)(?=\S)(.+?)\1/gu, "$2")
    .trim();
}

function markdownLines(markdown?: string | null): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const raw of (markdown ?? "").replace(/<!--[\s\S]*?-->/gu, "").split(/\r?\n/u)) {
    const line = raw.trim().replace(/^(?:>\s*)+/u, "");
    const marker = /^(`{3,}|~{3,})/u.exec(line)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line) fence = undefined;
    } else if (marker) {
      fence = marker;
      lines.push("");
    } else {
      lines.push(line);
    }
  }
  return lines;
}

export function summarizeSecretarySoul(
  soul?: string | null,
  memory?: string | null,
  { maxPersonaChars = 140, maxGuidelines = 4 }: { maxPersonaChars?: number; maxGuidelines?: number } = {},
): SecretarySoulSummary | undefined {
  const lines = markdownLines(soul);
  const heading = lines.map(line => titleHeading.exec(line)?.[1]).find(Boolean);
  const title = heading && plainText(heading);
  const paragraph: string[] = [];
  for (const line of lines) {
    if (line && !blockMarker.test(line) && !listItem.test(line)) paragraph.push(line);
    else if (paragraph.length) break;
  }
  const chars = [...plainText(paragraph.join(" "))];
  const limit = Math.floor(maxPersonaChars);
  let persona: string | undefined;
  if (limit > 0 && chars.length) {
    persona = chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : chars.join("");
  }
  const guidelines = new Set<string>();
  const take = Math.max(0, Math.floor(maxGuidelines));
  const addGuidelines = (rows: string[]) => {
    for (const line of rows) {
      const item = listItem.exec(line)?.[1];
      const text = item && plainText(item);
      if (text) guidelines.add(text);
      if (guidelines.size >= take) break;
    }
  };
  if (take > 0) addGuidelines(lines);
  const source = title || persona || guidelines.size ? "soul" : "memory";
  if (guidelines.size < take) addGuidelines(markdownLines(memory));
  if (!title && !persona && !guidelines.size) return undefined;
  return { source, ...(title && { title }), ...(persona && { persona }), guidelines: [...guidelines] };
}
