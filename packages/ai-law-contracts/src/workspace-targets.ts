export type WorkspaceOwnership = "managed" | "in-place";
export type WorkspaceTargetMode = "isolated-copy" | "in-place";
export const MAX_WORKSPACE_CLONED_PATHS = 256;

export interface WorkspaceCreateTargetInput {
  sourcePath: string;
  targetName?: string;
}

export interface WorkspaceInspectTargetsInput {
  paths: string[];
  mode?: WorkspaceTargetMode;
  storageParentDir?: string;
}

export interface WorkspaceVolumeSuggestion {
  volumeRoot: string;
  suggestedStorageParentDir?: string;
  sourcePaths: string[];
  matchesStorage: boolean;
}

export interface WorkspaceCrossVolumeInfo {
  storageParentDir: string;
  crossVolumeSourcePaths: string[];
  multipleSourceVolumes: boolean;
  suggestedStorageParentDir?: string;
  /** Larger source groups come first, with ties ordered by volume root. */
  volumes: WorkspaceVolumeSuggestion[];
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
    crossVolume?: boolean;
  }>;
  warnings: string[];
  errors: Array<{ sourcePath: string; code: string; message: string }>;
  /** Present when an isolated copy has at least one source on a different volume. */
  crossVolume?: WorkspaceCrossVolumeInfo;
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
