import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installPingEnabled } from "../market-plugins.js";
import { setTestEnv } from "./daemon-fixture.js";

test("the anonymous install count is on by default and off by preference or environment", async t => {
  const home = await mkdtemp(join(tmpdir(), "install-ping-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const preferences = (value: unknown) => writeFile(join(home, "desktop", "ui-preferences.json"), JSON.stringify(value));
  setTestEnv(t, "HIKOO_DISABLE_INSTALL_PING", "");
  assert.equal(await installPingEnabled(home), true);
  await mkdir(join(home, "desktop"), { recursive: true });
  await preferences({ marketInstallPing: false });
  assert.equal(await installPingEnabled(home), false);
  await preferences({ marketInstallPing: true });
  assert.equal(await installPingEnabled(home), true);
  setTestEnv(t, "HIKOO_DISABLE_INSTALL_PING", "1");
  assert.equal(await installPingEnabled(home), false);
});
