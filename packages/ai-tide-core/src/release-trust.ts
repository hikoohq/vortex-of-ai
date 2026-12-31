import { createPublicKey, verify } from "node:crypto";
import { hotUpdateManifestStatement, type OfficialPluginHotUpdateManifest } from "@hikoo-core/ai-law-contracts";

export function verifyEd25519Statement(statement: string, signature: string, pem: string): boolean {
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(statement), key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function verifyHotUpdateManifest(manifest: OfficialPluginHotUpdateManifest, pem: string | undefined) {
  const { statement, payloadSha256 } = hotUpdateManifestStatement(manifest);
  return pem && verifyEd25519Statement(statement, manifest.signature, pem) ? payloadSha256 : undefined;
}
