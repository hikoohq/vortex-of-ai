import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isNativeHarnessAccount, isNativeHarnessAccountId, isValidHikooId, nativeHarnessAccountId,
  nativeHarnessAccountTargetId, NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, NATIVE_HARNESS_ACCOUNT_PREFIX,
  resolveHarnessAccountPool,
} from "../dist/index.js";

const now = Date.UTC(2026, 11, 14, 15);
const at = seconds => new Date(now + seconds * 1_000).toISOString();
const account = (id, fields = {}) => ({
  id, targetId: "engine", label: id, createdAt: at(0), updatedAt: at(0), lastAuthState: "logged-in", ...fields,
});
const quota = fields => ({ scope: "account", scopeId: "a", source: "harness-event", checkedAt: at(0), ...fields });
const full = { key: "5h", usedPercent: 100, resetsAt: at(60) };
const nativeId = nativeHarnessAccountId("engine");

test("native accounts reserve the prefix and encode a valid target ID", () => {
  assert.equal(NATIVE_HARNESS_ACCOUNT_PREFIX, "native-");
  assert.equal(NATIVE_HARNESS_ACCOUNT_DEFAULT_LABEL, "本机原生");
  assert.equal(nativeId, "native-engine");
  assert.equal(isValidHikooId(nativeId), true);
  assert.equal(nativeHarnessAccountTargetId(nativeId), "engine");
  assert.equal(nativeHarnessAccountTargetId("native-"), undefined);
  assert.equal(nativeHarnessAccountTargetId("native-../engine"), undefined);
  assert.equal(nativeHarnessAccountTargetId("managed"), undefined);
  assert.equal(isNativeHarnessAccountId("native-"), true);
  assert.equal(isNativeHarnessAccountId(null), false);
  assert.equal(isNativeHarnessAccount({ id: nativeId }), true);
  assert.equal(isNativeHarnessAccount({ id: "managed", isNative: true }), true);
  assert.equal(isNativeHarnessAccount({ id: "managed" }), false);
  assert.equal(isNativeHarnessAccount(undefined), false);
});

test("a free window outranks paid fallback and the first account returns after reset", () => {
  const a = account(nativeId, {
    isNative: true, priority: 0,
    quota: quota({ scopeId: nativeId, state: "low", paidCreditsFallback: true, windows: [full] }),
  });
  const b = account("b", { priority: 1 });
  const rows = [b, a, account("disabled", { enabled: false }), account("foreign", { targetId: "other" })];
  const first = resolveHarnessAccountPool("engine", rows, now);
  assert.equal(first.selectedAccountId, "b");
  assert.deepEqual(first.candidates.map(r => [r.accountId, r.rank, r.tier]),
    [[nativeId, 1, "paid-credits"], ["b", 2, "free-window"], ["disabled", 3, "unavailable"]]);
  assert.equal(resolveHarnessAccountPool("engine", [a], now).fallbackUsed, true);
  const reset = resolveHarnessAccountPool("engine", rows, now + 60_000);
  assert.equal(reset.selectedAccountId, nativeId);
  assert.equal(reset.fallbackUsed, false);
  assert.equal(resolveHarnessAccountPool("engine", [{ ...a, enabled: false }, b], now + 60_000).selectedAccountId, "b");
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
