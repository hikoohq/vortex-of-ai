import { useState } from "react";
import type { HostMcpStaleStatus } from "@hikoo-core/ai-law-contracts";
import {
  AvatarBadge,
  Button,
  DataTable,
  DetailBar,
  DirectoryPickerField,
  DownloadCategoryDialog,
  DualTagStrip,
  EMPTY_FILTER_STATE,
  EmptyState,
  Field,
  FilterBar,
  HistorianDistillDrawer,
  HostMcpReloadBanner,
  IdentitySelect,
  KnowledgeBrowser,
  ListDetailLayout,
  MarketCategoryList,
  PageSection,
  PaperCombobox,
  PaperDraftCard,
  PublishCategoryDialog,
  Select,
  UserTagEditor,
  WorkbenchList,
  WorkspaceSelect,
  type FilterState,
  type HistorianTierOption,
  type IdentityOption,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type ListDetailMode,
  type WorkspaceOption,
} from "../../src/react/index.js";

const V22_WORKSPACES: readonly WorkspaceOption[] = [
  {
    id: "ws-hikoo-core-2026",
    name: "Hikoo 桌面核心研发",
    rootPath: "/Users/demo/Projects/hikoo-desktop-core",
    userTags: ["主力", "前端"],
    hasGroup: true,
    groupName: "桌面主壳迭代组",
  },
  {
    id: "ws-mobile-design-kit",
    name: "移动端纸墨组件库",
    rootPath: "/Users/demo/Projects/design-system/mobile-paper-kit",
    userTags: ["设计系统"],
    hasGroup: true,
    groupName: "视觉打磨小组",
  },
  {
    id: "ws-research-notes-91",
    name: "架构调研与技术备忘",
    rootPath: "/Users/demo/Documents/architecture-notes",
    userTags: ["个人", "知识库"],
    hasGroup: false,
  },
  {
    id: "ws-eval-bench-sandbox",
    name: "隔离评测沙箱",
    rootPath: "/Users/demo/Sandboxes/long-nested-folder/eval-bench-v2",
    userTags: ["评测"],
    hasGroup: false,
  },
  {
    id: "ws-legacy-archive-04",
    name: "旧版原型归档",
    rootPath: "/Users/demo/Archive/legacy-proto-2025",
    userTags: ["归档"],
    archived: true,
    hasGroup: false,
  },
];

const V22_IDENTITIES: readonly IdentityOption[] = [
  {
    id: "historian-sima",
    name: "司马忆庭",
    userTags: ["忆庭", "审校", "主力", "复盘专用"],
    harness: "Claude Code",
    model: "claude-sonnet-4",
    gateway: "主力模型组",
  },
  {
    id: "secretary-qingluan",
    name: "青鸾秘书",
    userTags: ["秘书", "日常", "渠道同步"],
    harness: "Codex",
    model: "gpt-5",
  },
  {
    id: "arch-neon",
    name: "架构师 Neon",
    userTags: ["研发", "架构", "便宜", "公司项目"],
    harness: "OpenCode",
    model: "gemini-2.5-pro",
  },
];

const DEMO_CARDS = [
  {
    id: "ag-default",
    name: "Antigravity Desktop 2.35.2 · 本机原生（超长标题边界截断自检）",
    meta: "antigravity（默认）· 0 组 · 0 账号 · 支持 Skill 注入与跨仓协同",
    tone: "gold" as const,
    status: { tone: "idle" as const, label: "待命" },
    tags: ["研发", "主力"],
  },
  {
    id: "sec-main",
    name: "林笺秘书",
    meta: "neon · 4 组 · 1 账号 · 全自动 · 巡检 30m",
    tone: "seal" as const,
    status: { tone: "ok" as const, label: "在线" },
    tags: ["秘书", "渠道同步"],
  },
  {
    id: "eng-lead",
    name: "架构总控 · 显式小头像对照",
    meta: "codex · gpt-5-codex · size='s' 保持 20px 不被覆盖",
    tone: "ink" as const,
    avatarSize: "s" as const,
    status: { tone: "working" as const, label: "运行中" },
    tags: ["架构"],
  },
];

const PROXY_NODE_OPTIONS = [
  { value: "default", label: "按出口路由自动匹配（推荐）", description: "遵循供应商排序规则" },
  { value: "direct", label: "直连 (DIRECT)", description: "不经代理" },
  { value: "system", label: "跟随系统代理 (SYSTEM)", description: "自动读取系统配置" },
  { value: "hk-1", label: "香港节点 A", description: "socks5://127.0.0.1:7890 · 38ms" },
  { value: "jp-1", label: "东京节点 B", description: "http://127.0.0.1:7891 · 62ms" },
  { value: "sg-1", label: "新加坡节点 C", description: "socks5h://127.0.0.1:7892 · 74ms" },
  { value: "us-1", label: "硅谷节点 D", description: "http://127.0.0.1:7893 · 142ms" },
  { value: "corp-vpn", label: "公司内网 VPN", description: "http://10.8.0.1:8080 · 19ms" },
  { value: "backup-1", label: "备用中转节点", description: "socks5://127.0.0.1:7899 · 110ms" },
];

const MODEL_SUGGESTIONS = [
  { value: "claude-sonnet-4-20250514", label: "Claude Sonnet 4", description: "Anthropic" },
  { value: "gpt-5", label: "GPT-5", description: "OpenAI" },
  { value: "gpt-5-codex", label: "GPT-5 Codex", description: "OpenAI" },
  { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro", description: "Google" },
  { value: "deepseek-reasoner", label: "DeepSeek R1", description: "DeepSeek" },
];

const TIERS: readonly HistorianTierOption[] = [
  { tier: "global", label: "全局知识库", pathPrefix: "~/.hikoo/knowledge" },
  { tier: "workspace", label: "工作区纪要", pathPrefix: ".hikoo/chronicle" },
  { tier: "repo", label: "仓库文档 (vortex-of-ai)", pathPrefix: "docs/", repoId: "vortex-of-ai" },
];

const INITIAL_ENTRIES: Record<string, KnowledgeEntryDetail> = {
  "global::2026-11-29-dissolve-lessons.md": {
    tier: "global",
    relativePath: "2026-11-29-dissolve-lessons.md",
    title: "分数缩放下 Canvas 像素对齐复盘",
    excerpt: "主进程返回原生 DIP 裁切框折算后的精确 CSS 边界，渲染层按此定位并重算内裁切，实现 0 像素误差。",
    updatedAt: "2026-11-29T21:15:00.000Z",
    sizeBytes: 420,
    frontmatter: {
      source: "echoes",
      provider: "antigravity",
      sessions: ["sess-01", "sess-02"],
      topic: "反面例子与踩坑复盘",
      createdAt: "2026-11-29T21:15:00.000Z",
    },
    content: [
      "---",
      "source: echoes",
      "provider: antigravity",
      "sessions: [sess-01, sess-02]",
      "topic: 反面例子与踩坑复盘",
      "createdAt: 2026-11-29T21:15:00.000Z",
      "---",
      "",
      "# 分数缩放下 Canvas 像素对齐复盘",
      "",
      "- **根因**：渲染侧在缩放前先取整 CSS 像素，主进程再乘以 zoom 取整 DIP，导致 80%/125%/150% 出现 0.5 DIP 偏移。",
      "- **解法**：主进程回传 `bounds = capturedDip / zoom`，渲染侧对齐并重算内裁切 inset，八档 1540 万像素 0 差异。",
    ].join("\n"),
  },
  "workspace::2026-11-30-v22-decisions.md": {
    tier: "workspace",
    workspaceId: "hikoo-v2",
    relativePath: "2026-11-30-v22-decisions.md",
    title: "Hikoo 2.2 跨仓架构 6 条定稿",
    excerpt: "L0 单向 DAG、去 GATEWAY_UNCONFIRMED、network.egress.endpoint 零账密回环代理、统一 ~/.hikoo/user-tags.json。",
    updatedAt: "2026-11-30T00:44:00.000Z",
    sizeBytes: 310,
    frontmatter: {
      source: "workspace",
      topic: "关键决策提取",
      createdAt: "2026-11-30T00:44:00.000Z",
    },
    content: "# Hikoo 2.2 跨仓架构 6 条定稿\n\n1. 共享纯类型一律下沉 L0 `ai-law-contracts`。\n2. 5 渠道统一走 `network.egress.endpoint` 回环代理，零明文账密外泄。\n",
  },
};

const INITIAL_STALE_MCP: HostMcpStaleStatus[] = [
  {
    targetId: "antigravity-desktop",
    displayName: "Antigravity Desktop",
    stale: true,
    reason: "BRIDGE_VERSION_MISMATCH",
    providerPluginId: "hikoo.as-ai-has-written",
    providerVersion: "0.4.0",
    adapterVersion: "0.1.12",
    connectedAdapterVersion: "0.1.10",
    cachedCounts: { "hikoo-secretary": 6, "hikoo-group-chat": 17 },
    liveCounts: { "hikoo-secretary": 15, "hikoo-group-chat": 17 },
    suggestedAction: "reopen-desktop",
  },
];

export function V22Showcase({ notify }: { notify: (text: string) => void }) {
  const [proxyNode, setProxyNode] = useState("default");
  const [compactStatus, setCompactStatus] = useState("running");
  const [modelInput, setModelInput] = useState("claude-sonnet-4-20250514");
  const [identityId, setIdentityId] = useState("historian-sima");
  const [workspaceId, setWorkspaceId] = useState("ws-hikoo-core-2026");
  const [directoryPath, setDirectoryPath] = useState("/Users/demo/Projects/hikoo-desktop-core");
  const [selectsLoading, setSelectsLoading] = useState(false);
  const [loadingPrimitivesDemo, setLoadingPrimitivesDemo] = useState(false);
  const [readonlyUserTags, setReadonlyUserTags] = useState<string[]>(["主力", "公司项目", "前端团队"]);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [cardMode, setCardMode] = useState<ListDetailMode>("split");
  const [draftOpen, setDraftOpen] = useState(true);
  const [emptyListDemo, setEmptyListDemo] = useState(false);
  const [demoFilter, setDemoFilter] = useState<FilterState>(EMPTY_FILTER_STATE);
  const [demoSelected, setDemoSelected] = useState<string>("ag-default");
  const [hostMcpItems, setHostMcpItems] = useState<HostMcpStaleStatus[]>(INITIAL_STALE_MCP);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [entriesMap, setEntriesMap] = useState<Record<string, KnowledgeEntryDetail>>(INITIAL_ENTRIES);
  const [highlight, setHighlight] = useState<{
    tier: "global" | "workspace" | "repo";
    repoId?: string;
    path: string;
  } | null>(null);

  const summaries: KnowledgeEntrySummary[] = Object.values(entriesMap);

  return (
    <div className="paper-scroll-body gallery-settings">
      <div className="sp-page">
        <PageSection title="1. 零原生纸墨控件（Select / PaperCombobox / IdentitySelect）" index={1}>
          <div className="sp-form">
            <div className="sp-form-row">
              <Field label="出口节点（≥8 项自动可搜）" hint="纸墨自研下拉，抽屉与弹窗内基于视口锚定零裁切。">
                <Select
                  ariaLabel="出口节点"
                  options={PROXY_NODE_OPTIONS}
                  value={proxyNode}
                  onChange={setProxyNode}
                />
              </Field>
              <Field label="行内紧凑下拉（size='small'）" hint="用于 ProgressBar 与紧凑表单行内。">
                <Select
                  ariaLabel="任务状态"
                  size="small"
                  options={[
                    { value: "pending", label: "待开始" },
                    { value: "running", label: "进行中" },
                    { value: "done", label: "已完成" },
                  ]}
                  value={compactStatus}
                  onChange={setCompactStatus}
                />
              </Field>
            </div>
            <div className="sp-form-row">
              <Field label="上游真实模型 ID（PaperCombobox）" hint="纸墨自研联想输入，支持自由键入与补全。">
                <PaperCombobox
                  value={modelInput}
                  options={MODEL_SUGGESTIONS}
                  mono
                  placeholder="键入或选择模型 ID…"
                  onChange={setModelInput}
                />
              </Field>
              <Field label="身份选择（已打通「我的标签」检索）" hint="键入「主力」或「公司项目」可立即筛出对应身份。">
                <IdentitySelect
                  options={selectsLoading ? [] : V22_IDENTITIES}
                  loading={selectsLoading}
                  value={identityId}
                  onChange={setIdentityId}
                  preferredTags={["忆庭", "秘书"]}
                />
              </Field>
            </div>
            <div className="sp-form-row">
              <Field label="工作区选择（去裸 ID，仅展示项目组与路径）" hint="工作区 ID 仅保留在 hover 提示与检索中，不露出在可见副标题。">
                <WorkspaceSelect
                  options={selectsLoading ? [] : V22_WORKSPACES}
                  loading={selectsLoading}
                  value={workspaceId}
                  onChange={setWorkspaceId}
                />
              </Field>
              <Field label="工作目录（34px 对称居中 · 外置提示）" hint="输入相对路径并失焦可验证外置校验报错。">
                <DirectoryPickerField
                  value={directoryPath}
                  onChange={setDirectoryPath}
                  title="选择工作目录"
                  chooseLabel="浏览…"
                />
              </Field>
            </div>
            <div className="sp-form-actions" style={{ justifyContent: "flex-start" }}>
              <Button size="small" variant={selectsLoading ? "primary" : "default"} onClick={() => setSelectsLoading((v) => !v)}>
                {selectsLoading ? "恢复选择器数据" : "模拟下拉加载中"}
              </Button>
            </div>
          </div>
        </PageSection>

        <PageSection title="2. 市场只读分类与「我的标签」二层解耦 & 市场公共抽屉" index={2}>
          <div className="sp-form">
            <HostMcpReloadBanner
              items={hostMcpItems}
              onReload={async (_targetId, action) => {
                setHostMcpItems((prev) => prev.map((it) => ({ ...it, stale: false })));
                notify(
                  action === "reopen-desktop"
                    ? "已确认重启宿主并完成版本对齐，横幅自动隐藏。"
                    : "已刷新宿主 MCP 工具清单（秘书 15 项 / 群聊 17 项）。",
                );
              }}
            />
            <DualTagStrip marketCategories={["研发", "协作管理"]} userTags={readonlyUserTags} />
            <MarketCategoryList
              categories={["研发", "协作管理", "审校"]}
              sourceLabel="AI 市集"
              version="1.0.0"
            />
            <UserTagEditor
              itemKey="official-historian"
              userTags={readonlyUserTags}
              suggestions={["主力", "便宜", "公司项目", "前端常用", "反面教材"]}
              onSave={async (next) => {
                setReadonlyUserTags(next);
                notify(`已即时保存本机标签（共 ${next.length} 项）`);
              }}
            />
            <div className="sp-form-actions" style={{ justifyContent: "flex-start" }}>
              <Button size="small" variant="primary" onClick={() => setDownloadOpen(true)}>
                预览：下载打标抽屉
              </Button>
              <Button size="small" onClick={() => setPublishOpen(true)}>
                预览：导出脱敏市场发布包
              </Button>
              {hostMcpItems.every((i) => !i.stale) && (
                <Button size="small" variant="quiet" onClick={() => setHostMcpItems(INITIAL_STALE_MCP)}>
                  重现 MCP 缓存陈旧横幅
                </Button>
              )}
            </div>
          </div>
        </PageSection>

        <PageSection title="3. 忆庭基建与三层开放知识库（HistorianDistillDrawer + KnowledgeBrowser）" index={3}>
          <div style={{ minHeight: "26rem", display: "flex", flexDirection: "column", border: "1px solid var(--sp-line)", borderRadius: "var(--sp-radius-m)", overflow: "hidden" }}>
            <KnowledgeBrowser
              entries={summaries}
              tiers={TIERS}
              highlightPath={highlight?.path}
              highlightTier={highlight?.tier}
              highlightRepoId={highlight?.repoId}
              onRead={async (entry) => {
                const key = `${entry.tier}:${entry.repoId ?? ""}:${entry.relativePath}`;
                return entriesMap[key];
              }}
              onSave={async (params) => {
                const key = `${params.tier}:${params.repoId ?? ""}:${params.relativePath}`;
                const existing = entriesMap[key];
                const content =
                  params.mode === "append" && existing
                    ? `${existing.content.trimEnd()}\n\n${params.content}`
                    : params.content;
                const next: KnowledgeEntryDetail = {
                  tier: params.tier,
                  ...(params.repoId ? { repoId: params.repoId } : {}),
                  relativePath: params.relativePath,
                  title: content.match(/^#\s+(.+)$/m)?.[1]?.trim() || params.relativePath.replace(/\.md$/, ""),
                  excerpt: content.replace(/^---[\s\S]*?---\s*/, "").replace(/^#.*\n/, "").trim().slice(0, 140),
                  updatedAt: new Date().toISOString(),
                  sizeBytes: content.length,
                  content,
                };
                setEntriesMap((prev) => ({ ...prev, [key]: next }));
                return next;
              }}
              onTriggerDistill={() => setDrawerOpen(true)}
            />
          </div>
        </PageSection>

        <PageSection title="4. 公共大头像卡片、对齐草稿占位卡与 DetailBar 底座（#15/#17/#18）" index={4}>
          <div className="sp-form" style={{ marginBottom: 10 }}>
            <div className="sp-form-actions" style={{ justifyContent: "flex-start" }}>
              <Button size="small" variant={draftOpen ? "primary" : "default"} onClick={() => setDraftOpen((v) => !v)}>
                {draftOpen ? "隐藏草稿卡" : "显示草稿卡"}
              </Button>
              <Button size="small" variant={emptyListDemo ? "primary" : "default"} onClick={() => setEmptyListDemo((v) => !v)}>
                {emptyListDemo ? "恢复正式列表" : "切换空列表+草稿卡"}
              </Button>
              <Button
                size="small"
                variant={loadingPrimitivesDemo ? "primary" : "default"}
                data-action="toggle-loading-primitives"
                onClick={() => setLoadingPrimitivesDemo((v) => !v)}
              >
                {loadingPrimitivesDemo ? "退出加载骨架态" : "模拟首屏加载骨架态"}
              </Button>
              <Button size="small" onClick={() => setCardMode((m) => (m === "split" ? "list" : "split"))}>
                切换模式：{cardMode === "split" ? "分栏（split）" : "网格（list）"}
              </Button>
            </div>
          </div>
          <div
            data-ux-base-demo=""
            style={{ height: "25rem", display: "flex", border: "1px solid var(--sp-line)", borderRadius: "var(--sp-radius-m)", overflow: "hidden" }}
          >
            <ListDetailLayout
              workbench
              listTitle="公共底座验证列表"
              listCount={emptyListDemo ? 0 : DEMO_CARDS.length}
              listLoading={loadingPrimitivesDemo}
              detailLoading={loadingPrimitivesDemo}
              splitShare={44}
              mode={cardMode}
              onModeChange={setCardMode}
              listToolbar={
                <FilterBar
                  state={demoFilter}
                  onChange={setDemoFilter}
                  fields={[
                    { id: "status", label: "状态", options: [{ value: "ok", label: "在线" }, { value: "idle", label: "待命" }] },
                  ]}
                  sorts={[]}
                  searchPlaceholder="搜索卡片或标签…"
                  resultCount={emptyListDemo ? 0 : DEMO_CARDS.length}
                />
              }
              list={
                <WorkbenchList
                  items={emptyListDemo ? [] : DEMO_CARDS}
                  getKey={(item) => item.id}
                  selectedKey={draftOpen ? null : demoSelected}
                  justCreatedKey="sec-main"
                  onOpen={(item) => {
                    setDraftOpen(false);
                    setDemoSelected(item.id);
                  }}
                  draft={
                    draftOpen ? (
                      <PaperDraftCard
                        title="Antigravity Desktop 2.35.2 · 新建草稿占位卡像素级对齐测试"
                        meta="新建条目 · 36px 大头像与正式卡左右外框/基线 0px 对齐"
                        leading={<AvatarBadge name="AD" tone="gold" />}
                      />
                    ) : undefined
                  }
                  card={(item) => ({
                    title: item.name,
                    meta: item.meta,
                    leading: <AvatarBadge name={item.name} tone={item.tone} size={item.avatarSize} />,
                    status: item.status,
                    tags: item.tags,
                  })}
                />
              }
              detail={
                <div className="paper-create-shell">
                  <DetailBar
                    leading={<AvatarBadge name="Antigravity Desktop" tone="gold" />}
                    title="Antigravity Desktop 2.35.2 · 超长详情标题单行省略保护验证"
                    subtitle="antigravity-desktop · 详情顶栏 36px 左头像 + 右双行省略（360px 零挤压）"
                    actions={
                      <>
                        <Button size="small" variant="quiet" onClick={() => notify("取消草稿")}>取消</Button>
                        <Button size="small" variant="primary" onClick={() => notify("已保存")}>保存</Button>
                      </>
                    }
                  />
                  <div className="paper-scroll-body" style={{ padding: 16 }}>
                    <p style={{ margin: 0, color: "var(--sp-ink-2)", fontSize: "var(--sp-text-meta)" }}>
                      DetailBar 支持可选 leading 与 subtitle，右侧按钮不随超长标题挤压；左侧草稿卡直接位于 .paper-cardlist 首格，split / grid / 空表全部像素对齐。
                    </p>
                  </div>
                </div>
              }
            />
          </div>
          <div style={{ marginTop: 14, display: "grid", gap: 12 }}>
            <DataTable<{ id: string; label: string; status: string }>
              columns={[
                { key: "label", header: "共享 DataTable 骨架对照", render: (r) => r.label },
                { key: "status", header: "状态", render: (r) => r.status },
              ]}
              rows={loadingPrimitivesDemo ? [] : [{ id: "1", label: "Claude Code · 主力模型组", status: "正常" }, { id: "2", label: "Codex CLI · 官方账号池", status: "正常" }]}
              rowKey={(r) => r.id}
              loading={loadingPrimitivesDemo}
              loadingRows={3}
              empty={<EmptyState inline title="暂无明细" text="当前区间没有数据记录。" />}
            />
            <EmptyState
              inline
              loading={loadingPrimitivesDemo}
              loadingText="正在载入共享 EmptyState 骨架…"
              title="共享 EmptyState 空态对照"
              text="仅在 loading=false 且数据确认为空时才展示空态提示与操作按钮。"
            />
          </div>
        </PageSection>
      </div>

      <HistorianDistillDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        identities={V22_IDENTITIES}
        defaultIdentityId="historian-sima"
        sources={[
          { id: "sess-101", kind: "session", title: "Antigravity 超长重构复盘", provider: "antigravity", charCount: 31200 },
          { id: "sess-102", kind: "session", title: "网关代理去过度防御记录", provider: "codex", charCount: 14800 },
        ]}
        tiers={TIERS}
        defaultTier="global"
        existingEntries={summaries}
        onDistill={async (params, { onProgress }) => {
          onProgress({ phase: "extracting", batchIndex: 1, batchCount: 2, message: "正在抽取第 1/2 批历史证据要点…" });
          await new Promise((r) => setTimeout(r, 120));
          onProgress({ phase: "synthesizing", batchIndex: 2, batchCount: 2, message: "正在汇总去重并生成 Markdown 草稿…" });
          await new Promise((r) => setTimeout(r, 120));
          const createdAt = new Date().toISOString();
          return {
            suggestedFileName: "2026-11-30-anti-patterns.md",
            title: "历史对话反面例子与避坑清单",
            sourceCount: 2,
            batched: true,
            batchCount: 2,
            frontmatter: {
              source: "echoes",
              provider: "antigravity",
              sessions: ["sess-101", "sess-102"],
              topic: params.instruction.slice(0, 32),
              createdAt,
            },
            markdown: [
              "---",
              "source: echoes",
              "provider: antigravity",
              "sessions: [sess-101, sess-102]",
              `createdAt: ${createdAt}`,
              "---",
              "",
              "# 历史对话反面例子与避坑清单",
              "",
              "1. **禁止过度防御摘要拦截** `[sess-102]`：单用户本机工具修改端口/地址应热生效，不弹二次确认。",
              "2. **弹层必须 Portal 视口锚定** `[sess-101]`：抽屉内嵌套下拉框须脱离父级 overflow 裁剪。",
            ].join("\n"),
          };
        }}
        onSave={async (params) => {
          const key = `${params.tier}:${params.repoId ?? ""}:${params.relativePath}`;
          const existing = entriesMap[key];
          const content =
            params.mode === "append" && existing
              ? `${existing.content.trimEnd()}\n\n${params.content}`
              : params.content;
          const next: KnowledgeEntryDetail = {
            tier: params.tier,
            ...(params.repoId ? { repoId: params.repoId } : {}),
            relativePath: params.relativePath,
            title: content.match(/^#\s+(.+)$/m)?.[1]?.trim() || params.relativePath.replace(/\.md$/, ""),
            excerpt: content.replace(/^---[\s\S]*?---\s*/, "").replace(/^#.*\n/, "").trim().slice(0, 140),
            updatedAt: new Date().toISOString(),
            sizeBytes: content.length,
            frontmatter: {
              source: "echoes",
              provider: "antigravity",
              sessions: ["sess-101", "sess-102"],
              createdAt: new Date().toISOString(),
            },
            content,
          };
          setEntriesMap((prev) => ({ ...prev, [key]: next }));
          return { tier: params.tier, relativePath: params.relativePath };
        }}
        onOpenSaved={(saved) => {
          setHighlight({ tier: saved.tier, repoId: saved.repoId, path: saved.relativePath });
          setDrawerOpen(false);
          notify(`已跳转到知识沉淀：${saved.relativePath}`);
        }}
      />

      <DownloadCategoryDialog
        open={downloadOpen}
        onClose={() => setDownloadOpen(false)}
        itemTitle="软件交付组"
        itemKindLabel="项目组模板"
        marketCategories={["研发", "协作管理"]}
        version="1.0.0"
        existingUserTags={["常用主力", "前端团队", "个人实验"]}
        localIdSuggestion="software-delivery-team"
        existingIds={["software-delivery-team"]}
        onConfirm={async ({ userTags: picked, localId }) => {
          notify(`已下载 Fork（${localId}），我的标签：${picked.join("、") || "暂不打标"}`);
        }}
      />

      <PublishCategoryDialog
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        itemTitle="多线前后端分离研发组"
        itemKindLabel="项目组模板"
        initialMarketCategories={["研发", "架构"]}
        initialDescription="经实战验证的多线研发协作蓝图"
        onConfirm={async ({ marketCategories: picked, version, description, marketTags, outputDir }) => {
          const ver = version || "1.0.0";
          const relativePath = "group-templates/multi-line-fe-be-delivery-team.json";
          notify(`已生成脱敏市集发布包 v${ver}，货架分类：${picked.join("、")}`);
          return {
            ...(outputDir ? { savedPath: `${outputDir}/${relativePath}` } : {}),
            relativePath,
            fingerprint: "8f3c2a91b74e5d10c9a2e4f6810d3b5c7a1f9e24c6801b3d5f7e9a2c4b6d8e01",
            strippedFields: ["userTags", "x-hikoo-market"],
            catalogEntryJson: JSON.stringify(
              {
                id: "multi-line-fe-be-delivery-team",
                path: relativePath,
                name: "多线前后端分离研发组",
                version: ver,
                categories: picked,
                ...(marketTags?.length ? { tags: marketTags } : {}),
                ...(description ? { description } : {}),
              },
              null,
              2,
            ),
            previewJson: JSON.stringify(
              {
                specVersion: "1",
                id: "multi-line-fe-be-delivery-team",
                name: "多线前后端分离研发组",
                version: ver,
                categories: picked,
                ...(description ? { description } : {}),
                leadMemberId: "flash",
              },
              null,
              2,
            ),
          };
        }}
      />
    </div>
  );
}
