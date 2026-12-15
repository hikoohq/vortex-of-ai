import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { conflict, forbidden, invalidArgument } from "@hikoo-core/ai-law-contracts";
import { communityRevocationsSchema, matchCommunityRevocation, readJsonFile, verifyCommunityRevocations, writeJsonAtomic, z,
  type CommunityRelease, type CommunityRevocations, type SignedCommunityRevocations } from "@hikoo-core/ai-tide-core";

type RevokedRelease = CommunityRevocations["revoked_releases"][number];
type RevokedPublisher = CommunityRevocations["revoked_publishers"][number];
export interface CommunityInstalled {
  version: string;
  target: string;
  sha256: string;
  signerSpkiSha256: string;
  community: { marketId: string; release: CommunityRelease; publisherPem: string; egressHosts: string[] };
}
export interface DisabledCommunityRelease { version: string; target: string; sha256: string; reason: string }

const stateSchema = z.strictObject({
  catalogRevision: z.number().int().nonnegative(), catalogHeadSha: z.string(), payloadSha256: z.string(),
  revokedReleases: communityRevocationsSchema.shape.revoked_releases, revokedPublishers: communityRevocationsSchema.shape.revoked_publishers,
  disabledPlugins: z.record(z.string(), z.strictObject({ version: z.string(), target: z.string(), sha256: z.string(), reason: z.string() })),
});
type State = z.infer<typeof stateSchema>;
const releaseKey = (row: RevokedRelease) => [row.id, row.plugin_id, row.version, row.target, row.archive_sha256, row.severity].join(":");
const publisherKey = (row: RevokedPublisher) => row.owner_github_id + ":" + row.spki_sha256;
const releaseStamp = ({ version, target, sha256 }: CommunityInstalled) => ({ version, target, sha256 });

function unique<T>(rows: T[], key: (row: T) => string) {
  const indexed = new Map(rows.map(row => [key(row), row]));
  if (rows.length !== indexed.size) throw invalidArgument("Duplicate market revocation target.");
  return indexed;
}

export class CommunityRevocationStore {
  private readonly file: string;
  private state: State = { catalogRevision: 0, catalogHeadSha: "", payloadSha256: "", revokedReleases: [], revokedPublishers: [], disabledPlugins: {} };

  constructor(privateRoot: string, private readonly authority?: string) {
    this.file = join(privateRoot, "revocations-state.json");
  }

  get revision() { return this.state.catalogRevision; }

  async load() {
    const current = await readJsonFile<unknown>(this.file);
    if (current !== undefined) this.state = stateSchema.parse(current);
  }

  prepare(value: SignedCommunityRevocations): State {
    if (!this.authority) throw forbidden("Market revocation authority is not configured.", { code: "REVOCATION_AUTHORITY_MISSING" });
    let verified: ReturnType<typeof verifyCommunityRevocations>;
    try { verified = verifyCommunityRevocations(value, this.authority); }
    catch { throw invalidArgument("Invalid signed market revocation snapshot."); }
    const { report, payloadSha256 } = verified;
    if (report.catalog_revision < this.revision || report.catalog_revision === this.revision && payloadSha256 !== this.state.payloadSha256) {
      throw conflict("The market revocation snapshot is stale or has replaced a known revision.");
    }
    if (report.catalog_revision === this.revision) return this.state;
    const releases = unique(report.revoked_releases, releaseKey);
    for (const row of this.state.revokedReleases) if (row.severity === "critical") releases.set(releaseKey(row), row);
    const publishers = unique(report.revoked_publishers, publisherKey);
    for (const row of this.state.revokedPublishers) publishers.set(publisherKey(row), row);
    return { catalogRevision: report.catalog_revision, catalogHeadSha: value.catalogHeadSha, payloadSha256,
      revokedReleases: [...releases.values()], revokedPublishers: [...publishers.values()], disabledPlugins: { ...this.state.disabledPlugins } };
  }

  match(release: CommunityInstalled, state = this.state): RevokedPublisher | RevokedRelease | undefined {
    return matchCommunityRevocation(state.revokedReleases, state.revokedPublishers,
      release.community.marketId, release.version, release.target, release.community.release);
  }

  disabled(release: CommunityInstalled, state = this.state) {
    const saved = state.disabledPlugins[release.community.release.native_plugin_id];
    const match = this.match(release, state);
    return match?.severity === "critical" ? match.reason : saved && saved.version === release.version &&
      saved.target === release.target && saved.sha256 === release.sha256 ? saved.reason : undefined;
  }

  async commit(next: State, active: CommunityInstalled[]) {
    const disabledPlugins = { ...next.disabledPlugins };
    for (const row of active) {
      const reason = this.disabled(row, next);
      if (reason) disabledPlugins[row.community.release.native_plugin_id] = { ...releaseStamp(row), reason };
    }
    const changed = next !== this.state || !isDeepStrictEqual(disabledPlugins, this.state.disabledPlugins);
    if (!changed) return;
    const state = { ...next, disabledPlugins };
    await writeJsonAtomic(this.file, state);
    this.state = state;
  }
}
