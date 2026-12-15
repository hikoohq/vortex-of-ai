import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { i18n, tr } from "../i18n.js";
import { appendToken, normalizeTokenList } from "./dual-tag-fields.js";
import { formatKnowledgeTargetPath } from "./historian-distill-drawer.js";
import { collectIdentityTags, filterIdentityOptions } from "./identity-select.js";
import { KnowledgeBrowser } from "./knowledge-browser.js";
import { suggestUniqueLocalId } from "./market-dialogs.js";
import { filterComboboxOptions, normalizeComboboxOptions } from "./paper-combobox.js";
import { filterPaperSelectOptions } from "./paper-select.js";
import { ProgressiveGuidePanel } from "./progressive-guide.js";

describe("Hikoo 2.2 paper controls & dual-list helpers", () => {
  it("filters PaperSelect options case-insensitively across label, value, and description", () => {
    const opts = [
      { value: "direct", label: "直连", description: "DIRECT" },
      { value: "hk-1", label: "香港节点 A", description: "socks5://127.0.0.1:7890" },
      { value: "jp-1", label: "东京节点 B", description: "http://127.0.0.1:7891" },
    ];
    assert.deepEqual(filterPaperSelectOptions(opts, "socks5").map((o) => o.value), ["hk-1"]);
    assert.deepEqual(filterPaperSelectOptions(opts, "直连").map((o) => o.value), ["direct"]);
    assert.equal(filterPaperSelectOptions(opts, "").length, 3);
  });

  it("normalizes, deduplicates, and prefix-ranks PaperCombobox options", () => {
    const raw = ["gpt-5", "claude-sonnet-4", "gpt-5", { value: "claude-opus-4", label: "Claude Opus" }];
    assert.equal(normalizeComboboxOptions(raw).length, 3);
    const ranked = filterComboboxOptions(raw, "claude");
    assert.deepEqual(ranked.map((o) => o.value), ["claude-sonnet-4", "claude-opus-4"]);
    const sub = filterComboboxOptions(raw, "opus");
    assert.deepEqual(sub.map((o) => o.value), ["claude-opus-4"]);
  });

  it("matches IdentitySelect options by userTags (with legacy tags fallback)", () => {
    const items = [
      { id: "id-1", name: "前端专家", userTags: ["研发", "主力", "便宜"] },
      { id: "id-2", name: "忆庭", tags: ["忆庭", "归档"] },
    ];
    assert.deepEqual(collectIdentityTags(items, ["忆庭"]).map((b) => b.name), ["忆庭", "便宜", "归档", "研发", "主力"]);
    assert.deepEqual(filterIdentityOptions(items, "", "研发").map((i) => i.id), ["id-1"]);
    assert.deepEqual(filterIdentityOptions(items, "", "归档").map((i) => i.id), ["id-2"]);
    assert.deepEqual(filterIdentityOptions(items, "主力").map((i) => i.id), ["id-1"]);
    assert.deepEqual(filterIdentityOptions(items, "忆庭").map((i) => i.id), ["id-2"]);
  });

  it("enforces token sanitization, dedup, length, and max-item bounds", () => {
    assert.deepEqual(normalizeTokenList([" 主力 ", "主力", "前端\n常用", ""], 16, 40), ["主力", "前端 常用"]);
    assert.deepEqual(appendToken(["主力"], "主力"), { next: ["主力"], added: false, reason: "duplicate" });
    assert.deepEqual(appendToken(["a", "b"], "c", 2), { next: ["a", "b"], added: false, reason: "limit" });
    assert.deepEqual(appendToken([], "x".repeat(41), 16, 40), { next: [], added: false, reason: "too-long" });
    assert.deepEqual(appendToken(["主力"], "便宜"), { next: ["主力", "便宜"], added: true });
  });

  it("formats knowledge target path cleanly without double slashes", () => {
    assert.equal(
      formatKnowledgeTargetPath({ tier: "global", label: "全局", pathPrefix: "~/.hikoo/knowledge/" }, "/lessons.md"),
      "~/.hikoo/knowledge/lessons.md",
    );
    assert.equal(
      tr("shared.historian.testMissingKey", "已写入：{path}（共 {count} 条）", { path: "a.md", count: 3 }),
      "已写入：a.md（共 3 条）",
    );
  });

  it("suggests collision-free local IDs for market downloads", () => {
    assert.equal(suggestUniqueLocalId("software-delivery-team", []), "software-delivery-team");
    assert.equal(suggestUniqueLocalId("team.v2", []), "team-v2");
    assert.equal(suggestUniqueLocalId("con", []), "market-item");
    assert.equal(
      suggestUniqueLocalId("software-delivery-team", ["software-delivery-team", "software-delivery-team-2"]),
      "software-delivery-team-3",
    );
  });

  it("interpolates active distill button label into KnowledgeBrowser empty state and replaces saved jargon", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const html = renderToStaticMarkup(
        createElement(KnowledgeBrowser, {
          entries: [],
          tiers: [],
          onRead: async () => { throw new Error("unused"); },
          onSave: async () => { throw new Error("unused"); },
          onTriggerDistill: () => undefined,
          distillButtonLabel: "+ 发起提炼",
        }),
      );
      assert.match(html, /点击「\+ 发起提炼」/);
      assert.doesNotMatch(html, /点击「忆庭提炼」/);
      i18n.set("en");
      assert.match(
        tr("shared.knowledge.emptyText", "", { action: "+ Distill" }),
        /Click "\+ Distill"/,
      );
    } finally {
      i18n.set(prev);
    }
  });

  it("renders optional preference checkboxes in ProgressiveGuidePanel", () => {
    const html = renderToStaticMarkup(
      createElement(ProgressiveGuidePanel, {
        storageKey: "hikoo.guide.test.options",
        title: "本地评测 · 速查指引",
        inline: true,
        open: true,
        optionsHeading: "快捷开关",
        options: [
          {
            id: "eval-distill",
            label: "在聊天消息中开启「转为评测题」入口",
            hint: "默认关闭，可在设置随时切换。",
            checked: true,
            onChange: () => undefined,
          },
        ],
        questions: [],
        steps: [],
      }),
    );
    assert.match(html, /sp-guide-options/);
    assert.match(html, /快捷开关/);
    assert.match(html, /在聊天消息中开启「转为评测题」入口/);
    assert.match(html, /is-checked/);
    assert.match(html, /checked=""/);
  });
});
