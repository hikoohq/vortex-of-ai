import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CollapsibleDocBlock } from "./collapsible-doc-block.js";
import { ComingSoonSurface } from "./coming-soon-surface.js";
import { Button, EmptyState } from "./controls.js";
import { StatusBar } from "./layout.js";

describe("CollapsibleDocBlock, ComingSoonSurface, Button busy, EmptyState & StatusBar shim", () => {
  it("renders CollapsibleDocBlock collapsed by default and shows markdown when defaultOpen=true", () => {
    const collapsed = renderToStaticMarkup(
      <CollapsibleDocBlock
        summary="内置工具调用说明（点击展开原文）"
        badge="说明"
        markdown={"# 标题\n正文内容"}
      />,
    );
    assert.match(collapsed, /data-collapsible-doc-block="true"/);
    assert.match(collapsed, /data-open="false"/);
    assert.match(collapsed, /内置工具调用说明/);
    assert.doesNotMatch(collapsed, /正文内容/);

    const expanded = renderToStaticMarkup(
      <CollapsibleDocBlock
        summary="内置工具调用说明（点击展开原文）"
        defaultOpen
        maxHeight={240}
        markdown={"# 标题\n正文内容"}
      >
        <p>附注条款</p>
      </CollapsibleDocBlock>,
    );
    assert.match(expanded, /data-open="true"/);
    assert.match(expanded, /sp-markdown/);
    assert.match(expanded, /附注条款/);
    assert.match(expanded, /max-height:240px/);
  });

  it("renders ComingSoonSurface pillars and footnote", () => {
    const html = renderToStaticMarkup(
      <ComingSoonSurface
        title="知识库"
        badge="即将上线"
        subtitle="沉淀与检索体系即将开放。"
        pillars={[{ id: "p1", title: "自动提炼", desc: "把长对话整理成文档。" }]}
        footNote="既有文档原样保留。"
      />,
    );
    assert.match(html, /data-coming-soon-surface="true"/);
    assert.match(html, /知识库/);
    assert.match(html, /即将上线/);
    assert.match(html, /自动提炼/);
    assert.match(html, /既有文档原样保留/);
  });

  it("keeps Button text visible alongside inline spinner while busy, renders EmptyState quick action, and keeps StatusBar zero-DOM", () => {
    const busyBtn = renderToStaticMarkup(<Button busy>正在下载 42%</Button>);
    assert.match(busyBtn, /sp-button-spinner/);
    assert.match(busyBtn, /正在下载 42%/);
    assert.match(busyBtn, /aria-busy="true"/);

    const iconBusy = renderToStaticMarkup(
      <Button iconOnly busy aria-label="刷新">
        <span>R</span>
      </Button>,
    );
    assert.match(iconBusy, /sp-button-spinner/);
    assert.doesNotMatch(iconBusy, />R</);

    const empty = renderToStaticMarkup(
      <EmptyState title="暂无记录" text="还没有内容。" actionLabel="立即新建" onAction={() => {}} />,
    );
    assert.match(empty, /立即新建/);
    assert.match(empty, /sp-button--primary/);

    const statusBar = renderToStaticMarkup(<StatusBar start="16 枚书签" end="已同步" />);
    assert.equal(statusBar, "");
  });
});
