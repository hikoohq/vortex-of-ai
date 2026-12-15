import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  getMacosPermissionsStatus,
  MACOS_PRIVACY_PANE_URLS,
  openMacosPermissionPane,
  type MacosPermissionsDeps,
} from "./macos-permissions.js";

test("macOS reports accessibility trust and prompts only on explicit request", () => {
  const checkedAt = "2026-01-02T03:04:05.678Z";
  const prompts: boolean[] = [];
  let trusted = true;
  const deps: MacosPermissionsDeps = {
    platform: "darwin",
    now: () => new Date(checkedAt),
    systemPreferences: {
      isTrustedAccessibilityClient(prompt) {
        prompts.push(prompt);
        return trusted;
      },
    },
  };

  assert.deepEqual(getMacosPermissionsStatus({}, deps), {
    platform: "darwin",
    supported: true,
    accessibility: { detectable: true, granted: true },
    automation: { detectable: false, granted: null, reason: "macos-no-static-enumeration" },
    checkedAt,
  });
  trusted = false;
  for (const prompt of [false, true]) {
    const status = getMacosPermissionsStatus({ prompt }, deps);
    assert.deepEqual(status.accessibility, { detectable: true, granted: false });
    assert.deepEqual(status.automation, { detectable: false, granted: null, reason: "macos-no-static-enumeration" });
  }
  assert.deepEqual(prompts, [false, false, true]);
});

test("macOS reports accessibility as unavailable when the native detector is missing", () => {
  const status = getMacosPermissionsStatus({}, { platform: "darwin" });
  assert.equal(status.supported, true);
  assert.deepEqual(status.accessibility, { detectable: false, granted: null });
});

test("non-macOS returns unsupported without detecting trust or opening settings", async () => {
  for (const platform of ["linux", "win32"] as const) {
    const deps: MacosPermissionsDeps = {
      platform,
      systemPreferences: { isTrustedAccessibilityClient: () => assert.fail("Unexpected trust check") },
      openExternal: async () => assert.fail("Unexpected settings launch"),
    };
    const status = getMacosPermissionsStatus({ prompt: true }, deps);
    assert.equal(status.platform, platform);
    assert.equal(status.supported, false);
    assert.deepEqual(status.accessibility, { detectable: false, granted: null });
    assert.deepEqual(status.automation, { detectable: false, granted: null, reason: "unsupported-platform" });
    assert.deepEqual(await openMacosPermissionPane({ pane: "automation" }, deps), {
      opened: false, supported: false, pane: "automation",
    });
  }
});

test("macOS opens only the two frozen privacy pane URLs", async () => {
  const urls: string[] = [];
  const deps: MacosPermissionsDeps = {
    platform: "darwin",
    openExternal: async (url) => { urls.push(url); },
  };
  assert.equal(Object.isFrozen(MACOS_PRIVACY_PANE_URLS), true);
  for (const pane of ["accessibility", "automation"] as const) {
    assert.deepEqual(await openMacosPermissionPane({ pane }, deps), { opened: true, supported: true, pane });
  }
  assert.deepEqual(urls, [
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  ]);
});

test("invalid permission parameters fail before platform handling", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    for (const prompt of [null, 1, "false"]) {
      assert.throws(() => getMacosPermissionsStatus({ prompt }, { platform }), { code: "INVALID_ARGUMENT" });
    }
    for (const pane of [undefined, "", "automation?extra=1", "__proto__", "toString", MACOS_PRIVACY_PANE_URLS.accessibility]) {
      await assert.rejects(openMacosPermissionPane({ pane }, { platform }), { code: "INVALID_ARGUMENT" });
    }
  }
});

test("opening settings reports a missing launcher and preserves launch errors", async () => {
  const params = { pane: "accessibility" };
  await assert.rejects(openMacosPermissionPane(params, { platform: "darwin" }), { code: "UNAVAILABLE" });
  const failure = new Error("System Settings launch failed");
  await assert.rejects(openMacosPermissionPane(params, {
    platform: "darwin",
    openExternal: async () => { throw failure; },
  }), (error) => error === failure);
});
