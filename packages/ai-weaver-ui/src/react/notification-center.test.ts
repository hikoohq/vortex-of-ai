import * as assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { NotificationCenterItem } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { selectUninstalledGuideAdapters } from "./harness-install-guide.js";
import {
  filterNotificationItems,
  formatNotificationBadgeCount,
  resolveNotificationCopy,
} from "./notification-center.js";

afterEach(() => {
  i18n.set("zh-CN");
});

const baseItem = (overrides: Partial<NotificationCenterItem>): NotificationCenterItem => ({
  id: "n-1",
  dedupKey: "system:test:1",
  category: "system",
  severity: "info",
  title: "Fallback title",
  body: "Fallback body",
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
  read: false,
  dismissed: false,
  ...overrides,
});

test("resolveNotificationCopy formats bilingual copy from structured fields", () => {
  const restart = baseItem({
    category: "client-restart",
    clientRestart: {
      targetId: "antigravity",
      displayName: "Antigravity",
      currentVersion: "0.3.16",
      targetVersion: "0.3.17",
      recoveryAction: "reopen-desktop",
    },
  });
  const quotaLow = baseItem({
    category: "quota",
    severity: "warn",
    quota: {
      scope: "gateway",
      scopeId: "opencode-go",
      displayName: "OpenCode Go",
      state: "low",
      windowKey: "5h",
      remainingPercent: 18,
    },
  });
  const update = baseItem({
    code: "APP_UPDATE_AVAILABLE",
    fingerprint: "0.3.18",
  });
  const permDenied = baseItem({
    code: "MACOS_PERMISSION_DENIED",
    body: "Accessibility permission denied (raw English fallback)",
  });
  const updateReq = baseItem({
    code: "APP_UPDATE_REQUIRED",
    fingerprint: "0.4.0",
    body: "Stale initial locale body",
  });

  i18n.set("zh-CN");
  assert.match(resolveNotificationCopy(restart, "zh-CN").title, /Antigravity/);
  assert.match(resolveNotificationCopy(restart, "zh-CN").body, /v0\.3\.16 → v0\.3\.17/);
  assert.match(resolveNotificationCopy(quotaLow, "zh-CN").title, /额度偏低/);
  assert.match(resolveNotificationCopy(quotaLow, "zh-CN").body, /18%/);
  assert.match(resolveNotificationCopy(update, "zh-CN").title, /v0\.3\.18/);
  assert.match(resolveNotificationCopy(permDenied, "zh-CN").body, /辅助功能/);
  assert.match(resolveNotificationCopy(updateReq, "zh-CN").body, /最低兼容版本/);

  i18n.set("en");
  assert.match(resolveNotificationCopy(restart, "en").title, /Antigravity/);
  assert.match(resolveNotificationCopy(quotaLow, "en").title, /OpenCode Go quota low/i);
  assert.match(resolveNotificationCopy(update, "en").title, /v0\.3\.18/);
  assert.match(resolveNotificationCopy(permDenied, "en").body, /System Settings/i);
  assert.match(resolveNotificationCopy(updateReq, "en").body, /minimum supported version/i);
});

test("filterNotificationItems orders unread first, excludes dismissed, and formats badge", () => {
  const items = [
    baseItem({ id: "read-new", category: "quota", read: true, updatedAt: "2026-12-07T12:00:00.000Z" }),
    baseItem({ id: "unread-old", category: "quota", read: false, updatedAt: "2026-12-07T09:00:00.000Z" }),
    baseItem({ id: "unread-new", category: "system", read: false, updatedAt: "2026-12-07T11:00:00.000Z" }),
    baseItem({ id: "gone", category: "quota", read: false, dismissed: true, updatedAt: "2026-12-07T13:00:00.000Z" }),
  ];
  assert.deepEqual(
    filterNotificationItems(items, "all").map((i) => i.id),
    ["unread-new", "unread-old", "read-new"],
  );
  assert.deepEqual(
    filterNotificationItems(items, "quota").map((i) => i.id),
    ["unread-old", "read-new"],
  );
  assert.equal(formatNotificationBadgeCount(0), "");
  assert.equal(formatNotificationBadgeCount(7), "7");
  assert.equal(formatNotificationBadgeCount(120), "99+");
});

test("selectUninstalledGuideAdapters filters registered/discovered adapters", () => {
  const adapters = [
    { targetId: "zed", displayName: "Zed", installGuide: { summary: "Install Zed", downloadUrl: "https://zed.dev", steps: ["Download"] } },
    { targetId: "aider", displayName: "Aider", installGuide: { summary: "Install Aider", downloadUrl: "https://aider.chat", steps: ["pip"] } },
    { targetId: "codex", displayName: "Codex", installGuide: { summary: "Install Codex", downloadUrl: "https://openai.com", steps: ["npm"] } },
    { targetId: "claude", displayName: "Claude", installGuide: { summary: "Install Claude", downloadUrl: "https://claude.ai", steps: ["npm"] } },
    { targetId: "empty", displayName: "Empty" },
  ];
  const out = selectUninstalledGuideAdapters(adapters, new Set(["codex"]), new Set(["claude"]));
  assert.deepEqual(out.map((a) => a.targetId), ["aider", "zed"]);
});

test("resolveNotificationCopy localizes native account quota alerts without leaking the raw native-* ID", () => {
  const nativeId = "native-codex-cli";
  const mk = (state: "low" | "exhausted" | "reset") => baseItem({
    category: "quota",
    severity: state === "reset" ? "info" : "warn",
    quota: { scope: "account", scopeId: nativeId, state, windowKey: "5h", remainingPercent: 12 },
  });
  for (const [locale, label] of [["zh-CN", "本机原生"], ["en", "Local Native"]] as const) {
    i18n.set(locale);
    for (const state of ["low", "exhausted", "reset"] as const) {
      const copy = resolveNotificationCopy(mk(state), locale);
      const text = `${copy.title} ${copy.body} ${copy.badgeLabel}`;
      assert.doesNotMatch(text, /native-/, `${locale}/${state} must not leak raw native-* ID`);
      assert.ok(text.includes(label), `${locale}/${state} must include localized native label`);
    }
  }
});

test("resolveNotificationCopy prefers the loaded account record: native slot localizes, legacy native-* managed row keeps its own name", () => {
  const nativeId = "native-codex-cli";
  const legacyId = "native-backup";
  const legacyItem = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: legacyId, displayName: "旧托管", state: "low", windowKey: "5h", remainingPercent: 15 },
  });
  i18n.set("zh-CN");
  // With records: only isNative === true localizes; a legacy managed row keeps its displayName (not mislabeled as native slot).
  const records = new Map<string, { id: string; isNative?: true }>([
    [nativeId, { id: nativeId, isNative: true }],
    [legacyId, { id: legacyId }],
  ]);
  const legacyCopy = resolveNotificationCopy(legacyItem, "zh-CN", Date.now(), records);
  assert.match(legacyCopy.title, /旧托管/);
  assert.doesNotMatch(legacyCopy.title, /本机原生/);
  const nativeItem = baseItem({
    category: "quota",
    severity: "warn",
    quota: { scope: "account", scopeId: nativeId, state: "exhausted", windowKey: "7d", remainingPercent: 0 },
  });
  const nativeCopy = resolveNotificationCopy(nativeItem, "zh-CN", Date.now(), records);
  assert.match(nativeCopy.title, /本机原生/);
  assert.doesNotMatch(`${nativeCopy.title} ${nativeCopy.body}`, /native-/);
  // Without records, prefix fallback still protects the raw ID from leaking.
  const fallback = resolveNotificationCopy(nativeItem, "zh-CN");
  assert.match(fallback.title, /本机原生/);
  assert.doesNotMatch(`${fallback.title} ${fallback.body}`, /native-/);
});
