import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { isVortexError } from "@hikoo-core/ai-law-contracts";
import { patchGlobalHistorianConfig, readGroup, readUserTagsFile, validateNetworkRoutingConfig,
  writeGlobalHistorianConfig, writeGroup } from "@hikoo-core/ai-scroll-spec";
import { watchResources } from "../resource-watch.js";
import { createSecretaryDelegate } from "../secretary-delegate.js";
import { listenLoopback } from "./daemon-fixture.js";
import { owner, setupSessions, written } from "./session-fixture.js";

async function writeOpen(home: string, path: string, value: Record<string, unknown>) {
  const file = join(home, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
  return file;
}

test("external gateways serve sessions without a gateway plugin", { timeout: 15_000 }, async t => {
  const f = await setupSessions(t);
  const calls: unknown[] = [];
  const origin = await listenLoopback(t, createServer(async (req, res) => {
    calls.push([req.url, req.headers.authorization, req.headers["x-api-key"], await json(req)]);
    res.end(JSON.stringify(req.url?.endsWith("responses") ? { output_text: "ready" } : { content: [{ type: "text", text: "ready" }] }));
  }));
  const secretRef = "gateway/responses/apiKey", value = randomUUID();
  const protocols = ["openai-responses", "anthropic-messages"] as const;
  f.adapter.capabilities.supportedModelProtocols = [...protocols];
  const open = f.adapter.openSession.bind(f.adapter);
  f.adapter.openSession = async options => {
    const endpoint = options.modelEndpoint!;
    const responses = endpoint.protocol === "openai-responses";
    const response = await fetch(endpoint.baseUrl + (responses ? "/responses" : "/v1/messages"), {
      method: "POST", body: JSON.stringify({ model: options.model }),
      headers: responses ? { Authorization: `Bearer ${endpoint.apiKey}` } : { "x-api-key": endpoint.apiKey },
    });
    assert.equal(response.ok, true);
    await response.text();
    return open(options);
  };
  for (const [id, protocol] of [["responses", protocols[0]], ["messages", protocols[1]]] as const) {
    const apiKey = id === "responses" ? { $secret: secretRef } : undefined;
    await writeOpen(f.home, `gateways/${id}.json`, { specVersion: "1", entryKind: "external", protocol,
      endpoint: id === "responses" ? `${origin}/v1/` : origin, apiKey, defaultModel: "alias", models: [{ id: "alias", requestModel: "backend" }] });
    await writeOpen(f.home, `identities/${id}.json`, { specVersion: "1", harness: "local", gateway: id });
  }
  const team = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...team, members: [{ ...team.members[0], harness: undefined, identity: "messages" }] });
  await f.confirm();
  const keyTarget = { gatewayId: "responses", secretRef };
  const keyStatus = () => f.core("gateway.external.secrets.status", { gatewayIds: ["responses"] });
  const standalone = () => f.call<{ id: string }>("sessions.open", { identity: "responses", cwd: f.workspace });
  await assert.rejects(standalone(), { code: "FAILED_PRECONDITION", details: { code: "GATEWAY_KEY_MISSING", gatewayId: "responses" } });
  assert.deepEqual(await f.core("gateway.external.secrets.status", {}), [{ ...keyTarget, configured: false, destinationChanged: false }]);
  await assert.rejects(f.core("gateway.external.secrets.set", { gatewayId: "responses", value }, owner), { code: "FORBIDDEN" });
  await f.vault.confirm("legacy-fixture", "unused", { [secretRef]: value });
  assert.deepEqual(await keyStatus(), [{ ...keyTarget, configured: false, destinationChanged: true }]);
  assert.deepEqual(await f.core("gateway.external.secrets.set", { gatewayId: "responses", value }),
    { ...keyTarget, configured: true, destinationChanged: false });
  await t.test("standalone Anthropic and OpenAI HTTP, host completion, and the Vault", async () => {
    for (const { id: sessionId } of [await standalone(),
      await f.call<{ id: string }>("sessions.open", { identity: "messages", cwd: f.workspace })]) {
      await f.call("harness.closeSession", { sessionId });
    }
    assert.deepEqual(calls, [["/v1/responses", `Bearer ${value}`, undefined, { model: "backend" }],
      ["/v1/messages", undefined, "hikoo-external-no-key", { model: "backend" }]]);
    assert.deepEqual(await f.core("quota.get", { scope: "gateway", scopeId: "responses" }), { snapshot: null });
    for (const endpoint of [origin, `${origin}/v1/`]) {
      await writeOpen(f.home, "gateways/completion.json", { specVersion: "1", entryKind: "external",
        protocol: "anthropic-messages", endpoint, defaultModel: "backend" });
      const requestId = randomUUID();
      assert.equal(await f.core("host.text.complete", { requestId, gatewayId: "completion", systemPrompt: "Text only", prompt: "Ready?" }), "ready");
      assert.deepEqual((calls.at(-1) as unknown[]).slice(0, 3), ["/v1/messages", undefined, undefined]);
      assert.deepEqual(await f.core("host.text.cancel", { requestId }), { closed: true });
    }
  });
  await t.test("external gateway credentials are bound to their authorized destination", async () => {
    const gatewayId = "responses";
    const file = join(f.home, "gateways", `${gatewayId}.json`);
    const document = JSON.parse(await readFile(file, "utf8"));
    const received: unknown[] = [];
    const replacement = await listenLoopback(t, createServer(async (req, res) => {
      received.push([req.url, req.headers.authorization, await json(req)]);
      res.end(JSON.stringify({ output_text: "ready" }));
    }));
    await writeFile(file, JSON.stringify({ ...document, endpoint: `${replacement}/v1` }));
    assert.deepEqual(await keyStatus(), [{ ...keyTarget, configured: false, destinationChanged: true }]);
    const destinationChanged = (error: unknown) => isVortexError(error) && error.code === "FAILED_PRECONDITION" &&
      error.details?.code === "GATEWAY_KEY_DESTINATION_CHANGED" && error.details.gatewayId === gatewayId;
    const textMethod = "host.text.complete";
    const prompt = () => ({ gatewayId, requestId: randomUUID(), systemPrompt: "Text only", prompt: "Ready?" });
    const delegate = createSecretaryDelegate({ home: f.home, runtime: f.runtime,
      authority: { isOfficial: () => false, hasPrivilege: () => false },
      plugins: { inventory() {}, list() {}, installBundled() {}, setEnabled() {}, rollback() {} }, trackPluginCall: (_, pending) => pending,
      shellPeers: () => [], emit() {},
    });
    await assert.rejects(standalone(), destinationChanged);
    await assert.rejects(f.core(textMethod, prompt()), destinationChanged);
    await assert.rejects(delegate({ target: "core", method: textMethod, params: prompt() }, written), destinationChanged);
    assert.deepEqual(received, []);

    const renewed = randomUUID();
    assert.deepEqual(await f.core("gateway.external.secrets.set", { gatewayId, value: renewed }),
      { ...keyTarget, configured: true, destinationChanged: false });
    const renamed = { ...document, endpoint: `${replacement}/v1/`, name: "Renamed", description: "Edited", tags: ["label"],
      models: [{ id: "alias", requestModel: "new-model" }] };
    await writeFile(file, JSON.stringify(renamed));
    assert.deepEqual(await keyStatus(), [{ ...keyTarget, configured: true, destinationChanged: false }]);
    const { id: sessionId } = await standalone();
    await f.call("harness.closeSession", { sessionId });
    assert.deepEqual(received, [["/v1/responses", `Bearer ${renewed}`, { model: "new-model" }]]);
    await writeFile(file, JSON.stringify({ ...renamed, protocol: "anthropic-messages" }));
    assert.deepEqual(await keyStatus(), [{ ...keyTarget, configured: false, destinationChanged: true }]);
    assert.equal(await f.core("gateway.external.secrets.delete", { gatewayId }), true);
    assert.deepEqual(await keyStatus(), [{ ...keyTarget, configured: false, destinationChanged: false }]);
  });
  await t.test("project member Anthropic HTTP through its registered workspace", async () => {
    const { id: sessionId } = await f.call<{ id: string }>("sessions.openMember", { workspaceId: "project", memberId: "lead" });
    await f.call("harness.closeSession", { sessionId });
    assert.deepEqual(calls.at(-1), ["/v1/messages", undefined, "hikoo-external-no-key", { model: "backend" }]);
  });
});

test("host confirms a handwritten MCP and requires renewed approval after a digest change", async t => {
  const f = await setupSessions(t);
  const key = "mcp/notes/NOTES_KEY", value = randomUUID();
  const mcp = { specVersion: "1", command: process.execPath, env: { NOTES_KEY: { $secret: key } } };
  const file = await writeOpen(f.home, "mcp/notes.json", mcp);
  const skill = join(f.home, "skills", "demo", "SKILL.md");
  await mkdir(dirname(skill), { recursive: true });
  await writeFile(skill, "---\nname: Demo\ndescription: Test skill\n---\n\nTest skill.");
  await writeOpen(f.home, "identities/manual.json", { specVersion: "1", harness: "local", tools: [
    { kind: "mcp", id: "notes" }, { kind: "skill", id: "demo" },
  ] });
  await f.confirm();
  const params = { harnessId: "local", mcpId: "notes" };
  const preview = () => f.core<{ digest: string; approvalState: string }>("mcp.preview", params);
  const first = await preview();
  assert.equal(first.approvalState, "pending");
  await f.core("mcp.confirm", { ...params, digest: first.digest, values: { [key]: value } });
  assert.equal((await preview()).approvalState, "granted");
  const open = () => f.call<{ id: string }>("sessions.open", { identity: "manual", cwd: f.workspace });
  const { id: sessionId } = await open();
  const [server] = f.adapter.opened[0].mcpServers ?? [];
  assert.equal(server?.transport, "stdio");
  assert.equal(server.env?.NOTES_KEY, value);
  await f.call("harness.closeSession", { sessionId });
  await writeFile(file, JSON.stringify({ ...mcp, args: ["changed"] }));
  assert.equal((await preview()).approvalState, "changed");
  await assert.rejects(open(), { code: "FAILED_PRECONDITION" });
});

test("open-data writes preserve extensions and ignore the private archive index", { timeout: 8_000 }, async t => {
  const f = await setupSessions(t);
  const tags = { specVersion: "1", items: { "session:fixture": ["third-party"] }, "x-vendor": { rank: 1 } };
  const resource = { specVersion: "1", harness: "local", tags: ["open"], categories: ["Public"], "x-vendor": true };
  await writeOpen(f.home, "user-tags.json", tags);
  const identity = await writeOpen(f.home, "identities/manual.json", resource);
  const meta = { specVersion: "1", entries: { fixture: { "x-vendor": false } } };
  const metaFile = await writeOpen(f.home, "echoes/meta.json", meta);
  await mkdir(join(f.home, "knowledge"));
  const received = new Set<string>();
  let resolveChanges!: () => void;
  const changed = new Promise<void>(resolve => { resolveChanges = resolve; });
  const expected = ["user-tags/", "network-routing/", "historian/", "echoes/sources", "echoes/meta", "knowledge/note.md"];
  t.after(await watchResources(f.home, ({ kind, id }) => {
    received.add(`${kind}/${id ?? ""}`);
    if (expected.every(change => received.has(change))) resolveChanges();
  }, event => assert.ok(["identity", "workspace", "mcp", "gateway", "harness", "skill", "combination"].includes(event.kind))));
  const config = { specVersion: "1", defaultNodeId: "direct", "x-vendor": true,
    nodes: [{ id: "proxy", name: "Proxy", host: "proxy.example.org", protocol: "http", port: 8080, "x-vendor": 1 }],
    rules: [{ id: "rule", kind: "custom", label: "Rule", domains: ["example.org"], nodeId: "proxy", "x-vendor": 2 }] };
  await Promise.all([
    writeOpen(f.home, "network-routing.json", config),
    writeOpen(f.home, "historian.json", { specVersion: "1", "x-vendor": true }),
    writeOpen(f.home, "echoes/index.json", { index: [] }),
    writeOpen(f.home, "echoes/sources.json", { specVersion: "1" }),
    writeFile(metaFile, JSON.stringify({ ...meta, "x-edit": true })),
    writeFile(join(f.home, "knowledge/note.md"), "# Note\n"),
  ]);
  await f.resources.migrateLegacyUserTags();
  assert.deepEqual(JSON.parse(await readFile(identity, "utf8")), resource);
  assert.deepEqual(JSON.parse(await readFile(metaFile, "utf8")), { ...meta, "x-edit": true });
  assert.deepEqual(await f.core("tags.get", { kind: "session", id: "fixture" }), ["third-party"]);
  await f.core("tags.set", { kind: "session", id: "fixture", tags: ["updated"] });
  assert.deepEqual((await readUserTagsFile(f.home))["x-vendor"], tags["x-vendor"]);
  const tagPath = join(f.home, "user-tags.json");
  const beforeRename = await readFile(tagPath);
  const rename = { specVersion: "1", harness: "local", name: "Renamed" };
  await f.core("identities.save", { id: "manual", document: rename });
  assert.deepEqual(JSON.parse(await readFile(identity, "utf8")), { ...resource, name: rename.name });
  assert.deepEqual(await readFile(tagPath), beforeRename);
  await f.core("identities.userTags.set", { identity: "manual", userTags: ["Private label"] });
  assert.deepEqual(JSON.parse(await readFile(identity, "utf8")), { ...resource, name: rename.name });
  assert.deepEqual((await readUserTagsFile(f.home)).items["identity:manual"], ["Private label"]);
  const [{ "x-vendor": _node, ...node }] = config.nodes, [{ "x-vendor": _rule, ...rule }] = config.rules;
  await f.core("network.routing.save", { config: { specVersion: "1", defaultNodeId: "direct", nodes: [node], rules: [rule] } });
  const routing = JSON.parse(await readFile(join(f.home, "network-routing.json"), "utf8"));
  assert.deepEqual([routing["x-vendor"], routing.nodes[0]["x-vendor"], routing.rules[0]["x-vendor"]], [true, 1, 2]);
  assert.throws(() => validateNetworkRoutingConfig({ ...config, nodes: [{ ...node, uuid: "fixture" }] }), { code: "INVALID_ARGUMENT" });
  await patchGlobalHistorianConfig(f.home, { enabled: true });
  assert.equal(JSON.parse(await readFile(join(f.home, "historian.json"), "utf8"))["x-vendor"], true);
  const timeout = AbortSignal.timeout(4000);
  await new Promise<void>((resolve, reject) => {
    const onTimeout = () => reject(new Error(`Missed open-data events ${expected.filter(change => !received.has(change)).join(", ")}`));
    timeout.addEventListener("abort", onTimeout, { once: true });
    void changed.then(() => { timeout.removeEventListener("abort", onTimeout); resolve(); });
  });
  assert.equal(received.has("echoes/index"), false);
});

test("open writes and tag migration preserve future-version files byte for byte", async t => {
  const f = await setupSessions(t);
  const warnings = t.mock.method(console, "warn", (_message?: unknown) => {});
  const future = { specVersion: "2", "x-keep": { value: 123 } };
  const network = await writeOpen(f.home, "network-routing.json", { ...future, nodes: [], rules: [] });
  const historian = await writeOpen(f.home, "historian.json", { ...future, identityId: "future", autoIntervalMinutes: 7 });
  const tags = await writeOpen(f.home, "user-tags.json", { ...future, items: { "identity:future": ["private"] } });
  const identity = await writeOpen(f.home, "identities/future.json", { ...future, harness: "local", userTags: ["legacy"], category: "legacy" });
  const originals = await Promise.all([network, historian, tags, identity].map(path => readFile(path)));
  await assert.rejects(f.core("network.routing.save", { config: { specVersion: "1", nodes: [], rules: [] } }),
    { code: "FAILED_PRECONDITION", details: { path: network } });
  const rejectedHistorian = { code: "FAILED_PRECONDITION", details: { path: historian } };
  await assert.rejects(patchGlobalHistorianConfig(f.home, { enabled: true }), rejectedHistorian);
  await assert.rejects(writeGlobalHistorianConfig(f.home, { specVersion: "1", enabled: true, promptOnClose: false, autoIntervalMinutes: 0 }), rejectedHistorian);
  assert.equal(await f.resources.migrateLegacyUserTags(), false);
  assert.deepEqual(await Promise.all([network, historian, tags, identity].map(path => readFile(path))), originals);
  await writeOpen(f.home, "user-tags.json", { specVersion: "1", items: {} });
  assert.equal(await f.resources.migrateLegacyUserTags(), true);
  assert.deepEqual(await readFile(identity), originals[3]);
  assert.deepEqual(await f.core("tags.get", { kind: "identity", id: "future" }), []);
  assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[0]).includes(identity)));
});
