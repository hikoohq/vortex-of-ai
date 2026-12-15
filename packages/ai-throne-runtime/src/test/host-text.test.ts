import * as assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { forbidden, isVortexError, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { gatewayDestinationDigest, readResource, writeResource, type Gateway, type GatewayProtocol } from "@hikoo-core/ai-scroll-spec";
import { HostTextService } from "../host-text.js";
import type { PluginLease } from "../session-helpers.js";
import { SecretVault } from "../vault.js";
import { listenLoopback, temporaryDirectory } from "./daemon-fixture.js";

const MARKET_CALLER: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] };
const GATE_ID = "hikoo.gate-of-ai";

async function setupGate(t: TestContext, opts: {
  protocol?: GatewayProtocol; revokeReturns?: boolean | "throw";
  onRevoke?: () => Promise<void> | void;
  handler?: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => Promise<void> | void;
} = {}) {
  const protocol = opts.protocol ?? "openai-chat", gatewayId = "gw-main";
  const root = await temporaryDirectory(t, "vortex-host-text-");
  const home = join(root, "home"), priv = join(root, "private");
  await mkdir(priv, { recursive: true, mode: 0o700 });
  const vault = await SecretVault.open(priv);
  await writeResource(home, "gateway", gatewayId, { protocol, upstreamUrl: "http://127.0.0.1:11434/v1", authMode: "none", defaultModel: "test-model-1" });
  const gw = (await readResource(home, "gateway", gatewayId)) as Gateway;
  await vault.gatewayCommit(GATE_ID, { gatewayId, digest: gatewayDestinationDigest(gw) });

  const activeTokens = new Map<string, string>();
  const issued: RpcCallContext[] = [], revoked: RpcCallContext[] = [], bodies: Record<string, unknown>[] = [];
  let lastToken = "", lastUrl = "";
  const server = createServer(async (req, res) => {
    const raw = await text(req), body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const auth = typeof req.headers.authorization === "string"
      ? req.headers.authorization.replace(/^Bearer\s+/i, "") : String(req.headers["x-api-key"] ?? "");
    bodies.push(body);
    if (![...activeTokens.values()].includes(auth)) { res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}'); return; }
    if (opts.handler) { await opts.handler(req, body, res); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(
      protocol === "openai-chat" ? { choices: [{ message: { content: "把接口改动交给它，逐项核对回归与边界风险。" } }] }
        : protocol === "openai-responses" ? { output_text: "把日常委托交给它，拆出负责人与交付清单。" }
          : { content: [{ type: "text", text: "把产品想法交给三人组，交出可走查原型。" }] },
    ));
  });
  const origin = await listenLoopback(t, server);

  const leasePlugin = async (): Promise<PluginLease> => ({
    version: "0.3.1", release() {}, onExit: () => () => {},
    async call<T = unknown>(method: string, params: Record<string, unknown>, ctx: RpcCallContext): Promise<T> {
      if (ctx.callerKind !== "host" && !(ctx.callerKind === "plugin" && ctx.callerId === "vortex.core"))
        throw forbidden("Only vortex.core may manage gateway endpoint leases.");
      if (method === "gateway.issueEndpoint") {
        issued.push(ctx);
        const leaseId = randomUUID(), token = "hikoo-gw-" + randomBytes(16).toString("hex"), gid = String(params.gatewayId);
        activeTokens.set(leaseId, token); lastToken = token;
        const baseUrl = `${origin}/g/${gid}${protocol === "anthropic-messages" ? "" : "/v1"}`;
        lastUrl = protocol === "openai-chat" ? `${baseUrl}/chat/completions` : protocol === "openai-responses" ? `${baseUrl}/responses` : `${baseUrl}/v1/messages`;
        return { leaseId, endpoint: { providerId: GATE_ID, protocol, baseUrl, apiKey: token, defaultModelId: "test-model-1" } } as T;
      }
      if (method === "gateway.revokeEndpoint") {
        revoked.push(ctx);
        await opts.onRevoke?.();
        if (opts.revokeReturns === "throw") throw new Error("simulated revoke failure");
        const removed = activeTokens.delete(String(params.leaseId));
        return (opts.revokeReturns ?? removed) as T;
      }
      throw new Error("Unexpected method: " + method);
    },
  });
  const svc = new HostTextService({
    home, vault, allowed: c => c.callerKind === "host" || (c.callerKind === "plugin" && Boolean(c.callerPrivileges?.includes("market"))),
    gatewayProvider: () => GATE_ID, leasePlugin,
  });
  const probePostRevoke = () => fetch(lastUrl, {
    method: "POST",
    headers: protocol === "anthropic-messages" ? { "x-api-key": lastToken, "content-type": "application/json" } : { authorization: `Bearer ${lastToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "test-model-1" }),
  });
  return { home, vault, svc, leasePlugin, issued, revoked, bodies, activeTokens, probePostRevoke };
}

test("host.text validates access and uses tool-free gateway leases across all protocols", async t => {
  const chat = await setupGate(t), { home, vault, svc } = chat;
  for (const denied of [{ callerKind: "plugin", callerId: "hikoo.path-of-ai" } as RpcCallContext, { callerKind: "plugin", callerId: "hikoo.hand-of-ai" } as RpcCallContext, { callerKind: "ui", callerId: "hikoo.market" } as RpcCallContext, undefined]) {
    await assert.rejects(() => svc.status({}, denied), e => isVortexError(e) && e.code === "FORBIDDEN");
    await assert.rejects(() => svc.complete({ requestId: randomUUID(), systemPrompt: "s", prompt: "p" }, denied), e => isVortexError(e) && e.code === "FORBIDDEN");
    await assert.rejects(() => svc.cancel({ requestId: randomUUID() }, denied), e => isVortexError(e) && e.code === "FORBIDDEN");
  }
  for (const bad of [{ requestId: "not-uuid", systemPrompt: "s", prompt: "p" }, { requestId: randomUUID(), systemPrompt: " ", prompt: "p" }, { requestId: randomUUID(), systemPrompt: "s", prompt: "p", extra: 1 }])
    await assert.rejects(() => svc.complete(bad, MARKET_CALLER), e => isVortexError(e) && e.code === "INVALID_ARGUMENT");
  const noProvider = new HostTextService({ home, vault, allowed: () => true });
  assert.equal((await noProvider.status({}, MARKET_CALLER)).available, false);
  await assert.rejects(() => noProvider.complete({ requestId: randomUUID(), systemPrompt: "s", prompt: "p" }, MARKET_CALLER),
    e => isVortexError(e) && e.code === "FAILED_PRECONDITION" && e.details?.code === "TOOL_FREE_SUMMARIZER_UNAVAILABLE");
  for (const protocol of ["openai-chat", "openai-responses", "anthropic-messages"] as const) {
    const f = protocol === "openai-chat" ? chat : await setupGate(t, { protocol });
    const direct = await f.leasePlugin();
    await assert.rejects(() => direct.call("gateway.issueEndpoint", { gatewayId: "gw-main", targetId: "host-text-complete" }, MARKET_CALLER),
      e => isVortexError(e) && e.code === "FORBIDDEN");
    assert.deepEqual([(await f.svc.status({}, MARKET_CALLER)).available, (await f.svc.status({}, MARKET_CALLER)).protocol], [true, protocol]);
    const text = await f.svc.complete({ requestId: randomUUID(), systemPrompt: "只输出纯文本", prompt: "代码审校员" }, MARKET_CALLER);
    assert.ok(typeof text === "string" && text.length >= 8);
    assert.deepEqual([f.issued, f.revoked], [[{ callerKind: "plugin", callerId: "vortex.core" }], [{ callerKind: "plugin", callerId: "vortex.core" }]]);
    assert.equal("tools" in f.bodies[0], false);
    assert.equal(f.activeTokens.size, 0);
    assert.equal((await f.probePostRevoke()).status, 401);
  }
});

test("host.text.cancel, BUSY, upstream errors, and revoke failures report accurate lease closure", async t => {
  for (const stage of ["request", "revoke"]) for (const closed of [true, false]) {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(r => { entered = r; }), held = new Promise<void>(r => { release = r; });
    const f = await setupGate(t, stage === "revoke"
      ? { revokeReturns: closed ? true : "throw", onRevoke: () => { entered(); return held; } }
      : { revokeReturns: closed ? undefined : "throw",
        handler: async (_req, _body, res) => { entered(); await new Promise<void>(r => res.on("close", r)); } });
    const requestId = randomUUID(), pending = f.svc.complete({ requestId, systemPrompt: "s", prompt: "p" }, MARKET_CALLER);
    await started;
    const rejected = assert.rejects(pending, e => isVortexError(e) && e.details?.code === "TEXT_COMPLETE_CANCELLED" && e.details?.closed === closed);
    const cancellation = f.svc.cancel({ requestId }, MARKET_CALLER);
    release();
    assert.deepEqual(await cancellation, { closed });
    await rejected;
    if (stage === "request") {
      if (closed) assert.equal((await f.probePostRevoke()).status, 401);
      assert.deepEqual(await f.svc.cancel({ requestId: randomUUID() }, MARKET_CALLER), { closed: false });
    }
  }
  let hit!: () => void;
  const reached = new Promise<void>(r => { hit = r; });
  const errGate = await setupGate(t, { handler: async (_req, _b, res) => { hit(); await new Promise(r => setTimeout(r, 40)); res.writeHead(500).end('{"error":"fail"}'); } });
  const reqId = randomUUID(), p1 = errGate.svc.complete({ requestId: reqId, systemPrompt: "s", prompt: "p" }, MARKET_CALLER);
  await reached;
  await assert.rejects(() => errGate.svc.complete({ requestId: reqId, systemPrompt: "s", prompt: "p" }, MARKET_CALLER), e => isVortexError(e) && e.code === "BUSY");
  await assert.rejects(() => p1, e => isVortexError(e) && e.details?.code === "GATEWAY_UPSTREAM_ERROR" && e.details?.status === 500 && e.details?.closed === true);
  assert.equal((await errGate.probePostRevoke()).status, 401);
  assert.deepEqual(await errGate.svc.cancel({ requestId: reqId }, MARKET_CALLER), { closed: true });
  for (const mode of ["throw", false] as const) {
    const f = await setupGate(t, { revokeReturns: mode }), id = randomUUID();
    await assert.rejects(() => f.svc.complete({ requestId: id, systemPrompt: "s", prompt: "p" }, MARKET_CALLER),
      e => isVortexError(e) && e.details?.code === "GATEWAY_LEASE_REVOKE_UNCONFIRMED" && e.details?.closed === false);
    assert.deepEqual(await f.svc.cancel({ requestId: id }, MARKET_CALLER), { closed: false });
  }
  const f503 = await setupGate(t, { revokeReturns: "throw", handler: (_r, _b, res) => { res.writeHead(503).end('{"error":"down"}'); } }), id503 = randomUUID();
  await assert.rejects(() => f503.svc.complete({ requestId: id503, systemPrompt: "s", prompt: "p" }, MARKET_CALLER),
    e => isVortexError(e) && e.details?.code === "GATEWAY_UPSTREAM_ERROR" && e.details?.status === 503 && e.details?.closed === false);
});
