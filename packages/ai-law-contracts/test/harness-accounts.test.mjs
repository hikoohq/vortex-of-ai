import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHarnessAccountPool } from "../dist/index.js";

const now = Date.UTC(2026, 11, 14, 15);
const at = seconds => new Date(now + seconds * 1_000).toISOString();
const account = (id, fields = {}) => ({
  id, targetId: "engine", label: id, createdAt: at(0), updatedAt: at(0), lastAuthState: "logged-in", ...fields,
});
const quota = fields => ({ scope: "account", scopeId: "a", source: "harness-event", checkedAt: at(0), ...fields });
const full = { key: "5h", usedPercent: 100, resetsAt: at(60) };

test("a free window outranks paid fallback and the first account returns after reset", () => {
  const a = account("a", { priority: 0, quota: quota({ state: "low", paidCreditsFallback: true, windows: [full] }) });
  const b = account("b", { priority: 1 });
  const rows = [b, a, account("disabled", { enabled: false }), account("foreign", { targetId: "other" })];
  const first = resolveHarnessAccountPool("engine", rows, now);
  assert.equal(first.selectedAccountId, "b");
  assert.deepEqual(first.candidates.map(r => [r.accountId, r.rank, r.tier]),
    [["a", 1, "paid-credits"], ["b", 2, "free-window"], ["disabled", 3, "unavailable"]]);
  assert.equal(resolveHarnessAccountPool("engine", [a], now).fallbackUsed, true);
  const reset = resolveHarnessAccountPool("engine", rows, now + 60_000);
  assert.equal(reset.selectedAccountId, "a");
  assert.equal(reset.fallbackUsed, false);
  assert.equal(a.quota.windows[0].usedPercent, 100);
});

test("an exhausted pool reports the earliest eligible window or runtime cooldown", () => {
  const a = account("a", { quota: quota({ state: "exhausted", windows: [full] }) });
  const b = account("b", { quota: quota({ state: "exhausted", source: "runtime-error", resetsAt: at(20) }) });
  const c = account("c", { lastAuthState: "logged-out", quota: quota({ state: "exhausted", resetsAt: at(5) }) });
  const d = account("d", { quota: quota({ state: "unknown", errorKind: "auth" }) });
  const decision = resolveHarnessAccountPool("engine", [a, b, c, d], now);
  assert.equal(decision.selectedAccountId, null);
  assert.equal(decision.exhausted, true);
  assert.equal(decision.earliestResetAt, at(20));
  assert.deepEqual(decision.candidates.map(r => r.tier), ["exhausted", "cooldown", "unavailable", "unavailable"]);
  assert.equal(resolveHarnessAccountPool("engine", [a, b, c, d], now + 20_000).selectedAccountId, "b");
});
