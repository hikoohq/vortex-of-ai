export type WorkspaceOwnership = "managed" | "in-place";
export type WorkspaceTargetMode = "isolated-copy" | "in-place";
export const MAX_WORKSPACE_CLONED_PATHS = 256;

export interface WorkspaceCreateTargetInput {
  sourcePath: string;
  targetName?: string;
}

export interface WorkspaceInspectTargetsResult {
  normalizedTargets: Array<{
    sourcePath: string;
    suggestedName: string;
    isGitRepo: boolean;
    relation: "standalone" | "monorepo-parent" | "nested-in-git-parent" | "aggregate-parent" | "nested-in-aggregate";
    parentSourcePath?: string;
    childRepos?: Array<{ sourcePath: string; name: string }>;
    conflictNote?: string;
  }>;
  warnings: string[];
  errors: Array<{ sourcePath: string; code: string; message: string }>;
}

export interface WorkspaceCleanupSummary {
  workspaceId: string;
  totalBytes: number;
  totalBytesPartial?: boolean;
  recommendedReclaimBytes: number;
  ownership: WorkspaceOwnership | "unknown";
  hikooManagedReclaimBytes: number;
  groupCompleted: boolean;
  archived: boolean;
}
