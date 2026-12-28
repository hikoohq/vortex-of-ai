import { i18n, type MessageBundle, type TranslationValues } from "../i18n.js";

export const CASCADING_MODEL_MESSAGES: MessageBundle = {
  "shared.cmodel.groupOther": { "zh-CN": "其他模型", en: "Other Models" },
  "shared.cmodel.groupsAria": { "zh-CN": "供应商列表", en: "Providers" },
  "shared.cmodel.modelsAria": { "zh-CN": "模型列表", en: "Models" },
  "shared.cmodel.effortsAria": { "zh-CN": "思考强度档位", en: "Reasoning effort levels" },
  "shared.cmodel.searchPlaceholder": { "zh-CN": "搜索模型或输入自定义 ID…", en: "Search models or enter custom ID…" },
  "shared.cmodel.searchAria": { "zh-CN": "搜索模型", en: "Search models" },
  "shared.cmodel.clearSearch": { "zh-CN": "清除搜索", en: "Clear search" },
  "shared.cmodel.noMatches": { "zh-CN": "未找到匹配的预设模型", en: "No matching preset models" },
  "shared.cmodel.useCustom": { "zh-CN": "使用自定义模型 ID：", en: "Use custom model ID: " },
  "shared.cmodel.customHint": { "zh-CN": "回车或点击直接应用自定义 ID", en: "Press Enter or click to apply custom ID" },
  "shared.cmodel.applyCustom": { "zh-CN": "应用", en: "Apply" },
  "shared.cmodel.clear": { "zh-CN": "清空", en: "Clear" },
  "shared.cmodel.toggle": { "zh-CN": "展开模型列表", en: "Toggle model list" },
  "shared.cmodel.defaultBadge": { "zh-CN": "默认", en: "Default" },
  "shared.cmodel.recommendedBadge": { "zh-CN": "推荐", en: "Recommended" },
  "shared.cmodel.probing": { "zh-CN": "正在探测模型候选…", en: "Probing model candidates…" },
  "shared.cmodel.empty": { "zh-CN": "暂无预设模型，可在上方直接输入自定义模型 ID", en: "No preset models; type a custom model ID above" },
  "shared.cmodel.effortPaneTitle": { "zh-CN": "思考强度", en: "Reasoning Effort" },
  "shared.cmodel.effortFollowDefault": { "zh-CN": "跟随默认", en: "Follow default" },
  "shared.cmodel.effortUnsupportedModel": { "zh-CN": "该模型不支持思考强度调节", en: "Reasoning effort not supported" },
  "shared.cmodel.effortUnsupportedHint": {
    "zh-CN": "点击模型直接选用，并自动清除思考强度覆写。",
    en: "Select the model directly; any prior effort override will be cleared.",
  },
  "shared.cmodel.selectModelDirect": { "zh-CN": "直接选用此模型", en: "Select this model" },
  "shared.cmodel.effortOutOfRangeShort": {
    "zh-CN": "当前档位「{value}」不受当前模型支持",
    en: "Current level \"{value}\" is not supported by this model",
  },
  "shared.cmodel.clearEffort": { "zh-CN": "清除档位", en: "Clear effort" },
  "shared.cmodel.hoverToPickEffort": { "zh-CN": "选择左侧模型以配置思考强度", en: "Highlight a model to pick reasoning effort" },
  "shared.cmodel.defaultEffortChip": { "zh-CN": "默认", en: "Default" },
  "shared.cmodel.unifiedModelEffortLabel": { "zh-CN": "模型与思考强度（可选）", en: "Model & Reasoning Effort (optional)" },
  "shared.cmodel.baseDefaultModelLabel": { "zh-CN": "基类默认模型（可选）", en: "Default Model (optional)" },
  "shared.cmodel.baseDefaultModelEffortLabel": { "zh-CN": "基类默认模型与思考强度（可选）", en: "Default Model & Effort (optional)" },
  "shared.cmodel.baseDefaultEffortLabel": { "zh-CN": "基类默认思考程度（可选）", en: "Default Reasoning Effort (optional)" },
  "shared.cmodel.baseNativeDefault": { "zh-CN": "留空跟随引擎原生默认", en: "Leave blank for engine native default" },
  "shared.cmodel.baseDefaultHint": {
    "zh-CN": "留空完全跟随引擎原生默认；显式设定后启动时强制传参，避免被外部配置劫持，未覆写的派生子身份（非网关）将自动继承。",
    en: "Leave blank to follow the engine's native default. When set, Hikoo passes it explicitly on launch and non-gateway derived identities inherit it when blank.",
  },
  "shared.cmodel.inheritBaseModel": { "zh-CN": "留空继承基类默认（{value}）", en: "Inherit base default ({value})" },
  "shared.cmodel.inheritSourceModel": { "zh-CN": "留空继承来源模型（{value}）", en: "Inherit source model ({value})" },
  "shared.cmodel.inheritBaseEffort": { "zh-CN": "留空继承基类默认（{value}）", en: "Inherit base default ({value})" },
  "shared.cmodel.inheritGatewayModel": { "zh-CN": "留空跟随网关默认（{value}）", en: "Follow gateway default ({value})" },
  "shared.cmodel.inheritGatewayAuto": { "zh-CN": "留空跟随网关默认模型", en: "Follow gateway default model" },
  "shared.cmodel.inheritGatewayCreate": {
    "zh-CN": "留空使用创建时的网关默认（{value}）",
    en: "Uses gateway default at creation ({value})",
  },
};

function interpolate(template: string, values?: TranslationValues): string {
  if (!values) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, name)) return match;
    return String(values[name] ?? "");
  });
}

export function cmodelTr(key: string, fallback: string, values?: TranslationValues): string {
  const locale = i18n.get();
  const baseLang = locale.split("-")[0] ?? locale;
  const entry = CASCADING_MODEL_MESSAGES[key];
  const raw = entry?.[locale] ?? entry?.[baseLang] ?? entry?.["zh-CN"] ?? fallback;
  const template = typeof raw === "string" ? raw : (raw?.other ?? fallback);
  return interpolate(template, values);
}
