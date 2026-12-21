import type { PluginInventoryItem } from "./installer.js";
import type { ReleaseSignature } from "./installer-verify.js";

type PluginMeta = Pick<PluginInventoryItem, "name" | "description">;

const bundledPluginMeta: Record<string, PluginMeta> = {
  "hikoo.channel-dingtalk": { name: "钉钉 · DingTalk 渠道", description: "钉钉机器人消息" },
  "hikoo.channel-discord": { name: "Discord 渠道", description: "私聊与服务器消息" },
  "hikoo.channel-lark": { name: "飞书 / Lark 渠道", description: "飞书机器人消息" },
  "hikoo.channel-line": { name: "LINE 渠道", description: "LINE 机器人消息" },
  "hikoo.channel-slack": { name: "Slack 渠道", description: "Slack 工作区消息" },
  "hikoo.channel-telegram": { name: "Telegram 渠道", description: "机器人私聊与群聊" },
  "hikoo.channel-wechat": { name: "微信 · WeChat 渠道", description: "个人微信机器人消息" },
  "hikoo.channel-wecom": { name: "企业微信 · WeCom 渠道", description: "企业微信机器人消息" },
  "hikoo.channel-whatsapp": { name: "WhatsApp 渠道（非官方）", description: "非官方网页版消息" },
  "vortex.adapter.aider": { name: "Aider Adapter", description: "接入 Aider CLI。" },
  "vortex.adapter.amp-cli": { name: "Amp CLI Adapter", description: "接入 Sourcegraph Amp CLI。" },
  "vortex.adapter.antigravity": { name: "Antigravity Desktop Adapter", description: "接入 Antigravity 桌面端。" },
  "vortex.adapter.antigravity-cli": { name: "Antigravity CLI Adapter", description: "接入 Antigravity CLI。" },
  "vortex.adapter.auggie-cli": { name: "Auggie CLI Adapter", description: "接入 Augment Code CLI。" },
  "vortex.adapter.claude-code": { name: "Claude Code Adapter", description: "接入 Claude Code 和 Claude 桌面端。" },
  "vortex.adapter.cline-cli": { name: "Cline CLI Adapter", description: "接入 Cline CLI。" },
  "vortex.adapter.codebuddy": { name: "CodeBuddy Code Adapter", description: "接入腾讯 CodeBuddy Code CLI。" },
  "vortex.adapter.codebuddy-cn": { name: "CodeBuddy Code CN Adapter", description: "接入 CodeBuddy Code CLI 中国版。" },
  "vortex.adapter.codex": { name: "Codex CLI Adapter", description: "接入 OpenAI Codex CLI。" },
  "vortex.adapter.copilot-cli": { name: "GitHub Copilot CLI Adapter", description: "接入 GitHub Copilot CLI。" },
  "vortex.adapter.cursor-cli": { name: "Cursor CLI Adapter", description: "接入 Cursor Agent CLI。" },
  "vortex.adapter.cursor-desktop": { name: "Cursor Desktop Adapter", description: "接入 Cursor 桌面端。" },
  "vortex.adapter.droid-cli": { name: "Factory Droid CLI Adapter", description: "接入 Factory Droid CLI。" },
  "vortex.adapter.dsh": { name: "DeepSeek Harness (dsh) Adapter", description: "接入 DeepSeek Harness CLI。" },
  "vortex.adapter.gemini-cli": { name: "Gemini CLI Adapter", description: "接入 Google Gemini CLI。" },
  "vortex.adapter.goose-cli": { name: "Goose CLI Adapter", description: "接入 Block Goose CLI。" },
  "vortex.adapter.grok-cli": { name: "Grok Build (CLI) Adapter", description: "接入 xAI Grok Build CLI。" },
  "vortex.adapter.kimi": { name: "Kimi Adapter", description: "接入 Kimi Code CLI 和 Kimi 桌面端。" },
  "vortex.adapter.kiro-cli": { name: "Kiro CLI Adapter", description: "接入 AWS Kiro CLI。" },
  "vortex.adapter.kiro-desktop": { name: "Kiro Desktop Adapter", description: "接入 AWS Kiro 桌面端。" },
  "vortex.adapter.minimax-code": { name: "MiniMax Code Adapter", description: "接入 MiniMax Code CLI。" },
  "vortex.adapter.opencode": { name: "OpenCode CLI Adapter", description: "接入 OpenCode CLI。" },
  "vortex.adapter.openhands-cli": { name: "OpenHands CLI Adapter", description: "接入 OpenHands CLI。" },
  "vortex.adapter.pi-cli": { name: "Pi Coding Agent Adapter", description: "接入 Pi Coding Agent。" },
  "vortex.adapter.qoder": { name: "Qoder CLI Adapter", description: "接入 Qoder CLI。" },
  "vortex.adapter.qoder-cn": { name: "Qoder CLI CN Adapter", description: "接入 Qoder CLI 中国版。" },
  "vortex.adapter.qwen-code": { name: "Qwen Code Adapter", description: "接入通义千问 Qwen Code CLI。" },
  "vortex.adapter.trae": { name: "Trae CLI Adapter", description: "接入 TRAE CLI。" },
  "vortex.adapter.trae-cn": { name: "Trae CN Adapter", description: "接入 TRAE CLI 中国版。" },
  "vortex.adapter.traework": { name: "TRAE Desktop Adapter", description: "接入 TRAE 桌面端。" },
  "vortex.adapter.traework-cn": { name: "TRAE CN Desktop Adapter", description: "接入 TRAE 桌面端中国版。" },
  "vortex.adapter.vibe-cli": { name: "Mistral Vibe CLI Adapter", description: "接入 Mistral Vibe CLI。" },
  "vortex.adapter.windsurf-desktop": { name: "Windsurf Desktop Adapter", description: "接入 Windsurf 桌面端。" },
  "vortex.adapter.workbuddy": { name: "WorkBuddy Desktop Adapter", description: "接入腾讯 WorkBuddy 桌面端。" },
  "vortex.adapter.workbuddy-ai": { name: "WorkBuddy AI Desktop Adapter", description: "接入 WorkBuddy AI 桌面端。" },
  "vortex.adapter.zcode": { name: "ZCode Adapter", description: "接入 ZCode CLI 和 ZCode 桌面端。" },
  "vortex.adapter.zed-desktop": { name: "Zed Desktop Adapter", description: "接入 Zed 编辑器。" },
};

/** Channels connect to third-party services and install on request. */
export const onRequestOnly = (id: string) => id.startsWith("hikoo.channel-");

export function bundledPluginDisplay(id: string): PluginMeta | undefined {
  return Object.hasOwn(bundledPluginMeta, id) ? bundledPluginMeta[id] : undefined;
}

export function availableBundledPlugin({ pluginId: id, version, target }: ReleaseSignature): PluginInventoryItem {
  return {
    id, ...(bundledPluginDisplay(id) ?? { name: id }), source: "available", publisher: "official",
    activeVersion: version, activeTarget: target, signatureStatus: "bundled",
    enabled: false, state: "available", versions: [],
  };
}
