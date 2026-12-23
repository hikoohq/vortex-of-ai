import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DESKTOP_APPROVAL_STALL_CODE,
  type HarnessMessage,
  type HarnessMessagePart,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import {
  applyTurnEventToLiveTurn,
  extractHarnessMessageMarkdown,
  groupTranscriptMessages,
  isCollapsibleToolActivityMessage,
  previewParts,
  resolveTranscriptLiveTurnIndex,
  segmentMessageParts,
  SessionTranscriptView,
  summarizeToolGroup,
} from "./SessionTranscriptView.js";

function toolMsg(
  id: string,
  name: string,
  opts: { status?: "pending" | "running" | "completed" | "error"; createdAt?: string; reasoning?: boolean } = {},
): HarnessMessage {
  return {
    id,
    role: "assistant",
    createdAt: opts.createdAt ?? "2026-12-04T10:00:00.000Z",
    parts: [
      ...(opts.reasoning ? [{ type: "reasoning" as const, text: "thinking..." }] : []),
      { type: "tool" as const, callId: `c-${id}`, name, status: opts.status ?? "completed", input: "ls", output: "ok" },
    ],
  };
}

function textMsg(id: string, role: "user" | "assistant" | "system", text: string): HarnessMessage {
  return { id, role, createdAt: "2026-12-04T10:00:00.000Z", parts: [{ type: "text", text }] };
}

describe("#9 SessionTranscriptView consecutive tool/reasoning grouping", () => {
  it("groups adjacent >=2 pure tool/reasoning assistant messages and leaves singletons unwrapped", () => {
    const messages: HarnessMessage[] = [
      textMsg("u1", "user", "fix bug"),
      toolMsg("a1", "Bash", { createdAt: "2026-12-04T10:00:01.000Z", reasoning: true }),
      toolMsg("a2", "Read", { createdAt: "2026-12-04T10:00:03.000Z" }),
      toolMsg("a3", "Bash", { createdAt: "2026-12-04T10:00:06.000Z", status: "error" }),
      textMsg("a4", "assistant", "Done!"),
      toolMsg("a5", "Read", { createdAt: "2026-12-04T10:00:09.000Z" }),
    ];

    const grouped = groupTranscriptMessages(messages);
    assert.equal(grouped.length, 4);
    assert.equal(grouped[0].kind, "message");
    assert.equal(grouped[1].kind, "tool-group");
    if (grouped[1].kind === "tool-group") {
      assert.equal(grouped[1].key, "a1");
      assert.equal(grouped[1].messages.length, 3);
      assert.equal(grouped[1].summary.toolCount, 3);
      assert.equal(grouped[1].summary.reasoningCount, 1);
      assert.equal(grouped[1].summary.errorCount, 1);
      assert.deepEqual(grouped[1].summary.toolCounts, [
        { name: "Bash", count: 2 },
        { name: "Read", count: 1 },
      ]);
      assert.equal(grouped[1].summary.firstCreatedAt, "2026-12-04T10:00:01.000Z");
      assert.equal(grouped[1].summary.lastCreatedAt, "2026-12-04T10:00:06.000Z");
    }
    assert.equal(grouped[2].kind, "message");
    assert.equal(grouped[2].key, "a4");
    // Trailing single tool message must NOT be wrapped into a 1-item group.
    assert.equal(grouped[3].kind, "message");
    assert.equal(grouped[3].key, "a5");
  });

  it("splits immediately on non-empty text or notice parts and never swallows empty-text-only messages", () => {
    const noticeMsg: HarnessMessage = {
      id: "n1",
      role: "assistant",
      parts: [
        { type: "tool", name: "Bash", status: "completed" },
        { type: "notice", level: "warn", text: "Tool interrupted" },
      ],
    };
    const blankOnly: HarnessMessage = {
      id: "b1",
      role: "assistant",
      parts: [{ type: "text", text: "   " }],
    };
    const mixedTextTool: HarnessMessage = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "tool", name: "Bash", status: "completed" },
        { type: "text", text: "Here is the result." },
      ],
    };

    assert.equal(isCollapsibleToolActivityMessage(noticeMsg), false);
    assert.equal(isCollapsibleToolActivityMessage(blankOnly), false);
    assert.equal(isCollapsibleToolActivityMessage(mixedTextTool), false);

    const grouped = groupTranscriptMessages([
      toolMsg("t1", "Bash"),
      toolMsg("t2", "Bash"),
      noticeMsg,
      toolMsg("t3", "Read"),
      mixedTextTool,
      toolMsg("t4", "Edit"),
      toolMsg("t5", "Edit"),
    ]);
    assert.deepEqual(
      grouped.map((g) => `${g.kind}:${g.key}`),
      ["tool-group:t1", "message:n1", "message:t3", "message:m1", "tool-group:t4"],
    );
  });

  it("keeps stable group keys on onLoadOlder prepend and handles 240+ consecutive steps in O(N)", () => {
    const page1 = [toolMsg("m10", "Bash"), toolMsg("m11", "Read"), textMsg("m12", "assistant", "Summary")];
    const g1 = groupTranscriptMessages(page1);
    const prepended = [textMsg("m01", "user", "earlier"), textMsg("m02", "assistant", "earlier reply"), ...page1];
    const g2 = groupTranscriptMessages(prepended);
    assert.equal(g1[0].key, "m10");
    assert.equal(g2[2].key, "m10");

    const huge = Array.from({ length: 240 }, (_, i) =>
      toolMsg(`bulk-${i}`, i % 3 === 0 ? "Bash" : i % 3 === 1 ? "Read" : "Edit", {
        status: i === 239 ? "error" : "completed",
      }),
    );
    const groupedHuge = groupTranscriptMessages(huge);
    assert.equal(groupedHuge.length, 1);
    assert.equal(groupedHuge[0].kind, "tool-group");
    const summary = summarizeToolGroup(huge);
    assert.equal(summary.messageCount, 240);
    assert.equal(summary.toolCount, 240);
    assert.equal(summary.errorCount, 1);
  });
});

describe("folded long user messages", () => {
  it("render only their beginning until they are opened", () => {
    const file: HarnessMessagePart = { type: "file", filename: "a.png" };
    const parts: HarnessMessagePart[] = [file, { type: "text", text: "一".repeat(1500) }, { type: "text", text: "二".repeat(90_000) }, { type: "text", text: "三" }];
    const preview = previewParts(parts);
    assert.deepEqual(preview.map((part) => (part.type === "text" ? part.text.length : part.type)), ["file", 1500, 500]);
    assert.equal(parts[2].type === "text" && parts[2].text.length, 90_000);
  });
});

describe("#7/#12 SessionTranscriptView Markdown extraction and anchored liveTurn ordering", () => {
  it("extracts raw Markdown from text parts while skipping tool/reasoning/file parts", () => {
    const md = extractHarnessMessageMarkdown([
      { type: "reasoning", text: "internal thoughts" },
      { type: "text", text: "# Title\n\n```ts\nconst x = 1;\n```" },
      { type: "tool", callId: "c1", name: "Read", status: "completed", input: "a.ts" },
      { type: "text", text: "Second paragraph" },
      { type: "text", text: "   " },
    ]);
    assert.equal(md, "# Title\n\n```ts\nconst x = 1;\n```\n\nSecond paragraph");
  });

  it("anchors liveTurn after anchorMessageId or before trailing interjection user messages", () => {
    const u1: HarnessMessage = {
      id: "u1",
      role: "user",
      createdAt: "2026-12-15T10:00:00.000Z",
      parts: [{ type: "text", text: "first question" }],
    };
    const u2: HarnessMessage = {
      id: "u2",
      role: "user",
      createdAt: "2026-12-15T10:00:08.000Z",
      parts: [{ type: "text", text: "interjection while thinking" }],
    };
    const grouped = groupTranscriptMessages([u1, u2]);

    assert.equal(
      resolveTranscriptLiveTurnIndex(grouped, {
        messageId: "turn-1",
        anchorMessageId: "u1",
        createdAt: "2026-12-15T10:00:01.000Z",
        parts: [],
        status: "running",
      }),
      1,
    );

    assert.equal(
      resolveTranscriptLiveTurnIndex(grouped, {
        messageId: "turn-1",
        createdAt: "2026-12-15T10:00:02.000Z",
        parts: [],
        status: "running",
      }),
      1,
    );

    assert.equal(
      resolveTranscriptLiveTurnIndex(grouped, {
        messageId: "turn-2",
        createdAt: "2026-12-15T10:00:10.000Z",
        parts: [],
        status: "running",
      }),
      2,
    );
  });

  it("preserves anchor fields, streamed parts on duplicate turn-started, and ignores stale terminal events (B09)", () => {
    const existing = {
      messageId: "next-turn",
      anchorSeq: 5,
      anchorMessageId: "u5",
      createdAt: "2026-12-15T10:00:01.000Z",
      parts: [{ type: "text" as const, text: "hello streamed" }],
      status: "running" as const,
    };
    // Duplicate turn-started for the same turn preserves existing parts and anchor
    const dupStarted = applyTurnEventToLiveTurn(existing, { type: "turn-started", messageId: "next-turn" });
    assert.equal(dupStarted?.anchorSeq, 5);
    assert.equal(dupStarted?.anchorMessageId, "u5");
    assert.equal(dupStarted?.createdAt, "2026-12-15T10:00:01.000Z");
    assert.deepEqual(dupStarted?.parts, [{ type: "text", text: "hello streamed" }]);

    // Stale turn-completed from previous turn must NOT clobber current turn
    const afterStaleComplete = applyTurnEventToLiveTurn(existing, {
      type: "turn-completed",
      result: { messageId: "prev-turn", nativeSessionId: "s1", accepted: true, complete: true, text: "old" },
    });
    assert.equal(afterStaleComplete, existing);

    // Stale turn-failed from previous turn must NOT clobber current turn
    const afterStaleFailed = applyTurnEventToLiveTurn(existing, {
      type: "turn-failed",
      messageId: "prev-turn",
      error: "old error",
    });
    assert.equal(afterStaleFailed, existing);

    // Pending placeholder still accepts incoming terminal event cleanly
    const fromPending = applyTurnEventToLiveTurn(
      { messageId: "pending", anchorSeq: 2, parts: [], status: "running" },
      {
        type: "turn-completed",
        result: { messageId: "real-turn", nativeSessionId: "s1", accepted: true, complete: true, text: "done" },
      },
    );
    assert.equal(fromPending?.messageId, "real-turn");

    const fresh = applyTurnEventToLiveTurn(null, { type: "turn-started", messageId: "m2" });
    assert.ok(fresh?.createdAt && Number.isFinite(Date.parse(fresh.createdAt)));
  });
});

describe("Wave A part-level & liveTurn tool folding", () => {
  it("folds 5 consecutive liveTurn tool calls and 14 history tool calls (incl. 1 error) followed by final text", () => {
    const liveParts: HarnessMessagePart[] = [
      { type: "tool", callId: "t1", name: "Read", status: "completed" },
      { type: "tool", callId: "t2", name: "Read", status: "completed" },
      { type: "tool", callId: "t3", name: "Grep", status: "completed" },
      { type: "tool", callId: "t4", name: "Edit", status: "running" },
      { type: "tool", callId: "t5", name: "Bash", status: "pending" },
    ];
    const liveSegments = segmentMessageParts(liveParts);
    assert.equal(liveSegments.length, 1);
    assert.equal(liveSegments[0]?.kind, "activity-group");
    if (liveSegments[0]?.kind === "activity-group") {
      assert.equal(liveSegments[0].startIndex, 0);
      assert.equal(liveSegments[0].toolCount, 5);
      assert.equal(liveSegments[0].completedToolCount, 3);
      assert.equal(liveSegments[0].runningToolCount, 2);
    }

    const liveHtml = renderToStaticMarkup(
      createElement(SessionTranscriptView, {
        messages: [],
        liveTurn: { messageId: "live-1", parts: liveParts, status: "running" },
      }),
    );
    assert.match(liveHtml, /正在调用工具（已完成 3 \/ 共 5 个）/);
    assert.match(liveHtml, /data-part-group-key="live-1:part-group:0"/);
    assert.match(liveHtml, /data-open="false"/);

    // Streaming delta appended to the same activity run keeps identical startIndex & fold key
    const livePartsNext: HarnessMessagePart[] = [
      ...liveParts,
      { type: "tool", callId: "t6", name: "Bash", status: "running" },
    ];
    const nextSegments = segmentMessageParts(livePartsNext);
    assert.equal(nextSegments.length, 1);
    assert.equal(nextSegments[0]?.kind, "activity-group");
    if (nextSegments[0]?.kind === "activity-group") {
      assert.equal(nextSegments[0].startIndex, 0);
      assert.equal(nextSegments[0].toolCount, 6);
    }

    // History message with 14 consecutive tool calls (1 error) + final text
    const historyParts: HarnessMessagePart[] = [
      ...Array.from({ length: 14 }, (_, idx) => ({
        type: "tool" as const,
        callId: `h-${idx}`,
        name: idx % 2 === 0 ? "Read" : "Bash",
        status: (idx === 7 ? "error" : "completed") as "error" | "completed",
      })),
      { type: "text", text: "最终答复已完成。" },
    ];
    const historySegments = segmentMessageParts(historyParts);
    assert.equal(historySegments.length, 2);
    assert.equal(historySegments[0]?.kind, "activity-group");
    assert.equal(historySegments[1]?.kind, "part");
    if (historySegments[0]?.kind === "activity-group") {
      assert.equal(historySegments[0].toolCount, 14);
      assert.equal(historySegments[0].errorCount, 1);
    }

    const historyHtml = renderToStaticMarkup(
      createElement(SessionTranscriptView, {
        messages: [{ id: "hist-1", role: "assistant", parts: historyParts }],
      }),
    );
    assert.match(historyHtml, /已调用 14 个工具/);
    assert.match(historyHtml, /1 项失败/);
    assert.match(historyHtml, /sp-markdown--chat spt-text/);
    assert.match(historyHtml, /data-has-error="true"/);
    assert.equal(extractHarnessMessageMarkdown(historyParts), "最终答复已完成。");

    // Single pure-activity message with >= 2 tools also groups at message level
    const singleMultiTool: HarnessMessage = {
      id: "multi-1",
      role: "assistant",
      parts: [
        { type: "tool", callId: "m1", name: "Read", status: "completed" },
        { type: "tool", callId: "m2", name: "Edit", status: "completed" },
      ],
    };
    const groupedSingle = groupTranscriptMessages([singleMultiTool]);
    assert.equal(groupedSingle.length, 1);
    assert.equal(groupedSingle[0]?.kind, "tool-group");
  });

  it("preserves user-expanded fold state when a pure-tool liveTurn moves into history tool-group and collapses cleanly on click", async () => {
    const parts: HarnessMessagePart[] = [
      { type: "tool", callId: "t1", name: "Read", status: "completed", input: "a.ts", output: "ok" },
      { type: "tool", callId: "t2", name: "Edit", status: "completed", input: "a.ts", output: "ok" },
    ];
    await withMiniDom(async ({ container, root, reactProps }) => {
      // 1) Mount as liveTurn -> collapsed by default
      await act(async () => {
        root.render(
          createElement(SessionTranscriptView, {
            messages: [],
            liveTurn: { messageId: "turn-99", parts, status: "running" },
          }),
        );
      });
      const liveFold = container.findAll((el) => el.getAttribute("data-part-group-key") === "turn-99:part-group:0")[0];
      assert.ok(liveFold, "expected live part-group fold");
      assert.equal(liveFold.getAttribute("data-open"), "false");

      // 2) User expands the live fold
      const liveBtn = liveFold.findAll((el) => el.tagName === "BUTTON")[0]!;
      await act(async () => {
        (reactProps(liveBtn).onClick as () => void)();
      });
      assert.equal(liveFold.getAttribute("data-open"), "true");

      // 3) Same pure-tool message transitions into history messages (wrapped as tool-group) -> must stay expanded!
      await act(async () => {
        root.render(
          createElement(SessionTranscriptView, {
            messages: [{ id: "turn-99", role: "assistant", parts }],
            liveTurn: null,
          }),
        );
      });
      const histGroup = container.findAll((el) => el.getAttribute("data-tool-group-key") === "turn-99")[0];
      assert.ok(histGroup, "expected history tool-group");
      assert.equal(histGroup.getAttribute("data-open"), "true", "expanded live pure-tool group must remain open in history");

      // 4) Clicking the history group button collapses it cleanly on the first click
      const histBtn = histGroup.findAll((el) => el.className.includes("spt-tool-group-btn"))[0]!;
      await act(async () => {
        (reactProps(histBtn).onClick as () => void)();
      });
      assert.equal(histGroup.getAttribute("data-open"), "false", "single click must collapse inherited open tool-group");
    });
  });

  it("redraws only the parts of a running turn that changed", async () => {
    let finishedDraws = 0;
    const finished: HarnessMessagePart = {
      type: "tool",
      callId: "t1",
      name: "Read",
      status: "completed",
      get title() {
        finishedDraws += 1;
        return "a.ts";
      },
    };
    let liveTurn = {
      messageId: "turn-1",
      status: "running" as const,
      parts: [
        finished,
        { type: "notice", text: "分隔" },
        { type: "tool", callId: "t2", name: "Bash", status: "completed" },
        { type: "tool", callId: "t3", name: "Bash", status: "running" },
      ] as HarnessMessagePart[],
    };
    await withMiniDom(async ({ container, root }) => {
      const render = () =>
        act(async () => {
          root.render(
            createElement(SessionTranscriptView, { messages: [], liveTurn, onOpenDesktop: () => undefined, onInterrupt: () => undefined }),
          );
        });
      const groupTitle = () => {
        const text = (node: MiniNode): string => (node instanceof MiniText ? node.nodeValue : node.childNodes.map(text).join("") || (node as unknown as { textContent?: string }).textContent || "");
        return text(container.findAll((el) => el.className === "spt-tool-group-title")[0]!);
      };
      await render();
      const drawsAfterMount = finishedDraws;
      assert.ok(drawsAfterMount > 0);
      const titleBefore = groupTitle();

      liveTurn = applyTurnEventToLiveTurn(liveTurn, {
        type: "tool-update",
        messageId: "turn-1",
        callId: "t3",
        name: "Bash",
        status: "completed",
      }) as typeof liveTurn;
      await render();
      assert.notEqual(groupTitle(), titleBefore, "a finished step updates the summary of its group");
      assert.equal(finishedDraws, drawsAfterMount, "a step that did not change is not drawn again");
    });
  });
});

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
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener() {}
  removeEventListener() {}
  findAll(pred: (el: MiniEl) => boolean): MiniEl[] {
    const out: MiniEl[] = [];
    const walk = (n: MiniNode) => {
      if (n instanceof MiniEl && pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }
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
  createElementNS(_ns: string, tag: string) { return new MiniEl(tag, this); }
  createTextNode(text: string) { return new MiniText(text, this); }
  addEventListener() {}
  removeEventListener() {}
}

async function withMiniDom(
  fn: (ctx: {
    container: MiniEl;
    root: ReturnType<typeof createRoot>;
    reactProps: (el: MiniEl) => Record<string, unknown>;
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "SVGElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, unknown>();
  for (const k of keys) if (k in g) saved.set(k, g[k]);

  class MiniIFrame extends MiniEl {}
  const doc = new MiniDoc();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const cancelRaf = (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const win = {
    document: doc,
    Node: MiniNode,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrame,
    SVGElement: MiniEl,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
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
  g.SVGElement = MiniEl;
  g.requestAnimationFrame = raf;
  g.cancelAnimationFrame = cancelRaf;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  const reactProps = (el: MiniEl) => {
    const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
    return k ? ((el as unknown as Record<string, unknown>)[k] as Record<string, unknown>) : {};
  };
  const root = createRoot(container as unknown as Element);
  try {
    await fn({ container, root, reactProps });
  } finally {
    await act(async () => { root.unmount(); });
    for (const k of keys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  }
}

describe("Wave C2 Module 7 desktop approval-stall notice lifecycle and recovery card", () => {
  it("deduplicates repeated stall notices, strips on progress/close/settlement, and ignores foreign or post-settlement events", () => {
    let live = applyTurnEventToLiveTurn(null, { type: "turn-started", messageId: "desk-1" });
    live = applyTurnEventToLiveTurn(live, { type: "text-delta", messageId: "desk-1", delta: "正在检查" });
    live = applyTurnEventToLiveTurn(live, {
      type: "notice",
      messageId: "desk-1",
      level: "warn",
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "stalled-1",
    });
    // Repeated stall notice in same cycle replaces in place without duplicating
    live = applyTurnEventToLiveTurn(live, {
      type: "notice",
      messageId: "desk-1",
      level: "warn",
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "stalled-2",
    });
    // Stale stall notice AND stale deltas from another turn are ignored once bound
    live = applyTurnEventToLiveTurn(live, {
      type: "notice",
      messageId: "desk-old",
      level: "warn",
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "stale",
    });
    live = applyTurnEventToLiveTurn(live, { type: "text-delta", messageId: "desk-old", delta: "should-ignore" });
    live = applyTurnEventToLiveTurn(live, { type: "reasoning-delta", messageId: "desk-old", delta: "should-ignore" });
    live = applyTurnEventToLiveTurn(live, { type: "tool-update", messageId: "desk-old", callId: "x", name: "Bash", status: "running" });
    assert.equal(live?.messageId, "desk-1");
    assert.equal(live?.parts.filter((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE).length, 1);

    // session-closed strips any active stall notice while preserving other content
    const afterClose = applyTurnEventToLiveTurn(live, { type: "session-closed", reason: "closed" });
    assert.deepEqual(afterClose?.parts, [{ type: "text", text: "正在检查" }]);

    // Subsequent text-delta auto-dismisses stall notice AND seamlessly merges into previous text part
    live = applyTurnEventToLiveTurn(live, { type: "text-delta", messageId: "desk-1", delta: "完成！" });
    assert.deepEqual(live?.parts, [{ type: "text", text: "正在检查完成！" }]);

    // Stall notice also auto-dismisses on reasoning-delta, tool-update, turn-completed, and turn-failed
    const stallEvent = {
      type: "notice" as const,
      messageId: "desk-1",
      level: "warn" as const,
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "stalled",
    };
    const afterReasoning = applyTurnEventToLiveTurn(
      applyTurnEventToLiveTurn(live, stallEvent),
      { type: "reasoning-delta", messageId: "desk-1", delta: "thinking" },
    );
    assert.equal(afterReasoning?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);

    const afterTool = applyTurnEventToLiveTurn(
      applyTurnEventToLiveTurn(live, stallEvent),
      { type: "tool-update", messageId: "desk-1", callId: "t1", name: "Bash", status: "completed" },
    );
    assert.equal(afterTool?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);

    const afterComplete = applyTurnEventToLiveTurn(
      applyTurnEventToLiveTurn(live, stallEvent),
      { type: "turn-completed", result: { messageId: "desk-1", nativeSessionId: "s1", accepted: true, complete: true } },
    );
    assert.equal(afterComplete?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);
    // Late stall notice arriving after settlement must NOT resurrect a stall card
    const lateStallAfterComplete = applyTurnEventToLiveTurn(afterComplete, stallEvent);
    assert.equal(lateStallAfterComplete?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);

    const afterFail = applyTurnEventToLiveTurn(
      applyTurnEventToLiveTurn(live, stallEvent),
      { type: "turn-failed", messageId: "desk-1", error: "Turn interrupted." },
    );
    assert.equal(afterFail?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);
    const lateStallAfterFail = applyTurnEventToLiveTurn(afterFail, stallEvent);
    assert.equal(lateStallAfterFail?.parts.some((p) => p.type === "notice" && p.code === DESKTOP_APPROVAL_STALL_CODE), false);

    // Pending placeholder still binds to first incoming delta cleanly
    const fromPending = applyTurnEventToLiveTurn(
      { messageId: "pending", parts: [], status: "running" },
      { type: "text-delta", messageId: "desk-2", delta: "bound" },
    );
    assert.equal(fromPending?.messageId, "desk-2");
    assert.deepEqual(fromPending?.parts, [{ type: "text", text: "bound" }]);
  });

  it("renders static bilingual stall card adapting copy to available actions and hides raw code on history/error fallback", () => {
    const stallPart: HarnessMessagePart = {
      type: "notice",
      level: "warn",
      code: DESKTOP_APPROVAL_STALL_CODE,
      text: "桌面端长时间无新输出，可能弹出了本机确认或审批窗口，请前往桌面端处理。",
    };
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const liveZh = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-zh", parts: [stallPart], status: "running" },
          onOpenDesktop: () => {},
          onInterrupt: () => {},
        }),
      );
      assert.match(liveZh, /data-stall-card="true"/);
      assert.match(liveZh, /桌面端可能正在等待本机审批/);
      assert.match(liveZh, /点击下方按钮打开桌面端处理，或中断当前回合/);
      assert.match(liveZh, /data-stall-action="open-desktop"[^>]*>打开桌面端/);
      assert.match(liveZh, /data-stall-action="interrupt"[^>]*>中断/);

      // No callbacks: no buttons and no misleading prompt to click nonexistent buttons (UX-2)
      const noActionsZh = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-none", parts: [stallPart], status: "running" },
        }),
      );
      assert.doesNotMatch(noActionsZh, /data-stall-action=/);
      assert.doesNotMatch(noActionsZh, /点击下方按钮/);
      assert.match(noActionsZh, /手动切到对应桌面端窗口处理/);

      i18n.set("en");
      const liveEn = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-en", parts: [stallPart], status: "running" },
          onOpenDesktop: () => {},
          onInterrupt: () => {},
        }),
      );
      assert.match(liveEn, /Desktop app may be waiting for approval/);
      assert.match(liveEn, /No new output from the desktop app — open it to check for a confirmation prompt, or interrupt this turn\./);
      assert.match(liveEn, /Open Desktop/);
      assert.match(liveEn, /Interrupt/);

      const noActionsEn = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-en-none", parts: [stallPart], status: "running" },
        }),
      );
      assert.doesNotMatch(noActionsEn, /data-stall-action=/);
      assert.match(noActionsEn, /stop this turn in chat/);

      // Omits action buttons whose callbacks are not provided
      const openOnly = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-open", parts: [stallPart], status: "running" },
          onOpenDesktop: () => {},
        }),
      );
      assert.match(openOnly, /data-stall-action="open-desktop"/);
      assert.doesNotMatch(openOnly, /data-stall-action="interrupt"/);

      // Historical & error fallback never leak raw DESKTOP_APPROVAL_STALL code or Chinese text in en locale (UX-1)
      const historyEn = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [{ id: "hist-stall", role: "assistant", parts: [stallPart] }],
          onOpenDesktop: () => {},
          onInterrupt: () => {},
        }),
      );
      assert.doesNotMatch(historyEn, /data-stall-card="true"/);
      assert.doesNotMatch(historyEn, /data-stall-action=/);
      assert.doesNotMatch(historyEn, /DESKTOP_APPROVAL_STALL/);
      assert.doesNotMatch(historyEn, /[\u4e00-\u9fff]/);
      assert.match(historyEn, /This turn paused without output/);

      const errorFallbackEn = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [],
          liveTurn: { messageId: "desk-err", parts: [stallPart], status: "error" },
          onOpenDesktop: () => {},
          onInterrupt: () => {},
        }),
      );
      assert.doesNotMatch(errorFallbackEn, /DESKTOP_APPROVAL_STALL/);
      assert.doesNotMatch(errorFallbackEn, /[\u4e00-\u9fff]/);

      i18n.set("zh-CN");
      const historyZh = renderToStaticMarkup(
        createElement(SessionTranscriptView, {
          messages: [{ id: "hist-stall-zh", role: "assistant", parts: [stallPart] }],
        }),
      );
      assert.doesNotMatch(historyZh, /DESKTOP_APPROVAL_STALL/);
      assert.match(historyZh, /该回合曾长时间无输出/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("invokes onOpenDesktop and onInterrupt callbacks cleanly with busy guard", async () => {
    let openCalls = 0;
    let interruptCalls = 0;
    let resolveOpen!: () => void;
    const onOpenDesktop = () => {
      openCalls += 1;
      return new Promise<void>((resolve) => { resolveOpen = resolve; });
    };
    const onInterrupt = async () => {
      interruptCalls += 1;
    };

    await withMiniDom(async ({ container, root, reactProps }) => {
      await act(async () => {
        root.render(
          createElement(SessionTranscriptView, {
            messages: [],
            liveTurn: {
              messageId: "desk-click",
              parts: [{ type: "notice", level: "warn", code: DESKTOP_APPROVAL_STALL_CODE, text: "stalled" }],
              status: "running",
            },
            onOpenDesktop,
            onInterrupt,
          }),
        );
      });
      const openBtn = container.findAll((el) => el.getAttribute("data-stall-action") === "open-desktop")[0]!;
      const interruptBtn = container.findAll((el) => el.getAttribute("data-stall-action") === "interrupt")[0]!;
      assert.ok(openBtn && interruptBtn);

      // Click Open Desktop -> busy guard prevents duplicate click while pending
      await act(async () => {
        (reactProps(openBtn).onClick as () => void)();
        (reactProps(openBtn).onClick as () => void)();
      });
      assert.equal(openCalls, 1);
      assert.equal(openBtn.getAttribute("aria-busy"), "true");

      // Resolve Open Desktop -> busy clears, Interrupt works
      await act(async () => {
        resolveOpen();
        await Promise.resolve();
      });
      assert.equal(openBtn.getAttribute("aria-busy"), null);

      await act(async () => {
        (reactProps(interruptBtn).onClick as () => void)();
        await Promise.resolve();
      });
      assert.equal(interruptCalls, 1);
    });
  });
});
