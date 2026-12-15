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
