import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildWorkbenchDirectLaunchRequest,
  buildWorkbenchRelaunchRequest,
  extractLoginRequiredTarget,
  isValidAbsoluteCwdFormat,
  planCliWorkbenchLaunchIntent,
  reorderCardsForPreferredHarness,
  resolveLoginNavItemId,
  resolveSessionWorkspaceIsolation,
} from "../terminal/cli-workbench-model.js";
import { findReusableUnloggedAccount } from "./harness-accounts-panel.js";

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

test("Wave C1 A10: validates absolute CWD format, extracts LOGIN_REQUIRED target, and reuses unlogged empty account", () => {
  assert.equal(isValidAbsoluteCwdFormat("/Users/nako/project"), true);
  assert.equal(isValidAbsoluteCwdFormat("C:\\work\\repo"), true);
  assert.equal(isValidAbsoluteCwdFormat("\\\\server\\share"), true);
  assert.equal(isValidAbsoluteCwdFormat("relative/path"), false);
  assert.equal(isValidAbsoluteCwdFormat("   "), false);
  assert.equal(isValidAbsoluteCwdFormat("/bad\npath"), false);

  const loginErr = {
    code: "FAILED_PRECONDITION",
    details: { code: "LOGIN_REQUIRED" },
  };
  assert.deepEqual(
    extractLoginRequiredTarget(loginErr, { harnessId: "codex-cli", identityId: "coder" }),
    { harnessId: "codex-cli", identityId: "coder" },
  );
  assert.equal(
    resolveLoginNavItemId({ harnessId: "codex-cli", identityId: "coder" }),
    "codex-cli",
    "must prioritize real parent harnessId over derived identityId",
  );
  assert.equal(resolveLoginNavItemId({ identityId: "coder" }), "coder");
  assert.equal(extractLoginRequiredTarget({ details: { code: "INVALID_ARGUMENT" } }), null);

  const baseAcc = {
    targetId: "codex-cli",
    enabled: true,
    rank: 0,
    usedBy: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const reusable = findReusableUnloggedAccount([
    { ...baseAcc, id: "native-codex-cli", label: "Native", isNative: true, lastAuthState: "logged-in" },
    { ...baseAcc, id: "acc-bound", label: "Bound", rank: 1, lastAuthState: "logged-out", usedBy: [{ identityId: "coder", identityName: "Coder", harnessId: "codex-cli" }] },
    { ...baseAcc, id: "acc-disabled", label: "Disabled", rank: 2, enabled: false, lastAuthState: "logged-out" },
    { ...baseAcc, id: "acc-empty", label: "Account 1", rank: 3, lastAuthState: "logged-out" },
    { ...baseAcc, id: "acc-logged", label: "Pro", rank: 4, lastAuthState: "logged-in", accountLabel: "a@b.com" },
  ]);
  assert.equal(reusable?.id, "acc-empty", "must reuse only enabled, unbound, unlogged, non-native empty account");
  assert.equal(
    findReusableUnloggedAccount([
      { ...baseAcc, id: "native-codex-cli", label: "Native", isNative: true, lastAuthState: "logged-out" },
      { ...baseAcc, id: "acc-bound", label: "Bound", rank: 1, lastAuthState: "logged-out", usedBy: [{ identityId: "coder", identityName: "Coder", harnessId: "codex-cli" }] },
      { ...baseAcc, id: "acc-disabled", label: "Disabled", rank: 2, enabled: false, lastAuthState: "logged-out" },
      { ...baseAcc, id: "acc-email", label: "Pro", rank: 3, lastAuthState: "logged-out", accountLabel: "a@b.com" },
    ]),
    null,
  );
});

test("v0.1.5 CLI workbench propagates workspaceIsolation on direct launch, external launch, and relaunch", () => {
  const ref = { harness: "codex" } as const;
  assert.deepEqual(
    buildWorkbenchDirectLaunchRequest({ embeddedSupported: true, targetRef: ref, cwd: "/work/app" }),
    { method: "sessions.openTui", params: { surface: "workbench", harness: "codex", cwd: "/work/app" } },
  );
  assert.deepEqual(
    buildWorkbenchDirectLaunchRequest({
      embeddedSupported: true,
      targetRef: ref,
      cwd: "/work/app",
      workspaceIsolation: true,
    }),
    {
      method: "sessions.openTui",
      params: { surface: "workbench", harness: "codex", cwd: "/work/app", workspaceIsolation: true },
    },
  );
  assert.deepEqual(
    buildWorkbenchDirectLaunchRequest({
      embeddedSupported: false,
      externalTerminalApp: "iterm2",
      targetRef: ref,
      cwd: "/work/app",
      workspaceIsolation: true,
    }),
    {
      method: "sessions.openTuiExternal",
      params: { terminalApp: "iterm2", harness: "codex", cwd: "/work/app", workspaceIsolation: true },
    },
  );

  const isolatedMeta = { workbench: true as const, workspaceIsolation: true };
  assert.equal(resolveSessionWorkspaceIsolation({ meta: isolatedMeta }), true);
  assert.equal(resolveSessionWorkspaceIsolation({ meta: { workbench: true } }), false);
  assert.deepEqual(
    buildWorkbenchRelaunchRequest({ cwd: "/work/app", meta: isolatedMeta }, ref),
    { surface: "workbench", harness: "codex", cwd: "/work/app", workspaceIsolation: true },
  );
  assert.deepEqual(
    buildWorkbenchRelaunchRequest({ cwd: "/work/app", meta: { workbench: true } }, ref, true),
    { surface: "workbench", harness: "codex", cwd: "/work/app", workspaceIsolation: true },
  );
  assert.deepEqual(
    buildWorkbenchRelaunchRequest({ cwd: "/work/app", meta: { workbench: true } }, ref, false),
    { surface: "workbench", harness: "codex", cwd: "/work/app" },
  );
});
