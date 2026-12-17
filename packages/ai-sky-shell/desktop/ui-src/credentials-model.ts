export type BindingValue = string | { $secret: string };

export interface CatalogMcpConfigStdio {
  type: "stdio";
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, BindingValue>;
}

export interface CatalogMcpConfigRemote {
  type: "http" | "sse";
  url: string;
  headers: Record<string, BindingValue>;
}

export type CatalogMcpConfig = CatalogMcpConfigStdio | CatalogMcpConfigRemote;

export interface CatalogMcpResource {
  kind: "mcp";
  id: string;
  name?: string;
  targetId?: string;
  digest?: string;
  config: CatalogMcpConfig;
}

export interface CatalogCombinationResource {
  kind: "combination";
  id: string;
  name?: string;
  items?: Array<{ kind: "skill" | "mcp"; id: string }>;
}

export interface CatalogHarnessResource {
  kind: "harness";
  id: string;
  name?: string;
  targetId?: string;
  entryPath?: string;
  label?: string;
}

export interface CatalogIdentityResource {
  kind: "identity";
  id: string;
  name?: string;
  harness?: string;
  tools?: Array<{ kind: "skill" | "mcp" | "combination"; id: string }>;
}

export interface CatalogExternalGatewayResource {
  kind: "gateway";
  id: string;
  name?: string;
  description?: string;
  entryKind: "external";
  protocol: string;
  endpoint: string;
  defaultModel?: string;
  models?: Array<{ id: string; requestModel?: string; contextLength?: number }>;
  timeoutMs?: number;
  apiKey?: { $secret: string };
}

export interface McpSecretRefSpec {
  key: string;
  scope: "env" | "header";
  secretRef: string;
}

export interface McpSecretStatusItem {
  key: string;
  configured: boolean;
}

export interface McpPreviewResponse {
  target: {
    config: CatalogMcpConfig;
    command?: string;
    cwd?: string;
    entryPath: string;
    resolvedEntry: string;
    targetId: string;
    provider: string;
  };
  digest: string;
  key: string;
  granted: boolean;
  approvalState?: "granted" | "pending" | "changed";
}

export interface ExternalGatewaySecretStatusItem {
  gatewayId: string;
  secretRef: string;
  configured: boolean;
  destinationChanged?: boolean;
}

export interface ReferencedMcpBinding {
  bindingKey: string;
  mcpId: string;
  mcpName: string;
  mcp: CatalogMcpResource;
  harnessId: string;
  harnessName: string;
  harnessMissing: boolean;
  referencedBy: Array<{ id: string; name: string }>;
  secretRefs: McpSecretRefSpec[];
}

export interface McpSecretGroup {
  mcpId: string;
  mcpName: string;
  transport: "stdio" | "http" | "sse";
  secretRefs: McpSecretRefSpec[];
  referencedBy: Array<{ id: string; name: string }>;
}

export interface ExternalGatewayCredentialItem {
  id: string;
  name: string;
  description?: string;
  protocol: string;
  endpoint: string;
  defaultModel?: string;
  modelCount: number;
  apiKeySecretRef?: string;
}

export interface CredentialsCatalogSummary {
  referencedBindings: ReferencedMcpBinding[];
  mcpSecretGroups: McpSecretGroup[];
  externalGateways: ExternalGatewayCredentialItem[];
  unreferencedMcpCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asSecretRef(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.$secret === "string" && value.$secret.trim() ? value.$secret.trim() : undefined;
}

export function extractMcpConfigSecretRefs(config: CatalogMcpConfig): McpSecretRefSpec[] {
  const scope: "env" | "header" = config.type === "stdio" ? "env" : "header";
  const entries = Object.entries(config.type === "stdio" ? config.env ?? {} : config.headers ?? {});
  const out: McpSecretRefSpec[] = [];
  for (const [key, binding] of entries) {
    const secretRef = asSecretRef(binding);
    if (secretRef) out.push({ key, scope, secretRef });
  }
  return out;
}

export function extractMcpSecretRefs(mcp: CatalogMcpResource): McpSecretRefSpec[] {
  return extractMcpConfigSecretRefs(mcp.config);
}

export function formatMcpConfigExecutionSummary(config: CatalogMcpConfig, resolvedCommand?: string): string {
  if (config.type === "stdio") {
    const cmd = resolvedCommand || config.command;
    const args = Array.isArray(config.args) && config.args.length ? ` ${config.args.join(" ")}` : "";
    return `${cmd}${args}`;
  }
  return config.url;
}

export function formatMcpExecutionSummary(mcp: CatalogMcpResource, resolvedCommand?: string): string {
  return formatMcpConfigExecutionSummary(mcp.config, resolvedCommand);
}

export function summarizeCredentialsCatalog(rawResources: readonly unknown[]): CredentialsCatalogSummary {
  const mcps = new Map<string, CatalogMcpResource>();
  const combinations = new Map<string, CatalogCombinationResource>();
  const harnesses = new Map<string, CatalogHarnessResource>();
  const identities: CatalogIdentityResource[] = [];
  const externalGateways: ExternalGatewayCredentialItem[] = [];

  for (const item of rawResources) {
    if (!isRecord(item) || typeof item.kind !== "string" || typeof item.id !== "string") continue;
    switch (item.kind) {
      case "mcp":
        if (isRecord(item.config) && typeof item.config.type === "string") {
          mcps.set(item.id, item as unknown as CatalogMcpResource);
        }
        break;
      case "combination":
        combinations.set(item.id, item as unknown as CatalogCombinationResource);
        break;
      case "harness":
        harnesses.set(item.id, item as unknown as CatalogHarnessResource);
        break;
      case "identity":
        identities.push(item as unknown as CatalogIdentityResource);
        break;
      case "gateway":
        if (item.entryKind === "external" && typeof item.endpoint === "string" && typeof item.protocol === "string") {
          const gw = item as unknown as CatalogExternalGatewayResource;
          const models = Array.isArray(gw.models) ? gw.models : [];
          const hasDefaultInList = Boolean(gw.defaultModel && models.some((m) => m.id === gw.defaultModel));
          externalGateways.push({
            id: gw.id,
            name: gw.name?.trim() || gw.id,
            ...(gw.description?.trim() ? { description: gw.description.trim() } : {}),
            protocol: gw.protocol,
            endpoint: gw.endpoint,
            ...(gw.defaultModel?.trim() ? { defaultModel: gw.defaultModel.trim() } : {}),
            modelCount: models.length + (gw.defaultModel && !hasDefaultInList ? 1 : 0),
            ...(asSecretRef(gw.apiKey) ? { apiKeySecretRef: asSecretRef(gw.apiKey) } : {}),
          });
        }
        break;
    }
  }

  const bindingsByKey = new Map<string, ReferencedMcpBinding>();
  const identitiesByMcp = new Map<string, Map<string, string>>();
  const referencedMcpIds = new Set<string>();

  for (const identity of identities) {
    const harnessId = typeof identity.harness === "string" ? identity.harness.trim() : "";
    const identityName = identity.name?.trim() || identity.id;
    const mcpIdsForIdentity = new Set<string>();

    for (const sel of Array.isArray(identity.tools) ? identity.tools : []) {
      if (!sel || typeof sel.id !== "string") continue;
      if (sel.kind === "mcp") {
        mcpIdsForIdentity.add(sel.id);
      } else if (sel.kind === "combination") {
        const combo = combinations.get(sel.id);
        for (const ref of Array.isArray(combo?.items) ? combo.items : []) {
          if (ref.kind === "mcp" && typeof ref.id === "string") mcpIdsForIdentity.add(ref.id);
        }
      }
    }

    for (const mcpId of mcpIdsForIdentity) {
      const mcp = mcps.get(mcpId);
      if (!mcp) continue;
      referencedMcpIds.add(mcpId);
      let refMap = identitiesByMcp.get(mcpId);
      if (!refMap) {
        refMap = new Map();
        identitiesByMcp.set(mcpId, refMap);
      }
      refMap.set(identity.id, identityName);

      if (!harnessId) continue;
      const bindingKey = `${mcpId}/${harnessId}`;
      const existing = bindingsByKey.get(bindingKey);
      if (existing) {
        if (!existing.referencedBy.some((entry) => entry.id === identity.id)) {
          existing.referencedBy.push({ id: identity.id, name: identityName });
        }
        continue;
      }
      const harness = harnesses.get(harnessId);
      const rawHarnessName = harness?.name?.trim();
      const rawHarnessLabel = harness?.label?.trim();
      const resolvedHarnessName =
        (rawHarnessName && rawHarnessName !== harnessId ? rawHarnessName : undefined)
        || rawHarnessLabel
        || rawHarnessName
        || harnessId;
      bindingsByKey.set(bindingKey, {
        bindingKey,
        mcpId,
        mcpName: mcp.name?.trim() || mcp.id,
        mcp,
        harnessId,
        harnessName: resolvedHarnessName,
        harnessMissing: !harness,
        referencedBy: [{ id: identity.id, name: identityName }],
        secretRefs: extractMcpSecretRefs(mcp),
      });
    }
  }

  const mcpSecretGroups: McpSecretGroup[] = [];
  for (const mcp of mcps.values()) {
    const secretRefs = extractMcpSecretRefs(mcp);
    if (secretRefs.length === 0) continue;
    const refEntries = [...(identitiesByMcp.get(mcp.id)?.entries() ?? [])].map(([id, name]) => ({ id, name }));
    mcpSecretGroups.push({
      mcpId: mcp.id,
      mcpName: mcp.name?.trim() || mcp.id,
      transport: mcp.config.type,
      secretRefs,
      referencedBy: refEntries,
    });
  }

  const referencedBindings = [...bindingsByKey.values()].sort((a, b) =>
    a.mcpName.localeCompare(b.mcpName) || a.harnessName.localeCompare(b.harnessName),
  );
  mcpSecretGroups.sort((a, b) => a.mcpName.localeCompare(b.mcpName));
  externalGateways.sort((a, b) => a.name.localeCompare(b.name));

  return {
    referencedBindings,
    mcpSecretGroups,
    externalGateways,
    unreferencedMcpCount: Math.max(0, mcps.size - referencedMcpIds.size),
  };
}
