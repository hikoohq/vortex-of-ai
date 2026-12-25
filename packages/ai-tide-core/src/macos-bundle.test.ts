import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, posix } from "node:path";
import { test } from "node:test";
import { resolveElectronNodeExecPath, resolveMacMainAppExecPath, resolveOuterMacAppBundlePath } from "./macos-bundle.js";

function binaries(bundle: string) {
  const name = posix.basename(bundle, ".app");
  return {
    main: posix.join(bundle, "Contents", "MacOS", name),
    helper: posix.join(bundle, "Contents", "Frameworks", name + " Helper.app", "Contents", "MacOS", name + " Helper"),
  };
}

test("packed apps resolve the outer bundle, Node Helper and GUI executable in either direction", () => {
  const bundles = [
    "/Applications/Hikoo/Hikoo.app",
    ...["As AI Has Written", "Echoes of AI", "Gate of AI", "Hand of AI", "Library of AI", "Path of AI"]
      .map(name => "/Applications/" + name + ".app"),
    "/Volumes/Gate of AI/Gate of AI.app",
    "/private/var/folders/ab/cd/T/AppTranslocation/id/d/Path of AI.app",
  ];
  for (const bundle of bundles) {
    const { main, helper } = binaries(bundle);
    const opts = { platform: "darwin", isExecutable: (file: string) => file === main || file === helper } as const;
    assert.equal(resolveOuterMacAppBundlePath(main), bundle);
    assert.equal(resolveOuterMacAppBundlePath(helper), bundle);
    assert.equal(resolveOuterMacAppBundlePath(bundle + "/Contents/Resources/app.asar.unpacked"), bundle);
    assert.equal(resolveElectronNodeExecPath(main, opts), helper);
    assert.equal(resolveElectronNodeExecPath(helper, opts), helper);
    assert.equal(resolveMacMainAppExecPath(helper, opts), main);
    assert.equal(resolveMacMainAppExecPath(main, opts), main);
  }
  assert.equal(resolveOuterMacAppBundlePath("/opt/node/bin/node"), undefined);
});

test("uses the bundle basename as a fallback and preserves non-macOS or non-bundled binaries", () => {
  const bundle = "/Applications/Gate of AI.app", { helper } = binaries(bundle);
  const execPath = bundle + "/Contents/MacOS/Hikoo";
  const checked: string[] = [];
  const isExecutable = (path: string) => { checked.push(path); return path === helper; };
  assert.equal(resolveElectronNodeExecPath(execPath, { platform: "darwin", isExecutable }), helper);
  assert.deepEqual(checked, [bundle + "/Contents/Frameworks/Hikoo Helper.app/Contents/MacOS/Hikoo Helper", helper]);
  for (const platform of ["linux", "win32"] as const) {
    const opts = { platform, isExecutable: () => assert.fail("unexpected probe outside macOS") };
    assert.equal(resolveElectronNodeExecPath(execPath, opts), execPath);
    assert.equal(resolveMacMainAppExecPath(helper, opts), helper);
  }
  assert.equal(resolveElectronNodeExecPath("/usr/local/bin/node", { platform: "darwin", isExecutable }), "/usr/local/bin/node");
});

test("skips missing, non-executable and directory candidates", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(posix.join(tmpdir(), "hikoo bundle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { main, helper } = binaries(posix.join(root, "Gate of AI.app"));
  const opts = { platform: "darwin" } as const;
  assert.equal(resolveElectronNodeExecPath(main, opts), main);
  assert.equal(resolveMacMainAppExecPath(helper, opts), helper);
  await mkdir(dirname(helper), { recursive: true });
  await writeFile(helper, "", { mode: 0o600 });
  assert.equal(resolveElectronNodeExecPath(main, opts), main);
  await chmod(helper, 0o700);
  assert.equal(resolveElectronNodeExecPath(main, opts), helper);
  await rm(helper);
  await mkdir(helper);
  assert.equal(resolveElectronNodeExecPath(main, opts), main);
});
