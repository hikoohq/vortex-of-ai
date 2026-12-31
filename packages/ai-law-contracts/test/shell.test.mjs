import assert from "node:assert/strict";
import { normalize } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  SHELL_BACK_PHASES, SHELL_MOBILE_DETAIL_CHANGED_EVENT,
  formatSecretaryNotificationBody, formatSecretaryNotificationTitle,
  isMarketBrowseMethod, isMarketScopedMethod, parseExternalHttpUrl, resolveQuickSwitchModifier, sanitizeUiPreferences, uiPreferencesEqual,
} from "../dist/index.js";

test("mobile detail state exposes the host event topic", () => {
  assert.equal(SHELL_MOBILE_DETAIL_CHANGED_EVENT, "shell.mobileDetail.changed");
});

test("shell back phases are overlay and navigation in order", () => {
  assert.deepEqual(SHELL_BACK_PHASES, ["overlay", "navigation"]);
});

test("shell back handler types preserve legacy bridges and restrict the phase", () => {
  const fixture = `
    import type { ShellBackHandler, ShellBackHandlerOptions, ShellBackPhase, ShellHostBridge, UiBridge } from "../dist/index.js";

    declare const legacyBridge: Omit<ShellHostBridge, "registerBackHandler">;
    const desktopBridge: ShellHostBridge = legacyBridge;
    desktopBridge.registerBackHandler?.(() => false);

    declare const registerBackHandler: NonNullable<UiBridge["registerBackHandler"]>;
    const handler: ShellBackHandler = () => true;
    const overlay: ShellBackPhase = "overlay";
    const navigation: ShellBackHandlerOptions = { phase: "navigation" };

    const unregister = registerBackHandler(handler);
    unregister();
    registerBackHandler(handler, {});
    registerBackHandler(handler, { phase: overlay });
    registerBackHandler(async () => false, navigation);

    // @ts-expect-error Only overlay and navigation are valid phases.
    registerBackHandler(handler, { phase: "root" });
  `;
  const filename = fileURLToPath(new URL("shell-back-contract.mts", import.meta.url));
  const options = {
    module: ts.ModuleKind.NodeNext,
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (path, ...args) => normalize(path) === filename
    ? ts.createSourceFile(path, fixture, options.target)
    : getSourceFile(path, ...args);

  const program = ts.createProgram([filename], options, host);
  assert.equal(ts.formatDiagnostics(ts.getPreEmitDiagnostics(program), host), "");
});

test("secretary notification summaries preserve code and word separators", () => {
  const fallback = "[Image/Attachment reply]";
  assert.equal(formatSecretaryNotificationBody("### **Report**: _done_ [PR](https://example.test) in snake_case\nDetails", fallback),
    "Report: done PR in snake_case");
  assert.equal(formatSecretaryNotificationBody("~~~ts\r\n\r\nconst snake_case = **pointer;\r\n~~~", fallback),
    "const snake_case = **pointer;");
  assert.equal(formatSecretaryNotificationBody("~~not current~~\u2028done", fallback), "not current done");
  assert.equal(formatSecretaryNotificationBody("![](image.png)", fallback), fallback);
  assert.equal(formatSecretaryNotificationTitle(" \u2028\u0000", "秘书"), "秘书");
});

test("secretary notification truncation keeps well-formed UTF-16 and leaves room for the ellipsis", () => {
  for (const format of [formatSecretaryNotificationTitle, formatSecretaryNotificationBody]) {
    const text = format("a🐱🐱", "fallback", 4);
    assert.equal(text, "a🐱…");
    assert.equal(text.isWellFormed(), true);
    assert.equal(format("a🐱🐱", "fallback", 3), "a…");
    assert.equal(format("\uD83D\u2029\x00🐱", "fallback"), "\uFFFD 🐱");
  }
});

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

test("unofficial build reminders default on and persist an explicit opt-out", () => {
  const initial = sanitizeUiPreferences({});
  const silent = sanitizeUiPreferences({ unofficialBuildReminder: false }, initial);
  assert.equal(initial.unofficialBuildReminder, true);
  assert.equal(uiPreferencesEqual(initial, silent), false);
  assert.equal(sanitizeUiPreferences(JSON.parse(JSON.stringify(silent))).unofficialBuildReminder, false);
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
