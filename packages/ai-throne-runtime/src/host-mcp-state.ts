import { isDeepStrictEqual } from "node:util";
import {
  HOST_MCP_STALE_EVENT, builtinMcpList, type BuiltinMcpListResult, type HarnessAdapter, type HostMcpCatalog, type HostMcpStaleStatus, type HostMcpSyncResult,
} from "@hikoo-core/ai-law-contracts";
import { SerialQueue } from "@hikoo-core/ai-tide-core";
import type { ThroneRuntime } from "./runtime.js";

export class HostMcpState {
  private readonly items = new Map<string, HostMcpStaleStatus>();
  private readonly subscriptions: (() => void)[] = [];
  private readonly pinnedTargets = new Set<string>();
  private readonly queue = new SerialQueue();
  private disposed = false;

  constructor(
    private readonly runtime: ThroneRuntime,
    private readonly adapters: () => HarnessAdapter[],
    private readonly officialGroups: (id: string) => boolean,
    private readonly registeredTargets: () => Promise<Set<string>>,
    private readonly onPinnedChange?: (unpinnedTargetIds: string[]) => void,
  ) {}

  status() {
    return { items: [...this.items.values()] };
  }

  isPinned(targetId: string): boolean {
    return this.pinnedTargets.has(targetId);
  }

  private publish() {
    this.runtime.emitEvent(HOST_MCP_STALE_EVENT, this.status());
  }

  private provider() {
    return this.runtime.capabilities.listProviders("groups").find(({ pluginId }) =>
      this.officialGroups(pluginId) && this.runtime.getPluginManifest(pluginId)?.capabilities
        ?.some((c) => c.name === "groups" && c.methods?.includes("hostMcp.catalog")));
  }

  async listBuiltin(): Promise<BuiltinMcpListResult> {
    const provider = this.provider();
    return provider ? builtinMcpList(await this.runtime.callCapability<HostMcpCatalog>("groups", "hostMcp.catalog", {}, provider.pluginId))
      : { items: [] };
  }

  refresh() {
    return this.queue.run(async () => {
      if (this.disposed) return;
      const provider = this.provider();
      const registered = provider ? await this.registeredTargets() : undefined;
      const adapters = this.adapters().filter((a) => a.syncHostMcp && registered?.has(a.targetId));
      const catalog = provider && adapters.length
        ? await this.runtime.callCapability<HostMcpCatalog>("groups", "hostMcp.catalog", {}, provider.pluginId)
        : undefined;
      if (this.disposed) return;
      const previouslyPinned = [...this.pinnedTargets];
      this.pinnedTargets.clear();
      for (const off of this.subscriptions.splice(0)) off();
      let removed = false;
      for (const id of this.items.keys()) {
        if (!adapters.some((adapter) => adapter.targetId === id)) removed = this.items.delete(id) || removed;
      }
      if (removed) this.publish();
      const liveCounts = Object.fromEntries(Object.entries(catalog?.channels ?? {}).map(([name, channel]) => [name, channel.count]));
      const syncing = catalog ? adapters.map(async (adapter) => {
        const update = (result: HostMcpSyncResult & { connectedAdapterVersion?: string }) => {
          if (this.disposed || this.adapters().find((entry) => entry.targetId === adapter.targetId) !== adapter) return;
          const status: HostMcpStaleStatus = {
            targetId: adapter.targetId, displayName: adapter.displayName, stale: result.hostReloadRequired,
            providerPluginId: catalog.providerPluginId, providerVersion: catalog.providerVersion,
            adapterVersion: result.adapterVersion, connectedAdapterVersion: result.connectedAdapterVersion,
            reason: result.reason, suggestedAction: result.suggestedAction, cachedCounts: result.cachedCounts, liveCounts,
          };
          if (isDeepStrictEqual(this.items.get(adapter.targetId), status)) return;
          this.items.set(adapter.targetId, status);
          this.publish();
        };
        let latest: (HostMcpSyncResult & { connectedAdapterVersion?: string }) | undefined;
        const off = adapter.onHostMcpChange?.((result) => { latest = result; update(result); });
        if (off) {
          this.subscriptions.push(off);
          this.pinnedTargets.add(adapter.targetId);
        }
        try {
          const result = await adapter.syncHostMcp!(catalog);
          update(latest ? { ...latest, cachedCounts: result.cachedCounts } : result);
        } catch (error) {
          this.pinnedTargets.delete(adapter.targetId);
          const index = off ? this.subscriptions.indexOf(off) : -1;
          if (index >= 0) {
            this.subscriptions.splice(index, 1);
            off?.();
          }
          throw error;
        }
      }) : [];
      const results = await Promise.allSettled(syncing);
      const unpinned = previouslyPinned.filter((id) => !this.pinnedTargets.has(id));
      if (unpinned.length) this.onPinnedChange?.(unpinned);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
  }

  dispose() {
    this.disposed = true;
    this.pinnedTargets.clear();
    for (const off of this.subscriptions.splice(0)) off();
  }
}
