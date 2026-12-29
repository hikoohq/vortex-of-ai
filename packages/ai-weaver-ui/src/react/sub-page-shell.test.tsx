import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeDom, withFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import { SubPageShell, usePersistedSubView } from "./sub-page-shell.js";

describe("SubPageShell & usePersistedSubView", () => {
  it("renders fixed back label with arrow, title, badge, toolbar, body, and saveBar slot", () => {
    const html = renderToStaticMarkup(
      <SubPageShell
        backLabel="返回工具"
        onBack={() => {}}
        title="技能商店详情"
        subtitle="本地只读摘要"
        badge="v1.0"
        actions={<button type="button">安装</button>}
        toolbar={<div data-toolbar="true">筛选</div>}
        saveBar={<div data-savebar="true">保存栏</div>}
      >
        <p>正文内容</p>
      </SubPageShell>,
    );
    assert.match(html, /data-subpage-shell="true"/);
    assert.match(html, /←/);
    assert.match(html, /返回工具/);
    assert.match(html, /技能商店详情/);
    assert.match(html, /data-toolbar="true"/);
    assert.match(html, /正文内容/);
    assert.match(html, /data-savebar="true"/);
  });

  it("restores valid persisted subview from localStorage and ignores unknown values", () => {
    const { window: win, restore } = installFakeDom();
    try {
      const ALLOWED = ["overview", "channels", "memory"] as const;
      function Probe({ storageKey }: { storageKey: string }) {
        const [view] = usePersistedSubView(storageKey, ALLOWED, "overview");
        return <span data-view={view}>{view}</span>;
      }

      // Default when storage is empty
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="overview"/);

      // Restores persisted valid sub-view across refresh
      win.localStorage.setItem("sub:sec-1", "channels");
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="channels"/);

      // Falls back to default if stored value is invalid
      win.localStorage.setItem("sub:sec-1", "deleted-tab");
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="overview"/);
    } finally {
      restore();
    }
  });

  it("synchronously switches view on storageKey change and narrows allowedValues with zero stale frame", async () => {
    await withFakeDom(async ({ window: win, container }) => {
      win.localStorage.setItem("sub:sec-a", "channels");
      win.localStorage.setItem("sub:sec-b", "memory");

      const frames: Array<{ storageKey: string; view: string }> = [];
      let latestSetter: ((next: "overview" | "channels" | "memory") => void) | null = null;
      function Probe({
        storageKey,
        allowed,
      }: {
        storageKey: string;
        allowed: readonly ("overview" | "channels" | "memory")[];
      }) {
        const [view, setView] = usePersistedSubView(storageKey, allowed, "overview");
        latestSetter = setView;
        frames.push({ storageKey, view });
        return <span data-view={view}>{view}</span>;
      }

      const root = createRoot(container as unknown as Element);
      try {
        const ALL = ["overview", "channels", "memory"] as const;
        await act(async () => {
          root.render(<Probe storageKey="sub:sec-a" allowed={ALL} />);
        });
        assert.equal(frames.at(-1)?.view, "channels");

        // Switch storageKey: first render under sub:sec-b must immediately show "memory" with zero stale "channels" frame
        frames.length = 0;
        await act(async () => {
          root.render(<Probe storageKey="sub:sec-b" allowed={ALL} />);
        });
        assert.equal(frames.some((f) => f.storageKey === "sub:sec-b" && f.view !== "memory"), false);
        assert.equal(frames.at(-1)?.view, "memory");

        // Explicitly set value, then narrow allowedValues so current view is removed -> immediate fallback to "overview"
        await act(async () => {
          latestSetter!("channels");
        });
        assert.equal(frames.at(-1)?.view, "channels");
        assert.equal(win.localStorage.getItem("sub:sec-b"), "channels");

        frames.length = 0;
        await act(async () => {
          root.render(<Probe storageKey="sub:sec-b" allowed={["overview", "memory"] as const} />);
        });
        assert.equal(frames.some((f) => f.view === "channels"), false);
        assert.equal(frames.at(-1)?.view, "overview");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });
});
