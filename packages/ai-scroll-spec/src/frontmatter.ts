import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import { parseDocument } from "yaml";

const FRONTMATTER_PATTERN = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/;
export const SKILL_FRONTMATTER_MAX_ALIASES = 100;

export interface ParsedFrontmatter {
  readonly data: Record<string, unknown>;
  readonly body: string;
  readonly open: string;
  readonly close: string;
}

export interface FrontmatterOptions {
  readonly strict?: boolean;
  readonly label?: string;
  readonly maxAliasCount?: number;
  readonly stringScalars?: boolean;
}

export function splitFrontmatter(markdown: string, options?: FrontmatterOptions): ParsedFrontmatter | undefined {
  const match = FRONTMATTER_PATTERN.exec(markdown);
  if (!match) return;
  try {
    const doc = parseDocument(
      match[2],
      options?.stringScalars ? { schema: "failsafe", customTags: ["null", "bool"] } : undefined,
    );
    if (!doc.errors.length) {
      const data: unknown = doc.toJS({ maxAliasCount: options?.maxAliasCount ?? 0 }) ?? {};
      const prototype = typeof data === "object" ? Object.getPrototypeOf(data) : undefined;
      if (prototype === Object.prototype || prototype === null)
        return { data: data as Record<string, unknown>, body: markdown.slice(match[0].length), open: match[1], close: match[3] };
    }
  } catch { /* Unresolvable or unsupported YAML content is invalid. */ }
  if (options?.strict) throw invalidArgument(`Invalid ${options.label ?? "markdown"} frontmatter.`);
}

export function parseMarkdownFrontmatter(
  markdown: string,
  options?: Pick<FrontmatterOptions, "maxAliasCount" | "stringScalars">,
): Record<string, unknown> {
  return splitFrontmatter(markdown, options)?.data ?? {};
}
