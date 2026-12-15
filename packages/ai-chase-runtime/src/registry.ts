import {
  alreadyExists,
  notFound,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessSubscriptionProfile,
  type HarnessTargetKind,
} from "@hikoo-core/ai-law-contracts";

export interface HarnessAdapterSummary {
  installGuide?: HarnessAdapter["installGuide"];
  supportsUsage?: boolean;
  supportsOfflineQuota?: boolean;
  targetId: string;
  displayName: string;
  kind: HarnessTargetKind;
  capabilities: HarnessCapabilities;
  subscriptionProfile?: HarnessSubscriptionProfile;
  cliVersionRange?: string;
  loginSharing: HarnessAdapter["loginSharing"];
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, HarnessAdapter>();

  register(adapter: HarnessAdapter, options: { replace?: boolean } = {}): void {
    if (!options.replace && this.adapters.has(adapter.targetId)) {
      throw alreadyExists(`Harness adapter "${adapter.targetId}" is already registered.`, {
        targetId: adapter.targetId,
      });
    }
    this.adapters.set(adapter.targetId, adapter);
  }

  unregister(targetId: string): boolean {
    return this.adapters.delete(targetId);
  }

  get(targetId: string): HarnessAdapter | undefined {
    return this.adapters.get(targetId);
  }

  require(targetId: string): HarnessAdapter {
    const adapter = this.get(targetId);
    if (!adapter) {
      throw notFound(`Harness adapter "${targetId}" is not registered.`, { targetId });
    }
    return adapter;
  }

  list(): HarnessAdapter[] {
    return Array.from(this.adapters.values());
  }

  summarize(): HarnessAdapterSummary[] {
    return this.list().map((adapter) => ({
      targetId: adapter.targetId,
      displayName: adapter.displayName,
      kind: adapter.kind,
      capabilities: adapter.capabilities,
      supportsUsage: Boolean(adapter.readUsage),
      supportsOfflineQuota: Boolean(adapter.readQuotaOffline),
      ...(adapter.subscriptionProfile ? { subscriptionProfile: adapter.subscriptionProfile } : {}),
      cliVersionRange: adapter.cliVersionRange,
      loginSharing: adapter.loginSharing,
      ...(adapter.installGuide && { installGuide: adapter.installGuide }),
    }));
  }
}
