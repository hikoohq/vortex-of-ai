import * as assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  FakeDocument,
  FakeElement,
  FakeNode,
  installFakeDom,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import { normalizeMarkdownText, renderMarkdownTail, renderMarkdownToFragment } from "../markdown.js";
import { MarkdownContent } from "./markdown.js";
import { patchChildren } from "./patch-nodes.js";

/** Thin snapshot subclass extending the shared FakeNode/FakeElement for `patchChildren` & `MarkdownContent`. */
function attachSnapshotNodeMethods(target: FakeNode): void {
  const rec = target as unknown as Record<string, unknown>;
  Object.defineProperty(rec, "lastElementChild", {
    get: () => target.childNodes.filter((n) => n instanceof MiniElement).at(-1) ?? null,
    configurable: true,
  });
  rec.append = (...nodes: FakeNode[]) => {
    for (const node of nodes) target.appendChild(node);
  };
  rec.replaceChild = (next: FakeNode, old: FakeNode) => {
    const at = target.childNodes.indexOf(old);
    if (at < 0) return old;
    old.parentNode = null;
    next.remove();
    next.parentNode = target;
    target.childNodes[at] = next;
    return old;
  };
  const origInsertBefore = target.insertBefore.bind(target);
  target.insertBefore = <T extends FakeNode>(child: T, ref: FakeNode | null): T => {
    if (child.nodeType === 11) {
      const added = child.childNodes.splice(0);
      for (const item of added) item.parentNode = target;
      const at = ref ? target.childNodes.indexOf(ref) : -1;
      if (at < 0 || at >= target.childNodes.length) {
        for (const item of added) target.childNodes.push(item);
      } else {
        const tail = target.childNodes.splice(at);
        for (const item of added) target.childNodes.push(item);
        for (const item of tail) target.childNodes.push(item);
      }
      return child;
    }
    return origInsertBefore(child, ref);
  };
}

interface SnapshotNode extends FakeNode {
  html(): string;
  cloneNode(deep?: boolean): SnapshotNode;
  isEqualNode(other: SnapshotNode): boolean;
}

class MiniNode extends FakeNode implements SnapshotNode {
  declare childNodes: SnapshotNode[];
  constructor(nodeName: string, nodeType = 11, ownerDocument: FakeDocument | null = null) {
    super(nodeType, nodeName, ownerDocument);
    attachSnapshotNodeMethods(this);
  }
  cloneNode(_deep = false): MiniNode { return new MiniNode(this.nodeName, this.nodeType, this.ownerDocument); }
  html(): string { return this.childNodes.map((node) => node.html()).join(""); }
  isEqualNode(other: SnapshotNode): boolean { return this.nodeName === other.nodeName && this.html() === other.html(); }
}

class MiniText extends MiniNode {
  constructor(data: string, ownerDocument: FakeDocument | null = null) {
    super("#text", 3, ownerDocument);
    this.nodeValue = data;
  }
  get data(): string { return this.nodeValue; }
  set data(value: string) { this.nodeValue = value; }
  appendData(more: string): void { this.nodeValue += more; }
  override cloneNode(): MiniText { return new MiniText(this.nodeValue, this.ownerDocument); }
  override html(): string { return this.nodeValue.replaceAll("<", "&lt;"); }
}

class MiniElement extends FakeElement implements SnapshotNode {
  declare childNodes: SnapshotNode[];
  title = ""; start = 1; href = ""; target = ""; rel = ""; defaultChecked = false;
  constructor(tag: string, ownerDocument: FakeDocument | null = null, namespaceURI = "http://www.w3.org/1999/xhtml") {
    super(tag, ownerDocument, namespaceURI);
    attachSnapshotNodeMethods(this);
    Object.defineProperty(this, "textContent", {
      get: () => this.childNodes.map((node) => (node instanceof MiniText ? node.data : node.textContent)).join(""),
      set: (value: string) => {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes.length = 0;
        if (value) this.appendChild(new MiniText(value, this.ownerDocument));
      },
      configurable: true,
    });
  }
  override matches(): boolean { return "mdCopyCode" in this.dataset && "copyState" in this.dataset; }
  override setAttribute(name: string, value: string): void {
    super.setAttribute(name, value);
    this.dataset[`attr-${name}`] = String(value);
  }
  override removeAttribute(name: string): void {
    super.removeAttribute(name);
    delete this.dataset[`attr-${name}`];
  }
  shell(): string {
    const { className, title, type, start, href, defaultChecked, dataset, style } = this;
    const styleProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(style)) if (typeof v !== "function") styleProps[k] = v;
    return JSON.stringify([this.tagName.toLowerCase(), className, title, type, start, href, defaultChecked, dataset, styleProps]);
  }
  cloneNode(): MiniElement {
    const { className, title, type, start, href, defaultChecked, style } = this;
    const clone = new MiniElement(this.tagName.toLowerCase(), this.ownerDocument, this.namespaceURI);
    Object.assign(clone, { className, title, type, start, href, defaultChecked, dataset: { ...this.dataset } });
    for (const [k, v] of Object.entries(style)) if (typeof v !== "function") clone.style[k] = v;
    return clone;
  }
  html(): string {
    return `<${this.shell()}>${(this.childNodes as SnapshotNode[]).map((node) => node.html()).join("")}</>`;
  }
  isEqualNode(other: SnapshotNode): boolean { return this.html() === other.html(); }
}

type MiniDoc = FakeDocument;

let restoreDom: (() => void) | null = null;
before(() => {
  const { doc, window: win, restore } = installFakeDom();
  restoreDom = restore;
  class MiniIFrame extends MiniElement {}
  doc.createDocumentFragment = () => new MiniNode("#fragment", 11, doc);
  doc.createElement = (tag: string) => new MiniElement(tag, doc);
  doc.createElementNS = (ns: string, tag: string) => new MiniElement(tag, doc, ns);
  doc.createTextNode = (text: string) => new MiniText(String(text), doc);
  doc.documentElement = new MiniElement("html", doc);
  doc.body = new MiniElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  doc.replaceChildren(doc.documentElement);
  doc.activeElement = doc.body;
  Object.assign(win, { Node: FakeNode, Element: MiniElement, HTMLElement: MiniElement, HTMLIFrameElement: MiniIFrame, SVGElement: MiniElement, Text: MiniText });
  Object.assign(globalThis, { Node: FakeNode, Element: MiniElement, HTMLElement: MiniElement, HTMLIFrameElement: MiniIFrame, SVGElement: MiniElement, Text: MiniText });
});
after(() => { restoreDom?.(); restoreDom = null; });

const full = (text: string) => (renderMarkdownToFragment(text) as unknown as MiniNode).html();
const nodesOf = (fragment: DocumentFragment) => Array.from(fragment.childNodes);

const DOCS = [
  "# 标题\n\n第一段 **粗体** 和 `代码`\n第二行\n\n- 一\n- 二\n  - 三\n  续行\n\n1. a\n\n2. b\n3. c\n结束段",
  "```ts\nconst a = 1;\n\nconst b = [1, 2];\n```\n后文\n\n    缩进代码\n\n    还有\n段落\n---\n> 引用\n> - 列表\n\n尾",
  "| a | b |\n| --- | :-: |\n| 1 | 2 |\n| 3 | 4 |\n\na | b\n--- | ---\nx | y\n普通 | 段落\n\n没有闭合\n\n~~~js\nlet x;\n\n# 不是标题",
  "一\r\n二\r\n\r\n- [ ] 待办\r\n- [x] 完成\r\n\r\n三 *x _y [z\r\n\r\n#### 四",
];

describe("Markdown for streamed text", () => {
  it("renders only what follows the settled part and still equals a full render at every length", () => {
    for (const doc of DOCS) {
      const host = new MiniElement("div");
      let settled = { text: "", nodes: 0 };
      for (let length = 1; length <= doc.length; length += 1) {
        const source = normalizeMarkdownText(doc.slice(0, length));
        assert.ok(source.startsWith(settled.text));
        const tail = renderMarkdownTail(source.slice(settled.text.length));
        patchChildren(host as unknown as Node, settled.nodes, nodesOf(tail.fragment));
        settled = { text: source.slice(0, settled.text.length + tail.settledChars), nodes: settled.nodes + tail.settledNodes };
        const shown = host.childNodes.map((node) => node.html()).join("");
        assert.equal(shown, full(doc.slice(0, length)), JSON.stringify(doc.slice(0, length)));
      }
      assert.ok(settled.nodes > 0, "a finished document has settled blocks");
    }
  });

  it("does not settle a block that the next line can still change", () => {
    assert.equal(renderMarkdownTail("第一段\n\na | b").settledNodes, 0);
    assert.equal(renderMarkdownTail("第一段\n\na | b\n---").settledNodes, 0);
    assert.deepEqual({ ...renderMarkdownTail("第一段\n\na | b\n---\n"), fragment: null }, { fragment: null, settledChars: 5, settledNodes: 1 });
  });

  it("keeps the nodes of a growing code block, list and table", () => {
    for (const [first, second] of [
      ["```ts\nconst a = 1;\nconst", "```ts\nconst a = 1;\nconst b = 2;\n```"],
      ["- 一\n- 二", "- 一\n- 二二\n- 三"],
      ["| a | b |\n| --- | --- |\n| 1 | 2 |", "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |"],
    ]) {
      const host = new MiniElement("div");
      patchChildren(host as unknown as Node, 0, nodesOf(renderMarkdownToFragment(first)));
      const block = host.childNodes[0];
      const inner = block.childNodes[0];
      patchChildren(host as unknown as Node, 0, nodesOf(renderMarkdownToFragment(second)));
      assert.equal(host.childNodes[0], block);
      assert.equal(block.childNodes[0], inner);
      assert.equal(host.childNodes.map((node) => node.html()).join(""), full(second));
    }
  });

  it("keeps a copy button that is showing its result", () => {
    const host = new MiniElement("div");
    patchChildren(host as unknown as Node, 0, nodesOf(renderMarkdownToFragment("```\na")));
    const button = host.childNodes[0].childNodes[0].childNodes[1] as MiniElement;
    button.dataset.copyState = "copied";
    patchChildren(host as unknown as Node, 0, nodesOf(renderMarkdownToFragment("```\na\nb")));
    assert.equal(host.childNodes[0].childNodes[0].childNodes[1], button);
    assert.equal((host.childNodes[0] as MiniElement).textContent.endsWith("a\nb"), true);
  });

  it("stays fast on one very long line with unmatched delimiters", () => {
    for (const piece of [" _x", " *x", " [a", "\u001b[32mok\u001b[0m "]) {
      const started = performance.now();
      renderMarkdownToFragment(piece.repeat(20_000) + "](");
      // Was 1 to 3 seconds when every delimiter searched the rest of the line again.
      assert.ok(performance.now() - started < 500, `${JSON.stringify(piece)} took ${performance.now() - started} ms`);
    }
  });

  it("#169 patchChildren mounts >130,000 nodes in a single pass without RangeError call stack overflow", () => {
    const count = 135_000;
    const host = new MiniElement("div");
    const nodes: MiniNode[] = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const p = new MiniElement("p");
      p.textContent = String(i);
      nodes[i] = p;
    }
    patchChildren(host as unknown as Node, 0, nodes as unknown as readonly Node[]);
    assert.equal(host.childNodes.length, count);
    assert.equal((host.childNodes[0] as MiniElement).textContent, "0");
    assert.equal((host.childNodes[count - 1] as MiniElement).textContent, String(count - 1));
  });

  it("#169 MarkdownContent resets settled blocks when switching documents sharing a settled prefix across GFM tables, indented code blocks, and loose lists, while still reusing settled DOM nodes on pure streaming append", async () => {
    const container = (document as unknown as MiniDoc).createElement("div");
    (document as unknown as MiniDoc).body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      const renderDoc = async (text: string) => {
        await act(async () => {
          root.render(createElement(MarkdownContent, { text }));
        });
        const host = container.childNodes[0] as MiniElement;
        assert.ok(host, "MarkdownContent must mount host div");
        return host;
      };
      const shownHtml = (host: MiniElement) => host.childNodes.map((n) => n.html()).join("");

      // 1. GFM table settled in doc A, then switched to doc B adding a table row at the boundary
      const tableDocA = "| a | b |\n| --- | --- |\n| 1 | 2 |\n普通段落\n第二行\n第三行";
      const tableDocB = "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |";
      let host = await renderDoc(tableDocA);
      assert.equal(shownHtml(host), full(tableDocA));
      host = await renderDoc(tableDocB);
      assert.equal(shownHtml(host), full(tableDocB), "switching to doc B extending table must keep a single intact table");

      // 2. Indented code block settled in doc A, then switched to doc B continuing code across blank line
      const codeDocA = "    const a = 1;\n\n普通段落\n第二行\n第三行";
      const codeDocB = "    const a = 1;\n\n    const b = 2;";
      host = await renderDoc(codeDocA);
      assert.equal(shownHtml(host), full(codeDocA));
      host = await renderDoc(codeDocB);
      assert.equal(shownHtml(host), full(codeDocB), "switching to doc B continuing indented code must merge into one code block");

      // 3. Loose list settled in doc A, then switched to doc B continuing the list across blank line
      const listDocA = "- one\n\n普通段落\n第二行\n第三行";
      const listDocB = "- one\n\n- two";
      host = await renderDoc(listDocA);
      assert.equal(shownHtml(host), full(listDocA));
      host = await renderDoc(listDocB);
      assert.equal(shownHtml(host), full(listDocB), "switching to doc B continuing loose list must merge into one list");

      // 4. Pure streaming append still reuses already settled DOM nodes in place
      const stream1 = "第一段\n\n第二段\n第三行\n第四行";
      const stream2 = `${stream1}\n第五行`;
      host = await renderDoc(stream1);
      assert.equal(shownHtml(host), full(stream1));
      const settledFirstNode = host.childNodes[0];
      assert.ok(settledFirstNode);
      host = await renderDoc(stream2);
      assert.equal(host.childNodes[0], settledFirstNode, "pure streaming append must reuse settled DOM nodes");
      assert.equal(shownHtml(host), full(stream2));
    } finally {
      await act(async () => { root.unmount(); });
      container.parentNode?.removeChild(container);
    }
  });
});
