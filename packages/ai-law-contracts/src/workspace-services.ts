export type WorkspaceServiceProtocol = "http" | "https" | "tcp";

export interface WorkspacePortRange {
  /** Inclusive, from 1024 through 65535. */
  start: number;
  end: number;
  [key: string]: unknown;
}

export const DEFAULT_PORT_RANGE = { start: 4100, end: 4999 } as const;

export interface WorkspaceServicePortSpec {
  preferred?: number;
  /** Defaults to PORT. */
  envVar?: string;
  /** Defaults to http. */
  protocol?: WorkspaceServiceProtocol;
  [key: string]: unknown;
}

export interface WorkspaceServiceSpec {
  id: string;
  name: string;
  /** Shell command or an executable followed by arguments. */
  command: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  port?: WorkspaceServicePortSpec;
  /** Accepts the {port} placeholder. */
  urlTemplate?: string;
  healthPath?: string;
  /** Hard startup deadline for the managed health check. */
  healthTimeoutMs?: number;
  autoStart?: boolean;
  [key: string]: unknown;
}

export type WorkspaceServiceStatus = "stopped" | "starting" | "ready" | "error" | "exited";
export type WorkspacePortLeaseKind = "managed" | "external";

export interface WorkspacePortLease {
  workspaceId: string;
  /** Available on a best-effort basis in the global port list. */
  workspaceName?: string;
  serviceId: string;
  port: number;
  kind: WorkspacePortLeaseKind;
  protocol: WorkspaceServiceProtocol;
  url: string;
  pid?: number;
  pgid?: number;
  label?: string;
  allocatedAt: string;
  updatedAt: string;
}

export interface WorkspaceServiceSnapshot {
  spec: WorkspaceServiceSpec;
  status: WorkspaceServiceStatus;
  /** The live process was started with different settings than the saved spec. */
  restartRequired?: true;
  pid?: number;
  pgid?: number;
  port?: number;
  url?: string;
  fallbackFromPreferred?: boolean;
  startedAt?: string;
  slowStart?: boolean;
  stoppedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  lastError?: string;
}

export interface WorkspaceServiceLogLine {
  seq: number;
  ts: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
}

export const WORKSPACE_SERVICES_CHANGED_EVENT = "workspace.services.changed" as const;

export interface WorkspaceServicesChangedEvent {
  workspaceId: string;
  serviceId?: string;
  reason: "config-saved" | "service-state" | "port-changed" | "workspace-stopped";
}

interface WorkspaceRef { workspaceId: string }
interface ServiceRef extends WorkspaceRef { serviceId: string }
interface StartInput extends ServiceRef { waitReadyMs?: number }
interface StartResult { service: WorkspaceServiceSnapshot; lease: WorkspacePortLease }
interface PortInput extends ServiceRef { protocol?: WorkspaceServiceProtocol; label?: string; pid?: number }
interface ServicesResult extends WorkspaceRef { portRange?: WorkspacePortRange; services: WorkspaceServiceSnapshot[] }

export interface WorkspaceServicesRpc {
  "workspace.services.list": { input: WorkspaceRef; result: ServicesResult & { ports: WorkspacePortLease[] } };
  "workspace.services.save": {
    input: WorkspaceRef & { services?: WorkspaceServiceSpec[]; portRange?: WorkspacePortRange | null };
    result: ServicesResult & { stoppedServiceIds: string[] };
  };
  "workspace.services.start": { input: StartInput; result: StartResult };
  "workspace.services.stop": {
    input: WorkspaceRef & { serviceId?: string; releaseAllPorts?: boolean };
    result: WorkspaceRef & { stoppedServiceIds: string[]; releasedPorts: number[]; service?: WorkspaceServiceSnapshot };
  };
  "workspace.services.restart": { input: StartInput; result: StartResult };
  "workspace.services.logs": {
    input: ServiceRef & { tailLines?: number };
    result: ServiceRef & { lines: WorkspaceServiceLogLine[]; truncated: boolean; totalLines: number };
  };
  "workspace.ports.list": { input: Partial<WorkspaceRef>; result: { leases: WorkspacePortLease[] } };
  "workspace.ports.allocate": {
    input: PortInput & { preferred?: number; urlTemplate?: string };
    result: { lease: WorkspacePortLease; fallbackFromPreferred: boolean; reused: boolean };
  };
  "workspace.ports.register": {
    input: PortInput & { port: number; url?: string };
    result: { lease: WorkspacePortLease; listening: boolean };
  };
  "workspace.ports.release": {
    input: WorkspaceRef & ({ serviceId: string; all?: false } | { serviceId?: never; all: true });
    result: WorkspaceRef & { released: WorkspacePortLease[] };
  };
}
