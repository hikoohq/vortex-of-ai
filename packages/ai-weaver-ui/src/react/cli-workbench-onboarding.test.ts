import * as assert from "node:assert/strict";
import { test } from "node:test";
import { planCliWorkbenchLaunchIntent, reorderCardsForPreferredHarness } from "../terminal/cli-workbench-model.js";

const cards = [
  { key: "harness:other", harnessId: "other", tuiSupported: true },
  { key: "identity:project", harnessId: "codex", tuiSupported: true },
  { key: "harness:desktop", harnessId: "desktop", tuiSupported: false },
  { key: "harness:codex", tuiSupported: true },
] as const;
const intent = { seq: 7, action: "write-code", cwd: "/example/project", harnessId: "codex" };
const ready = { intent, lastHandledSeq: null, sessionCount: 0, cards, identitiesLoaded: true };

test("the preferred base Harness and its derived identity stay ahead of unrelated cards", () => {
  assert.deepEqual(reorderCardsForPreferredHarness(cards, "codex"), [cards[3], cards[1], cards[0], cards[2]]);
  assert.deepEqual(reorderCardsForPreferredHarness(cards, "missing"), cards);
});

test("write-code waits for the identity catalog, auto-launches once, and ignores the same sequence", () => {
  const waiting = planCliWorkbenchLaunchIntent({ ...ready, identitiesLoaded: false, cards: [] });
  assert.deepEqual(waiting, { nextHandledSeq: null, plan: { kind: "noop" } });
  const launch = planCliWorkbenchLaunchIntent({ ...ready, lastHandledSeq: waiting.nextHandledSeq });
  assert.deepEqual(launch, {
    nextHandledSeq: 7,
    plan: { kind: "auto-launch", cwd: "/example/project", cardKey: "harness:codex", harnessId: "codex" },
  });
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, lastHandledSeq: launch.nextHandledSeq }), {
    nextHandledSeq: 7, plan: { kind: "noop" },
  });
});

test("an existing workbench session receives a prefilled quick launch without auto-start", () => {
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, sessionCount: 1, identitiesLoaded: false }), {
    nextHandledSeq: 7, plan: { kind: "open-quick-launch", cwd: "/example/project", seedHarnessId: "codex" },
  });
  // Unsupported TUI or removed engine is not locked into QuickLaunch when catalog is loaded.
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, sessionCount: 1, intent: { ...intent, harnessId: "desktop" } }), {
    nextHandledSeq: 7, plan: { kind: "open-quick-launch", cwd: "/example/project" },
  });
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, sessionCount: 1, intent: { ...intent, harnessId: "removed" } }), {
    nextHandledSeq: 7, plan: { kind: "open-quick-launch", cwd: "/example/project" },
  });
});

test("plugin-originated navigation with allowAutoLaunch:false only highlights and waits for sessionsLoaded", () => {
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, sessionsLoaded: false }), {
    nextHandledSeq: null, plan: { kind: "noop" },
  });
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, intent: { ...intent, allowAutoLaunch: false } }), {
    nextHandledSeq: 7,
    plan: { kind: "highlight-empty", cwd: "/example/project", highlightCardKey: "harness:codex" },
  });
});

test("empty workbench falls back to highlighting without a directory, a TUI, or a write-code action", () => {
  for (const cwd of [undefined, "relative", "/example\nproject", "/" + "x".repeat(1024)]) {
    assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, intent: { ...intent, cwd } }), {
      nextHandledSeq: 7, plan: { kind: "highlight-empty", highlightCardKey: "harness:codex" },
    });
  }
  assert.deepEqual(planCliWorkbenchLaunchIntent({ ...ready, intent: { ...intent, harnessId: "desktop" } }), {
    nextHandledSeq: 7,
    plan: { kind: "highlight-empty", cwd: "/example/project", highlightCardKey: "harness:desktop", unsupportedHarnessId: "desktop" },
  });
  for (const options of [{ action: undefined }, { harnessId: "no-match" }, { harnessId: "bad/id" }]) {
    const result = planCliWorkbenchLaunchIntent({ ...ready, intent: { ...intent, ...options } });
    assert.equal(result.nextHandledSeq, 7);
    assert.equal(result.plan.kind, "highlight-empty");
  }
});

test("Windows embedded-terminal degradation never plans auto-launch and opens prefilled quick launch instead", () => {
  assert.deepEqual(
    planCliWorkbenchLaunchIntent({ ...ready, embeddedTerminalSupported: false }),
    {
      nextHandledSeq: 7,
      plan: { kind: "open-quick-launch", cwd: "/example/project", seedHarnessId: "codex" },
    },
  );
  assert.deepEqual(
    planCliWorkbenchLaunchIntent({
      ...ready,
      intent: { ...intent, allowAutoLaunch: false },
      embeddedTerminalSupported: false,
    }),
    {
      nextHandledSeq: 7,
      plan: { kind: "highlight-empty", cwd: "/example/project", highlightCardKey: "harness:codex" },
    },
  );
});
