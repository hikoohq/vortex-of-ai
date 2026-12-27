import { i18n } from "./i18n.js";

function isEn(): boolean {
  return i18n.get().toLowerCase().startsWith("en");
}

export function markdownCopyLabel(): string {
  return isEn() ? "Copy" : "复制代码";
}

export function markdownCopyAriaLabel(): string {
  return isEn() ? "Copy code" : "复制代码";
}

export function markdownCopiedLabel(): string {
  return isEn() ? "Copied" : "已复制";
}

export function markdownCopyFailedLabel(): string {
  return isEn() ? "Failed" : "复制失败";
}

export function markdownBlockedRemoteFileTitle(host: string): string {
  return isEn()
    ? `Blocked remote file link (${host}): only local files are supported`
    : `已拦截远端文件链接（${host}）：仅支持本机文件`;
}

export function transcriptCopyMarkdownLabel(): string {
  return isEn() ? "Copy Markdown" : "复制 Markdown 原文";
}

export function transcriptCopiedLabel(): string {
  return isEn() ? "Copied" : "已复制";
}

export function transcriptLiveRunningLabel(): string {
  return isEn() ? "Live syncing…" : "实时同步中…";
}

export function transcriptLiveErrorLabel(): string {
  return isEn() ? "Turn error" : "本轮异常";
}

export function transcriptLivePendingLabel(): string {
  return isEn() ? "Waiting for model output…" : "正在等待模型输出…";
}

export function transcriptDesktopStallTitle(): string {
  return isEn()
    ? "Desktop app may be waiting for approval"
    : "桌面端可能正在等待本机审批";
}

export function transcriptDesktopStallBody(
  actions: { hasOpen?: boolean; hasInterrupt?: boolean } = {},
): string {
  const { hasOpen = false, hasInterrupt = false } = actions;
  if (isEn()) {
    if (hasOpen && hasInterrupt) {
      return "No new output from the desktop app — open it to check for a confirmation prompt, or interrupt this turn.";
    }
    if (hasOpen) {
      return "No new output from the desktop app — open it to check for a confirmation prompt.";
    }
    if (hasInterrupt) {
      return "No new output from the desktop app — switch to it to handle any prompt, or interrupt this turn.";
    }
    return "No new output from the desktop app — switch to the desktop window to handle any prompt, or stop this turn in chat.";
  }
  if (hasOpen && hasInterrupt) {
    return "桌面端长时间无新输出，可能弹出了本机确认或审批窗口。可点击下方按钮打开桌面端处理，或中断当前回合。";
  }
  if (hasOpen) {
    return "桌面端长时间无新输出，可能弹出了本机确认或审批窗口。可点击下方按钮打开桌面端处理。";
  }
  if (hasInterrupt) {
    return "桌面端长时间无新输出，可能弹出了本机确认或审批窗口。请手动切到桌面端处理，或点击下方按钮中断当前回合。";
  }
  return "桌面端长时间无新输出，可能弹出了本机确认或审批窗口。请手动切到对应桌面端窗口处理，或在对话区停止当前回合。";
}

export function transcriptDesktopStallHistoryText(): string {
  return isEn()
    ? "This turn paused without output and may have waited for a desktop confirmation prompt."
    : "该回合曾长时间无输出，可能等待过桌面端本机确认或审批。";
}

export function transcriptDesktopStallOpenLabel(): string {
  return isEn() ? "Open Desktop" : "打开桌面端";
}

export function transcriptDesktopStallInterruptLabel(): string {
  return isEn() ? "Interrupt" : "中断";
}
