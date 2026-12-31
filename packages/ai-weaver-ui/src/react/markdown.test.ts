import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseFileLink,
  parseRelativeDocLink,
  renderMarkdownToFragment,
  sanitizeExternalUrl,
  type FileLinkTarget,
} from "../markdown.js";
import { scanBareFileUrl, unescapeLinkDestination } from "../markdown-inline.js";

interface FakeMdEl {
  tag: string;
  type?: string;
  className: string;
  text: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  title: string;
  children: FakeMdEl[];
  listeners: Record<string, Array<() => void>>;
  appendChild(n: FakeMdEl): FakeMdEl;
  setAttribute(k: string, v: string): void;
  addEventListener(type: string, fn: () => void): void;
}

function withFakeMdDocument<T>(fn: (mk: (tag: string, text?: string) => FakeMdEl) => T): T {
  const mk = (tag: string, text = ""): FakeMdEl => {
    const node: FakeMdEl = {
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
    return fn(mk);
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
}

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
    withFakeMdDocument((mk) => {
      const decorated: string[] = [];
      const frag = renderMarkdownToFragment(
        "见 docs/001.md `docs/001.md` [docs/001.md](docs/001.md) file:///tmp/a.ts <script>x</script>",
        { docLinks: true, appendText: (p, t) => { decorated.push(t); p.appendChild(mk("#text", t) as unknown as Node); } },
      ) as unknown as FakeMdEl;
      const p = frag.children[0];
      assert.deepEqual(p.children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]), [
        ["code", "md-code"], ["button", "md-doc-link"], ["span", "md-file-ref"],
      ]);
      assert.equal(decorated.some((t) => t === "docs/001.md"), false);
      const readonly = renderMarkdownToFragment("[001](docs/001.md) [x](javascript:alert(1))") as unknown as FakeMdEl;
      assert.deepEqual(readonly.children[0].children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]), [
        ["span", "md-file-ref"], ["span", "md-blocked-link"],
      ]);
      const blocks = renderMarkdownToFragment(
        '```ts title="demo.ts"\nconst x = 1;\n```\n后文\n\n    cat docs/001.md\n\n段落\n    续行',
        { docLinks: true, appendText: (p, t) => { decorated.push(t); p.appendChild(mk("#text", t) as unknown as Node); } },
      ) as unknown as FakeMdEl;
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
    });
  });

  it("renders clickable file:// buttons with lossless path/#hash separation when enabled and keeps span fallback otherwise", () => {
    withFakeMdDocument(() => {
      const md = "[设计稿](file:///tmp/a%23b.md#L10-L20) <file:///tmp/shot.png> file:///C:/repo/app.tsx#L4";
      const clicked: FileLinkTarget[] = [];
      const frag = renderMarkdownToFragment(md, { onFileLink: (f) => clicked.push(f) }) as unknown as FakeMdEl;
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
      const fallback = renderMarkdownToFragment(md) as unknown as FakeMdEl;
      assert.deepEqual(
        fallback.children[0].children.filter((n) => n.tag !== "#text").map((n) => [n.tag, n.className]),
        [["span", "md-file-ref"], ["span", "md-file-ref"], ["span", "md-file-ref"]],
      );
    });
  });

  it("renders Windows backslash local image syntax as safe non-fetching placeholders (W5-16)", () => {
    withFakeMdDocument(() => {
      const md = [
        String.raw`![截图](C:\dir\file.png)`,
        String.raw`![括号](C:\dir\foo\(1\).png)`,
        String.raw`![尖括号](<C:\dir\a b.png>)`,
      ].join(" ");
      const frag = renderMarkdownToFragment(md) as unknown as FakeMdEl;
      const elems = frag.children[0].children.filter((n) => n.tag !== "#text");
      assert.deepEqual(
        elems.map((el) => [el.tag, el.className, el.text]),
        [
          ["span", "md-image-placeholder", "[图片：截图]"],
          ["span", "md-image-placeholder", "[图片：括号]"],
          ["span", "md-image-placeholder", "[图片：尖括号]"],
        ],
      );
      assert.equal(elems.some((el) => el.tag === "img"), false);
    });
  });

  it("W8-18: preserves paired parentheses in bare file:// links, leaves outer punctuation in prose, and unescapes Markdown destinations", () => {
    // Core capture: paired ASCII, full-width, nested, and trailing parens stay in file path; outer prose parens & punctuation stay outside
    assert.equal(scanBareFileUrl("file:///movies/clip(1).mp4", 0), "file:///movies/clip(1).mp4");
    assert.equal(scanBareFileUrl("file:///movies/视频（1）.mp4", 0), "file:///movies/视频（1）.mp4");
    assert.equal(scanBareFileUrl("file:///movies/clip(a(1)).mp4", 0), "file:///movies/clip(a(1)).mp4");
    assert.equal(scanBareFileUrl("file:///movies/clip(1)", 0), "file:///movies/clip(1)");
    assert.equal(scanBareFileUrl("file:///movies/clip(1,2).mp4", 0), "file:///movies/clip(1,2).mp4");
    assert.equal(scanBareFileUrl("file:///movies/视频（上，终版）.mp4", 0), "file:///movies/视频（上，终版）.mp4");
    const wrappedComma = "见 file:///movies/clip(1,2).mp4，下一段";
    const commaMatch = scanBareFileUrl(wrappedComma, wrappedComma.indexOf("file://"));
    assert.equal(commaMatch, "file:///movies/clip(1,2).mp4");
    assert.equal(wrappedComma.slice(wrappedComma.indexOf("file://") + commaMatch!.length), "，下一段");
    const wrappedAscii = "(见 file:///movies/clip(1).mp4).";
    const asciiMatch = scanBareFileUrl(wrappedAscii, wrappedAscii.indexOf("file://"));
    assert.equal(asciiMatch, "file:///movies/clip(1).mp4");
    assert.equal(wrappedAscii.slice(wrappedAscii.indexOf("file://") + asciiMatch!.length), ").");
    const wrappedFull = "（见 file:///movies/视频（1）.mp4。）";
    const fullMatch = scanBareFileUrl(wrappedFull, wrappedFull.indexOf("file://"));
    assert.equal(fullMatch, "file:///movies/视频（1）.mp4");
    assert.equal(wrappedFull.slice(wrappedFull.indexOf("file://") + fullMatch!.length), "。）");

    // Boundary 1: Markdown escaped parens resolve identically to unescaped and percent-encoded URLs (FileLinkTarget path/#hash intact)
    const escaped = parseFileLink(unescapeLinkDestination("file:///movies/my%20clip%20\\(1\\).mp4#t=5"));
    const encoded = parseFileLink("file:///movies/my%20clip%20%281%29.mp4#t=5");
    assert.deepEqual(escaped, { path: "/movies/my clip (1).mp4#t=5", label: "my clip (1).mp4#t=5" });
    assert.deepEqual(escaped, encoded);
    assert.deepEqual(parseFileLink(unescapeLinkDestination("file:///movies/clip\\(a\\(1\\)\\).mp4")), {
      path: "/movies/clip(a(1)).mp4",
      label: "clip(a(1)).mp4",
    });

    // Boundary 2: unsafe escaped schemes stay blocked while regular HTTPS URLs unescape cleanly
    assert.equal(sanitizeExternalUrl(unescapeLinkDestination("javascript:alert\\(1\\)")), null);
    assert.equal(
      sanitizeExternalUrl(unescapeLinkDestination("https://en.wikipedia.org/wiki/Foo_\\(bar\\)")),
      "https://en.wikipedia.org/wiki/Foo_(bar)",
    );
  });

  it("rejects non-localhost file: hosts by parsed hostname while keeping local/localhost/drive/POSIX/%23/#L2 (W9-32)", () => {
    for (const remoteUrl of [
      "file://nas/share/a.md",
      "file://nas/C:/share/a.md#L2",
      "file://127.0.0.1/tmp/a.md",
    ]) {
      assert.equal(parseFileLink(remoteUrl), null, `remote host must be rejected: ${remoteUrl}`);
    }

    assert.deepEqual(parseFileLink("file:///tmp/a%23b.md#L2"), { path: "/tmp/a#b.md#L2", label: "a#b.md#L2" });
    assert.deepEqual(parseFileLink("file://localhost/tmp/a%23b.md#L2"), { path: "/tmp/a#b.md#L2", label: "a#b.md#L2" });
    assert.deepEqual(parseFileLink("file://LOCALHOST/C:/repo/a%23b.md#L2"), { path: "C:/repo/a#b.md#L2", label: "a#b.md#L2" });
    assert.deepEqual(parseFileLink("file:/Users/alice/notes.md#L2"), { path: "/Users/alice/notes.md#L2", label: "notes.md#L2" });
  });
});
