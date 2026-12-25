import { mergeHarnessCapabilities, type AdapterCapabilitySummary, type HarnessAdapter,
  type HarnessCapabilities, type HarnessInstallation, type HarnessInstallationCapabilityOverride } from "@hikoo-core/ai-law-contracts";
import { matchesHarnessAdapter } from "./harness-trust.js";

type Override = HarnessInstallationCapabilityOverride | undefined;
type Probe = { at: number | null; value: Promise<HarnessInstallation | undefined> };
const cache = new WeakMap<HarnessAdapter, Map<string, Probe>>();
const probeTtlMs = 30_000;

function entries(adapter: HarnessAdapter) {
  let probes = cache.get(adapter);
  if (!probes) cache.set(adapter, probes = new Map());
  return probes;
}

export function reportedHarnessCapabilities(installation: HarnessInstallation): Override {
  if (installation.available !== false) return installation.capabilities;
  return { openTui: false, tuiResume: false, openDesktop: false, openDesktopDirectory: false,
    identityLogin: false, supportedModelProtocols: [], ...installation.capabilities };
}

export function rememberHarnessCapabilities(adapter: HarnessAdapter, resolvedEntry: string, installation: HarnessInstallation) {
  entries(adapter).set(resolvedEntry, { at: Date.now(), value: Promise.resolve(installation) });
}

export function invalidateHarnessCapabilities(adapter: HarnessAdapter, resolvedEntry: string) {
  cache.get(adapter)?.delete(resolvedEntry);
}

export async function readHarnessInstallation(adapter: HarnessAdapter, resolvedEntry: string, mayProbe = false): Promise<HarnessInstallation | undefined> {
  const probes = entries(adapter);
  const cached = probes.get(resolvedEntry);
  if (cached && (cached.at === null || Date.now() - cached.at < probeTtlMs)) return cached.value;
  if (!mayProbe) return;
  const probe: Probe = { at: null, value: Promise.resolve().then(async () => {
    const installation = await adapter.probe?.(resolvedEntry);
    if (installation && matchesHarnessAdapter(adapter, installation)) return installation;
  }).catch(() => undefined).finally(() => { probe.at = Date.now(); }) };
  probes.set(resolvedEntry, probe);
  return probe.value;
}

export function canRestartDesktop(adapter: HarnessAdapter, installation: HarnessInstallation | undefined): boolean {
  return adapter.kind === "desktop" && installation?.available === true && matchesHarnessAdapter(adapter, installation) &&
    Boolean(adapter.recover) && adapter.capabilities.recoveryActions?.includes("reopen-desktop") === true &&
    mergeHarnessCapabilities(adapter.capabilities, installation.capabilities).openDesktop === true;
}

export function summarizeHarnessCapabilities({ supportedModelProtocols, identityLogin, openDesktop, openDesktopDirectory,
  openTui, tuiResume, modelOverride, contextWindowOverride, dispatchOnly, reasoningEfforts, permissionModes, quotaMode, authMethods }:
  HarnessCapabilities, supportsOfflineQuota = false): AdapterCapabilitySummary {
  return {
    supportedModelProtocols: supportedModelProtocols ?? [], modelOverride,
    ...(contextWindowOverride !== undefined && { contextWindowOverride }),
    ...(dispatchOnly !== undefined && { dispatchOnly }),
    ...(reasoningEfforts !== undefined && { reasoningEfforts }),
    ...(permissionModes !== undefined && { permissionModes }),
    ...(identityLogin !== undefined && { identityLogin }),
    ...(authMethods !== undefined && { authMethods }),
    ...(openDesktop !== undefined && { openDesktop }),
    ...(openDesktopDirectory !== undefined && { openDesktopDirectory }),
    ...(openTui !== undefined && { openTui }),
    ...(tuiResume !== undefined && { tuiResume }),
    ...(quotaMode !== undefined && { quotaMode }),
    supportsOfflineQuota,
  };
}

export async function readHarnessCapabilities(adapter: HarnessAdapter, resolvedEntry?: string, mayProbe = false) {
  const installation = resolvedEntry === undefined ? undefined : await readHarnessInstallation(adapter, resolvedEntry, mayProbe);
  const override = installation && reportedHarnessCapabilities(installation);
  return summarizeHarnessCapabilities(mergeHarnessCapabilities(adapter.capabilities, override), Boolean(adapter.readQuotaOffline));
}
