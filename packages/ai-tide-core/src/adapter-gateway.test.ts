import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { HarnessAdapter, PluginContext } from "@hikoo-core/ai-law-contracts";
import { serveHarnessAdapter } from "./adapter-rpc.js";

test("adapter gateway RPC verifies loopback and scrubs credentials from results and failures", async () => {
  const apiKey = "credential-fixture";
  let calls = 0;
  const adapter = {
    async configureGateway() {
      calls++;
      if (calls === 2) throw new Error(apiKey);
      return { ok: true, saved: true, apiKey, stage: "readback",
        stages: [{ stage: "readback", status: "done", detail: apiKey }], message: "test: " + apiKey };
    },
  } as unknown as HarnessAdapter;
  const rpc = serveHarnessAdapter(adapter, {} as PluginContext).methods!["adapter.gateway.configure"];
  const request = { apiKey, modelId: "fixture", baseUrl: "http://127.0.0.1:18321/v1" };
  const caller = { callerId: "vortex.core", callerKind: "host" as const };
  await assert.rejects(async () => rpc({ ...request, baseUrl: "http://localhost:18321/v1" }, caller));
  assert.equal(calls, 0);
  const result = await rpc(request, caller);
  assert.ok(!JSON.stringify(result).includes(apiKey));
  assert.deepEqual(await rpc(request, caller), { ok: false, saved: false, stage: "failed", stages: [], errorCode: "FAILED" });
});
