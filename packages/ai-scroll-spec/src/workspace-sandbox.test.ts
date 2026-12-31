import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test } from "node:test";
import { resolveWorkspaceExtraWritePaths } from "./workspace-sandbox.js";

test("Windows workspace write paths reject protected overlaps across spelling and separators", async () => {
  const homeDir = "C:\\Users\\Alice";
  const hikooHome = homeDir + "\\.hikoo";
  const options = {
    platform: "win32" as const, homeDir,
    env: { LOCALAPPDATA: homeDir + "\\AppData\\Local", HIKOO_PRIVATE_HOME: "C:\\Hikoo\\Café" },
    canonicalize: async (path: string) => path,
    existingDirectory: async (path: string) => win32.normalize(path),
  };
  for (const path of ["c:/USERS/Alice/.HIKOO/sub", "c:/users/Alice/AppData/LOCAL/hikoo/private",
    "c:/HIKOO/Cafe\u0301/credentials", "c:/Users/Alice/AppData/Local", "c:/"]) {
    await assert.rejects(resolveWorkspaceExtraWritePaths([path], hikooHome, options),
      { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_PROTECTED", path } });
  }
  const allowed = ["C:\\Users\\Alice\\.hikoo-tools", "D:\\Hikoo\\Café", "\\\\server\\share\\测试 用户\\O'Neil's (Repo)"];
  assert.deepEqual(await resolveWorkspaceExtraWritePaths(allowed, hikooHome, options), allowed);
});

test("existing custom private home is protected alongside normal workspace directories", async t => {
  const homeDir = await realpath(await mkdtemp(join(tmpdir(), "hikoo-private-path-")));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const hikooHome = join(homeDir, ".hikoo");
  const privateHome = join(homeDir, "private");
  const extra = join(homeDir, "work");
  await Promise.all([privateHome, extra].map(path => mkdir(path)));
  const options = { homeDir, env: { HIKOO_PRIVATE_HOME: privateHome } };
  await assert.rejects(resolveWorkspaceExtraWritePaths([privateHome], hikooHome, options),
    { code: "INVALID_ARGUMENT", details: { code: "SANDBOX_WRITE_PATH_PROTECTED", path: privateHome } });
  assert.deepEqual(await resolveWorkspaceExtraWritePaths([extra], hikooHome, options), [await realpath(extra)]);
});
