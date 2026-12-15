import { lstat, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { invalidArgument, type HarnessHistoryOptions, type HarnessHistoryResult, type HarnessMessage, type HarnessMessagePart } from "@hikoo-core/ai-law-contracts";

export function checkNativeSessionId(value: unknown): string {
  if (typeof value !== "string" || !value || value === "." || value.length > 256 || value.trim() !== value ||
      /[\u0000-\u001f\u007f-\u009f/\\]/.test(value) || value.includes("..")) {
    throw invalidArgument("Invalid nativeSessionId.");
  }
  return value;
}

export function cachedFileSize(
  locate: () => Promise<string | null | undefined>, key?: () => string | null,
): () => Promise<number | null> {
  let cachedPath: string | undefined;
  let cachedKey: string | null | undefined;
  return async () => {
    try {
      const currentKey = key?.();
      if (currentKey !== cachedKey) {
        cachedKey = currentKey;
        cachedPath = undefined;
      }
      if (key && !currentKey) return null;
      let file = cachedPath ?? await locate();
      if (!file) return null;
      let info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        if (cachedKey === currentKey && cachedPath === file) cachedPath = undefined;
      });
      if (!info && key?.() === currentKey) {
        file = await locate();
        if (!file) return null;
        info = await lstat(file);
      }
      if (!info?.isFile() || key?.() !== currentKey) return null;
      cachedPath = file;
      return info.size;
    } catch {
      return null;
    }
  };
}

export function pageHistory(
  messages: HarnessMessage[], { limit, beforeId }: HarnessHistoryOptions = {}, sourceTruncated = false,
): HarnessHistoryResult {
  const end = beforeId === undefined ? messages.length : messages.findIndex((message) => message.id === beforeId);
  if (end < 0) return { messages: [], truncated: false };
  const start = limit && limit > 0 ? Math.max(0, end - limit) : 0;
  const page = messages.slice(start, end);
  return {
    messages: page,
    truncated: sourceTruncated || start > 0,
    ...(page[0] ? { oldestId: page[0].id } : {}),
  };
}

export async function readJsonlWindow(file: FileHandle, end: number, maxBytes: number) {
  const start = Math.max(0, end - maxBytes);
  // Include the preceding byte to keep a line that starts exactly at the window boundary.
  const readFrom = Math.max(0, start - 1);
  const buffer = Buffer.allocUnsafe(end - readFrom);
  let size = 0;
  while (size < buffer.length) {
    const { bytesRead } = await file.read(buffer, size, buffer.length - size, readFrom + size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  const raw = buffer.subarray(0, size);
  const first = start ? raw.indexOf(10) + 1 : 0;
  const lines: { offset: number; text: string }[] = [];
  if (start && !first) return { lines, previousEnd: start };
  for (let from = first; from < raw.length;) {
    const newline = raw.indexOf(10, from);
    const to = newline < 0 ? raw.length : newline;
    lines.push({ offset: readFrom + from, text: raw.toString("utf8", from, to) });
    from = to + 1;
  }
  return { lines, previousEnd: lines.length ? readFrom + first : start };
}

function truncateField(value: string | undefined): string | undefined {
  const limit = 16 * 1024;
  if (value === undefined || Buffer.byteLength(value) <= limit) return value;
  const bytes = Buffer.from(value);
  const suffix = (count: number) => `\n[已截断 ${count} 字节]`;
  const text = new StringDecoder("utf8").write(bytes.subarray(0, limit - Buffer.byteLength(suffix(bytes.length))));
  return text + suffix(bytes.length - Buffer.byteLength(text));
}

export function limitToolFields(part: Extract<HarnessMessagePart, { type: "tool" }>) {
  return { ...part, input: truncateField(part.input), output: truncateField(part.output) };
}

export function limitHistory(result: HarnessHistoryResult, max = 2 * 1024 * 1024): HarnessHistoryResult {
  let truncated = result.truncated;
  const page: HarnessMessage[] = [];
  let bytes = 0;
  for (let i = result.messages.length - 1; i >= 0; i--) {
    const original = result.messages[i];
    const message = { ...original, parts: original.parts.map((part) => part.type === "tool"
      ? limitToolFields(part) : part) };
    const next = bytes + Buffer.byteLength(JSON.stringify(message)) + (page.length ? 1 : 0);
    const header = Buffer.byteLength(JSON.stringify({ truncated, messages: [], oldestId: message.id }));
    if (next + header > max) {
      truncated = true;
      if (page.length === 0) {
        const preview: HarnessMessage = { ...message, parts: [{ type: "notice", level: "info", text: "消息过长，已截断。" }] };
        const first = message.parts[0];
        if (first) {
          preview.parts.unshift(first.type === "text" || first.type === "reasoning"
            ? { ...first, text: truncateField(first.text)! } : first);
          if (Buffer.byteLength(JSON.stringify(preview)) + header > max) preview.parts.shift();
        }
        if (Buffer.byteLength(JSON.stringify(preview)) + header <= max) page.push(preview);
      }
      break;
    }
    bytes = next;
    page.push(message);
  }
  page.reverse();
  return { truncated, messages: page, ...(page[0] ? { oldestId: page[0].id } : {}) };
}
