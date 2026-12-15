import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "./schema.js";

const commit = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const ownerId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const pluginId = z.string().regex(/^community\.[a-z0-9-]+\.[a-z0-9-]+$/);
const itemId = z.string().regex(/^(?:channels|harness-adapters)\/[a-z0-9-]+$/);
const semver = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/);
const timestamp = z.iso.datetime();

export const communityReleaseSchema = z.strictObject({
  owner_github_id: ownerId, owner_namespace_slug: slug, native_plugin_id: pluginId, target_id: slug.optional(),
  signer_spki_sha256: digest, archive_sha256: digest,
});
export const communityPinSchema = z.strictObject({ id: itemId, version: semver, commit });
export const communityPublisherSchema = z.object({
  owner_github_id: ownerId, owner_namespace_slug: slug, owner_github: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/),
  keys: z.array(z.object({ key_id: z.string().min(1), spki_pem: z.string().max(16_384), spki_sha256: digest,
    status: z.enum(["active", "rotated", "revoked"]) })),
});
export const communityBuildSchema = z.object({
  build_mode: z.enum(["ci_rebuilt", "github_attestation"]),
  source_repo: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/), source_commit: commit, archive_sha256: digest,
});
const note = { reason: z.string().trim().min(1), issued_at: timestamp };
export const communityRevocationsSchema = z.strictObject({
  schema_version: z.literal("1"), catalog_revision: z.number().int().positive(), generated_at: timestamp,
  revoked_releases: z.array(z.strictObject({
    id: itemId, plugin_id: pluginId, version: semver, target: slug, archive_sha256: digest,
    severity: z.enum(["yank", "advisory", "critical"]), fixed_version: semver.optional(), ...note,
  })),
  revoked_publishers: z.array(z.strictObject({ owner_github_id: ownerId, spki_sha256: digest, severity: z.literal("critical"), ...note })),
});
export const signedCommunityRevocationsSchema = z.strictObject({
  catalogHeadSha: commit, payload: z.string().max(4 * 1024 ** 2), signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export const communityMaterialSchema = z.strictObject({
  pin: communityPinSchema, release: communityReleaseSchema, publisherPem: z.string().max(16_384),
  publisherKeyStatus: z.enum(["active", "rotated", "revoked"]),
  ownerGithub: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/), build: communityBuildSchema,
  egressHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)), revocations: signedCommunityRevocationsSchema,
});
export type CommunityRelease = z.infer<typeof communityReleaseSchema>;
export type CommunityPin = z.infer<typeof communityPinSchema>;
export type CommunityMaterial = z.infer<typeof communityMaterialSchema>;
export type SignedCommunityRevocations = z.infer<typeof signedCommunityRevocationsSchema>;
export type CommunityRevocations = z.infer<typeof communityRevocationsSchema>;

const severity = { advisory: 1, yank: 2, critical: 3 };
export function matchCommunityRevocation(
  releases: CommunityRevocations["revoked_releases"], publishers: CommunityRevocations["revoked_publishers"],
  id: string, version: string, target: string, release: CommunityRelease,
) {
  let match: CommunityRevocations["revoked_releases"][number] | undefined;
  for (const row of releases) {
    if (row.id === id && row.version === version && row.target === target && row.plugin_id === release.native_plugin_id &&
      row.archive_sha256 === release.archive_sha256 && (!match || severity[row.severity] > severity[match.severity])) match = row;
  }
  if (match?.severity === "critical") return match;
  return publishers.find(row => row.owner_github_id === release.owner_github_id && row.spki_sha256 === release.signer_spki_sha256) ?? match;
}

export function communitySpkiSha256(pem: string): string {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 publisher key.");
  return createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
}

export function verifyCommunityRevocations(value: SignedCommunityRevocations, authority: string) {
  const key = createPublicKey(authority);
  const bytes = Buffer.from(value.payload, "base64"), signature = Buffer.from(value.signature, "base64");
  if (key.asymmetricKeyType !== "ed25519" || bytes.toString("base64") !== value.payload ||
    signature.toString("base64") !== value.signature || signature.length !== 64 || !verify(null, bytes, key, signature)) {
    throw Error("Invalid Marketplace revocation signature.");
  }
  const report = communityRevocationsSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  return { report, payloadSha256: createHash("sha256").update(bytes).digest("hex") };
}
