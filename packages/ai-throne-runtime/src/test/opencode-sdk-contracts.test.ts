import * as assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { HARNESS_ACCOUNTS_CHANGED_EVENT, type HarnessAccountsChangedEvent, type HarnessAuthStartResult,
  type HarnessInstallation, type HarnessLoginShareOptions } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { bundledFakeAdapter, sandbox, setTestEnv } from "./daemon-fixture.js";
import { bridgeAdapter, setupSessions } from "./session-fixture.js";

async function stubOpen(t: TestContext, dir: string, script: string) {
  await writeFile(join(dir, "open"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  setTestEnv(t, "PATH", dir + delimiter + (process.env.PATH ?? ""));
}

test("shareLogin forwards installation through adapter RPC, sessionLocation, and Locations.openTerminal", async (t) => {
  const f = await setupSessions(t);
  await f.confirm();
  const seen: HarnessLoginShareOptions[] = [];
  Object.assign(f.adapter, { shareLogin: async (options: HarnessLoginShareOptions) => { seen.push(options); } });
  const bridged = await bridgeAdapter(f, "example.share-adapter");
  const expected: HarnessInstallation = {
    targetId: f.adapter.targetId, displayName: f.adapter.displayName, kind: f.adapter.kind,
    entryPath: await realpath(f.entryPath), version: "1.0.0", available: true,
  };
  await bridged.shareLogin({ nativeDir: f.adapter.nativeDir, harnessDir: join(f.root, "rpc-harness"), installation: expected });
  assert.deepEqual(seen.at(-1)?.installation, expected);
  const opened = await f.call<{ id: string }>("sessions.openMember", { workspaceId: "project", memberId: "lead" });
  assert.deepEqual(seen.at(-1)?.installation, expected);
  await f.call("harness.closeSession", { sessionId: opened.id });
  await stubOpen(t, f.root, "exit 0");
  await f.core("locations.openTerminal", { workspaceId: "project", memberId: "lead" });
  assert.deepEqual(seen.at(-1)?.installation, expected);
});

test("standalone login opens the external terminal with custom or default adapter arguments", { timeout: 8_000 }, async t => {
  const f = await sandbox(t), entryPath = join(f.root, "login-cli");
  const argsLog = join(f.root, "terminal-args.log"), openLog = join(f.root, "open.log");
  await writeFile(entryPath, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsLog)}\n`, { mode: 0o755 });
  await stubOpen(t, f.root, `[ "$1" = "-a" ] && [ "$2" = "Terminal" ] || exit 1
printf '%s\\n' "$2" > ${JSON.stringify(openLog)}
exec "$3"`);
  const pkg = await bundledFakeAdapter(f.root, `
    let flow = 0;
    adapter.authStart = async () => ({
      flowId: String(++flow), kind: "terminal", ...(flow === 1 && { terminalArgs: ["auth", "login", "--standalone"] }),
    });
    adapter.authCancel = async () => ({ cancelled: true });
  `);
  await writeResource(f.home, "harness", "local", { id: "local", targetId: "fake-cli", entryPath });
  await f.start({ adapterPackages: [pkg] });
  const standalone = await f.connect("shell", undefined, true);
  const core = (method: string, params: Record<string, unknown>) => standalone.call("vortex.core", method, params);
  const ref = { accountId: "daily", harnessId: "local" };
  const { digest } = await core("harness.preview", { harnessId: ref.harnessId }) as { digest: string };
  await core("harness.confirm", { harnessId: ref.harnessId, digest });
  await core("harnessAccounts.create", { id: ref.accountId, targetId: "fake-cli", label: "Daily" });
  for (const suffix of [["--standalone"], []]) {
    await writeFile(openLog, "");
    const completed = new Promise<void>(resolve => {
      const off = standalone.onEvent((topic, payload) => {
        if (topic !== HARNESS_ACCOUNTS_CHANGED_EVENT || (payload as HarnessAccountsChangedEvent).state !== "logged-in") return;
        off();
        resolve();
      });
      t.after(off);
    });
    assert.equal((await core("harnessAccounts.auth.start", ref) as HarnessAuthStartResult).kind, "terminal");
    assert.equal(await readFile(openLog, "utf8"), "Terminal\n");
    await completed;
    assert.deepEqual((await readFile(argsLog, "utf8")).trimEnd().split("\n"), ["auth", "login", ...suffix]);
  }
});
