import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HarnessMessage } from "@hikoo-core/ai-law-contracts";
import {
  groupTranscriptMessages,
  isCollapsibleToolActivityMessage,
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
