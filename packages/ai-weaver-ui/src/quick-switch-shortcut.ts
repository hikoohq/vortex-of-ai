const WORKBENCH_QUICK_SWITCH_DIGIT_CODE_RE = /^Digit([1-9])$/;

export function isMacShortcutPlatform(platform?: string): boolean {
  const resolved =
    platform ??
    (typeof navigator !== "undefined" ? navigator.platform : undefined) ??
    (typeof process !== "undefined" ? process.platform : "");
  return /mac|darwin/i.test(resolved);
}

export function matchWorkbenchQuickSwitchDigit(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code"> & {
    type?: string;
    isComposing?: boolean;
    keyCode?: number;
  },
  platform?: string,
): number | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.altKey || event.shiftKey) return null;
  const mac = isMacShortcutPlatform(platform);
  const primaryOnly = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primaryOnly) return null;
  const match = WORKBENCH_QUICK_SWITCH_DIGIT_CODE_RE.exec(event.code);
  return match ? Number(match[1]) : null;
}

export function isTerminalWorkbenchQuickSwitchShortcut(
  event: Pick<KeyboardEvent, "type" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code"> & {
    isComposing?: boolean;
    keyCode?: number;
  },
  platform?: string,
): boolean {
  return matchWorkbenchQuickSwitchDigit(event, platform) !== null;
}
