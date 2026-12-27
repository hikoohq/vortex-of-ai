import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { i18n } from "../i18n.js";
import {
  filterMarketItemsByBookmarks,
  parseMarketBookmarks,
  updateMarketBookmarkMap,
} from "./market-bookmarks.js";
import {
  TagBookmarkBar,
  buildTagBookmarkOptions,
  partitionBookmarkTags,
  shouldCommitTagBookmarkKey,
  toggleBookmarkTagSelection,
} from "./tag-bookmark-bar.js";

const stylesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "styles");

describe("TagBookmarkBar helpers", () => {
  it("aggregates user tag counts, deduplicates per item, and sorts by popularity then label", () => {
    const items = [
      { id: "a", tags: ["主力", "研发", "主力"] },
      { id: "b", tags: ["研发", "写作"] },
      { id: "c", tags: [" 研发 ", ""] },
      { id: "d", tags: undefined },
    ];
    const options = buildTagBookmarkOptions(items, (item) => item.tags);
    assert.deepEqual(options, [
      { tag: "研发", count: 3 },
      { tag: "写作", count: 1 },
      { tag: "主力", count: 1 },
    ]);
  });

  it("supports single-select Chrome-tab switching and toggle-off to All", () => {
    assert.deepEqual(toggleBookmarkTagSelection([], "研发", false), ["研发"]);
    assert.deepEqual(toggleBookmarkTagSelection(["研发"], "写作", false), ["写作"]);
    assert.deepEqual(toggleBookmarkTagSelection(["写作"], "写作", false), []);
  });

  it("supports multi-select toggle mode when enabled", () => {
    assert.deepEqual(toggleBookmarkTagSelection(["研发"], "写作", true), ["研发", "写作"]);
    assert.deepEqual(toggleBookmarkTagSelection(["研发", "写作"], "研发", true), ["写作"]);
  });

  it("partitions overflowing tags while keeping active tags pinned in the visible bar", () => {
    const tags = Array.from({ length: 12 }, (_, idx) => ({ tag: `t${idx + 1}`, count: 12 - idx }));
    const { visible, overflow } = partitionBookmarkTags(tags, ["t11"], 8);
    assert.equal(visible.length, 8);
    assert.equal(overflow.length, 4);
    assert.equal(visible[0]?.tag, "t11");
    assert.equal(overflow.some((item) => item.tag === "t11"), false);
  });

  it("tag-bookmark-bar.css obeys zero-hex, zero transition:all, and prefers-reduced-motion", () => {
    const css = readFileSync(join(stylesDir, "tag-bookmark-bar.css"), "utf8");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false);
    assert.equal(/transition\s*:\s*all\b/i.test(css), false);
    assert.equal(/prefers-reduced-motion/.test(css), true);
  });

  it("parses, updates, and filters market item bookmarks scoped to current catalog items", () => {
    const initial = parseMarketBookmarks(JSON.stringify({
      "skills/foo": ["常用", " 常用 ", ""],
      "group-templates/bar": ["团队"],
    }));
    assert.deepEqual(initial, { "skills/foo": ["常用"], "group-templates/bar": ["团队"] });

    const updated = updateMarketBookmarkMap(initial, "skills/foo", ["常用", "效率"]);
    const cleared = updateMarketBookmarkMap(updated, "group-templates/bar", []);
    assert.deepEqual(cleared, { "skills/foo": ["常用", "效率"] });

    const items = [{ id: "skills/foo" }, { id: "skills/baz" }];
    assert.deepEqual(
      filterMarketItemsByBookmarks(items, cleared, ["效率"]).map((i) => i.id),
      ["skills/foo"],
    );
  });

  it("#135: keeps the right-side bookmark button visible with clear text even before an item is selected", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      const unselectedZh = renderToStaticMarkup(
        createElement(TagBookmarkBar, {
          tags: [],
          totalCount: 12,
          activeTags: [],
          onChangeActiveTags: () => {},
          currentItem: null,
        }),
      );
      assert.match(unselectedZh, /sp-tbm-star[^>]*disabled=""/);
      assert.match(unselectedZh, /<span class="sp-tbm-star-label">收藏打标<\/span>/);
      assert.match(unselectedZh, /请先选中一项资源后再收藏打标/);

      const selectedZh = renderToStaticMarkup(
        createElement(TagBookmarkBar, {
          tags: [],
          totalCount: 12,
          activeTags: [],
          onChangeActiveTags: () => {},
          currentItem: { name: "示例模板", tags: [], onSave: () => {} },
        }),
      );
      assert.doesNotMatch(selectedZh, /sp-tbm-star[^>]*disabled=/);
      assert.match(selectedZh, /<span class="sp-tbm-star-label">收藏打标<\/span>/);

      i18n.set("en");
      const unselectedEn = renderToStaticMarkup(
        createElement(TagBookmarkBar, {
          tags: [],
          totalCount: 12,
          activeTags: [],
          onChangeActiveTags: () => {},
          currentItem: null,
        }),
      );
      assert.match(unselectedEn, /<span class="sp-tbm-star-label">Bookmark<\/span>/);
      assert.doesNotMatch(unselectedEn, /[\u4e00-\u9fff]/);
    } finally {
      i18n.set(prev);
    }
  });

  it("M-08: skips IME composing and keyCode 229 Enter before committing a tag bookmark", () => {
    assert.equal(shouldCommitTagBookmarkKey({ key: "Enter", isComposing: true, keyCode: 13 }), false);
    assert.equal(shouldCommitTagBookmarkKey({ key: "Enter", nativeEvent: { isComposing: true, keyCode: 13 } }), false);
    assert.equal(shouldCommitTagBookmarkKey({ key: "Enter", isComposing: false, keyCode: 229 }), false);
    assert.equal(shouldCommitTagBookmarkKey({ key: "Enter", isComposing: false, nativeEvent: { keyCode: 229 } }), false);
    assert.equal(shouldCommitTagBookmarkKey({ key: "Enter", isComposing: false, keyCode: 13 }), true);
    assert.equal(shouldCommitTagBookmarkKey({ key: "a", isComposing: false, keyCode: 65 }), false);
  });
});
