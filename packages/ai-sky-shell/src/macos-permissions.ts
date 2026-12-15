import type * as Electron from "electron";
import { invalidArgument, unavailable } from "@hikoo-core/ai-law-contracts";

export type MacosPermissionPane = "accessibility" | "automation";

export const MACOS_PRIVACY_PANE_URLS = Object.freeze({
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
} as const satisfies Record<MacosPermissionPane, string>);

export type MacosAutomationReason = "macos-no-static-enumeration" | "unsupported-platform";

export interface MacosPermissionsStatus {
  platform: NodeJS.Platform;
  supported: boolean;
  accessibility: { detectable: boolean; granted: boolean | null };
  automation: { detectable: false; granted: null; reason: MacosAutomationReason };
  checkedAt: string;
}

export interface MacosPermissionsOpenResult {
  opened: boolean;
  supported: boolean;
  pane: MacosPermissionPane;
}

export interface MacosPermissionsDeps {
  platform?: NodeJS.Platform;
  systemPreferences?: Pick<Electron.SystemPreferences, "isTrustedAccessibilityClient">;
  openExternal?: (url: string) => Promise<void>;
  now?: () => Date;
}

export function getMacosPermissionsStatus(
  params: Record<string, unknown>,
  deps?: MacosPermissionsDeps,
): MacosPermissionsStatus {
  const { prompt = false } = params;
  if (typeof prompt !== "boolean") throw invalidArgument("Expected prompt to be a boolean.");

  const platform = deps?.platform ?? process.platform;
  const supported = platform === "darwin";
  const systemPreferences = supported ? deps?.systemPreferences : undefined;
  const granted = typeof systemPreferences?.isTrustedAccessibilityClient === "function"
    ? Boolean(systemPreferences.isTrustedAccessibilityClient(prompt))
    : null;

  return {
    platform,
    supported,
    accessibility: { detectable: granted !== null, granted },
    automation: {
      detectable: false,
      granted: null,
      reason: supported ? "macos-no-static-enumeration" : "unsupported-platform",
    },
    checkedAt: (deps?.now?.() ?? new Date()).toISOString(),
  };
}

export async function openMacosPermissionPane(
  params: Record<string, unknown>,
  deps?: MacosPermissionsDeps,
): Promise<MacosPermissionsOpenResult> {
  const { pane } = params;
  if (pane !== "accessibility" && pane !== "automation") {
    throw invalidArgument('Expected pane to be "accessibility" or "automation".');
  }
  if ((deps?.platform ?? process.platform) !== "darwin") {
    return { opened: false, supported: false, pane };
  }

  const openExternal = deps?.openExternal;
  if (typeof openExternal !== "function") throw unavailable("System settings launcher is unavailable.");
  await openExternal(MACOS_PRIVACY_PANE_URLS[pane]);
  return { opened: true, supported: true, pane };
}
