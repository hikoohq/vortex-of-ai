import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useAccountPoolExpiryClock } from "./identity-workbench/account-pool-view.js";
import { deepEqualSlice } from "./page-draft-state.js";
import { PaperTabs } from "./paper-tabs.js";
import { useSurfaceScopeActive } from "./surface-scope.js";
import { WorkbenchList } from "./workbench-list.js";

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  nodeValue = "";
  constructor(readonly nodeType: number, readonly nodeName: string, readonly ownerDocument: FakeDocument | null) {}
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): FakeNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(this.ownerDocument!.createTextNode(text));
  }
  appendChild<T extends FakeNode>(child: T): T { return this.insertBefore(child, null); }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeElement extends FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  offsetHeight = 120;
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  properties = new Map<string, string>();
  style = { setProperty: (name: string, value: string) => { this.properties.set(name, value); } };
  constructor(readonly tagName: string, doc: FakeDocument) { super(1, tagName, doc); }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  /** Class selectors only. */
  querySelectorAll(selector: string): FakeElement[] {
    return this.childNodes.flatMap((child) => child instanceof FakeElement
      ? [...(child.attributes.get("class")?.split(" ").includes(selector.slice(1)) ? [child] : []), ...child.querySelectorAll(selector)]
      : []);
  }
  /** Lookups for measuring; nothing here has a size to animate. */
  querySelector(): null { return null; }
}

class FakeDocument extends FakeNode {
  defaultView: unknown = null;
  constructor() { super(9, "#document", null); }
  createElement(tag: string): FakeElement { return new FakeElement(tag.toUpperCase(), this); }
  createElementNS(_ns: string, tag: string): FakeElement { return new FakeElement(tag, this); }
  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, "#text", this);
    node.nodeValue = text;
    return node;
  }
}

async function withHost(run: (host: FakeElement, render: (node: React.ReactNode) => Promise<void>) => Promise<void>) {
  const doc = new FakeDocument();
  class FakeIFrame extends FakeElement {}
  const win = { document: doc, Node: FakeNode, Element: FakeElement, HTMLElement: FakeElement, HTMLIFrameElement: FakeIFrame, addEventListener() {}, removeEventListener() {} };
  doc.defaultView = win;
  const g = globalThis as Record<string, unknown>;
  const fakes: Record<string, unknown> = { ...win, window: win, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = Object.fromEntries(Object.keys(fakes).map((key) => [key, Object.getOwnPropertyDescriptor(g, key)]));
  Object.assign(g, fakes);
  const host = doc.appendChild(doc.createElement("div"));
  const root = createRoot(host as unknown as Element);
  try {
    await run(host, (node) => act(async () => { root.render(node); }));
  } finally {
    await act(async () => { root.unmount(); });
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(g, key, descriptor);
      else delete g[key];
    }
  }
}

function reactProps(el: FakeElement): Record<string, (event: unknown) => void> {
  const key = Object.keys(el).find((name) => name.startsWith("__reactProps$"))!;
  return (el as unknown as Record<string, Record<string, (event: unknown) => void>>)[key];
}

interface Item { id: string; title: string; version: number }

describe("WorkbenchList redraws", () => {
  it("draws only the cards whose content changed, and opens the newest item", async () => {
    const drawn: string[] = [];
    function Badge({ id }: { id: string }) {
      drawn.push(id);
      return <i>{id}</i>;
    }
    const opened: number[] = [];
    const list = (items: Item[], selectedKey: string | null = null) => (
      <WorkbenchList
        mode="split"
        items={items}
        getKey={(item) => item.id}
        card={(item) => ({ title: item.title, leading: <Badge id={item.id} />, metrics: [{ label: "n", value: item.title.length }] })}
        selectedKey={selectedKey}
        onOpen={(item) => opened.push(item.version)}
      />
    );
    const items = (version: number, second = "two"): Item[] => [
      { id: "a", title: "one", version },
      { id: "b", title: second, version },
      { id: "c", title: "three", version },
    ];
    await withHost(async (host, render) => {
      const drawnBy = async (node: React.ReactNode) => {
        drawn.length = 0;
        await render(node);
        return [...new Set(drawn)].sort().join("");
      };
      assert.equal(await drawnBy(list(items(1))), "abc");
      assert.equal(await drawnBy(list(items(2))), "", "same content from new objects and closures");
      assert.equal(await drawnBy(list(items(3, "changed"))), "b");
      assert.equal(await drawnBy(list(items(3, "changed"), "c")), "c", "only the selected card");
      reactProps(host.querySelectorAll(".paper-card-hit")[0]).onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: null, target: null });
      assert.deepEqual(opened, [3], "a card that was not redrawn still opens its current item");
    });
  });

  it("builds cards again only for new items or a new builder", async () => {
    let built = 0;
    const card = (key: string) => { built += 1; return { title: key }; };
    const items = ["a", "b"];
    const list = (keys: string[], builder: typeof card, selectedKey: string) => (
      <WorkbenchList mode="split" items={keys} getKey={(key) => key} card={builder} selectedKey={selectedKey} />
    );
    await withHost(async (_host, render) => {
      const builtBy = async (node: React.ReactNode) => {
        built = 0;
        await render(node);
        return built;
      };
      assert.equal(await builtBy(list(items, card, "a")), 2);
      assert.equal(await builtBy(list(items, card, "b")), 0);
      assert.equal(await builtBy(list([...items, "c"], card, "b")), 3);
      assert.equal(await builtBy(list(items, (key) => card(key), "b")), 2);
    });
  });

  it("gives skipped cells the height of the drawn ones, in long lists only", async () => {
    const list = (count: number) => (
      <WorkbenchList mode="split" items={Array.from({ length: count }, (_, i) => `k${i}`)} getKey={(key) => key} card={(key) => ({ title: key })} />
    );
    await withHost(async (host, render) => {
      await render(list(24));
      const grid = host.querySelectorAll(".paper-cardlist")[0];
      assert.equal(grid.properties.get("--paper-cell-height"), undefined);
      await render(list(25));
      assert.equal(grid.properties.get("--paper-cell-height"), "120px");
    });
  });

  it("compares rendered elements by what they draw", () => {
    const One = () => null;
    const Two = () => null;
    assert.equal(deepEqualSlice(<b key="k">{["x"]}</b>, <b key="k">{["x"]}</b>), true);
    assert.equal(deepEqualSlice(<One key="k" />, <One key="l" />), false);
    assert.equal(deepEqualSlice(<One />, <Two />), false);
    assert.equal(deepEqualSlice(<b>x</b>, <b>y</b>), false);
    assert.equal(deepEqualSlice(<b />, { type: "b", key: null, props: {} }), false);
    assert.equal(deepEqualSlice(<b onClick={() => {}} />, <b onClick={() => {}} />), false);
  });
});

describe("PaperTabs redraws", () => {
  it("leaves hidden panels alone until they are shown, and tells a tab when it is left", async () => {
    const log: string[] = [];
    function Page({ id, value }: { id: string; value: number }) {
      const active = useSurfaceScopeActive();
      log.push(`${id}${value}${active ? "" : " hidden"}`);
      return <p>{value}</p>;
    }
    const tabs = (activeId: string, value: number) => (
      <PaperTabs
        surface="embedded"
        animated={false}
        activeId={activeId}
        onChange={() => {}}
        tabs={["a", "b"].map((id) => ({ id, label: id, content: <Page id={id} value={value} /> }))}
      />
    );
    await withHost(async (_host, render) => {
      const drawnBy = async (node: React.ReactNode) => {
        log.length = 0;
        await render(node);
        return [...new Set(log)];
      };
      assert.deepEqual(await drawnBy(tabs("a", 1)), ["a1", "b1 hidden"], "every panel is mounted");
      assert.deepEqual(await drawnBy(tabs("a", 2)), ["a2"], "a hidden panel keeps its drawing");
      assert.deepEqual(await drawnBy(tabs("b", 3)), ["a3 hidden", "b3"], "one catches up, the other gets the render that leaves it");
      assert.deepEqual(await drawnBy(tabs("b", 4)), ["b4"]);
    });
  });
});

describe("Account pool clock", () => {
  it("keeps its time between renders, and moves it once an expiry has passed", async () => {
    const start = Date.parse("2026-01-01T00:00:00Z");
    const accountsUntil = (...seconds: number[]) => seconds.map((s) => ({
      quota: { scope: "account" as const, scopeId: "a", state: "ok" as const, source: "adapter-query" as const, checkedAt: new Date(start).toISOString(), resetsAt: new Date(start + s * 1000).toISOString() },
    }));
    const realNow = Date.now;
    let shown = 0;
    function Clock({ accounts }: { accounts: ReturnType<typeof accountsUntil> }) {
      shown = (useAccountPoolExpiryClock(accounts) - start) / 1000;
      return null;
    }
    try {
      await withHost(async (_host, render) => {
        const at = async (seconds: number, accounts: ReturnType<typeof accountsUntil>) => {
          Date.now = () => start + seconds * 1000;
          await render(<Clock accounts={accounts} />);
          return shown;
        };
        assert.equal(await at(0, accountsUntil(5)), 0);
        assert.equal(await at(4, accountsUntil(5)), 0, "nothing expired yet, not even with new accounts");
        assert.equal(await at(5, accountsUntil(5)), 5);
        assert.equal(await at(9, accountsUntil(8, 500)), 9, "an account that arrives already expired counts as expired");
        assert.equal(await at(38, accountsUntil(500)), 9);
        assert.equal(await at(39, accountsUntil(500)), 39, "quotas of other kinds are never more than 30 s behind");
      });
    } finally {
      Date.now = realNow;
    }
  });
});
