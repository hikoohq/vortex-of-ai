import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DETAIL_CODES, busy, failedPrecondition, notFound, unavailable,
  type GatewayAuthorizedSubscription, type GatewayAuthStartResult, type GatewayAuthState, type GatewayAuthStatus,
  type HarnessAdapter, type HarnessSubscriptionProfile,
} from "@hikoo-core/ai-law-contracts";
import { checkId, isProviderGateway, readResource, type Gateway } from "@hikoo-core/ai-scroll-spec";
import { openExternalBrowser, planBrowser, type BrowserOpenMonitor } from "./launchers.js";
import { isLoopbackHost, oauthRequest, oauthUrl } from "./oauth-http.js";
import type { SecretVault } from "./vault.js";

interface Subscription {
  profile: HarnessSubscriptionProfile;
  targetId: string;
  baseUrl: string;
  issuer: string;
  allowLoopbackHttp: boolean;
}
/** Why a gateway cannot use subscription login. Each reason is also the error's detail code. */
type SubscriptionIssue = "NOT_SUBSCRIPTION_GATEWAY" | "SUBSCRIPTION_UNSUPPORTED" | "SUBSCRIPTION_DESTINATION_MISMATCH";

interface TokenRecord {
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  accountLabel?: string;
  scopeMissing?: boolean;
  targetId: string;
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
}
interface Flow {
  flowId: string;
  startedAt: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  server?: Server;
  exchanging?: boolean;
}
interface Refresh {
  controller: AbortController;
  promise: Promise<void>;
}
interface Options {
  home: string;
  vault: SecretVault;
  adapterFor(targetId: string): HarnessAdapter | undefined | Promise<HarnessAdapter | undefined>;
  emit?(event: { gatewayId: string; state: GatewayAuthState; reason?: string }): void;
  openBrowser?(url: string, gatewayId: string, monitor: BrowserOpenMonitor): Promise<boolean>;
}

const nonempty = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const missingScope = "SUBSCRIPTION_SCOPE_MISSING";
const loginRequired = (gatewayId: string, reason?: typeof missingScope) =>
  failedPrecondition("Sign in to the gateway subscription first.", { code: DETAIL_CODES.LOGIN_REQUIRED, gatewayId, ...(reason ? { reason } : {}) });
const terminalRefreshErrors = new Set(["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);
const expiry = (record: TokenRecord) => record.expiresAt ? Date.parse(record.expiresAt) : Infinity;
const tokenState = (record?: TokenRecord): GatewayAuthState => !record ? "logged-out" :
  !record.scopeMissing && expiry(record) <= Date.now() && !record.refreshToken ? "expired" : "logged-in";

function jsonBody(body: string): Record<string, unknown> {
  try { return JSON.parse(body) ?? {}; } catch { return {}; }
}

function tokenFields(body: Record<string, unknown>, requiredScopes: readonly string[] = [], previous?: TokenRecord) {
  const accessToken = nonempty(body.access_token);
  if (!accessToken) throw unavailable("OAuth token exchange failed.");
  const refreshToken = nonempty(body.refresh_token) ?? previous?.refreshToken;
  const seconds = body.expires_in;
  const deadline = typeof seconds === "number" && seconds > 0 ? new Date(Date.now() + seconds * 1000) : undefined;
  const expiresAt = deadline && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : undefined;
  const idToken = nonempty(body.id_token);
  const claims = idToken ? jsonBody(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) : {};
  const scopes = nonempty(body.scope)?.trim().split(/\s+/);
  const scopeMissing = scopes ? requiredScopes.some(scope => !scopes.includes(scope)) : previous?.scopeMissing ?? false;
  return { accessToken, refreshToken, expiresAt, scopeMissing,
    accountLabel: nonempty(claims.email) ?? nonempty(claims.preferred_username) ?? nonempty(claims.name) ?? previous?.accountLabel };
}

function post(url: string, form: Record<string, string>, proxy: unknown, allowLoopbackHttp: boolean,
  signal?: AbortSignal, timeoutMs?: number) {
  return oauthRequest(url, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(), proxy, allowLoopbackHttp, signal, timeoutMs,
  });
}

async function openSubscriptionBrowser(home: string, url: string, gatewayId: string, monitor: BrowserOpenMonitor) {
  if (process.platform === "darwin") {
    const profileId = "gateway-" + gatewayId;
    const plan = await planBrowser(home, profileId.length <= 64 ? profileId :
      "gateway-" + createHash("sha256").update(gatewayId).digest("hex").slice(0, 56)).catch(() => undefined);
    if (plan?.isolated && (await openExternalBrowser(url, { args: plan.args })).code === 0) return true;
  }
  if ((await openExternalBrowser(url, { monitor })).code !== 0) {
    monitor.onFailure();
    throw unavailable("Could not open the subscription browser.");
  }
  return false;
}

export class GatewayAuthManager {
  private readonly flows = new Map<string, Flow>();
  private readonly refreshes = new Map<string, Refresh>();
  private hostId?: Promise<string>;
  private closed = false;

  constructor(private readonly options: Options) {}

  private async gateway(gatewayId: string) {
    return await readResource(this.options.home, "gateway", gatewayId).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound("Saved gateway not found.");
      throw error;
    }) as Gateway;
  }

  private async subscription(gateway: Gateway): Promise<Subscription | SubscriptionIssue> {
    if (!isProviderGateway(gateway) || gateway.authMode !== "subscription") return "NOT_SUBSCRIPTION_GATEWAY";
    const targetId = gateway.subscriptionTarget, adapter = targetId && await this.options.adapterFor(targetId);
    if (!targetId || !adapter || adapter.capabilities.subscriptionOAuth !== true || !adapter.subscriptionProfile)
      return "SUBSCRIPTION_UNSUPPORTED";
    const profile = adapter.subscriptionProfile, issuerUrl = oauthUrl(profile.issuer, true);
    const allowLoopbackHttp = isLoopbackHost(issuerUrl.hostname), base = oauthUrl(profile.baseUrl, allowLoopbackHttp);
    const baseUrl = base.href.replace(/\/+$/, "");
    if (issuerUrl.search || base.search || gateway.upstreamUrl !== baseUrl || !profile.protocols.includes(gateway.protocol))
      return "SUBSCRIPTION_DESTINATION_MISMATCH";
    return { profile, targetId, baseUrl, issuer: issuerUrl.href.replace(/\/+$/, ""), allowLoopbackHttp };
  }

  private requireSubscription(subscription: Subscription | SubscriptionIssue, gatewayId: string) {
    if (typeof subscription === "string")
      throw failedPrecondition("Gateway subscription login is unsupported.", { code: subscription, gatewayId });
    return subscription;
  }

  private record(gatewayId: string): TokenRecord | undefined {
    const { vault } = this.options;
    if (!vault.oauthHas("gateway", gatewayId)) return;
    const value = jsonBody(vault.oauthRead("gateway", gatewayId));
    if (nonempty(value.accessToken)) return value as unknown as TokenRecord;
  }

  private usable(gatewayId: string, { issuer, profile, targetId }: Subscription) {
    const record = this.record(gatewayId);
    if (record && record.targetId === targetId &&
        record.issuer === issuer && nonempty(record.clientId) && record.clientId !== profile.dynamicClientId) return record;
  }

  async status(params: Record<string, unknown>): Promise<GatewayAuthStatus> {
    const gatewayId = checkId(params.gatewayId), gateway = await this.gateway(gatewayId);
    const subscription = await this.subscription(gateway);
    if (typeof subscription === "string") return { supported: false, state: "unsupported", reason: subscription };
    const record = this.usable(gatewayId, subscription), flow = this.flows.get(gatewayId);
    return { supported: true, state: tokenState(record),
      ...(record?.accountLabel ? { accountLabel: record.accountLabel } : {}),
      ...(record?.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(record?.scopeMissing === true ? { reason: missingScope } : {}),
      ...(flow ? { pendingFlow: { flowId: flow.flowId, startedAt: flow.startedAt } } : {}),
    };
  }

  private getHostId() {
    const { vault } = this.options, id = "ext-agent-host-id";
    return this.hostId ??= (async () => {
      if (vault.oauthHas("host", id)) return vault.oauthRead("host", id);
      const value = "urn:uuid:" + randomUUID();
      await vault.oauthSet("host", id, value);
      return value;
    })().catch(error => { this.hostId = undefined; throw error; });
  }

  private notify(gatewayId: string, state: GatewayAuthState, reason?: string) {
    this.options.emit?.({ gatewayId, state, ...(reason ? { reason } : {}) });
  }

  private finish(gatewayId: string, flow: Flow, closeConnections = true) {
    if (this.flows.get(gatewayId) !== flow) return false;
    this.flows.delete(gatewayId);
    clearTimeout(flow.timer);
    flow.controller.abort();
    if (closeConnections) flow.server?.closeAllConnections();
    return true;
  }

  async start(params: Record<string, unknown>): Promise<GatewayAuthStartResult> {
    const gatewayId = checkId(params.gatewayId), gateway = await this.gateway(gatewayId);
    const { profile, targetId, issuer, allowLoopbackHttp } = this.requireSubscription(await this.subscription(gateway), gatewayId);
    const { proxy } = params;
    if (this.closed) throw unavailable("Gateway authentication is stopping.");
    if (this.flows.has(gatewayId)) throw busy("Gateway subscription login is already in progress.");
    const flow: Flow = { flowId: randomUUID(), startedAt: new Date().toISOString(), controller: new AbortController(),
      timer: setTimeout(() => {
        if (this.finish(gatewayId, flow)) this.notify(gatewayId, tokenState(this.record(gatewayId)), "LOGIN_TIMEOUT");
      }, 30 * 60_000).unref() };
    this.flows.set(gatewayId, flow);
    const signal = flow.controller.signal;
    try {
      const discovery = await oauthRequest(issuer + "/.well-known/openid-configuration", { proxy, allowLoopbackHttp, signal });
      if (discovery.status !== 200) throw unavailable("OAuth discovery failed.");
      const configuration = jsonBody(discovery.body);
      const authorize = oauthUrl(configuration.authorization_endpoint, allowLoopbackHttp);
      const tokenEndpoint = oauthUrl(configuration.token_endpoint, allowLoopbackHttp).href;
      const revocationEndpoint = configuration.revocation_endpoint === undefined ? undefined :
        oauthUrl(configuration.revocation_endpoint, allowLoopbackHttp).href;
      const extAgentHostId = await this.getHostId(), verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const expectedState = Buffer.from(state);
      let port = 0;
      let redirectUri: string;
      const server = flow.server = createServer((req, res) => {
        if (req.headers.host?.toLowerCase() !== "127.0.0.1:" + port) { res.writeHead(403).end(); return; }
        let callback: URL;
        try { callback = new URL(req.url ?? "", redirectUri); } catch { res.writeHead(400).end(); return; }
        if (req.method !== "GET" || callback.pathname !== "/callback") { res.writeHead(404).end(); return; }
        const gotState = Buffer.from(callback.searchParams.get("state") ?? "");
        if (gotState.length !== expectedState.length || !timingSafeEqual(gotState, expectedState)) {
          res.writeHead(400).end();
          return;
        }
        if (flow.exchanging) { res.writeHead(409).end(); return; }
        flow.exchanging = true;
        void this.exchange(res, gatewayId, flow, async () => {
          const code = nonempty(callback.searchParams.get("code")), clientId = callback.searchParams.get("client_id")?.trim();
          if (!code || !clientId || clientId === profile.dynamicClientId) return false;
          const { status, body } = await post(tokenEndpoint, {
            grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier,
            ...(profile.resource ? { resource: profile.resource } : {}),
          }, proxy, allowLoopbackHttp, signal);
          if (status < 200 || status >= 300) return false;
          const record: TokenRecord = { ...tokenFields(jsonBody(body), profile.requiredScopes), clientId, targetId,
            issuer, tokenEndpoint, revocationEndpoint };
          const current = await this.subscription(await this.gateway(gatewayId));
          if (typeof current === "string" || current.targetId !== targetId || current.issuer !== issuer) return false;
          if (signal.aborted) return false;
          this.stopRefresh(gatewayId);
          await this.options.vault.oauthSet("gateway", gatewayId, JSON.stringify(record));
          return true;
        });
      });
      server.listen({ host: "127.0.0.1", port: 0, signal });
      await once(server, "listening", { signal });
      port = (server.address() as AddressInfo).port;
      redirectUri = "http://127.0.0.1:" + port + "/callback";
      for (const [key, value] of Object.entries({
        client_id: profile.dynamicClientId, response_type: "code", redirect_uri: redirectUri,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
        state, scope: profile.scopes.join(" "), ext_agent_host_id: extAgentHostId, agent_name_hint: profile.clientName,
        ...(profile.resource ? { resource: profile.resource } : {}),
      })) authorize.searchParams.set(key, value);
      signal.throwIfAborted();
      const monitor = { signal, onFailure: () => {
        if (!flow.exchanging && this.finish(gatewayId, flow)) this.notify(gatewayId, tokenState(this.record(gatewayId)), "LOGIN_FAILED");
      } };
      const isolated = this.options.openBrowser ? await this.options.openBrowser(authorize.href, gatewayId, monitor)
        : await openSubscriptionBrowser(this.options.home, authorize.href, gatewayId, monitor);
      return { flowId: flow.flowId, ...(!isolated ? { warnings: [{ code: "BROWSER_NOT_ISOLATED" }] } : {}) };
    } catch (error) {
      this.finish(gatewayId, flow);
      throw error;
    }
  }

  private async exchange(response: ServerResponse, gatewayId: string, flow: Flow, complete: () => Promise<boolean>) {
    const ok = await complete().catch(() => false);
    if (!this.finish(gatewayId, flow, false)) return;
    response.writeHead(ok ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", Connection: "close" })
      .end(ok ? "Signed in. You can close this window." : "Subscription sign-in failed. Return to Hikoo to try again.");
    this.notify(gatewayId, ok ? "logged-in" : tokenState(this.record(gatewayId)), ok ? undefined : "LOGIN_FAILED");
  }

  cancel(params: Record<string, unknown>) {
    const gatewayId = checkId(params.gatewayId), flow = this.flows.get(gatewayId);
    const cancelled = !!flow && this.finish(gatewayId, flow);
    if (cancelled) this.notify(gatewayId, tokenState(this.record(gatewayId)));
    return { cancelled };
  }

  private stopRefresh(gatewayId: string) {
    this.refreshes.get(gatewayId)?.controller.abort();
    this.refreshes.delete(gatewayId);
  }

  forget(gatewayId: string) {
    const flow = this.flows.get(gatewayId);
    if (flow) this.finish(gatewayId, flow);
    this.stopRefresh(gatewayId);
  }

  async logout(params: Record<string, unknown>) {
    const gatewayId = checkId(params.gatewayId), record = this.record(gatewayId);
    this.forget(gatewayId);
    await this.options.vault.oauthDelete("gateway", gatewayId);
    this.notify(gatewayId, "logged-out");
    if (record?.revocationEndpoint) await post(record.revocationEndpoint, {
      token: record.refreshToken ?? record.accessToken, client_id: record.clientId,
      token_type_hint: record.refreshToken ? "refresh_token" : "access_token",
    }, params.proxy, isLoopbackHost(oauthUrl(record.issuer, true).hostname), undefined, 3000).catch(() => {});
    return { loggedOut: true as const };
  }

  async authorizeSubscription(params: Record<string, unknown>): Promise<GatewayAuthorizedSubscription> {
    const gatewayId = checkId(params.gatewayId), gateway = await this.gateway(gatewayId);
    let sub = this.requireSubscription(await this.subscription(gateway), gatewayId);
    let record = this.usable(gatewayId, sub);
    if (record?.scopeMissing === true) throw loginRequired(gatewayId, missingScope);
    if (!record || (params.forceRefresh === true || expiry(record) <= Date.now()) && !record.refreshToken) throw loginRequired(gatewayId);
    let refresh = this.refreshes.get(gatewayId);
    if (!refresh && record.refreshToken && (params.forceRefresh === true || expiry(record) - Date.now() < 60_000)) {
      if (this.closed) throw unavailable("Gateway authentication is stopping.");
      refresh = this.refresh(gatewayId, record, record.refreshToken, params.proxy, sub);
    }
    if (refresh) {
      await refresh.promise;
      sub = this.requireSubscription(await this.subscription(await this.gateway(gatewayId)), gatewayId);
      record = this.usable(gatewayId, sub);
      if (!record || refresh.controller.signal.aborted) throw loginRequired(gatewayId);
    }
    if (record.scopeMissing === true) throw loginRequired(gatewayId, missingScope);
    return { authorized: true, baseUrl: sub.baseUrl, accessToken: record.accessToken,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}) };
  }

  private refresh(gatewayId: string, record: TokenRecord, refreshToken: string, proxy: unknown,
    { allowLoopbackHttp, profile: { resource, requiredScopes } }: Subscription) {
    const controller = new AbortController(), signal = controller.signal;
    const pending: Refresh = { controller, promise: (async () => {
      const { status, body } = await post(record.tokenEndpoint, {
        grant_type: "refresh_token", client_id: record.clientId, refresh_token: refreshToken,
        ...(resource ? { resource } : {}),
      }, proxy, allowLoopbackHttp, signal);
      const data = jsonBody(body);
      const current = this.record(gatewayId);
      if (signal.aborted || current?.accessToken !== record.accessToken ||
          current.clientId !== record.clientId || current.refreshToken !== refreshToken) throw loginRequired(gatewayId);
      if ((status === 400 || status === 401) && typeof data.error === "string" && terminalRefreshErrors.has(data.error)) {
        await this.options.vault.oauthDelete("gateway", gatewayId);
        if (!signal.aborted) this.notify(gatewayId, "logged-out");
        throw loginRequired(gatewayId);
      }
      if (status < 200 || status >= 300) throw unavailable("OAuth token refresh failed.");
      const next = { ...record, ...tokenFields(data, requiredScopes, record) };
      await this.options.vault.oauthSet("gateway", gatewayId, JSON.stringify(next));
    })().finally(() => {
      if (this.refreshes.get(gatewayId) === pending) this.refreshes.delete(gatewayId);
    }) };
    this.refreshes.set(gatewayId, pending);
    return pending;
  }

  dispose() {
    this.closed = true;
    for (const gatewayId of this.flows.keys()) this.forget(gatewayId);
    for (const gatewayId of this.refreshes.keys()) this.stopRefresh(gatewayId);
  }
}
