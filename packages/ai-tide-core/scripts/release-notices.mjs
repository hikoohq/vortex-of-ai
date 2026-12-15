/**
 * License notices for release artifacts: the component's own LICENSE and NOTICE, plus the license
 * of every third-party package shipped inside it. Used by pack-release.mjs for plugin archives and
 * by the desktop packager for the app bundle.
 */
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, parse, sep } from "node:path";

const LICENSE_FILE = /^(licen[cs]e|copying)([-.][\w.-]*)?$/i;
const NOTICE_FILE = /^notice(\.(md|txt))?$/i;

/** The nearest LICENSE and NOTICE at or above `dir`, stopping at the repository root. */
export async function ownLegalFiles(dir) {
  const found = {};
  for (let current = dir; ; current = dirname(current)) {
    const names = (await readdir(current).catch(() => [])).sort();
    const license = names.find((name) => LICENSE_FILE.test(name));
    const notice = names.find((name) => NOTICE_FILE.test(name));
    if (license && !found.license) found.license = join(current, license);
    if (notice && !found.notice) found.notice = join(current, notice);
    if (found.license || names.includes(".git") || current === parse(current).root) return found;
  }
}

function packageName(pkg) {
  return typeof pkg?.name === "string" ? pkg.name.trim() : "";
}

async function packageRoot(file) {
  let fallback;
  for (let dir = dirname(file); dir !== parse(dir).root && basename(dir) !== "node_modules"; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    if (packageName(JSON.parse(await readFile(manifest, "utf8")))) return dir;
    fallback = dir;
  }
  return fallback;
}

async function describe(dir) {
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const names = (await readdir(dir)).sort();
  const texts = [];
  for (const pattern of [LICENSE_FILE, NOTICE_FILE]) {
    const name = names.find((entry) => pattern.test(entry));
    if (name) texts.push((await readFile(join(dir, name), "utf8")).trim());
  }
  // Workspace packages without their own license file inherit the repository license.
  if (!texts.length && !dir.includes(`${sep}node_modules${sep}`)) {
    for (const file of Object.values(await ownLegalFiles(dir))) texts.push((await readFile(file, "utf8")).trim());
  }
  const declared = typeof pkg.license === "string" ? pkg.license
    : pkg.license?.type ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((entry) => entry.type ?? entry).join(" OR ") : undefined);
  return { name: packageName(pkg) || basename(dir), version: pkg.version ?? "", license: declared ?? "UNDECLARED", text: texts.join("\n\n") };
}

async function describeAll(roots) {
  const byId = new Map();
  for (const root of roots) {
    const entry = await describe(root);
    byId.set(`${entry.name}@${entry.version}`, entry);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Packages that own the given bundled input files, other than the component at `ownRoot`. */
export async function packageNoticesForFiles(files, ownRoot) {
  const roots = new Set();
  for (const file of files) {
    const root = await packageRoot(file);
    if (root && root !== ownRoot) roots.add(root);
  }
  return describeAll(roots);
}

/** Every package installed under a node_modules tree, including pnpm symlinks and virtual store entries. */
export async function packageNoticesForTree(nodeModules) {
  const roots = new Set();
  const seenDirs = new Set();
  async function visit(dir) {
    const realDir = await realpath(dir).catch(() => null);
    if (!realDir || seenDirs.has(realDir)) return;
    seenDirs.add(realDir);
    for (const entry of await readdir(realDir, { withFileTypes: true }).catch(() => [])) {
      const full = join(realDir, entry.name);
      if (entry.name === ".pnpm") {
        for (const storeEntry of await readdir(full, { withFileTypes: true }).catch(() => [])) {
          if (storeEntry.isDirectory() && storeEntry.name !== "node_modules") {
            await visit(join(full, storeEntry.name, "node_modules"));
          }
        }
        continue;
      }
      if (entry.name.startsWith(".")) continue;
      const resolved = entry.isSymbolicLink() ? await realpath(full).catch(() => null) : full;
      if (!resolved) continue;
      const isDir = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(resolved).catch(() => null))?.isDirectory());
      if (!isDir) continue;
      if (entry.name.startsWith("@")) {
        await visit(resolved);
        continue;
      }
      if (existsSync(join(resolved, "package.json"))) roots.add(resolved);
      await visit(join(resolved, "node_modules"));
    }
  }
  await visit(nodeModules);
  return describeAll(roots);
}

export function formatNotices(title, packages) {
  const out = [title, ""];
  for (const entry of packages) {
    out.push("=".repeat(72), `${entry.name} ${entry.version} (${entry.license})`, "",
      entry.text || "This package ships no license file; its declared license is shown above.", "");
  }
  return out.join("\n");
}
