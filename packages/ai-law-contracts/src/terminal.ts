import type { HarnessCapabilities } from "./harness.js";
import type { CoreIdentityRef } from "./identities.js";

export type TerminalKind = "shell" | "auth" | "tui";
export type TerminalMode = "embedded" | "external";
export type TerminalSessionStatus = "running" | "exited";
export type TerminalActivityState = "starting" | "active" | "idle" | "awaiting-input" | "exited";
export type TerminalDockPosition = "bottom" | "right";
export type TerminalSignal = "SIGHUP" | "SIGTERM" | "SIGKILL";
export type TuiTakeoverMode = "attach" | "resume";

export type TuiCapabilityInput = Pick<HarnessCapabilities, "openTui" | "tuiResume"> | undefined | null;
export type DesktopCapabilityInput = Pick<HarnessCapabilities, "openDesktop" | "openDesktopDirectory"> | undefined | null;

export function supportsTuiLaunch(capabilities?: TuiCapabilityInput): boolean {
  return capabilities?.openTui === true;
}

export function supportsTuiResume(capabilities?: TuiCapabilityInput): boolean {
  return capabilities?.openTui === true && capabilities?.tuiResume === true;
}

export function supportsDesktopLaunch(capabilities?: DesktopCapabilityInput): boolean {
  return capabilities?.openDesktop === true;
}

export function supportsDesktopDirectory(capabilities?: DesktopCapabilityInput): boolean {
  return capabilities?.openDesktop === true && capabilities?.openDesktopDirectory !== false;
}

export function supportsEmbeddedTerminal(platform?: string): boolean {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

export const EXTERNAL_TERMINAL_APP_IDS = ["terminal", "iterm2", "warp", "ghostty", "alacritty", "windows-terminal", "powershell"] as const;
export type ExternalTerminalAppId = (typeof EXTERNAL_TERMINAL_APP_IDS)[number];
export type DefaultTerminalApp = "cli-workbench" | "auto" | ExternalTerminalAppId;

export interface WorkspaceSandboxCapabilitySummary {
  supported: boolean;
  writeBoundary: "os-kernel" | "none";
  processTreeIsolated: boolean;
  proxyEnforced: boolean;
  reason?: string;
}

export interface TerminalAppsResult {
  apps: { id: ExternalTerminalAppId; name: string; launchable: boolean }[];
  defaultApp: ExternalTerminalAppId | null;
  embeddedSupported: boolean;
  embeddedUnavailableReason?: string;
  workspaceSandbox?: WorkspaceSandboxCapabilitySummary;
}

export type WorkbenchLaunchTarget = ((CoreIdentityRef & { cwd: string; nativeSessionId?: string; pinnedSupplyId?: string }) | { recordId: string }) & {
  workspaceIsolation?: boolean;
};
export type WorkbenchOpenTuiInput = WorkbenchLaunchTarget & {
  surface: "workbench";
  cliGroupId?: string;
  cliPaneId?: string;
};
export type ExternalOpenTuiInput = (WorkbenchLaunchTarget | { terminalId: string; workspaceIsolation?: boolean }) & {
  terminalApp: "auto" | ExternalTerminalAppId;
};
export interface ExternalOpenTuiResult {
  opened: true;
  terminalApp: ExternalTerminalAppId;
  recordId: string;
  nativeSessionId: string | null;
}

export interface TerminalListInput {
  scope?: "workbench";
}

export interface TerminalSessionMeta {
  inline?: boolean;
  workbench?: true;
  workspaceIsolation?: boolean;
  cliGroupId?: string;
  cliPaneId?: string;
  identityId?: string;
  harnessId?: string;
  identityName?: string;
  supplySummary?: string;
  toolCount?: number;
  workspaceId?: string;
  memberId?: string;
  relayThreadId?: string;
  secretaryId?: string;
  recordId?: string;
  targetId?: string;
  nativeSessionId?: string;
  mode?: TuiTakeoverMode;
  locationId?: string;
}

export interface TerminalSessionInfo {
  terminalId: string;
  kind: TerminalKind;
  title: string;
  cwd: string;
  command?: string;
  cols: number;
  rows: number;
  status: TerminalSessionStatus;
  activity?: TerminalActivityState;
  lastOutputAt?: string;
  pid?: number;
  createdAt: string;
  exitedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  meta?: TerminalSessionMeta;
}

export interface TerminalOpenOptions {
  kind?: TerminalKind;
  title?: string;
  cwd?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  focus?: boolean;
  surface?: "workbench";
  workspaceIsolation?: boolean;
  cliGroupId?: string;
  cliPaneId?: string;
  meta?: TerminalSessionMeta;
}

export interface TerminalOpenedEvent {
  session: TerminalSessionInfo;
  focus?: boolean;
}

export interface TerminalDataEvent {
  terminalId: string;
  data: string;
  seq: number;
  attachId?: string;
  /** The targeted attachment needs fresh replay. This notification carries no output bytes. */
  resync?: true;
}

export interface TerminalExitEvent {
  terminalId: string;
  exitCode: number | null;
  signal: string | null;
  exitedAt: string;
  workbench?: true;
  /** The workbench session was closed and its retained replay was removed. */
  removed?: true;
}

export interface TerminalStateEvent {
  terminalId: string;
  /** Present when a running workbench launch acquires its native thread. */
  nativeSessionId?: string;
  activity: TerminalActivityState;
  lastOutputAt?: string;
  workbench?: true;
}

export type TerminalTuiExitedEvent = Pick<TerminalExitEvent, "terminalId" | "exitCode" | "signal"> & {
  meta: TerminalSessionMeta;
};
export const TERMINAL_TUI_EXITED_EVENT = "terminal.tui.exited";

export interface TerminalAttachResult {
  session: TerminalSessionInfo;
  replay: string;
  seq: number;
  /** Present for workbench attachments. Legacy inline and dock clients retain their current contract. */
  attachId?: string;
}

export interface OpenTuiResult {
  session: TerminalSessionInfo;
  mode: TuiTakeoverMode;
  nativeSessionId: string | null;
}

export interface TerminalKillResult {
  killed: true;
  /** Present only after the successor's native thread has been bound. */
  meta?: TerminalSessionMeta;
}

export interface TerminalAttachInput {
  terminalId: string;
}

export interface TerminalAttachedInput extends TerminalAttachInput {
  attachId: string;
}

export type TerminalAckInput = TerminalAttachedInput & ({ bytes: number } | { release: true });

export interface HarnessTuiConnection {
  mode: "attach";
  url: string;
  env: Record<string, string>;
}

export const TERMINAL_CORE_METHODS = [
  "terminal.open",
  "terminal.write",
  "terminal.resize",
  "terminal.kill",
  "terminal.list",
  "terminal.attach",
  "terminal.ack",
  "terminal.openExternal",
] as const;

export type TerminalCoreMethod = (typeof TERMINAL_CORE_METHODS)[number];

export const TERMINAL_HOST_EVENTS = [
  "terminal.opened",
  "terminal.data",
  "terminal.exit",
  "terminal.state",
] as const;

export type TerminalHostEvent = (typeof TERMINAL_HOST_EVENTS)[number];
