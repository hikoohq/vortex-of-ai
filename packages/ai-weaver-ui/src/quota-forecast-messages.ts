import type { MessageBundle } from "./i18n.js";

export const QUOTA_FORECAST_MESSAGES: MessageBundle = {
  "shared.quotaForecast.title": { "zh-CN": "额度消耗预测", en: "Quota Burn Forecast" },
  "shared.quotaForecast.boardTitle": { "zh-CN": "全局额度消耗与耗尽预测", en: "Global Quota Burn Forecast" },
  "shared.quotaForecast.boardSubtitle": {
    "zh-CN": "按所选回看时长线性平均速率推算预计用完耗时，切换偏好即刻全站同步。",
    en: "Estimates depletion time from linear average burn rate over the selected lookback window; synced across views.",
  },
  "shared.quotaForecast.lookbackLabel": { "zh-CN": "回看时长", en: "Lookback" },
  "shared.quotaForecast.lookbackAria": {
    "zh-CN": "选择线性消耗回看平均时长",
    en: "Select linear burn lookback window",
  },
  "shared.quotaForecast.lookbackShort": { "zh-CN": "{window} 均速", en: "{window} avg" },
  "shared.quotaForecast.windowPolicyLabel": { "zh-CN": "显示周期", en: "Display window" },
  "shared.quotaForecast.windowPolicyAria": {
    "zh-CN": "选择顶栏优先展示周期",
    en: "Select preferred top-bar period",
  },
  "shared.quotaForecast.policyAuto": { "zh-CN": "自动（最早耗尽）", en: "Auto (earliest)" },
  "shared.quotaForecast.policy5h": { "zh-CN": "固定 5H", en: "Prefer 5H" },
  "shared.quotaForecast.policy7d": { "zh-CN": "固定 7D", en: "Prefer 7D" },

  "shared.quotaForecast.capsuleAria": {
    "zh-CN": "额度耗尽预测：{summary} · 点击配置回看时长与轮播项",
    en: "Quota burn forecast: {summary} · Click to configure lookback and rotation",
  },
  "shared.quotaForecast.capsuleEmptyAria": {
    "zh-CN": "额度耗尽预测：未勾选监控项 · 点击配置",
    en: "Quota burn forecast: no active items · Click to configure",
  },
  "shared.quotaForecast.capsuleNoneChecked": { "zh-CN": "未勾选监控项", en: "No active items" },
  "shared.quotaForecast.hoverClickHint": { "zh-CN": "点击配置", en: "Click to configure" },
  "shared.quotaForecast.hoverPausedBadge": { "zh-CN": "轮播已暂停", en: "Paused" },
  "shared.quotaForecast.hoverPinnedBadge": { "zh-CN": "已钉住", en: "Pinned" },
  "shared.quotaForecast.hoverScrollHint": {
    "zh-CN": "下滑查看更多（共 {count} 项）↓",
    en: "Scroll for more ({count} items) ↓",
  },

  "shared.quotaForecast.configTitle": { "zh-CN": "额度耗尽预测配置", en: "Burn Forecast Settings" },
  "shared.quotaForecast.configAria": {
    "zh-CN": "额度耗尽预测配置浮层",
    en: "Quota burn forecast settings popover",
  },
  "shared.quotaForecast.autoRotate": { "zh-CN": "自动轮播（5s）", en: "Auto rotate (5s)" },
  "shared.quotaForecast.pinnedResumeRotation": { "zh-CN": "已钉住 · 恢复轮播", en: "Pinned · Resume" },
  "shared.quotaForecast.noRotatingItems": { "zh-CN": "无轮播项", en: "No rotating items" },
  "shared.quotaForecast.itemsLabel": { "zh-CN": "监控项与轮播勾选", en: "Monitored items" },
  "shared.quotaForecast.includeItemAria": {
    "zh-CN": "勾选「{name}」参与顶栏轮播",
    en: "Include “{name}” in top-bar rotation",
  },
  "shared.quotaForecast.pinBtn": { "zh-CN": "钉住", en: "Pin" },
  "shared.quotaForecast.unpinBtn": { "zh-CN": "取消钉住", en: "Unpin" },
  "shared.quotaForecast.pinItemAria": {
    "zh-CN": "将「{name}」钉在顶栏胶囊",
    en: "Pin “{name}” in the top-bar capsule",
  },
  "shared.quotaForecast.unpinItemAria": {
    "zh-CN": "取消钉住「{name}」并恢复自动轮播",
    en: "Unpin “{name}” and resume auto rotation",
  },
  "shared.quotaForecast.showCapsuleLabel": { "zh-CN": "显示顶栏额度胶囊", en: "Show top-bar capsule" },
  "shared.quotaForecast.showCapsuleShort": { "zh-CN": "顶栏胶囊", en: "Top-bar capsule" },
  "shared.quotaForecast.capsuleStateShown": { "zh-CN": "已显示", en: "Shown" },
  "shared.quotaForecast.capsuleStateHidden": { "zh-CN": "已隐藏", en: "Hidden" },
  "shared.quotaForecast.hideCapsuleHint": {
    "zh-CN": "隐藏后可随时在「用量」页顶部重新开启。",
    en: "You can turn it back on anytime at the top of the Usage page.",
  },

  "shared.quotaForecast.colPeriod": { "zh-CN": "周期水位", en: "Period Level" },
  "shared.quotaForecast.colRate": { "zh-CN": "线性速率", en: "Linear Rate" },
  "shared.quotaForecast.colEta": { "zh-CN": "预计用完", en: "Est. Depletion" },
  "shared.quotaForecast.colReset": { "zh-CN": "重置时间", en: "Resets" },
  "shared.quotaForecast.balanceLabel": { "zh-CN": "额度余额", en: "Balance" },

  "shared.quotaForecast.scopeHarness": { "zh-CN": "引擎", en: "Engine" },
  "shared.quotaForecast.scopeAccount": { "zh-CN": "账号", en: "Account" },
  "shared.quotaForecast.scopeGateway": { "zh-CN": "网关", en: "Gateway" },
  "shared.quotaForecast.bucket3p": { "zh-CN": "第三方", en: "3P" },

  "shared.quotaForecast.emptyBoard": {
    "zh-CN": "暂未采集到可用额度快照；发起对话或刷新额度后将自动按所选回看时长展示线性消耗速率与预计用完耗时。",
    en: "No quota observations captured yet. Start a turn or refresh quota to display linear burn rate and depletion estimates.",
  },
  "shared.quotaForecast.itemsCount": {
    "zh-CN": "共 {count} 项监控",
    en: { one: "{count} monitored item", other: "{count} monitored items" },
  },
};
