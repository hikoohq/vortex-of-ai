import * as assert from "node:assert/strict";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { json, text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { PROXY_NODE_DIRECT, type NetworkEgressEndpoint, type NetworkRoutingConfig, type UserTagsStoreFile,
  type WorkspaceServicesRpc } from "@hikoo-core/ai-law-contracts";
import { EgressProxyServer } from "@hikoo-core/ai-tide-core/net";
import { createWorkspace, readSessionIndex, readUserTagsFile, readWorkspaceFile, writeNetworkRoutingConfig, writeResource,
  writeWorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { listenLoopback } from "./daemon-fixture.js";
import { setupSessions, owner } from "./session-fixture.js";

async function upstream(t: TestContext, label: string) {
  return listenLoopback(t, createServer((req, res) => res.end(JSON.stringify([label, req.url, req.headers["proxy-authorization"]]))));
}

function through(endpoint: string, target: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(endpoint, { path: target, agent: false, headers: { "Proxy-Authorization": "discard-inbound" } },
      res => { void json(res).then(resolve, reject); });
    req.once("error", reject);
    req.end();
  });
}

function proxyDecision(endpoint: string, target: string, connect = false) {
  return new Promise<{ status?: number; denial?: string }>((resolve, reject) => {
    const result = (res: IncomingMessage) => ({
      status: res.statusCode, denial: res.headers["x-hikoo-sandbox-deny"] as string | undefined,
    });
    const req = request(endpoint, { path: connect ? new URL(target).host : target, agent: false,
      method: connect ? "CONNECT" : "GET" }, res => { res.resume(); resolve(result(res)); });
    req.once("connect", (res, socket) => { socket.destroy(); resolve(result(res)); });
    req.once("error", reject).end();
  });
}

test("loopback egress rejects origin-form and accepts forward HTTP and CONNECT", async t => {
  const origin = await upstream(t, "fixture");
  const proxy = new EgressProxyServer({
    getConfig: () => ({ specVersion: "1", nodes: [], rules: [], defaultNodeId: PROXY_NODE_DIRECT }),
    resolveNode: () => PROXY_NODE_DIRECT,
    resolveAuth: () => undefined,
  });
  t.after(() => proxy.dispose());
  const endpoint = await proxy.start();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(endpoint, { path: "/probe", agent: false }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("error", reject).end();
  });
  assert.equal(status, 400);
  assert.deepEqual(await through(endpoint, origin + "/probe"), ["fixture", "/probe", null]);
  const host = new URL(origin).host;
  const tunnel = await new Promise<string>((resolve, reject) => {
    const req = request(endpoint, { method: "CONNECT", path: host, agent: false });
    req.once("error", reject).once("connect", (res, socket) => {
      assert.equal(res.statusCode, 200);
      socket.write("GET /tunnel HTTP/1.1\r\nHost: " + host + "\r\nConnection: close\r\n\r\n");
      void text(socket).then(resolve, reject);
    }).end();
  });
  assert.match(tunnel, /fixture.*\/tunnel/);
});

test("a resumed workspace scope uses live port approvals and shares the proxy decision for HTTP and CONNECT", async t => {
  const f = await setupSessions(t);
  Object.assign(f.adapter, { kind: "desktop" });
  const upstreamUrl = await upstream(t, "policy"), { port } = new URL(upstreamUrl);
  const workspace = (await readWorkspaceFile(f.workspace))!;
  const config: NetworkRoutingConfig = { specVersion: "1", nodes: [{ id: "fixture", name: "Fixture", protocol: "http",
    host: "127.0.0.1", port: Number(port) }], rules: [], defaultNodeId: "fixture", allowedDomains: ["global.invalid"],
    blockedDomains: ["blocked.invalid"] };
  const savePolicy = (patch: NonNullable<typeof workspace.sandbox>) =>
    writeWorkspaceFile(f.workspace, { ...workspace, sandbox: { localPortMode: "restricted", allowedDomains: ["workspace.invalid", "blocked.invalid"], ...patch } });
  await f.confirm();
  await writeNetworkRoutingConfig(f.home, config);
  await savePolicy({});
  const input = { harness: "local", cwd: f.workspace, relayThreadId: "relay", permissionMode: "edits",
    sandbox: { scope: "workspace", workspaceId: "project" } };
  const open = await f.call<{ id: string; recordId: string }>("sessions.open", input);
  const endpoint = () => f.adapter.opened.at(-1)!.environment!.env!.HTTP_PROXY;
  assert.equal(f.adapter.opened.at(-1)?.permissionMode, "edits");
  assert.equal(await readSessionIndex(f.workspace, "lead"), undefined);
  assert.deepEqual(await f.resources.activeInWorkspace({ workspaceId: "project" }, owner), [{ recordId: open.recordId, cwd: f.workspace }]);
  for (const connect of [false, true]) {
    assert.deepEqual(await proxyDecision(endpoint(), upstreamUrl, connect), { status: 403, denial: "local-port-restricted" });
    assert.deepEqual(await proxyDecision(endpoint(), "http://blocked.invalid:443", connect), { status: 403, denial: "domain-blocked" });
    assert.deepEqual(await proxyDecision(endpoint(), "http://global.invalid:443", connect), { status: 403, denial: "domain-not-allowed" });
  }
  assert.deepEqual(await through(endpoint(), "http://workspace.invalid/check"), ["policy", "http://workspace.invalid/check", null]);
  await f.core("workspace.ports.register", { workspaceId: "project", serviceId: "fixture", port: Number(port) });
  assert.deepEqual(await through(endpoint(), upstreamUrl), ["policy", "/", null]);
  assert.equal((await proxyDecision(endpoint(), upstreamUrl, true)).status, 200);
  await f.core("workspace.ports.release", { workspaceId: "project", serviceId: "fixture" });
  const otherRoot = join(f.workspace, "other-workspace");
  await mkdir(otherRoot);
  await createWorkspace(f.home, { id: "other", name: "Other", rootPath: otherRoot, repos: [] });
  await f.core("workspace.ports.register", { workspaceId: "other", serviceId: "fixture", port: Number(port) });
  for (const connect of [false, true])
    assert.deepEqual(await proxyDecision(endpoint(), upstreamUrl, connect), { status: 403, denial: "local-port-restricted" });
  const managed = { workspaceId: "project", serviceId: "web" };
  await f.core("workspace.services.save", { workspaceId: managed.workspaceId, services: [{ id: managed.serviceId, name: "Web",
    command: [process.execPath, "-e",
      'require("node:http").createServer((_req, res) => res.end(JSON.stringify("managed"))).listen(+process.env.PORT, "127.0.0.1")'],
  }] });
  const { lease } = await f.core<WorkspaceServicesRpc["workspace.services.start"]["result"]>("workspace.services.start", managed);
  assert.equal(await through(endpoint(), lease.url), "managed");
  assert.equal((await proxyDecision(endpoint(), lease.url, true)).status, 200);
  await f.core("workspace.services.stop", managed);
  assert.deepEqual(await proxyDecision(endpoint(), lease.url), { status: 403, denial: "local-port-restricted" });
  await f.call("harness.closeSession", { sessionId: open.id });
  const resumed = await f.call<{ id: string }>("sessions.resume", { recordId: open.recordId });
  assert.deepEqual(await proxyDecision(endpoint(), upstreamUrl), { status: 403, denial: "local-port-restricted" });
  await savePolicy({ allowedLocalPorts: [Number(port)], egressMode: "offline" });
  assert.deepEqual(await through(endpoint(), upstreamUrl), ["policy", "/", null]);
  assert.deepEqual(await proxyDecision(endpoint(), "http://workspace.invalid:443", true), { status: 403, denial: "egress-offline" });
  await f.call("harness.closeSession", { sessionId: resumed.id });
});

test("a migrated disabled proxy cannot be selected until enabled", async t => {
  const gate = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" } as const;
  const { core, home } = await setupSessions(t, { pluginId: gate.callerId });
  await writeFile(join(home, "gateway-settings.json"), JSON.stringify({ specVersion: "1",
    defaultProxy: { enabled: false, url: "http://proxy.example.org:8080" } }));
  const config = await core<NetworkRoutingConfig>("network.routing.get", {}, owner);
  const [node] = config.nodes;
  assert.equal(node.enabled, false);
  const save = (patch: Partial<NetworkRoutingConfig>) => core("network.routing.save", { ...config, ...patch }, gate);
  const rule = { kind: "custom" as const, id: "r", label: "r", domains: ["test.org"], nodeId: node.id };
  await assert.rejects(save({ defaultNodeId: node.id }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(save({ rules: [rule] }), { code: "INVALID_ARGUMENT" });
  await save({ rules: [{ ...rule, enabled: false }] });
  await save({ nodes: [{ ...node, enabled: true }], defaultNodeId: node.id });
});

test("migrated proxy credentials stay in the Vault while a pinned endpoint follows saves", async (t) => {
  const official = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" } as const;
  const { core, vault, home } = await setupSessions(t, { pluginId: official.callerId });
  const first = await upstream(t, "first"), second = await upstream(t, "second");
  const auth = { username: "demo", password: "fixture-secret" };
  await writeFile(join(home, "gateway-settings.json"), JSON.stringify({ specVersion: "1",
    defaultProxy: { enabled: true, url: first } }));
  await vault.set("plugins/hikoo.gate-of-ai/proxy:_default", JSON.stringify(auth), official);
  const config = await core<NetworkRoutingConfig>("network.routing.get", {}, owner);
  const saveMirror = (marketMirrorUrl: string) => core<NetworkRoutingConfig>("network.routing.save", { ...config, marketMirrorUrl }, official);
  for (const host of ["x.localhost", "127.0.0.1", "169.254.1.1", "100.64.4.2", "[::1]", "[fc00::1]", "[::ffff:192.168.1.1]"])
    await assert.rejects(saveMirror("https://" + host), { code: "INVALID_ARGUMENT" });
  assert.equal((await saveMirror("https://mirror.example/market/")).marketMirrorUrl, "https://mirror.example/market/");
  assert.equal((await saveMirror("")).marketMirrorUrl, undefined);
  const [node] = config.nodes;
  assert.equal(config.defaultNodeId, node.id);
  assert.equal(node.hasAuth, true);
  assert.equal(vault.decrypt("proxy-node/" + node.id), JSON.stringify(auth));
  assert.ok(!(await readFile(join(home, "network-routing.json"), "utf8")).includes(auth.password));
  const params = { nodeId: node.id };
  await assert.rejects(core("network.nodes.revealSecret", params, owner), { code: "FORBIDDEN" });
  assert.deepEqual(await core("network.nodes.revealSecret", params, official), { ...params, hasAuth: true, ...auth, uuid: null });
  const route = () => core<NetworkEgressEndpoint>("network.egress.endpoint", params, owner);
  const endpoint = await route(), destination = "http://upstream.invalid/probe";
  const authorization = "Basic " + Buffer.from(auth.username + ":" + auth.password).toString("base64");
  assert.deepEqual(await through(endpoint.url, destination), ["first", destination, authorization]);
  await core("network.routing.save", { config: { ...config, nodes: [{ ...node, port: Number(new URL(second).port) }] } }, official);
  assert.equal((await route()).url, endpoint.url);
  assert.deepEqual(await through(endpoint.url, destination), ["second", destination, authorization]);
  assert.deepEqual(await through(endpoint.url, first + "/local"), ["first", "/local", null]);
  await assert.rejects(core("network.egress.endpoint", {}, { callerId: "member", callerKind: "member" }), { code: "FORBIDDEN" });
});

test("gateway commit batches credential changes and restores tags on a Vault write failure", async t => {
  const gate = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" } as const;
  const { core, home, privateRoot, vault } = await setupSessions(t, { pluginId: gate.callerId });
  const gatewayId = "provider", tagKey = `gateway:${gatewayId}`;
  const commit = (patch: Record<string, unknown>) => core("gateway.commit", { gatewayId, ...patch }, gate);
  const key = `plugins/${gate.callerId}/${gatewayId}`, management = `plugins/${gate.callerId}/management-key:${gatewayId}`;
  const proxy = `plugins/${gate.callerId}/proxy:${gatewayId}`;
  await commit({ apiKey: "old-key", managementKey: "old-management", proxyAuth: { username: "old", password: "fixture" }, digest: "old" });
  const oldTags = ["legacy ".repeat(7).trim()];
  await writeFile(join(home, "user-tags.json"), JSON.stringify({ specVersion: "1", items: { [tagKey]: oldTags } }));
  const patch = { apiKey: "new-key", managementKey: null, proxyAuth: null, userTags: ["tag"], digest: "new" };
  const file = join(privateRoot, "vault.json");
  await rename(file, file + ".old");
  await mkdir(file);
  try { await assert.rejects(commit(patch)); }
  finally { await rmdir(file); await rename(file + ".old", file); }
  assert.deepEqual((await readUserTagsFile(home)).items[tagKey], oldTags);
  assert.deepEqual([vault.readOwn(key, gate), vault.readOwn(management, gate), JSON.parse(vault.readOwn(proxy, gate))],
    ["old-key", "old-management", { username: "old", password: "fixture" }]);
  await commit(patch);
  assert.deepEqual((await readUserTagsFile(home)).items[tagKey], ["tag"]);
  assert.equal(vault.readOwn(key, gate), "new-key");
  assert.ok(vault.status([management, proxy], gate).every(value => !value.configured));
});

test("sidecar tags keep category reads official and serialize independent edits", async (t) => {
  const { core, home } = await setupSessions(t);
  const identity = { kind: "identity", id: "demo" }, outsider = { callerKind: "plugin", callerId: "example.other" } as const;
  await writeFile(join(home, "user-tags.json"), JSON.stringify({ specVersion: "1", items: {}, categories: { "identity:demo": ["old"] } }));
  assert.deepEqual(await core("tags.get", identity, outsider), []);
  assert.deepEqual(await core("tags.get", identity, owner), ["old"]);
  await assert.rejects(core("tags.set", { ...identity, tags: [] }, outsider), { code: "FORBIDDEN" });
  await Promise.all([
    core("tags.set", { ...identity, tags: [] }),
    core("tags.set", { kind: "proxy-node", id: "named", tags: [" team ", "team"] }),
  ]);
  assert.deepEqual(await core<UserTagsStoreFile>("tags.list", {}, outsider),
    { specVersion: "1", items: { "identity:demo": [], "proxy-node:named": ["team"] } });
  assert.deepEqual(await core("tags.get", identity, outsider), []);
  assert.deepEqual((await core<UserTagsStoreFile>("tags.list", {})).categories, { "identity:demo": [], "proxy-node:named": [] });
});

test("tool-free Harness sessions use separate loopback leases that close with each session", async (t) => {
  const { call, home, workspace, confirm, adapter } = await setupSessions(t);
  await confirm();
  await writeResource(home, "identity", "historian", { harness: "local", tools: [{ kind: "mcp", id: "missing" }] });
  const input = { identity: "historian", cwd: workspace };
  await assert.rejects(call("sessions.open", input), { code: "FAILED_PRECONDITION" });
  const open = () => call<{ id: string; recordId: string }>("sessions.open", { ...input, omitTools: true });
  const first = await open(), second = await open();
  const [a, b] = adapter.opened.map(({ environment, mcpServers, omitTools }) => {
    assert.equal(omitTools, true);
    assert.deepEqual(mcpServers, []);
    assert.equal(environment?.env?.NODE_USE_ENV_PROXY, "1");
    assert.equal(environment?.env?.https_proxy, environment?.env?.HTTP_PROXY);
    return environment!.env!.HTTP_PROXY;
  });
  assert.notEqual(a, b);
  const origin = await upstream(t, "local");
  assert.deepEqual(await through(a, origin), ["local", "/", null]);
  await call("harness.closeSession", { sessionId: first.id });
  await assert.rejects(through(a, origin), { code: "ECONNREFUSED" });
  assert.deepEqual(await through(b, origin), ["local", "/", null]);
  await call("harness.closeSession", { sessionId: second.id });
  const resumed = await call<{ id: string }>("sessions.resume", { recordId: first.recordId });
  assert.equal(adapter.opened.at(-1)?.omitTools, true);
  await call("harness.closeSession", { sessionId: resumed.id });
});
