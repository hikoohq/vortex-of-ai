import { IDENTITY_CORE_METHODS } from "@hikoo-core/ai-law-contracts";
import { isUiCoreMethod } from "@hikoo-core/ai-throne-runtime";

const IDENTITY_PLUGIN_ID = "hikoo.path-of-ai";
const identityMethods = new Set<string>(IDENTITY_CORE_METHODS);

export function uiCoreMethod(method: string, pluginId?: string): string | undefined {
  if (method.startsWith("core.")) {
    const target = method.slice("core.".length);
    if (identityMethods.has(target) && isUiCoreMethod(target)) return target;
    return;
  }
  // The Path UI's legacy methods keep their plugin envelope and own-UI check.
  if (pluginId === IDENTITY_PLUGIN_ID && method !== "identities.catalog" && method !== "identities.attachCombination" &&
    identityMethods.has(method)) return;
  if (isUiCoreMethod(method)) return method;
}
