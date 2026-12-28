import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { GatewayAuthorizedSubscription, GatewayAuthStatus, HarnessSubscriptionProfile, RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { gatewayDestinationDigest, writeResource } from "@hikoo-core/ai-scroll-spec";
import type { GatewayStatusEntry } from "../vault.js";
import { listenLoopback } from "./daemon-fixture.js";
import { host, setupSessions } from "./session-fixture.js";

test("gateway OAuth uses the saved subscription, rotates Vault tokens and revokes on logout", { timeout: 12_000 }, async (t) => {
  const exchanges: URLSearchParams[] = [], revocations: string[] = [], authorization: URL[] = [], events: unknown[] = [];
  const idToken = "x." + Buffer.from('{"email":"account@example.invalid"}').toString("base64url") + ".x";
  let issuer: string, scope: string | undefined, revokeStatus: number | "hang" = 200, tunnels = 0, refreshes = 0, refreshStatus = 200;
  const oidc = createServer(async (req, res) => {
    assert.equal(req.headers["proxy-authorization"], undefined);
    if (req.url === "/.well-known/openid-configuration") return res.end(JSON.stringify({
      authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", revocation_endpoint: issuer + "/revoke",
    }));
    const form = new URLSearchParams(await text(req));
    if (req.url === "/revoke") {
      revocations.push(form.get("token")!);
      if (revokeStatus !== "hang") res.writeHead(revokeStatus).end();
      return;
    }
    if (req.url !== "/token") return res.writeHead(404).end();
    if (form.get("grant_type") === "authorization_code") {
      exchanges.push(form);
      return res.end(JSON.stringify({ access_token: "access-0", refresh_token: "refresh-0", expires_in: 30, id_token: idToken, scope }));
    }
    await delay(45);
    if (refreshStatus !== 200)
      return res.writeHead(refreshStatus).end('{"error":"refresh_token_expired","error_description":"fixture-secret"}');
    assert.deepEqual([form.get("refresh_token"), form.get("resource")], ["refresh-" + refreshes, baseUrl]);
    refreshes++;
    res.end(JSON.stringify({ access_token: "access-" + refreshes, refresh_token: "refresh-" + refreshes, expires_in: 3600 }));
  }).on("connect", (req, socket) => {
    assert.equal(req.url, new URL(issuer).host);
    assert.equal(req.headers["proxy-authorization"], "Basic cHJveHktdXNlcjpwcm94eS1wYXNzd29yZA==");
    tunnels++;
    const upstream = createConnection((oidc.address() as AddressInfo).port, "127.0.0.1");
    upstream.once("close", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("close", () => upstream.destroy()).pipe(upstream).pipe(socket);
  });
  issuer = await listenLoopback(t, oidc);
  const proxy = { mode: "default", url: issuer, auth: { username: "proxy-user", password: "proxy-password" } };
  const official: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" };
  let openerFailed!: () => void;
  const auth = { openBrowser: async (url: string, _id: string, monitor: { onFailure(): void }) => {
    openerFailed = monitor.onFailure;
    authorization.push(new URL(url));
    return true;
  }, emit: (event: unknown) => events.push(event) };
  const { home, vault, core, adapter } = await setupSessions(t, { pluginId: official.callerId, auth });
  const baseUrl = issuer + "/v1", gatewayId = "subscription", dynamicClientId = "dynamic_agent_client", clientId = "oaiapp_fixture";
  const profile: HarnessSubscriptionProfile = { issuer, baseUrl: baseUrl + "/", protocols: ["openai-responses"],
    scopes: ["openid", "offline_access", "inference"], requiredScopes: ["inference"],
    resource: baseUrl, dynamicClientId, clientName: "Hikoo", supportsQuota: false };
  Object.assign(adapter, { capabilities: { ...adapter.capabilities, subscriptionOAuth: true }, subscriptionProfile: profile });
  const config = { upstreamUrl: profile.baseUrl, protocol: "openai-responses",
    authMode: "subscription", subscriptionTarget: adapter.targetId } as const;
  const diskDigest = gatewayDestinationDigest(config), status = () => core<GatewayAuthStatus>("gateway.auth.status", { gatewayId }, official);
  const start = (outlet: unknown = proxy) => core<{ flowId: string }>("gateway.auth.start", { gatewayId, proxy: outlet, issuer: "ignored" }, official);
  const batch = () => core<GatewayStatusEntry[]>("gateway.status", { gatewayIds: [gatewayId] }, official);
  const authorize = (extra = {}) => core<GatewayAuthorizedSubscription>("gateway.authorizeSubscription", { gatewayId, diskDigest, ...extra }, official);
  const fails = (code: string, reason?: string) => ({ code: "FAILED_PRECONDITION", details: { code, gatewayId, ...(reason ? { reason } : {}) } });
  const callback = (id: string, state?: string, host?: string) => {
    const query = authorization.at(-1)!.searchParams, url = new URL(query.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: state ?? query.get("state")!, client_id: id, code: "code" }).toString();
    return new Promise<number | undefined>((resolve, reject) => {
      request(url, { ...(host && { headers: { host } }), agent: false }, response => {
        response.resume();
        resolve(response.statusCode);
      }).once("error", reject).end();
    });
  };
  await assert.rejects(status(), { code: "NOT_FOUND" });
  await writeResource(home, "gateway", gatewayId, config);
  await assert.rejects(authorize(), fails("LOGIN_REQUIRED"));
  for (const caller of [{ callerKind: "plugin", callerId: "example.third" }, { callerKind: "member", callerId: "lead" }] as const)
    for (const method of ["gateway.authorizeSubscription", ...["status", "start", "cancel", "logout"].map(method => "gateway.auth." + method)])
      await assert.rejects(core(method, { gatewayId, providerId: official.callerId }, caller), { code: "FORBIDDEN" });
  const direct = await start({ mode: "direct" });
  assert.deepEqual([tunnels, (await status()).pendingFlow?.flowId], [0, direct.flowId]);
  const firstOpenerFailed = openerFailed;
  await assert.rejects(start(), { code: "BUSY" });
  assert.equal(await callback(clientId, undefined, "invalid.example"), 403);
  assert.equal(await callback(clientId, "bad-state"), 400);
  assert.equal(await callback(dynamicClientId), 400);
  assert.deepEqual([vault.oauthHas("gateway", gatewayId), exchanges.length], [false, 0]);
  await start();
  firstOpenerFailed();
  assert.ok((await status()).pendingFlow);
  const query = authorization.at(-1)!.searchParams;
  assert.deepEqual(["client_id", "agent_name_hint", "resource", "code_challenge_method"].map(key => query.get(key)),
    [dynamicClientId, profile.clientName, baseUrl, "S256"]);
  const hostId = vault.oauthRead("host", "ext-agent-host-id");
  assert.match(hostId, /^urn:uuid:/);
  assert.deepEqual(authorization.map(url => url.searchParams.get("ext_agent_host_id")), [hostId, hostId]);
  assert.equal(await callback(clientId), 200);
  assert.equal(createHash("sha256").update(exchanges[0].get("code_verifier")!).digest("base64url"), query.get("code_challenge"));
  assert.deepEqual([exchanges[0].get("client_id"), exchanges[0].get("resource")], [clientId, baseUrl]);
  assert.deepEqual(events.at(-1), { gatewayId, state: "logged-in" });
  assert.deepEqual([tunnels > 0, await batch()],
    [true, [{ gatewayId, confirmedDigest: null, apiKeyConfigured: false, subscriptionAuthorized: true }]]);
  await writeResource(home, "gateway", gatewayId, { upstreamUrl: issuer + "/other" });
  assert.deepEqual(await status(), { supported: false, state: "unsupported", reason: "SUBSCRIPTION_DESTINATION_MISMATCH" });
  await assert.rejects(authorize(), fails("SUBSCRIPTION_DESTINATION_MISMATCH"));
  await writeResource(home, "gateway", gatewayId, config);
  const results = await Promise.all([authorize({ diskDigest: "stale", expectedLeaseDigest: "stale" }), authorize()]);
  const expected = { authorized: true, baseUrl, accessToken: "access-1", expiresAt: results[0].expiresAt };
  assert.deepEqual([refreshes, ...results], [1, expected, expected]);
  const forced = () => authorize({ forceRefresh: true, proxy });
  refreshStatus = 503;
  await assert.rejects(forced(), { code: "UNAVAILABLE" });
  refreshStatus = 200;
  const forcedResults = await Promise.all([forced(), forced()]);
  assert.deepEqual([refreshes, ...forcedResults.map(result => result.accessToken)], [2, "access-2", "access-2"]);
  refreshStatus = 400;
  await assert.rejects(forced(), { ...fails("LOGIN_REQUIRED"), message: /^(?!.*(?:fixture-secret|refresh-2|oaiapp_fixture)).+$/ });
  assert.deepEqual([vault.oauthHas("gateway", gatewayId), events.at(-1)], [false, { gatewayId, state: "logged-out" }]);
  for (const [code, explicitScope, state, reason] of [
    [200, "openid", "logged-in", "SUBSCRIPTION_SCOPE_MISSING"], [503, undefined, "expired"], ["hang", undefined, "logged-in"],
  ] as const) {
    [revokeStatus, scope] = [code, explicitScope];
    await start();
    assert.equal(await callback(clientId), 200);
    if (code === 503) {
      const record = JSON.parse(vault.oauthRead("gateway", gatewayId));
      await vault.oauthSet("gateway", gatewayId, JSON.stringify({ ...record, refreshToken: undefined, expiresAt: new Date(0).toISOString() }));
    }
    const { accountLabel, state: actual, reason: detail } = await status();
    assert.deepEqual([accountLabel, actual, detail, (await batch())[0].subscriptionAuthorized],
      ["account@example.invalid", state, reason, code === "hang"]);
    if (reason) await assert.rejects(authorize(), fails("LOGIN_REQUIRED", reason));
    const time = Date.now();
    assert.deepEqual(await core("gateway.auth.logout", { gatewayId, proxy, providerId: official.callerId }, host), { loggedOut: true });
    assert.deepEqual([vault.oauthHas("gateway", gatewayId), revocations.at(-1)], [false, code === 503 ? "access-0" : "refresh-0"]);
    if (code === "hang") assert.ok(Date.now() - time < 4000);
  }
  for (const [method, result] of [["gateway.auth.cancel", { cancelled: true }], ["gateway.forget", true]] as const) {
    await start();
    assert.deepEqual(await core(method, { gatewayId }, official), result);
    await assert.rejects(callback(clientId));
  }
});
