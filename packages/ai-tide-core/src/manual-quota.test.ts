import { strict as assert } from "node:assert";
import { test } from "node:test";
import { manualQuotaReader } from "./manual-quota.js";

test("manual quota requires the explicit action and executable, coalesces by profile and cools down", async () => {
  let launches = 0, now = 1_700_000_000_000;
  const read = manualQuotaReader(["usage", "--json"], (_data, checkedAt) => ({ state: "ok", checkedAt, source: "adapter-query" }),
    async (_command, args, options) => {
      launches++;
      assert.deepEqual(args, ["usage", "--json"]);
      assert.ok(options!.timeoutMs! <= 30_000);
      return { code: 0, signal: null, stdout: "{}", stderr: "", timedOut: false };
    }, () => now);
  const manual = { manual: true, entryPath: process.execPath };
  assert.equal(await read({ ...manual, manual: false }, process.cwd(), {}, null), null);
  assert.equal(await read({ manual: true }, process.cwd(), {}, null), null);
  assert.equal(launches, 0);
  const [first, joined] = await Promise.all([read(manual, process.cwd(), {}, null), read(manual, process.cwd(), {}, null)]);
  assert.equal(first, joined);
  assert.equal(first?.cooldownUntil, new Date(now + 600_000).toISOString());
  now += 599_999;
  assert.equal(await read(manual, process.cwd(), {}, null), first);
  assert.equal(launches, 1);
  const replaced = await read({ ...manual, generation: 1 }, process.cwd(), {}, null);
  assert.notEqual(replaced, first);
  assert.equal(launches, 2);
  await read(manual, new URL("fixtures", import.meta.url).pathname, {}, null);
  assert.equal(launches, 3);
  now++;
  await read(manual, process.cwd(), {}, null);
  assert.equal(launches, 4);
});
