import type { MessageBundle } from "./i18n.js";

export const LOCAL_MEDIA_MESSAGES: MessageBundle = {
  "shared.localMedia.videoLabel": { "zh-CN": "视频", en: "Video" },
  "shared.localMedia.audioLabel": { "zh-CN": "音频", en: "Audio" },
  "shared.localMedia.videoAria": { "zh-CN": "视频播放器：{name}", en: "Video player: {name}" },
  "shared.localMedia.audioAria": { "zh-CN": "音频播放器：{name}", en: "Audio player: {name}" },
  "shared.localMedia.openDefaultApp": { "zh-CN": "用系统默认应用打开", en: "Open with Default App" },
  "shared.localMedia.opening": { "zh-CN": "正在打开…", en: "Opening…" },
  "shared.localMedia.openedDefaultApp": { "zh-CN": "已使用系统默认应用打开。", en: "Opened with default app." },
  "shared.localMedia.revealFinder": { "zh-CN": "在访达中显示", en: "Show in Finder" },
  "shared.localMedia.revealFileManager": { "zh-CN": "在文件管理器中显示", en: "Show in File Manager" },
  "shared.localMedia.revealParentFinder": { "zh-CN": "在访达中打开所在目录", en: "Show Parent Folder in Finder" },
  "shared.localMedia.revealParentFileManager": {
    "zh-CN": "在文件管理器中打开所在目录",
    en: "Show Parent Folder in File Manager",
  },
  "shared.localMedia.revealed": { "zh-CN": "已在文件管理器中定位。", en: "Revealed in file manager." },
  "shared.localMedia.imageDecodeErrorTitle": { "zh-CN": "图片无法渲染", en: "Image cannot be rendered" },
  "shared.localMedia.imageDecodeErrorText": {
    "zh-CN": "该图片可能已损坏，可尝试使用系统默认应用打开或在文件管理器中查看。",
    en: "This image may be damaged. Try opening it with your system default app or revealing it in your file manager.",
  },
  "shared.localMedia.imageDecodeErrorNoOpenText": {
    "zh-CN": "该图片可能已损坏，可在文件管理器中定位查看。",
    en: "This image may be damaged. Reveal it in your file manager to inspect it.",
  },
  "shared.localMedia.imageDecodeErrorRemoteText": {
    "zh-CN": "该图片可能已损坏；当前为远端或网页环境，暂不支持调用本机应用打开。",
    en: "This image may be damaged. Opening with a local system app is unavailable in remote or web mode.",
  },
  "shared.localMedia.binaryFallbackText": {
    "zh-CN": "大小为 {size}，可使用系统默认应用打开或在文件管理器中查看。",
    en: "Size: {size}. Open it with your system default app or reveal it in your file manager.",
  },
  "shared.localMedia.binaryUnsafeFallbackText": {
    "zh-CN": "大小为 {size}。出于安全保护，此类文件不支持直接用系统默认应用打开，可在文件管理器中定位查看。",
    en: "Size: {size}. For safety, this file type cannot be opened directly with a system default app. Reveal it in your file manager instead.",
  },
  "shared.localMedia.remoteFallbackText": {
    "zh-CN": "大小为 {size}。当前为远端或网页环境，暂不支持直接调用本机应用打开。",
    en: "Size: {size}. Opening with a local system app is unavailable in remote or web mode.",
  },
  "shared.localMedia.decodeErrorTitle": {
    "zh-CN": "内置播放器暂不支持该编码格式",
    en: "Built-in player cannot decode this format",
  },
  "shared.localMedia.decodeErrorText": {
    "zh-CN": "「{name}」使用了浏览器内置解码器暂不支持的编码或容器（如部分 H.265/HEVC 或特殊音轨），可使用系统默认应用直接播放。",
    en: "“{name}” uses a codec or container unsupported by the built-in decoder (such as certain H.265/HEVC or custom tracks). Open it with your system default app instead.",
  },
  "shared.localMedia.decodeErrorNoActionsText": {
    "zh-CN": "「{name}」使用了浏览器内置解码器暂不支持的编码或容器，当前环境暂无法直接播放。",
    en: "“{name}” uses a codec or container unsupported by the built-in decoder and cannot be played directly in this environment.",
  },
  "shared.localMedia.recovering": {
    "zh-CN": "正在重新连接媒体流…",
    en: "Reconnecting media stream…",
  },
  "shared.localMedia.retryStream": {
    "zh-CN": "重新加载",
    en: "Reload",
  },
  "shared.localMedia.streamErrorTitle": {
    "zh-CN": "媒体流已失效或加载失败",
    en: "Media stream expired or failed to load",
  },
  "shared.localMedia.streamErrorText": {
    "zh-CN": "「{name}」的本地媒体流已失效或读取中断，可点击重新加载恢复播放，或使用系统默认应用打开。",
    en: "The local media stream for “{name}” expired or was interrupted. Reload to resume playback, or open it with your system default app.",
  },
  "shared.localMedia.streamErrorNoActionsText": {
    "zh-CN": "「{name}」的本地媒体流已失效或读取中断，请重新打开文件或检查文件是否存在。",
    en: "The local media stream for “{name}” expired or was interrupted. Reopen the file or verify it still exists.",
  },
  "shared.localMedia.remoteUnavailableTitle": {
    "zh-CN": "当前为远端或网页环境，暂不支持本机音视频流",
    en: "Local media playback is unavailable in remote or web mode",
  },
  "shared.localMedia.remoteUnavailableText": {
    "zh-CN": "出于安全隔离，本机音视频流预览与系统默认应用打开仅在桌面端本机运行时可用。",
    en: "For security isolation, local media streaming and opening with a system app are only available when running locally in the desktop app.",
  },
  "shared.localMedia.unsupportedTitle": {
    "zh-CN": "当前环境暂不支持直接播放该音视频",
    en: "Direct media playback is unavailable here",
  },
  "shared.localMedia.unsupportedText": {
    "zh-CN": "未能获取本地媒体流地址，可使用系统默认应用打开或在文件管理器中查看。",
    en: "No local media stream URL is available. Open the file with your default app or reveal it in your file manager.",
  },
  "shared.localMedia.unsupportedNoActionsText": {
    "zh-CN": "未能获取该文件的本地媒体流地址，当前环境暂不支持直接播放。",
    en: "No local media stream URL is available for this file in this environment.",
  },
};
