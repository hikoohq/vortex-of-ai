import { i18n, type MessageBundle, type TranslationValues } from "../i18n.js";

export const CASCADING_MODEL_MESSAGES: MessageBundle = {
  "shared.cmodel.groupOther": { "zh-CN": "其他模型", en: "Other Models" },
  "shared.cmodel.groupsAria": { "zh-CN": "供应商与模型家族", en: "Providers & model families" },
  "shared.cmodel.modelsAria": { "zh-CN": "模型列表", en: "Models" },
  "shared.cmodel.searchResults": { "zh-CN": "匹配结果（{count}）", en: "Matches ({count})" },
  "shared.cmodel.noMatches": { "zh-CN": "未找到匹配的预设模型", en: "No matching preset models" },
  "shared.cmodel.useCustom": { "zh-CN": "使用自定义模型 ID：", en: "Use custom model ID:" },
  "shared.cmodel.customHint": { "zh-CN": "回车直接应用自定义 ID", en: "Press Enter to apply custom ID" },
  "shared.cmodel.clear": { "zh-CN": "清空", en: "Clear" },
  "shared.cmodel.toggle": { "zh-CN": "展开模型列表", en: "Toggle model list" },
  "shared.cmodel.defaultBadge": { "zh-CN": "默认", en: "Default" },
  "shared.cmodel.recommendedBadge": { "zh-CN": "推荐", en: "Recommended" },
  "shared.cmodel.probing": { "zh-CN": "正在探测模型候选…", en: "Probing model candidates…" },
  "shared.cmodel.empty": { "zh-CN": "暂无预设模型，可直接手动输入模型 ID", en: "No preset models; type a custom model ID directly" },
  "shared.cmodel.baseDefaultModelLabel": { "zh-CN": "基类默认模型（可选）", en: "Default Model (optional)" },
  "shared.cmodel.baseDefaultEffortLabel": { "zh-CN": "基类默认思考程度（可选）", en: "Default Reasoning Effort (optional)" },
  "shared.cmodel.baseNativeDefault": { "zh-CN": "留空跟随引擎原生默认", en: "Leave blank for engine native default" },
  "shared.cmodel.baseDefaultHint": {
    "zh-CN": "留空完全跟随引擎原生默认；显式设定后启动时强制传参，避免被外部配置劫持，未覆写的派生子身份（非网关）将自动继承。",
    en: "Leave blank to follow the engine's native default. When set, Hikoo passes it explicitly on launch and non-gateway derived identities inherit it when blank.",
  },
  "shared.cmodel.inheritBaseModel": { "zh-CN": "留空继承基类默认（{value}）", en: "Inherit base default ({value})" },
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
