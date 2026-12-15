import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isNode, parseDocument } from "yaml";

type ConfigPath = readonly (string | number)[];
type Format = "jsonc" | "yaml" | "toml";
export interface ConfigEdit { path: ConfigPath; value?: unknown }

export class ConfigChangedError extends Error {
  constructor() { super("Configuration changed while editing."); }
}

interface JsonNode {
  start: number;
  end: number;
  value: unknown;
  entries?: Array<{ key: string | number; start: number; node: JsonNode; comma?: number }>;
}

function jsonTree(text: string): JsonNode {
  const tokens = [...text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|\s+|[{}\[\]:,]|[^\s{}\[\]:,"/]+|./gu)]
    .filter(([token]) => !/^(?:\s|\/\/|\/\*)/.test(token));
  let index = 0;
  const read = (): JsonNode => {
    const token = tokens[index++];
    if (!token) throw new SyntaxError("Incomplete JSONC value.");
    const start = token.index!;
    const opener = token[0];
    if (opener !== "{" && opener !== "[") {
      return { start, end: start + opener.length, value: JSON.parse(opener) };
    }
    const object = opener === "{", closer = object ? "}" : "]";
    const entries: NonNullable<JsonNode["entries"]> = [];
    const keys = new Set<string>();
    while (tokens[index]?.[0] !== closer) {
      const entryStart = tokens[index]?.index;
      if (entryStart === undefined) throw new SyntaxError("Incomplete JSONC container.");
      let key: string | number = entries.length;
      if (object) {
        const candidate: unknown = JSON.parse(tokens[index++][0]);
        if (typeof candidate !== "string" || keys.has(candidate) || tokens[index++]?.[0] !== ":")
          throw new SyntaxError("Invalid or duplicate JSONC property.");
        keys.add(candidate);
        key = candidate;
      }
      const node = read();
      const comma = tokens[index]?.[0] === "," ? tokens[index++].index : undefined;
      entries.push({ key, start: entryStart, node, comma });
      if (comma === undefined) break;
    }
    const close = tokens[index++];
    if (close?.[0] !== closer) throw new SyntaxError("Invalid JSONC container.");
    return { start, end: close.index! + 1, entries,
      value: object ? Object.fromEntries(entries.map(entry => [entry.key, entry.node.value])) : entries.map(entry => entry.node.value) };
  };
  const root = read();
  if (index !== tokens.length) throw new SyntaxError("Invalid trailing JSONC content.");
  return root;
}

export function parseJsonc(text: string): unknown {
  return jsonTree(text.replace(/^\uFEFF/, "")).value;
}

function jsonEdit(text: string, { path, value }: ConfigEdit) {
  const tree = jsonTree(text);
  const parent = path.slice(0, -1).reduce<JsonNode | undefined>(
    (node, key) => node?.entries?.find(entry => entry.key === key)?.node, tree,
  );
  const key = path.at(-1), entries = parent?.entries;
  if (!parent || !entries || (Array.isArray(parent.value) ? typeof key !== "number" : typeof key !== "string"))
    throw new Error("Invalid JSONC edit path.");
  const index = entries.findIndex(entry => entry.key === key);
  const entry = entries[index];
  const replace = (start: number, end: number, fragment = "") => text.slice(0, start) + fragment + text.slice(end);
  if (value === undefined) {
    if (!entry) return text;
    if (entry.comma !== undefined) {
      const withoutEntry = replace(entry.start, entry.node.end);
      const comma = entry.comma - (entry.node.end - entry.start);
      return withoutEntry.slice(0, comma) + withoutEntry.slice(comma + 1);
    }
    const prior = entries[index - 1]?.comma;
    const withoutEntry = replace(entry.start, entry.node.end);
    return prior === undefined ? withoutEntry : withoutEntry.slice(0, prior) + withoutEntry.slice(prior + 1);
  }
  const indent = (at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1))![0];
  const parentIndent = indent(parent.start);
  const indentStep = entries.length && indent(entries[0].start).length > parentIndent.length
    ? indent(entries[0].start).slice(parentIndent.length) : "  ";
  const childIndent = entry ? indent(entry.start) : parentIndent + indentStep;
  const encoded = JSON.stringify(value, null, indentStep);
  if (encoded === undefined) throw new Error("Configuration value is not JSON serializable.");
  const fragment = encoded.replaceAll("\n", "\n" + childIndent);
  if (entry) return isDeepStrictEqual(entry.node.value, value) ? text : replace(entry.node.start, entry.node.end, fragment);
  if (typeof key === "number" && key !== entries.length) throw new Error("JSONC array edits must append at its current length.");
  const property = typeof key === "string" ? JSON.stringify(key) + ": " : "";
  const last = entries.at(-1);
  if (last) return replace(last.node.end, last.node.end, ",\n" + childIndent + property + fragment);
  const close = parent.end - 1;
  return replace(parent.start + 1, parent.start + 1, "\n" + childIndent + property + fragment +
    (close === parent.start + 1 ? "\n" + parentIndent : ""));
}

function yamlEdit(text: string, { path, value }: ConfigEdit) {
  const document = parseDocument(text);
  if (document.errors.length || !path.length) throw new SyntaxError("Invalid YAML configuration or path.");
  const existing = document.getIn(path);
  const before = document.hasIn(path) ? document.toJS() as unknown : undefined;
  const previous = path.reduce<unknown>((parent, key) => parent !== null && typeof parent === "object"
    && Object.hasOwn(parent, key) ? (parent as Record<string | number, unknown>)[key] : undefined, before);
  if (isDeepStrictEqual(previous, value)) return text;
  if (value === undefined) document.deleteIn(path);
  else if (existing !== undefined && document.getIn(path, true) && typeof existing !== "object" && typeof value !== "object") {
    document.setIn(path, value);
  } else {
    const node = document.getIn(path, true);
    const replacement = document.createNode(value);
    if (isNode(node) && isNode(replacement)) {
      replacement.comment = node.comment;
      replacement.commentBefore = node.commentBefore;
    }
    document.setIn(path, replacement);
  }
  return document.toString();
}

const tomlKeys = /^(?:[A-Za-z0-9_-]+|"[^"\\]*"|'[^']*')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[^"\\]*"|'[^']*'))*$/;
const keyParts = (key: string) => [...key.matchAll(/"[^"]*"|'[^']*'|[A-Za-z0-9_-]+/g)]
  .map(([part]) => /^['"]/.test(part) ? part.slice(1, -1) : part);
const tomlValue = /^(?:"(?:\\.|[^"\\])*"|'[^']*'|[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false)$/;

function tomlValueEnd(lines: string[], start: number, offset: number) {
  let bracket = 0, quote = "", triple = false;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    for (let column = index === start ? offset : 0; column < line.length; column++) {
      const char = line[column];
      if (quote) {
        if (char === "\\" && quote === '"') { column++; continue; }
        if (char === quote && (!triple || line.slice(column, column + 3) === quote.repeat(3))) {
          if (triple) column += 2;
          quote = "";
          triple = false;
        }
        continue;
      }
      if (char === "#") break;
      if (char === '"' || char === "'") {
        quote = char;
        triple = line.slice(column, column + 3) === char.repeat(3);
        if (triple) column += 2;
      } else if (char === "[" || char === "{") bracket++;
      else if (char === "]" || char === "}") bracket--;
      if (bracket < 0) throw new SyntaxError("Invalid TOML value.");
    }
    if (!quote && bracket === 0) return index;
    if (quote && !triple) throw new SyntaxError("Incomplete TOML string.");
  }
  throw new SyntaxError("Incomplete TOML value.");
}

function tomlEdit(text: string, { path, value }: ConfigEdit) {
  if (!path.length || path.some(part => typeof part !== "string" || !/^[A-Za-z0-9_-]+$/.test(part)))
    throw new Error("Invalid TOML edit path.");
  const lines = text.split("\n");
  let table: string[] = [], insertion = -1, target = -1, before: unknown;
  let matched: RegExpExecArray | null = null, arrayTable = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*(?:#|$)/.test(line)) continue;
    const header = /^\s*(\[\[|\[)([^\[\]]+)(\]\]|\])\s*(?:#.*)?$/.exec(line);
    if (header && header[1].length === header[3].length && tomlKeys.test(header[2].trim())) {
      table = keyParts(header[2]);
      arrayTable = header[1] === "[[";
      if (arrayTable && table.every((key, depth) => key === path[depth])) throw new Error("TOML array tables require a unique edit target.");
    } else {
      const head = /^(\s*[^=]+?)\s*=/.exec(line);
      if (!head || !tomlKeys.test(head[1].trim())) throw new SyntaxError("Invalid TOML key.");
      const end = tomlValueEnd(lines, index, head[0].length);
      const assignment = /^(\s*.*?)\s*=(\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^#]*?)(\s*)(#.*)?$/.exec(line);
      const absolute = [...table, ...keyParts(head[1])];
      if (isDeepStrictEqual(absolute, path)) {
        if (target >= 0) throw new SyntaxError("Duplicate TOML key.");
        if (end !== index || !assignment || !tomlValue.test(assignment[3]))
          throw new Error("TOML target must be a single-line scalar.");
        target = index;
        matched = assignment;
        before = assignment[3].startsWith("'") ? assignment[3].slice(1, -1) : JSON.parse(assignment[3].replace(/^\+/, ""));
      }
      index = end;
    }
    if (!arrayTable && isDeepStrictEqual(table, path.slice(0, -1))) insertion = index + 1;
  }
  if (isDeepStrictEqual(before, value)) return text;
  if (value === undefined) {
    if (target >= 0) lines.splice(target, 1);
    return lines.join("\n");
  }
  if (!(typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))))
    throw new Error("Unsupported TOML value.");
  const encoded = JSON.stringify(value);
  if (target >= 0 && matched) {
    const offset = matched[0].indexOf("=") + 1 + matched[2].length;
    lines[target] = lines[target].slice(0, offset) + encoded + matched[4] + (matched[5] ?? "");
  } else {
    const assignment = String(path.at(-1)) + " = " + encoded;
    if (insertion >= 0 || path.length === 1) lines.splice(Math.max(0, insertion), 0, assignment);
    else return text.replace(/\n?$/, "\n") + "[" + path.slice(0, -1).join(".") + "]\n" + assignment + "\n";
  }
  return lines.join("\n");
}

function editOnce(source: string, format: Format, edit: ConfigEdit) {
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const crlf = source.includes("\r\n");
  const input = source.slice(bom.length).replaceAll("\r\n", "\n");
  const result = { jsonc: jsonEdit, yaml: yamlEdit, toml: tomlEdit }[format](input, edit);
  return result === input ? source : bom + (crlf ? result.replaceAll("\n", "\r\n") : result);
}

export function editConfig(source: string, format: Format, edits: readonly ConfigEdit[]) {
  let text = source;
  for (const edit of edits) text = editOnce(text, format, edit);
  return { text };
}

export interface ConfigFileSnapshot {
  path: string;
  target: string;
  text?: string;
  info?: Stats;
}

const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const sameFile = (a?: Stats, b?: Stats) => a?.dev === b?.dev && a?.ino === b?.ino
  && a?.ctimeMs === b?.ctimeMs && a?.mtimeMs === b?.mtimeMs && a?.size === b?.size;

export function isOwnedByCurrentUser(info: Stats) {
  return process.getuid === undefined || info.uid === process.getuid();
}

export async function readConfigFile(file: string, { followSymlinks = true } = {}): Promise<ConfigFileSnapshot> {
  const path = resolve(file), link = await lstat(path).catch(absent);
  const target = link?.isSymbolicLink() && followSymlinks ? await realpath(path) : path;
  const info = target === path ? link : await lstat(target);
  if (!info) return { path, target };
  if (!info.isFile() || !isOwnedByCurrentUser(info)) throw new Error("Expected an owned regular configuration file.");
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(info, await handle.stat())) throw new ConfigChangedError();
    const bytes = await handle.readFile();
    if (!sameFile(info, await handle.stat())) throw new ConfigChangedError();
    return { path, target, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), info };
  } finally {
    await handle.close();
  }
}

export async function writeConfigFile(snapshot: ConfigFileSnapshot, text: string, { mode }: { mode?: number } = {}) {
  const { path, target, info } = snapshot;
  if (info && info.nlink !== 1) throw new Error("A hard-linked file cannot be updated atomically.");
  const parent = dirname(target);
  const permissions = mode ?? (info ? info.mode & 0o777 : 0o600);
  const checkCurrent = async () => {
    const current = await readConfigFile(path, { followSymlinks: path !== target });
    if (current.target !== target || !sameFile(info, current.info) || current.text !== snapshot.text) throw new ConfigChangedError();
  };
  if (snapshot.text === text && info && (info.mode & 0o777) === permissions) return checkCurrent();
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temp = join(parent, ".hikoo-config-" + randomUUID() + ".tmp");
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.chmod(permissions);
      await file.sync();
    } finally { await file.close(); }
    await checkCurrent();
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}
