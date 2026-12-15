export type KnowledgeTier = "global" | "workspace" | "repo";
export type KnowledgeWriteMode = "create" | "overwrite" | "append";
export type HistorianSourceKind = "workspace" | "echoes" | "manual";
export type HistorianFeatureMode = "coming-soon" | "enabled";

export const HISTORIAN_FEATURE_MODE: HistorianFeatureMode = "coming-soon";
export const HISTORIAN_COMING_SOON_CODE = "HISTORIAN_COMING_SOON" as const;

export function isHistorianFeatureEnabled(mode: HistorianFeatureMode = HISTORIAN_FEATURE_MODE): boolean {
  return mode === "enabled";
}

export interface KnowledgeFrontmatter {
  source: HistorianSourceKind;
  provider?: string;
  sessions?: string[];
  topic?: string;
  createdAt: string;
  updatedAt?: string;
  tags?: string[];
}

export interface WorkspaceHistorianConfig {
  enabled?: boolean;
  identityId?: string;
  harnessId?: string;
  overrideName?: string;
  overrideAvatar?: string;
  promptOnClose?: boolean;
  autoIntervalMinutes?: number;
  repoDocsRelPath?: string;
  defaultInstruction?: string;
}

export interface GlobalHistorianConfig {
  specVersion: "1";
  enabled: boolean;
  identityId?: string;
  harnessId?: string;
  overrideName?: string;
  overrideAvatar?: string;
  promptOnClose: boolean;
  autoIntervalMinutes: number;
  repoDocsRelPath?: string;
  defaultInstruction?: string;
}

export type HistorianConfigField = keyof Omit<GlobalHistorianConfig, "specVersion">;
export type HistorianConfigMode = "inherit" | "override" | "disabled";

export interface EffectiveHistorianConfig {
  mode: HistorianConfigMode;
  config: Omit<GlobalHistorianConfig, "specVersion">;
  inheritedFields: readonly HistorianConfigField[];
}

export interface KnowledgeEntrySummary {
  tier: KnowledgeTier;
  workspaceId?: string;
  repoId?: string;
  relativePath: string;
  title: string;
  excerpt: string;
  updatedAt: string;
  sizeBytes: number;
  frontmatter?: KnowledgeFrontmatter;
}

export interface KnowledgeEntryDetail extends KnowledgeEntrySummary {
  content: string;
}

export interface HistorianSource {
  id: string;
  kind: "session" | "group" | "doc";
  title: string;
  provider?: string;
  workspaceId?: string;
  createdAt?: string;
  content: string;
}

export interface HistorianDistillProgress {
  phase: "extracting" | "synthesizing";
  batchIndex: number;
  batchCount: number;
  message: string;
}

export interface HistorianDistillRequest {
  identityId?: string;
  harnessId?: string;
  instruction: string;
  sources: HistorianSource[];
  sourceKind?: HistorianSourceKind;
  targetTier: KnowledgeTier;
  workspaceId?: string;
  repoId?: string;
  cwd?: string;
  /** The caller's global knowledge directory when no workspace is selected. */
  defaultCwd?: string;
  topic?: string;
  maxChunkChars?: number;
}

export interface HistorianDistillDraft {
  suggestedFileName: string;
  title: string;
  markdown: string;
  frontmatter: KnowledgeFrontmatter;
  sourceCount: number;
  batched: boolean;
  batchCount: number;
}

export type HistorianJobState = "running" | "ready" | "failed" | "cancelled";

export interface HistorianJobStarted {
  started: true;
  jobId: string;
}

export interface HistorianJobSnapshot {
  jobId: string;
  state: HistorianJobState;
  sourceKind?: HistorianSourceKind;
  targetTier?: KnowledgeTier;
  workspaceId?: string;
  repoId?: string;
  topic?: string;
  progress?: HistorianDistillProgress;
  draft?: HistorianDistillDraft;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface HistorianJobSummary extends Omit<HistorianJobSnapshot, "draft"> {
  hasDraft: boolean;
  draftTitle?: string;
}
