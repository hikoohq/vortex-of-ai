import { createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { hotUpdateManifestStatement, type OfficialPluginHotUpdateManifest } from "@hikoo-core/ai-law-contracts";
import { readJsonFile } from "./storage.js";

// Full Ed25519 SPKI encodings. Short publisher fingerprints are for display only.
const officialReleaseKeys = ["MCowBQYDK2VwAyEAG2biS9pzVKaNswmP+02YPxtl4a/5/aQFu1/YxIHP764="];

export function isOfficialReleaseKey(pem: string | undefined): boolean {
  const block = /^-----BEGIN PUBLIC KEY-----\r?\n((?:[A-Za-z0-9+/=]+\r?\n)+)-----END PUBLIC KEY-----$/.exec(pem?.trim() ?? "");
  return !!block && officialReleaseKeys.includes(block[1].replace(/[\r\n]/g, ""));
}

export async function readBundledReleaseKey(resources: string) {
  const pem = await readFile(join(resources, "official-key.pem"), "utf8").catch(() => undefined);
  const marker = await readJsonFile<{ releaseKeyMode: string }>(join(resources, "release-key.json"))
    .catch(() => ({ releaseKeyMode: "ephemeral" }));
  return { pem: pem?.trim() || undefined, ephemeral: marker?.releaseKeyMode === "ephemeral" };
}

export function smokeUpdateOrigin(env = process.env): string | undefined {
  const origin = env.HIKOO_MARKET_ORIGIN?.trim();
  if (env.HIKOO_ENABLE_SMOKE_UPDATES === "1" && origin && /^http:\/\/127\.0\.0\.1(:\d+)?(?:\/|$)/.test(origin) &&
      URL.canParse(origin)) return origin;
}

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
