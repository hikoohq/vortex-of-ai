import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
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

  it("synchronously switches view on storageKey change and narrows allowedValues with zero stale frame", async () => {
    class MiniNode {
      nodeType: number;
      nodeName: string;
      ownerDocument: MiniDoc | null;
      parentNode: MiniNode | null = null;
      childNodes: MiniNode[] = [];
      constructor(nodeType: number, nodeName: string, ownerDocument: MiniDoc | null) {
        this.nodeType = nodeType;
        this.nodeName = nodeName;
        this.ownerDocument = ownerDocument;
      }
      get firstChild() { return this.childNodes[0] ?? null; }
      get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
      get nextSibling(): MiniNode | null {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
      }
      appendChild<T extends MiniNode>(child: T): T {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
        if (!ref) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        child.parentNode = this;
        if (idx >= 0) this.childNodes.splice(idx, 0, child);
        else this.childNodes.push(child);
        return child;
      }
      removeChild<T extends MiniNode>(child: T): T {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      }
    }
    class MiniText extends MiniNode {
      nodeValue: string;
      constructor(text: string, doc: MiniDoc) {
        super(3, "#text", doc);
        this.nodeValue = text;
      }
    }
    class MiniEl extends MiniNode {
      tagName: string;
      namespaceURI = "http://www.w3.org/1999/xhtml";
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      constructor(tag: string, doc: MiniDoc) {
        super(1, tag.toUpperCase(), doc);
        this.tagName = tag.toUpperCase();
      }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      removeAttribute(k: string) { this.attrs.delete(k); }
      addEventListener() {}
      removeEventListener() {}
    }
    class MiniDoc extends MiniNode {
      defaultView: unknown = null;
      body: MiniEl;
      documentElement: MiniEl;
      constructor() {
        super(9, "#document", null);
        this.documentElement = new MiniEl("html", this);
        this.body = new MiniEl("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string) { return new MiniEl(tag, this); }
      createTextNode(text: string) { return new MiniText(text, this); }
      addEventListener() {}
      removeEventListener() {}
    }

    const store = new Map<string, string>([
      ["sub:sec-a", "channels"],
      ["sub:sec-b", "memory"],
    ]);
    const g = globalThis as Record<string, unknown>;
    const keys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
    const saved = new Map<string, unknown>();
    for (const k of keys) if (k in g) saved.set(k, g[k]);

    class MiniIFrame extends MiniEl {}
    const doc = new MiniDoc();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const win = {
      document: doc,
      Node: MiniNode,
      Element: MiniEl,
      HTMLElement: MiniEl,
      HTMLIFrameElement: MiniIFrame,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    doc.defaultView = win;
    g.window = win;
    g.document = doc;
    g.Node = MiniNode;
    g.Element = MiniEl;
    g.HTMLElement = MiniEl;
    g.HTMLIFrameElement = MiniIFrame;
    g.IS_REACT_ACT_ENVIRONMENT = true;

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
      assert.equal(store.get("sub:sec-b"), "channels");

      frames.length = 0;
      await act(async () => {
        root.render(<Probe storageKey="sub:sec-b" allowed={["overview", "memory"] as const} />);
      });
      assert.equal(frames.some((f) => f.view === "channels"), false);
      assert.equal(frames.at(-1)?.view, "overview");
    } finally {
      await act(async () => { root.unmount(); });
      for (const k of keys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
    }
  });
});
