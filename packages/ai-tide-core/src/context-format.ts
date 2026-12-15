import type { HarnessMessage } from "@hikoo-core/ai-law-contracts";

export interface ContextTranscriptTool { name: string; title?: string; status?: string }
export interface ContextTranscriptEntry {
  role: "user" | "assistant" | "system" | "subagent";
  speaker?: string;
  text?: string;
  tools?: readonly ContextTranscriptTool[];
  changedFiles?: readonly string[];
  subagentSummary?: string;
}
export interface ContextFormatOptions {
  maxChars?: number;
  maxPartChars?: number;
  includeTools?: boolean;
  headSummary?: string;
  maxHeadChars?: number;
}
export interface ContextFormatResult {
  body: string;
  truncated: boolean;
  includedCount: number;
  omittedCount: number;
  charCount: number;
}

const roleLabels = { user: "用户", assistant: "助手", system: "系统", subagent: "子代理" };
const toolLine = ({ name, title, status }: ContextTranscriptTool) => `[工具] ${[name, title, status].filter(Boolean).join(" · ")}`;
const fileLine = (files: readonly string[]) => `[改动文件] ${files.join(", ")}`;
const block = (speaker: string, lines: string[]) => lines.length ? `### ${speaker}\n${lines.join("\n")}` : "";
const limit = (value: number | undefined, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;

function format<T>(entries: readonly T[], options: ContextFormatOptions,
  render: (entry: T, part: (text: string) => string) => string): ContextFormatResult {
  const maxChars = limit(options.maxChars, 24_000), maxPart = limit(options.maxPartChars, 2_000);
  let truncated = false;
  const fit = (text: string, budget: number) => {
    if (text.length <= budget) return text;
    truncated = true;
    return budget > 0 ? text.slice(0, budget - 1) + "…" : "";
  };
  const part = (text: string) => {
    const clean = text.trim();
    if (clean.length <= maxPart) return clean;
    truncated = true;
    return clean.slice(0, maxPart) + "…";
  };
  const summary = fit(options.headSummary?.trim() ?? "", limit(options.maxHeadChars, 3_000));
  const head = summary ? fit(`[前文摘要]\n${summary}`, maxChars) : "";
  const blocks = entries.map(entry => render(entry, part)).filter(Boolean);
  let remaining = maxChars - (head ? head.length + 2 : 0);
  const selected: string[] = [];
  // Keep a contiguous suffix in chronological order.
  for (let index = blocks.length - 1; index >= 0; index--) {
    const current = blocks[index];
    if (current.length > remaining) {
      truncated = true;
      if (!selected.length && remaining > 0) selected.push(fit(current, remaining));
      break;
    }
    selected.push(current);
    remaining -= current.length + 2;
  }
  const body = [head, ...selected.reverse()].filter(Boolean).join("\n\n");
  return { body, truncated, includedCount: selected.length, omittedCount: blocks.length - selected.length, charCount: body.length };
}

export function formatContextEntries(entries: readonly ContextTranscriptEntry[], options: ContextFormatOptions = {}): ContextFormatResult {
  return format(entries, options, (entry, part) => {
    const text = part(entry.text ?? ""), summary = part(entry.subagentSummary ?? "");
    const lines = [text, summary && `[子代理结论] ${summary}`,
      ...(options.includeTools ? (entry.tools ?? []).map(toolLine) : []),
      entry.changedFiles?.length ? fileLine(entry.changedFiles) : ""].filter(Boolean);
    return block(entry.speaker?.trim() || roleLabels[entry.role], lines);
  });
}

export function formatHarnessMessagesForHandoff(messages: readonly HarnessMessage[], options: ContextFormatOptions = {}): ContextFormatResult {
  return format(messages, options, (message, part) => {
    const lines = message.parts.map(item => {
      if (item.type === "text") return part(item.text);
      if (item.type === "tool" && options.includeTools) return toolLine(item);
      if (item.type === "patch" && item.files.length) return fileLine(item.files);
      return "";
    }).filter(Boolean);
    return block(roleLabels[message.role], lines);
  });
}
