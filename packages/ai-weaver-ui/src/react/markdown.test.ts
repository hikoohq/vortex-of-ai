import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "../i18n.js";
import {
  parseFileLink,
  parseRelativeDocLink,
  renderMarkdownToFragment,
  sanitizeExternalUrl,
  type FileLinkTarget,
} from "../markdown.js";

describe("ai-weaver-ui markdown link sanitization and file refs", () => {
  it("allows only http/https/mailto and blocks unsafe schemes or control chars", () => {
    assert.equal(sanitizeExternalUrl("https://example.com/a?x=1"), "https://example.com/a?x=1");
    assert.equal(sanitizeExternalUrl("mailto:team@example.com"), "mailto:team@example.com");
    assert.equal(sanitizeExternalUrl("javascript:alert(1)"), null);
    assert.equal(sanitizeExternalUrl("vbscript:msgbox(1)"), null);
    assert.equal(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(sanitizeExternalUrl("file:///etc/passwd"), null);
    assert.equal(sanitizeExternalUrl("https://example.com/\nfoo"), null);
  });

  it("parses file:// URLs into read-only display path and basename label", () => {
    assert.deepEqual(parseFileLink("file:///Users/alice/notes.md#L10-L20"), {
      path: "/Users/alice/notes.md#L10-L20",
      label: "notes.md#L10-L20",
    });
    assert.deepEqual(parseFileLink("file:///Users/a/%E6%96%87%E6%A1%A3.md"), {
      path: "/Users/a/文档.md",
      label: "文档.md",
    });
    assert.deepEqual(parseFileLink("file:///C:/repo/app.tsx#L4"), {
      path: "C:/repo/app.tsx#L4",
      label: "app.tsx#L4",
    });
    assert.equal(parseFileLink("file:///"), null);
    assert.equal(parseFileLink("file:///tmp/a\nb"), null);
  });

  it("normalizes safe relative docs/*.md links and rejects traversal or schemes", () => {
    assert.equal(parseRelativeDocLink("./docs/001-plan.md#sec"), "001-plan.md");
    assert.equal(parseRelativeDocLink("docs/002re-%E6%96%B9%E6%A1%88.md"), "002re-方案.md");
    assert.equal(parseRelativeDocLink("../secret.md"), null);
    assert.equal(parseRelativeDocLink("docs/sub/a.md"), null);
    assert.equal(parseRelativeDocLink("javascript:001.md"), null);
  });

  it("isolates code/links from appendText, degrades doc links without handler, and tags bare file://", () => {
    type FakeNode = { tag: string; className: string; text: string; dataset: Record<string, string>; title: string; children: FakeNode[]; appendChild(n: FakeNode): FakeNode };
    const mk = (tag: string, text = ""): FakeNode => {
      const node: FakeNode = { tag, className: "", text, dataset: {}, title: "", children: [], appendChild(n) { this.children.push(n); return n; } };
      Object.defineProperty(node, "textContent", { get: () => node.text, set: (v: string) => { node.text = v; } });
      return node;
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { createDocumentFragment: () => mk("#frag"), createElement: (t: string) => mk(t), createTextNode: (t: string) => mk("#text", t) };
    try {
      const decorated: string[] = [];
      const frag = renderMarkdownToFragment(
        "见 docs/001.md `docs/001.md` [docs/001.md](docs/001.md) file:///tmp/a.ts <script>x</script>",
        { docLinks: true, appendText: (p, t) => { decorated.push(t); p.appendChild(mk("#text", t) as unknown as Node); } },
      ) as unknown as FakeNode;
      const p = frag.children[0];
      assert.deepEqual(p.children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]), [
        ["code", "md-code"], ["button", "md-doc-link"], ["span", "md-file-ref"],
      ]);
      assert.equal(decorated.some((t) => t === "docs/001.md"), false);
      const readonly = renderMarkdownToFragment("[001](docs/001.md) [x](javascript:alert(1))") as unknown as FakeNode;
      assert.deepEqual(readonly.children[0].children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]), [
        ["span", "md-file-ref"], ["span", "md-blocked-link"],
      ]);
      const blocks = renderMarkdownToFragment(
        '```ts title="demo.ts"\nconst x = 1;\n```\n后文\n\n    cat docs/001.md\n\n段落\n    续行',
        { docLinks: true, appendText: (p, t) => { decorated.push(t); p.appendChild(mk("#text", t) as unknown as Node); } },
      ) as unknown as FakeNode;
      assert.deepEqual(blocks.children.map((n) => n.className), ["md-code-block", "md-p", "md-code-block", "md-p"]);
      assert.equal(blocks.children[0].children[0].className, "md-code-header");
      assert.equal(blocks.children[0].children[0].children[0].text, "ts");
      assert.equal(blocks.children[0].children[0].children[1].className, "md-code-copy");
      assert.equal(blocks.children[0].children[0].children[1].dataset.mdCopyCode, "");
      assert.equal(blocks.children[0].children[1].children[0].text, "const x = 1;");
      assert.equal(blocks.children[2].children[0].className, "md-code-header");
      assert.equal(blocks.children[2].children[0].children[1].className, "md-code-copy");
      assert.equal(blocks.children[2].children[1].children[0].text, "cat docs/001.md");
      assert.equal(decorated.some((t) => t.includes("cat docs/001.md")), false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("renders clickable file:// buttons with lossless path/#hash separation when enabled and keeps span fallback otherwise", () => {
    type FakeEl = {
      tag: string;
      type?: string;
      className: string;
      text: string;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      title: string;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      appendChild(n: FakeEl): FakeEl;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: () => void): void;
    };
    const mk = (tag: string, text = ""): FakeEl => {
      const node: FakeEl = {
        tag,
        className: "",
        text,
        dataset: {},
        attrs: {},
        title: "",
        children: [],
        listeners: {},
        appendChild(n) { this.children.push(n); return n; },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      };
      Object.defineProperty(node, "textContent", {
        get: () => (node.children.length > 0 ? node.children.map((c) => (c as unknown as { textContent: string }).textContent).join("") : node.text),
        set: (v: string) => { node.text = v; node.children = []; },
      });
      return node;
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createDocumentFragment: () => mk("#frag"),
      createElement: (t: string) => mk(t),
      createTextNode: (t: string) => mk("#text", t),
    };
    try {
      const md = "[设计稿](file:///tmp/a%23b.md#L10-L20) <file:///tmp/shot.png> file:///C:/repo/app.tsx#L4";
      const clicked: FileLinkTarget[] = [];
      const frag = renderMarkdownToFragment(md, { onFileLink: (f) => clicked.push(f) }) as unknown as FakeEl;
      const btns = frag.children[0].children.filter((n) => n.tag !== "#text");
      assert.deepEqual(btns.map((b) => [b.tag, b.className, b.dataset.filePath, b.dataset.fileHash ?? ""]), [
        ["button", "md-doc-link", "/tmp/a#b.md", "#L10-L20"],
        ["button", "md-doc-link", "/tmp/shot.png", ""],
        ["button", "md-doc-link", "C:/repo/app.tsx", "#L4"],
      ]);
      assert.equal(btns[0].attrs["aria-label"], "打开本地文件 /tmp/a#b.md#L10-L20");
      for (const b of btns) b.listeners.click?.[0]?.();
      assert.deepEqual(clicked, [
        { path: "/tmp/a#b.md", label: "设计稿", hash: "#L10-L20" },
        { path: "/tmp/shot.png", label: "shot.png" },
        { path: "C:/repo/app.tsx", label: "app.tsx#L4", hash: "#L4" },
      ]);
      const fallback = renderMarkdownToFragment(md) as unknown as FakeEl;
      assert.deepEqual(
        fallback.children[0].children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]),
        [["span", "md-file-ref"], ["span", "md-file-ref"], ["span", "md-file-ref"]],
      );
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });

  it("rejects remote/non-localhost file: hosts strictly by parsed hostname while preserving local/localhost/drive/POSIX/%23/#L2 links (W9-32)", () => {
    // Non-empty non-localhost hosts (including IP literals and Windows drive spoofing) must be rejected.
    for (const remoteUrl of [
      "file://nas/share/a.md",
      "file://nas/C:/share/a.md",
      "file://NAS/C:/share/a.md#L2",
      "file://127.0.0.1/tmp/a.md",
      "file://[::1]/tmp/a.md",
      "file://localhost./tmp/a.md",
      "file://fileserver.corp.local/docs/001.md",
    ]) {
      assert.equal(parseFileLink(remoteUrl), null, `remote host must be rejected: ${remoteUrl}`);
    }

    // Empty host, localhost (case-insensitive), Windows drive, POSIX, %23, #L2 keep original behavior.
    assert.deepEqual(parseFileLink("file:///tmp/a%23b.md#L2"), {
      path: "/tmp/a#b.md#L2",
      label: "a#b.md#L2",
    });
    assert.deepEqual(parseFileLink("file://localhost/tmp/a%23b.md#L2"), {
      path: "/tmp/a#b.md#L2",
      label: "a#b.md#L2",
    });
    assert.deepEqual(parseFileLink("file://LOCALHOST/C:/repo/a%23b.md#L2"), {
      path: "C:/repo/a#b.md#L2",
      label: "a#b.md#L2",
    });
    assert.deepEqual(parseFileLink("file:///C:/repo/app.tsx#L2"), {
      path: "C:/repo/app.tsx#L2",
      label: "app.tsx#L2",
    });
    assert.deepEqual(parseFileLink("file:/Users/alice/notes.md#L2"), {
      path: "/Users/alice/notes.md#L2",
      label: "notes.md#L2",
    });

    type FakeEl = {
      tag: string;
      type?: string;
      className: string;
      text: string;
      dataset: Record<string, string>;
      attrs: Record<string, string>;
      title: string;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      appendChild(n: FakeEl): FakeEl;
      setAttribute(k: string, v: string): void;
      addEventListener(type: string, fn: () => void): void;
    };
    const mk = (tag: string, text = ""): FakeEl => {
      const node: FakeEl = {
        tag,
        className: "",
        text,
        dataset: {},
        attrs: {},
        title: "",
        children: [],
        listeners: {},
        appendChild(n) { this.children.push(n); return n; },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
      };
      Object.defineProperty(node, "textContent", {
        get: () => (node.children.length > 0 ? node.children.map((c) => (c as unknown as { textContent: string }).textContent).join("") : node.text),
        set: (v: string) => { node.text = v; node.children = []; },
      });
      return node;
    };
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      createDocumentFragment: () => mk("#frag"),
      createElement: (t: string) => mk(t),
      createTextNode: (t: string) => mk("#text", t),
    };
    try {
      const clicked: FileLinkTarget[] = [];
      const md = [
        "[共享](file://nas/share/a.md)",
        "[盘符伪装](file://nas/C:/share/a.md#L2)",
        "<file://127.0.0.1/tmp/a.md>",
        "file://nas/docs/001.md",
        "[本机](file://localhost/tmp/a%23b.md#L2)",
      ].join(" ");
      const frag = renderMarkdownToFragment(md, {
        fileLinks: true,
        onFileLink: (f) => clicked.push(f),
      }) as unknown as FakeEl;
      const els = frag.children[0].children.filter((n) => n.tag !== "#text");
      assert.deepEqual(
        els.map((e) => [e.tag, e.className, e.dataset.filePath ?? "", e.dataset.fileHash ?? ""]),
        [
          ["span", "md-blocked-link", "", ""],
          ["span", "md-blocked-link", "", ""],
          ["span", "md-blocked-link", "", ""],
          ["span", "md-blocked-link", "", ""],
          ["button", "md-doc-link", "/tmp/a#b.md", "#L2"],
        ],
      );
      assert.match(els[0].title, /nas/);
      assert.match(els[1].title, /nas/);
      assert.match(els[2].title, /127\.0\.0\.1/);
      assert.match(els[3].title, /nas/);
      for (const el of els) el.listeners.click?.[0]?.();
      assert.deepEqual(clicked, [{ path: "/tmp/a#b.md", label: "本机", hash: "#L2" }]);

      // English locale tooltip must be clean English with zero CJK.
      const prevLocale = i18n.get();
      try {
        i18n.set("en");
        const enFrag = renderMarkdownToFragment("[share](file://nas/share/a.md)", { fileLinks: true }) as unknown as FakeEl;
        const enBlocked = enFrag.children[0].children[0];
        assert.equal(enBlocked.className, "md-blocked-link");
        assert.match(enBlocked.title, /nas/);
        assert.doesNotMatch(enBlocked.title, /[\u4e00-\u9fff]/);
      } finally {
        i18n.set(prevLocale);
      }
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
