import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type BigIntStats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { failedPrecondition } from "@hikoo-core/ai-law-contracts";

export interface BinaryCodeSignature {
  platform: "darwin";
  scheme: "apple-codesign";
  teamIdentifier: string;
  identifier: string;
}

export type CodeSignatureCheck =
  | { status: "verified"; signature: BinaryCodeSignature }
  | { status: "unsigned" }
  | { status: "invalid"; reason: "CODESIGN_VERIFY_FAILED" | "CODESIGN_ADHOC" | "CODESIGN_UNTRUSTED_CHAIN" | "CODESIGN_IDENTITY_MISSING" };

export interface BinaryTrustInfo {
  sha256?: string;
  signature: CodeSignatureCheck;
}

const codesign = "/usr/bin/codesign";
const runCodesign = promisify(execFile);
const unsigned = (output: string) => /^(?:.*: )?code object is not signed at all\s*$/im.test(output);
const invalidSignature = /^(?:.*: )?(?:invalid signature(?: \([^\r\n]*\))?|a sealed resource is missing or invalid|code failed to satisfy specified code requirement\(s\))\s*$/im;
const verificationFailed = { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" } as const;
const MAX_TRUST_ENTRIES = 128;
const trustCache = new Map<string, BinaryTrustInfo>();
const trustInFlight = new Map<string, Promise<BinaryTrustInfo>>();

export async function hashFileSha256(filePath: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(filePath)) digest.update(bytes);
  return digest.digest("hex");
}

export function parseMacCodesignDetails(output: string): CodeSignatureCheck {
  if (unsigned(output)) return { status: "unsigned" };
  const lines = output.split(/\r?\n/);
  const value = (prefix: string) => {
    const matches = lines.filter(line => line.startsWith(prefix));
    return matches.length === 1 ? matches[0].slice(prefix.length).trim() : undefined;
  };
  if (value("Signature=") === "adhoc") return { status: "invalid", reason: "CODESIGN_ADHOC" };
  const identifier = value("Identifier="), teamIdentifier = value("TeamIdentifier=");
  if (!identifier || !teamIdentifier || teamIdentifier.toLowerCase() === "not set")
    return { status: "invalid", reason: "CODESIGN_IDENTITY_MISSING" };
  if (!lines.some(line => /^Authority=(?:Developer ID Application:|Apple Distribution:|(?:Apple Mac OS Application Signing|Developer ID Certification Authority|Apple Worldwide Developer Relations)(?:\s|$))/.test(line)))
    return { status: "invalid", reason: "CODESIGN_UNTRUSTED_CHAIN" };
  return { status: "verified", signature: { platform: "darwin", scheme: "apple-codesign", teamIdentifier, identifier } };
}

async function inspectMacSignature(path: string): Promise<CodeSignatureCheck | undefined> {
  const options = { timeout: 5_000, env: { ...process.env, LC_ALL: "C" } };
  try {
    const { stdout, stderr } = await runCodesign(codesign, ["-dv", "--verbose=2", "--", path], options);
    const details = parseMacCodesignDetails(stdout + "\n" + stderr);
    if (details.status !== "verified") return details;
    // Require macOS to validate the Apple trust anchor in addition to the signature itself.
    await runCodesign(codesign, ["--verify", "--strict", "--verbose=2", "-R=anchor apple generic", "--", path], options);
    return details;
  } catch (error) {
    const { code, killed, signal, stderr = "" } = error as ExecFileException & { stderr?: string };
    if (typeof code !== "number" || killed || signal) return;
    if (unsigned(stderr)) return { status: "unsigned" };
    if (invalidSignature.test(stderr)) return verificationFailed;
  }
}

export async function inspectBinaryTrust(entryPath: string, { isFile }: { isFile?: boolean } = {}): Promise<BinaryTrustInfo> {
  if (isFile === false) return { signature: { status: "unsigned" } };
  const resolved = await realpath(entryPath);
  const info = await stat(resolved, { bigint: true });
  if (!info.isFile()) return { signature: { status: "unsigned" } };
  const key = trustKey(resolved, info);
  const cached = trustCache.get(key);
  if (cached) return cached;
  const pending = trustInFlight.get(key);
  if (pending) return pending;

  const inspection = readBinaryTrust(resolved, key).finally(() => trustInFlight.delete(key));
  trustInFlight.set(key, inspection);
  return inspection;
}

function trustKey(path: string, { dev, ino, size, mtimeNs, ctimeNs }: BigIntStats) {
  return `${path}\0${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

async function readBinaryTrust(path: string, key: string): Promise<BinaryTrustInfo> {
  const sha256 = await hashFileSha256(path);
  const signature = process.platform === "darwin" ? await inspectMacSignature(path) : { status: "unsigned" } as const;
  if (trustKey(path, await stat(path, { bigint: true })) !== key)
    throw failedPrecondition("Harness executable changed while checking its trust.");

  const trust = { sha256, signature: signature ?? verificationFailed };
  if (!signature) return trust;
  if (trustCache.size >= MAX_TRUST_ENTRIES) trustCache.delete(trustCache.keys().next().value!);
  trustCache.set(key, trust);
  return trust;
}
