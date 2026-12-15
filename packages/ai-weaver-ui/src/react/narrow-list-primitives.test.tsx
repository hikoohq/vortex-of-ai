import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActionMenu } from "./action-menu.js";
import { DualTagStrip } from "./dual-tag-fields.js";
import { FilterBar } from "./filter-bar.js";
import { DetailBar } from "./layout.js";
import { PaperSegmented, resolveSegmentedWrapState } from "./sliding-indicator.js";
import { EMPTY_FILTER_STATE } from "./workbench-model.js";

describe("Narrow-list & mobile foundation primitives", () => {
  it("applies 6px hysteresis in resolveSegmentedWrapState to prevent wrap oscillation", () => {
    // Unwrapped -> wraps only when neededWidth > clientWidth + 1
    assert.equal(resolveSegmentedWrapState(false, 240, 240), false);
    assert.equal(resolveSegmentedWrapState(false, 241, 240), false);
    assert.equal(resolveSegmentedWrapState(false, 242, 240), true);

    // Wrapped -> stays wrapped while neededWidth > clientWidth - 6
    assert.equal(resolveSegmentedWrapState(true, 240, 240), true);
    assert.equal(resolveSegmentedWrapState(true, 235, 240), true);
    assert.equal(resolveSegmentedWrapState(true, 234, 240), false);
    assert.equal(resolveSegmentedWrapState(true, 220, 240), false);

    // Zero/negative container width never wraps
    assert.equal(resolveSegmentedWrapState(false, 200, 0), false);
    assert.equal(resolveSegmentedWrapState(true, 200, 0), false);
  });

  it("renders PaperSegmented with label truncation spans and overflow mode attribute", () => {
    const html = renderToStaticMarkup(
      <PaperSegmented
        ariaLabel="Session source"
        overflow="wrap"
        value="relay"
        onChange={() => {}}
        options={[
          { value: "all", label: "全部" },
          { value: "workspace", label: "工作区" },
          { value: "relay", label: "多身份接力", count: 4 },
        ]}
      />,
    );
    assert.match(html, /data-overflow="wrap"/);
    assert.match(html, /class="sp-paper-segmented-label"/);
    assert.match(html, /class="sp-paper-segmented-count">4<\/span>/);
  });

  it("renders DetailBar with Row 1 identity/actions and optional Row 2 meta strip", () => {
    const withMeta = renderToStaticMarkup(
      <DetailBar
        title="主秘书"
        subtitle="claude-code"
        onBack={() => {}}
        actions={<button type="button">启动</button>}
        meta={<span data-test="telemetry">上下文 19%</span>}
      />,
    );
    assert.match(withMeta, /sp-bar--has-meta/);
    assert.match(withMeta, /class="sp-bar-row"/);
    assert.match(withMeta, /class="sp-bar-identity"/);
    assert.match(withMeta, /class="sp-bar-actions"/);
    assert.match(withMeta, /class="sp-bar-meta"/);
    assert.match(withMeta, /class="sp-bar-back-label"/);
    assert.match(withMeta, /aria-label="返回列表"/);
    assert.match(withMeta, /上下文 19%/);

    const withoutMeta = renderToStaticMarkup(
      <DetailBar title="仅标题" actions={<button type="button">操作</button>} />,
    );
    assert.doesNotMatch(withoutMeta, /sp-bar--has-meta/);
    assert.doesNotMatch(withoutMeta, /class="sp-bar-meta"/);
    assert.match(withoutMeta, /class="sp-bar-identity"/);
  });

  it("renders ActionMenu trigger when visible items exist and hides completely when all items are hidden", () => {
    const hiddenHtml = renderToStaticMarkup(
      <ActionMenu
        ariaLabel="更多操作"
        items={[{ id: "a", label: "A", hidden: true, onSelect: () => {} }]}
      />,
    );
    assert.equal(hiddenHtml, "");

    const visibleHtml = renderToStaticMarkup(
      <ActionMenu
        ariaLabel="更多操作"
        items={[
          { id: "copy", label: "复制", onSelect: () => {} },
          { id: "delete", label: "删除", danger: true, separatorBefore: true, onSelect: () => {} },
        ]}
      />,
    );
    assert.match(visibleHtml, /data-action-menu-trigger="true"/);
    assert.match(visibleHtml, /aria-haspopup="menu"/);
    assert.match(visibleHtml, /sp-action-menu-trigger/);
  });

  it("passes overflow='wrap' to quick PaperSegmented filters inside FilterBar", () => {
    const html = renderToStaticMarkup(
      <FilterBar
        state={EMPTY_FILTER_STATE}
        onChange={() => {}}
        mode="split"
        fields={[
          {
            id: "sourceKind",
            label: "来源",
            quick: true,
            options: [
              { value: "workspace", label: "工作区" },
              { value: "relay", label: "多身份接力" },
              { value: "standalone", label: "独立会话" },
              { value: "native", label: "原生 CLI" },
            ],
          },
        ]}
      />,
    );
    assert.match(html, /data-overflow="wrap"/);
    assert.match(html, /data-mode="split"/);
  });

  it("wraps DualTagStrip label text inside .sp-tag-text for clean narrow-card ellipsis", () => {
    const html = renderToStaticMarkup(
      <DualTagStrip userTags={["layout-qa", "long-metadata-label", "review-only"]} max={3} nowrap />,
    );
    assert.match(html, /class="sp-tags sp-dual-strip sp-tags--nowrap"/);
    assert.match(html, /class="sp-tag-text">long-metadata-label<\/span>/);
  });
});
