import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_UI_PREFERENCES, HOST_RUNTIME_PREFERENCE_KEYS, isHostRuntimePreferenceKey,
  mergeClientAndHostPreferences, sanitizeUiPreferences, splitUiPreferencesPatch,
} from "../dist/index.js";

test("only five own preference keys route to the host, including explicit resets", () => {
  assert.deepEqual(HOST_RUNTIME_PREFERENCE_KEYS, [
    "chatImageLimit", "showCommunityExecutablePlugins", "externalMcpEnabled", "marketInstallPing", "defaultWorkspacesDir",
  ]);
  assert.ok(Object.isFrozen(HOST_RUNTIME_PREFERENCE_KEYS));
  assert.ok(HOST_RUNTIME_PREFERENCE_KEYS.every(isHostRuntimePreferenceKey));
  assert.equal(isHostRuntimePreferenceKey("preventSleepWhileRunning"), false);
  const patch = Object.assign(Object.create({ externalMcpEnabled: true, locale: "zh-CN" }), DEFAULT_UI_PREFERENCES, {
    lastPageId: "hikoo.written-chat", feedbackOrbBottomRatio: 0, defaultWorkspacesDir: undefined, futureKey: "ignored",
  });
  delete patch.externalMcpEnabled;
  delete patch.locale;
  const { clientPatch, hostPatch, hasClientKeys, hasHostKeys } = splitUiPreferencesPatch(patch);
  assert.equal(hasClientKeys, true);
  assert.equal(hasHostKeys, true);
  assert.deepEqual(hostPatch, {
    chatImageLimit: 10, showCommunityExecutablePlugins: false, marketInstallPing: true, defaultWorkspacesDir: undefined,
  });
  assert.deepEqual(Object.keys(clientPatch).sort(), Object.keys(patch).filter(key => key !== "futureKey" && !isHostRuntimePreferenceKey(key)).sort());
  assert.equal(clientPatch.feedbackOrbBottomRatio, 0);
  assert.deepEqual(splitUiPreferencesPatch({ defaultWorkspacesDir: "" }),
    { clientPatch: {}, hostPatch: { defaultWorkspacesDir: "" }, hasClientKeys: false, hasHostKeys: true });
  assert.deepEqual(splitUiPreferencesPatch(undefined),
    { clientPatch: {}, hostPatch: {}, hasClientKeys: false, hasHostKeys: false });
});

test("remote host snapshots keep sanitized client values and clear the local directory from the view", () => {
  const client = sanitizeUiPreferences({
    theme: "night", locale: "en", defaultWorkspacesDir: "/local/Workspace Link", chatImageLimit: 8,
    externalMcpEnabled: true, marketInstallPing: false, preventSleepWhileRunning: true, quotaAutoRefresh: false,
  });
  const host = {
    theme: "day", locale: "zh-CN", chatImageLimit: 0, marketInstallPing: false, showCommunityExecutablePlugins: true,
    quotaAutoRefresh: true, preventSleepWhileRunning: false,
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
  assert.equal(mergeClientAndHostPreferences(client, {}).chatImageLimit, DEFAULT_UI_PREFERENCES.chatImageLimit);
  assert.equal(mergeClientAndHostPreferences(client, { defaultWorkspacesDir: " /home/ubuntu/Team Workspaces " }).defaultWorkspacesDir,
    "/home/ubuntu/Team Workspaces");
  assert.deepEqual(mergeClientAndHostPreferences(client), client);
});
