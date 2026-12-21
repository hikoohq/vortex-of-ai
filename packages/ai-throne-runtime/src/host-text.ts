import {
  VortexError,
  busy,
  failedPrecondition,
  forbidden,
  invalidArgument,
  isVortexError,
  unavailable,
  type HarnessModelEndpoint,
  type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import {
  checkId,
  collectProviderModels,
  gatewayDestinationDigest,
  isExternalGateway,
  isGatewayGroup,
  isProviderGateway,
  readCatalog,
  resolveProviderModelEndpoint,
  type ExternalGateway,
  type Gateway,
  type GatewayProtocol,
  type ModelGroupGateway,
  type ProviderGateway,
} from "@hikoo-core/ai-scroll-spec";
import { gatewayBaseUrl } from "@hikoo-core/ai-tide-core/adapter";
import { buildExternalGatewayEndpoint, fields, validateIssuedGatewayEndpoint, type PluginLease } from "./session-helpers.js";
import { externalGatewayDestinationChanged, type SecretVault } from "./vault.js";

const CORE_CALLER: RpcCallContext = { callerKind: "plugin", callerId: "vortex.core" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_PROTOCOLS = new Set<GatewayProtocol>(["openai-chat", "openai-responses", "anthropic-messages"]);
const MAX_SYSTEM_PROMPT_CHARS = 16_384;
const MAX_PROMPT_CHARS = 32_768;
const DEFAULT_TIMEOUT_MS = 60_700;
const MAX_RECENT_OUTCOMES = 128;

export interface HostTextStatusResult {
  available: boolean;
  gatewayId?: string;
  protocol?: GatewayProtocol;
  reason?: string;
}

export interface HostTextCancelResult {
  closed: boolean;
}

interface ActiveTextRequest {
  requestId: string;
  controller: AbortController;
  cancelled: boolean;
  timedOut: boolean;
  closed: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

interface RecentOutcome {
  closed: boolean;
}

export interface HostTextServiceOptions {
  home: string;
  vault: SecretVault;
  allowed?: (caller: RpcCallContext) => boolean;
  gatewayProvider?: () => string;
  leasePlugin?: (pluginId: string) => Promise<PluginLease>;
  timeoutMs?: number;
}

function parseUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value.trim())) {
    throw invalidArgument(`${field} must be a valid UUID.`);
  }
  return value.trim().toLowerCase();
}

function parseBoundedPrompt(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw invalidArgument(`${field} must be a non-empty string.`);
  }
  if (value.length > maxLen) {
    throw invalidArgument(`${field} exceeds maximum length (${maxLen}).`);
  }
  return value;
}

function resolveGatewayModel(gateway: Gateway, endpoint?: HarnessModelEndpoint, requested?: string): string | undefined {
  if (requested?.trim()) return requested.trim();
  if (endpoint?.defaultModelId?.trim()) return endpoint.defaultModelId.trim();
  if (endpoint?.models?.length && endpoint.models[0]?.id?.trim()) return endpoint.models[0].id.trim();
  if (gateway.defaultModel?.trim()) return gateway.defaultModel.trim();
  if (isGatewayGroup(gateway)) {
    const virtual = gateway.virtualModels?.find((m) => m.exposed !== false && m.id?.trim());
    if (virtual?.id?.trim()) return virtual.id.trim();
    return undefined;
  }
  const first = gateway.models?.find((m) => m.id?.trim());
  if (first?.id?.trim()) return first.id.trim();
  if (isProviderGateway(gateway)) {
    return collectProviderModels(gateway).find((m) => m.id?.trim())?.id.trim();
  }
  return undefined;
}

function buildTextRequest(
  endpoint: HarnessModelEndpoint,
  model: string,
  systemPrompt: string,
  prompt: string,
  useAuth: boolean,
): { url: string; headers: Record<string, string>; body: string } {
  const base = endpoint.baseUrl.replace(/\/+$/, "");
  if (endpoint.protocol === "openai-chat") {
    return {
      url: `${base}/chat/completions`,
      headers: {
        ...(useAuth && { authorization: `Bearer ${endpoint.apiKey}` }),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 512,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
      }),
    };
  }
  if (endpoint.protocol === "openai-responses") {
    return {
      url: `${base}/responses`,
      headers: {
        ...(useAuth && { authorization: `Bearer ${endpoint.apiKey}` }),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_output_tokens: 512,
        instructions: systemPrompt,
        input: prompt,
      }),
    };
  }
  if (endpoint.protocol === "anthropic-messages") {
    return {
      url: `${base}/v1/messages`,
      headers: {
        ...(useAuth && { "x-api-key": endpoint.apiKey }),
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 512,
        system: systemPrompt,
        messages: [{ role: "user", content: prompt }],
      }),
    };
  }
  throw failedPrecondition(`Unsupported gateway protocol for tool-free text completion: ${endpoint.protocol}`, {
    code: "TOOL_FREE_SUMMARIZER_UNAVAILABLE",
    protocol: endpoint.protocol,
  });
}

function extractPlainText(protocol: GatewayProtocol, payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const data = payload as Record<string, unknown>;
  if (protocol === "openai-chat") {
    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : undefined;
    const msg = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : undefined;
    const content = msg?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part === "object") {
            const p = part as Record<string, unknown>;
            if (p.type === "text" && typeof p.text === "string") return p.text;
          }
          return "";
        })
        .join("");
    }
    return "";
  }
  if (protocol === "openai-responses") {
    if (typeof data.output_text === "string") return data.output_text;
    const output = Array.isArray(data.output) ? data.output : [];
    const chunks: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== "object") continue;
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
          chunks.push(p.text);
        }
      }
    }
    return chunks.join("");
  }
  if (protocol === "anthropic-messages") {
    const content = Array.isArray(data.content) ? data.content : [];
    return content
      .map((part) => {
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (p.type === "text" && typeof p.text === "string") return p.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

export class HostTextService {
  private readonly home: string;
  private readonly vault: SecretVault;
  private readonly allowed: (caller: RpcCallContext) => boolean;
  private readonly gatewayProvider?: () => string;
  private readonly leasePlugin?: (pluginId: string) => Promise<PluginLease>;
  private readonly timeoutMs: number;
  private readonly active = new Map<string, ActiveTextRequest>();
  private readonly recent = new Map<string, RecentOutcome>();

  constructor(options: HostTextServiceOptions) {
    this.home = options.home;
    this.vault = options.vault;
    this.allowed = options.allowed ?? ((c) => c.callerKind === "host");
    this.gatewayProvider = options.gatewayProvider;
    this.leasePlugin = options.leasePlugin;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private assertCaller(caller?: RpcCallContext): void {
    if (!caller || !this.allowed(caller)) {
      throw forbidden("Only the host or the official Identities plugin may call host.text.*.");
    }
  }

  private rememberOutcome(requestId: string, outcome: RecentOutcome): void {
    this.recent.delete(requestId);
    this.recent.set(requestId, outcome);
    while (this.recent.size > MAX_RECENT_OUTCOMES) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  private async selectEligibleGateway(requestedGatewayId?: string): Promise<
    | { ok: true; providerId: string; gateway: Exclude<Gateway, ExternalGateway>; protocol: GatewayProtocol }
    | { ok: true; providerId?: undefined; gateway: ExternalGateway; protocol: GatewayProtocol }
    | { ok: false; reason: string; gatewayId?: string }
  > {
    let providerId: string | undefined;
    try { if (this.leasePlugin) providerId = this.gatewayProvider?.(); } catch { /* External entries need no provider. */ }
    const catalog = await readCatalog(this.home, ["gateway"]);
    const allGateways = catalog.resources
      .filter((r): r is Gateway => r.kind === "gateway")
      .sort((a, b) => a.id.localeCompare(b.id));
    const requested = allGateways.find(({ id }) => id === requestedGatewayId);
    const selectExternal = (gateway: ExternalGateway) => {
      const key = gateway.apiKey && this.vault.externalGatewayKeyStatus(gateway.id, gatewayDestinationDigest(gateway));
      if (key?.destinationChanged) {
        return { ok: false, reason: "GATEWAY_KEY_DESTINATION_CHANGED", gatewayId: gateway.id } as const;
      }
      if ((key && !key.configured) || !resolveGatewayModel(gateway)) {
        return { ok: false, reason: "GATEWAY_NOT_READY" } as const;
      }
      return { ok: true, gateway, protocol: gateway.protocol } as const;
    };
    if (requested && isExternalGateway(requested)) {
      return selectExternal(requested);
    }
    if (!providerId) {
      const candidates = requestedGatewayId === undefined ? allGateways.filter(isExternalGateway) : [];
      const selections = candidates.map(selectExternal);
      const preferred = selections.find(selection => selection.ok) ??
        selections.find(selection => !selection.ok && selection.reason === "GATEWAY_KEY_DESTINATION_CHANGED");
      if (preferred) return preferred;
      return { ok: false, reason: candidates.length ? "GATEWAY_NOT_READY" : "GATEWAY_PROVIDER_UNAVAILABLE" };
    }
    if (allGateways.length === 0) {
      return { ok: false, reason: "NO_AUTHORIZED_GATEWAY" };
    }

    const statuses = await this.vault.gatewayStatus(providerId, allGateways.filter(isProviderGateway).map((g) => g.id));
    const statusById = new Map(statuses.map((s) => [s.gatewayId, s]));

    const isDirectAuthorized = (gw: Gateway): gw is ProviderGateway => {
      if (!isProviderGateway(gw)) return false;
      if (!SUPPORTED_PROTOCOLS.has(gw.protocol)) return false;
      const st = statusById.get(gw.id);
      if (!st || st.confirmedDigest !== gatewayDestinationDigest(gw)) return false;
      const authMode = gw.authMode ?? "api-key";
      if (authMode === "none") return true;
      if (authMode === "api-key") return st.apiKeyConfigured === true;
      if (authMode === "subscription") return st.subscriptionAuthorized === true;
      return false;
    };

    const directProtocol = (gw: ProviderGateway): GatewayProtocol | undefined => {
      const model = resolveGatewayModel(gw);
      if (!model) return undefined;
      return resolveProviderModelEndpoint(gw, model).endpoint.protocol;
    };

    const gatewayById = new Map(allGateways.map((g) => [g.id, g]));
    const readyGroupProtocol = (gw: Gateway): GatewayProtocol | undefined => {
      if (!isGatewayGroup(gw)) return undefined;
      const groupModel = resolveGatewayModel(gw);
      const entries = gw.virtualModels?.length
        ? (() => {
            const targetVm = gw.virtualModels.find((vm) => vm.exposed !== false && vm.id === groupModel);
            return targetVm ? targetVm.routes.map((route) => ({ route, modelHint: route.model ?? targetVm.id })) : [];
          })()
        : gw.routes.map((route) => ({ route, modelHint: route.model }));
      for (const { route, modelHint } of entries) {
        if (route.enabled === false) continue;
        const target = gatewayById.get(route.gatewayId);
        if (!target || !isDirectAuthorized(target)) continue;
        const resolved = resolveProviderModelEndpoint(target, modelHint ?? groupModel);
        const hasModel = Boolean(groupModel || route.model || resolved.endpoint.defaultModel || resolved.endpoint.models?.[0]?.id || resolveGatewayModel(target));
        if (!hasModel) continue;
        return resolved.endpoint.protocol;
      }
      return undefined;
    };

    if (requestedGatewayId !== undefined) {
      const target = requested;
      if (!target) return { ok: false, reason: "GATEWAY_NOT_FOUND" };
      if (isDirectAuthorized(target)) {
        const protocol = directProtocol(target);
        if (protocol) return { ok: true, providerId, gateway: target, protocol };
      }
      const groupProtocol = readyGroupProtocol(target);
      if (groupProtocol && isGatewayGroup(target)) {
        return { ok: true, providerId, gateway: target, protocol: groupProtocol };
      }
      return { ok: false, reason: "GATEWAY_NOT_READY" };
    }

    for (const candidate of allGateways) {
      if (isDirectAuthorized(candidate)) {
        const protocol = directProtocol(candidate);
        if (protocol) return { ok: true, providerId, gateway: candidate, protocol };
      }
    }

    for (const candidate of allGateways) {
      const groupProtocol = readyGroupProtocol(candidate);
      if (groupProtocol && isGatewayGroup(candidate)) {
        return { ok: true, providerId, gateway: candidate, protocol: groupProtocol };
      }
    }

    return { ok: false, reason: "NO_AUTHORIZED_GATEWAY" };
  }

  async status(params: Record<string, unknown> = {}, caller?: RpcCallContext): Promise<HostTextStatusResult> {
    this.assertCaller(caller);
    fields(params, ["gatewayId"]);
    const gatewayId = params.gatewayId === undefined ? undefined : checkId(params.gatewayId);
    const selected = await this.selectEligibleGateway(gatewayId);
    if (!selected.ok) {
      return { available: false, reason: selected.reason };
    }
    return {
      available: true,
      gatewayId: selected.gateway.id,
      protocol: selected.protocol,
    };
  }

  async complete(params: Record<string, unknown>, caller?: RpcCallContext): Promise<string> {
    this.assertCaller(caller);
    fields(params, ["requestId", "systemPrompt", "prompt", "gatewayId", "model"]);
    const requestId = parseUuid(params.requestId, "requestId");
    const systemPrompt = parseBoundedPrompt(params.systemPrompt, "systemPrompt", MAX_SYSTEM_PROMPT_CHARS);
    const prompt = parseBoundedPrompt(params.prompt, "prompt", MAX_PROMPT_CHARS);
    const gatewayId = params.gatewayId === undefined ? undefined : checkId(params.gatewayId);
    let requestedModel: string | undefined;
    if (params.model !== undefined) {
      if (typeof params.model !== "string" || !params.model.trim() || /[\x00\r\n]/.test(params.model)) {
        throw invalidArgument("model must be a non-empty single-line string.");
      }
      requestedModel = params.model.trim();
    }

    if (this.active.has(requestId)) {
      throw busy("A host text completion with this requestId is already in flight.", { requestId });
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry: ActiveTextRequest = {
      requestId,
      controller: new AbortController(),
      cancelled: false,
      timedOut: false,
      closed: false,
      done,
      resolveDone,
    };
    this.active.set(requestId, entry);

    let pluginLease: PluginLease | undefined;
    let gatewayLeaseId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let completionText: string | undefined;
    let completionError: unknown;

    try {
      const selected = await this.selectEligibleGateway(gatewayId);
      if (!selected.ok) {
        if (selected.reason === "GATEWAY_KEY_DESTINATION_CHANGED" && selected.gatewayId) {
          entry.closed = true;
          throw externalGatewayDestinationChanged(selected.gatewayId);
        }
        throw failedPrecondition("No authorized tool-free model gateway is available.", {
          code: "TOOL_FREE_SUMMARIZER_UNAVAILABLE",
          reason: selected.reason,
        });
      }
      if (entry.cancelled) {
        throw unavailable("Host text completion was cancelled.", {
          code: "TEXT_COMPLETE_CANCELLED",
          requestId,
        });
      }

      let endpoint: HarnessModelEndpoint;
      const external = selected.providerId === undefined ? selected.gateway : undefined;
      if (selected.providerId === undefined) {
        entry.closed = true;
        endpoint = buildExternalGatewayEndpoint(selected.gateway, this.vault);
        if (endpoint.protocol === "anthropic-messages") {
          endpoint.baseUrl = gatewayBaseUrl(endpoint.baseUrl, false);
        }
      } else {
        pluginLease = await this.leasePlugin!(selected.providerId);
        if (entry.cancelled) {
          throw unavailable("Host text completion was cancelled.", { code: "TEXT_COMPLETE_CANCELLED", requestId });
        }
        const issued = await pluginLease.call<{ leaseId?: unknown; endpoint?: unknown }>("gateway.issueEndpoint", {
          gatewayId: selected.gateway.id, targetId: "host-text-complete", protocol: selected.protocol,
        }, CORE_CALLER);
        if (typeof issued?.leaseId === "string") gatewayLeaseId = issued.leaseId.trim();
        if (!gatewayLeaseId) {
          throw failedPrecondition("Gateway plugin returned a missing leaseId.", {
            code: "GATEWAY_ENDPOINT_INVALID", gatewayId: selected.gateway.id,
          });
        }
        endpoint = validateIssuedGatewayEndpoint(selected.gateway, issued.endpoint, selected.protocol);
      }
      const model = resolveGatewayModel(selected.gateway, endpoint, requestedModel);
      if (!model) {
        throw failedPrecondition("No model is configured on the selected gateway.", {
          code: "TOOL_FREE_SUMMARIZER_UNAVAILABLE",
          gatewayId: selected.gateway.id,
        });
      }

      if (entry.cancelled) {
        throw unavailable("Host text completion was cancelled.", {
          code: "TEXT_COMPLETE_CANCELLED",
          requestId,
        });
      }

      const requestModel = external?.models?.find(({ id }) => id === model)?.requestModel ?? model;
      const req = buildTextRequest(endpoint, requestModel, systemPrompt, prompt, !external || Boolean(external.apiKey));
      timer = setTimeout(() => {
        entry.timedOut = true;
        entry.controller.abort();
      }, external?.timeoutMs ?? this.timeoutMs);
      timer.unref?.();

      const res = await fetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: req.body,
        signal: entry.controller.signal,
        redirect: "error",
      });

      const rawText = await res.text();
      if (!res.ok) {
        throw unavailable(`Model gateway returned HTTP ${res.status}.`, {
          code: "GATEWAY_UPSTREAM_ERROR",
          requestId,
          status: res.status,
        });
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        throw unavailable("Model gateway returned non-JSON response.", {
          code: "GATEWAY_UPSTREAM_ERROR",
          requestId,
        });
      }

      const extracted = extractPlainText(endpoint.protocol ?? selected.protocol, parsedJson);
      if (!extracted.trim()) {
        throw unavailable("Model gateway returned an empty text response.", {
          code: "EMPTY_TEXT_RESPONSE",
          requestId,
        });
      }
      completionText = extracted;
    } catch (error) {
      completionError = error;
    } finally {
      if (timer) clearTimeout(timer);
      try {
        if (gatewayLeaseId && pluginLease) {
          const leaseId = gatewayLeaseId;
          gatewayLeaseId = undefined;
          try {
            const revoked = await pluginLease.call<unknown>(
              "gateway.revokeEndpoint",
              { leaseId },
              CORE_CALLER,
            );
            entry.closed = revoked === true;
          } catch { /* A plugin lease requires an explicit revocation receipt. */ }
        }
      } finally {
        if (pluginLease) {
          const lease = pluginLease;
          pluginLease = undefined;
          lease.release();
        }
        this.rememberOutcome(requestId, { closed: entry.closed });
        this.active.delete(requestId);
        entry.resolveDone();
      }
    }

    const { closed } = entry;

    if (entry.cancelled) {
      throw unavailable("Host text completion was cancelled.", {
        code: "TEXT_COMPLETE_CANCELLED",
        requestId,
        closed,
      });
    }

    if (completionError !== undefined) {
      if (entry.timedOut) {
        throw new VortexError("TIMEOUT", "Host text completion timed out.", {
          code: "TEXT_COMPLETE_TIMEOUT",
          requestId,
          closed,
        });
      }
      if (isVortexError(completionError)) {
        throw new VortexError(completionError.code, completionError.message, {
          ...(completionError.details ?? {}),
          requestId,
          closed,
        });
      }
      throw unavailable(
        completionError instanceof Error ? completionError.message : "Host text completion failed.",
        { code: "GATEWAY_UPSTREAM_ERROR", requestId, closed },
      );
    }

    if (!closed) {
      throw unavailable("Model gateway lease revocation was not confirmed.", {
        code: "GATEWAY_LEASE_REVOKE_UNCONFIRMED",
        requestId,
        closed: false,
      });
    }

    return completionText!;
  }

  async cancel(params: Record<string, unknown>, caller?: RpcCallContext): Promise<HostTextCancelResult> {
    this.assertCaller(caller);
    fields(params, ["requestId"]);
    const requestId = parseUuid(params.requestId, "requestId");
    const active = this.active.get(requestId);
    if (active) {
      active.cancelled = true;
      active.controller.abort();
      await active.done;
      return { closed: active.closed };
    }
    const recent = this.recent.get(requestId);
    if (recent) {
      return { closed: recent.closed };
    }
    return { closed: false };
  }

  async dispose(): Promise<void> {
    const inflight = [...this.active.values()];
    for (const entry of inflight) {
      entry.cancelled = true;
      entry.controller.abort();
    }
    await Promise.allSettled(inflight.map((entry) => entry.done));
  }
}
