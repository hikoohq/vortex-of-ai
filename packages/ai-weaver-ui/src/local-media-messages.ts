import type { MessageBundle } from "./i18n.js";

export const LOCAL_MEDIA_MESSAGES: MessageBundle = {
  "shared.localMedia.videoLabel": { "zh-CN": "视频", en: "Video" },
  "shared.localMedia.audioLabel": { "zh-CN": "音频", en: "Audio" },
  "shared.localMedia.videoAria": { "zh-CN": "视频播放器：{name}", en: "Video player: {name}" },
  "shared.localMedia.audioAria": { "zh-CN": "音频播放器：{name}", en: "Audio player: {name}" },
  "shared.localMedia.openDefaultApp": { "zh-CN": "用系统默认应用打开", en: "Open with Default App" },
  "shared.localMedia.opening": { "zh-CN": "正在打开…", en: "Opening…" },
  "shared.localMedia.revealFinder": { "zh-CN": "在访达中显示", en: "Show in Finder" },
  "shared.localMedia.revealFileManager": { "zh-CN": "在文件管理器中显示", en: "Show in File Manager" },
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
