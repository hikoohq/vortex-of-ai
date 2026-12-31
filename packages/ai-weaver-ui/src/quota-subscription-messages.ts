import type { MessageBundle } from "./i18n.js";

export const QUOTA_SUBSCRIPTION_MESSAGES: MessageBundle = {
  "shared.quotaSub.daysLeft": {
    "zh-CN": "剩余 {days} 天到期",
    en: { one: "Expires in {days} day", other: "Expires in {days} days" },
  },
  "shared.quotaSub.daysLeftCompact": {
    "zh-CN": "剩 {days} 天",
    en: "{days}d left",
  },
  "shared.quotaSub.today": {
    "zh-CN": "今天到期",
    en: "Expires today",
  },
  "shared.quotaSub.expiredDays": {
    "zh-CN": "已过期 {days} 天",
    en: { one: "Expired {days} day ago", other: "Expired {days} days ago" },
  },
  "shared.quotaSub.expiredCompact": {
    "zh-CN": "过期 {days} 天",
    en: "Expired {days}d",
  },
  "shared.quotaSub.capsuleToday": {
    "zh-CN": "今天到期",
    en: "Due today",
  },
  "shared.quotaSub.capsuleSoon": {
    "zh-CN": "{days}天后到期",
    en: "Due in {days}d",
  },
  "shared.quotaSub.capsuleExpired": {
    "zh-CN": "已过期{days}天",
    en: "Expired {days}d",
  },
  "shared.quotaSub.hoursLeft": {
    "zh-CN": "剩余 {hours} 小时到期",
    en: { one: "Expires in {hours} hour", other: "Expires in {hours} hours" },
  },
  "shared.quotaSub.hoursLeftCompact": {
    "zh-CN": "剩 {hours} 小时",
    en: "{hours}h left",
  },
  "shared.quotaSub.capsuleHoursSoon": {
    "zh-CN": "{hours}小时后到期",
    en: "Due in {hours}h",
  },
  "shared.quotaSub.minutesLeft": {
    "zh-CN": "剩余 {minutes} 分钟到期",
    en: { one: "Expires in {minutes} minute", other: "Expires in {minutes} minutes" },
  },
  "shared.quotaSub.minutesLeftCompact": {
    "zh-CN": "剩 {minutes} 分钟",
    en: "{minutes}m left",
  },
  "shared.quotaSub.capsuleMinutesSoon": {
    "zh-CN": "{minutes}分钟后到期",
    en: "Due in {minutes}m",
  },
  "shared.quotaSub.dueSoon": {
    "zh-CN": "即将到期",
    en: "Expires soon",
  },
  "shared.quotaSub.expiredJustNow": {
    "zh-CN": "刚刚过期",
    en: "Just expired",
  },
  "shared.quotaSub.expiredHours": {
    "zh-CN": "已过期 {hours} 小时",
    en: { one: "Expired {hours} hour ago", other: "Expired {hours} hours ago" },
  },
  "shared.quotaSub.expiredHoursCompact": {
    "zh-CN": "过期 {hours} 小时",
    en: "Expired {hours}h",
  },
  "shared.quotaSub.capsuleExpiredHours": {
    "zh-CN": "已过期{hours}小时",
    en: "Expired {hours}h",
  },
  "shared.quotaSub.expiredMinutes": {
    "zh-CN": "已过期 {minutes} 分钟",
    en: { one: "Expired {minutes} minute ago", other: "Expired {minutes} minutes ago" },
  },
  "shared.quotaSub.expiredMinutesCompact": {
    "zh-CN": "过期 {minutes} 分钟",
    en: "Expired {minutes}m",
  },
  "shared.quotaSub.capsuleExpiredMinutes": {
    "zh-CN": "已过期{minutes}分钟",
    en: "Expired {minutes}m",
  },
  "shared.quotaSub.setEntry": {
    "zh-CN": "设置到期日",
    en: "Set expiry",
  },
  "shared.quotaSub.setEntryAria": {
    "zh-CN": "设置「{name}」订阅到期日",
    en: "Set subscription expiry for {name}",
  },
  "shared.quotaSub.setEntryAriaGeneric": {
    "zh-CN": "设置订阅到期日",
    en: "Set subscription expiry",
  },
  "shared.quotaSub.editAria": {
    "zh-CN": "编辑「{name}」订阅到期日：{status}（{date}）",
    en: "Edit subscription expiry for {name}: {status} ({date})",
  },
  "shared.quotaSub.editAriaGeneric": {
    "zh-CN": "编辑订阅到期日：{status}（{date}）",
    en: "Edit subscription expiry: {status} ({date})",
  },
  "shared.quotaSub.popoverTitle": {
    "zh-CN": "订阅到期设置",
    en: "Subscription Expiry",
  },
  "shared.quotaSub.popoverAria": {
    "zh-CN": "订阅到期设置浮层",
    en: "Subscription expiry editor",
  },
  "shared.quotaSub.sourceAuto": {
    "zh-CN": "自动读取",
    en: "Auto",
  },
  "shared.quotaSub.sourceManual": {
    "zh-CN": "手动设置",
    en: "Manual",
  },
  "shared.quotaSub.monthlyBadge": {
    "zh-CN": "按月续期",
    en: "Monthly",
  },
  "shared.quotaSub.autoDetectedHint": {
    "zh-CN": "自动探测到期日：{date}",
    en: "Auto-detected expiry: {date}",
  },
  "shared.quotaSub.autoDetectedHintPrecise": {
    "zh-CN": "自动探测到期时间：{date}",
    en: "Auto-detected expiry: {date}",
  },
  "shared.quotaSub.nextCycleHint": {
    "zh-CN": "当前周期到期：{date}",
    en: "Current cycle ends: {date}",
  },
  "shared.quotaSub.dateLabel": {
    "zh-CN": "到期日期",
    en: "Expiry date",
  },
  "shared.quotaSub.monthlyLabel": {
    "zh-CN": "每月自动续期",
    en: "Auto-renew monthly",
  },
  "shared.quotaSub.monthlyHint": {
    "zh-CN": "当前周期过后自动顺延至下月同日（月末自动对齐当月最后一天）。",
    en: "Advances to the same day next month after expiry (clamped to month-end).",
  },
  "shared.quotaSub.save": {
    "zh-CN": "保存",
    en: "Save",
  },
  "shared.quotaSub.saving": {
    "zh-CN": "保存中…",
    en: "Saving…",
  },
  "shared.quotaSub.cancel": {
    "zh-CN": "取消",
    en: "Cancel",
  },
  "shared.quotaSub.clear": {
    "zh-CN": "清除",
    en: "Clear",
  },
  "shared.quotaSub.restoreAuto": {
    "zh-CN": "恢复自动",
    en: "Restore auto",
  },
  "shared.quotaSub.invalidDate": {
    "zh-CN": "请选择有效的到期日期。",
    en: "Please choose a valid expiry date.",
  },
  "shared.quotaSub.savedToast": {
    "zh-CN": "已更新订阅到期日。",
    en: "Subscription expiry updated.",
  },
  "shared.quotaSub.clearedToast": {
    "zh-CN": "已清除手动到期日。",
    en: "Manual subscription expiry cleared.",
  },
  "shared.quotaSub.restoredAutoToast": {
    "zh-CN": "已恢复自动探测的到期日。",
    en: "Restored auto-detected expiry date.",
  },
  "shared.quotaSub.sectionTitle": {
    "zh-CN": "订阅到期",
    en: "Subscription Expiry",
  },
  "shared.quotaSub.unobservedHint": {
    "zh-CN": "暂无额度采样，已跟踪订阅到期。",
    en: "No quota readings yet; tracking subscription expiry.",
  },
  "shared.quotaSub.alertTitle": {
    "zh-CN": "订阅临期提醒",
    en: "Subscription Alerts",
  },
  "shared.quotaSub.alertAria": {
    "zh-CN": "订阅临期提醒：{summary} · 点击查看并定位主体",
    en: "Subscription alerts: {summary} · Click to view and locate",
  },
  "shared.quotaSub.alertPopoverAria": {
    "zh-CN": "临期与已过期订阅列表",
    en: "Expiring and expired subscriptions",
  },
  "shared.quotaSub.alertClickHint": {
    "zh-CN": "点击定位主体",
    en: "Click to locate",
  },
  "shared.quotaSub.locateAction": {
    "zh-CN": "定位 →",
    en: "Locate →",
  },
  "shared.quotaSub.openUsageLink": {
    "zh-CN": "在用量页查看全部 →",
    en: "View all in Usage →",
  },
  "shared.quotaSub.otherTrackedTitle": {
    "zh-CN": "其他已跟踪订阅",
    en: "Other tracked subscriptions",
  },
  "shared.quotaSub.tooltipDetail": {
    "zh-CN": "到期日：{date} · {source}",
    en: "Expires {date} · {source}",
  },
  "shared.quotaSub.tooltipDetailPrecise": {
    "zh-CN": "到期时间：{date} · {source}",
    en: "Expires {date} · {source}",
  },
  "shared.quotaSub.tooltipDetailMonthly": {
    "zh-CN": "到期日：{date} · {source} · 按月续期",
    en: "Expires {date} · {source} · Monthly",
  },
};
