import {
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS,
  type GatewayProtocol,
  type HarnessModelCatalogGrouping,
  type HarnessesListModelsResult,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import type { PaperComboboxOption } from "./paper-combobox.js";
import type { SelectOptionItem } from "./inputs.js";

export { MAX_CONTEXT_WINDOW_TOKENS, MIN_CONTEXT_WINDOW_TOKENS };

export type ModelSupplyMode = "native" | "account" | "gateway";

export const GATEWAY_PROTOCOL_ORDER: readonly GatewayProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
] as const;

export const GATEWAY_PROTOCOL_SHORT: Record<GatewayProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
};

export interface GatewayEndpointSummary {
  upstreamUrl?: string;
  enabled?: boolean;
  defaultModel?: string;
  models?: ReadonlyArray<{ id: string; requestModel?: string; contextLength?: number; label?: string; name?: string }>;
  headers?: Record<string, string>;
}

export interface GatewayCatalogModelSource {
  id: string;
  providerId?: string;
  providerName?: string;
  requestModel?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  displayName?: string;
  label?: string;
  name?: string;
  protocol?: GatewayProtocol;
  protocols?: readonly GatewayProtocol[];
}

export interface GatewayModelSource {
  id?: string;
  name?: string;
  entryKind?: "provider" | "group" | "external";
  protocol?: GatewayProtocol;
  protocols?: readonly GatewayProtocol[];
  nativeProtocols?: readonly GatewayProtocol[];
  endpoints?: Partial<Record<GatewayProtocol, GatewayEndpointSummary>>;
  defaultModel?: string;
  defaultModelsByProtocol?: Partial<Record<GatewayProtocol, string>>;
  models?: ReadonlyArray<GatewayCatalogModelSource>;
  aggregatedModels?: ReadonlyArray<GatewayCatalogModelSource>;
  virtualModels?: ReadonlyArray<{ id: string; displayName?: string; name?: string; exposed?: boolean }>;
  routes?: ReadonlyArray<{ model?: string; enabled?: boolean }>;
  routeCount?: number;
  virtualModelCount?: number;
}

export interface ModelCandidateItem {
  id: string;
  requestModel?: string;
  contextLength?: number;
  contextWindowTokens?: number;
  label?: string;
  providerId?: string;
  protocol?: GatewayProtocol;
  protocols?: readonly GatewayProtocol[];
  recommended?: boolean;
  reasoningEfforts?: readonly string[];
}

export interface ModelEffortCapabilities {
  modelOverride?: boolean;
  contextWindowOverride?: boolean;
  reasoningEfforts?: readonly string[];
  supportedModelProtocols?: readonly GatewayProtocol[];
}

export interface ContextWindowPresetItem {
  readonly tokens: number;
  readonly label: string;
}

export const CONTEXT_WINDOW_PRESETS: readonly ContextWindowPresetItem[] = [
  { tokens: 128_000, label: "128K" },
  { tokens: 200_000, label: "200K" },
  { tokens: 256_000, label: "256K" },
  { tokens: 512_000, label: "512K" },
  { tokens: 1_000_000, label: "1M" },
] as const;

export type InheritedContextWindowSource = "gateway" | "native" | "static";

export type ParsedContextWindowInput =
  | { kind: "empty" }
  | { kind: "valid"; tokens: number }
  | { kind: "invalid" };

export function validPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function validContextWindowTokens(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_CONTEXT_WINDOW_TOKENS &&
    value <= MAX_CONTEXT_WINDOW_TOKENS
    ? value
    : undefined;
}

export function parseContextWindowTokensInput(raw: string): ParsedContextWindowInput {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "empty" };
  if (/^\d+$/.test(trimmed) || /^\d{1,3}(?:,\d{3})+$/.test(trimmed) || /^\d{1,3}(?:_\d{3})+$/.test(trimmed)) {
    const tokens = validContextWindowTokens(Number(trimmed.replace(/[,_]/g, "")));
    return tokens !== undefined ? { kind: "valid", tokens } : { kind: "invalid" };
  }
  const unitMatch = /^(\d+)\s*([kKmM])$/.exec(trimmed);
  if (unitMatch) {
    const multiplier = unitMatch[2].toLowerCase() === "m" ? 1_000_000 : 1_000;
    const tokens = validContextWindowTokens(Number(unitMatch[1]) * multiplier);
    return tokens !== undefined ? { kind: "valid", tokens } : { kind: "invalid" };
  }
  return { kind: "invalid" };
}

export interface ResolvedContextWindowFieldState {
  supported: boolean;
  invalid: boolean;
  parsed: ParsedContextWindowInput;
  effectiveOverrideTokens: number | undefined;
  inheritedTokens: number | undefined;
}

export function resolveContextWindowFieldState(input: {
  value: string;
  capabilities?: ModelEffortCapabilities | null;
  inheritedTokens?: number;
}): ResolvedContextWindowFieldState {
  const supported = input.capabilities?.contextWindowOverride === true;
  const parsed = parseContextWindowTokensInput(input.value);
  const inheritedTokens = validPositiveInt(input.inheritedTokens);
  return {
    supported,
    invalid: supported && parsed.kind === "invalid",
    parsed,
    effectiveOverrideTokens: supported && parsed.kind === "valid" ? parsed.tokens : undefined,
    inheritedTokens,
  };
}

function dedupeProtocols(raw?: readonly GatewayProtocol[]): GatewayProtocol[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: GatewayProtocol[] = [];
  for (const protocol of raw) {
    if (GATEWAY_PROTOCOL_ORDER.includes(protocol) && !out.includes(protocol)) {
      out.push(protocol);
    }
  }
  return out;
}

/**
 * Upstream protocols natively exposed by the gateway (provider's enabled endpoints,
 * union of enabled route provider protocols for a group, or single protocol for external).
 */
export function getGatewayNativeProtocolsUi(gateway?: GatewayModelSource | null): GatewayProtocol[] {
  if (!gateway) return [];
  const declaredNative = dedupeProtocols(gateway.nativeProtocols);
  if (declaredNative.length > 0) return declaredNative;
  if (gateway.entryKind === "external") {
    return gateway.protocol ? [gateway.protocol] : [];
  }
  if (gateway.entryKind === "group") {
    const agg = gateway.aggregatedModels ?? gateway.models;
    if (Array.isArray(agg) && agg.length > 0) {
      const union: GatewayProtocol[] = [];
      for (const m of agg) {
        for (const p of m.protocols ?? (m.protocol ? [m.protocol] : [])) {
          if (GATEWAY_PROTOCOL_ORDER.includes(p) && !union.includes(p)) union.push(p);
        }
      }
      if (union.length > 0) return union;
    }
    return [];
  }
  if (gateway.endpoints && gateway.protocol) {
    return [
      gateway.protocol,
      ...GATEWAY_PROTOCOL_ORDER.filter(
        (protocol) =>
          protocol !== gateway.protocol &&
          gateway.endpoints?.[protocol] !== undefined &&
          gateway.endpoints[protocol]?.enabled !== false,
      ),
    ];
  }
  return gateway.protocol ? [gateway.protocol] : [];
}

/**
 * Ingress protocols accepted by the gateway when bound to an identity.
 * Consumes core-derived `gateway.protocols` first to avoid duplicating core logic in UI.
 */
export function getGatewayIngressProtocolsUi(gateway?: GatewayModelSource | null): GatewayProtocol[] {
  if (!gateway) return [];
  const fromCore = dedupeProtocols(gateway.protocols);
  if (fromCore.length > 0) return fromCore;
  if (gateway.entryKind === "external") {
    return gateway.protocol ? [gateway.protocol] : [];
  }
  return [...GATEWAY_PROTOCOL_ORDER];
}

/**
 * Checks whether a gateway can serve a harness declaring `supportedProtocols`.
 * - `supportedProtocols === undefined`: adapter capabilities unknown, allow.
 * - `supportedProtocols.length === 0`: harness does not support custom model gateways, reject.
 * - Otherwise requires intersection with `getGatewayIngressProtocolsUi(gateway)`.
 */
export function isGatewayCompatibleWithProtocols(
  gateway?: GatewayModelSource | null,
  supportedProtocols?: readonly GatewayProtocol[],
): boolean {
  if (!gateway) return false;
  if (supportedProtocols === undefined) return true;
  if (supportedProtocols.length === 0) return false;
  const ingress = getGatewayIngressProtocolsUi(gateway);
  return ingress.some((p) => supportedProtocols.includes(p));
}

export interface ProviderCatalogModelSummary {
  id: string;
  requestModel?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  protocols: GatewayProtocol[];
  isDefault?: boolean;
}

export interface ProviderCatalogModelSource {
  entryKind?: string;
  protocol?: GatewayProtocol;
  defaultModel?: string;
  models?: ReadonlyArray<{
    id: string;
    requestModel?: string;
    contextLength?: number;
    maxOutputTokens?: number;
  }>;
  endpoints?: Partial<
    Record<
      GatewayProtocol,
      {
        enabled?: boolean;
        defaultModel?: string;
        models?: ReadonlyArray<{
          id: string;
          requestModel?: string;
          contextLength?: number;
          maxOutputTokens?: number;
        }>;
      }
    >
  >;
}

/**
 * Collects declared models (plus per-endpoint defaultModel) across all enabled
 * native protocols of a provider gateway in stable declaration order.
 */
export function collectProviderCatalogModelsUi(
  gw: ProviderCatalogModelSource,
): ProviderCatalogModelSummary[] {
  if (gw.entryKind === "group") return [];
  const enabledProtos = getGatewayNativeProtocolsUi({
    entryKind: "provider",
    protocol: gw.protocol,
    endpoints: gw.endpoints,
  });
  const byId = new Map<string, ProviderCatalogModelSummary>();
  const ordered: ProviderCatalogModelSummary[] = [];

  const upsert = (
    rawId: string | undefined,
    proto: GatewayProtocol | undefined,
    meta: { requestModel?: string; contextLength?: unknown; maxOutputTokens?: unknown; isDefault?: boolean } = {},
  ) => {
    const id = rawId?.trim();
    if (!id) return;
    const reqModel = meta.requestModel?.trim();
    const ctx = validPositiveInt(meta.contextLength);
    const maxOut = validPositiveInt(meta.maxOutputTokens);
    const existing = byId.get(id);
    if (existing) {
      if (proto && !existing.protocols.includes(proto)) existing.protocols.push(proto);
      if (!existing.requestModel && reqModel && reqModel !== id) existing.requestModel = reqModel;
      if (meta.isDefault) existing.isDefault = true;
      if (ctx !== undefined && (existing.contextLength === undefined || ctx < existing.contextLength)) {
        existing.contextLength = ctx;
      }
      if (maxOut !== undefined && existing.maxOutputTokens === undefined) {
        existing.maxOutputTokens = maxOut;
      }
      return;
    }
    const entry: ProviderCatalogModelSummary = {
      id,
      ...(reqModel && reqModel !== id ? { requestModel: reqModel } : {}),
      ...(ctx !== undefined ? { contextLength: ctx } : {}),
      ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
      protocols: proto ? [proto] : [],
      ...(meta.isDefault ? { isDefault: true } : {}),
    };
    byId.set(id, entry);
    ordered.push(entry);
  };

  if (enabledProtos.length > 0) {
    for (const proto of enabledProtos) {
      const ep = gw.endpoints?.[proto];
      const primary = proto === gw.protocol;
      const epModels = ep?.models ?? (primary ? gw.models : undefined) ?? [];
      const epDefault = ep?.defaultModel ?? (primary ? gw.defaultModel : undefined);
      for (const m of epModels) {
        upsert(m.id, proto, {
          requestModel: m.requestModel,
          contextLength: m.contextLength,
          maxOutputTokens: m.maxOutputTokens,
          isDefault: Boolean(epDefault && m.id === epDefault),
        });
      }
      if (epDefault) upsert(epDefault, proto, { isDefault: true });
    }
  } else {
    for (const m of gw.models ?? []) {
      upsert(m.id, gw.protocol, {
        requestModel: m.requestModel,
        contextLength: m.contextLength,
        maxOutputTokens: m.maxOutputTokens,
        isDefault: Boolean(gw.defaultModel && m.id === gw.defaultModel),
      });
    }
    if (gw.defaultModel) upsert(gw.defaultModel, gw.protocol, { isDefault: true });
  }
  return ordered;
}

export function formatGatewayProtocolsShort(protocols: readonly GatewayProtocol[]): string {
  return protocols.map((protocol) => GATEWAY_PROTOCOL_SHORT[protocol] ?? protocol).join(" · ");
}

export interface GroupedGatewayOptionItem extends GatewayModelSource {
  id: string;
  name: string;
}

/**
 * Builds the unified 3-section model-group dropdown options for identity editors:
 * 1. Custom Model Groups (entryKind === "group")
 * 2. Provider Default Model Groups (managed providers projected as single-route defaults)
 * 3. External Gateways (entryKind === "external")
 */
export function buildGroupedGatewayOptions(
  gateways: readonly GroupedGatewayOptionItem[],
  options: {
    supportedProtocols?: readonly GatewayProtocol[];
    currentGatewayId?: string;
    missingLabel?: (id: string) => string;
  } = {},
): SelectOptionItem[] {
  const { supportedProtocols, currentGatewayId, missingLabel } = options;
  const customGroups: GroupedGatewayOptionItem[] = [];
  const defaultGroups: GroupedGatewayOptionItem[] = [];
  const externals: GroupedGatewayOptionItem[] = [];
  for (const gw of gateways) {
    if (gw.entryKind === "group") customGroups.push(gw);
    else if (gw.entryKind === "external") externals.push(gw);
    else defaultGroups.push(gw);
  }

  const customHeader = tr("shared.identity.gwSectionCustom", "自定义模型组");
  const defaultHeader = tr("shared.identity.gwSectionProviderDefault", "供应商默认模型组");
  const externalHeader = tr("shared.identity.gwSectionExternal", "外部网关");

  const toOption = (gw: GroupedGatewayOptionItem, group: string): SelectOptionItem => {
    const preferredModel = resolvePreferredGatewayDefaultModel(gw, supportedProtocols);
    if (gw.entryKind === "group") {
      const vmCount =
        gw.virtualModelCount ??
        (Array.isArray(gw.virtualModels) ? gw.virtualModels.filter((vm) => vm.exposed !== false).length : 0);
      const routeCount =
        gw.routeCount ??
        (Array.isArray(gw.routes) ? gw.routes.filter((r) => r.enabled !== false).length : 0);
      const scaleTag =
        vmCount > 0
          ? tr("shared.identity.gwGroupModelsCount", "{count} 个模型", { count: vmCount })
          : routeCount > 0
            ? tr("shared.identity.gwGroupRoutesCount", "{count} 条路线", { count: routeCount })
            : tr("shared.identity.gwGroupTag", "模型组");
      const nativeProtos = getGatewayNativeProtocolsUi(gw);
      const protoHint = nativeProtos.length > 0 ? formatGatewayProtocolsShort(nativeProtos) : "";
      return {
        value: gw.id,
        label: gw.name,
        group,
        description: [scaleTag, protoHint, preferredModel].filter(Boolean).join(" · "),
      };
    }
    if (gw.entryKind === "external") {
      const extTag = tr("shared.identity.gatewayExternalTag", "外部网关");
      const protoText = gw.protocol ? (GATEWAY_PROTOCOL_SHORT[gw.protocol] ?? gw.protocol) : "";
      return {
        value: gw.id,
        label: gw.name,
        group,
        description: [extTag, protoText, preferredModel].filter(Boolean).join(" · "),
      };
    }
    const defaultTag = tr("shared.identity.gwProviderDefaultTag", "默认单路");
    const nativeProtos = getGatewayNativeProtocolsUi(gw);
    const protoText = nativeProtos.length > 0 ? formatGatewayProtocolsShort(nativeProtos) : "";
    return {
      value: gw.id,
      label: gw.name,
      group,
      description: [defaultTag, protoText, preferredModel].filter(Boolean).join(" · "),
    };
  };

  const out: SelectOptionItem[] = [
    ...customGroups.map((gw) => toOption(gw, customHeader)),
    ...defaultGroups.map((gw) => toOption(gw, defaultHeader)),
    ...externals.map((gw) => toOption(gw, externalHeader)),
  ];

  const trimmedCurrent = currentGatewayId?.trim() ?? "";
  if (trimmedCurrent && !out.some((o) => o.value === trimmedCurrent)) {
    out.push({
      value: trimmedCurrent,
      label: missingLabel
        ? missingLabel(trimmedCurrent)
        : tr("shared.identity.missingGatewayOpt", "{id}（未找到）", { id: trimmedCurrent }),
    });
  }
  return out;
}

export function resolvePreferredGatewayDefaultModel(
  gateway?: GatewayModelSource | null,
  supportedProtocols?: readonly GatewayProtocol[],
): string | undefined {
  if (!gateway) return undefined;
  const native = getGatewayNativeProtocolsUi(gateway);
  const supported = supportedProtocols?.length ? new Set(supportedProtocols) : null;
  if (supported && gateway.entryKind !== "group") {
    for (const protocol of native) {
      if (!supported.has(protocol)) continue;
      const fromEndpoint =
        gateway.endpoints?.[protocol]?.defaultModel?.trim() ||
        (protocol === gateway.protocol ? gateway.defaultModel?.trim() : "");
      if (fromEndpoint) return fromEndpoint;
      const fromMap = gateway.defaultModelsByProtocol?.[protocol]?.trim();
      if (fromMap) return fromMap;
    }
  }
  const explicitDefault = gateway.defaultModel?.trim();
  if (gateway.entryKind === "group") {
    if (Array.isArray(gateway.aggregatedModels)) {
      if (explicitDefault && gateway.aggregatedModels.some((m) => m?.id?.trim() === explicitDefault)) {
        return explicitDefault;
      }
      return gateway.aggregatedModels[0]?.id?.trim() || undefined;
    }
    if (Array.isArray(gateway.virtualModels) && gateway.virtualModels.length > 0) {
      const exposed = gateway.virtualModels.filter((vm) => vm?.exposed !== false && vm?.id?.trim());
      if (explicitDefault && exposed.some((vm) => vm.id.trim() === explicitDefault)) {
        return explicitDefault;
      }
      return exposed[0]?.id?.trim() || undefined;
    }
    if (explicitDefault) return explicitDefault;
    return gateway.models?.[0]?.id?.trim() || undefined;
  }
  return explicitDefault || undefined;
}

export function extractGatewayModelCandidates(
  gateway?: GatewayModelSource | null,
  supportedProtocols?: readonly GatewayProtocol[],
): ModelCandidateItem[] {
  if (!gateway) return [];
  const nativeProtocols = getGatewayNativeProtocolsUi(gateway);
  const isGroup = gateway.entryKind === "group";
  const isMultiProtocol = nativeProtocols.length > 1 || isGroup;
  const byId = new Map<string, ModelCandidateItem & { _protocols: GatewayProtocol[] }>();
  const ordered: Array<ModelCandidateItem & { _protocols: GatewayProtocol[] }> = [];

  const add = (
    idRaw?: string,
    labelRaw?: string,
    itemProtocols?: readonly GatewayProtocol[],
    meta?: Pick<GatewayCatalogModelSource, "requestModel" | "contextLength" | "providerId" | "providerName">,
  ) => {
    const id = idRaw?.trim() ?? "";
    if (!id) return;
    const validProtos = (itemProtocols ?? []).filter((p): p is GatewayProtocol =>
      GATEWAY_PROTOCOL_ORDER.includes(p),
    );
    const requestModel = meta?.requestModel?.trim() || undefined;
    const contextLength = validPositiveInt(meta?.contextLength);
    const providerId = meta?.providerName?.trim() || meta?.providerId?.trim();
    const existing = byId.get(id);
    if (existing) {
      if (!existing.label && labelRaw?.trim() && labelRaw.trim() !== id) {
        existing.label = labelRaw.trim();
      }
      if (!existing.requestModel && requestModel) existing.requestModel = requestModel;
      if (!existing.providerId && providerId) existing.providerId = providerId;
      if (existing.contextLength === undefined && contextLength !== undefined) {
        existing.contextLength = contextLength;
      }
      for (const p of validProtos) {
        if (!existing._protocols.includes(p)) existing._protocols.push(p);
      }
      return;
    }
    const label = labelRaw?.trim();
    const entry: ModelCandidateItem & { _protocols: GatewayProtocol[] } = {
      id,
      ...(requestModel ? { requestModel } : {}),
      ...(providerId ? { providerId } : {}),
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(label && label !== id ? { label } : {}),
      _protocols: [...validProtos],
    };
    byId.set(id, entry);
    ordered.push(entry);
  };

  const hasEndpoints = Boolean(
    gateway.endpoints && !isGroup && gateway.entryKind !== "external" && gateway.protocol,
  );
  if (hasEndpoints) {
    for (const protocol of nativeProtocols) {
      const ep = gateway.endpoints?.[protocol];
      const primary = protocol === gateway.protocol;
      const epDefault = ep?.defaultModel ?? (primary ? gateway.defaultModel : undefined);
      const epModels = ep?.models ?? (primary ? gateway.models : undefined) ?? [];
      if (epDefault) add(epDefault, undefined, [protocol]);
      for (const m of epModels) {
        add(m?.id, m?.label ?? m?.name, [protocol], {
          requestModel: m?.requestModel,
          contextLength: m?.contextLength,
        });
      }
    }
  } else if (isGroup && Array.isArray(gateway.aggregatedModels)) {
    for (const m of gateway.aggregatedModels) {
      const protos = m?.protocols?.length ? m.protocols : m?.protocol ? [m.protocol] : undefined;
      add(m?.id, m?.displayName ?? m?.label ?? m?.name, protos, m);
    }
  } else if (isGroup && Array.isArray(gateway.virtualModels) && gateway.virtualModels.length > 0) {
    for (const vm of gateway.virtualModels) {
      if (vm?.exposed === false) continue;
      add(vm?.id, vm?.displayName ?? vm?.name);
    }
  } else {
    const fallbackProto = !isGroup && gateway.protocol ? [gateway.protocol] : undefined;
    if (gateway.defaultModel) add(gateway.defaultModel, undefined, fallbackProto);
    if (gateway.defaultModelsByProtocol) {
      for (const protocol of nativeProtocols) {
        const def = gateway.defaultModelsByProtocol[protocol];
        if (def) add(def, undefined, [protocol]);
      }
    }
    if (Array.isArray(gateway.virtualModels)) {
      for (const vm of gateway.virtualModels) {
        if (vm?.exposed === false) continue;
        add(vm?.id, vm?.displayName ?? vm?.name);
      }
    }
    if (Array.isArray(gateway.models)) {
      for (const m of gateway.models) {
        const protos = m?.protocols?.length ? m.protocols : m?.protocol ? [m.protocol] : fallbackProto;
        add(m?.id, m?.displayName ?? m?.label ?? m?.name, protos, m);
      }
    }
    if (Array.isArray(gateway.routes)) {
      for (const route of gateway.routes) {
        if (route?.enabled === false) continue;
        add(route?.model);
      }
    }
  }

  const supportedSet = supportedProtocols?.length ? new Set(supportedProtocols) : null;
  const finalized = ordered.map(({ _protocols, ...item }) => {
    const hasProtoInfo =
      _protocols.length > 0 && (isMultiProtocol || _protocols.some((p) => p !== gateway.protocol));
    const nativeMatch = Boolean(supportedSet && _protocols.some((p) => supportedSet.has(p)));
    return {
      ...item,
      ...(hasProtoInfo ? { protocol: _protocols[0], protocols: _protocols } : {}),
      ...(isMultiProtocol && nativeMatch ? { recommended: true } : {}),
    };
  });

  if (isMultiProtocol && supportedSet) {
    const nativeItems = finalized.filter((item) => item.recommended);
    const otherItems = finalized.filter((item) => !item.recommended);
    return [...nativeItems, ...otherItems];
  }
  return finalized;
}

export function resolveModelCandidates(input: {
  supplyMode: ModelSupplyMode;
  gateway?: GatewayModelSource | null;
  discovered?: HarnessesListModelsResult | null;
  modelOverride?: boolean;
  supportedProtocols?: readonly GatewayProtocol[];
}): ModelCandidateItem[] {
  if (input.modelOverride === false) return [];
  if (input.supplyMode === "gateway") {
    return extractGatewayModelCandidates(input.gateway, input.supportedProtocols);
  }
  const raw = input.discovered?.models;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: ModelCandidateItem[] = [];
  for (const item of raw) {
    const id = item?.id?.trim() ?? "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const contextWindowTokens = validPositiveInt(item.contextWindowTokens);
    out.push({
      id,
      ...(item.label?.trim() ? { label: item.label.trim() } : {}),
      ...(item.providerId?.trim() ? { providerId: item.providerId.trim() } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      ...(Array.isArray(item.reasoningEfforts) ? { reasoningEfforts: item.reasoningEfforts } : {}),
    });
  }
  return out;
}

export function resolveModelCatalogGrouping(input: {
  supplyMode: ModelSupplyMode;
  gateway?: GatewayModelSource | null;
  discovered?: HarnessesListModelsResult | null;
  candidates?: readonly ModelCandidateItem[];
}): HarnessModelCatalogGrouping {
  if (input.supplyMode === "gateway") {
    if (input.gateway?.entryKind !== "group") return "none";
    const candidates = input.candidates ?? extractGatewayModelCandidates(input.gateway);
    const providers = new Set(candidates.map((item) => item.providerId?.trim().toLowerCase()).filter(Boolean));
    return providers.size >= 2 ? "provider" : "none";
  }
  const discovered = input.discovered;
  return discovered && !("degraded" in discovered) ? (discovered.grouping ?? "none") : "none";
}

export function toModelComboboxOptions(
  candidates: readonly ModelCandidateItem[],
  defaultModelHint?: string,
): PaperComboboxOption[] {
  const defaultId = defaultModelHint?.trim() ?? "";
  const defaultTag = tr("shared.identity.modelDefaultTag", "默认");
  const recommendedTag = tr("shared.identity.modelRecommendedTag", "推荐");
  return candidates.map((item) => {
    const protoText = item.protocols?.length
      ? formatGatewayProtocolsShort(item.protocols)
      : item.protocol
        ? (GATEWAY_PROTOCOL_SHORT[item.protocol] ?? item.protocol)
        : "";
    const descParts = [
      item.providerId ?? "",
      protoText,
      item.recommended ? recommendedTag : "",
      defaultId && item.id === defaultId ? defaultTag : "",
    ].filter(Boolean);
    return {
      value: item.id,
      ...(item.label && item.label !== item.id ? { label: item.label } : {}),
      ...(descParts.length ? { description: descParts.join(" · ") } : {}),
    };
  });
}

export function shouldProbeHarnessModels(input: {
  supplyMode: ModelSupplyMode;
  harnessId?: string;
  accountId?: string;
  capabilities?: ModelEffortCapabilities | null;
  readOnly?: boolean;
}): boolean {
  if (input.readOnly) return false;
  if (input.supplyMode === "gateway") return false;
  if (!input.harnessId?.trim()) return false;
  if (input.capabilities?.modelOverride === false) return false;
  if (input.supplyMode === "account" && !input.accountId?.trim()) return false;
  return true;
}

export type ReasoningEffortFieldMode = "select" | "freeform" | "unsupported";

export interface ResolvedOptionReasoningEfforts {
  mode: ReasoningEffortFieldMode;
  supported: readonly string[];
}

export function resolveOptionReasoningEfforts(input: {
  option?: { reasoningEfforts?: readonly string[] } | null;
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
}): ResolvedOptionReasoningEfforts {
  const discovered = input.discovered;
  const discoveredEfforts = discovered && !("degraded" in discovered) ? discovered.reasoningEfforts : undefined;
  const declaredEfforts = [input.option?.reasoningEfforts, discoveredEfforts, input.capabilities?.reasoningEfforts]
    .find(Array.isArray);
  if (!declaredEfforts) return { mode: "freeform", supported: [] };

  const supported = [...new Set(declaredEfforts.map((level) => level.trim()).filter(Boolean))];
  return { mode: supported.length > 0 ? "select" : "unsupported", supported };
}

export interface ResolvedReasoningEffortState extends ResolvedOptionReasoningEfforts {
  options: SelectOptionItem[];
  unsupportedCurrent: boolean;
  disabled: boolean;
}

export function resolveReasoningEffortOptions(input: {
  model: string;
  candidates: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  currentValue?: string;
}): ResolvedReasoningEffortState {
  const current = input.currentValue?.trim() ?? "";
  const inheritLabel = tr("shared.identity.effortInherit", "留空继承默认");
  const modelUnsupported = input.capabilities?.modelOverride === false;
  const trimmedModel = input.model.trim();
  const matchedModel = trimmedModel ? input.candidates.find((c) => c.id === trimmedModel) : undefined;
  const resolved: ResolvedOptionReasoningEfforts = modelUnsupported
    ? { mode: "unsupported", supported: [] }
    : resolveOptionReasoningEfforts({
        option: matchedModel,
        discovered: input.discovered,
        capabilities: input.capabilities,
      });

  if (resolved.mode === "unsupported") {
    return {
      ...resolved,
      options: current ? [{ value: "", label: inheritLabel }, { value: current, label: current }] : [],
      unsupportedCurrent: Boolean(current),
      disabled: modelUnsupported || !current,
    };
  }
  if (resolved.mode === "freeform") {
    return {
      ...resolved,
      options: [],
      unsupportedCurrent: false,
      disabled: false,
    };
  }

  const unsupportedCurrent = Boolean(current && !resolved.supported.includes(current));
  const options: SelectOptionItem[] = [
    { value: "", label: inheritLabel },
    ...resolved.supported.map((level) => ({ value: level, label: level })),
  ];
  if (unsupportedCurrent) {
    options.push({
      value: current,
      label: current,
      description: tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写"),
    });
  }
  return {
    ...resolved,
    options,
    unsupportedCurrent,
    disabled: false,
  };
}

/**
 * Contract A: canonical reasoning effort rank table shared across Track 1 & Track 2.
 */
export const REASONING_EFFORT_RANKS: Readonly<Record<string, number>> = Object.freeze({
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
});

function normalizeEffortList(raw?: readonly string[] | null): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Contract A §1: computes `modelEfforts ∩ engineEfforts` preserving `modelEfforts` order
 * (case-insensitive). Explicit empty `modelEfforts = []` yields `[]` and never falls back
 * to `engineEfforts`. Returns `undefined` when neither side declares constraints.
 */
export function intersectReasoningEfforts(
  modelEfforts?: readonly string[] | null,
  engineEfforts?: readonly string[] | null,
): string[] | undefined {
  const modelList = normalizeEffortList(modelEfforts);
  const engineList = normalizeEffortList(engineEfforts);
  if (modelList !== undefined && engineList !== undefined) {
    if (modelList.length === 0 || engineList.length === 0) return [];
    const engineSet = new Set(engineList.map((e) => e.toLowerCase()));
    return modelList.filter((e) => engineSet.has(e.toLowerCase()));
  }
  return modelList ?? engineList;
}

export type ClampReasoningEffortReason =
  | "unsupported-empty"
  | "exact"
  | "clamped-down"
  | "clamped-up-lowest";

export interface ClampReasoningEffortResult {
  value: string | undefined;
  clamped: boolean;
  reason?: ClampReasoningEffortReason;
}

/**
 * Contract A §2: aligns a requested reasoning effort to the nearest supported level
 * (downward preference in canonical order; falls back to lowest supported level only when
 * every supported level ranks higher than `requested`).
 */
export function clampReasoningEffort(
  requested?: string | null,
  supported?: readonly string[] | null,
): ClampReasoningEffortResult {
  const req = requested?.trim() ?? "";
  if (!req) return { value: undefined, clamped: false };
  if (supported === undefined || supported === null) return { value: req, clamped: false };
  const normalizedSupported = normalizeEffortList(supported) ?? [];
  if (normalizedSupported.length === 0) {
    return { value: undefined, clamped: false, reason: "unsupported-empty" };
  }
  const reqLower = req.toLowerCase();
  const exact = normalizedSupported.find((level) => level.toLowerCase() === reqLower);
  if (exact !== undefined) {
    return { value: exact, clamped: false, reason: "exact" };
  }
  const reqRank = REASONING_EFFORT_RANKS[reqLower];
  if (reqRank === undefined) {
    return { value: undefined, clamped: false };
  }
  let bestDown: { level: string; rank: number } | undefined;
  let lowestUp: { level: string; rank: number } | undefined;
  for (const level of normalizedSupported) {
    const rank = REASONING_EFFORT_RANKS[level.toLowerCase()];
    if (rank === undefined) continue;
    if (rank <= reqRank) {
      if (!bestDown || rank > bestDown.rank) bestDown = { level, rank };
    } else if (!lowestUp || rank < lowestUp.rank) {
      lowestUp = { level, rank };
    }
  }
  if (bestDown) {
    return { value: bestDown.level, clamped: true, reason: "clamped-down" };
  }
  if (lowestUp) {
    return { value: lowestUp.level, clamped: true, reason: "clamped-up-lowest" };
  }
  return { value: undefined, clamped: false };
}

/**
 * Contract B: normalized model key for cross-provider / cross-engine matching.
 */
export interface NormalizedModelKey {
  full: string;
  bare: string;
}

export function normalizeModelKey(raw?: string | null): NormalizedModelKey | null {
  const full = raw?.trim().toLowerCase() ?? "";
  if (!full) return null;
  return { full, bare: full.slice(full.lastIndexOf("/") + 1) };
}

export function matchNormalizedModelKey(expected: NormalizedModelKey, raw?: string | null): 0 | 1 | 2 {
  const actual = normalizeModelKey(raw);
  if (!actual) return 0;
  if (actual.full === expected.full) return 2;
  return actual.bare && actual.bare === expected.bare ? 1 : 0;
}
