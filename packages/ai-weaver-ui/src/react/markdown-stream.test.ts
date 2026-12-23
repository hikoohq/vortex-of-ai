import * as assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { normalizeMarkdownText, renderMarkdownTail, renderMarkdownToFragment } from "../markdown.js";
import { patchChildren } from "./patch-nodes.js";

/** Just enough DOM for the renderer and `patchChildren`. */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  constructor(readonly nodeName: string) {}
  get nextSibling(): MiniNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get lastElementChild(): MiniNode | null {
    return this.childNodes.filter((node) => node instanceof MiniElement).at(-1) ?? null;
  }
  insert(node: MiniNode, at: number): void {
    const added = node.nodeName === "#fragment" ? node.childNodes.splice(0) : [node];
    for (const child of added) child.parentNode?.childNodes.splice(child.parentNode.childNodes.indexOf(child), 1);
    for (const child of added) child.parentNode = this;
    this.childNodes.splice(at, 0, ...added);
  }
  appendChild<T extends MiniNode>(node: T): T { this.insert(node, this.childNodes.length); return node; }
  append(...nodes: MiniNode[]): void { for (const node of nodes) this.appendChild(node); }
  removeChild(node: MiniNode): void { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; }
  replaceChild(next: MiniNode, old: MiniNode): void { const at = this.childNodes.indexOf(old); this.removeChild(old); this.insert(next, at); }
  cloneNode(_deep: false): MiniNode { return new MiniNode(this.nodeName); }
  html(): string { return this.childNodes.map((node) => node.html()).join(""); }
  isEqualNode(other: MiniNode): boolean { return this.nodeName === other.nodeName && this.html() === other.html(); }
}
class MiniText extends MiniNode {
  constructor(public data: string) { super("#text"); }
  appendData(more: string): void { this.data += more; }
  override cloneNode(): MiniText { return new MiniText(this.data); }
  override html(): string { return this.data.replaceAll("<", "&lt;"); }
}
class MiniElement extends MiniNode {
  className = ""; title = ""; type = ""; start = 1; href = ""; target = ""; rel = "";
  disabled = false; checked = false; defaultChecked = false;
  dataset: Record<string, string> = {}; style: Record<string, string> = {};
  classList = { add: (name: string) => { this.className += ` ${name}`; } };
  set textContent(value: string) { this.childNodes = []; if (value) this.appendChild(new MiniText(value)); }
  get textContent(): string { return this.childNodes.map((node) => (node instanceof MiniText ? node.data : (node as MiniElement).textContent)).join(""); }
  matches(): boolean { return "mdCopyCode" in this.dataset && "copyState" in this.dataset; }
  setAttribute(name: string, value: string): void { this.dataset[`attr-${name}`] = value; }
  shell(): string {
    const { className, title, type, start, href, defaultChecked, dataset, style } = this;
    return JSON.stringify([this.nodeName, className, title, type, start, href, defaultChecked, dataset, style]);
  }
  override cloneNode(): MiniElement {
    const { className, title, type, start, href, defaultChecked } = this;
    return Object.assign(new MiniElement(this.nodeName), { className, title, type, start, href, defaultChecked, dataset: { ...this.dataset }, style: { ...this.style } });
  }
  override html(): string { return `<${this.shell()}>${super.html()}</>`; }
  override isEqualNode(other: MiniNode): boolean { return this.html() === other.html(); }
}

const globals = { document: undefined, HTMLElement: undefined, Text: undefined } as Record<string, unknown>;
before(() => {
  for (const key of Object.keys(globals)) globals[key] = (globalThis as Record<string, unknown>)[key];
  Object.assign(globalThis, {
    HTMLElement: MiniElement,
    Text: MiniText,
    document: {
      createDocumentFragment: () => new MiniNode("#fragment"),
      createElement: (tag: string) => new MiniElement(tag),
      createTextNode: (text: string) => new MiniText(text),
    },
  });
});
after(() => { Object.assign(globalThis, globals); });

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
});
