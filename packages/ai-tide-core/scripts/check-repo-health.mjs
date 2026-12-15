#!/usr/bin/env node
/**
 * Lightweight repository health gate:
 * 1. Runtime value-import cycle detection (ignores type-only imports/exports).
 * 2. vortex-of-ai L0-L4 package DAG enforcement and license tiers (Apache-2.0 packages depend only on
 *    Apache-2.0 packages).
 * 3. plugin.json version, manifest drift and official adapter metadata checks.
 * 4. Freeze gates: repainting infinite animations, ungated capturePage, inert held across await,
 *    stale views.show and missing renderer crash/hang handling (see freeze-gates.mjs).
 * 5. vortex.ref names a commit of the sibling vortex-of-ai checkout.
 * 6. Publication hygiene: machine-derived identities, private document references and the private
 *    deny list (see publication-hygiene.mjs).
 * 7. Error registry: every thrown detail code is registered in the core or plugin registry.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { checkErrorRegistry } from "./error-codes.mjs";
import { checkFreezeGates } from "./freeze-gates.mjs";
import { loadTypeScript, resolvePluginManifest } from "./manifest-methods.mjs";
import { checkPublicationHygiene } from "./publication-hygiene.mjs";

const root = process.cwd();
const ts = loadTypeScript(root);

const VORTEX_DAG = {
  "@hikoo-core/ai-law-contracts": [],
  "@hikoo-core/ai-scroll-spec": ["@hikoo-core/ai-law-contracts"],
  "@hikoo-core/ai-tide-core": ["@hikoo-core/ai-law-contracts"],
  "@hikoo-core/ai-chase-runtime": ["@hikoo-core/ai-law-contracts"],
  "@hikoo-core/ai-weaver-ui": ["@hikoo-core/ai-law-contracts"],
  "@hikoo-core/ai-throne-runtime": [
    "@hikoo-core/ai-law-contracts",
    "@hikoo-core/ai-scroll-spec",
    "@hikoo-core/ai-tide-core",
    "@hikoo-core/ai-chase-runtime",
  ],
  "@hikoo-core/ai-sky-shell": [
    "@hikoo-core/ai-law-contracts",
    "@hikoo-core/ai-scroll-spec",
    "@hikoo-core/ai-tide-core",
    "@hikoo-core/ai-weaver-ui",
    "@hikoo-core/ai-throne-runtime",
  ],
};

const APACHE_PACKAGES = new Set([
  "@hikoo-core/ai-law-contracts",
  "@hikoo-core/ai-scroll-spec",
  "@hikoo-core/ai-tide-core",
  "@hikoo-core/ai-weaver-ui",
]);

const SKIP_DIRS = new Set(["node_modules", "dist", "ui", "ui-src", "ai-weaver-ui", "gallery", ".git", "out", "coverage"]);
const errors = [];

async function collectBackendTs(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((e) =>
    e.code === "ENOENT" ? [] : Promise.reject(e),
  );
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectBackendTs(full, out);
    } else if (/\.(ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function isTestOrHelper(relPath) {
  return /\.test\.[cm]?ts$/.test(relPath) || /(^|\/)(test|testing)\//.test(relPath);
}

function valueRelativeImports(file, content) {
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false);
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith(".")) continue;
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specs.push(spec);
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith(".")) continue;
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specs.push(spec);
    }
  }
  return specs;
}

function resolveTsTarget(fromFile, spec, fileSet) {
  const mapped = spec.replace(/\.js$/, ".ts").replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts");
  const base = resolve(dirname(fromFile), mapped);
  for (const cand of [base, `${base}.ts`, `${base}.mts`, `${base}.cts`, join(base, "index.ts")]) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

// 1. Detect cycles among production backend modules.
const allBackend = await collectBackendTs(root);
const prodFiles = [];
for (const file of allBackend) {
  const rel = relative(root, file).replace(/\\/g, "/");
  if (!isTestOrHelper(rel)) prodFiles.push({ file, content: await readFile(file, "utf8") });
}

const prodSet = new Set(prodFiles.map((f) => f.file));
const adj = new Map();
for (const { file, content } of prodFiles) {
  const targets = valueRelativeImports(file, content)
    .map((spec) => resolveTsTarget(file, spec, prodSet))
    .filter(Boolean);
  adj.set(file, [...new Set(targets)]);
}

const color = new Map();
const stack = [];
const seenCycles = new Set();
function dfs(u) {
  color.set(u, 1);
  stack.push(u);
  for (const v of adj.get(u) ?? []) {
    if (color.get(v) === 1) {
      const chain = stack
        .slice(stack.indexOf(v))
        .concat(v)
        .map((f) => relative(root, f).replace(/\\/g, "/"))
        .join(" -> ");
      if (!seenCycles.has(chain)) {
        seenCycles.add(chain);
        errors.push(`[CYCLE] runtime value cycle: ${chain}`);
      }
    } else if (!color.get(v)) {
      dfs(v);
    }
  }
  stack.pop();
  color.set(u, 2);
}
for (const { file } of prodFiles) if (!color.get(file)) dfs(file);

// 2. vortex-of-ai L0-L4 package DAG check
if (existsSync(join(root, "packages/ai-law-contracts/package.json"))) {
  const pkgDirs = (await readdir(join(root, "packages"), { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  for (const dirName of pkgDirs) {
    const pkgPath = join(root, "packages", dirName, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
    const allowed = VORTEX_DAG[pkg.name];
    if (!allowed) {
      errors.push(`[DAG] undeclared vortex package "${pkg.name}" in packages/${dirName}`);
      continue;
    }
    const allowedSet = new Set(allowed);
    const license = APACHE_PACKAGES.has(pkg.name) ? "Apache-2.0" : "AGPL-3.0-only";
    if (pkg.license !== license) errors.push(`[LICENSE] ${pkg.name} must declare "license": "${license}"`);
    const isHikooScoped = (dep) => /^@hikoo-(?:core|plugins|ext)\//.test(dep);
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (isHikooScoped(dep) && !allowedSet.has(dep)) {
        errors.push(`[DAG] ${pkg.name} must not depend on ${dep}`);
      } else if (APACHE_PACKAGES.has(pkg.name) && !APACHE_PACKAGES.has(dep) && isHikooScoped(dep)) {
        errors.push(`[LICENSE] Apache-2.0 package ${pkg.name} must not depend on ${dep}`);
      }
    }
  }
}

// 3. plugin.json version & dist/contract.js manifest drift check
async function expectsPluginManifest(dir) {
  if (existsSync(join(dir, "plugin.json"))) return true;
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  return (Array.isArray(pkg.files) && pkg.files.includes("plugin.json")) || Boolean(pkg.hikooPack);
}

const officialMarket = existsSync(join(root, "plugins/channels"))
  || existsSync(join(root, "plugins/harness-adapters"));
const pluginRoots = [];
const adapterTargets = new Set();
if (await expectsPluginManifest(root)) pluginRoots.push(root);
for (const group of ["channels", "harness-adapters", "plugins/channels", "plugins/harness-adapters", "plugins/system"]) {
  const groupDir = join(root, group);
  if (!existsSync(groupDir)) continue;
  for (const entry of await readdir(groupDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(groupDir, entry.name);
    if (await expectsPluginManifest(candidate)) pluginRoots.push(candidate);
  }
}

for (const pRoot of pluginRoots) {
  const relRoot = relative(root, pRoot) || ".";
  const manifestPath = join(pRoot, "plugin.json");
  if (!existsSync(manifestPath)) {
    errors.push(`[MANIFEST-MISSING] ${relRoot}: declared plugin is missing plugin.json`);
    continue;
  }
  const pkg = JSON.parse(await readFile(join(pRoot, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (pkg.version !== manifest.version) {
    errors.push(`[MANIFEST-VERSION] ${relRoot}: package.json (${pkg.version}) !== plugin.json (${manifest.version})`);
  }
  const contractJs = join(pRoot, "dist/contract.js");
  if (existsSync(join(pRoot, "src/contract.ts")) && !existsSync(contractJs)) {
    errors.push(`[MANIFEST-CONTRACT-MISSING] ${relRoot}: src/contract.ts exists but dist/contract.js is missing`);
  } else if (existsSync(contractJs)) {
    const expected = await resolvePluginManifest(pRoot, ts);
    if (expected && !isDeepStrictEqual(expected, manifest)) {
      errors.push(`[MANIFEST-DRIFT] ${relRoot}: plugin.json differs from the resolved PLUGIN_MANIFEST`);
    }
  }
  const adapterJs = join(pRoot, "dist/index.js");
  if (manifest.kind === "harness-adapter" && (officialMarket || manifest.adapterInfo !== undefined)) {
    try {
      const { adapterInfoForPlatform, validateAdapterInfo } = await import("@hikoo-core/ai-law-contracts");
      const manifestInfo = validateAdapterInfo(manifest.adapterInfo);
      if (officialMarket) {
        if (!manifestInfo.installGuide) throw new Error("Official Harness adapter must declare installGuide");
        if (adapterTargets.has(manifestInfo.targetId)) throw new Error(`Duplicate Harness target ${manifestInfo.targetId}`);
        adapterTargets.add(manifestInfo.targetId);
      }
      const module = existsSync(adapterJs) ? await import(pathToFileURL(adapterJs).href) : {};
      const factories = Object.entries(module).filter(([name, value]) => /^create.+Adapter$/.test(name) && typeof value === "function");
      if (factories.length !== 1) {
        if (officialMarket) throw new Error("Expected one create*Adapter factory");
        continue;
      }
      const { installGuide: _factoryGuide, ...expected } = validateAdapterInfo(factories[0][1]());
      const { installGuide: _manifestGuide, ...declared } = adapterInfoForPlatform(manifestInfo, process.platform);
      const platforms = manifest.adapterInfo.capabilities.openDesktopPlatforms;
      const desktop = adapterInfoForPlatform(manifest.adapterInfo, "darwin").capabilities;
      if (!isDeepStrictEqual(declared, expected) ||
          !isDeepStrictEqual(platforms, expected.capabilities.openDesktopPlatforms) ||
          (platforms?.includes("darwin") && (desktop.openDesktop !== true || !desktop.recoveryActions?.includes("reopen-desktop"))))
        throw new Error("plugin.json adapterInfo differs from the adapter factory");
    } catch (error) {
      errors.push(`[MANIFEST-ADAPTER-INFO-DRIFT] ${relRoot}: ${error.message}`);
    }
  }
}

// 4. Freeze & architecture boundary gates
errors.push(...(await checkFreezeGates(root)));

// 5. vortex.ref integrity gate (when sibling vortex-of-ai git repo exists)
const vortexRefPath = join(root, "vortex.ref");
const siblingVortex = join(root, "..", "vortex-of-ai");
if (existsSync(vortexRefPath) && existsSync(join(siblingVortex, ".git"))) {
  const pinnedRef = (await readFile(vortexRefPath, "utf8")).trim();
  if (!/^[0-9a-f]{40}$/i.test(pinnedRef)) {
    errors.push(`[BOUNDARY-REF] vortex.ref must contain a 40-char commit SHA, got "${pinnedRef}"`);
  } else {
    try {
      const objType = execFileSync("git", ["-C", siblingVortex, "cat-file", "-t", pinnedRef], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (objType !== "commit") {
        errors.push(`[BOUNDARY-REF] vortex.ref (${pinnedRef}) resolved to "${objType}", expected commit`);
      }
    } catch {
      errors.push(`[BOUNDARY-REF] vortex.ref (${pinnedRef}) does not exist in sibling vortex-of-ai repository`);
    }
  }
}

// 6. Publication hygiene
errors.push(...(await checkPublicationHygiene(root)));

// 7. Error registry
errors.push(...(await checkErrorRegistry(root, ts)));

if (errors.length > 0) {
  console.error("Repo health check FAILED:\n" + errors.join("\n"));
  process.exit(1);
}

console.log(`Repo health check passed (cycles=0, plugins=${pluginRoots.length}).`);
