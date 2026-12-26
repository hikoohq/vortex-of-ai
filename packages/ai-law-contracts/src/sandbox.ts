export const SANDBOX_FILE_SCOPES = ["workspace", "workspace-plus", "full-machine"] as const;
export type SandboxFileScope = typeof SANDBOX_FILE_SCOPES[number];

export const SANDBOX_LOCAL_PORT_MODES = ["restricted", "all-local"] as const;
export type SandboxLocalPortMode = typeof SANDBOX_LOCAL_PORT_MODES[number];

export const SANDBOX_EGRESS_MODES = ["proxy-routed", "proxy-only", "offline"] as const;
export type SandboxEgressMode = typeof SANDBOX_EGRESS_MODES[number];

export function supportsOsWorkspaceWriteBoundary(platform?: string): boolean {
  return platform === "darwin" || platform === "linux";
}

export interface SandboxPolicy {
  /** Legacy workspace flag. An explicit fileScope takes precedence. */
  enabled?: boolean;
  fileScope?: SandboxFileScope;
  extraWritePaths?: string[];
  localPortMode?: SandboxLocalPortMode;
  allowedLocalPorts?: number[];
  /** null clears the workspace override and restores the global default. */
  egressMode?: SandboxEgressMode | null;
  allowedDomains?: string[];
}

export interface ResolvedSandboxPolicy {
  fileScope: SandboxFileScope;
  extraWritePaths: string[];
  localPortMode: SandboxLocalPortMode;
  allowedLocalPorts: number[];
  egressMode?: SandboxEgressMode;
  allowedDomains: string[];
}

export type SessionSandboxSpec =
  | { scope: "none" }
  | { scope: "workspace"; workspaceId?: string }
  | {
      scope: "secretary";
      ownWorkspaceDir: string;
      managedWorkspaceIds: string[];
      policy?: SandboxPolicy;
      isChief?: boolean;
    };

export interface WorkspaceActiveSession {
  memberId?: string;
  recordId: string;
  cwd: string;
}

export type SessionsActiveInWorkspacesParams = {
  workspaceIds: string[];
  includePending?: boolean;
};

export type WorkspaceActiveSessionsByWorkspace = Record<string, WorkspaceActiveSession[]>;

export interface SessionsActiveInWorkspacesResult {
  workspaces: WorkspaceActiveSessionsByWorkspace;
}
