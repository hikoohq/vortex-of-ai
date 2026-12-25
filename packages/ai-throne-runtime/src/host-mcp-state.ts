import { isDeepStrictEqual } from "node:util";
import {
  HOST_MCP_STALE_EVENT, builtinMcpList, type BuiltinMcpListResult, type HarnessAdapter, type HostMcpCatalog, type HostMcpStaleStatus, type HostMcpSyncResult,
} from "@hikoo-core/ai-law-contracts";
import { SerialQueue } from "@hikoo-core/ai-tide-core";
import type { ThroneRuntime } from "./runtime.js";

function withoutDesktopRestart(status: HostMcpStaleStatus): HostMcpStaleStatus {
  return {
    ...status,
    // The bridge mismatch reason also signals a desktop restart to older callers.
    reason: status.reason === "BRIDGE_VERSION_MISMATCH" ? undefined : status.reason,
    suggestedAction: status.suggestedAction === "reopen-desktop" ? undefined : status.suggestedAction,
  };
}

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
    private readonly desktopRestartTargets: () => Promise<readonly { targetId: string }[]>,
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

  private setStatus(status: HostMcpStaleStatus): boolean {
    if (isDeepStrictEqual(this.items.get(status.targetId), status)) return false;
    this.items.set(status.targetId, status);
    return true;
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
      const [catalog, desktopTargets] = await Promise.all([
        provider && adapters.length ? this.runtime.callCapability<HostMcpCatalog>("groups", "hostMcp.catalog", {}, provider.pluginId) : undefined,
        adapters.some(adapter => adapter.kind === "desktop") ? this.desktopRestartTargets() : [],
      ]);
      if (this.disposed) return;
      const desktopIds = new Set(desktopTargets.map(target => target.targetId));
      const previouslyPinned = [...this.pinnedTargets];
      this.pinnedTargets.clear();
      for (const off of this.subscriptions.splice(0)) off();
      let changed = false;
      for (const [id, status] of this.items) {
        if (!adapters.some(adapter => adapter.targetId === id)) changed = this.items.delete(id) || changed;
        else if (!desktopIds.has(id)) changed = this.setStatus(withoutDesktopRestart(status)) || changed;
      }
      if (changed) this.publish();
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
          const canRestart = adapter.kind === "desktop" && desktopIds.has(adapter.targetId);
          if (this.setStatus(canRestart ? status : withoutDesktopRestart(status))) this.publish();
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
