import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessQuotaUpdate } from "@hikoo-core/ai-law-contracts";
import { manualQuotaReader } from "./manual-quota.js";
import { runProcess } from "./process.js";

test("online authorization can run the quota command without forcing a manual refresh", async t => {
  const root = await mkdtemp(join(tmpdir(), "manual-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = t.mock.fn(runProcess);
  const read = manualQuotaReader(["-e", "process.stdout.write('42')"], (stdout, checkedAt) => ({
    state: "ok", source: "adapter-query", checkedAt, remaining: Number(stdout),
  }), run);
  const passive = { manual: false, entryPath: process.execPath };
  const automatic = { ...passive, allowOnline: true };
  const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
  const cached = { state: "ok", source: "adapter-query", checkedAt: new Date().toISOString(), remaining: 75 } as const;
  assert.equal(await read(passive, root, env, cached), cached);
  assert.equal(await read({ ...automatic, entryPath: "relative" }, root, env, null), null);
  assert.equal(run.mock.callCount(), 0);
  assert.equal((await read(automatic, root, env, cached))?.remaining, 42);
  assert.equal(run.mock.callCount(), 1);
});

test("manual quota coalesces by profile and generation only while the reader is running", async t => {
  const root = await mkdtemp(join(tmpdir(), "manual-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, "profile"), alias = join(root, "profile-alias");
  await mkdir(profile);
  await symlink(profile, alias, "junction");
  let launches = 0;
  const read = manualQuotaReader(["usage", "--json"], (_data, checkedAt) => ({ state: "ok", checkedAt, source: "adapter-query" }),
    async (_command, args, options) => {
      launches++;
      assert.deepEqual(args, ["usage", "--json"]);
      assert.ok(options!.timeoutMs! <= 30_000);
      await delay(25);
      return { code: 0, signal: null, stdout: "{}", stderr: "", timedOut: false };
    });
  const manual = { manual: true, entryPath: process.execPath };
  assert.equal(await read({ ...manual, manual: false }, profile, {}, null), null);
  assert.equal(await read({ manual: true }, profile, {}, null), null);
  assert.equal(launches, 0);
  const [first, joined, replaced, isolated] = await Promise.all([
    read(manual, profile, {}, null),
    read(manual, alias, {}, null),
    read({ ...manual, generation: 1 }, profile, {}, null),
    read(manual, root, {}, null),
  ]);
  assert.equal(first, joined);
  assert.notEqual(replaced, first);
  assert.notEqual(isolated, first);
  assert.equal(first?.cooldownUntil, undefined);
  assert.equal(launches, 3);
  assert.notEqual(await read(manual, profile, {}, null), first);
  assert.equal(launches, 4);
});

test("manual quota distinguishes upstream rate limits from login failures, metadata and timeouts", async () => {
  let diagnostic = "", timedOut = false;
  const read = manualQuotaReader(["usage"], () => null,
    async () => ({ code: 1, signal: null, stdout: "", stderr: diagnostic, timedOut }));
  const refresh = (cached: HarnessQuotaUpdate | null = null) => read({ manual: true, entryPath: process.execPath }, process.cwd(), {}, cached);
  for (diagnostic of ["HTTP/2 429", '{"statusCode":429}', '429 {"error":{"message":"try later"}}', "Request rejected (429)",
    "Too many requests", "rate limit", "Rate limit exceeded", '{"error":"rate_limited"}']) {
    const report = await refresh();
    assert.equal(report?.source, "runtime-error", diagnostic);
    assert.equal(report?.state, "exhausted");
    assert.equal(report?.cooldownUntil, undefined);
  }
  for (diagnostic of ["Invalid input at line 429", "429 rows could not be read", '{"rate_limit":100,"rate_limit_reached":0,"error":"try later"}']) {
    assert.equal((await refresh())?.errorKind, "transient", diagnostic);
  }
  for (diagnostic of ['{"rate_limit":100,"error":"not logged in"}', "Login required\nRate limit exceeded"]) {
    assert.equal((await refresh())?.errorKind, "auth", diagnostic);
  }

  timedOut = true;
  diagnostic = "HTTP/2 429";
  const cached = { state: "ok", source: "adapter-query", remaining: 25, checkedAt: "2026-01-01T00:00:00Z" } as const;
  assert.deepEqual(await refresh(cached), { ...cached, stale: true, errorKind: "transient" });
});
