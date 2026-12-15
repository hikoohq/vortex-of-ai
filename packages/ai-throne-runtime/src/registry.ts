import {
  forbidden,
  notFound,
  type CapabilityDeclaration,
  type PluginManifest,
} from "@hikoo-core/ai-law-contracts";
import { readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";

export interface CapabilityProviderEntry {
  readonly pluginId: string;
  readonly capability: CapabilityDeclaration;
}

interface PersistedRegistryState {
  defaults: Record<string, string>;
}

export class CapabilityRegistry {
  private readonly providersByCapability = new Map<string, Map<string, CapabilityDeclaration>>();
  private readonly defaults = new Map<string, string>();
  private readonly stateFile?: string;

  constructor(options: { stateFile?: string } = {}) {
    this.stateFile = options.stateFile;
  }

  async load(): Promise<void> {
    if (!this.stateFile) return;
    const saved = await readJsonFile<PersistedRegistryState>(this.stateFile);
    if (!saved || typeof saved !== "object" || !saved.defaults) return;
    for (const [capability, pluginId] of Object.entries(saved.defaults)) {
      if (typeof pluginId === "string" && pluginId.trim()) {
        this.defaults.set(capability, pluginId);
      }
    }
  }

  async save(): Promise<void> {
    if (!this.stateFile) return;
    const defaults: Record<string, string> = {};
    for (const [capability, pluginId] of this.defaults.entries()) {
      defaults[capability] = pluginId;
    }
    await writeJsonAtomic(this.stateFile, { defaults });
  }

  register(manifest: PluginManifest): void {
    this.unregister(manifest.id);
    for (const capability of manifest.capabilities ?? []) {
      let byPlugin = this.providersByCapability.get(capability.name);
      if (!byPlugin) {
        byPlugin = new Map();
        this.providersByCapability.set(capability.name, byPlugin);
      }
      byPlugin.set(manifest.id, capability);
    }
  }

  unregister(pluginId: string): void {
    for (const [capabilityName, byPlugin] of this.providersByCapability.entries()) {
      byPlugin.delete(pluginId);
      if (byPlugin.size === 0) {
        this.providersByCapability.delete(capabilityName);
      }
    }
  }

  listProviders(capabilityName: string): CapabilityProviderEntry[] {
    const byPlugin = this.providersByCapability.get(capabilityName);
    if (!byPlugin) return [];
    return Array.from(byPlugin.entries()).map(([pluginId, capability]) => ({
      pluginId,
      capability,
    }));
  }

  listAllCapabilities(): CapabilityDeclaration[] {
    const unique = new Map<string, CapabilityDeclaration>();
    for (const byPlugin of this.providersByCapability.values()) {
      for (const capability of byPlugin.values()) {
        const key = `${capability.name}@${capability.version}`;
        if (!unique.has(key)) unique.set(key, capability);
      }
    }
    return Array.from(unique.values());
  }

  async setDefaultProvider(capabilityName: string, pluginId: string | null): Promise<void> {
    if (pluginId === null) {
      this.defaults.delete(capabilityName);
    } else {
      const byPlugin = this.providersByCapability.get(capabilityName);
      if (!byPlugin?.has(pluginId)) {
        throw notFound(
          `Plugin "${pluginId}" does not provide capability "${capabilityName}".`,
          { capability: capabilityName, pluginId },
        );
      }
      this.defaults.set(capabilityName, pluginId);
    }
    await this.save();
  }

  getDefaultProvider(capabilityName: string): string | undefined {
    return this.defaults.get(capabilityName);
  }

  resolveProvider(
    capabilityName: string,
    preferredPluginId?: string,
    accept?: (pluginId: string) => boolean,
  ): string {
    const byPlugin = this.providersByCapability.get(capabilityName);
    if (!byPlugin || byPlugin.size === 0) {
      throw notFound(`No plugin registered for capability "${capabilityName}".`, {
        capability: capabilityName,
      });
    }
    if (preferredPluginId) {
      if (!byPlugin.has(preferredPluginId)) {
        throw notFound(
          `Plugin "${preferredPluginId}" does not provide capability "${capabilityName}".`,
          { capability: capabilityName, pluginId: preferredPluginId },
        );
      }
      if (accept && !accept(preferredPluginId)) {
        throw forbidden(
          `Plugin "${preferredPluginId}" is not authorized to provide capability "${capabilityName}".`,
          { capability: capabilityName, pluginId: preferredPluginId },
        );
      }
      return preferredPluginId;
    }
    const configured = this.defaults.get(capabilityName);
    if (configured && byPlugin.has(configured) && (!accept || accept(configured))) return configured;
    for (const pluginId of byPlugin.keys()) {
      if (!accept || accept(pluginId)) return pluginId;
    }
    throw notFound(`No authorized plugin registered for capability "${capabilityName}".`, {
      capability: capabilityName,
    });
  }
}
