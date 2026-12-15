import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, relative } from "node:path";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const ts = require("typescript");
const uiDir = join(root, "ui", "src");
const uiEntry = join(uiDir, "main.tsx");
const tideCore = "@hikoo-core/ai-tide-core";
const weaverStyles = "@hikoo-core/ai-weaver-ui/styles/";
const systemShared = "@hikoo-plugins/system-shared";
const quotaComponents = new Set([
  "QuotaInlineBadge", "QuotaMetricGrid", "QuotaPoolMatrix", "HarnessAccountsPanel", "IdentityWorkbench",
]);

const runtimePackages = new Set([
  "@hikoo-core/ai-law-contracts",
  tideCore,
  "@hikoo-core/ai-weaver-ui",
  "@hikoo-core/ai-scroll-spec",
]);
const uiPackages = new Set([...runtimePackages, "react", "react-dom"]);
const extraDeps = new Set();
const fileExtraDeps = new Map();
const nativeOnly = process.argv[2] === "--no-native-select";
const argv = nativeOnly ? [] : process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const spec = arg === "--allow-dep" ? argv[++i] : arg.startsWith("--allow-dep=") ? arg.slice(12) : undefined;
  if (spec === undefined) {
    console.error(`Unknown argument: ${arg}`);
    process.exit(1);
  }
  const at = spec.lastIndexOf("@");
  const dep = at > 0 ? spec.slice(0, at) : "";
  const relFile = at > 0 ? spec.slice(at + 1).replace(/\\/g, "/").replace(/^\.\//, "") : "";
  if (!dep || !relFile) {
    console.error(`Invalid --allow-dep value "${spec}". Expected <pkg>@<relFile>.`);
    process.exit(1);
  }
  extraDeps.add(dep);
  const allowedForFile = fileExtraDeps.get(relFile) ?? new Set();
  allowedForFile.add(dep);
  fileExtraDeps.set(relFile, allowedForFile);
}
const errors = [];

async function collectFiles(dir, extensions, optional = false) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(path, extensions));
    } else if (extensions.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

function packageRoot(specifier) {
  const parts = specifier.split("/");
  return parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

function referencesShellBridge(node) {
  if (ts.isIdentifier(node) && node.text === "__vortexShell") return true;
  const key = ts.isElementAccessExpression(node) ? node.argumentExpression
    : ts.isBindingElement(node) ? node.propertyName : undefined;
  if (key && ts.isStringLiteralLike(key) && key.text === "__vortexShell") return true;
  return ts.forEachChild(node, referencesShellBridge);
}

function checkNativeSelect(source, rel) {
  ts.forEachChild(source, function visit(node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) &&
        (node.tagName.text === "select" || node.tagName.text === "datalist")) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      errors.push("[NATIVE CONTROL] " + rel + ":" + (line + 1) + " uses <" + node.tagName.text + ">.");
    }
    ts.forEachChild(node, visit);
  });
}

async function checkImports(files, allowed, layer, blockedSubpaths) {
  let quotaUsage;
  for (const file of files) {
    const content = await readFile(file, "utf8");
    const rel = relative(root, file).replace(/\\/g, "/");
    const allowedForFile = layer === "backend" ? fileExtraDeps.get(rel) : undefined;
    function checkSpecifier(specifier) {
      if (!specifier || specifier.startsWith(".") || specifier.startsWith("node:")) return;
      const dep = packageRoot(specifier);
      if (!allowed.has(dep) && !allowedForFile?.has(dep)) {
        errors.push(`[IMPORT] ${rel}: disallowed ${layer} dependency "${specifier}"`);
      }
      if (dep === tideCore && blockedSubpaths.includes(specifier.split("/")[2])) {
        errors.push(`[SUBPATH] ${rel}: package audience cannot import "${specifier}"`);
      }
      if (layer === "UI" && dep === systemShared && specifier !== `${systemShared}/browser`) {
        errors.push(`[SUBPATH] ${rel}: UI must import "${systemShared}/browser" instead of "${specifier}"`);
      }
    }
    for (const { fileName } of ts.preProcessFile(content, true, true).importedFiles) checkSpecifier(fileName);
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest);
    const unwrap = node => ts.skipOuterExpressions(node, ts.OuterExpressionKinds.All);
    const quotaUI = layer === "UI" && (extname(file) === ".ts" || extname(file) === ".tsx");
    ts.forEachChild(source, function visit(node) {
      if (quotaUI && !quotaUsage && ts.isIdentifier(node) && quotaComponents.has(node.text)) quotaUsage = rel;
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = unwrap(node.expression), argument = unwrap(node.arguments[0]);
        const receiver = ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && unwrap(callee.expression);
        if (receiver && ts.isMetaProperty(receiver) && receiver.keywordToken === ts.SyntaxKind.ImportKeyword &&
            receiver.name.text === "meta" && ts.isStringLiteralLike(argument)) checkSpecifier(argument.text);
      }
      ts.forEachChild(node, visit);
    });
    checkNativeSelect(extname(file) === ".ts"
      ? ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
      : source, rel);
    if (layer === "UI" && file !== uiEntry && referencesShellBridge(source)) {
      errors.push(`[BRIDGE] ${rel}: business UI must not access __vortexShell directly`);
    }
  }
  return quotaUsage;
}

async function checkQuotaStyles(quotaUsage) {
  const file = join(uiDir, "styles.css");
  const css = await readFile(file, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const imports = new Set();
  // Match quoted and url() @imports, skipping comments and strings outside import rules.
  for (const [, , quoted, , url, bare] of css.replace(/\/\*[\s\S]*?\*\//g, " ").matchAll(
    /@import\b\s*(?:(["'])([^"']+)\1|url\(\s*(?:(["'])([^"']+)\3|([^'")\s]+))\s*\))|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gi,
  )) {
    const specifier = quoted ?? url ?? bare;
    if (specifier) imports.add(specifier);
  }
  const sharedStyles = ["harness-accounts.css", "identity-workbench.css"].some(name => imports.has(weaverStyles + name));
  if ((quotaUsage || sharedStyles) && !["quota-components.css", "all.css"].some(name => imports.has(weaverStyles + name))) {
    errors.push(`[QUOTA STYLE] ${quotaUsage ?? "ui/src/styles.css"} uses quota UI. Import "${weaverStyles}quota-components.css" or "${weaverStyles}all.css" in ui/src/styles.css.`);
  }
}

if (nativeOnly) {
  const dirs = process.argv.slice(3);
  for (const dir of dirs.length ? dirs : ["ui/src"]) {
    for (const file of await collectFiles(join(root, dir), new Set([".ts", ".tsx"]))) {
      const content = await readFile(file, "utf8");
      checkNativeSelect(ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), relative(root, file));
    }
  }
} else {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "null";
    throw error;
  }));
  const channel = pkg.name === "@hikoo-ext/channel-shared" ||
    manifest?.capabilities?.some(capability => capability.name === "channel.provider");
  const systemProtocolConsumer =
    Boolean(manifest?.capabilities?.some(capability => capability.name === "market" || capability.name === "evaluation")) &&
    pkg.dependencies?.[systemShared] === "workspace:*";
  const allowedBackendPackages = systemProtocolConsumer
    ? new Set([...runtimePackages, systemShared])
    : runtimePackages;
  const allowedUiPackages = systemProtocolConsumer
    ? new Set([...uiPackages, systemShared])
    : uiPackages;
  const blockedSubpaths = manifest?.kind === "harness-adapter" ? ["plugin", "market", "knowledge-jobs"]
    : channel ? ["adapter", "market", "knowledge-jobs"]
    : manifest ? ["adapter"] : [];
  for (const dependency of Object.keys(pkg.dependencies ?? {})) {
    if (!allowedBackendPackages.has(dependency) && !extraDeps.has(dependency)) {
      errors.push(`[DEPENDENCY] Disallowed runtime dependency "${dependency}"`);
    }
  }
  const backendFiles = await collectFiles(join(root, "src"), new Set([".ts", ".mts", ".cts"]));
  await checkImports(backendFiles, allowedBackendPackages, "backend", blockedSubpaths);
  const uiFiles = await collectFiles(uiDir, new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]), true);
  const quotaUsage = await checkImports(uiFiles, allowedUiPackages, "UI", blockedSubpaths);
  await checkQuotaStyles(quotaUsage);
}

if (errors.length > 0) {
  console.error("Boundary check FAILED:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(nativeOnly ? "Native control check passed." : "Dependency boundary check passed.");
