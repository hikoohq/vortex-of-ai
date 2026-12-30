import {
  invalidArgument, isLockedSupplyModelId, isSupplyEntryId, isValidHikooId, nativeHarnessAccountId, parseThresholdsInput, SUPPLY_POOL_STRATEGIES,
  type IdentitySupplyConfig, type SupplyEntryId, type SupplyPoolEntry, type SupplyPoolStrategy,
} from "@hikoo-core/ai-law-contracts";
import { collectGroupModels, collectProviderModels, isExternalGateway, isGatewayGroup, type Gateway } from "./gateway.js";
import type { Identity } from "./model.js";
import { object } from "./primitives.js";

export { isSupplyEntryId, type IdentitySupplyConfig } from "@hikoo-core/ai-law-contracts";

export function parseSupplyStrategy(value: unknown): SupplyPoolStrategy {
  const strategy = SUPPLY_POOL_STRATEGIES.find(candidate => candidate === value);
  if (!strategy) throw invalidArgument("Invalid supply pool strategy.");
  return strategy;
}

export function parseIdentitySupply(raw: unknown): IdentitySupplyConfig | undefined {
  if (raw === undefined || raw === null) return;
  const { mode, overrides, whitelist, orderOverride, strategyOverride, thresholdsOverride, entryThresholdsOverride } = object(raw, "supply");
  if (mode !== "follow-base" && mode !== "locked-whitelist") throw invalidArgument("Invalid identity supply mode.");
  const entries = (value: unknown, field: string) => {
    if (!Array.isArray(value) || !value.every(isSupplyEntryId)) throw invalidArgument(`${field} must contain supply entry IDs.`);
    return [...new Set(value)];
  };
  const pairs = (value: unknown, field: string) => Object.entries(object(value, field)).map(([key, item]) => {
    if (!isSupplyEntryId(key)) throw invalidArgument(`Invalid ${field} entry ID.`);
    return [key, item] as const;
  });
  return {
    mode,
    ...(overrides !== undefined && { overrides: Object.fromEntries(pairs(overrides, "overrides").map(([key, value]) => {
      if (value !== "on" && value !== "off") throw invalidArgument("An identity supply override must be on or off.");
      return [key, value];
    })) }),
    ...(whitelist !== undefined && { whitelist: entries(whitelist, "whitelist") }),
    ...(orderOverride !== undefined && { orderOverride: entries(orderOverride, "orderOverride") }),
    ...(strategyOverride !== undefined && { strategyOverride: parseSupplyStrategy(strategyOverride) }),
    ...(thresholdsOverride != null && { thresholdsOverride: parseThresholdsInput(thresholdsOverride) }),
    ...(entryThresholdsOverride !== undefined && { entryThresholdsOverride: Object.fromEntries(
      pairs(entryThresholdsOverride, "entryThresholdsOverride").flatMap(([key, value]) => value == null ? [] : [[key, parseThresholdsInput(value)]]),
    ) }),
  };
}

export function gatewaySupplyModels(gateway: Exclude<Gateway, { entryKind: "external" }>, gateways: readonly Gateway[]): string[] {
  return (isGatewayGroup(gateway) ? collectGroupModels(gateway, gateways) : collectProviderModels(gateway))
    .map(model => model.id).filter(isLockedSupplyModelId);
}

export function projectIdentitySupply(identity: Identity | undefined, targetId: string, gateways: readonly Gateway[]): {
  supply?: IdentitySupplyConfig;
  projectedEntry?: Extract<SupplyPoolEntry, { kind: "gateway" }>;
  diagnostic?: { code: "GATEWAY_LOCKED_MODEL_REQUIRED"; gatewayId: string };
} {
  const gatewayId = identity?.gateway?.trim();
  const gateway = gateways.find(row => row.id === gatewayId);
  if (gateway && isExternalGateway(gateway)) return {};
  if (identity?.supply) return { supply: identity.supply };
  if (!identity || identity.accountPool) return { supply: { mode: "follow-base" } };
  const locked = (id: SupplyEntryId): IdentitySupplyConfig => ({ mode: "locked-whitelist", whitelist: [id] });
  if (gatewayId) {
    if (!gateway || isExternalGateway(gateway)) return {};
    const models = gatewaySupplyModels(gateway, gateways);
    const model = identity.model?.trim() || gateway.defaultModel?.trim() || (models.length === 1 ? models[0] : undefined);
    if (!isLockedSupplyModelId(model)) return { diagnostic: { code: "GATEWAY_LOCKED_MODEL_REQUIRED", gatewayId } };
    const id = `gw:${gatewayId}:${model}` as const;
    return { supply: locked(id), projectedEntry: { kind: "gateway", id, gatewayId, lockedModelId: model, enabled: false } };
  }
  return { supply: locked(`acct:${identity.accountId ?? nativeHarnessAccountId(targetId)}`) };
}
