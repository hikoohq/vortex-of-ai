import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { test } from "node:test";
import { DETAIL_CODES, type CoreIdentityItem, type ExecutionPermissionMode, type MarketMirrorUrlErrorReason } from "@hikoo-core/ai-law-contracts";
import { freezeTools, inspectSkill, putSkill, readCatalog } from "./files.js";
import { parseMarkdownFrontmatter } from "./frontmatter.js";
import { isExternalGateway, isForbiddenGatewayHeader, isProviderGateway, validateGatewayGroupCatalog } from "./gateway.js";
import { validateGlobalHistorianConfig } from "./historian.js";
import { identityDocument } from "./identity-document.js";
import { formatKnowledgeMarkdown, parseKnowledgeFrontmatter } from "./knowledge.js";
import { validateNetworkRoutingConfig } from "./network.js";
import { configDigest, gatewayDestinationDigest, isGatewayGroup, parseJson, parseSessionRoute, resolveIdentity, resolveSessionRoute,
  resolveTools, sameSessionRoute, validateGateway, type Identity, type IdentityRef, type Resource, type Selection } from "./model.js";
import { RESERVED_GROUP_MEMBER_IDS, validateCursors, validateEvent, validateGroup, validateSessionIndex, validateWorkspaceFile, workspacePaths } from "./workspace.js";
import { validateUserTagsFile } from "./user-tags.js";

const harness = parseJson("harness", "local", { specVersion: "1", id: "local", targetId: "codex",
  entryPath: join(parse(process.cwd()).root, "tools", "codex") });
const localIdentity = (patch: Record<string, unknown> = {}) =>
  parseJson("identity", "daily", { specVersion: "1", harness: "local", ...patch }) as Identity;

test("identities without a Harness retain recommendations without resolving them as bindings", () => {
  const marketRecommendations = { harness: "local", model: "recommended-model", reasoningEffort: "high",
    gateway: "preset", gatewayProtocol: "openai-chat" };
  for (const value of [undefined, ""]) {
    const identity = localIdentity({ harness: value, marketRecommendations: { ...marketRecommendations, permissionMode: "full-access" } });
    const resolved = resolveIdentity([harness, identity], { identity: "daily" });
    assert.equal(resolved.harness, undefined);
    assert.deepEqual(resolved.options, {});
    assert.deepEqual(identity.marketRecommendations, marketRecommendations);
    assert.deepEqual(resolved.issues, [{ code: "HARNESS_UNCONFIGURED", severity: "error",
      details: { recommendedTargetId: "local" } }]);
  }
  assert.equal(resolveIdentity([localIdentity()], { identity: "daily" }).issues[0]?.code, "HARNESS_NOT_FOUND");
  for (const invalid of [{ apiKey: "fixture" }, { unknown: true }, { gatewayProtocol: "invalid" }]) {
    assert.throws(() => localIdentity({ marketRecommendations: invalid }), { code: "INVALID_ARGUMENT" });
  }
});

type ExampleSchema = {
  $ref?: string; type?: string; const?: unknown; enum?: unknown[]; pattern?: string; maxLength?: number;
  minimum?: number; maximum?: number; minItems?: number; maxItems?: number; items?: ExampleSchema;
  required?: string[]; properties?: Record<string, ExampleSchema>; propertyNames?: ExampleSchema;
  additionalProperties?: ExampleSchema | boolean; not?: ExampleSchema; oneOf?: ExampleSchema[];
  allOf?: ExampleSchema[]; anyOf?: ExampleSchema[]; if?: ExampleSchema; then?: ExampleSchema; else?: ExampleSchema;
};

test("open-format examples agree with the public resource and workspace validators", async () => {
  const examples = JSON.parse(await readFile(new URL("../examples.json", import.meta.url), "utf8"));
  const { $defs }: { $defs: Record<string, ExampleSchema> } = JSON.parse(await readFile(new URL("../schema.json", import.meta.url), "utf8"));
  function matches(value: unknown, schema: ExampleSchema | boolean = true): boolean {
    if (typeof schema === "boolean") return schema;
    const type = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    if (schema.type && schema.type !== type && !(schema.type === "integer" && Number.isInteger(value))) return false;
    if (schema.$ref && !matches(value, $defs[schema.$ref.replace("#/$defs/", "")] ?? false)) return false;
    if ((schema.const !== undefined && schema.const !== value) || (schema.enum && !schema.enum.includes(value))) return false;
    if (schema.not && matches(value, schema.not)) return false;
    if (schema.oneOf && schema.oneOf.filter(item => matches(value, item)).length !== 1) return false;
    if ((schema.allOf && !schema.allOf.every(item => matches(value, item))) || (schema.anyOf && !schema.anyOf.some(item => matches(value, item)))) return false;
    if (schema.if && !matches(value, matches(value, schema.if) ? schema.then : schema.else)) return false;
    if (typeof value === "string") return [...value].length <= (schema.maxLength ?? Infinity) &&
      (!schema.pattern || new RegExp(schema.pattern, "u").test(value));
    if (typeof value === "number") return value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    if (Array.isArray(value)) return value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity) &&
      value.every(item => matches(item, schema.items));
    if (!value || typeof value !== "object") return true;
    const properties = schema.properties ?? {};
    return (schema.required ?? []).every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
      matches(key, schema.propertyNames) && matches(item, Object.hasOwn(properties, key) ? properties[key] : schema.additionalProperties));
  }
  const validators = { workspaceFile: validateWorkspaceFile, group: validateGroup, event: validateEvent,
    cursors: validateCursors, sessionIndex: validateSessionIndex, userTags: validateUserTagsFile,
    networkRouting: validateNetworkRoutingConfig, historian: validateGlobalHistorianConfig };
  const kinds = { skills: "skill", mcp: "mcp", harnesses: "harness", combinations: "combination",
    identities: "identity", workspaces: "workspace", gateways: "gateway" } as const;
  for (const example of examples) {
    const [directory, name] = example.path.split("/"), kind = kinds[directory as keyof typeof kinds];
    const id = kind === "skill" ? name : parse(example.path).name;
    const definition = example.definition ?? kind, schema = $defs[definition];
    const data = kind === "skill" ? { specVersion: "1", ...parseMarkdownFrontmatter(example.contents, { stringScalars: true }) }
      : definition === "knowledgeFrontmatter" ? parseMarkdownFrontmatter(example.contents) : example.data;
    assert.ok(schema, "Missing schema for " + example.path);
    assert.equal((example.definition !== undefined || matches(id, $defs.id)) && matches(data, schema), example.readable || Boolean(example.semanticError), example.path);
    if (kind === "skill") continue;
    if (definition === "echoSources" || definition === "echoMeta") continue;
    if (definition === "knowledgeFrontmatter") {
      const { frontmatter, body } = parseKnowledgeFrontmatter(example.contents);
      assert.equal(frontmatter?.source, "manual");
      assert.equal(frontmatter["x-example"], "green");
      const updated = { ...frontmatter, topic: "Updated knowledge topic" };
      assert.deepEqual(parseKnowledgeFrontmatter(formatKnowledgeMarkdown(body, updated)), { frontmatter: updated, body });
      continue;
    }
    const validate = () => validators[definition as keyof typeof validators]?.(data) ?? parseJson(kind, id, data);
    if (example.readable) assert.doesNotThrow(validate, example.path);
    else assert.throws(validate, example.path);
  }
});

test("identity resolution preserves overrides and reports missing or unsupported dependencies", () => {
  const tool = parseJson("mcp", "notes", { specVersion: "1", command: "notes" });
  const identity = localIdentity({ model: "base",
    systemPrompt: "Be precise", tools: [{ kind: "mcp", id: "notes" }], "x-team": { color: "green" } });
  const resolved = resolveIdentity([harness, identity, tool], { identity: "daily" }, { model: "chosen", tools: [{ kind: "mcp", id: "notes" }] });
  assert.deepEqual(resolved.issues, []);
  assert.deepEqual(resolved.options, { model: "chosen", systemPrompt: "Be precise" });
  assert.deepEqual(resolved.tools.map(({ tool }) => tool.id), ["notes"]);
  assert.deepEqual(identity.document["x-team"], { color: "green" });
  const { identity: saved, issues } = resolveIdentity([harness], { harness: "local" });
  assert.deepEqual({ saved, issues }, { saved: undefined, issues: [] });
  const broken = parseJson("identity", "broken", { specVersion: "1", harness: "missing",
    tools: [{ kind: "skill", id: "missing", version: "1.0" }] });
  const { issues: problems } = resolveIdentity([broken], { identity: "broken" });
  assert.deepEqual(new Set(problems.map(i => i.code)), new Set(["HARNESS_NOT_FOUND", "TOOL_NOT_FOUND", "TOOL_VERSION_UNSUPPORTED"]));
  assert.deepEqual(problems.find(i => i.code === "TOOL_NOT_FOUND")?.details, { kind: "skill", id: "missing", source: "skill:missing" });
});
test("harness model and effort apply only as native defaults", async () => {
  const document = { ...harness.document, defaultModel: " native-model ", defaultReasoningEffort: "high" };
  const configured = parseJson("harness", "local", document);
  const defaults = { model: "native-model", reasoningEffort: "high" };
  assert.deepEqual(resolveIdentity([harness], { harness: "local" }).options, {});
  assert.deepEqual(resolveIdentity([configured], { harness: "local" }).options, defaults);
  const ref = { identity: "daily" };
  const blank = localIdentity({ model: " ", reasoningEffort: "" });
  assert.deepEqual(resolveIdentity([configured, blank], ref).options, defaults);
  const explicit = localIdentity({ model: "identity-model", reasoningEffort: "medium" });
  assert.deepEqual(resolveIdentity([configured, explicit], ref, { model: "request-model" }).options,
    { model: "request-model", reasoningEffort: "medium" });
  const gateway = parseJson("gateway", "proxy", { specVersion: "1", entryKind: "external", protocol: "openai-chat",
    endpoint: "https://example.invalid/v1", defaultModel: "gateway-model" });
  const routed = resolveIdentity([configured, gateway, localIdentity({ gateway: "proxy", model: "" })], ref);
  assert.deepEqual(routed.issues, []);
  assert.deepEqual(routed.options, {});

  const { $defs: { harness: { properties } } } = JSON.parse(await readFile(new URL("../schema.json", import.meta.url), "utf8"));
  for (const field of ["defaultModel", "defaultReasoningEffort"] as const) {
    const pattern = new RegExp(properties[field].pattern, "u");
    assert.equal(pattern.test(document[field]), true);
    for (const value of ["", " ", "a\nb", "a\u2028b", "a\u0000b"]) {
      assert.equal(pattern.test(value), false);
      assert.throws(() => parseJson("harness", "local", { ...document, [field]: value }), { code: "INVALID_ARGUMENT" });
    }
    assert.throws(() => parseJson("harness", "local", { ...document, [field]: 42 }), { code: "INVALID_ARGUMENT" });
  }
});

test("identity context windows are optional, validated and overridden for a single resolution", () => {
  const ref = { identity: "daily" };
  const identity = localIdentity({ contextWindowTokens: 256_000 });
  assert.equal(identity.contextWindowTokens, 256_000);
  assert.equal(resolveIdentity([harness, identity], ref, { contextWindowTokens: 1_000_000 }).options.contextWindowTokens, 1_000_000);
  assert.equal(resolveIdentity([harness, identity], ref).options.contextWindowTokens, 256_000);
  assert.equal(resolveIdentity([harness, localIdentity()], ref).options.contextWindowTokens, undefined);
  const doc = { specVersion: "1", harness: "local" };
  for (const value of [1_024, 100_000_000]) {
    assert.equal(identityDocument("daily", { ...doc, contextWindowTokens: value }).contextWindowTokens, value);
  }
  assert.deepEqual(identityDocument("daily", { ...doc, contextWindowTokens: undefined }), doc);
  for (const value of [0, -1, 1.5, 1_023, 100_000_001, Number.MAX_SAFE_INTEGER + 1, "128000", null]) {
    assert.throws(() => localIdentity({ contextWindowTokens: value }), { code: "INVALID_ARGUMENT" });
    assert.throws(() => resolveIdentity([harness, identity], ref, { contextWindowTokens: value as number }), { code: "INVALID_ARGUMENT" });
  }
});

test("identity avatars and categories accept the open format and enforce its bounds", () => {
  for (const avatar of ["avatar://1234.png", "https://example.invalid/portrait.jpg", "HTTPS://example.com/a.png", "data:image/webp;base64,AA=="]) {
    const parsed = localIdentity({ avatar, categories: [" 忆庭 ", "秘书", "忆庭"] });
    assert.deepEqual([parsed.avatar, parsed.categories], [avatar, ["忆庭", "秘书"]]);
  }
  for (const avatar of [null, 42, "", "  ", "avatar://a..b.png", "http://example.invalid/a.png", "HTTPS://user@example.invalid/a.png",
    "file:///portrait.jpg", "javascript:alert(1)", "data:image/svg+xml;base64,AA==", "data:image/png;base64,invalid",
    "HTTPS://example.com/" + "a".repeat(2048), "data:image/png;base64," + Buffer.alloc(65537).toString("base64")])
    assert.throws(() => localIdentity({ avatar }), { code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.INVALID_AVATAR_URI } });
  for (const categories of [[42], [" "], ["a\nb"], ["a".repeat(41)], Array(17).fill("忆庭")])
    assert.throws(() => localIdentity({ categories }), { code: "INVALID_ARGUMENT" });
});

test("market mirror validation reports the specific reason for a rejected URL", () => {
  const validate = (marketMirrorUrl: unknown) =>
    validateNetworkRoutingConfig({ specVersion: "1", nodes: [], rules: [], marketMirrorUrl }).marketMirrorUrl;
  const cases: Array<[unknown, MarketMirrorUrlErrorReason]> = [
    [42, "invalid_url"], ["https://", "invalid_url"], ["http://mirror.example/market", "invalid_url"],
    ["https://user:secret@mirror.example/market", "credentials"],
    ["https://mirror.example/market?", "query_or_fragment"], ["https://mirror.example/market#top", "query_or_fragment"],
    ["https://127.0.0.1/market", "private_host"], ["https://[::1]/market", "private_host"],
  ];
  for (const [value, reason] of cases) {
    assert.throws(() => validate(value), { code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.MARKET_MIRROR_URL_INVALID, reason } });
  }
  assert.equal(validate(" https://mirror.example/market/ "), "https://mirror.example/market/");
  assert.equal(validate("  "), undefined);
});

test("proxy route pattern errors identify the rule and pattern", () => {
  const config = { specVersion: "1", nodes: [], rules: [] };
  const rule = { id: "custom-route", kind: "custom", label: "Custom destinations", nodeId: "direct" };
  const validate = (domains: string[], label = rule.label) =>
    validateNetworkRoutingConfig({ ...config, rules: [{ ...rule, domains, label }] });
  const patternError = (pattern: string, ruleName = rule.label) => ({
    code: "INVALID_ARGUMENT", message: "Invalid proxy route pattern.",
    details: { code: DETAIL_CODES.INVALID_PROXY_ROUTE_PATTERN, pattern, ruleName },
  });
  for (const pattern of ["", " https://example.invalid/path ", "*.bad domain", "2001:db8::z", "192.0.2.0/33"])
    assert.throws(() => validate([pattern]), patternError(pattern.trim()));
  for (const [pattern, preview] of [
    ["https://user:secret@bad.host/path?token=tok123#frag", "https://bad.host/path"],
    ["user:p@ss@bad host#tok123", "bad host"],
    ["https://bad.host?token=tok123@other.host", "https://bad.host"],
    ["x".repeat(80) + " bad", "x".repeat(64)],
  ]) assert.throws(() => validate([pattern]), patternError(preview));
  assert.throws(() => validate(["*."], ""), patternError("*.", rule.id));
  assert.deepEqual(validate(["Portal.Example.", "*.Example.Com", "192.0.2.1", "[2001:db8::1]", "192.0.2.0/24", "portal.example"]).rules[0].domains,
    ["portal.example", "*.example.com", "192.0.2.1", "2001:db8::1", "192.0.2.0/24"]);
  const node = { id: "proxy", name: "Proxy", protocol: "http", host: "https://example.invalid", port: 8080 };
  assert.throws(() => validateNetworkRoutingConfig({ ...config, nodes: [node] }), {
    code: "INVALID_ARGUMENT", message: "Expected a proxy hostname or IP address.",
  });
});

test("legacy identity permissions are readable, cleared on save, and never applied by identity resolution", () => {
  const ref = { identity: "daily" };
  for (const mode of ["read-only", "edits", "full-access"] as const) {
    const identity = localIdentity({ permissionMode: mode });
    assert.equal(identity.permissionMode, mode);
    assert.deepEqual(resolveIdentity([harness, identity], ref).options, {});
    const doc = identityDocument("daily", { ...identity.document, marketRecommendations: { model: "recommended", permissionMode: mode } });
    assert.deepEqual(doc, { specVersion: "1", harness: "local", marketRecommendations: { model: "recommended" } });
  }
  for (const permissionMode of ["inherit", "", "always", null, true])
    assert.equal(localIdentity({ permissionMode, marketRecommendations: { permissionMode } }).permissionMode, undefined);
  const catalog = [harness, localIdentity({ permissionMode: "full-access" })];
  assert.deepEqual(resolveIdentity(catalog, ref, { permissionMode: "read-only" }).options, { permissionMode: "read-only" });
  assert.deepEqual(resolveIdentity(catalog, ref, { permissionMode: "inherit" }).options, {});
  const invalid = resolveIdentity(catalog, ref, { permissionMode: "unknown" as ExecutionPermissionMode });
  assert.deepEqual(invalid.issues, [{ code: "FIELD_INVALID", severity: "error", details: { field: "permissionMode" } }]);
});
test("open JSON rejects nested credential fields while MCP bindings stay valid", () => {
  const mcp = { specVersion: "1", command: "notes", env: { TOKEN: { $secret: "mcp/notes/TOKEN" }, MODE: "local" } };
  assert.equal(parseJson("mcp", "notes", mcp).kind, "mcp");
  assert.equal(parseJson("mcp", "notes", { specVersion: "1", type: "http", url: "https://example.invalid",
    headers: { Authorization: { $secret: "mcp/notes/Authorization" } } }).kind, "mcp");
  const extension = { "x-extra": [{ env: { ApiKey: "fixture-value" } }] };
  for (const kind of ["identity", "workspace", "combination", "harness", "gateway", "mcp"] as const) {
    assert.throws(() => parseJson(kind, "notes", { ...(kind === "mcp" ? mcp : { specVersion: "1" }), ...extension }), (err: unknown) =>
      err instanceof Error && /Private credential field.*ApiKey/.test(err.message) && !err.message.includes("fixture-value"));
  }
});
test("managed accounts are exclusive with gateways and legacy login fields are ignored", () => {
  for (const [gateway, codes] of [["", ["FIELD_INVALID"]], ["next", ["GATEWAY_NOT_FOUND"]]] as const)
    assert.deepEqual(resolveIdentity([harness, localIdentity({ gateway })], { identity: "daily" }).issues.map(i => i.code), codes);
  assert.ok(resolveIdentity([harness], { harness: "local", identity: "daily" } as unknown as IdentityRef).issues.some(i => i.code === "FIELD_INVALID"));
  const isolated = localIdentity({ accountId: "work" }), native = { mode: "native" } as const;
  const route = { mode: "account", accountId: "work" } as const;
  assert.deepEqual(resolveIdentity([harness, isolated], { identity: "daily" }).issues, []);
  assert.deepEqual(resolveSessionRoute({ ...isolated, gateway: "gw1" }), { mode: "gateway", gatewayId: "gw1" });
  assert.deepEqual(resolveSessionRoute(isolated), route);
  const legacy = localIdentity({ login: { unused: true } });
  assert.equal(Object.hasOwn(legacy.document, "login"), false);
  for (const ref of [legacy, localIdentity({ login: "identity" }), undefined]) assert.deepEqual(resolveSessionRoute(ref), native);
  for (const options of [{ accountId: "work", gateway: " gw1 " }, { accountId: "../work" }])
    assert.throws(() => localIdentity(options), { code: "INVALID_ARGUMENT" });
  assert.ok(sameSessionRoute(route, route) && sameSessionRoute(undefined, native));
  for (const other of [{ ...route, accountId: "other" }, native]) assert.equal(sameSessionRoute(route, other), false);
  assert.equal(sameSessionRoute({ mode: "identity", identityId: "daily" }, native), false);
});
test("session routes accept the Core identity account-pool flag and preserve route priority", () => {
  const pooled: Pick<CoreIdentityItem, "accountPool"> = { accountPool: true };
  assert.deepEqual(resolveSessionRoute(pooled), { mode: "account-pool" });
  assert.deepEqual(resolveSessionRoute({ accountPool: false }), { mode: "native" });
  assert.deepEqual(resolveSessionRoute({ ...pooled, accountId: "work", gateway: " gw1 " }), { mode: "gateway", gatewayId: "gw1" });
  assert.deepEqual(resolveSessionRoute({ ...pooled, accountId: "work", gateway: " " }), { mode: "account-pool" });
  assert.deepEqual(resolveSessionRoute({ accountPool: false, accountId: "work" }), { mode: "account", accountId: "work" });
});
test("account-pool session routes parse and only match the same mode", () => {
  const pooled = { mode: "account-pool" } as const;
  assert.deepEqual(parseSessionRoute(pooled), pooled);
  assert.equal(sameSessionRoute(pooled, pooled), true);
  for (const other of [{ mode: "native" }, { mode: "account", accountId: "work" }, { mode: "gateway", gatewayId: "gw1" }] as const) {
    assert.equal(sameSessionRoute(pooled, other), false);
    assert.equal(sameSessionRoute(other, pooled), false);
  }
});
test("tool resolution reports conflicts, preserves origins, and never throws for malformed selections", () => {
  const mcp = (id: string): Selection => ({ kind: "mcp", id });
  const tools = ["first", "same", "other"].map(id =>
    parseJson("mcp", id, { specVersion: "1", targetId: "shared", command: id === "other" ? "two" : "one" }));
  const combination = parseJson("combination", "daily", { specVersion: "1", name: "Daily", items: [mcp("first")] });
  const catalog: Resource[] = [...tools, combination];
  const issues = resolveTools(catalog, [{ kind: "combination", id: "daily" }, mcp("same"), mcp("other")]).issues;
  assert.deepEqual(issues, [{ code: "TOOL_CONFLICT", severity: "error",
    details: { target: "mcp:shared", sources: ["combination:daily/mcp:first", "mcp:same", "mcp:other"] } }]);
  assert.deepEqual(resolveTools(catalog, ["first", "other", "same"].map(mcp)).issues[0].details.sources,
    ["mcp:first", "mcp:other", "mcp:same"]);
  for (const selections of [[null, mcp("../escape")], null])
    assert.deepEqual(resolveTools([], selections as unknown as Selection[]).issues.map(i => i.code),
      (selections ?? [null]).map(() => "FIELD_INVALID"));
});
test("group members validate tools and instructions alongside the identity reference", () => {
  const member = { id: "lead", name: "Lead", role: "", harness: "local",
    instructions: "Check sources\nSummarize changes", tools: [{ kind: "combination", id: "daily" }] };
  const group = { specVersion: "1", name: "Team", leadMemberId: "lead", rules: "", members: [member] };
  assert.equal(validateGroup(group), group);
  assert.ok(RESERVED_GROUP_MEMBER_IDS.includes("all"));
  for (const cwd of [".", "repos/example", "repos/../example"]) {
    assert.equal(validateGroup({ ...group, members: [{ ...member, cwd }] }).members[0].cwd, cwd);
  }
  for (const cwd of ["/outside", "C:\\outside", "../outside", "repos/../.Hikoo/cache"]) {
    assert.throws(() => validateGroup({ ...group, members: [{ ...member, cwd }] }),
      { code: "INVALID_ARGUMENT", details: { code: "MEMBER_CWD_OUTSIDE_WORKSPACE", cwd } });
  }
  for (const patch of [{ identity: "daily" }, { harness: undefined }, { cwd: "../outside" },
    { instructions: 1 }, { tools: [{ kind: "skill", id: "../outside" }] }, { tools: "daily" }])
    assert.throws(() => validateGroup({ ...group, members: [{ ...member, ...patch }] }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => validateGroup({ ...group, leadMemberId: "absent" }));
});
test("configDigest uses UTF-16 lexicographical key order even for integer-like keys", () => {
  const expected = createHash("sha256").update('{"10":"ten","2":"two","a":1}').digest("hex");
  assert.equal(configDigest({ "2": "two", a: 1, "10": "ten" }), expected);
});
test("Skill preview and import report a missing SKILL.md entrypoint", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-spec-skill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source"), home = join(root, "home");
  await mkdir(source);
  await writeFile(join(source, "README.md"), "No entrypoint");
  const error = { code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.SKILL_MISSING_ENTRYPOINT } };
  await assert.rejects(inspectSkill(source, "demo"), error);
  await assert.rejects(putSkill(home, "demo", { directory: source }, {}), error);
  await assert.rejects(stat(join(home, "skills", "demo")), { code: "ENOENT" });
});

test("skill import and workspace freeze preserve bytes and execute permissions and recover backups", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "hikoo-spec-files-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const src = join(base, "src"), home = join(base, "home");
  await mkdir(src, { recursive: true });
  await writeFile(join(src, "SKILL.md"), "---\nname: Runner\ndescription: Runs script\n---\nBody\n");
  await writeFile(join(src, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  const imported = await putSkill(home, "runner", { directory: src }, {});
  // Windows files have no POSIX execute bit to preserve on import.
  if (process.platform !== "win32") assert.equal((await stat(join(imported.root, "run.sh"))).mode & 0o100, 0o100);
  const runs = workspacePaths(base).runs, { tools } = resolveTools([imported], [{ kind: "skill", id: imported.id }]);
  const frozen = await freezeTools(home, tools, runs);
  assert.equal(dirname(frozen.root), runs);
  assert.deepEqual(await readFile(join(frozen.skills[0].path, "SKILL.md")), await readFile(join(src, "SKILL.md")));
  // Windows files have no POSIX execute bit to preserve in the frozen copy.
  if (process.platform !== "win32") assert.equal((await stat(join(frozen.skills[0].path, "run.sh"))).mode & 0o100, 0o100);
  // Simulate crash between moving existing skill to backup and moving stage into place.
  await rename(join(home, "skills", "runner"), join(home, "skills", ".hikoo-previous-runner"));
  const { resources } = await readCatalog(home, ["skill"]);
  assert.deepEqual(resources.map(({ id, name }) => [id, name]), [["runner", "Runner"]]);
});
const gateway = (patch = {}, id = "test") =>
  validateGateway(id, { specVersion: "1", upstreamUrl: "https://api.example.com/v1", protocol: "openai-chat", ...patch });
test("gateway validation protects credentials and normalizes adapter and subscription destinations", () => {
  assert.throws(() => gateway({ apiKey: "sk-live-secret" }),
    (err: unknown) => err instanceof Error && /Private credential field/.test(err.message) && !err.message.includes("sk-live-secret"));
  assert.throws(() => gateway({ authHeader: "Host" }),
    { code: "INVALID_ARGUMENT", details: { code: "GATEWAY_FORBIDDEN_HEADER", header: "Host" } });
  assert.throws(() => gateway({ authHeader: "X-Custom-Key", headers: { "x-custom-key": "nope" } }),
    { code: "INVALID_ARGUMENT", details: { code: "GATEWAY_FORBIDDEN_HEADER", header: "x-custom-key" } });
  assert.throws(() => gateway({ headers: { Authorization: "nope" } }),
    { code: "INVALID_ARGUMENT", details: { code: "GATEWAY_FORBIDDEN_HEADER", header: "Authorization" } });
  assert.equal(isForbiddenGatewayHeader(" x-CUSTOM-key ", "X-Custom-Key"), true);
  assert.equal(isForbiddenGatewayHeader("X-Tenant", "X-Custom-Key"), false);
  const upper = gateway({ upstreamUrl: "https://api.example.com/v1/", authHeader: "X-Custom-Key", headers: { "X-Tenant": "t1" } });
  const lower = gateway({ authHeader: "x-custom-key", headers: { "x-tenant": "t1" } });
  assert.ok(isProviderGateway(upper) && isProviderGateway(lower)); assert.equal(upper.upstreamUrl, "https://api.example.com/v1");
  assert.equal(gatewayDestinationDigest(upper), gatewayDestinationDigest(lower));
  const digest = gatewayDestinationDigest(gateway());
  assert.equal(gatewayDestinationDigest(gateway({ adapter: "openrouter" })), digest);
  const proxy = gateway({ proxy: { mode: "custom", url: "socks5h://127.0.0.1:1080/" } });
  assert.ok(isProviderGateway(proxy)); assert.equal(proxy.proxy?.url, "socks5h://127.0.0.1:1080");
  assert.notEqual(gatewayDestinationDigest(proxy), digest);
  const subscription = { authMode: "subscription", protocol: "openai-responses" };
  const [a, b] = ["codex-cli", "opencode-cli"].map(subscriptionTarget => gateway({ ...subscription, subscriptionTarget }));
  assert.ok(isProviderGateway(a) && a.subscriptionTarget === "codex-cli");
  assert.notEqual(gatewayDestinationDigest(a), gatewayDestinationDigest(b));
  for (const patch of [{ proxy: { mode: "custom", url: "http://u:p@127.0.0.1:8080" } },
    { proxy: { mode: "custom", url: "http://127.0.0.1:8080", password: "pw" } },
    { proxy: { mode: "custom", url: "socks5://127.0.0.1" } }, subscription,
    { ...subscription, authMode: "api-key", subscriptionTarget: "codex-cli" }]) assert.throws(() => gateway(patch));
});
test("external gateway validates endpoint, Vault reference and group exclusion", () => {
  const doc = { specVersion: "1.1", entryKind: "external", protocol: "openai-responses",
    endpoint: "http://localhost:4444/v1/", apiKey: { $secret: "gateway/direct-models/apiKey" }, "x-team": true };
  const validate = (patch = {}) => validateGateway("direct-models", { ...doc, ...patch });
  const external = validate();
  assert.ok(isExternalGateway(external));
  assert.equal(external.endpoint, "http://localhost:4444/v1");
  assert.equal(external.document["x-team"], true);
  assert.equal(gatewayDestinationDigest(external), gatewayDestinationDigest(validate({ tags: ["test"] })));
  assert.notEqual(gatewayDestinationDigest(external), gatewayDestinationDigest(validate({ apiKey: undefined })));
  for (const patch of [{ endpoint: "https://user@example.org/v1" }, { endpoint: "https://example.org/v1#" },
    { apiKey: "fixture" }, { apiKey: { $secret: "gateway/another/apiKey" } }, { upstreamUrl: doc.endpoint },
    { "x-team": { password: "fixture" } }]) assert.throws(() => validate(patch));
  const group = validateGateway("team", { specVersion: "1", entryKind: "group", protocol: "openai-responses",
    routes: [{ gatewayId: external.id, enabled: false }] });
  assert.ok(isGatewayGroup(group));
  assert.ok(validateGatewayGroupCatalog(group, [external]).includes("ROUTE_EXTERNAL_UNSUPPORTED:direct-models"));
});
test("model groups validate routes and exclude failover tuning from the destination digest", () => {
  const p1 = gateway({ upstreamUrl: "https://a.example/v1" }, "p1");
  const p2 = gateway({ upstreamUrl: "https://b.example/v1", protocol: "anthropic-messages" }, "p2");
  const route = { gatewayId: "p1", model: "m1" };
  const group = (patch = {}, id = "team") =>
    validateGateway(id, { specVersion: "1", entryKind: "group", protocol: "openai-chat", routes: [route], ...patch });
  const a = group({ strategy: "priority", failover: { cooldownMs: 30_000, maxAttempts: 2 } });
  const b = group({ strategy: "round-robin", failover: { cooldownMs: 90_000, maxAttempts: 3 } });
  const c = group({ routes: [{ ...route, model: "m2" }] });
  const model = { id: "virtual", routes: [route] };
  assert.throws(() => group({ virtualModels: [model, model] }),
    { code: "INVALID_ARGUMENT", details: { code: "GATEWAY_DUPLICATE_VIRTUAL_MODEL", modelId: model.id } });
  assert.ok(isGatewayGroup(a) && isGatewayGroup(b) && isGatewayGroup(c));
  assert.equal(gatewayDestinationDigest(a), gatewayDestinationDigest(b));
  assert.notEqual(gatewayDestinationDigest(a), gatewayDestinationDigest(c));
  for (const patch of [{ routes: [{ gatewayId: "team" }] }, { routes: [route, route] },
    { routes: [{ ...route, apiKey: "sk-leak" }] }, { failover: { token: "tok-leak" } }])
    assert.throws(() => group(patch));
  const identity = (gateway: string) => parseJson("identity", "daily", { specVersion: "1", harness: "local", gateway });
  const ref = { identity: "daily" };
  assert.deepEqual(resolveIdentity([harness, p1, a, identity("team")], ref).issues, []);
  const virtual = group({ routes: undefined, virtualModels: [{ id: "auto", routes: [route, { gatewayId: "p2" }] }] });
  assert.ok(isGatewayGroup(virtual)); assert.deepEqual(virtual.routes, []);
  assert.deepEqual(resolveIdentity([harness, p1, p2, virtual, identity("team")], ref).issues, []);
  const broken = group({ routes: ["p2", "missing", "team"].map(gatewayId => ({ gatewayId })) }, "broken");
  const { issues } = resolveIdentity([harness, p1, p2, a, broken, identity("broken")], ref);
  assert.deepEqual(issues.map(({ code, details }) => [code, details.reasons]),
    [["GATEWAY_GROUP_INVALID", ["ROUTE_TARGET_NOT_FOUND:missing", "ROUTE_NESTED_GROUP:team"]]]);
});
