import * as assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "node:test";
import { i18n } from "../i18n.js";
import { DataTable, EmptyState } from "./controls.js";
import { HistorianSessionPicker } from "./historian-session-picker.js";
import { IdentityTreeSidebar } from "./identity-workbench/IdentityTreeSidebar.js";
import { KnowledgeBrowser } from "./knowledge-browser.js";
import { ListDetailLayout } from "./layout.js";
import {
  formatOptionLabel,
  formatTargetDisplayLabel,
  pickReadableLabel,
  resolveReadableName,
} from "./readable-label.js";
import { SessionTranscriptView } from "./SessionTranscriptView.js";
import { UsageBreakdownTable } from "./usage/UsageBreakdownTable.js";
import { WorkbenchList } from "./workbench-list.js";

describe("Shared loading primitives & readable label helpers (TODO #R Wave 1)", () => {
  it("EmptyState renders skeleton with role=status aria-busy=true and hides empty copy/actions when loading", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const loadingHtml = renderToStaticMarkup(
        createElement(EmptyState, {
          loading: true,
          loadingText: "正在载入列表…",
          skeletonLines: 4,
          title: "暂无条目",
          text: "不应该在加载期显示",
          actions: createElement("button", { type: "button" }, "立即新建"),
        }),
      );
      assert.match(loadingHtml, /role="status"/);
      assert.match(loadingHtml, /aria-busy="true"/);
      assert.match(loadingHtml, /sp-skeleton-line/);
      assert.equal((loadingHtml.match(/sp-skeleton-line/g) ?? []).length, 4);
      assert.match(loadingHtml, /正在载入列表…/);
      assert.doesNotMatch(loadingHtml, /暂无条目/);
      assert.doesNotMatch(loadingHtml, /不应该在加载期显示/);
      assert.doesNotMatch(loadingHtml, /立即新建/);

      const emptyHtml = renderToStaticMarkup(
        createElement(EmptyState, {
          loading: false,
          title: "暂无条目",
          text: "空态说明",
        }),
      );
      assert.match(emptyHtml, /暂无条目/);
      assert.match(emptyHtml, /空态说明/);
      assert.doesNotMatch(emptyHtml, /sp-skeleton-line/);
    } finally {
      i18n.set(prev);
    }
  });

  it("DataTable renders skeleton rows while loading empty data and suppresses empty state", () => {
    const columns = [
      { key: "name", header: "名称", render: (row: { id: string; name: string }) => row.name },
      { key: "val", header: "数值", render: (row: { id: string; name: string }) => row.id },
    ];
    const loadingHtml = renderToStaticMarkup(
      createElement(DataTable<{ id: string; name: string }>, {
        columns,
        rows: [],
        rowKey: (r) => r.id,
        loading: true,
        loadingRows: 3,
        empty: createElement(EmptyState, { title: "暂无表格数据" }),
      }),
    );
    assert.match(loadingHtml, /role="status"/);
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.equal((loadingHtml.match(/sp-table-skeleton-row/g) ?? []).length, 3);
    assert.doesNotMatch(loadingHtml, /暂无表格数据/);

    const emptyHtml = renderToStaticMarkup(
      createElement(DataTable<{ id: string; name: string }>, {
        columns,
        rows: [],
        rowKey: (r) => r.id,
        loading: false,
        empty: createElement(EmptyState, { title: "暂无表格数据" }),
      }),
    );
    assert.match(emptyHtml, /暂无表格数据/);
  });

  it("WorkbenchList renders skeleton cards while loading with no items and suppresses empty copy", () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(WorkbenchList<{ id: string; name: string }>, {
        items: [],
        getKey: (item) => item.id,
        card: (item) => ({ title: item.name }),
        loading: true,
        skeletonCards: 3,
        empty: createElement(EmptyState, { title: "尚未登记条目" }),
      }),
    );
    assert.match(loadingHtml, /role="status"/);
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.equal((loadingHtml.match(/paper-card-skeleton/g) ?? []).length, 3);
    assert.doesNotMatch(loadingHtml, /尚未登记条目/);
    assert.doesNotMatch(loadingHtml, /没有符合条件的条目/);
  });

  it("ListDetailLayout supports listLoading and detailLoading skeletons while hiding zero counts and empty panes", () => {
    const html = renderToStaticMarkup(
      createElement(ListDetailLayout, {
        listTitle: "已登记",
        listCount: 0,
        listLoading: true,
        detailLoading: true,
        list: createElement("div", null, "空列表文案"),
        detail: createElement("div", null, "请选择左侧一项"),
      }),
    );
    assert.match(html, /sld-loading-pane/);
    assert.match(html, /sld-detail-skeleton/);
    assert.doesNotMatch(html, /sld-count/);
    assert.doesNotMatch(html, /空列表文案/);
    assert.doesNotMatch(html, /请选择左侧一项/);
  });

  it("UsageBreakdownTable, SessionTranscriptView, KnowledgeBrowser, and IdentityTreeSidebar gate empty states while loading", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const usageHtml = renderToStaticMarkup(
        createElement(UsageBreakdownTable, {
          perspective: "global",
          groupBy: "model",
          onGroupByChange: () => {},
          rows: [],
          loading: true,
          effectiveSource: "all",
          sortKey: "totalTokens",
          sortDir: "desc",
          onSort: () => {},
          onSelectRow: () => {},
        }),
      );
      assert.match(usageHtml, /正在读取用量统计…/);
      assert.match(usageHtml, /sp-table-skeleton-row/);
      assert.doesNotMatch(usageHtml, /当前区间暂无用量记录/);

      const transcriptHtml = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          loading: true,
        }),
      );
      assert.match(transcriptHtml, /正在读取会话上下文…/);
      assert.match(transcriptHtml, /sp-skeleton-line/);
      assert.doesNotMatch(transcriptHtml, /暂无会话上下文记录/);

      const kbHtml = renderToStaticMarkup(
        createElement(KnowledgeBrowser, {
          entries: [],
          tiers: [],
          loading: true,
          onRead: async () => {
            throw new Error("not used");
          },
          onSave: async () => {
            throw new Error("not used");
          },
        }),
      );
      assert.match(kbHtml, /正在加载知识库…/);
      assert.match(kbHtml, /sp-skeleton-line/);
      assert.doesNotMatch(kbHtml, /还没有知识笔记/);
      assert.doesNotMatch(kbHtml, /直接编写开放 Markdown/);

      const sidebarHtml = renderToStaticMarkup(
        createElement(IdentityTreeSidebar, {
          harnesses: [],
          identities: [],
          accountsById: new Map(),
          gatewaysById: new Map(),
          allTags: [],
          selection: null,
          loading: false,
          loadedOnce: false,
          filter: { query: "", values: {}, sort: "" },
          onFilterChange: () => {},
          onSelectBase: () => {},
          onSelectDerived: () => {},
          onCreateDerived: () => {},
          onScanHarness: () => {},
          onRegisterHarness: () => {},
          onRefresh: () => {},
          onQuickLaunch: () => {},
        }),
      );
      assert.match(sidebarHtml, /sp-idw-tree-skeleton/);
      assert.doesNotMatch(sidebarHtml, /尚未登记本机 AI 引擎/);
    } finally {
      i18n.set(prev);
    }
  });

  it("readable label helpers resolve human-friendly names without leaking raw machine IDs", () => {
    assert.equal(pickReadableLabel(["  ", null, "前端助手", "raw-id"], "未命名"), "前端助手");
    assert.equal(pickReadableLabel(["", undefined], "未命名资源"), "未命名资源");
    assert.equal(resolveReadableName("  ", "未命名身份"), "未命名身份");
    assert.equal(formatOptionLabel("开发组", "未命名"), "开发组");
    assert.equal(formatOptionLabel("开发组", "未命名", "后端"), "开发组 (后端)");
    assert.equal(formatTargetDisplayLabel("claude-code-cli"), "Claude Code");
    assert.equal(formatTargetDisplayLabel("codex-cli", "Codex 本机"), "Codex 本机");
    assert.equal(formatTargetDisplayLabel("custom-tool-cli"), "Custom Tool");

    const pickerHtml = renderToStaticMarkup(
      createElement(HistorianSessionPicker, {
        items: [
          {
            id: "sess-1",
            title: "修复加载态",
            targetId: "claude-code-cli",
            workspaceId: "ws-raw-1",
            workspaceName: "主工作区",
          },
        ],
        selectedIds: [],
        onToggle: () => {},
        onClear: () => {},
      }),
    );
    assert.match(pickerHtml, />Claude Code</);
    assert.doesNotMatch(pickerHtml, />claude-code-cli</);
  });
});
