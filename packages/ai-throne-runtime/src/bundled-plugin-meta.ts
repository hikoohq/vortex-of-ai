import type { PluginInventoryItem } from "./installer.js";
import type { ReleaseSignature } from "./installer-verify.js";

type PluginMeta = Pick<PluginInventoryItem, "name" | "description">;

const bundledPluginMeta: Record<string, readonly [name: string, description: string, englishDescription: string, englishName?: string]> = {
  "hikoo.channel-dingtalk": ["钉钉 · DingTalk 渠道", "钉钉机器人消息", "DingTalk bot messages", "DingTalk Channel"],
  "hikoo.channel-discord": ["Discord 渠道", "私聊与服务器消息", "Direct and server messages", "Discord Channel"],
  "hikoo.channel-lark": ["飞书 / Lark 渠道", "飞书机器人消息", "Lark bot messages", "Lark Channel"],
  "hikoo.channel-line": ["LINE 渠道", "LINE 机器人消息", "LINE bot messages", "LINE Channel"],
  "hikoo.channel-slack": ["Slack 渠道", "Slack 工作区消息", "Slack workspace messages", "Slack Channel"],
  "hikoo.channel-telegram": ["Telegram 渠道", "机器人私聊与群聊", "Direct and group messages", "Telegram Channel"],
  "hikoo.channel-wechat": ["微信 · WeChat 渠道", "个人微信机器人消息", "Personal WeChat bot messages", "WeChat Channel"],
  "hikoo.channel-wecom": ["企业微信 · WeCom 渠道", "企业微信机器人消息", "WeCom bot messages", "WeCom Channel"],
  "hikoo.channel-whatsapp": ["WhatsApp 渠道（非官方）", "非官方网页版消息", "Unofficial WhatsApp Web messaging", "WhatsApp Channel (Unofficial)"],
  "vortex.adapter.aider": ["Aider Adapter", "接入 Aider CLI。", "Connects to Aider CLI"],
  "vortex.adapter.amp-cli": ["Amp CLI Adapter", "接入 Sourcegraph Amp CLI。", "Connects to Sourcegraph Amp CLI"],
  "vortex.adapter.antigravity": ["Antigravity Desktop Adapter", "接入 Antigravity 桌面端。", "Connects to Antigravity Desktop"],
  "vortex.adapter.antigravity-cli": ["Antigravity CLI Adapter", "接入 Antigravity CLI。", "Connects to Antigravity CLI"],
  "vortex.adapter.auggie-cli": ["Auggie CLI Adapter", "接入 Augment Code CLI。", "Connects to Augment Code CLI"],
  "vortex.adapter.claude-code": ["Claude Code Adapter", "接入 Claude Code 和 Claude 桌面端。", "Connects to Claude Code and Claude Desktop"],
  "vortex.adapter.cline-cli": ["Cline CLI Adapter", "接入 Cline CLI。", "Connects to Cline CLI"],
  "vortex.adapter.codebuddy": ["CodeBuddy Code Adapter", "接入腾讯 CodeBuddy Code CLI。", "Connects to Tencent CodeBuddy Code CLI"],
  "vortex.adapter.codebuddy-cn": ["CodeBuddy Code CN Adapter", "接入 CodeBuddy Code CLI 中国版。", "Connects to CodeBuddy Code CLI for China"],
  "vortex.adapter.codex": ["Codex CLI Adapter", "接入 OpenAI Codex CLI。", "Connects to OpenAI Codex CLI"],
  "vortex.adapter.copilot-cli": ["GitHub Copilot CLI Adapter", "接入 GitHub Copilot CLI。", "Connects to GitHub Copilot CLI"],
  "vortex.adapter.cursor-cli": ["Cursor CLI Adapter", "接入 Cursor Agent CLI。", "Connects to Cursor Agent CLI"],
  "vortex.adapter.cursor-desktop": ["Cursor Desktop Adapter", "接入 Cursor 桌面端。", "Connects to Cursor Desktop"],
  "vortex.adapter.droid-cli": ["Factory Droid CLI Adapter", "接入 Factory Droid CLI。", "Connects to Factory Droid CLI"],
  "vortex.adapter.dsh": ["DeepSeek Harness (dsh) Adapter", "接入 DeepSeek Harness CLI。", "Connects to DeepSeek Harness CLI"],
  "vortex.adapter.gemini-cli": ["Gemini CLI Adapter", "接入 Google Gemini CLI。", "Connects to Google Gemini CLI"],
  "vortex.adapter.goose-cli": ["Goose CLI Adapter", "接入 Block Goose CLI。", "Connects to Block Goose CLI"],
  "vortex.adapter.grok-cli": ["Grok Build (CLI) Adapter", "接入 xAI Grok Build CLI。", "Connects to xAI Grok Build CLI"],
  "vortex.adapter.kimi": ["Kimi Adapter", "接入 Kimi Code CLI 和 Kimi 桌面端。", "Connects to Kimi Code CLI and Kimi Desktop"],
  "vortex.adapter.kiro-cli": ["Kiro CLI Adapter", "接入 AWS Kiro CLI。", "Connects to AWS Kiro CLI"],
  "vortex.adapter.kiro-desktop": ["Kiro Desktop Adapter", "接入 AWS Kiro 桌面端。", "Connects to AWS Kiro Desktop"],
  "vortex.adapter.minimax-code": ["MiniMax Code Adapter", "接入 MiniMax Code CLI。", "Connects to MiniMax Code CLI"],
  "vortex.adapter.opencode": ["OpenCode CLI Adapter", "接入 OpenCode CLI。", "Connects to OpenCode CLI"],
  "vortex.adapter.openhands-cli": ["OpenHands CLI Adapter", "接入 OpenHands CLI。", "Connects to OpenHands CLI"],
  "vortex.adapter.pi-cli": ["Pi Coding Agent Adapter", "接入 Pi Coding Agent。", "Connects to Pi Coding Agent"],
  "vortex.adapter.qoder": ["Qoder CLI Adapter", "接入 Qoder CLI。", "Connects to Qoder CLI"],
  "vortex.adapter.qoder-cn": ["Qoder CLI CN Adapter", "接入 Qoder CLI 中国版。", "Connects to Qoder CLI for China"],
  "vortex.adapter.qwen-code": ["Qwen Code Adapter", "接入通义千问 Qwen Code CLI。", "Connects to Qwen Code CLI"],
  "vortex.adapter.trae": ["Trae CLI Adapter", "接入 TRAE CLI。", "Connects to TRAE CLI"],
  "vortex.adapter.trae-cn": ["Trae CN Adapter", "接入 TRAE CLI 中国版。", "Connects to TRAE CLI for China"],
  "vortex.adapter.traework": ["TRAE Desktop Adapter", "接入 TRAE 桌面端。", "Connects to TRAE Desktop"],
  "vortex.adapter.traework-cn": ["TRAE CN Desktop Adapter", "接入 TRAE 桌面端中国版。", "Connects to TRAE Desktop for China"],
  "vortex.adapter.vibe-cli": ["Mistral Vibe CLI Adapter", "接入 Mistral Vibe CLI。", "Connects to Mistral Vibe CLI"],
  "vortex.adapter.windsurf-desktop": ["Windsurf Desktop Adapter", "接入 Windsurf 桌面端。", "Connects to Windsurf Desktop"],
  "vortex.adapter.workbuddy": ["WorkBuddy Desktop Adapter", "接入腾讯 WorkBuddy 桌面端。", "Connects to Tencent WorkBuddy Desktop"],
  "vortex.adapter.workbuddy-ai": ["WorkBuddy AI Desktop Adapter", "接入 WorkBuddy AI 桌面端。", "Connects to WorkBuddy AI Desktop"],
  "vortex.adapter.zcode": ["ZCode Adapter", "接入 ZCode CLI 和 ZCode 桌面端。", "Connects to ZCode CLI and Desktop"],
  "vortex.adapter.zed-desktop": ["Zed Desktop Adapter", "接入 Zed 编辑器。", "Connects to the Zed editor"],
};

export const onRequestOnly = (id: string) =>
  id.startsWith("hikoo.channel-") && id !== "hikoo.channel-wechat" && id !== "hikoo.channel-lark";

export function bundledPluginDisplay(id: string, locale?: string): PluginMeta | undefined {
  if (!Object.hasOwn(bundledPluginMeta, id)) return;
  const [name, description, englishDescription, englishName = name] = bundledPluginMeta[id];
  return locale?.trim().toLowerCase().startsWith("en") ? { name: englishName, description: englishDescription } : { name, description };
}

export function availableBundledPlugin({ pluginId: id, version, target }: ReleaseSignature, locale?: string): PluginInventoryItem {
  return {
    id, ...(bundledPluginDisplay(id, locale) ?? { name: id }), source: "available", publisher: "official",
    ...(id.startsWith("vortex.adapter.") && { kind: "harness-adapter" as const }),
    activeVersion: version, activeTarget: target, signatureStatus: "bundled",
    enabled: false, state: "available", versions: [],
  };
}
