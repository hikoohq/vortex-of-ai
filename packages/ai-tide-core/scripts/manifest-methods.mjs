import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function loadTypeScript(root) {
  for (const base of [join(root, "package.json"), import.meta.url]) {
    try {
      return createRequire(base)("typescript");
    } catch {}
  }
  throw new Error("Could not resolve 'typescript' from repository or ai-tide-core.");
}

export async function resolvePluginManifest(root, ts) {
  const { PLUGIN_MANIFEST: manifest } = await import(pathToFileURL(join(root, "dist/contract.js")).href);
  if (!manifest?.capabilities?.some(cap => cap.methods === undefined)) return manifest;

  ts ??= loadTypeScript(root);
  const path = join(root, "src/plugin.ts");
  const program = ts.createProgram([path], { noResolve: true, noLib: true, types: [] });
  const source = program.getSourceFile(path), checker = program.getTypeChecker();
  const fail = message => { throw new Error(manifest.id + ": " + message); };
  if (!source) fail("Expected src/plugin.ts.");
  const unwrap = node => node && ts.skipOuterExpressions(node, ts.OuterExpressionKinds.All);
  const declaration = node => ts.isIdentifier(node) && checker.getSymbolAtLocation(node)?.declarations?.[0];
  const isFunction = node => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  const text = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
  const literalName = node => node && ts.isIdentifier(node) ? node.text : text(node);
  const property = (object, key) => object.properties.findLast(field => literalName(field.name) === key);
  const hasDynamicKeys = object => object.properties.some(field => !literalName(field.name));

  function value(node, seen = new Set()) {
    const expr = unwrap(node), binding = expr && declaration(expr);
    if (!binding || !ts.isVariableDeclaration(binding) || !(binding.parent.flags & ts.NodeFlags.Const) ||
        binding.parent.parent.parent !== source || seen.has(binding)) return expr;
    seen.add(binding);
    return value(binding.initializer, seen);
  }
  function findCalls(node, match, calls = []) {
    if (ts.isCallExpression(node) && match(node.expression)) calls.push(node);
    ts.forEachChild(node, child => { findCalls(child, match, calls); });
    return calls;
  }
  const definitions = findCalls(source, expr => ts.isIdentifier(expr) && expr.text === "definePlugin");
  const setup = unwrap(definitions[0]?.arguments[1]);
  const kit = setup && isFunction(setup) ? setup.parameters[1] : undefined;
  if (definitions.length !== 1 || !kit || !ts.isIdentifier(kit.name))
    fail("Expected one definePlugin call with a setup callback and a named second parameter.");
  const calls = findCalls(setup.body, expr => ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "rpc" && declaration(expr.expression) === kit);
  const defs = calls[0]?.arguments[0];
  if (calls.length !== 1 || !defs || !ts.isObjectLiteralExpression(defs))
    fail(`Expected one ${kit.name.text}.rpc({...}) declaration in the setup callback.`);

  const methods = new Map(manifest.capabilities.map(cap => [cap.name, []]));
  for (const prop of defs.properties) {
    if (!ts.isPropertyAssignment(prop) || !literalName(prop.name) || !ts.isCallExpression(prop.initializer) ||
        !ts.isIdentifier(prop.initializer.expression)) fail("Expected a named ownUi or rpcMethod entry.");
    const name = literalName(prop.name);
    const { expression, arguments: args } = prop.initializer;
    if (expression.text === "ownUi") continue;
    const spec = args[0];
    if (expression.text !== "rpcMethod" || !spec || !ts.isObjectLiteralExpression(spec) || hasDynamicKeys(spec))
      fail("Expected a literal rpcMethod declaration for " + name + ".");

    const access = value(property(spec, "access")?.initializer);
    if (!access) fail("Expected access for " + name + ".");
    const rule = text(access);
    if (["ownUi", "member", "host"].includes(rule)) continue;
    const capability = property(spec, "capability"), binding = declaration(access);
    const imported = binding && (ts.isImportSpecifier(binding) || ts.isImportClause(binding) || ts.isNamespaceImport(binding));
    if (!["public", "trusted", "plugin"].includes(rule) && !isFunction(access) && !(capability && imported) &&
        !(ts.isObjectLiteralExpression(access) && !hasDynamicKeys(access) && text(value(property(access, "kind")?.initializer)) === "plugin"))
      fail("Cannot determine access for " + name + ".");
    const target = capability
      ? text(value(capability.initializer))
      : manifest.capabilities.length === 1 && manifest.capabilities[0].name;
    if (!target || !methods.has(target)) fail("Expected a declared capability for " + name + ".");
    methods.get(target).push(name);
  }
  return { ...manifest, capabilities: manifest.capabilities.map(cap => cap.methods === undefined
    ? { ...cap, methods: methods.get(cap.name) }
    : cap) };
}
