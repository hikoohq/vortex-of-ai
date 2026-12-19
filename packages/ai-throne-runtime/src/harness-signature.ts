import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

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

async function inspectMacSignature(path: string): Promise<CodeSignatureCheck> {
  const options = { timeout: 5_000, env: { ...process.env, LC_ALL: "C" } };
  if (/[\r\n]/.test(path)) return { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" };
  try {
    const { stdout, stderr } = await runCodesign(codesign, ["-dv", "--verbose=2", "--", path], options);
    const details = parseMacCodesignDetails(stdout + "\n" + stderr);
    if (details.status !== "verified") return details;
    // Require macOS to validate the Apple trust anchor in addition to the signature itself.
    await runCodesign(codesign, ["--verify", "--strict", "--verbose=2", "-R=anchor apple generic", "--", path], options);
    return details;
  } catch (error) {
    const diagnostic = (error as { stderr?: string }).stderr;
    return diagnostic && unsigned(diagnostic)
      ? { status: "unsigned" }
      : { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" };
  }
}

export async function inspectBinaryTrust(entryPath: string, { isFile }: { isFile?: boolean } = {}): Promise<BinaryTrustInfo> {
  if (isFile === false) return { signature: { status: "unsigned" } };
  const before = await stat(entryPath, { bigint: true });
  if (!before.isFile()) return { signature: { status: "unsigned" } };
  const sha256 = await hashFileSha256(entryPath);
  const signature = process.platform === "darwin" ? await inspectMacSignature(entryPath) : { status: "unsigned" } as const;
  const after = await stat(entryPath, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
    throw new Error("The Harness executable changed during inspection.");
  return { sha256, signature };
}
