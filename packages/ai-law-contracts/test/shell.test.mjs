import assert from "node:assert/strict";
import test from "node:test";
import {
  isMarketBrowseMethod, isMarketScopedMethod, parseExternalHttpUrl, resolveQuickSwitchModifier, sanitizeUiPreferences, uiPreferencesEqual,
} from "../dist/index.js";

test("quick switch preferences preserve explicit off and fill in missing or invalid values", () => {
  const defaults = sanitizeUiPreferences({ locale: "en" });
  assert.equal(defaults.quickSwitchShortcut, "default");
  const disabled = sanitizeUiPreferences({ quickSwitchShortcut: "off" }, defaults);
  assert.equal(disabled.quickSwitchShortcut, "off");
  assert.equal(sanitizeUiPreferences({ quickSwitchShortcut: 0 }, disabled).quickSwitchShortcut, "off");
  const custom = sanitizeUiPreferences({ quickSwitchShortcut: "alt" }, defaults);
  assert.equal(custom.quickSwitchShortcut, "alt");
  assert.equal(uiPreferencesEqual(disabled, custom), false);
  assert.equal(uiPreferencesEqual(custom, sanitizeUiPreferences(undefined, custom)), true);
});

test("adopted copy listing is scoped without extending the market browse methods", () => {
  assert.equal(isMarketScopedMethod("market.adopted.list"), true);
  assert.equal(isMarketBrowseMethod("market.adopted.list"), false);
  assert.equal(isMarketScopedMethod("market.adopted.forget"), false);
});

test("quick switch modifiers match platform defaults and explicit overrides", () => {
  for (const [preference, mac, other] of [
    [undefined, "meta", "ctrl"], ["default", "meta", "ctrl"], ["alt", "alt", "alt"],
    ["ctrl", "ctrl", "ctrl"], ["off", null, null],
  ]) {
    assert.equal(resolveQuickSwitchModifier(preference, true), mac);
    assert.equal(resolveQuickSwitchModifier(preference, false), other);
  }
});

test("legacy disabled UI sounds do not disable secretary reminders, and explicit false survives", () => {
  const previous = sanitizeUiPreferences({ sound: false, locale: "en" });
  assert.equal(previous.sound, false);
  for (const key of [
    "secretaryCompleteSound", "secretaryCompleteNotification", "secretaryNotifyOnlyWhenUnfocused", "secretaryNotifySkipAutoPatrol",
  ]) {
    assert.equal(previous[key], true, key);
    const disabled = sanitizeUiPreferences({ [key]: false }, previous);
    assert.equal(disabled[key], false, key);
    assert.equal(sanitizeUiPreferences({ [key]: 0 }, disabled)[key], false, key);
    assert.equal(uiPreferencesEqual(previous, disabled), false, key);
  }
});

test("external HTTP URLs are normalized and bounded to 4096 characters", () => {
  assert.equal(parseExternalHttpUrl("  HTTPS://Example.test:443/a?q=1#section  "), "https://example.test/a?q=1#section");
  const prefix = "http://127.0.0.1:3000/";
  const longest = prefix + "a".repeat(4096 - prefix.length);
  assert.equal(parseExternalHttpUrl(longest), longest);
  assert.throws(() => parseExternalHttpUrl(longest + "a"), { code: "INVALID_ARGUMENT" });
});

test("external HTTP URLs enforce the length limit on their canonical form", () => {
  const maxLength = 4096;
  const unicode = "https://example.test/" + "中".repeat(452);
  const query = "https://example.test?q=";
  for (const prefix of [unicode, query]) {
    const boundary = prefix + "a".repeat(maxLength - new URL(prefix).href.length);
    const canonical = parseExternalHttpUrl(boundary);
    assert.equal(canonical.length, maxLength);
    assert.equal(parseExternalHttpUrl(canonical), canonical);
    const overflow = boundary + "a";
    assert.ok(overflow.length <= maxLength);
    assert.throws(() => parseExternalHttpUrl(overflow), { code: "INVALID_ARGUMENT" });
  }
});

test("external HTTP URLs reject empty credentials, missing authority and internal control characters", () => {
  for (const raw of [null, {}, "http:/example.test", "https:////@example.test/", "https://@example.test/",
    "https://example.test/a\rb", "https://example.test/a\tb", "https://example.test/a\u0085b"]) {
    assert.throws(() => parseExternalHttpUrl(raw), { code: "INVALID_ARGUMENT" });
  }
});
