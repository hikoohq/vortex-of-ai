import * as assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CHANNEL_PROVIDER_CAPABILITY } from "@hikoo-core/ai-law-contracts";
import { writePluginFixture } from "./daemon-fixture.js";
import { setupSessions } from "./session-fixture.js";

test("channel replacement drains and releases the subscription before activating, and recovers on failure", { timeout: 15_000 }, async t => {
  const { root, runtime } = await setupSessions(t);
  const id = "hikoo.channel-replace-probe";
  const cursor = join(root, "cursor.json"), poll = join(root, "subscription.json");
  const previousCursor = '{"account":"test","next":49,"enabled":true}\n';
  await writeFile(cursor, previousCursor);
  async function release(version: string, fail = false) {
    const dir = join(root, version);
    const manifest = await writePluginFixture(dir, { id, version, name: "Channel", entry: { module: "./index.mjs" },
      capabilities: [{ name: CHANNEL_PROVIDER_CAPABILITY, version: 1, methods: ["poll.state"] }] }, "async () => {" +
      "const fs = await import('node:fs/promises');" +
      "const poll = " + JSON.stringify(poll) + "; const cursor = " + JSON.stringify(cursor) + ";" +
      "const version = " + JSON.stringify(version) + ";" +
      "await fs.writeFile(poll, version, {flag:'wx'});" +
      (fail ? `await fs.rm(poll);
        const { internalError } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-law-contracts"))});
        throw internalError("fixture candidate fails");` : "") +
      "return { methods: { 'poll.state': async () => ({version, cursor: await fs.readFile(cursor,'utf8')}) }," +
      "async dispose() { await fs.rm(poll); } }; }");
    return [manifest, dir] as const;
  }
  runtime.registerManifest(...await release("1.0.0"));
  const old = await runtime.lease(id), next = await release("1.1.0");
  const upgrading = runtime.replace(...next, async () => {
    assert.equal(await readFile(poll, "utf8"), "1.1.0");
  });
  await assert.rejects(runtime.call(id, "poll.state"), { code: "UNAVAILABLE" });
  assert.equal(await readFile(poll, "utf8"), "1.0.0");
  old.release();
  await upgrading;
  assert.deepEqual(await runtime.call(id, "poll.state"), { version: "1.1.0", cursor: previousCursor });

  const failed = await release("1.2.0", true);
  await assert.rejects(runtime.replace(...failed, async () => assert.fail("candidate was published")), /fixture candidate fails/);
  assert.equal(await readFile(poll, "utf8"), "1.1.0");
  assert.deepEqual(await runtime.call(id, "poll.state"), { version: "1.1.0", cursor: previousCursor });
  assert.equal(runtime.getPluginManifest(id)?.version, "1.1.0");
});
