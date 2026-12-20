import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, relative, resolve } from "node:path";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const ts = require("typescript");
const uiDir = join(root, "ui", "src");
const sharedUi = "packages/ai-weaver-ui";
const shellUi = "packages/ai-sky-shell/desktop/ui-src";
const bridgeEntries = new Set([
  "ui/src/main.tsx", `${sharedUi}/src/theme.ts`, `${sharedUi}/src/react/bridge.tsx`,
  ...["main", "harness-main", "notification-center-main", "terminal-drawer-main"]
    .map(name => `${shellUi}/${name}.tsx`),
]);
const portalRoots = new Set([
  `${shellUi}/BookShellApp.tsx`,
  ...["popover", "surfaces", "controls"].map(name => `${sharedUi}/src/react/${name}.tsx`),
]);
const scriptExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const nativeSelectExtensions = new Set([".ts", ".tsx"]);
const pluginImportExtensions = {
  backend: new Set([".ts", ".mts", ".cts"]), UI: new Set([".ts", ".tsx", ".mts", ".js", ".mjs"]),
};
const testPath = /(?:^|\/)(?:test|__tests__)\/|\.(?:test|spec)\.[^.]+$/;
const nativeDialogs = new Set(["confirm", "alert", "prompt"]);
const errorNames = new Set(["err", "error"]);
const errorFormatters = new Set(["formatVortexError", "formatVortexErrorDetail"]);
const asciiLetters = /[a-z]/i;
const hanText = /\p{Script=Han}/u;
const draftHooks = new Set(["usePageDraftState", "useDefaultWorkspacesDirDraft"]);
const saveBarClass = /(?:^|\s)([\w-]+-save-?bar)(?=\s|$)/g;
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
const rules = {
  "NATIVE CONTROL": "G1", BRIDGE: "G1", "NATIVE DIALOG": "G2", "RAW PORTAL": "G3",
  "RAW ERROR": "G4", "CSS TOKEN": "G5", "CSS Z-INDEX": "G6", "USER-FACING EN": "G7", "SAVE BAR": "G8",
};
const counts = new Map();
let allowlist = {};

function report(label, file, line, message) {
  const rule = rules[label];
  const key = `${rule}:${file}`;
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  const maxCount = allowlist[rule]?.[file] ?? 0;
  if (count > maxCount) errors.push(`[${label}] ${file}:${line}: ${message}`);
}

async function collectFiles(dir, extensions, optional = false) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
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

function relativePath(file) {
  return relative(root, file).replace(/\\/g, "/");
}

function collect(node, accept) {
  const matches = [];
  function visit(child) {
    if (accept(child)) matches.push(child);
    ts.forEachChild(child, visit);
  }
  visit(node);
  return matches;
}

const unwrap = node => ts.skipOuterExpressions(node, ts.OuterExpressionKinds.All);
const jsxTag = node => ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
const memberAccess = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

function nameOf(node) {
  if (!node) return undefined;
  node = unwrap(node);
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const key = ts.isElementAccessExpression(node) ? node.argumentExpression
    : ts.isComputedPropertyName(node) ? node.expression : undefined;
  if (key && ts.isStringLiteralLike(unwrap(key))) return unwrap(key).text;
}

function checkNativeControl(node, issue) {
  if (jsxTag(node) && ts.isIdentifier(node.tagName) && ["select", "datalist"].includes(node.tagName.text)) {
    issue("NATIVE CONTROL", node, `uses <${node.tagName.text}>.`);
  }
}

function checkNativeSelect(source, issue) {
  for (const node of collect(source, jsxTag)) checkNativeControl(node, issue);
}

function localDeclarations(source) {
  let checker;
  return node => {
    if (!ts.isIdentifier(node)) return;
    if (!checker) {
      const options = { allowJs: true, noResolve: true, noLib: true, types: [] };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = file => file === source.fileName ? source : undefined;
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    }
    const symbol = checker.getSymbolAtLocation(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
}

function staticString(node, constant) {
  const value = resolveConstant(node, constant);
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function isBrowserGlobal(node, declarationOf) {
  return ts.isIdentifier(node) && (node.text === "window" || node.text === "globalThis") && !declarationOf(node);
}

function referencesShellBridge(node, originalName, declarationOf, constant) {
  if (ts.isIdentifier(node) && node.text === "__vortexShell") return true;
  const key = ts.isElementAccessExpression(node) ? unwrap(node.argumentExpression)
    : ts.isBindingElement(node) ? node.propertyName : undefined;
  if (!key) return false;
  if (nameOf(key) === "__vortexShell" || ts.isIdentifier(key) && originalName(key) === "VORTEX_BRIDGE_GLOBAL") return true;
  return ts.isElementAccessExpression(node) && ts.isIdentifier(key) &&
    isBrowserGlobal(unwrap(node.expression), declarationOf) && staticString(key, constant) === "__vortexShell";
}

function namedImports(source) {
  return source.statements.flatMap(statement => {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    return clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
      ? clause.namedBindings.elements.filter(specifier => !specifier.isTypeOnly) : [];
  });
}

function calledMember(callee, declarationOf, constant) {
  if (memberAccess(callee)) {
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : staticString(callee.argumentExpression, constant);
    return { name, receiver: unwrap(callee.expression) };
  }
  const element = declarationOf(callee);
  if (!element || !ts.isBindingElement(element) || element.dotDotDotToken || !ts.isObjectBindingPattern(element.parent)) return;
  const variable = element.parent.parent;
  if (!ts.isVariableDeclaration(variable) || !(variable.parent.flags & ts.NodeFlags.Const) || !variable.initializer) return;
  const property = element.propertyName ?? element.name;
  const name = ts.isComputedPropertyName(property) ? staticString(property.expression, constant) : nameOf(property);
  return { name, receiver: unwrap(variable.initializer) };
}

function nativeDialogName(callee, member, declarationOf) {
  if (member && nativeDialogs.has(member.name) && isBrowserGlobal(member.receiver, declarationOf)) return member.name;
  if (ts.isIdentifier(callee) && nativeDialogs.has(callee.text)) return callee.text;
}

function isReactDomNamespace(receiver, declarationOf) {
  const binding = declarationOf(receiver);
  if (!binding) return ts.isIdentifier(receiver) && receiver.text === "ReactDOM";
  const clause = ts.isNamespaceImport(binding) ? binding.parent : ts.isImportClause(binding) ? binding : undefined;
  return clause && !clause.isTypeOnly && nameOf(clause.parent.moduleSpecifier) === "react-dom";
}

function isRawError(node) {
  return memberAccess(node) && nameOf(node) === "message" && errorNames.has(nameOf(node.expression)) ||
    ts.isCallExpression(node) && nameOf(node.expression) === "String" && errorNames.has(nameOf(node.arguments[0]));
}

function isErrorSink(callee, originalName) {
  const name = originalName(callee);
  return /^(?:set|show|push|notify|toast)(?:[A-Z]|$)/.test(name ?? "") ||
    ["dispatch", "onError", "onStatus"].includes(name) ||
    memberAccess(callee) && /(?:toast|notifications?)$/i.test(nameOf(callee.expression) ?? "");
}

function isErrorSinkCallback(node, originalName) {
  if (!node || !(ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return false;
  let argument = node;
  while (ts.isOuterExpression(argument.parent)) argument = argument.parent;
  const call = argument.parent;
  return ts.isCallExpression(call) && call.arguments.includes(argument) && isErrorSink(unwrap(call.expression), originalName);
}

function isDisplayedError(node, originalName) {
  for (let value = node, parent = node.parent; parent; value = parent, parent = parent.parent) {
    if (ts.isJsxExpression(parent)) return true;
    if (ts.isCallExpression(parent)) {
      const callee = unwrap(parent.expression);
      if (errorFormatters.has(originalName(callee))) return false;
      if (value !== parent.expression && isErrorSink(callee, originalName)) return true;
    }
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator === ts.SyntaxKind.EqualsToken && value === parent.right) return memberAccess(unwrap(parent.left));
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken && value === parent.left) return false;
      if (![ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.QuestionQuestionToken].includes(operator)) return false;
    }
    if (ts.isReturnStatement(parent)) return isErrorSinkCallback(ts.getContainingFunction(parent), originalName);
    if (ts.isFunctionLike(parent)) return parent.body === value && isErrorSinkCallback(parent, originalName);
    if (ts.isConditionalExpression(parent) && parent.condition === value ||
        ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) ||
        ts.isStatement(parent)) return false;
  }
  return false;
}

function forwardsSaveBar(node) {
  if (!ts.isJsxSelfClosingElement(node) || !node.attributes.properties.length) return false;
  let body = node;
  while (ts.isParenthesizedExpression(body.parent)) body = body.parent;
  if (ts.isReturnStatement(body.parent) && ts.isBlock(body.parent.parent) && body.parent.parent.statements.length === 1) {
    body = body.parent.parent;
  }
  const owner = body.parent;
  if (!ts.isFunctionLike(owner) || owner.body !== body) return false;
  if (owner.parameters.some(parameter => parameter.initializer ||
      collect(parameter.name, node => ts.isBindingElement(node) && node.initializer).length > 0)) return false;
  const parameters = owner.parameters.map(parameter => parameter.name);
  const objects = new Set(parameters.filter(ts.isIdentifier).map(name => name.text));
  const bindings = new Set(parameters.filter(ts.isObjectBindingPattern).flatMap(pattern =>
    pattern.elements.filter(element => ts.isIdentifier(element.name)).map(element => element.name.text)));
  return node.attributes.properties.every(attribute => {
    const value = ts.isJsxSpreadAttribute(attribute) ? attribute.expression
      : attribute.initializer && ts.isJsxExpression(attribute.initializer) ? attribute.initializer.expression : undefined;
    if (!value) return false;
    const expression = unwrap(value);
    if (ts.isIdentifier(expression)) return objects.has(expression.text) || bindings.has(expression.text);
    if (!memberAccess(expression)) return false;
    const receiver = unwrap(expression.expression);
    return ts.isIdentifier(receiver) && objects.has(receiver.text) && nameOf(expression) !== undefined;
  });
}

function checkUi(source, rel, issue) {
  const imports = namedImports(source);
  const aliases = new Map(imports.map(specifier => [specifier.name.text, nameOf(specifier.propertyName ?? specifier.name)]));
  const originalName = node => ts.isIdentifier(unwrap(node)) ? aliases.get(nameOf(node)) ?? nameOf(node) : nameOf(node);
  const declarationOf = localDeclarations(source);
  const constant = node => {
    const declaration = declarationOf(node);
    if (declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const)) {
      return declaration.initializer;
    }
  };
  const portalImports = imports.filter(specifier => originalName(specifier.name) === "createPortal");
  const calledPortals = new Set();
  const saveBars = [];
  const bridgeEntry = bridgeEntries.has(rel);
  let hasDraft = false;
  function visit(node) {
    if (!bridgeEntry && referencesShellBridge(node, originalName, declarationOf, constant)) {
      issue("BRIDGE", node, "business UI must not access __vortexShell directly.");
    }
    if (jsxTag(node)) {
      if (ts.isIdentifier(node.tagName) && node.tagName.text === "dialog") {
        issue("NATIVE DIALOG", node, "uses <dialog>.");
      }
      if (originalName(node.tagName) === "PageSaveBar") saveBars.push(node);
    }
    if (ts.isCallExpression(node)) {
      const expression = unwrap(node.expression);
      const callee = originalName(expression);
      const member = calledMember(expression, declarationOf, constant);
      const dialog = nativeDialogName(expression, member, declarationOf);
      if (dialog) issue("NATIVE DIALOG", node, `calls ${dialog}().`);
      if (!portalRoots.has(rel) &&
          (callee === "createPortal" || member?.name === "createPortal" && isReactDomNamespace(member.receiver, declarationOf))) {
        issue("RAW PORTAL", node, "use a shared overlay instead of createPortal().");
        if (ts.isIdentifier(expression)) calledPortals.add(expression.text);
      }
      if (draftHooks.has(callee)) hasDraft = true;
    }
    if (isRawError(node) && isDisplayedError(node, originalName)) {
      issue("RAW ERROR", node, "format the error before displaying it.");
    }
    if (ts.isJsxAttribute(node) && ["className", "class"].includes(nameOf(node.name)) && node.initializer) {
      for (const part of collect(node.initializer, item => ts.isStringLiteralLike(item) || ts.isTemplateLiteralToken(item))) {
        for (const [, name] of part.text.matchAll(saveBarClass)) {
          if (name !== "sp-page-save-bar" || rel !== `${sharedUi}/src/react/page-save-bar.tsx`) {
            issue("SAVE BAR", part, `uses private save bar class ${name}.`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!portalRoots.has(rel)) {
    for (const specifier of portalImports) {
      if (!calledPortals.has(specifier.name.text)) issue("RAW PORTAL", specifier, "imports createPortal.");
    }
  }
  if (!hasDraft) {
    for (const node of saveBars) {
      if (!forwardsSaveBar(node)) issue("SAVE BAR", node, "PageSaveBar requires usePageDraftState.");
    }
  }
}

function constantsIn(source) {
  const scopes = new Map();
  for (const node of collect(source, ts.isVariableDeclaration)) {
    if (!(node.parent.flags & ts.NodeFlags.Const) || !ts.isIdentifier(node.name) || !node.initializer) continue;
    let scope = node.parent;
    while (!ts.isBlock(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(node.name.text, node.initializer);
  }
  return node => {
    for (let scope = node; scope; scope = scope.parent) {
      const initializer = scopes.get(scope)?.get(node.text);
      if (initializer) return initializer;
    }
  };
}

function resolveConstant(node, constant) {
  const seen = new Set();
  while (node) {
    node = unwrap(node);
    if (!ts.isIdentifier(node) || seen.has(node)) return node;
    seen.add(node);
    node = constant(node);
  }
}

function propertyValue(property) {
  if (property && ts.isPropertyAssignment(property)) return property.initializer;
  if (property && ts.isShorthandPropertyAssignment(property)) return property.name;
}

function objectProperty(node, name) {
  if (node && ts.isObjectLiteralExpression(node)) return propertyValue(node.properties.find(item => nameOf(item.name) === name));
}

function messageTexts(node, constant, seen = new Set()) {
  node = resolveConstant(node, constant);
  if (!node || seen.has(node)) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  const next = new Set(seen).add(node);
  if (ts.isConditionalExpression(node)) {
    return [node.whenTrue, node.whenFalse].flatMap(branch => messageTexts(branch, constant, next));
  }
  if (ts.isTemplateExpression(node)) {
    const parts = node.templateSpans.map(span => {
      const texts = messageTexts(span.expression, constant, next);
      const withoutHan = texts.filter(text => !hanText.test(text));
      // Each span can contribute an English-only rendering without expanding every combination.
      const text = withoutHan.find(value => asciiLetters.test(value)) ?? withoutHan[0] ?? texts[0] ?? "";
      return text + span.literal.text;
    });
    return [node.head.text + parts.join("")];
  }
  if (!memberAccess(node)) return [];
  const map = resolveConstant(node.expression, constant);
  if (!map || !ts.isObjectLiteralExpression(map)) return [];
  const key = ts.isPropertyAccessExpression(node) ? node.name : resolveConstant(node.argumentExpression, constant);
  if (key && (ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(key))) {
    return messageTexts(objectProperty(map, nameOf(key)), constant, next);
  }
  return map.properties.flatMap(property => messageTexts(propertyValue(property), constant, next));
}

function checkUserFacing(source, issue) {
  if (!source.text.includes("userFacing")) return;
  const constant = constantsIn(source);
  for (const node of collect(source, item => ts.isCallExpression(item) || ts.isNewExpression(item))) {
    const args = node.arguments ?? [];
    for (const [index, arg] of args.entries()) {
      const payload = resolveConstant(arg, constant);
      const details = resolveConstant(objectProperty(payload, "details"), constant) ?? payload;
      const userFacing = resolveConstant(objectProperty(details, "userFacing"), constant);
      if (userFacing?.kind !== ts.SyntaxKind.TrueKeyword) continue;
      const message = objectProperty(payload, "message") ?? args[index - 1];
      if (messageTexts(message, constant).some(text => asciiLetters.test(text) && !hanText.test(text))) {
        issue("USER-FACING EN", arg, "English-only message is marked userFacing.");
      }
    }
  }
}

function checkImports(source, rel, allowed, layer, blockedSubpaths) {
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
  for (const { fileName } of ts.preProcessFile(source.text, true, true).importedFiles) checkSpecifier(fileName);
  for (const node of collect(source, ts.isCallExpression)) {
    const callee = unwrap(node.expression);
    const receiver = ts.isPropertyAccessExpression(callee) && callee.name.text === "resolve" && unwrap(callee.expression);
    if (!receiver || !ts.isMetaProperty(receiver) || receiver.keywordToken !== ts.SyntaxKind.ImportKeyword ||
        receiver.name.text !== "meta" || !node.arguments.length) continue;
    const specifier = unwrap(node.arguments[0]);
    if (ts.isStringLiteralLike(specifier)) checkSpecifier(specifier.text);
  }
}

async function checkScripts(dir, layer, options = {}) {
  let quotaUsage;
  for (const file of await collectFiles(dir, nativeOnly ? nativeSelectExtensions : scriptExtensions, options.optional)) {
    const text = await readFile(file, "utf8");
    const rel = relativePath(file);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, nativeOnly ? ts.ScriptKind.TSX : undefined);
    const issue = (label, node, message) => report(label, rel,
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, message);
    if (nativeOnly) {
      checkNativeSelect(source, issue);
      continue;
    }
    if (options.allowed && pluginImportExtensions[layer].has(extname(file))) {
      checkImports(source, rel, options.allowed, layer, options.blockedSubpaths);
      if (layer === "UI" && !quotaUsage && nativeSelectExtensions.has(extname(file)) &&
          collect(source, node => ts.isIdentifier(node) && quotaComponents.has(node.text)).length) quotaUsage = rel;
    }
    if (layer === "UI" || options.allowed) {
      // Preserve the legacy JSX check in .ts files.
      const jsxSource = extname(file) === ".ts" ? ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX) : source;
      checkNativeSelect(jsxSource, issue);
    }
    if (!testPath.test(rel)) {
      if (layer === "UI") checkUi(source, rel, issue);
      else checkUserFacing(source, issue);
    }
  }
  return quotaUsage;
}

async function checkCss(dir, { business, optional = false, generated } = {}) {
  for (const file of await collectFiles(dir, new Set([".css"]), optional)) {
    const rel = relativePath(file);
    if (rel === generated) continue;
    const content = await readFile(file, "utf8");
    const css = content.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\burl\([^)]*\)/gi,
      match => match.replace(/[^\r\n]/g, " "));
    const issue = (label, position, message) => report(label, rel, css.slice(0, position).split("\n").length, message);
    for (const declaration of css.matchAll(/(?:^|[;{}])\s*([\w-]+)\s*:\s*([^;{}]*)/g)) {
      const [, property, value] = declaration;
      const start = declaration.index + declaration[0].length - value.length;
      const prop = property.toLowerCase();
      if (prop === "transition" && /(?:^|[\s,])all(?=[\s,)!]|$)/i.test(value)) {
        issue("CSS TOKEN", start, "transition must name the properties it animates.");
      }
      if (!business) continue;
      for (const hex of value.matchAll(/#[0-9a-f]{3,8}\b/gi)) issue("CSS TOKEN", start + hex.index, `uses hardcoded color ${hex[0]}.`);
      if (prop === "z-index" && !/^(?:var\(\s*--sp-z-[\w-]+\s*\)|auto|inherit|initial|unset|revert)$/i.test(value.replace(/\s*!\s*important\s*$/i, "").trim())) {
        issue("CSS Z-INDEX", start, "z-index must use a --sp-z-* token or a CSS keyword.");
      }
    }
    if (business) {
      for (const rule of css.matchAll(/(?:^|[;{}])([^;{}]+)(?=\{)/g)) {
        const selector = rule[1];
        for (const match of selector.matchAll(/\.([\w-]+-save-?bar)(?![\w-])/g)) {
          if (match[1] !== "sp-page-save-bar") {
            const start = rule.index + rule[0].length - selector.length;
            issue("SAVE BAR", start + match.index, `uses private save bar class ${match[1]}.`);
          }
        }
      }
    }
  }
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

async function checkPlugin(pkg) {
  const baseline = JSON.parse(await readFile(new URL("./constitution-allowlist.json", import.meta.url), "utf8"));
  allowlist = Object.hasOwn(baseline, pkg.name) ? baseline[pkg.name] : {};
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
  await checkScripts(join(root, "src"), "backend", { allowed: allowedBackendPackages, blockedSubpaths });
  const quotaUsage = await checkScripts(uiDir, "UI", { allowed: allowedUiPackages, blockedSubpaths, optional: true });
  await checkQuotaStyles(quotaUsage);
  // The shared builder emits a bundle containing imported styles at ui/styles.css.
  const bundled = Object.values(pkg.scripts ?? {}).some(command => command.includes("ai-tide-core/scripts/build-ui.mjs"));
  await checkCss(join(root, "ui"), { business: true, optional: true, generated: bundled ? "ui/styles.css" : undefined });
}

async function checkMonorepo() {
  const packages = await readdir(join(root, "packages"), { withFileTypes: true });
  for (const entry of packages) {
    if (!entry.isDirectory() || entry.name === "ai-weaver-ui") continue;
    await checkScripts(join(root, "packages", entry.name, "src"), "backend", { optional: true });
  }
  await checkScripts(join(root, sharedUi, "src"), "UI");
  await checkScripts(join(root, shellUi), "UI");
  await checkCss(join(root, sharedUi, "styles"));
  await checkCss(join(root, shellUi), { business: true });
}

if (nativeOnly) {
  const dirs = process.argv.slice(3);
  for (const dir of dirs.length ? dirs : ["ui/src"]) await checkScripts(resolve(root, dir), "UI");
} else {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (pkg.name === "vortex-of-ai") await checkMonorepo();
  else await checkPlugin(pkg);
}

if (errors.length > 0) {
  console.error("Boundary check FAILED:\n" + errors.join("\n"));
  process.exit(1);
}
console.log(nativeOnly ? "Native control check passed." : "Boundary check passed (G1–G8).");
