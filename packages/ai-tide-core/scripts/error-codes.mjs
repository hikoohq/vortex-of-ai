/**
 * Every detail code passed to a Vortex error helper must have a stable public reference.
 * Scan literals and constants in object details, including conditionals and inline spreads.
 * Follow local const object details in the same file.
 * Parameters with a finite set of codes are checked for registration, but may serve multiple
 * categories. Other computed code expressions must be made statically readable.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { repositoryFiles } from "./publication-hygiene.mjs";

const HELPERS = {
  invalidArgument: "INVALID_ARGUMENT", notFound: "NOT_FOUND", alreadyExists: "ALREADY_EXISTS", conflict: "CONFLICT",
  failedPrecondition: "FAILED_PRECONDITION", unauthorized: "UNAUTHORIZED", forbidden: "FORBIDDEN",
  unavailable: "UNAVAILABLE", notSupported: "NOT_SUPPORTED", timeoutError: "TIMEOUT", busy: "BUSY",
  internalError: "INTERNAL",
};
const CONTRACTS = "@hikoo-core/ai-law-contracts";
const SOURCE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const SKIP = /(?:^|\/)(?:coverage|dist|gallery|node_modules|out|tests?|testing|fixtures?)\/|\.(?:test|spec)\.|\.d\.[cm]?ts$/;
const PLUGIN_REGISTRY = /(?:^|\/)src\/error-registry\.ts$/;
const REF = /^[A-Z]{2}-\d{4}$/;
const serialOf = (item) => item.ref.slice(0, -1);

function unwrap(ts, node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
      ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  return node;
}

function valueBranches(ts, expression) {
  const node = unwrap(ts, expression);
  return ts.isConditionalExpression(node)
    ? [...valueBranches(ts, node.whenTrue), ...valueBranches(ts, node.whenFalse)]
    : [node];
}

function namedProperty(ts, property, name) {
  return (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === name;
}

/** The possible values of details.code in inline objects and locally declared const objects. */
function codeValues(ts, expression, expanded) {
  if (!expression) return [];
  const values = [];
  for (const node of valueBranches(ts, expression)) {
    if (ts.isIdentifier(node)) {
      const local = localDeclaration(ts, node);
      const initializer = unwrap(ts, constInitializer(ts, local));
      if (initializer && (ts.isObjectLiteralExpression(initializer) || ts.isConditionalExpression(initializer))) {
        expanded ??= new Set();
        if (!expanded.has(local)) {
          expanded.add(local);
          values.push(...codeValues(ts, initializer, expanded));
          expanded.delete(local);
        }
      }
      continue;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      values.push(...codeValues(ts, node.right, expanded));
    }
    if (!ts.isObjectLiteralExpression(node)) continue;
    let fields = [];
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) fields.push(...codeValues(ts, property.expression, expanded));
      else if (ts.isPropertyAssignment(property) && namedProperty(ts, property, "code")) {
        fields = valueBranches(ts, property.initializer);
      } else if (ts.isShorthandPropertyAssignment(property) && property.name.text === "code") {
        fields = [property.name];
      }
    }
    values.push(...fields);
  }
  return values;
}

function importedName(ts, source, name) {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const item = bindings.elements.find((binding) => binding.name.text === name);
    if (item) return { specifier: statement.moduleSpecifier.text, name: item.propertyName?.text ?? name };
  }
}

function exported(ts, node) {
  return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function variableDeclaration(ts, scope, name, exportedOnly = false) {
  for (const statement of scope.statements) {
    if (!ts.isVariableStatement(statement) || (exportedOnly && !exported(ts, statement))) continue;
    const declaration = statement.declarationList.declarations.find((item) => ts.isIdentifier(item.name) && item.name.text === name);
    if (declaration) return declaration;
  }
}

function localDeclaration(ts, identifier) {
  for (let scope = identifier.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === identifier.text);
      if (parameter) return parameter;
    }
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    const local = variableDeclaration(ts, scope, identifier.text);
    if (local) return local;
  }
}

function constInitializer(ts, declaration) {
  if (declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const)) {
    return declaration.initializer;
  }
}

function createCodeReader(ts, root, files, contracts) {
  const paths = new Set(files.map((file) => resolve(root, file)));
  const sources = new Map();
  function readSource(file) {
    if (!paths.has(file)) return;
    if (!sources.has(file)) {
      const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
      sources.set(file, text === undefined ? undefined : ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    }
    return sources.get(file);
  }

  function relativeSource(source, specifier) {
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) return;
    const target = resolve(dirname(source.fileName), specifier);
    const tsTarget = target.replace(/\.([cm]?)js$/, ".$1ts");
    return readSource(tsTarget) ?? readSource(target) ?? readSource(target + ".ts") ?? readSource(join(target, "index.ts"));
  }

  function literalCode(value) {
    if (ts.isStringLiteralLike(value)) return value.text;
    const property = ts.isPropertyAccessExpression(value) ? value.name.text : undefined;
    const identifier = property === undefined ? value : value.expression;
    if (!ts.isIdentifier(identifier)) return;
    const name = identifier.text;
    const source = value.getSourceFile();
    const local = localDeclaration(ts, identifier);
    if (local) return constCode(constInitializer(ts, local), property);
    const imported = importedName(ts, source, name);
    if (contracts && imported?.specifier === CONTRACTS) {
      const binding = contracts[imported.name];
      const code = property === undefined ? binding : binding?.[property];
      if (typeof code === "string") return code;
    }
    if (!contracts?.DETAIL_CODES && (imported?.name ?? name) === "DETAIL_CODES" && property !== undefined) return property;
    if (!imported) return;
    const target = relativeSource(source, imported.specifier);
    const declaration = target && variableDeclaration(ts, target, imported.name, true);
    return constCode(constInitializer(ts, declaration), property);
  }

  function constCode(initializer, property) {
    const node = unwrap(ts, initializer);
    if (!node) return;
    if (property === undefined) return ts.isStringLiteralLike(node) ? node.text : undefined;
    if (!ts.isObjectLiteralExpression(node)) return;
    const field = node.properties.find((item) => ts.isPropertyAssignment(item) && namedProperty(ts, item, property));
    const value = field && unwrap(ts, field.initializer);
    return value && ts.isStringLiteralLike(value) ? value.text : undefined;
  }

  function namedType(source, name, exportedOnly = false) {
    return source.statements.find((statement) =>
      (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === name && (!exportedOnly || exported(ts, statement)));
  }

  /** Codes admitted by a parameter's declared type. DetailCode is covered by the core registry. */
  function parameterCodes(identifier) {
    const parameter = localDeclaration(ts, identifier);
    if (!parameter || !ts.isParameter(parameter) || !parameter.type) return;
    const codes = new Set(), seen = new Set();
    let covered = false;
    function read(type) {
      if (ts.isParenthesizedTypeNode(type)) return read(type.type);
      if (ts.isUnionTypeNode(type)) return type.types.every(read);
      if (ts.isTypeLiteralNode(type)) return true;
      if (type.kind === ts.SyntaxKind.UndefinedKeyword || type.kind === ts.SyntaxKind.NullKeyword) return true;
      if (ts.isLiteralTypeNode(type)) {
        if (ts.isStringLiteral(type.literal)) {
          codes.add(type.literal.text);
          return true;
        }
        return type.literal.kind === ts.SyntaxKind.NullKeyword;
      }
      const source = type.getSourceFile();
      if (ts.isTypeQueryNode(type) && ts.isQualifiedName(type.exprName) && ts.isIdentifier(type.exprName.left)) {
        const { left, right } = type.exprName;
        const imported = importedName(ts, source, left.text);
        if ((imported?.name ?? left.text) !== "DETAIL_CODES") return false;
        codes.add(contracts?.DETAIL_CODES?.[right.text] ?? right.text);
        return true;
      }
      if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return false;
      const name = type.typeName.text;
      const imported = importedName(ts, source, name);
      if ((imported?.name ?? name) === "DetailCode") return (covered = true);
      const target = imported && relativeSource(source, imported.specifier);
      const declaration = namedType(source, name) ?? (target && namedType(target, imported.name, true));
      if (!declaration) return false;
      if (!ts.isTypeAliasDeclaration(declaration) || seen.has(declaration)) return true;
      seen.add(declaration);
      return read(declaration.type);
    }
    return read(parameter.type) && (codes.size > 0 || covered) ? [...codes] : undefined;
  }
  return { literalCode, parameterCodes };
}

/** Lists detail codes passed to Vortex error helpers. An unresolved expression has no code. */
export async function collectThrownErrorCodes(root, ts, { contracts, files } = {}) {
  files ??= await repositoryFiles(root);
  const { literalCode, parameterCodes } = createCodeReader(ts, root, files, contracts);
  const found = [];
  for (const rel of files) {
    const path = rel.replace(/\\/g, "/");
    if (!SOURCE.test(path) || SKIP.test(path)) continue;
    const file = resolve(root, rel);
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (!/\bcode\b/.test(text)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      let category, details;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(HELPERS, node.expression.text)) {
        category = HELPERS[node.expression.text];
        details = node.arguments[1];
      } else if (ts.isNewExpression(node) && node.expression.getText() === "VortexError" && node.arguments?.length) {
        const first = node.arguments[0];
        category = ts.isStringLiteralLike(first) ? first.text : undefined;
        details = node.arguments[2];
      }
      for (const value of codeValues(ts, details)) {
        const at = path + ":" + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        const code = literalCode(value);
        const codes = code ? undefined : ts.isIdentifier(value) ? parameterCodes(value) : undefined;
        if (code) found.push({ code, category, at, ...(category === undefined && { indirect: true }) });
        else if (codes) for (const item of codes) found.push({ code: item, category, at, indirect: true });
        else found.push({ category, at, expression: value.getText() });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

function validCategories(categories, allowed) {
  if (!Array.isArray(categories) || !categories.length) return false;
  for (const category of categories) {
    if (typeof category !== "string" || !Object.hasOwn(allowed, category)) return false;
  }
  return true;
}

async function readPluginRegistries(root, files, categories, core, errors) {
  const byCode = new Map(), bySerial = new Map();
  const coreSerials = new Set(core.map(serialOf));
  const coreCodes = new Set(core.map((item) => item.code));
  for (const rel of files) {
    const path = rel.replace(/\\/g, "/");
    if (!PLUGIN_REGISTRY.test(path) || SKIP.test(path)) continue;
    const output = join(root, path.replace(/src\/error-registry\.ts$/, "dist/error-registry.js"));
    const fail = (message) => errors.push(`[ERROR-CODE] ${path}: ${message}`);
    if (!existsSync(output)) {
      fail("build the plugin before checking its error registry");
      continue;
    }
    let registry;
    try {
      ({ PLUGIN_ERROR_REGISTRY: registry } = await import(pathToFileURL(output).href));
    } catch {
      fail("could not load the built plugin error registry");
      continue;
    }
    if (!Array.isArray(registry)) {
      fail("PLUGIN_ERROR_REGISTRY must be an array");
      continue;
    }
    const seen = new Set();
    for (const item of registry) {
      if (typeof item?.code !== "string" || !item.code.trim() || Object.hasOwn(categories, item.code) ||
          typeof item.ref !== "string" || !REF.test(item.ref) || !validCategories(item.categories, categories)) {
        fail("invalid plugin error registry entry");
        continue;
      }
      const { code, ref } = item;
      const serial = serialOf(item);
      if (seen.has(code)) {
        fail(`duplicate error code ${code} in this registry`);
        continue;
      }
      seen.add(code);
      if (coreCodes.has(code) || coreSerials.has(serial)) {
        fail(`${code} conflicts with a core error code or reference`);
        continue;
      }
      const existing = byCode.get(code);
      if (existing) {
        if (existing.ref !== ref || existing.retryable !== item.retryable || existing.categories.length !== item.categories.length ||
            existing.categories.some((category, index) => category !== item.categories[index])) {
          fail(`${code} has inconsistent registrations across plugins`);
        }
        continue;
      }
      if (bySerial.has(serial)) {
        fail(`${code} and ${bySerial.get(serial)} reuse the same reference serial`);
        continue;
      }
      byCode.set(code, item);
      bySerial.set(serial, code);
    }
  }
  return byCode;
}

/** Checks core and plugin detail codes against the registries built by the workspace. */
export async function checkErrorRegistry(root, ts) {
  const coreRepo = existsSync(join(root, "packages/ai-law-contracts/package.json"));
  const contractsPath = (coreRepo ? ["packages/ai-law-contracts/dist/index.js"] : [
    "node_modules/@hikoo-core/ai-law-contracts/dist/index.js",
    "../vortex-of-ai/packages/ai-law-contracts/dist/index.js",
  ]).map((path) => join(root, path)).find(existsSync);
  if (!contractsPath) return [`[ERROR-CODE] build ${CONTRACTS} before checking the error registry`];

  const contracts = await import(pathToFileURL(contractsPath).href);
  const core = contracts.ERROR_REGISTRY ?? [];
  const coreByCode = new Map(core.map((item) => [item.code, item]));
  const coreLookup = contracts.ERROR_REGISTRY ? (code) => coreByCode.get(code) : contracts.findErrorEntry;
  const files = await repositoryFiles(root);
  const errors = [];
  const pluginByCode = coreRepo ? new Map() :
    await readPluginRegistries(root, files, contracts.ERROR_RPC_CODES ?? {}, core, errors);
  for (const { code, category, at, indirect, expression } of await collectThrownErrorCodes(root, ts, { contracts, files })) {
    if (code === undefined) {
      errors.push(`[ERROR-CODE] ${at}: the detail code ${expression} is computed; pass a string literal, a constant or a parameter whose type lists its values`);
      continue;
    }
    const entry = coreLookup(code) ?? pluginByCode.get(code);
    if (!entry) errors.push(`[ERROR-CODE] ${at}: ${code} is not in the error registry`);
    else if (!indirect && !entry.categories.includes(category))
      errors.push(`[ERROR-CODE] ${at}: ${code} is registered as ${entry.categories.join(" or ")}, thrown as ${category}`);
  }
  return errors;
}
