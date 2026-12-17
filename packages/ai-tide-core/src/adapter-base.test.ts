import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { HarnessAdapter, PluginContext } from "@hikoo-core/ai-law-contracts";
import { BaseHarnessAdapter } from "./adapter-base.js";
import { serveHarnessAdapter } from "./adapter-rpc.js";

class FixtureAdapter extends BaseHarnessAdapter {
  protected override resolveCustomModelQuotaBuckets(model: string) {
    return model.startsWith("custom-spark") ? ["spark"] : undefined;
  }
}

test("BaseHarnessAdapter prefers the catalog declaration then the custom hook", () => {
  const adapter = new FixtureAdapter();
  const catalog = [{ id: "gpt-5.4", quotaBuckets: ["codex"] }];
  assert.deepEqual(adapter.resolveModelQuotaBuckets("GPT-5.4", catalog), ["codex"]);
  assert.deepEqual(adapter.resolveModelQuotaBuckets("custom-spark-1"), ["spark"]);
  assert.equal(adapter.resolveModelQuotaBuckets("unknown-model"), undefined);
});

test("serveHarnessAdapter exposes adapter.quota.resolveModelBuckets only when declared", async () => {
  const adapter = new FixtureAdapter();
  const methods = serveHarnessAdapter(adapter as unknown as HarnessAdapter, {} as PluginContext).methods!;
  const rpc = methods["adapter.quota.resolveModelBuckets"];
  assert.equal(typeof rpc, "function");
  assert.deepEqual(await rpc!({ model: "custom-spark-1" }, undefined), ["spark"]);
  assert.equal(await rpc!({ model: "plain-model" }, undefined), undefined);
  const bare = serveHarnessAdapter({} as HarnessAdapter, {} as PluginContext).methods!;
  assert.equal(bare["adapter.quota.resolveModelBuckets"], undefined);
});
