import { invalidArgument } from "./errors.js";
import { isHotUpdatableOfficialPluginId, isValidStrictSemver } from "./plugin.js";

export type PluginHotUpdateChannel = "stable" | "beta";

export interface OfficialPluginHotUpdateEntry {
  pluginId: string;
  version: string;
  target: string;
  commitSha: string;
  sha256: string;
  sizeBytes: number;
  signature: string;
  downloadUrl: string;
  releaseTag: string;
  publishedAt: string;
}

export interface OfficialPluginWithdrawnEntry {
  pluginId: string;
  version: string;
  target?: string;
  sha256?: string;
  action: "stop-push" | "rollback";
  rollbackToVersion?: string;
  reason: string;
  withdrawnAt: string;
}

export interface OfficialPluginHotUpdateManifest {
  schemaVersion: 1;
  channel: PluginHotUpdateChannel;
  revision: number;
  generatedAt: string;
  repo: "hikoohq/market-of-ai";
  entries: OfficialPluginHotUpdateEntry[];
  withdrawn: OfficialPluginWithdrawnEntry[];
  signature: string;
}

export const PLUGIN_HOT_UPDATE_CHANGED_EVENT = "shell.pluginHotUpdate.changed" as const;
export const THRONE_PLUGIN_HOT_UPDATE_ROLLED_BACK_EVENT = "throne.plugin.hotUpdate.rolledBack" as const;
export const THRONE_PLUGIN_HOT_UPDATE_OBSERVING_CLEARED_EVENT = "throne.plugin.hotUpdate.observingCleared" as const;

export type PluginHotUpdateBlockReason =
  | "active-turn"
  | "opening-session"
  | "active-session"
  | "in-flight-rpc"
  | "gateway-busy"
  | "active-terminal"
  | "dirty-view"
  | "modal-open"
  | "page-turn"
  | "switching";

export type PluginHotUpdateItemPhase =
  | "downloading"
  | "staged"
  | "ready"
  | "queued-apply"
  | "applying"
  | "observing"
  | "quarantined"
  | "error";

export interface PluginHotUpdateItemStatus {
  pluginId: string;
  title?: string;
  currentVersion?: string;
  targetVersion: string;
  target: string;
  phase: PluginHotUpdateItemPhase;
  userRequestedApply?: boolean;
  readonly silentAutoApply?: boolean;
  blockedReasons?: PluginHotUpdateBlockReason[];
  observingDeadlineMs?: number;
  errorCode?: string;
}

export type PluginHotUpdateRollbackReason =
  | "watchdog-exit"
  | "watchdog-error"
  | "watchdog-ui-unhealthy"
  | "watchdog-restart-recovery"
  | "withdrawn-rollback";

export interface PluginHotUpdateRollbackNotice {
  id: string;
  pluginId: string;
  pluginTitle: string;
  failedVersion: string;
  rollbackVersion: string;
  reason: PluginHotUpdateRollbackReason;
  at: string;
}

export interface PluginHotUpdateState {
  channel: PluginHotUpdateChannel;
  status: "idle" | "checking" | "ready" | "applying" | "error";
  revision: number;
  checkedAt?: string;
  errorCode?: string;
  items: PluginHotUpdateItemStatus[];
  recentRollbacks: PluginHotUpdateRollbackNotice[];
  lastApplied?: { pluginId: string; pluginTitle?: string; version: string; at: string };
}

export interface PluginUiHealthReport {
  pluginId: string;
  mountKey: string;
  healthy: boolean;
  state?: "mounting" | "loaded" | "failed" | "cancelled";
  viewId?: string;
  reason?: "loaded" | "load-failed" | "render-process-gone" | "unresponsive" | "mount-timeout";
}

export interface ThinShellServerInfo {
  enabled: boolean;
  origin?: string;
  token?: string;
}

type UnsignedManifest = Omit<OfficialPluginHotUpdateManifest, "signature">;
const encoder = new TextEncoder();
const compareText = (left: string, right: string) => left === right ? 0 : left < right ? -1 : 1;

function compareUtf8(left: string, right: string) {
  const a = encoder.encode(left), b = encoder.encode(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length || compareText(left, right);
}

export function canonicalHotUpdateJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalHotUpdateJson).join(",") + "]";
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    // Emit keys directly so JSON.stringify cannot reorder integer-like keys.
    return "{" + Object.keys(object).sort(compareUtf8).filter(key => object[key] !== undefined)
      .map(key => JSON.stringify(key) + ":" + canonicalHotUpdateJson(object[key])).join(",") + "}";
  }
  throw invalidManifest("Payload must contain JSON values.");
}

// FIPS 180-4 SHA-256 for the synchronous, dependency-free contract shared by Node and browsers.
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotate = (word: number, bits: number) => (word >>> bits) | (word << (32 - bits));

function sha256Hex(bytes: Uint8Array): string {
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const input = new DataView(padded.buffer);
  input.setBigUint64(padded.length - 8, BigInt(bytes.length) * 8n);
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = input.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15], y = words[i - 2];
      words[i] = words[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) +
        words[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const choose = (e & f) ^ (~e & g);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t1 = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + choose + roundConstants[i] + words[i];
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + majority;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { hash[i] += word; });
  }
  return Array.from(hash, word => word.toString(16).padStart(8, "0")).join("");
}

export function hotUpdateManifestStatement(manifest: UnsignedManifest): { statement: string; payloadSha256: string } {
  const { signature: _signature, ...payload } = manifest as OfficialPluginHotUpdateManifest;
  const payloadSha256 = sha256Hex(encoder.encode(canonicalHotUpdateJson(payload)));
  const statement = ["hikoo-plugin-hot-update-manifest-v1", manifest.channel, manifest.revision, payloadSha256, ""].join("\n");
  return { statement, payloadSha256 };
}

const releaseTargets = new Set(["any", "darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"]);
const commitSha = /^[a-f0-9]{40}$/;
const archiveSha = /^[a-f0-9]{64}$/;
const ed25519Signature = /^[A-Za-z0-9+/]{85}[AQgw]==$/;
const entryFields = ["pluginId", "version", "target", "commitSha", "sha256", "sizeBytes", "signature",
  "downloadUrl", "releaseTag", "publishedAt"];
const withdrawnFields = ["pluginId", "version", "target", "sha256", "action", "rollbackToVersion", "reason", "withdrawnAt"];

const invalidManifest = (message: string) => invalidArgument(message, { code: "PLUGIN_HOT_UPDATE_MANIFEST_INVALID" });
const matches = (input: unknown, pattern: RegExp) =>
  typeof input === "string" && pattern.exec(input)?.[0] === input;
const isVersion = (input: unknown): input is string => typeof input === "string" && isValidStrictSemver(input);
const isTarget = (input: unknown): input is string => typeof input === "string" && releaseTargets.has(input);
const isPositiveInteger = (input: unknown) => typeof input === "number" && Number.isSafeInteger(input) && input > 0;

const HOT_UPDATE_PRERELEASE_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(alpha|beta|rc)\.([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/;

export function hotUpdateChannelForVersion(version: string): PluginHotUpdateChannel | undefined {
  const match = HOT_UPDATE_PRERELEASE_RE.exec(version);
  if (!match || match[0] !== version) return;
  if (match[5].split(".").some(segment => /^\d+$/.test(segment) && segment.length > 1 && segment.startsWith("0"))) return;
  return match[4] === "rc" ? "stable" : "beta";
}

function isTimestamp(input: unknown) {
  if (typeof input !== "string") return false;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(input);
  if (!parts || parts[0] !== input) return false;
  const timestamp = Date.parse(input);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 19) === parts[1];
}

function fields(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw invalidManifest("Unexpected hot-update manifest fields.");
  return value as Record<string, unknown>;
}

function validUrl(input: unknown, allowLoopbackHttp: boolean) {
  if (typeof input !== "string" || /[\s\\]/.test(input)) return false;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.hash) return false;
    return url.protocol === "https:" && /^https:\/\//i.test(input) ||
      (allowLoopbackHttp && url.protocol === "http:" && /^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(input));
  } catch {
    return false;
  }
}

export function matchesOfficialPluginWithdrawal(
  rule: OfficialPluginWithdrawnEntry,
  release: Pick<OfficialPluginHotUpdateEntry, "pluginId" | "version" | "target" | "sha256">,
): boolean {
  return rule.pluginId === release.pluginId && rule.version === release.version &&
    (rule.target === undefined || rule.target === release.target) &&
    (rule.sha256 === undefined || rule.sha256 === release.sha256);
}

export function validateOfficialPluginHotUpdateManifest(
  input: unknown,
  options?: { allowLoopbackHttp?: boolean },
): OfficialPluginHotUpdateManifest {
  const raw = fields(input, ["schemaVersion", "channel", "revision", "generatedAt", "repo", "entries", "withdrawn", "signature"]);
  if (raw.schemaVersion !== 1 || (raw.channel !== "stable" && raw.channel !== "beta") ||
      !isPositiveInteger(raw.revision) || !isTimestamp(raw.generatedAt) || raw.repo !== "hikoohq/market-of-ai" ||
      !matches(raw.signature, ed25519Signature) || !Array.isArray(raw.entries) || !Array.isArray(raw.withdrawn))
    throw invalidManifest("Invalid official plugin hot-update manifest.");

  let previous = "";
  for (const entry of raw.entries) {
    const row = fields(entry, entryFields);
    if (!isHotUpdatableOfficialPluginId(row.pluginId) || typeof row.version !== "string" ||
        hotUpdateChannelForVersion(row.version) !== raw.channel || !isTarget(row.target) ||
        !matches(row.commitSha, commitSha) || !matches(row.sha256, archiveSha) ||
        !isPositiveInteger(row.sizeBytes) || !matches(row.signature, ed25519Signature) ||
        !validUrl(row.downloadUrl, options?.allowLoopbackHttp === true) ||
        typeof row.releaseTag !== "string" || !row.releaseTag.trim() || !isTimestamp(row.publishedAt))
      throw invalidManifest("Invalid official plugin hot-update entry.");
    const key = row.pluginId + "\0" + row.target;
    if (key <= previous) throw invalidManifest("Hot-update entries must be unique and sorted by plugin and target.");
    previous = key;
  }

  previous = "";
  for (const entry of raw.withdrawn) {
    const row = fields(entry, withdrawnFields);
    if (!isHotUpdatableOfficialPluginId(row.pluginId) || typeof row.version !== "string" ||
        hotUpdateChannelForVersion(row.version) === undefined ||
        (row.target !== undefined && !isTarget(row.target)) || (row.sha256 !== undefined && !matches(row.sha256, archiveSha)) ||
        (row.action !== "stop-push" && row.action !== "rollback") ||
        (row.rollbackToVersion !== undefined && !isVersion(row.rollbackToVersion)) ||
        typeof row.reason !== "string" || !row.reason.trim() || !isTimestamp(row.withdrawnAt))
      throw invalidManifest("Invalid official plugin withdrawal.");
    const key = row.pluginId + "\0" + row.version + "\0" + (row.target ?? "");
    if (key < previous) throw invalidManifest("Withdrawals must be sorted by plugin, version and target.");
    previous = key;
  }
  return raw as unknown as OfficialPluginHotUpdateManifest;
}
