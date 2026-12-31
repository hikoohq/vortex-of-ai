import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import {
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
  busy, failedPrecondition, forbidden, invalidArgument,
  resolvePlatformEndpoint, unavailable,
  type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import { isLiteralLoopbackHost } from "@hikoo-core/ai-scroll-spec";
import { egressRequestOptions, openProxyConnection } from "@hikoo-core/ai-tide-core/net";
import { openExternalBrowser, type BrowserOpenMonitor } from "./launchers.js";
import { isLoopbackHost, oauthUrl } from "./oauth-http.js";
import type { DownloadProxy } from "./public-download.js";
import type { SecretVault } from "./vault.js";

export {
  PLATFORM_ACCOUNT_CHANGED_EVENT,
  PLATFORM_CONTRIBUTION_AUTH_CHANGED_EVENT,
};
export const PLATFORM_CALLBACK_PATH = "/sp/oauth/callback";
export const PLATFORM_CONTRIBUTION_CALLBACK_PATH = "/hikoo/contribution/callback";
export const DEFAULT_PLATFORM_ORIGIN = "https://hikoohq.com";

export type PlatformAccountState = "logged-out" | "logging-in" | "logged-in" | "expired";
export type ContributionAuthStatus =
  | "authorizing"
  | "ready"
  | "denied"
  | "failed"
  | "expired"
  | "cancelled"
  | "timeout";

export interface ContributionAuthEvent {
  flowId: string;
  draftId: string;
  origin: string;
  userId: string;
  status: ContributionAuthStatus;
  reason?: string;
}

export interface ContributionAuthStartResult {
  status: number;
  draftId: string;
  origin: string;
  flowId?: string;
  startedAt?: string;
  repository?: string;
  purpose?: string;
  expiresAt?: string;
  body?: unknown;
}

export interface PlatformUser {
  id: string;
  github_login?: string;
  display_name?: string;
  avatar_url?: string;
  role?: string;
}

export interface PlatformAccountStatus {
  state: PlatformAccountState;
  origin: string;
  user?: PlatformUser;
  flowId?: string;
  startedAt?: string;
}

export interface PlatformAccountStartResult {
  flowId: string;
  startedAt: string;
  origin: string;
}

export interface PlatformGatewayResponse {
  status: number;
  body?: unknown;
  responseFile?: string;
  responseBytes?: number;
  responseDev?: string;
  responseIno?: string;
  responseSha256?: string;
}

interface SessionRecord {
  origin: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: PlatformUser;
}

interface Flow {
  flowId: string;
  startedAt: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  server?: Server;
  exchanging?: boolean;
  committing?: boolean;
}

interface ContributionFlow {
  flowId: string;
  draftId: string;
  userId: string;
  sessionGen: number;
  startedAt: string;
  controller: AbortController;
  timer: ReturnType<typeof setTimeout>;
  server?: Server;
  settled?: boolean;
}

interface RefreshTask {
  gen: number;
  userId: string;
  controller: AbortController;
  promise: Promise<SessionRecord>;
}

export interface PlatformAccountGatewayOptions {
  home?: string;
  vault: SecretVault;
  origin?: string;
  proxyFor?: DownloadProxy;
  callbackPath?: string;
  contributionCallbackPath?: string;
  allowedMarket?(caller: RpcCallContext): boolean;
  allowedEvaluation?(caller: RpcCallContext): boolean;
  emit?(event: { state: PlatformAccountState; origin: string; user?: PlatformUser; reason?: string }): void;
  emitContributionAuth?(event: ContributionAuthEvent): void;
  openBrowser?(url: string, monitor: BrowserOpenMonitor): Promise<void>;
}

// Persistent Vault namespace ("market", "official") is preserved for backward compatibility so upgrades keep active logins.
const VAULT_PROVIDER_KEY = "market";
const VAULT_RECORD_ID = "official";
const DESKTOP_CODE = /^[a-f0-9]{64}$/;
const DRAFT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_INLINE_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_FILE_PAYLOAD_BYTES = 160 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const REFRESH_SKEW_MS = 60_800;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]!));
}

function renderCallbackHtml(ok: boolean, title: string, detail: string): string {
  const icon = ok
    ? `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.5 2.5 4.8-5.2"/></svg>`
    : `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.2h.01"/></svg>`;
  const tone = ok ? "#2f6f44" : "#9c4221";
  const badgeBg = ok ? "rgba(47,111,68,0.10)" : "rgba(156,66,33,0.10)";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} · 如AI所书</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    background: #f5f1e8; color: #2b231b;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  }
  .card {
    width: min(440px, 100%); padding: 32px 28px; border-radius: 14px;
    background: #fffdf8; border: 1px solid rgba(92,70,46,0.16);
    box-shadow: 0 12px 32px rgba(43,35,27,0.08); text-align: center;
  }
  .brand { font-size: 12px; letter-spacing: 0.08em; color: #7c6c5a; margin-bottom: 18px; }
  .badge {
    width: 52px; height: 52px; margin: 0 auto 16px; border-radius: 50%;
    display: grid; place-items: center; color: ${tone}; background: ${badgeBg};
  }
  h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; line-height: 1.4; }
  p { margin: 0; font-size: 14px; line-height: 1.65; color: #5f5244; }
  @media (prefers-color-scheme: dark) {
    body { background: #1c1916; color: #efe8dc; }
    .card { background: #26221d; border-color: rgba(239,232,220,0.14); box-shadow: 0 12px 32px rgba(0,0,0,0.35); }
    .brand { color: #a79a8b; }
    p { color: #c7bbb0; }
  }
</style>
</head>
<body>
  <main class="card">
    <div class="brand">HIKOO · 如AI所书</div>
    <div class="badge">${icon}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
  </main>
</body>
</html>`;
}

const nonempty = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

function normalizeOrigin(raw: string): { origin: string; allowLoopbackHttp: boolean } {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw invalidArgument("Invalid Hikoo platform origin URL."); }
  const allowLoopbackHttp = isLoopbackHost(parsed.hostname);
  const checked = oauthUrl(raw, allowLoopbackHttp);
  if (checked.pathname !== "/" || checked.search || checked.hash) {
    throw invalidArgument("Hikoo platform origin must not include a path, query, or fragment.");
  }
  return { origin: checked.origin, allowLoopbackHttp };
}

function normalizeCallbackPath(raw: string | undefined, fallback: string): string {
  const path = raw ?? fallback;
  if (!path.startsWith("/") || path.startsWith("//") || /[?#\s\x00-\x1f\x7f]/.test(path)) {
    throw invalidArgument(`Invalid callback path "${path}".`);
  }
  return path;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isCallbackHost(host: string | undefined, port: number): boolean {
  const value = host?.toLowerCase();
  return value === "127.0.0.1:" + port || value === "localhost:" + port;
}

function parseUser(raw: unknown): PlatformUser | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = nonempty(obj.id);
  if (!id) return undefined;
  const github_login = nonempty(obj.github_login);
  const display_name = nonempty(obj.display_name);
  const avatar_url = nonempty(obj.avatar_url);
  const role = nonempty(obj.role);
  return {
    id,
    ...(github_login ? { github_login } : {}),
    ...(display_name ? { display_name } : {}),
    ...(avatar_url ? { avatar_url } : {}),
    ...(role ? { role } : {}),
  };
}

export {
  resolveAnchoredIntakeTarget,
  writeConfinedResponseFile,
  type AnchoredIntakeTarget,
  type ConfinedWriteHooks,
} from "./fs-confinement.js";
import {
  readConfinedBodyFile,
  resolveAnchoredIntakeTarget,
  writeConfinedResponseFile,
} from "./fs-confinement.js";

async function openSystemBrowser(url: string, monitor: BrowserOpenMonitor): Promise<void> {
  const checked = oauthUrl(url, true);
  const result = await openExternalBrowser(checked.href, { monitor });
  if (result.code !== 0) {
    monitor.onFailure();
    throw unavailable("Failed to open the system browser for Hikoo platform login.");
  }
}

async function sendHttp(
  url: URL,
  options: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: Buffer | string;
    maxBytes: number;
    signal: AbortSignal;
    beforeSend?: () => void;
  },
  proxyFor?: DownloadProxy,
): Promise<{ status: number; body: Buffer }> {
  const bodyBuf = options.body === undefined
    ? undefined
    : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, "utf8");
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(process.env.HIKOO_APP_VERSION ? { "X-Hikoo-Client-Version": process.env.HIKOO_APP_VERSION } : {}),
    ...options.headers,
    ...(bodyBuf === undefined ? {} : { "Content-Length": String(bodyBuf.length) }),
  };
  const client = url.protocol === "https:" ? httpsRequest : httpRequest;
  options.signal.throwIfAborted();
  const proxy = url.protocol === "https:" && !isLiteralLoopbackHost(url.hostname) ? await proxyFor?.(url) : undefined;
  let socket: Socket | undefined;
  try {
    if (proxy) ({ socket } = await openProxyConnection(url, proxy, DEFAULT_TIMEOUT_MS, options.signal, { alwaysConnect: true }));
    options.signal.throwIfAborted();
    options.beforeSend?.();
    const reqOpts: RequestOptions = {
      ...egressRequestOptions(url, socket, headers), method: options.method, signal: options.signal, rejectUnauthorized: true,
    };
    return await new Promise((resolvePromise, reject) => {
      const req = client(url, reqOpts, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            req.destroy();
            reject(unavailable("Hikoo platform response exceeded size limit."));
          } else {
            chunks.push(chunk);
          }
        });
        res.once("error", reject);
        res.once("end", () => resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      req.once("error", reject);
      req.end(bodyBuf);
    });
  } finally {
    socket?.destroy();
    await proxy?.release?.().catch(() => {});
  }
}

function parseJsonBody(raw: Buffer): unknown {
  const text = raw.toString("utf8");
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function loginRequired(reason?: string) {
  return failedPrecondition("Sign in to Market of AI first.", {
    code: "MARKET_LOGIN_REQUIRED",
    ...(reason ? { reason } : {}),
  });
}

/**
 * Kernel-enforced Hikoo platform account session manager and scoped HTTP gateway.
 * Dispatches strictly against the L0 named endpoint table (`PLATFORM_ENDPOINTS`),
 * separating `market` and `evaluation` privileges without allowing plugins to self-declare paths.
 */
export class PlatformAccountGateway {
  readonly origin: string;
  private readonly allowLoopbackHttp: boolean;
  private readonly callbackPath: string;
  private readonly contributionCallbackPath: string;
  private readonly allowedMarket: (caller: RpcCallContext) => boolean;
  private readonly allowedEvaluation: (caller: RpcCallContext) => boolean;
  private flow?: Flow;
  private contributionFlow?: ContributionFlow;
  private refreshTask?: RefreshTask;
  private sessionGen = 0;
  private credentialGen = 0;
  private closed = false;

  constructor(private readonly options: PlatformAccountGatewayOptions) {
    const rawOrigin = options.origin ?? process.env.HIKOO_MARKET_ORIGIN ?? DEFAULT_PLATFORM_ORIGIN;
    const normalized = normalizeOrigin(rawOrigin);
    this.origin = normalized.origin;
    this.allowLoopbackHttp = normalized.allowLoopbackHttp;
    this.callbackPath = normalizeCallbackPath(options.callbackPath, PLATFORM_CALLBACK_PATH);
    this.contributionCallbackPath = normalizeCallbackPath(
      options.contributionCallbackPath,
      PLATFORM_CONTRIBUTION_CALLBACK_PATH,
    );
    this.allowedMarket = options.allowedMarket ?? (() => false);
    this.allowedEvaluation = options.allowedEvaluation ?? ((caller) =>
      caller.callerKind === "host" ||
      (caller.callerKind === "plugin" && Boolean(caller.callerPrivileges?.includes("evaluation"))));
  }

  private canMarket(caller: RpcCallContext | undefined): boolean {
    return Boolean(caller && this.allowedMarket(caller));
  }

  private canEvaluation(caller: RpcCallContext | undefined): boolean {
    return Boolean(caller && this.allowedEvaluation(caller));
  }

  private assertAccountCaller(caller: RpcCallContext | undefined) {
    if (!this.canMarket(caller) && !this.canEvaluation(caller)) {
      throw forbidden("Insufficient authority for Hikoo platform account operations.");
    }
  }

  private assertMarketCaller(caller: RpcCallContext | undefined) {
    if (!this.canMarket(caller)) {
      throw forbidden("Only an official market provider can perform Market of AI operations.");
    }
  }

  private abortRefresh() {
    this.refreshTask?.controller.abort();
    this.refreshTask = undefined;
  }

  private readRecord(): SessionRecord | undefined {
    if (!this.options.vault.oauthHas(VAULT_PROVIDER_KEY, VAULT_RECORD_ID)) return undefined;
    try {
      const parsed = JSON.parse(this.options.vault.oauthRead(VAULT_PROVIDER_KEY, VAULT_RECORD_ID)) as Partial<SessionRecord>;
      if (parsed.origin !== this.origin || !nonempty(parsed.accessToken) || !nonempty(parsed.refreshToken)) {
        return undefined;
      }
      const user = parseUser(parsed.user);
      if (!user) return undefined;
      return {
        origin: this.origin,
        accessToken: parsed.accessToken!,
        refreshToken: parsed.refreshToken!,
        expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : new Date(0).toISOString(),
        user,
      };
    } catch {
      return undefined;
    }
  }

  private currentState(record = this.readRecord()): PlatformAccountState {
    if (this.flow) return "logging-in";
    if (!record) return "logged-out";
    const exp = Date.parse(record.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now() && !record.refreshToken) return "expired";
    return "logged-in";
  }

  private notify(state: PlatformAccountState, user?: PlatformUser, reason?: string) {
    this.options.emit?.({
      state,
      origin: this.origin,
      ...(user ? { user } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  private finishFlow(flow: Flow, closeConnections = true): boolean {
    if (this.flow !== flow) return false;
    this.flow = undefined;
    clearTimeout(flow.timer);
    flow.controller.abort();
    if (closeConnections) flow.server?.closeAllConnections();
    return true;
  }

  private notifyContribution(
    flow: Pick<ContributionFlow, "flowId" | "draftId" | "userId">,
    status: ContributionAuthStatus,
    reason?: string,
  ) {
    this.options.emitContributionAuth?.({
      flowId: flow.flowId,
      draftId: flow.draftId,
      origin: this.origin,
      userId: flow.userId,
      status,
      ...(reason ? { reason } : {}),
    });
  }

  private finishContributionFlow(flow: ContributionFlow, closeConnections = true): boolean {
    if (this.contributionFlow !== flow) return false;
    this.contributionFlow = undefined;
    clearTimeout(flow.timer);
    flow.controller.abort();
    if (closeConnections) flow.server?.closeAllConnections();
    return true;
  }

  private abortContributionFlow(reason: string) {
    const active = this.contributionFlow;
    if (!active) return;
    if (this.finishContributionFlow(active)) {
      this.notifyContribution(active, "cancelled", reason);
    }
  }

  status(caller?: RpcCallContext): PlatformAccountStatus {
    this.assertAccountCaller(caller);
    const record = this.readRecord();
    const state = this.currentState(record);
    return {
      state,
      origin: this.origin,
      ...(record?.user ? { user: record.user } : {}),
      ...(this.flow ? { flowId: this.flow.flowId, startedAt: this.flow.startedAt } : {}),
    };
  }

  async start(caller?: RpcCallContext): Promise<PlatformAccountStartResult> {
    this.assertAccountCaller(caller);
    if (this.closed) throw unavailable("Platform authentication is stopping.");
    if (this.flow) throw busy("Hikoo platform login is already in progress.");

    const flow: Flow = {
      flowId: randomUUID(),
      startedAt: new Date().toISOString(),
      controller: new AbortController(),
      timer: setTimeout(() => {
        if (flow.committing) return;
        if (this.finishFlow(flow)) {
          const rec = this.readRecord();
          this.notify(this.currentState(rec), rec?.user, "LOGIN_TIMEOUT");
        }
      }, 10 * 60_000).unref(),
    };
    this.flow = flow;
    const signal = flow.controller.signal;

    try {
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      let port = 0;

      const server = flow.server = createServer((req, res) => {
        if (!isCallbackHost(req.headers.host, port)) { res.writeHead(403).end(); return; }
        let callback: URL;
        try { callback = new URL(req.url ?? "", `http://127.0.0.1:${port}`); } catch { res.writeHead(400).end(); return; }
        if (req.method !== "GET" || callback.pathname !== this.callbackPath) { res.writeHead(404).end(); return; }
        const gotState = callback.searchParams.get("state") ?? "";
        if (!gotState || !safeEqual(gotState, state)) { res.writeHead(400).end(); return; }
        if (flow.exchanging) { res.writeHead(409).end(); return; }
        flow.exchanging = true;

        void this.completeCallback(res, flow, async () => {
          if (callback.searchParams.get("error")) return undefined;
          const code = callback.searchParams.get("code") ?? "";
          if (!DESKTOP_CODE.test(code)) return undefined;
          const tokenUrl = oauthUrl(this.origin + "/api/auth/desktop/token", this.allowLoopbackHttp);
          const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
          const { status, body } = await sendHttp(tokenUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code, code_verifier: verifier, port }),
            maxBytes: MAX_INLINE_RESPONSE_BYTES,
            signal: AbortSignal.any([signal, timeout]),
          }, this.options.proxyFor);
          if (status !== 200) return undefined;
          const parsed = parseJsonBody(body) as Record<string, unknown> | null;
          if (!parsed || typeof parsed !== "object") return undefined;
          const accessToken = nonempty(parsed.access_token);
          const refreshToken = nonempty(parsed.refresh_token);
          const expiresIn = typeof parsed.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 7200;
          const user = parseUser(parsed.user);
          if (!accessToken || !refreshToken || !user || this.flow !== flow || signal.aborted || this.closed) return undefined;
          const record: SessionRecord = {
            origin: this.origin,
            accessToken,
            refreshToken,
            expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
            user,
          };
          flow.committing = true;
          clearTimeout(flow.timer);
          const commitGen = ++this.sessionGen;
          this.credentialGen++;
          this.abortRefresh();
          this.abortContributionFlow("SESSION_CHANGED");
          await this.options.vault.oauthSet(VAULT_PROVIDER_KEY, VAULT_RECORD_ID, JSON.stringify(record));
          if (this.sessionGen !== commitGen || this.closed) {
            if (this.readRecord()?.accessToken === record.accessToken) {
              await this.options.vault.oauthDelete(VAULT_PROVIDER_KEY, VAULT_RECORD_ID).catch(() => {});
            }
            return undefined;
          }
          return record;
        });
      });

      server.listen({ host: "127.0.0.1", port: 0, signal });
      await once(server, "listening", { signal });
      port = (server.address() as AddressInfo).port;
      if (port < 1024 || port > 65535) {
        throw unavailable("Allocated loopback port is out of valid range.");
      }

      const startUrl = oauthUrl(this.origin + "/api/auth/desktop/start", this.allowLoopbackHttp);
      startUrl.searchParams.set("port", String(port));
      startUrl.searchParams.set("state", state);
      startUrl.searchParams.set("code_challenge", challenge);
      startUrl.searchParams.set("code_challenge_method", "S256");

      signal.throwIfAborted();
      this.notify("logging-in", this.readRecord()?.user);
      await (this.options.openBrowser ?? openSystemBrowser)(startUrl.href, { signal, onFailure: () => {
        if (flow.exchanging || !this.finishFlow(flow)) return;
        const current = this.readRecord();
        this.notify(this.currentState(current), current?.user, "LOGIN_FAILED");
      } });
      return { flowId: flow.flowId, startedAt: flow.startedAt, origin: this.origin };
    } catch (error) {
      this.finishFlow(flow);
      throw error;
    }
  }

  private async completeCallback(
    response: ServerResponse,
    flow: Flow,
    exchange: () => Promise<SessionRecord | undefined>,
  ) {
    const record = await exchange().catch(() => undefined);
    if (!this.finishFlow(flow, false)) return;
    const ok = Boolean(record);
    response.writeHead(ok ? 200 : 400, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "Cache-Control": "no-store",
      Connection: "close",
    }).end(renderCallbackHtml(
      ok,
      ok ? "已完成如AI所书（Hikoo）登录" : "登录未能完成",
      ok ? "现在可以关闭此标签页，返回桌面端继续操作。" : "请返回如AI所书（Hikoo）桌面端重新发起 GitHub 登录。",
    ));
    const current = record ?? this.readRecord();
    this.notify(ok ? "logged-in" : this.currentState(current), current?.user, ok ? undefined : "LOGIN_FAILED");
    flow.server?.close();
  }

  cancel(caller?: RpcCallContext): { cancelled: boolean } {
    this.assertAccountCaller(caller);
    if (!this.flow || this.flow.committing) return { cancelled: false };
    const cancelled = this.finishFlow(this.flow);
    if (cancelled) {
      const rec = this.readRecord();
      this.notify(this.currentState(rec), rec?.user, "LOGIN_CANCELLED");
    }
    return { cancelled };
  }

  async logout(caller?: RpcCallContext): Promise<{ loggedOut: true }> {
    this.assertAccountCaller(caller);
    this.sessionGen++;
    this.credentialGen++;
    this.abortRefresh();
    this.abortContributionFlow("SESSION_CHANGED");
    if (this.flow) this.finishFlow(this.flow);
    await this.options.vault.oauthDelete(VAULT_PROVIDER_KEY, VAULT_RECORD_ID);
    this.notify("logged-out");
    return { loggedOut: true };
  }

  private isSameSession(expectedGen: number, userId: string): boolean {
    if (this.closed || this.sessionGen !== expectedGen) return false;
    const current = this.readRecord();
    return Boolean(current && current.origin === this.origin && current.user.id === userId);
  }

  private async expireSessionIfUnchanged(
    expectedGen: number,
    expectedCredGen: number,
    staleRecord: SessionRecord,
  ): Promise<void> {
    if (!this.isSameSession(expectedGen, staleRecord.user.id)) return;
    if (this.credentialGen !== expectedCredGen) return;
    const latest = this.readRecord();
    if (!latest || latest.user.id !== staleRecord.user.id) return;
    if (latest.accessToken !== staleRecord.accessToken || latest.refreshToken !== staleRecord.refreshToken) {
      return;
    }
    this.sessionGen++;
    this.credentialGen++;
    await this.options.vault.oauthDelete(VAULT_PROVIDER_KEY, VAULT_RECORD_ID);
    this.notify("expired", undefined, "SESSION_EXPIRED");
  }

  private async refreshSession(
    usedRecord: SessionRecord,
    expectedGen: number,
    usedCredGen: number,
  ): Promise<{ record: SessionRecord; credGen: number }> {
    if (!this.isSameSession(expectedGen, usedRecord.user.id)) {
      throw loginRequired("SESSION_CHANGED");
    }
    if (this.refreshTask && this.refreshTask.gen === expectedGen && this.refreshTask.userId === usedRecord.user.id) {
      const refreshed = await this.refreshTask.promise;
      if (!this.isSameSession(expectedGen, usedRecord.user.id)) {
        throw loginRequired("SESSION_CHANGED");
      }
      return { record: refreshed, credGen: this.credentialGen };
    }

    const latest = this.readRecord();
    if (!latest || latest.user.id !== usedRecord.user.id) {
      throw loginRequired("SESSION_CHANGED");
    }
    if (this.credentialGen !== usedCredGen ||
        latest.accessToken !== usedRecord.accessToken ||
        latest.refreshToken !== usedRecord.refreshToken) {
      return { record: latest, credGen: this.credentialGen };
    }

    const active = latest;
    const refreshCredGen = this.credentialGen;
    const controller = new AbortController();
    const task: RefreshTask = {
      gen: expectedGen,
      userId: active.user.id,
      controller,
      promise: (async () => {
        const refreshUrl = oauthUrl(this.origin + "/api/auth/refresh", this.allowLoopbackHttp);
        const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
        const { status, body } = await sendHttp(refreshUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: active.refreshToken }),
          maxBytes: MAX_INLINE_RESPONSE_BYTES,
          signal: AbortSignal.any([controller.signal, timeout]),
        }, this.options.proxyFor);
        if (!this.isSameSession(expectedGen, active.user.id)) {
          throw loginRequired("SESSION_CHANGED");
        }
        if (status === 401 || status === 403) {
          if (this.credentialGen !== refreshCredGen) {
            const concurrent = this.readRecord();
            if (concurrent && concurrent.user.id === active.user.id && concurrent.refreshToken !== active.refreshToken) {
              return concurrent;
            }
          }
          await this.expireSessionIfUnchanged(expectedGen, refreshCredGen, active);
          throw loginRequired("SESSION_EXPIRED");
        }
        if (status !== 200) {
          throw unavailable("Failed to refresh Hikoo platform session.");
        }
        const parsed = parseJsonBody(body) as Record<string, unknown> | null;
        const accessToken = nonempty(parsed?.access_token);
        const refreshToken = nonempty(parsed?.refresh_token) ?? active.refreshToken;
        const expiresIn = typeof parsed?.expires_in === "number" && parsed.expires_in > 0 ? parsed.expires_in : 7200;
        const nextUser = parseUser(parsed?.user) ?? active.user;
        if (!accessToken || nextUser.id !== active.user.id) {
          throw unavailable("Hikoo platform refresh returned an invalid token or mismatched user.");
        }
        if (!this.isSameSession(expectedGen, active.user.id)) {
          throw loginRequired("SESSION_CHANGED");
        }
        const next: SessionRecord = {
          origin: this.origin,
          accessToken,
          refreshToken,
          expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
          user: nextUser,
        };
        this.credentialGen++;
        await this.options.vault.oauthSet(VAULT_PROVIDER_KEY, VAULT_RECORD_ID, JSON.stringify(next));
        return next;
      })().finally(() => {
        if (this.refreshTask === task) this.refreshTask = undefined;
      }),
    };
    this.refreshTask = task;
    const refreshed = await task.promise;
    return { record: refreshed, credGen: this.credentialGen };
  }

  async request(params: Record<string, unknown>, caller?: RpcCallContext): Promise<PlatformGatewayResponse> {
    this.assertAccountCaller(caller);
    const { method, path, spec } = resolvePlatformEndpoint(params.endpoint, params.pathParams, params.query);
    if (spec.requiredPrivilege === "evaluation") {
      if (!this.canEvaluation(caller)) {
        throw forbidden("Only an official evaluation provider can invoke evaluation platform endpoints.");
      }
    } else if (!this.canMarket(caller)) {
      throw forbidden("Only an official market provider can invoke market platform endpoints.");
    }

    if (!spec.allowFileIo && (params.responseFile !== undefined || params.bodyFile !== undefined)) {
      throw invalidArgument(`Platform endpoint "${String(params.endpoint)}" must use inline JSON.`);
    }
    if (params.body !== undefined && params.bodyFile !== undefined) {
      throw invalidArgument("Specify either body or bodyFile, not both.");
    }
    if (spec.anonymous) {
      const reply = await sendHttp(oauthUrl(this.origin + path, this.allowLoopbackHttp), {
        method, maxBytes: MAX_INLINE_RESPONSE_BYTES, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      }, this.options.proxyFor);
      return { status: reply.status, body: parseJsonBody(reply.body) };
    }
    if (spec.requireUserBinding && (typeof params.expectedUserId !== "string" || !params.expectedUserId.trim())) {
      throw invalidArgument(`Platform endpoint "${String(params.endpoint)}" requires expectedUserId bound to the active account.`);
    }
    if (spec.requireExplicitVisibility) {
      const visibility = (params.body as { visibility?: unknown } | undefined)?.visibility;
      if (visibility !== "private" && visibility !== "public") {
        throw invalidArgument("Evaluation creation requires explicit visibility.");
      }
    }
    if (params.expectedUserId !== undefined && (typeof params.expectedUserId !== "string" || !params.expectedUserId.trim())) {
      throw invalidArgument("expectedUserId must be a non-empty string when provided.");
    }

    // Bind session generation, origin, and stable user.id synchronously at request entry before any async I/O.
    const expectedGen = this.sessionGen;
    let record = this.readRecord();
    if (!record) throw loginRequired();
    const boundUserId = record.user.id;
    if (params.expectedUserId !== undefined && params.expectedUserId !== boundUserId) {
      throw loginRequired("SESSION_CHANGED");
    }

    let payload: Buffer | undefined;
    if (method === "POST") {
      if (params.bodyFile !== undefined) {
        payload = await readConfinedBodyFile(this.options.home, params.bodyFile, MAX_FILE_PAYLOAD_BYTES);
      } else if (params.body !== undefined) {
        payload = Buffer.from(JSON.stringify(params.body), "utf8");
      }
    }
    const responseTarget = params.responseFile !== undefined
      ? await resolveAnchoredIntakeTarget(this.options.home, params.responseFile, true)
      : undefined;

    try {
      if (!this.isSameSession(expectedGen, boundUserId)) {
        throw loginRequired("SESSION_CHANGED");
      }
      let usedCredGen = this.credentialGen;
      record = this.readRecord();
      if (!record || record.user.id !== boundUserId) {
        throw loginRequired("SESSION_CHANGED");
      }
      const exp = Date.parse(record.expiresAt);
      if (!Number.isFinite(exp) || exp <= Date.now() + REFRESH_SKEW_MS) {
        const refreshed = await this.refreshSession(record, expectedGen, usedCredGen);
        record = refreshed.record;
        usedCredGen = refreshed.credGen;
      }

      const url = oauthUrl(this.origin + path, this.allowLoopbackHttp);
      const maxBytes = responseTarget ? MAX_FILE_PAYLOAD_BYTES : MAX_INLINE_RESPONSE_BYTES;
      const requireCurrentSession = () => {
        if (!this.isSameSession(expectedGen, boundUserId)) {
          throw loginRequired("SESSION_CHANGED");
        }
      };
      const callOnce = (token: string) => {
        requireCurrentSession();
        return sendHttp(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: payload,
          maxBytes,
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          beforeSend: requireCurrentSession,
        }, this.options.proxyFor);
      };

      let res = await callOnce(record.accessToken);
      if (res.status === 401) {
        if (!this.isSameSession(expectedGen, boundUserId)) {
          throw loginRequired("SESSION_CHANGED");
        }
        const refreshed = await this.refreshSession(record, expectedGen, usedCredGen);
        record = refreshed.record;
        usedCredGen = refreshed.credGen;
        res = await callOnce(record.accessToken);
        if (res.status === 401) {
          if (this.isSameSession(expectedGen, boundUserId) && this.credentialGen !== usedCredGen) {
            const newest = this.readRecord();
            if (newest && newest.user.id === boundUserId && newest.accessToken !== record.accessToken) {
              record = newest;
              usedCredGen = this.credentialGen;
              res = await callOnce(record.accessToken);
            }
          }
          if (res.status === 401) {
            await this.expireSessionIfUnchanged(expectedGen, usedCredGen, record);
            throw loginRequired("SESSION_EXPIRED");
          }
        }
      }
      if (!this.isSameSession(expectedGen, boundUserId)) {
        throw loginRequired("SESSION_CHANGED");
      }
      if (responseTarget) {
        const { written, dev, ino, sha256 } = await writeConfinedResponseFile(
          responseTarget,
          res.body,
          MAX_FILE_PAYLOAD_BYTES,
          () => {
            if (!this.isSameSession(expectedGen, boundUserId)) {
              throw loginRequired("SESSION_CHANGED");
            }
          },
        );
        return {
          status: res.status,
          responseFile: responseTarget.filePath,
          responseBytes: written,
          responseDev: dev.toString(),
          responseIno: ino.toString(),
          responseSha256: sha256,
        };
      }
      return { status: res.status, body: parseJsonBody(res.body) };
    } finally {
      await responseTarget?.dirHandle?.close().catch(() => {});
    }
  }

  async authorizeContribution(
    params: Record<string, unknown>,
    caller?: RpcCallContext,
  ): Promise<ContributionAuthStartResult> {
    this.assertMarketCaller(caller);
    if (this.closed) throw unavailable("Platform authentication is stopping.");
    const draftId = typeof params.draftId === "string" ? params.draftId.trim() : "";
    if (!DRAFT_ID.test(draftId)) {
      throw invalidArgument("Contribution authorization requires a valid draftId.");
    }
    if (params.expectedUserId !== undefined && (typeof params.expectedUserId !== "string" || !params.expectedUserId.trim())) {
      throw invalidArgument("expectedUserId must be a non-empty string when provided.");
    }
    const expectedGen = this.sessionGen;
    const record = this.readRecord();
    if (!record) throw loginRequired();
    const boundUserId = record.user.id;
    if (params.expectedUserId !== undefined && params.expectedUserId !== boundUserId) {
      throw loginRequired("SESSION_CHANGED");
    }
    if (this.contributionFlow) {
      throw busy("A contribution write authorization flow is already in progress.");
    }

    const desktopState = randomBytes(32).toString("base64url");
    const flow: ContributionFlow = {
      flowId: randomUUID(),
      draftId,
      userId: boundUserId,
      sessionGen: expectedGen,
      startedAt: new Date().toISOString(),
      controller: new AbortController(),
      timer: setTimeout(() => {
        if (this.finishContributionFlow(flow)) {
          this.notifyContribution(flow, "timeout", "CONTRIBUTION_AUTH_TIMEOUT");
        }
      }, 10 * 60_000).unref(),
    };
    this.contributionFlow = flow;
    const signal = flow.controller.signal;
    const allowedStatuses = new Set<ContributionAuthStatus>(["ready", "denied", "failed", "expired"]);

    try {
      let port = 0;
      const server = flow.server = createServer((req, res) => {
        if (!isCallbackHost(req.headers.host, port)) { res.writeHead(403).end(); return; }
        let callback: URL;
        try { callback = new URL(req.url ?? "", `http://127.0.0.1:${port}`); } catch { res.writeHead(400).end(); return; }
        if (req.method !== "GET" || callback.pathname !== this.contributionCallbackPath) { res.writeHead(404).end(); return; }
        const gotState = callback.searchParams.get("state") ?? "";
        const gotDraftId = callback.searchParams.get("draft_id") ?? "";
        const gotAuth = callback.searchParams.get("authorization") ?? "";
        if (!gotState || !safeEqual(gotState, desktopState) || gotDraftId !== draftId ||
            !allowedStatuses.has(gotAuth as ContributionAuthStatus)) {
          res.writeHead(400).end();
          return;
        }
        if (flow.settled) { res.writeHead(409).end(); return; }
        flow.settled = true;

        const sameSession = this.isSameSession(expectedGen, boundUserId);
        if (!this.finishContributionFlow(flow, false)) {
          res.writeHead(409).end();
          return;
        }
        if (!sameSession) {
          res.writeHead(400, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            "Cache-Control": "no-store",
            Connection: "close",
          }).end(renderCallbackHtml(false, "平台账号已变更", "请返回如AI所书（Hikoo）桌面端核对登录账号后重试。"));
          this.notifyContribution(flow, "cancelled", "SESSION_CHANGED");
          server.close();
          return;
        }
        const status = gotAuth as ContributionAuthStatus;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
          "Cache-Control": "no-store",
          Connection: "close",
        }).end(renderCallbackHtml(
          status === "ready",
          status === "ready" ? "已完成 GitHub 写入授权" : "请返回桌面端查看授权状态",
          status === "ready"
            ? "现在可以关闭此标签页，返回如AI所书（Hikoo）核对并确认提交。"
            : "现在可以关闭此标签页，返回如AI所书（Hikoo）查看当前进度。",
        ));
        this.notifyContribution(flow, status);
        server.close();
      });

      server.listen({ host: "127.0.0.1", port: 0, signal });
      await once(server, "listening", { signal });
      port = (server.address() as AddressInfo).port;
      if (port < 1024 || port > 65535) {
        throw unavailable("Allocated loopback port is out of valid range.");
      }

      const authResponse = await this.request(
        {
          endpoint: "market.contributions.authorize",
          pathParams: { draftId },
          expectedUserId: boundUserId,
          body: {
            mode: "desktop",
            loopback_port: port,
            desktop_state: desktopState,
          },
        },
        caller,
      );
      if (signal.aborted || this.contributionFlow !== flow || !this.isSameSession(expectedGen, boundUserId)) {
        this.finishContributionFlow(flow);
        throw loginRequired("SESSION_CHANGED");
      }
      if (authResponse.status !== 200) {
        this.finishContributionFlow(flow);
        return {
          status: authResponse.status,
          draftId,
          origin: this.origin,
          body: authResponse.body,
        };
      }
      const parsed = authResponse.body && typeof authResponse.body === "object" && !Array.isArray(authResponse.body)
        ? authResponse.body as Record<string, unknown>
        : undefined;
      const rawUrl = nonempty(parsed?.authorization_url);
      if (!rawUrl) {
        throw unavailable("Market of AI did not return a valid contribution authorization URL.");
      }
      const checkedUrl = oauthUrl(rawUrl, this.allowLoopbackHttp);
      this.notifyContribution(flow, "authorizing");
      await (this.options.openBrowser ?? openSystemBrowser)(checkedUrl.href, { signal: flow.controller.signal, onFailure: () => {
        if (!flow.settled && this.finishContributionFlow(flow)) this.notifyContribution(flow, "failed", "LOGIN_FAILED");
      } });
      return {
        status: 200,
        flowId: flow.flowId,
        draftId,
        origin: this.origin,
        startedAt: flow.startedAt,
        ...(nonempty(parsed?.repository) ? { repository: nonempty(parsed?.repository) } : {}),
        ...(nonempty(parsed?.purpose) ? { purpose: nonempty(parsed?.purpose) } : {}),
        ...(nonempty(parsed?.expires_at) ? { expiresAt: nonempty(parsed?.expires_at) } : {}),
      };
    } catch (error) {
      this.finishContributionFlow(flow);
      throw error;
    }
  }

  cancelContributionAuth(params: Record<string, unknown> = {}, caller?: RpcCallContext): { cancelled: boolean } {
    this.assertMarketCaller(caller);
    const active = this.contributionFlow;
    if (!active) return { cancelled: false };
    if (params.draftId !== undefined) {
      if (typeof params.draftId !== "string" || !params.draftId.trim()) {
        throw invalidArgument("draftId must be a non-empty string when provided.");
      }
      if (active.draftId !== params.draftId.trim()) return { cancelled: false };
    }
    const cancelled = this.finishContributionFlow(active);
    if (cancelled) {
      this.notifyContribution(active, "cancelled", "CONTRIBUTION_AUTH_CANCELLED");
    }
    return { cancelled };
  }

  dispose() {
    this.closed = true;
    this.sessionGen++;
    this.credentialGen++;
    this.abortRefresh();
    this.abortContributionFlow("DISPOSED");
    if (this.flow) this.finishFlow(this.flow);
  }
}
