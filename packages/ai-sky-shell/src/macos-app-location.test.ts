import * as assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  dismissRelocatePrompt,
  extractMacosAppBundlePath,
  formatMacosRelocateError,
  inspectMacosAppLocation,
  isPermissionError,
  isRelocatePromptDismissed,
  readMacosBundleIdentifier,
  relocateMacosAppToFamilyDir,
} from "./macos-app-location.js";

async function tempRoot(t: TestContext): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-macos-relocate-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function createFakeAppBundle(
  parentDir: string,
  appName: string,
  versionMarker: string,
  bundleId?: string,
) {
  const bundle = join(parentDir, `${appName}.app`);
  const macosDir = join(bundle, "Contents", "MacOS");
  await mkdir(macosDir, { recursive: true });
  const execPath = join(macosDir, appName);
  await writeFile(execPath, `#!/bin/sh\n# ${versionMarker}\n`, { mode: 0o755 });
  await writeFile(join(bundle, "Contents", "marker.txt"), versionMarker, "utf8");
  if (bundleId !== undefined) {
    await writeFile(
      join(bundle, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>\n`,
      "utf8",
    );
  }
  return { bundle, execPath };
}

test("extractMacosAppBundlePath parses packaged .app executable paths only", () => {
  assert.equal(
    extractMacosAppBundlePath("/Volumes/Gate of AI/Gate of AI.app/Contents/MacOS/Gate of AI"),
    "/Volumes/Gate of AI/Gate of AI.app",
  );
  assert.equal(extractMacosAppBundlePath("/usr/local/bin/node"), undefined);
  assert.equal(extractMacosAppBundlePath("relative/Hikoo.app/Contents/MacOS/Hikoo"), undefined);
});

test("inspectMacosAppLocation retains all 5 entry sources and marks only top-level Applications for post-relocate Trash", async (t) => {
  const root = await tempRoot(t);
  const appsRoot = join(root, "Applications");
  const userHome = join(root, "home");
  await Promise.all([
    mkdir(join(appsRoot, "Hikoo"), { recursive: true }),
    mkdir(join(userHome, "Downloads"), { recursive: true }),
    mkdir(join(userHome, "Desktop"), { recursive: true }),
    mkdir(join(userHome, "CustomDir"), { recursive: true }),
  ]);

  const inFamily = await createFakeAppBundle(join(appsRoot, "Hikoo"), "Gate of AI", "v1", "com.hikoohq.gate-of-ai");
  assert.equal((await inspectMacosAppLocation({
    execPath: inFamily.execPath,
    appName: "Gate of AI",
    isPackaged: true,
    platform: "darwin",
    applicationsRoot: appsRoot,
    userHome,
    env: {},
  })).shouldPrompt, false);

  const inTopLevel = await createFakeAppBundle(appsRoot, "Hikoo", "v1", "com.hikoohq.desktop");
  const topLevel = await inspectMacosAppLocation({
    execPath: inTopLevel.execPath,
    appName: "Hikoo",
    isPackaged: true,
    platform: "darwin",
    applicationsRoot: appsRoot,
    userHome,
    env: {},
  });
  assert.equal(topLevel.shouldPrompt, true);
  if (topLevel.shouldPrompt) {
    assert.equal(topLevel.sourceKind, "top-level-applications");
    assert.equal(topLevel.fromReadOnlyVolume, false);
    assert.equal(topLevel.shouldTrashSourceAfterRelocate, true);
  }

  for (const [label, execPath] of [
    ["dmg", "/Volumes/Gate of AI/Gate of AI.app/Contents/MacOS/Gate of AI"],
    ["translocation", "/private/var/folders/xx/abc/T/AppTranslocation/1234/d/Gate of AI.app/Contents/MacOS/Gate of AI"],
  ] as const) {
    const res = await inspectMacosAppLocation({
      execPath,
      appName: "Gate of AI",
      isPackaged: true,
      platform: "darwin",
      applicationsRoot: appsRoot,
      userHome,
      env: {},
    });
    assert.equal(res.shouldPrompt, true, label);
    if (res.shouldPrompt) {
      assert.equal(res.sourceKind, "read-only-volume", label);
      assert.equal(res.fromReadOnlyVolume, true, label);
      assert.equal(res.shouldTrashSourceAfterRelocate, false, label);
    }
  }

  for (const dir of ["Downloads", "Desktop"] as const) {
    const bundle = await createFakeAppBundle(join(userHome, dir), "Hikoo", "v1", "com.hikoohq.desktop");
    const res = await inspectMacosAppLocation({
      execPath: bundle.execPath,
      appName: "Hikoo",
      isPackaged: true,
      platform: "darwin",
      applicationsRoot: appsRoot,
      userHome,
      env: {},
    });
    assert.equal(res.shouldPrompt, true, dir);
    if (res.shouldPrompt) {
      assert.equal(res.sourceKind, "user-transient", dir);
      assert.equal(res.shouldTrashSourceAfterRelocate, false, dir);
    }
  }

  const inCustom = await createFakeAppBundle(join(userHome, "CustomDir"), "Hikoo", "v1", "com.hikoohq.desktop");
  assert.equal((await inspectMacosAppLocation({
    execPath: inCustom.execPath,
    appName: "Hikoo",
    isPackaged: true,
    platform: "darwin",
    applicationsRoot: appsRoot,
    userHome,
    env: {},
  })).shouldPrompt, false);
});

test("relocateMacosAppToFamilyDir verifies CFBundleIdentifier, preserves sibling apps, and rolls back cleanly on onRelocated failure", async (t) => {
  const root = await tempRoot(t);
  const appsRoot = join(root, "Applications");
  const familyDir = join(appsRoot, "Hikoo");
  const sourceDir = join(root, "dmg");
  await Promise.all([mkdir(familyDir, { recursive: true }), mkdir(sourceDir, { recursive: true })]);

  const sibling = await createFakeAppBundle(familyDir, "Hikoo", "sibling-v1", "com.hikoohq.desktop");
  const oldGate = await createFakeAppBundle(familyDir, "Gate of AI", "gate-v1", "com.hikoohq.gate-of-ai");
  const newGate = await createFakeAppBundle(sourceDir, "Gate of AI", "gate-v2", "com.hikoohq.gate-of-ai");
  assert.equal(await readMacosBundleIdentifier(oldGate.bundle), "com.hikoohq.gate-of-ai");

  const copyBundle = (src: string, dst: string) => cp(src, dst, { recursive: true, verbatimSymlinks: true });

  // 1) Failure in onRelocated must restore v1 target and leave zero staging/backup leftovers.
  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: newGate.bundle,
      appName: "Gate of AI",
      expectedBundleId: "com.hikoohq.gate-of-ai",
      applicationsRoot: appsRoot,
      copyBundle,
      onRelocated: async () => {
        throw new Error("autostart refresh failed");
      },
    }),
    /autostart refresh failed/,
  );
  assert.equal(await readFile(join(oldGate.bundle, "Contents", "marker.txt"), "utf8"), "gate-v1");
  assert.equal(await readFile(join(sibling.bundle, "Contents", "marker.txt"), "utf8"), "sibling-v1");
  assert.deepEqual((await readdir(familyDir)).sort(), ["Gate of AI.app", "Hikoo.app"]);

  // 2) Successful relocation replaces target, preserves sibling, invokes onRelocated with targetExecPath, and cleans backup.
  const relocatedExecPaths: string[] = [];
  const result = await relocateMacosAppToFamilyDir({
    sourceBundlePath: newGate.bundle,
    appName: "Gate of AI",
    expectedBundleId: "com.hikoohq.gate-of-ai",
    applicationsRoot: appsRoot,
    copyBundle,
    onRelocated: async (execPath) => {
      relocatedExecPaths.push(execPath);
    },
  });
  assert.equal(result.replacedExisting, true);
  assert.equal(await readFile(join(oldGate.bundle, "Contents", "marker.txt"), "utf8"), "gate-v2");
  assert.equal(await readFile(join(sibling.bundle, "Contents", "marker.txt"), "utf8"), "sibling-v1");
  assert.deepEqual(relocatedExecPaths, [join(oldGate.bundle, "Contents", "MacOS", "Gate of AI")]);
  assert.deepEqual((await readdir(familyDir)).sort(), ["Gate of AI.app", "Hikoo.app"]);
});

test("relocateMacosAppToFamilyDir refuses same-name foreign app, plain directory, and symlink targets with zero mutations", async (t) => {
  const root = await tempRoot(t);
  const appsRoot = join(root, "Applications");
  const familyDir = join(appsRoot, "Hikoo");
  const sourceDir = join(root, "dmg");
  await Promise.all([mkdir(familyDir, { recursive: true }), mkdir(sourceDir, { recursive: true })]);

  const sibling = await createFakeAppBundle(familyDir, "Hikoo", "sibling-v1", "com.hikoohq.desktop");
  const newGate = await createFakeAppBundle(sourceDir, "Gate of AI", "gate-v2", "com.hikoohq.gate-of-ai");
  const copyBundle = (src: string, dst: string) => cp(src, dst, { recursive: true, verbatimSymlinks: true });

  // Case A: Same-name bundle with different CFBundleIdentifier.
  const foreign = await createFakeAppBundle(familyDir, "Gate of AI", "foreign-data", "com.other.unrelated");
  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: newGate.bundle,
      appName: "Gate of AI",
      expectedBundleId: "com.hikoohq.gate-of-ai",
      applicationsRoot: appsRoot,
      copyBundle,
    }),
    /其他应用|无法确认应用标识/,
  );
  assert.equal(await readFile(join(foreign.bundle, "Contents", "marker.txt"), "utf8"), "foreign-data");
  assert.equal(await readFile(join(sibling.bundle, "Contents", "marker.txt"), "utf8"), "sibling-v1");
  assert.deepEqual((await readdir(familyDir)).sort(), ["Gate of AI.app", "Hikoo.app"]);

  // Case B: Plain directory with no Info.plist.
  await rm(foreign.bundle, { recursive: true, force: true });
  await mkdir(foreign.bundle);
  await writeFile(join(foreign.bundle, "user-note.txt"), "keep-me", "utf8");
  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: newGate.bundle,
      appName: "Gate of AI",
      expectedBundleId: "com.hikoohq.gate-of-ai",
      applicationsRoot: appsRoot,
      copyBundle,
    }),
    /其他应用|无法确认应用标识/,
  );
  assert.equal(await readFile(join(foreign.bundle, "user-note.txt"), "utf8"), "keep-me");

  // Case C: Target is a symlink pointing back to source.
  await rm(foreign.bundle, { recursive: true, force: true });
  await symlink(newGate.bundle, foreign.bundle);
  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: newGate.bundle,
      appName: "Gate of AI",
      expectedBundleId: "com.hikoohq.gate-of-ai",
      applicationsRoot: appsRoot,
      copyBundle,
    }),
    /符号链接/,
  );
  assert.equal(existsSync(newGate.bundle), true);
  assert.deepEqual((await readdir(familyDir)).sort(), ["Gate of AI.app", "Hikoo.app"]);
});

test("formatMacosRelocateError and EACCES/EPERM failure leave zero staging/backup leftovers", async (t) => {
  const root = await tempRoot(t);
  const appsRoot = join(root, "Applications");
  const familyDir = join(appsRoot, "Hikoo");
  const sourceDir = join(root, "dmg");
  await Promise.all([mkdir(familyDir, { recursive: true }), mkdir(sourceDir, { recursive: true })]);
  const src = await createFakeAppBundle(sourceDir, "Path of AI", "v1", "com.hikoohq.path-of-ai");

  const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  assert.equal(isPermissionError(eacces), true);
  assert.equal(isPermissionError(Object.assign(new Error("fail"), { stderr: "ditto: Permission denied" })), true);
  const formatted = formatMacosRelocateError(eacces, "Path of AI");
  assert.equal(formatted.permissionDenied, true);
  assert.match(formatted.message, /无写入权限/);

  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: src.bundle,
      appName: "Path of AI",
      expectedBundleId: "com.hikoohq.path-of-ai",
      applicationsRoot: appsRoot,
      copyBundle: async (_s, dst) => {
        await mkdir(dst, { recursive: true });
        throw eacces;
      },
    }),
    /EACCES/,
  );
  assert.deepEqual(await readdir(familyDir), []);
  assert.equal(existsSync(src.bundle), true);
});

test("relocateMacosAppToFamilyDir rejects symlinked Hikoo directory outside Applications", async (t) => {
  const root = await tempRoot(t);
  const appsRoot = join(root, "Applications");
  const escapeDir = join(root, "outside");
  const sourceDir = join(root, "dmg");
  await Promise.all([mkdir(appsRoot), mkdir(escapeDir), mkdir(sourceDir)]);
  await symlink(escapeDir, join(appsRoot, "Hikoo"));
  const src = await createFakeAppBundle(sourceDir, "Path of AI", "v1", "com.hikoohq.path-of-ai");

  await assert.rejects(
    relocateMacosAppToFamilyDir({
      sourceBundlePath: src.bundle,
      appName: "Path of AI",
      expectedBundleId: "com.hikoohq.path-of-ai",
      applicationsRoot: appsRoot,
      copyBundle: (s, d) => cp(s, d, { recursive: true }),
    }),
    /directory|outside Applications/,
  );
});

test("dismissRelocatePrompt persists dismissal per bundleId and source path", async (t) => {
  const root = await tempRoot(t);
  const home = join(root, "hikoo-home");
  await mkdir(home, { recursive: true });
  assert.equal(await isRelocatePromptDismissed(home, "com.hikoohq.desktop", "/Applications/Hikoo.app"), false);
  await dismissRelocatePrompt(home, "com.hikoohq.desktop", "/Applications/Hikoo.app");
  assert.equal(await isRelocatePromptDismissed(home, "com.hikoohq.desktop", "/Applications/Hikoo.app"), true);
  assert.equal(await isRelocatePromptDismissed(home, "com.hikoohq.desktop", "/Volumes/Hikoo/Hikoo.app"), false);
});
