import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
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
    const store = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };
    (globalThis as { document?: unknown }).document = {};
    try {
      const ALLOWED = ["overview", "channels", "memory"] as const;
      function Probe({ storageKey }: { storageKey: string }) {
        const [view] = usePersistedSubView(storageKey, ALLOWED, "overview");
        return <span data-view={view}>{view}</span>;
      }

      // Default when storage is empty
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="overview"/);

      // Restores persisted valid sub-view across refresh
      store.set("sub:sec-1", "channels");
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="channels"/);

      // Falls back to default if stored value is invalid
      store.set("sub:sec-1", "deleted-tab");
      assert.match(renderToStaticMarkup(<Probe storageKey="sub:sec-1" />), /data-view="overview"/);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDocument;
    }
  });
});
