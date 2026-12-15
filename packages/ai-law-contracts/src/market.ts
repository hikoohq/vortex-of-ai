export const MARKET_RESOURCE_KINDS = [
  "skill", "mcp", "combination", "identity-template", "provider-preset", "gateway-group", "group-template", "secretary-template",
] as const;
export type MarketResourceKind = typeof MARKET_RESOURCE_KINDS[number];

export const MARKET_MARKER = "x-hikoo-market" as const;

export function isValidMarketPath(path: string): boolean {
  return !path.split("/").some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part));
}

export interface MarketProvenance {
  marketId: string;
  resourceKind: MarketResourceKind;
  upstreamId: string;
  upstreamPath: string;
  baseVersion: string;
  baseFingerprint: string;
  marketCategories?: string[];
  forkedAt: string;
  lastMergedAt?: string;
}

export interface MarketCatalogItem {
  marketId: string;
  resourceKind: MarketResourceKind;
  id: string;
  path: string;
  name: string;
  description?: string;
  version: string;
  fingerprint: string;
  categories: string[];
  tags?: string[];
}

export interface MarketUpdateCheckItem {
  localId: string;
  resourceKind: MarketResourceKind;
  upstreamId: string;
  baseFingerprint: string;
  baseVersion?: string;
  marketId?: string;
}

export interface MarketUpdateStatus {
  localId: string;
  resourceKind: MarketResourceKind;
  upstreamId: string;
  hasUpdate: boolean;
  baseVersion?: string;
  upstreamVersion?: string;
  baseFingerprint: string;
  upstreamFingerprint?: string;
  missingUpstream?: boolean;
}

export type MergeChangeSource = "upstream" | "local-kept" | "conflict";
export type MergeChangeOp = "added" | "removed" | "modified";

export interface MergeChange {
  path: string;
  op: MergeChangeOp;
  source: MergeChangeSource;
  kind: "value" | "text" | "file";
  base?: unknown;
  local?: unknown;
  upstream?: unknown;
}

export interface ConflictItem {
  id: string;
  path: string;
  kind: "value" | "text" | "file";
  base?: unknown;
  local?: unknown;
  upstream?: unknown;
}

export interface ConflictResolution {
  choice: "local" | "upstream" | "custom";
  customValue?: unknown;
}

export interface MergePlan<TPayload = Record<string, unknown>> {
  status: "up-to-date" | "clean" | "conflicts";
  degradedTwoWay?: boolean;
  changes: MergeChange[];
  conflicts: ConflictItem[];
  merged: TPayload;
}

export interface MarketBaseRecord {
  specVersion: "1";
  provenance: MarketProvenance;
  basePayload: Record<string, unknown>;
}

export interface MarketPublishPrepareResult {
  outputPath?: string;
  relativePath: string;
  fingerprint: string;
  strippedFields: string[];
  catalogEntry: Omit<MarketCatalogItem, "marketId">;
  payload: Record<string, unknown>;
}
