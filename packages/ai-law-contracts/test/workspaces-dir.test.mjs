import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultWorkspacesDirPath, hasAsciiWorkspaceSlug, resolveDefaultWorkspacesDir, sanitizeUiPreferences,
  slugifyWorkspaceDirName, suggestWorkspaceRootPath, uiPreferencesEqual, workspaceRootPathKey,
} from "../dist/index.js";

test("workspace paths can be suggested in a browser on POSIX and Windows", () => {
  assert.equal(defaultWorkspacesDirPath("/users/sample/", "linux"), "/users/sample/hikoo-workspaces");
  assert.equal(resolveDefaultWorkspacesDir("~\\Projects\\", "C:\\Users\\Sample", "win32"), "C:\\Users\\Sample\\Projects");
  assert.equal(resolveDefaultWorkspacesDir(), "~/hikoo-workspaces");
  assert.equal(slugifyWorkspaceDirName("  Café Notes!  "), "cafe-notes");
  assert.equal(slugifyWorkspaceDirName("工作区"), "workspace");
  assert.equal(slugifyWorkspaceDirName("COM1"), "com1-ws");
  assert.equal(suggestWorkspaceRootPath("C:\\Projects", "Example", {
    existingPaths: ["c:/PROJECTS/Example", "C:\\Projects\\example-2\\"], platform: "win32",
  }), "C:\\Projects\\example-3");
});

test("workspace matching and suggestions recognize macOS aliases without changing the display path", () => {
  for (const name of ["tmp", "var", "etc"]) {
    assert.equal(workspaceRootPathKey(`/private/${name}/Hikoo/Daily/`, "darwin"),
      workspaceRootPathKey(`/${name}/hikoo/daily`, "darwin"));
  }
  assert.equal(suggestWorkspaceRootPath("/tmp/hikoo", "Alpha App", {
    existingPaths: ["/private/tmp/hikoo/alpha-app"], platform: "darwin",
  }), "/tmp/hikoo/alpha-app-2");
  assert.notEqual(workspaceRootPathKey("/private/tmp/project", "linux"), workspaceRootPathKey("/tmp/project", "linux"));
  assert.notEqual(workspaceRootPathKey("/private/tmp2/project", "darwin"), workspaceRootPathKey("/tmp2/project", "darwin"));
  assert.equal(hasAsciiWorkspaceSlug("工作区"), false);
  assert.equal(hasAsciiWorkspaceSlug("工作区 Café"), true);
});

test("default workspace directory settings preserve other patches and support removal", () => {
  const saved = sanitizeUiPreferences({ defaultWorkspacesDir: "  /some/workspaces " });
  assert.equal(saved.defaultWorkspacesDir, "/some/workspaces");
  for (const patch of [{}, { defaultWorkspacesDir: 2 }, { defaultWorkspacesDir: "/broken\npath" }]) {
    assert.equal(uiPreferencesEqual(sanitizeUiPreferences(patch, saved), saved), true);
  }
  for (const value of ["", "   ", null, undefined]) {
    const cleared = sanitizeUiPreferences({ defaultWorkspacesDir: value }, saved);
    assert.equal(Object.hasOwn(cleared, "defaultWorkspacesDir"), false);
    assert.equal(uiPreferencesEqual(cleared, saved), false);
  }
});
