import { createHash, createPublicKey } from "node:crypto";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import semver from "semver";
import { failedPrecondition, invalidArgument, isValidPluginId, releaseStatement, type ReleaseStatement } from "@hikoo-core/ai-law-contracts";
import { readJsonFile, runProcess, verifyEd25519Statement } from "@hikoo-core/ai-tide-core";
import { publicHttpsUrl } from "@hikoo-core/ai-scroll-spec";

export interface ReleaseSignature extends ReleaseStatement { signature: string }

export type InstalledRelease = Pick<ReleaseSignature, "version" | "target" | "sha256"> & Partial<Pick<import("./community-revocations.js").CommunityInstalled,
  "signerSpkiSha256" | "community">>;
export type PluginSignatureStatus = "bundled" | "unrecorded" | "untrusted-key" | "invalid" | "verified";
export type PluginVerifyParams = { source: string; signature?: unknown; signaturePath?: string };

export interface PluginVerifyResult {
  ok: boolean;
  sourceKind: "local" | "https" | "invalid";
  sourceValid: boolean;
  sourceError?: string;
  signature?: ReleaseSignature;
  signatureSource?: "inline" | "file" | "sibling";
  signaturePath?: string;
  signatureMissing?: boolean;
  signatureError?: string;
  isOfficial?: boolean;
  targetCompatible?: boolean;
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  recoveryPending?: boolean;
  action?: "install" | "upgrade" | "reinstall" | "downgrade-blocked";
  trustStatus?: "official" | "official-key-missing" | "trusted" | "untrusted";
  publisherFingerprint?: string;
  signatureValid?: boolean;
  digestStatus: "skipped" | "pending-download" | "matched" | "mismatch" | "unreadable";
  actualSha256?: string;
  digestError?: string;
  reasons: string[];
}

export const platformTarget = `${process.platform}-${process.arch}`;
export const archiveLimit = 256 * 1024 * 1024;
const signatureLimit = 64 * 1024;

export function boundedArchive() {
  let total = 0;
  return new Transform({
    transform(chunk, _, next) {
      total += chunk.length;
      next(total > archiveLimit ? invalidArgument("Plugin release exceeds size limit.") : null, chunk);
    },
  });
}

export async function digestArchive(input: Readable, output?: Writable): Promise<string> {
  const hash = createHash("sha256");
  const bytes = boundedArchive();
  bytes.on("data", (chunk) => hash.update(chunk));
  await pipeline(input, bytes, output ?? new Writable({
    write(_chunk, _encoding, next) { next(); },
  }));
  return hash.digest("hex");
}

export function publicPem(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw invalidArgument("Expected Ed25519 public key.");
  return key.export({ type: "spki", format: "pem" }).toString();
}

export function keyFingerprint(pem: string): string {
  const der = createPublicKey(pem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function publisherFingerprint(pem: string | undefined): string | undefined {
  if (!pem) return;
  try {
    return keyFingerprint(pem);
  } catch {
    return undefined;
  }
}

export function parseReleaseSignature(raw: unknown): ReleaseSignature | undefined {
  if (!raw || typeof raw !== "object") return;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return;
  const { pluginId, version, target, sha256, signature } = raw as Record<string, unknown>;
  if (
    !isValidPluginId(pluginId) ||
    typeof version !== "string" || !semver.valid(version) ||
    typeof target !== "string" || !target.trim() ||
    typeof sha256 !== "string" || !/^[a-f\d]{64}$/.test(sha256) ||
    typeof signature !== "string" || !signature.trim()
  ) return;
  return { pluginId, version, target, sha256, signature };
}

export function verifySignatureBytes(signed: ReleaseSignature, pem: string): boolean {
  return verifyEd25519Statement(releaseStatement(signed), signed.signature, pem);
}

async function nativeExecutables(root: string, prefix = ""): Promise<string[]> {
  const dir = join(root, prefix);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const helpers: string[] = [];
  for (const entry of entries) {
    const name = join(prefix, entry.name);
    if (entry.isDirectory()) helpers.push(...await nativeExecutables(root, name));
    if (entry.isFile() && !/\.[cm]?js$/i.test(entry.name)) {
      const stat = await lstat(join(root, name));
      if (stat.isFile() && ((stat.mode & 0o111) !== 0 || /\.exe$/i.test(name))) helpers.push(name);
    }
  }
  return helpers;
}

export async function requireHotUpdateNativeHelpers(candidate: string, target: string, active?: string, packagedMac = false) {
  const current = active ? await nativeExecutables(join(active, "dist")) : [];
  const next = await nativeExecutables(join(candidate, "dist"));
  const fail = () => failedPrecondition("The hot-update archive has missing or invalid native helpers.",
    { code: "PLUGIN_HOT_UPDATE_NATIVE_HELPER" });
  if ((target === "any" && (current.length || next.length)) || current.some(name => !next.includes(name))) throw fail();
  if (packagedMac) {
    for (const name of next) {
      const signed = await runProcess("/usr/bin/codesign", ["--verify", "--strict", join(candidate, "dist", name)],
        { timeoutMs: 10_000 }).catch(() => undefined);
      if (signed?.code !== 0) throw fail();
    }
  }
}

export async function recordedSignatureStatus(
  file: string, id: string, release: InstalledRelease, pem: string | undefined,
): Promise<PluginSignatureStatus> {
  try {
    const raw = await readJsonFile<unknown>(file);
    if (raw === undefined) return "unrecorded";
    const signed = parseReleaseSignature(raw);
    if (!signed || signed.pluginId !== id || signed.version !== release.version ||
        signed.target !== release.target || signed.sha256 !== release.sha256) return "invalid";
    if (!pem) return "untrusted-key";
    return verifySignatureBytes(signed, pem) ? "verified" : "invalid";
  } catch {
    return "invalid";
  }
}

export function httpsReleaseUrl(source: string): URL {
  return publicHttpsUrl(source);
}

async function checkLocalFile(filePath: string, maxBytes: number, label: string) {
  const info = await stat(filePath);
  if (!info.isFile()) throw invalidArgument(`${label} must be a regular file.`);
  if (info.size > maxBytes) throw invalidArgument(`${label} exceeds the size limit.`);
}

export async function readSmallLocalFile(filePath: string, maxBytes: number, label: string): Promise<string> {
  if (!isAbsolute(filePath)) throw invalidArgument(`${label} must use an absolute path.`);
  await checkLocalFile(filePath, maxBytes, label);
  const text = await readFile(filePath, "utf8");
  if (Buffer.byteLength(text) > maxBytes) throw invalidArgument(`${label} exceeds the size limit.`);
  return text;
}

type SourceCheck = Pick<PluginVerifyResult, "sourceKind" | "sourceValid" | "sourceError">;

export async function checkReleaseSource(source: string): Promise<SourceCheck> {
  const local = isAbsolute(source);
  try {
    if (local) await checkLocalFile(source, archiveLimit, "Release archive");
    else httpsReleaseUrl(source);
    return { sourceKind: local ? "local" : "https", sourceValid: true };
  } catch (error) {
    return {
      sourceKind: local ? "local" : "invalid",
      sourceValid: false,
      sourceError: error instanceof Error ? error.message : String(error),
    };
  }
}

type SignatureCheck = Pick<PluginVerifyResult, "signature" | "signatureSource" | "signaturePath" |
  "signatureMissing" | "signatureError">;

export async function readReleaseSignature(
  source: string, sourceKind: SourceCheck["sourceKind"], params: PluginVerifyParams,
): Promise<SignatureCheck> {
  const signatureSource = params.signature !== undefined ? "inline"
    : params.signaturePath !== undefined ? "file" : sourceKind === "local" ? "sibling" : undefined;
  if (!signatureSource) return { signatureMissing: true };
  const signaturePath = signatureSource === "file" ? params.signaturePath
    : signatureSource === "sibling" ? `${source}.signature.json` : undefined;
  try {
    const raw = signaturePath === undefined ? params.signature
      : await readSmallLocalFile(signaturePath, signatureLimit, "Signature file");
    const signature = parseReleaseSignature(typeof raw === "string" ? JSON.parse(raw) : raw);
    if (!signature) throw invalidArgument("Invalid release statement.");
    return { signature, signatureSource, signaturePath };
  } catch (error) {
    if (signatureSource === "sibling" && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { signatureMissing: true };
    return {
      signatureSource, signaturePath,
      signatureError: error instanceof SyntaxError ? "Invalid release signature JSON."
        : error instanceof Error ? error.message : String(error),
    };
  }
}
