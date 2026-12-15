/**
 * Publication hygiene gate: flags machine-derived identities and references to private documents
 * in the files a repository would publish.
 *
 * Only generic patterns live here. Real names, account names, host names and disk names that must
 * never ship cannot be listed in a public script without publishing them, so they come from a
 * private deny list instead:
 *   HIKOO_PUBLISH_DENYLIST       terms separated by newlines or commas
 *   HIKOO_PUBLISH_DENYLIST_FILE  path to a file with one term per line ("#" starts a comment)
 * Matching is case-insensitive. Terms need three characters, or two when they contain non-ASCII
 * letters, as Chinese names often do; shorter ones are dropped. Reports name the term by its
 * position, never by its text.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";

const PATTERNS = [
  ["machine-derived email", /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.local\b/g],
  ["personal GitHub noreply email", /\b\d{3,}\+[\w-]+@users\.noreply\.github\.com\b/g],
  ["QQ-number email", /\b\d{5,}@qq\.com\b/gi],
  ["reference to a private review document", /\bdocs\/\d{3}re(?![-\w])|\bdocs\/\d{3}\s*§/g],
];

const TEXT_EXTENSIONS = new Set([
  "", ".cjs", ".css", ".cts", ".html", ".js", ".json", ".jsx", ".md", ".mjs", ".mts", ".plist",
  ".sh", ".svg", ".swift", ".toml", ".ts", ".tsx", ".txt", ".yaml", ".yml",
]);
const SKIP_DIRS = new Set([".git", "coverage", "dist", "node_modules", "out"]);
const SKIP_FILES = new Set(["package-lock.json", "pnpm-lock.yaml"]);
const MAX_BYTES = 2_000_000;

export function readDenylist(env = process.env) {
  const terms = (env.HIKOO_PUBLISH_DENYLIST ?? "").split(/[\n,]/);
  const file = env.HIKOO_PUBLISH_DENYLIST_FILE;
  if (file) {
    if (!existsSync(file)) throw new Error(`HIKOO_PUBLISH_DENYLIST_FILE not found: ${file}`);
    terms.push(...readFileSync(file, "utf8").split("\n").filter((line) => !line.trimStart().startsWith("#")));
  }
  return [...new Set(terms.map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= (/[^\x00-\x7f]/.test(term) ? 2 : 3)))];
}

export function scanText(text, denylist = []) {
  const findings = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const [label, pattern] of PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(line)) findings.push({ line: index + 1, label });
    }
    const lower = line.toLowerCase();
    denylist.forEach((term, position) => {
      if (lower.includes(term)) findings.push({ line: index + 1, label: `deny-list term #${position + 1}` });
    });
  }
  return findings;
}

function trackedFiles(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/** Tracked files relative to root, or every file outside build and dependency directories. */
export async function repositoryFiles(root) {
  return trackedFiles(root) ?? (await walk(root));
}

async function walk(root, dir = root, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(root, join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(relative(root, join(dir, entry.name)));
    }
  }
  return out;
}

export async function checkPublicationHygiene(root, env = process.env) {
  const denylist = readDenylist(env);
  const files = await repositoryFiles(root);
  const errors = [];
  for (const rel of files) {
    const name = rel.split(/[\\/]/).pop();
    if (SKIP_FILES.has(name) || !TEXT_EXTENSIONS.has(extname(name))) continue;
    if (rel.split(/[\\/]/).some((part) => SKIP_DIRS.has(part))) continue;
    const buffer = await readFile(join(root, rel)).catch(() => null);
    if (!buffer || buffer.length > MAX_BYTES || buffer.includes(0)) continue;
    for (const finding of scanText(buffer.toString("utf8"), denylist)) {
      errors.push(`[PUBLISH] ${rel.replace(/\\/g, "/")}:${finding.line}: ${finding.label}`);
    }
  }
  return errors;
}
