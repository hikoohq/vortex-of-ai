import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessMessage, HarnessMessagePart } from "@hikoo-core/ai-law-contracts";
import {
  applyTurnEventToLiveTurn,
  extractHarnessMessageMarkdown,
  groupTranscriptMessages,
  isCollapsibleToolActivityMessage,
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
});
