import { join } from "node:path";
import {
  failedPrecondition, forbidden, invalidArgument, matchesOfficialPluginWithdrawal, validateOfficialPluginHotUpdateManifest,
  type OfficialPluginHotUpdateEntry, type OfficialPluginHotUpdateManifest, type OfficialPluginWithdrawnEntry,
  type PluginHotUpdateChannel,
} from "@hikoo-core/ai-law-contracts";
import { readJsonFile, SerialQueue, verifyHotUpdateManifest, writeJsonAtomic } from "@hikoo-core/ai-tide-core";

type ChannelState = { revision: number; payloadSha256: string; activeWithdrawals: OfficialPluginWithdrawnEntry[] };
type StoredState = Partial<Record<PluginHotUpdateChannel, ChannelState>>;
type Release = Pick<OfficialPluginHotUpdateEntry, "pluginId" | "version" | "target" | "sha256">;

export class PluginHotUpdateStore {
  private readonly file: string;
  private readonly writer = new SerialQueue();
  private saved: StoredState = {};
  private current?: OfficialPluginHotUpdateManifest;

  constructor(privateRoot: string, private readonly authority?: string, private readonly allowLoopbackHttp = false) {
    this.file = join(privateRoot, "plugin-hot-update-state.json");
  }

  async load() {
    this.saved = await readJsonFile(this.file, {});
  }

  sync(channel: PluginHotUpdateChannel, value: unknown) {
    const manifest = validateOfficialPluginHotUpdateManifest(value, { allowLoopbackHttp: this.allowLoopbackHttp });
    if (manifest.channel !== channel) throw invalidArgument("Hot-update manifest channel disagrees with the request.",
      { code: "PLUGIN_HOT_UPDATE_MANIFEST_INVALID" });
    const payloadSha256 = verifyHotUpdateManifest(manifest, this.authority);
    if (!payloadSha256) throw forbidden("Invalid official hot-update manifest signature.",
      { code: "PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID" });
    return this.writer.run(async () => {
      const prior = this.saved[channel];
      if (prior && (manifest.revision < prior.revision ||
          manifest.revision === prior.revision && payloadSha256 !== prior.payloadSha256)) {
        throw failedPrecondition("The hot-update manifest revision has already moved forward.",
          { code: "PLUGIN_HOT_UPDATE_MANIFEST_REPLAY" });
      }
      if (manifest.revision !== prior?.revision) {
        const active = new Map<string, OfficialPluginWithdrawnEntry>();
        for (const row of prior?.activeWithdrawals ?? []) {
          if (row.action === "rollback") active.set(withdrawalKey(row), row);
        }
        for (const row of manifest.withdrawn) active.set(withdrawalKey(row), row);
        const next = { ...this.saved, [channel]: { revision: manifest.revision, payloadSha256, activeWithdrawals: [...active.values()] } };
        await writeJsonAtomic(this.file, next);
        this.saved = next;
      }
      this.current = manifest;
      return { revision: manifest.revision, payloadSha256 };
    });
  }

  withCurrent<T>(work: () => Promise<T>) {
    return this.writer.run(work);
  }

  get withdrawals() {
    // A severe withdrawal is tied to the archive and remains in force across channel changes.
    const current = this.current && this.saved[this.current.channel];
    return [...Object.values(this.saved).flatMap(value => value.activeWithdrawals.filter(row => row.action === "rollback")),
      ...(current?.activeWithdrawals.filter(row => row.action === "stop-push") ?? [])];
  }

  get entries() {
    return this.current?.entries ?? [];
  }

  withdrawal(release: Release, rollbackOnly = false) {
    return this.withdrawals.find(row => (!rollbackOnly || row.action === "rollback") &&
      matchesOfficialPluginWithdrawal(row, release));
  }

  recommendation(release: Release) {
    return this.current?.entries.find(entry => entry.pluginId === release.pluginId && entry.version === release.version &&
      entry.target === release.target && entry.sha256 === release.sha256 && !this.withdrawal(entry));
  }
}

const withdrawalKey = (row: OfficialPluginWithdrawnEntry) =>
  JSON.stringify([row.pluginId, row.version, row.target, row.sha256, row.action]);
