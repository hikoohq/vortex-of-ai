import {
  TERMINAL_DEFAULT_FONT_SIZE,
  clampTerminalFontSize,
  type TerminalSurfaceMode,
} from "./terminal-themes.js";

export interface TerminalToolbarControlsProps {
  zh: boolean;
  fontSize: number;
  surface: TerminalSurfaceMode;
  clearDisabled?: boolean;
  onFontSizeChange: (next: number) => void;
  onClear: () => void;
  onSurfaceChange: (next: TerminalSurfaceMode) => void;
}

function tr(zh: boolean, cn: string, en: string): string {
  return zh ? cn : en;
}

/** Shared zoom / clear / dark-surface toolbar controls for TerminalPanel and EmbeddedTerminalView. */
export function TerminalToolbarControls({
  zh,
  fontSize,
  surface,
  clearDisabled = false,
  onFontSizeChange,
  onClear,
  onSurfaceChange,
}: TerminalToolbarControlsProps) {
  return (
    <>
      <div className="sp-term-zoom" role="group" aria-label={tr(zh, "终端字号", "Terminal font size")}>
        <button
          type="button"
          className="sp-term-icon-btn"
          aria-label={tr(zh, "缩小字号", "Decrease font size")}
          title={tr(zh, "缩小字号 (⌘-)", "Decrease font size (⌘-)")}
          onClick={() => onFontSizeChange(clampTerminalFontSize(fontSize - 1))}
        >
          <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.5 8h9" />
          </svg>
        </button>
        <button
          type="button"
          className="sp-term-zoom-value"
          title={tr(zh, "恢复默认字号 (⌘0)", "Reset font size (⌘0)")}
          onClick={() => onFontSizeChange(TERMINAL_DEFAULT_FONT_SIZE)}
        >
          {fontSize}
        </button>
        <button
          type="button"
          className="sp-term-icon-btn"
          aria-label={tr(zh, "放大字号", "Increase font size")}
          title={tr(zh, "放大字号 (⌘+)", "Increase font size (⌘+)")}
          onClick={() => onFontSizeChange(clampTerminalFontSize(fontSize + 1))}
        >
          <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3.5v9M3.5 8h9" />
          </svg>
        </button>
      </div>

      <button
        type="button"
        className="sp-term-icon-btn"
        disabled={clearDisabled}
        aria-label={tr(zh, "清屏", "Clear terminal")}
        title={tr(zh, "清屏 (⌘K)", "Clear terminal (⌘K)")}
        onClick={onClear}
      >
        <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 12.5h10M5.2 9.5l5.4-5.4a1.2 1.2 0 0 1 1.7 1.7L6.9 11.2H5.2Z" />
        </svg>
      </button>

      <button
        type="button"
        className={`sp-term-icon-btn${surface === "dark" ? " is-pressed" : ""}`}
        aria-pressed={surface === "dark"}
        aria-label={
          surface === "dark"
            ? tr(zh, "切回跟随应用主题", "Follow app theme")
            : tr(zh, "切换深色终端背景", "Switch to dark terminal surface")
        }
        title={
          surface === "dark"
            ? tr(zh, "当前：深色终端（点击跟随日/夜主题）", "Dark surface (click to follow app theme)")
            : tr(zh, "当前：跟随日/夜主题（点击固定深色终端）", "Following theme (click for dark terminal)")
        }
        onClick={() => onSurfaceChange(surface === "dark" ? "follow" : "dark")}
      >
        <svg className="sp-term-ico" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M12.4 9.5A4.8 4.8 0 0 1 6.5 3.6a4.8 4.8 0 1 0 5.9 5.9Z" />
        </svg>
      </button>
    </>
  );
}
