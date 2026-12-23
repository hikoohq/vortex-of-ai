import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { deepEqualSlice } from "./page-draft-state.js";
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

async function withList(run: (host: FakeElement, render: (node: React.ReactNode) => Promise<void>) => Promise<void>) {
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
    await withList(async (host, render) => {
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

  it("gives skipped cells the height of the drawn ones, in long lists only", async () => {
    const list = (count: number) => (
      <WorkbenchList mode="split" items={Array.from({ length: count }, (_, i) => `k${i}`)} getKey={(key) => key} card={(key) => ({ title: key })} />
    );
    await withList(async (host, render) => {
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
