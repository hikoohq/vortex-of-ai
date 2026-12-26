import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_UI_PREFERENCES, HOST_RUNTIME_PREFERENCE_KEYS, isHostRuntimePreferenceKey,
  mergeClientAndHostPreferences, sanitizeUiPreferences, splitUiPreferencesPatch, uiPreferencesEqual,
} from "../dist/index.js";

test("only five own preference keys route to the host, including explicit resets", () => {
  assert.deepEqual(HOST_RUNTIME_PREFERENCE_KEYS, [
    "chatImageLimit", "showCommunityExecutablePlugins", "externalMcpEnabled", "marketInstallPing", "defaultWorkspacesDir",
  ]);
  assert.ok(Object.isFrozen(HOST_RUNTIME_PREFERENCE_KEYS));
  assert.ok(HOST_RUNTIME_PREFERENCE_KEYS.every(isHostRuntimePreferenceKey));
  assert.equal(isHostRuntimePreferenceKey("preventSleepWhileRunning"), false);
  const patch = Object.assign(Object.create({ externalMcpEnabled: true, locale: "zh-CN", inheritedFlag: true }), DEFAULT_UI_PREFERENCES, {
    lastPageId: "hikoo.written-chat", feedbackOrbBottomRatio: 0, defaultWorkspacesDir: undefined, futureKey: "device-local",
  });
  delete patch.externalMcpEnabled;
  delete patch.locale;
  const { clientPatch, hostPatch, hasClientKeys, hasHostKeys } = splitUiPreferencesPatch(patch);
  assert.equal(hasClientKeys, true);
  assert.equal(hasHostKeys, true);
  assert.deepEqual(hostPatch, {
    chatImageLimit: 10, showCommunityExecutablePlugins: false, marketInstallPing: true, defaultWorkspacesDir: undefined,
  });
  assert.deepEqual(Object.keys(clientPatch).sort(), Object.keys(patch).filter(key => !isHostRuntimePreferenceKey(key)).sort());
  assert.equal(clientPatch.feedbackOrbBottomRatio, 0);
  assert.equal(clientPatch.futureKey, "device-local");
  assert.deepEqual(splitUiPreferencesPatch({ defaultWorkspacesDir: "" }),
    { clientPatch: {}, hostPatch: { defaultWorkspacesDir: "" }, hasClientKeys: false, hasHostKeys: true });
  assert.deepEqual(splitUiPreferencesPatch(undefined),
    { clientPatch: {}, hostPatch: {}, hasClientKeys: false, hasHostKeys: false });
});

test("remote host snapshots keep sanitized client values and clear the local directory from the view", () => {
  const client = sanitizeUiPreferences({
    theme: "night", locale: "en", defaultWorkspacesDir: "/local/Workspace Link", chatImageLimit: 8,
    externalMcpEnabled: true, marketInstallPing: false, preventSleepWhileRunning: true, quotaAutoRefresh: false,
    futureCompactPanel: true,
  });
  const host = {
    theme: "day", locale: "zh-CN", chatImageLimit: 0, marketInstallPing: false, showCommunityExecutablePlugins: true,
    quotaAutoRefresh: true, preventSleepWhileRunning: false, futureCompactPanel: false, futureLabel: "host value",
  };
  const merged = mergeClientAndHostPreferences(client, host);
  assert.equal(merged.theme, "night");
  assert.equal(merged.locale, "en");
  assert.equal(merged.preventSleepWhileRunning, true);
  assert.equal(merged.quotaAutoRefresh, false);
  assert.equal(merged.chatImageLimit, 1);
  assert.equal(merged.externalMcpEnabled, false);
  assert.equal(merged.marketInstallPing, false);
  assert.equal(merged.showCommunityExecutablePlugins, true);
  assert.equal(Object.hasOwn(merged, "defaultWorkspacesDir"), false);
  assert.equal(merged.futureCompactPanel, true);
  assert.equal(Object.hasOwn(merged, "futureLabel"), false);
  assert.equal(mergeClientAndHostPreferences(client, {}).chatImageLimit, DEFAULT_UI_PREFERENCES.chatImageLimit);
  assert.equal(mergeClientAndHostPreferences(client, { defaultWorkspacesDir: " /home/ubuntu/Team Workspaces " }).defaultWorkspacesDir,
    "/home/ubuntu/Team Workspaces");
  assert.deepEqual(mergeClientAndHostPreferences(client), client);
});

test("unknown client preferences accept only safe own scalar entries", () => {
  const valid = {
    futureFlag: false, futureScale: 0, futureLabel: "", removeFlag: undefined,
    ["A".repeat(64)]: "x".repeat(256),
  };
  const invalid = {
    ...JSON.parse('{"__proto__": true,"constructor": false,"prototype": 0}'),
    "bad-key": true, " bad": true, "9legacy": true, ["B".repeat(65)]: true,
    nested: { enabled: true }, items: [], nil: null, infinite: Infinity, notFinite: NaN,
    newlineLabel: "a\nb", controlLabel: "a\u007fb", longLabel: "x".repeat(257),
  };
  const patch = { ...invalid, ...valid };
  Object.setPrototypeOf(patch, { inheritedFlag: true });
  assert.deepEqual(splitUiPreferencesPatch(patch), {
    clientPatch: valid, hostPatch: {}, hasClientKeys: true, hasHostKeys: false,
  });
  assert.equal(splitUiPreferencesPatch(invalid).hasClientKeys, false);
  assert.deepEqual(sanitizeUiPreferences(undefined, { ...DEFAULT_UI_PREFERENCES, ...invalid }), sanitizeUiPreferences());

  const base = sanitizeUiPreferences({ futureFlag: true, futureScale: 1, removeFlag: "old" });
  patch.futureScale = Infinity;
  const merged = sanitizeUiPreferences(patch, base);
  assert.equal(merged.futureFlag, false);
  assert.equal(merged.futureScale, 1);
  assert.equal(merged.futureLabel, "");
  assert.equal(merged["A".repeat(64)], "x".repeat(256));
  assert.equal(Object.hasOwn(merged, "removeFlag"), false);
  for (const key of [...Object.keys(invalid), "inheritedFlag"]) {
    assert.equal(Object.hasOwn(merged, key), false, key);
  }
});

test("unknown client keys are capped at 32 in a patch and in the merged snapshot", () => {
  const entries = Array.from({ length: 33 }, (_, index) => [`extension${index}`, index]);
  const patch = Object.fromEntries(entries);
  const expected = Object.fromEntries(entries.slice(0, 32));
  const readExtensions = prefs => Object.fromEntries(Object.entries(prefs).filter(([key]) => key.startsWith("extension")));
  assert.deepEqual(splitUiPreferencesPatch(patch).clientPatch, expected);
  const base = sanitizeUiPreferences(patch);
  assert.deepEqual(readExtensions(base), expected);

  const full = sanitizeUiPreferences({ extension33: true, extension1: 200 }, base);
  assert.deepEqual(readExtensions(full), { ...expected, extension1: 200 });
  const cleared = sanitizeUiPreferences({ extension33: true, extension0: undefined }, full);
  assert.equal(Object.hasOwn(cleared, "extension0"), false);
  assert.equal(cleared.extension33, true);
  assert.equal(Object.keys(readExtensions(cleared)).length, 32);
});

test("preference equality compares the names and values of unknown client keys", () => {
  const a = sanitizeUiPreferences({ futureFlag: false, futureScale: 0 });
  assert.equal(uiPreferencesEqual(a, sanitizeUiPreferences({ futureScale: 0, futureFlag: false })), true);
  assert.equal(uiPreferencesEqual(a, sanitizeUiPreferences({ futureFlag: true, futureScale: 0 })), false);
  assert.equal(uiPreferencesEqual(a, sanitizeUiPreferences({ futureFlag: false })), false);
  assert.equal(uiPreferencesEqual(a, sanitizeUiPreferences({ futureFlag: false, futureOffset: 0 })), false);
  assert.equal(uiPreferencesEqual(a, { ...a, invalidObject: {} }), true);
});
