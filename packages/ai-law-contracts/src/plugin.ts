import { invalidArgument } from "./errors.js";
import { validateAdapterInfo, type HarnessAdapterInfo } from "./harness.js";
import type { RpcHandler } from "./rpc.js";

export const PLUGIN_MANIFEST_VERSION = 1 as const;
export const PLUGIN_PROTOCOL_MAJOR = 1 as const;

export const OFFICIAL_PRIVILEGES = [
  "gateway", "tooling", "harness", "avatar", "groups", "identity-auth", "sessions-archive",
  "market", "evaluation",
] as const;
export type OfficialPrivilege = (typeof OFFICIAL_PRIVILEGES)[number];

export type PluginKind = "capability" | "harness-adapter" | "ui" | "composite";

export interface CapabilityDeclaration {
  name: string;
  version: number;
  methods?: string[];
}

export interface PluginUiManifest {
  entry: string;
  title?: string;
  modes?: Array<"embedded" | "standalone">;
}

export interface PluginEntrySpec {
  /** ESM module entry for in-process plugin activation. */
  module?: string;
  /** Executable command for out-of-process JSON-RPC plugin hosting. */
  command?: string;
  args?: string[];
}

export interface PluginManifest {
  manifestVersion: typeof PLUGIN_MANIFEST_VERSION;
  protocolMajor: typeof PLUGIN_PROTOCOL_MAJOR;
  id: string;
  name: string;
  version: string;
  description?: string;
  kind: PluginKind;
  capabilities?: CapabilityDeclaration[];
  adapterInfo?: HarnessAdapterInfo;
  privileges?: OfficialPrivilege[];
  /** Release targets, e.g. any or win32-x64. */
  platforms?: string[];
  /** Activation policy when loaded by Throne daemon. Defaults to "lazy". */
  activation?: "lazy" | "eager";
  entry?: PluginEntrySpec;
  ui?: PluginUiManifest;
}

export interface ReleaseStatement { pluginId: string; version: string; target: string; sha256: string }

export function releaseStatement({ pluginId, version, target, sha256 }: ReleaseStatement): string {
  return JSON.stringify({ pluginId, version, target, sha256 });
}

export interface PluginLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface CapabilityProviderInfo {
  readonly pluginId: string;
  readonly capability: CapabilityDeclaration;
}

export interface PluginHostBridge {
  callCapability<TResult = unknown>(
    capability: string,
    method: string,
    params?: Record<string, unknown>,
    options?: { pluginId?: string },
  ): Promise<TResult>;
  listCapabilities(): CapabilityDeclaration[];
  listCapabilityProviders(capability: string): CapabilityProviderInfo[];
  emitEvent(topic: string, payload?: unknown): void;
  onEvent(topic: string, listener: (payload: unknown) => void): () => void;
}

export interface PluginContext {
  readonly homeDir?: string;
  readonly pluginId: string;
  readonly dataDir: string;
  readonly configDir: string;
  readonly cacheDir: string;
  readonly host: PluginHostBridge;
  readonly logger: PluginLogger;
}

export interface PluginInstance {
  /** JSON-RPC methods exposed by this plugin. */
  methods?: Record<string, RpcHandler>;
  /** Optional local URL or directory serving plugin UI assets. */
  uiUrl?: string;
  dispose?(): Promise<void> | void;
}

export interface PluginModule {
  readonly manifest: PluginManifest;
  activate(context: PluginContext): Promise<PluginInstance> | PluginInstance;
}

export type PluginLifecycleState =
  | "registered"
  | "starting"
  | "running"
  | "stopped"
  | "error";

export interface PluginStatus {
  id: string;
  name: string;
  version: string;
  kind: PluginKind;
  state: PluginLifecycleState;
  capabilities: CapabilityDeclaration[];
  /** Daemon-verified official privileges granted to this plugin (empty for non-official plugins). */
  privileges?: readonly OfficialPrivilege[];
  uiUrl?: string;
  error?: string;
}

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const VALID_KINDS: ReadonlySet<string> = new Set([
  "capability",
  "harness-adapter",
  "ui",
  "composite",
]);

export function isValidPluginId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID_PATTERN.exec(value)?.[0] === value;
}

const OFFICIAL_PLUGIN_ID_PATTERN = /^(hikoo|vortex)(\.|$)/;

export function isOfficialPluginId(value: unknown): value is string {
  return isValidPluginId(value) && OFFICIAL_PLUGIN_ID_PATTERN.test(value);
}

export function isHotUpdatableOfficialPluginId(id: unknown): id is string {
  return isOfficialPluginId(id) && id !== "vortex.core" && id !== "vortex.chase";
}

const numericId = "0|[1-9][0-9]*";
const preId = "(?:" + numericId + "|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)";
const strictSemver = new RegExp(
  "^(" + numericId + ")\\.(" + numericId + ")\\.(" + numericId + ")" +
  "(?:-(" + preId + "(?:\\." + preId + ")*))?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?(?![\\s\\S])",
);
const asciiCompare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const compareNumericId = (a: string, b: string) => Math.sign(a.length - b.length) || asciiCompare(a, b);

export function isValidStrictSemver(raw: string): boolean {
  return typeof raw === "string" && strictSemver.test(raw);
}

export function compareStrictSemver(a: string, b: string): number {
  const left = strictSemver.exec(a);
  const right = strictSemver.exec(b);
  if (!left || !right) throw invalidArgument("Expected strict Semantic Versions.");
  const core = compareNumericId(left[1], right[1]) || compareNumericId(left[2], right[2]) ||
    compareNumericId(left[3], right[3]);
  if (core || left[4] === right[4]) return core;
  if (!left[4] || !right[4]) return left[4] ? -1 : 1;
  const first = left[4].split(".");
  const second = right[4].split(".");
  for (let i = 0; i < Math.min(first.length, second.length); i++) {
    const x = first[i], y = second[i];
    const xNumeric = /^[0-9]+$/.test(x), yNumeric = /^[0-9]+$/.test(y);
    const difference = xNumeric && yNumeric ? compareNumericId(x, y)
      : xNumeric !== yNumeric ? (xNumeric ? -1 : 1) : asciiCompare(x, y);
    if (difference) return difference;
  }
  return Math.sign(first.length - second.length);
}

export function validatePluginManifest(input: unknown): PluginManifest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw invalidArgument("Plugin manifest must be a JSON object.");
  }
  const raw = input as Record<string, unknown>;
  if (raw.manifestVersion !== PLUGIN_MANIFEST_VERSION) {
    throw invalidArgument(`Unsupported plugin manifestVersion: ${String(raw.manifestVersion)}`);
  }
  if (raw.protocolMajor !== PLUGIN_PROTOCOL_MAJOR) {
    throw invalidArgument(`Unsupported plugin protocolMajor: ${String(raw.protocolMajor)}`);
  }
  if (!isValidPluginId(raw.id)) {
    throw invalidArgument(`Invalid plugin id: ${String(raw.id)}`);
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw invalidArgument("Plugin manifest requires a non-empty name.");
  }
  if (typeof raw.version !== "string" || !raw.version.trim()) {
    throw invalidArgument("Plugin manifest requires a non-empty version.");
  }
  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind)) {
    throw invalidArgument(`Invalid plugin kind: ${String(raw.kind)}`);
  }

  if (raw.platforms !== undefined && (!Array.isArray(raw.platforms) || !raw.platforms.every(p => typeof p === "string" && /^(any|(darwin|win32|linux)-(arm64|x64|ia32|arm))$/.test(p)))) throw invalidArgument("Invalid release platforms.");
  if (raw.activation !== undefined && raw.activation !== "lazy" && raw.activation !== "eager") throw invalidArgument("Invalid plugin activation policy.");
  if (raw.adapterInfo !== undefined && raw.kind !== "harness-adapter")
    throw invalidArgument("Only a Harness adapter may declare adapter info.");
  const privileges = raw.privileges;
  if (privileges !== undefined && (!Array.isArray(privileges) ||
      !privileges.every((item) => (OFFICIAL_PRIVILEGES as readonly unknown[]).includes(item)))) {
    throw invalidArgument("Invalid plugin privileges.");
  }
  let capabilities: CapabilityDeclaration[] | undefined;
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) {
      throw invalidArgument("Plugin manifest capabilities must be an array.");
    }
    capabilities = raw.capabilities.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw invalidArgument("Each capability declaration must be an object.");
      }
      const cap = item as Record<string, unknown>;
      if (typeof cap.name !== "string" || !cap.name.trim()) {
        throw invalidArgument("Capability declaration requires a name.");
      }
      if (typeof cap.version !== "number" || !Number.isInteger(cap.version) || cap.version < 1) {
        throw invalidArgument(`Capability ${cap.name} requires a positive integer version.`);
      }
      if (cap.methods !== undefined && (!Array.isArray(cap.methods) || cap.methods.some((m) => typeof m !== "string"))) {
        throw invalidArgument(`Capability ${cap.name} methods must be a string array.`);
      }
      return {
        name: cap.name.trim(),
        version: cap.version,
        ...(cap.methods !== undefined ? { methods: cap.methods as string[] } : {}),
      };
    });
  }

  return {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: raw.id,
    name: raw.name.trim(),
    version: raw.version.trim(),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    kind: raw.kind as PluginKind,
    ...(capabilities ? { capabilities } : {}),
    ...(raw.adapterInfo !== undefined ? { adapterInfo: validateAdapterInfo(raw.adapterInfo) } : {}),
    ...(privileges !== undefined ? { privileges: [...new Set(privileges as OfficialPrivilege[])] } : {}),
    ...(raw.platforms ? { platforms: raw.platforms as string[] } : {}),
    ...(raw.activation ? { activation: raw.activation as "lazy" | "eager" } : {}),
    ...(raw.entry && typeof raw.entry === "object" && !Array.isArray(raw.entry)
      ? { entry: raw.entry as PluginEntrySpec }
      : {}),
    ...(raw.ui && typeof raw.ui === "object" && !Array.isArray(raw.ui)
      ? { ui: raw.ui as PluginUiManifest }
      : {}),
  };
}
