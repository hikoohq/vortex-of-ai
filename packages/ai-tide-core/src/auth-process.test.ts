import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DETAIL_CODES } from "@hikoo-core/ai-law-contracts";
import { isolatedAuthDirectory } from "./auth-process.js";

test("managed profiles under HOME are isolated from HOME itself and the native profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "auth-profile-"));
  const home = join(root, "home");
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previousHome = process.env[homeKey];
  process.env[homeKey] = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env[homeKey];
    else process.env[homeKey] = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(homedir(), home);
  const native = join(home, ".gemini");
  const nativeProfile = join(native, "nested");
  const account = join(home, "Library", "Application Support", "Hikoo", "private", "fixture", "harness-accounts", "agy", "work");
  const alias = join(home, "native-alias");
  const file = join(account, "auth.json");
  await Promise.all([mkdir(account, { recursive: true }), mkdir(nativeProfile, { recursive: true })]);
  await symlink(native, alias, process.platform === "win32" ? "junction" : "dir");
  await writeFile(file, "fixture");

  assert.equal(await isolatedAuthDirectory(account, native), account);
  assert.equal(await isolatedAuthDirectory(account, home), account);
  const invalid = { code: "FAILED_PRECONDITION", details: { code: DETAIL_CODES.ISOLATED_PROFILE_INVALID } };
  for (const dir of [undefined, "relative", home, native, nativeProfile, join(alias, "nested"), file,
    join(file, "nested"), join(account, "missing")]) {
    await assert.rejects(isolatedAuthDirectory(dir, native), invalid);
  }
});
