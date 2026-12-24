import {
  markdownCopyAriaLabel,
  markdownCopiedLabel,
  markdownCopyFailedLabel,
  markdownCopyLabel,
} from "./markdown-messages.js";
import {
  appendInline,
  parseFileLink,
  parseRelativeDocLink,
  sanitizeExternalUrl,
  type FileLinkTarget,
  type ParsedFileLink,
  type RenderMarkdownOptions,
} from "./markdown-inline.js";

export {
  parseFileLink,
  parseRelativeDocLink,
  sanitizeExternalUrl,
  type FileLinkTarget,
  type ParsedFileLink,
  type RenderMarkdownOptions,
};

const INDENTED_CODE_RE = /^(?: {0,3}\t| {4})(.*)$/;

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})\s*$/.test(line);
}

function parseFenceOpen(line: string): { marker: string; lang: string } | null {
  const match = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = (match[2] ?? "").trim();
  if (marker[0] === "`" && info.includes("`")) return null;
  const lang = info.split(/\s+/, 1)[0] ?? "";
  return { marker, lang };
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createCodeCopyIcon(kind: "copy" | "check"): SVGSVGElement | null {
  if (typeof document === "undefined" || typeof document.createElementNS !== "function") return null;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "md-code-copy-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (kind === "check") {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M3.2 8.4 6.4 11.6 12.8 4.8");
    svg.appendChild(path);
  } else {
    const rect = document.createElementNS(SVG_NS, "rect");
    rect.setAttribute("x", "5.5");
    rect.setAttribute("y", "5.5");
    rect.setAttribute("width", "8");
    rect.setAttribute("height", "8");
    rect.setAttribute("rx", "1.5");
    svg.appendChild(rect);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5");
    svg.appendChild(path);
  }
  return svg;
}

export function setCodeCopyButtonState(btn: HTMLButtonElement, state: "idle" | "copied" | "failed"): void {
  const labelText =
    state === "copied"
      ? markdownCopiedLabel()
      : state === "failed"
        ? markdownCopyFailedLabel()
        : markdownCopyLabel();
  const ariaText =
    state === "copied"
      ? markdownCopiedLabel()
      : state === "failed"
        ? markdownCopyFailedLabel()
        : markdownCopyAriaLabel();
  if (state === "idle") {
    delete btn.dataset.copyState;
  } else {
    btn.dataset.copyState = state;
  }
  btn.title = ariaText;
  btn.setAttribute?.("aria-label", ariaText);
  const labelEl = btn.querySelector<HTMLElement>(".md-code-copy-label");
  if (labelEl) labelEl.textContent = labelText;
  const prevIcon = btn.querySelector(".md-code-copy-icon");
  const nextIcon = createCodeCopyIcon(state === "copied" ? "check" : "copy");
  if (prevIcon && nextIcon) prevIcon.replaceWith(nextIcon);
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below for restricted / non-secure contexts.
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function createCodeBlock(codeText: string, lang = ""): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "md-code-block";

  const header = document.createElement("div");
  header.className = "md-code-header";

  const langEl = document.createElement("span");
  langEl.className = "md-code-lang";
  langEl.textContent = lang;
  if (!lang) langEl.dataset.empty = "true";
  header.appendChild(langEl);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "md-code-copy";
  copyBtn.dataset.mdCopyCode = "";
  const copyAria = markdownCopyAriaLabel();
  copyBtn.title = copyAria;
  copyBtn.setAttribute?.("aria-label", copyAria);
  const icon = createCodeCopyIcon("copy");
  if (icon) copyBtn.appendChild(icon);
  const label = document.createElement("span");
  label.className = "md-code-copy-label";
  label.textContent = markdownCopyLabel();
  copyBtn.appendChild(label);
  header.appendChild(copyBtn);

  wrap.appendChild(header);

  const pre = document.createElement("pre");
  pre.className = "md-pre";
  const code = document.createElement("code");
  code.textContent = codeText;
  pre.appendChild(code);
  wrap.appendChild(pre);
  return wrap;
}

function isTableSeparator(line: string): ("left" | "center" | "right" | "")[] | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("-")) return null;
  const stripped = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const parts = stripped.split("|").map((p) => p.trim());
  if (parts.length === 0) return null;
  const aligns: ("left" | "center" | "right" | "")[] = [];
  for (const part of parts) {
    if (!/^:?-{3,}:?$/.test(part)) return null;
    const left = part.startsWith(":");
    const right = part.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : "");
  }
  return aligns;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

interface ListItemMatch {
  indent: number;
  ordered: boolean;
  startNum: number;
  content: string;
}

function matchListItem(line: string): ListItemMatch | null {
  const ul = /^([ \t]*)([-*+])\s+(.*)$/.exec(line);
  if (ul) {
    const indent = ul[1].replace(/\t/g, "  ").length;
    return { indent, ordered: false, startNum: 1, content: ul[3] };
  }
  const ol = /^([ \t]*)(\d{1,6})[.)]\s+(.*)$/.exec(line);
  if (ol) {
    const indent = ol[1].replace(/\t/g, "  ").length;
    return { indent, ordered: true, startNum: Number.parseInt(ol[2], 10) || 1, content: ol[3] };
  }
  return null;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (parseFenceOpen(line)) return true;
  if (/^ {0,3}#{1,6}\s+/.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (matchListItem(line)) return true;
  if (idx + 1 < lines.length && line.includes("|") && isTableSeparator(lines[idx + 1])) return true;
  return false;
}

/** Every block appends exactly one node; `starts` receives the line each of them begins at. */
function renderBlocks(
  parent: Node,
  lines: string[],
  options: RenderMarkdownOptions,
  depth = 0,
  starts?: number[],
): void {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }
    starts?.push(i);

    // Fenced code block
    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      const closeRe = new RegExp(`^\\s*${fence.marker[0]}{${fence.marker.length},}\\s*$`);
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      parent.appendChild(createCodeBlock(codeLines.join("\n"), fence.lang));
      continue;
    }

    // ATX Heading
    const headingMatch = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const h = document.createElement(`h${level}` as keyof HTMLElementTagNameMap);
      h.className = `md-h md-h${level}`;
      appendInline(h, headingMatch[2].trim(), options);
      parent.appendChild(h);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      const hr = document.createElement("hr");
      hr.className = "md-hr";
      parent.appendChild(hr);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const bq = document.createElement("blockquote");
      bq.className = "md-blockquote";
      if (depth < 6) {
        renderBlocks(bq, quoteLines, options, depth + 1);
      } else {
        const p = document.createElement("p");
        p.className = "md-p";
        p.textContent = quoteLines.join("\n");
        bq.appendChild(p);
      }
      parent.appendChild(bq);
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && line.includes("|")) {
      const aligns = isTableSeparator(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const wrap = document.createElement("div");
        wrap.className = "md-table-wrap";
        const table = document.createElement("table");
        table.className = "md-table";

        const thead = document.createElement("thead");
        const headRow = document.createElement("tr");
        const colCount = Math.max(headers.length, aligns.length);
        for (let c = 0; c < colCount; c++) {
          const th = document.createElement("th");
          if (aligns[c]) th.style.textAlign = aligns[c];
          appendInline(th, headers[c] ?? "", options);
          headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        if (rows.length > 0) {
          const tbody = document.createElement("tbody");
          for (const row of rows) {
            const tr = document.createElement("tr");
            for (let c = 0; c < colCount; c++) {
              const td = document.createElement("td");
              if (aligns[c]) td.style.textAlign = aligns[c];
              appendInline(td, row[c] ?? "", options);
              tr.appendChild(td);
            }
            tbody.appendChild(tr);
          }
          table.appendChild(tbody);
        }

        wrap.appendChild(table);
        parent.appendChild(wrap);
        continue;
      }
    }

    // List
    const firstItem = matchListItem(line);
    if (firstItem) {
      const result = renderList(lines, i, firstItem.indent, firstItem.ordered, firstItem.startNum, options, depth);
      parent.appendChild(result.element);
      i = result.nextIndex;
      continue;
    }

    // Standalone indented code block (4 spaces or tab; never interrupts a paragraph)
    const indentedFirst = INDENTED_CODE_RE.exec(line);
    if (indentedFirst) {
      const codeLines: string[] = [indentedFirst[1]];
      i += 1;
      while (i < lines.length) {
        if (!lines[i].trim()) {
          codeLines.push("");
          i += 1;
          continue;
        }
        const nextIndented = INDENTED_CODE_RE.exec(lines[i]);
        if (!nextIndented) break;
        codeLines.push(nextIndented[1]);
        i += 1;
      }
      while (codeLines.length > 0 && codeLines[codeLines.length - 1] === "") {
        codeLines.pop();
      }
      parent.appendChild(createCodeBlock(codeLines.join("\n")));
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    p.className = "md-p";
    for (let k = 0; k < paraLines.length; k++) {
      if (k > 0) p.appendChild(document.createElement("br"));
      appendInline(p, paraLines[k].trimEnd(), options);
    }
    parent.appendChild(p);
  }
}

function renderList(
  lines: string[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean,
  startNum: number,
  options: RenderMarkdownOptions,
  depth: number,
): { element: HTMLUListElement | HTMLOListElement; nextIndex: number } {
  const list = document.createElement(ordered ? "ol" : "ul");
  list.className = ordered ? "md-ol" : "md-ul";
  if (ordered && startNum !== 1) (list as HTMLOListElement).start = startNum;

  let i = startIndex;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek += 1;
      const nextItem = peek < lines.length ? matchListItem(lines[peek]) : null;
      if (nextItem && nextItem.indent === baseIndent && nextItem.ordered === ordered) {
        i = peek;
        continue;
      }
      break;
    }
    const item = matchListItem(lines[i]);
    if (!item || item.indent < baseIndent || (item.indent === baseIndent && item.ordered !== ordered)) {
      break;
    }
    if (item.indent > baseIndent) {
      const prevLi = list.lastElementChild;
      if (prevLi && depth < 6) {
        const nested = renderList(lines, i, item.indent, item.ordered, item.startNum, options, depth + 1);
        prevLi.appendChild(nested.element);
        i = nested.nextIndex;
        continue;
      }
      break;
    }

    const li = document.createElement("li");
    li.className = "md-li";
    const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(item.content);
    let contentText = item.content;
    if (taskMatch) {
      li.classList.add("is-task");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "md-task-box";
      box.disabled = true;
      box.defaultChecked = taskMatch[1].toLowerCase() === "x";
      box.checked = box.defaultChecked;
      li.appendChild(box);
      contentText = taskMatch[2];
    }

    const bodySpan = document.createElement("span");
    bodySpan.className = "md-li-body";
    appendInline(bodySpan, contentText, options);
    i += 1;

    while (i < lines.length && lines[i].trim()) {
      const nextItem = matchListItem(lines[i]);
      if (nextItem) {
        if (nextItem.indent > baseIndent && depth < 6) {
          li.appendChild(bodySpan);
          const nested = renderList(lines, i, nextItem.indent, nextItem.ordered, nextItem.startNum, options, depth + 1);
          li.appendChild(nested.element);
          i = nested.nextIndex;
          break;
        }
        break;
      }
      if (/^[ \t]{2,}/.test(lines[i]) && !parseFenceOpen(lines[i])) {
        bodySpan.appendChild(document.createElement("br"));
        appendInline(bodySpan, lines[i].trim(), options);
        i += 1;
        continue;
      }
      break;
    }

    if (!bodySpan.parentNode) li.appendChild(bodySpan);
    list.appendChild(li);
  }

  return { element: list, nextIndex: i };
}

/** The line endings `renderMarkdownTail` expects. */
export function normalizeMarkdownText(markdown: string): string {
  return markdown.includes("\r") ? markdown.replace(/\r\n?/g, "\n") : markdown;
}

export interface MarkdownTail {
  fragment: DocumentFragment;
  /** Leading characters whose blocks stay the same however much text is appended later. */
  settledChars: number;
  /** Number of leading top-level nodes those characters produced. */
  settledNodes: number;
}

/**
 * Renders normalized text and reports how much of it is final, so streamed text only has to render
 * what follows. Block detection looks at most one line ahead: a block is final as soon as the next
 * block's first line and the line after it are both complete.
 */
export function renderMarkdownTail(text: string, options: RenderMarkdownOptions = {}): MarkdownTail {
  const fragment = document.createDocumentFragment();
  const lines = text.split("\n");
  const starts: number[] = [];
  renderBlocks(fragment, lines, options, 0, starts);
  let settledNodes = Math.max(0, starts.length - 1);
  while (settledNodes > 0 && starts[settledNodes] + 1 >= lines.length - 1) settledNodes -= 1;
  let settledChars = 0;
  if (settledNodes > 0) {
    for (let i = 0; i < starts[settledNodes]; i++) settledChars += lines[i].length + 1;
  }
  return { fragment, settledChars, settledNodes };
}

export function renderMarkdownToFragment(
  markdown: string,
  options: RenderMarkdownOptions = {},
): DocumentFragment {
  return renderMarkdownTail(normalizeMarkdownText(markdown), options).fragment;
}
