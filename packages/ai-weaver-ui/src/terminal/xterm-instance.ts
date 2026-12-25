import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import {
  XTERM_MIN_COLS,
  XTERM_MIN_ROWS,
  fitXtermLocal,
  matchTerminalHostShortcut,
  type TerminalHostShortcutAction,
  type TerminalResizeDims,
} from "./cli-workbench-model.js";
import {
  TERMINAL_DEFAULT_FONT_SIZE,
  TERMINAL_FONT_FAMILY,
  clampTerminalFontSize,
} from "./terminal-themes.js";

export { XTERM_MIN_COLS, XTERM_MIN_ROWS, fitXtermLocal, matchTerminalHostShortcut };
export type { TerminalHostShortcutAction };
export type XtermDimensions = TerminalResizeDims;
export const XTERM_FIT_DEBOUNCE_MS = 65;
export const XTERM_RESIZE_SETTLE_MS = 280;

const QUICK_SWITCH_DIGIT_CODE_RE = /^Digit[1-9]$/;

export function isTerminalWorkbenchQuickSwitchShortcut(
  event: Pick<KeyboardEvent, "type" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code"> & {
    isComposing?: boolean;
  },
  platform?: string,
): boolean {
  if (event.type !== "keydown" || event.isComposing) return false;
  if (event.altKey || event.shiftKey) return false;
  if (!QUICK_SWITCH_DIGIT_CODE_RE.test(event.code)) return false;
  const resolvedPlatform =
    platform ??
    (typeof navigator !== "undefined" ? navigator.platform : undefined) ??
    (typeof process !== "undefined" ? process.platform : "");
  const isMac = /mac|darwin/i.test(resolvedPlatform);
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export interface MountedXterm {
  term: Terminal;
  fit: FitAddon;
  webLinks: WebLinksAddon;
  host: HTMLDivElement;
  lastCols: number;
  lastRows: number;
}

export interface CreateXtermOptions {
  host: HTMLDivElement;
  fontSize: number;
  theme: ITheme;
  scrollback?: number;
  cursorBlink?: boolean;
  getFontSize(): number;
  onFontSizeChange(size: number): void;
  onData(data: string): void;
  onOpenExternalUrl?(url: string): void;
  onCloseShortcut?(): void;
  onHostShortcut?(action: TerminalHostShortcutAction): boolean;
}

export function createXtermInstance(options: CreateXtermOptions): MountedXterm {
  const {
    host,
    fontSize,
    theme,
    scrollback,
    cursorBlink = true,
    getFontSize,
    onFontSizeChange,
    onData,
    onOpenExternalUrl,
    onCloseShortcut,
    onHostShortcut,
  } = options;

  const resolvedScrollback =
    typeof scrollback === "number" && Number.isFinite(scrollback) && scrollback >= 100
      ? Math.trunc(scrollback)
      : 5000;

  const term = new Terminal({
    allowProposedApi: false,
    cursorBlink,
    cursorStyle: "bar",
    cursorWidth: 2,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: clampTerminalFontSize(fontSize),
    lineHeight: 1.24,
    scrollback: resolvedScrollback,
    smoothScrollDuration: 0,
    macOptionIsMeta: true,
    macOptionClickForcesSelection: true,
    theme,
  });

  const fit = new FitAddon();
  const webLinks = new WebLinksAddon((_event, uri) => {
    if (/^https?:\/\//i.test(uri)) {
      onOpenExternalUrl?.(uri);
    }
  });
  term.loadAddon(fit);
  term.loadAddon(webLinks);
  term.open(host);

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const hostAction = onHostShortcut ? matchTerminalHostShortcut(event) : null;
    if (hostAction && onHostShortcut?.(hostAction)) {
      event.preventDefault();
      return false;
    }
    const isMacMod = event.metaKey && !event.ctrlKey && !event.altKey;
    const isCtrlShift = event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey;
    const key = event.key.toLowerCase();

    // Global dock toggle shortcuts: never leak into PTY
    if (
      (event.ctrlKey && !event.metaKey && !event.altKey && event.code === "Backquote") ||
      (isMacMod && key === "j")
    ) {
      return false;
    }

    // Workbench quick-switch shortcuts (Cmd+1..9 on macOS, Ctrl+1..9 on Win/Linux): let host/window handle
    if (isTerminalWorkbenchQuickSwitchShortcut(event)) {
      return false;
    }

    // Copy (Cmd+C or Ctrl+Shift+C when text is selected)
    if ((isMacMod && key === "c") || (isCtrlShift && key === "c")) {
      if (term.hasSelection()) {
        const selected = term.getSelection();
        if (selected) void navigator.clipboard?.writeText(selected).catch(() => {});
        term.clearSelection();
        return false;
      }
      return !isMacMod;
    }

    // Paste (Cmd+V or Ctrl+Shift+V)
    if ((isMacMod && key === "v") || (isCtrlShift && key === "v")) {
      void navigator.clipboard
        ?.readText()
        .then((text) => {
          if (text) term.paste(text);
        })
        .catch(() => {});
      return false;
    }

    // Clear screen (Cmd+K)
    if (isMacMod && key === "k") {
      term.clear();
      return false;
    }

    // Font zoom (Cmd+=, Cmd+-, Cmd+0)
    if (isMacMod && (event.key === "=" || event.key === "+")) {
      event.preventDefault();
      onFontSizeChange(clampTerminalFontSize(getFontSize() + 1));
      return false;
    }
    if (isMacMod && event.key === "-") {
      event.preventDefault();
      onFontSizeChange(clampTerminalFontSize(getFontSize() - 1));
      return false;
    }
    if (isMacMod && event.key === "0") {
      event.preventDefault();
      onFontSizeChange(TERMINAL_DEFAULT_FONT_SIZE);
      return false;
    }

    // Optional close active terminal tab (Cmd+W, dock only)
    if (onCloseShortcut && isMacMod && key === "w") {
      event.preventDefault();
      onCloseShortcut();
      return false;
    }

    return true;
  });

  term.onData(onData);

  return {
    term,
    fit,
    webLinks,
    host,
    lastCols: term.cols,
    lastRows: term.rows,
  };
}

export function fitXtermInstance(
  inst: MountedXterm,
  onResize: (cols: number, rows: number) => void,
  options?: { forceNotify?: boolean },
): XtermDimensions | null {
  const prevCols = inst.lastCols;
  const prevRows = inst.lastRows;
  const next = fitXtermLocal(inst);
  if (!next) return null;
  if (options?.forceNotify || next.cols !== prevCols || next.rows !== prevRows) {
    onResize(next.cols, next.rows);
  }
  return next;
}

export function disposeXtermInstance(inst: MountedXterm): void {
  try {
    inst.webLinks.dispose();
    inst.fit.dispose();
    inst.term.dispose();
  } catch {
    // Ignore teardown errors on unmounting nodes.
  }
}
