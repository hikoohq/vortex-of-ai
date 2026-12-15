import { isDeepStrictEqual } from "node:util";

interface Edit {
  start: number;
  end: number;
  lines: string[];
}

const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function editsBetween(base: string[], side: string[]): Edit[] {
  let start = 0;
  while (start < base.length && base[start] === side[start]) start++;
  let end = base.length, sideEnd = side.length;
  while (end > start && sideEnd > start && base[end - 1] === side[sideEnd - 1]) {
    end--;
    sideEnd--;
  }
  if (end === start && sideEnd === start) return [];
  const width = sideEnd - start + 1;
  const cells = (end - start + 1) * width;
  // A very large changed block can still merge with edits outside that block.
  if (end === start || sideEnd === start || cells > 1_000_000)
    return [{ start, end, lines: side.slice(start, sideEnd) }];

  const lengths = new Uint32Array(cells);
  const cell = (i: number, j: number) => (i - start) * width + j - start;
  for (let i = end - 1; i >= start; i--) {
    for (let j = sideEnd - 1; j >= start; j--) {
      lengths[cell(i, j)] = base[i] === side[j] ? 1 + lengths[cell(i + 1, j + 1)]
        : Math.max(lengths[cell(i + 1, j)], lengths[cell(i, j + 1)]);
    }
  }
  const edits: Edit[] = [];
  let i = start, j = start, pending: Edit | undefined;
  while (i < end || j < sideEnd) {
    if (i < end && j < sideEnd && base[i] === side[j]) {
      if (pending) edits.push(pending);
      pending = undefined;
      i++;
      j++;
    } else {
      pending ??= { start: i, end: i, lines: [] };
      if (i < end && (j === sideEnd || lengths[cell(i + 1, j)] >= lengths[cell(i, j + 1)])) pending.end = ++i;
      else pending.lines.push(side[j++]);
    }
  }
  if (pending) edits.push(pending);
  return edits;
}

export function mergeMarketText(base: string, local: string, upstream: string): string | undefined {
  const lines = linesOf(base);
  const edits = [...editsBetween(lines, linesOf(local)), ...editsBetween(lines, linesOf(upstream))]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const chunks: string[] = [];
  let previous: Edit | undefined, cursor = 0;
  for (const edit of edits) {
    if (previous && (edit.start < previous.end || (edit.start === previous.start && edit.end === previous.end))) {
      if (isDeepStrictEqual(edit, previous)) continue;
      return undefined;
    }
    chunks.push(lines.slice(cursor, edit.start).join(""), edit.lines.join(""));
    cursor = edit.end;
    previous = edit;
  }
  chunks.push(lines.slice(cursor).join(""));
  return chunks.join("");
}
