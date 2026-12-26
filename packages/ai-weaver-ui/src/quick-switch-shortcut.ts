import { resolveQuickSwitchModifier, type QuickSwitchShortcut } from "@hikoo-core/ai-law-contracts";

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
  preference?: QuickSwitchShortcut,
): number | null {
  if (event.type !== undefined && event.type !== "keydown") return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.shiftKey) return null;
  const modifier = resolveQuickSwitchModifier(preference, isMacShortcutPlatform(platform));
  if (!modifier) return null;
  const modifierMatched =
    event.metaKey === (modifier === "meta") &&
    event.ctrlKey === (modifier === "ctrl") &&
    event.altKey === (modifier === "alt");
  if (!modifierMatched) return null;
  const match = WORKBENCH_QUICK_SWITCH_DIGIT_CODE_RE.exec(event.code);
  return match ? Number(match[1]) : null;
}

export function isTerminalWorkbenchQuickSwitchShortcut(
  event: Pick<KeyboardEvent, "type" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code"> & {
    isComposing?: boolean;
    keyCode?: number;
  },
  platform?: string,
  preference?: QuickSwitchShortcut,
): boolean {
  return matchWorkbenchQuickSwitchDigit(event, platform, preference) !== null;
}
