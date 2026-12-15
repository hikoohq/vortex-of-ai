import type { StatusTone } from "../../src/react/index.js";

/** [中文, English] */
export type Pair = readonly [string, string];

export interface SampleItem {
  id: string;
  name: string;
  kind: string;
  source: string;
  status: StatusTone;
  tags: string[];
  summary: Pair;
  /** [zh label, en label, value] */
  metrics: Array<readonly [string, string, string]>;
  updated: string;
  enabled: boolean;
  isDefault?: boolean;
  installed?: boolean;
  /** Address / path copied by 复制. */
  address: string;
}

export const STATUS_LABELS: Record<StatusTone, Pair> = {
  ok: ["在线", "Online"],
  info: ["待配置", "Setup needed"],
  working: ["运行中", "Running"],
  waiting: ["待确认", "Pending"],
  error: ["异常", "Issue"],
  idle: ["停用", "Disabled"],
};

export interface SampleDataset {
  id: string;
  tab: Pair;
  listTitle: Pair;
  kindLabel: Pair;
  sourceLabel: Pair;
  kinds: Record<string, Pair>;
  sources: Record<string, Pair>;
  market?: boolean;
  defaultView?: "split" | "list";
  items: SampleItem[];
}

export type Row = [
  id: string, name: string, kind: string, source: string, status: StatusTone, tags: string,
  zh: string, en: string, metrics: string, updated: string, flags?: string, address?: string,
];

const METRIC_LABELS: Record<string, Pair> = {
  repo: ["仓库", "Repos"], mem: ["成员", "Members"], tool: ["工具数", "Tools"],
  ver: ["版本", "Version"], call: ["调用", "Calls"], sess: ["会话", "Sessions"],
  dl: ["安装量", "Installs"], key: ["密钥", "Keys"], lat: ["延迟", "Latency"],
  ok: ["成功率", "Success"], star: ["评分", "Rating"], use: ["今日用量", "Today"],
};

export function rowsFor(prefix: string, list: Row[]): SampleItem[] {
  return list.map(([id, name, kind, source, status, tags, zh, en, metrics, updated, flags = "", address]) => ({
    id: `${prefix}-${id}`,
    name,
    kind,
    source,
    status,
    tags: tags ? tags.split(",") : [],
    summary: [zh, en],
    metrics: metrics.split(";").filter(Boolean).map((entry) => {
      const [key, value] = entry.split("=");
      const label = METRIC_LABELS[key] ?? [key, key];
      return [label[0], label[1], value] as const;
    }),
    updated,
    enabled: status !== "idle",
    isDefault: flags.includes("default"),
    installed: flags.includes("installed"),
    address: address ?? `${prefix}://${id}`,
  }));
}

export const DATASETS: SampleDataset[] = [
  {
    id: "gateway",
    tab: ["网关", "Gateways"],
    listTitle: ["网关线路", "Gateway routes"],
    kindLabel: ["类型", "Type"],
    sourceLabel: ["协议", "Protocol"],
    kinds: { relay: ["中转", "Relay"], direct: ["直连", "Direct"], mirror: ["镜像", "Mirror"] },
    sources: { openai: ["OpenAI 兼容", "OpenAI-compatible"], anthropic: ["Anthropic", "Anthropic"], gemini: ["Gemini", "Gemini"] },
    items: rowsFor("gw", [
      ["1", "主线中转", "relay", "openai", "ok", "生产,低延迟,华东", "上海机房主中转，承接日常全部对话流量，自动熔断切换备用线。", "Primary Shanghai relay carrying day-to-day chat traffic with automatic failover.", "lat=38ms;use=12.4k;ok=99.8%", "2026-11-28T09:12", "default", "https://sh.relay.hikoohq.com/v1"],
      ["2", "Claude 直连", "direct", "anthropic", "ok", "生产,长上下文", "直连官方端点，适合长上下文与工具调用密集的会话。", "Direct to the official endpoint for long-context, tool-heavy sessions.", "lat=212ms;use=3.1k;ok=99.2%", "2026-11-27T18:40", "", "https://api.anthropic.com"],
      ["3", "Gemini 备用", "direct", "gemini", "waiting", "备用,多模态", "多模态请求的备用通道，等待配额确认后启用。", "Fallback lane for multimodal requests, waiting on quota confirmation.", "lat=164ms;use=420;ok=97.5%", "2026-11-26T11:03", "", "https://generativelanguage.googleapis.com"],
      ["4", "华南镜像", "mirror", "openai", "ok", "镜像,华南", "广州镜像节点，夜间批处理任务优先走这条线。", "Guangzhou mirror; nightly batch jobs prefer this route.", "lat=46ms;use=8.9k;ok=99.6%", "2026-11-28T02:20", "", "https://gz.mirror.hikoohq.com/v1"],
      ["5", "海外中转 A", "relay", "openai", "error", "海外,排查中", "最近 15 分钟握手失败率升高，已自动降级。", "Handshake failures rose over the last 15 minutes; auto-degraded.", "lat=—;use=1.2k;ok=71.3%", "2026-11-28T10:01", "", "https://sg.relay.hikoohq.com/v1"],
      ["6", "测试沙箱", "direct", "openai", "idle", "测试", "开发联调用的沙箱线路，默认停用避免误计费。", "Sandbox route for integration tests; disabled by default to avoid charges.", "lat=—;use=0;ok=—", "2026-11-20T16:45", "", "https://sandbox.hikoohq.com/v1"],
      ["7", "长文本专线", "relay", "anthropic", "ok", "长上下文,生产", "为 200k 以上上下文优化的中转，带分片重试。", "Relay tuned for 200k+ contexts with chunked retries.", "lat=96ms;use=2.7k;ok=99.1%", "2026-11-25T08:30", "", "https://long.relay.hikoohq.com"],
      ["8", "边缘缓存", "mirror", "gemini", "working", "缓存,实验", "边缘节点缓存热门提示词，正在预热中。", "Edge nodes caching hot prompts; warming up now.", "lat=22ms;use=640;ok=98.9%", "2026-11-28T07:55", "", "https://edge.hikoohq.com"],
      ["9", "合规专线", "direct", "anthropic", "ok", "合规,审计", "开启全量审计日志的专线，供企业身份使用。", "Dedicated route with full audit logs for enterprise identities.", "lat=188ms;use=980;ok=99.9%", "2026-11-24T13:10", "", "https://audit.hikoohq.com"],
      ["10", "北美中转 B", "relay", "openai", "waiting", "海外,备用", "新开通线路，等待首轮健康检查结果。", "Newly provisioned; waiting on the first health check.", "lat=—;use=0;ok=—", "2026-11-28T10:20", "", "https://us.relay.hikoohq.com/v1"],
      ["11", "青石镜像", "mirror", "openai", "ok", "镜像,备用", "用于夜间批处理的备用镜像线路。", "Backup mirror for nightly batch jobs.", "lat=54ms;use=4.6k;ok=99.4%", "2026-11-27T16:35", "", "https://qingshi.example.test/v1"],
    ]),
  },
  {
    id: "identity",
    tab: ["身份", "Identities"],
    listTitle: ["身份", "Identities"],
    kindLabel: ["归属", "Owner"],
    sourceLabel: ["Harness", "Harness"],
    kinds: { personal: ["个人", "Personal"], team: ["团队", "Team"], bot: ["机器人", "Bot"] },
    sources: { claude: ["Claude Code", "Claude Code"], codex: ["Codex", "Codex"], opencode: ["OpenCode", "OpenCode"] },
    items: rowsFor("id", [
      ["1", "小满 · 主身份", "personal", "claude", "ok", "默认,全权限", "日常开发主身份，绑定主线中转与个人仓库。", "Main daily identity bound to the primary route and personal repos.", "repo=12;sess=48;key=2", "2026-11-28T09:40", "default"],
      ["2", "评审小助手", "bot", "codex", "ok", "评审,只读", "只读权限的代码评审机器人，按 PR 自动唤起。", "Read-only review bot, woken up per pull request.", "repo=6;sess=131;key=1", "2026-11-28T08:02"],
      ["3", "文档组", "team", "claude", "ok", "团队,文档", "文档协作团队共享身份，限定在 documents 仓。", "Shared identity for the docs team, scoped to the documents repo.", "mem=5;repo=1;sess=22", "2026-11-27T15:22"],
      ["4", "夜间批处理", "bot", "opencode", "working", "批处理,定时", "定时跑批的机器人身份，凌晨两点开始工作。", "Scheduled batch identity that starts work at 2 a.m.", "repo=3;sess=9;key=1", "2026-11-28T02:00"],
      ["5", "外包协作", "team", "codex", "waiting", "受限,待审批", "外部协作者身份，等待负责人审批权限范围。", "External collaborator identity, waiting for scope approval.", "mem=2;repo=0;sess=0", "2026-11-26T10:11"],
      ["6", "旧版迁移", "personal", "opencode", "idle", "归档", "1.0 迁移遗留身份，已停用保留记录。", "Legacy identity from the 1.0 migration, kept disabled for records.", "repo=4;sess=0;key=0", "2026-11-12T09:00"],
      ["7", "安全扫描", "bot", "claude", "error", "安全,告警", "密钥即将过期，扫描任务暂停。", "Its key is about to expire; scans are paused.", "repo=18;sess=3;key=1", "2026-11-28T06:45"],
      ["8", "设计评审", "team", "claude", "ok", "团队,设计", "设计与前端联合评审使用，带截图工具权限。", "Joint design and frontend reviews, with screenshot tools.", "mem=4;repo=2;sess=15", "2026-11-25T17:30"],
      ["9", "实验沙盒", "personal", "codex", "ok", "实验", "试验新模型与新提示词的隔离身份。", "Isolated identity for trying new models and prompts.", "repo=1;sess=36;key=1", "2026-11-27T21:05"],
      ["10", "白露 · 编校", "personal", "codex", "ok", "文档,编校", "日常处理样稿校对与术语整理。", "Reviews drafts and maintains the terminology list.", "repo=3;sess=22;key=1", "2026-11-27T15:25"],
    ]),
  },
];
