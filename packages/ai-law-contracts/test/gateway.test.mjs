import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GATEWAY_PROVIDER_ADAPTER_CAPABILITY,
  GATEWAY_PROVIDER_ADAPTER_METHODS,
  isExecutableGatewayProtocol,
  isProviderUpstreamProtocol,
  PROVIDER_UPSTREAM_PROTOCOLS,
} from "@hikoo-core/ai-law-contracts";

test("Gemini is an upstream protocol while the gateway executes Chat, Responses and Messages", () => {
  const executableProtocols = ["openai-chat", "openai-responses", "anthropic-messages"];

  assert.deepEqual(new Set(PROVIDER_UPSTREAM_PROTOCOLS), new Set([...executableProtocols, "google-gemini"]));
  assert.ok(PROVIDER_UPSTREAM_PROTOCOLS.every(isProviderUpstreamProtocol));
  assert.ok(executableProtocols.every(isExecutableGatewayProtocol));
  assert.equal(isExecutableGatewayProtocol("google-gemini"), false);
});

test("protocol guards reject unknown names and non-string inputs", () => {
  for (const value of ["google-generate-content", "openai-chat ", null, undefined, ["openai-chat"]]) {
    assert.equal(isProviderUpstreamProtocol(value), false);
    assert.equal(isExecutableGatewayProtocol(value), false);
  }
});

test("external adapters keep their published capability and RPC method names", () => {
  assert.equal(GATEWAY_PROVIDER_ADAPTER_CAPABILITY, "gateway.provider-adapter");
  assert.deepEqual(new Set(GATEWAY_PROVIDER_ADAPTER_METHODS), new Set([
    "providerAdapter.info",
    "providerAdapter.planListModels",
    "providerAdapter.parseModels",
    "providerAdapter.classifyError",
    "providerAdapter.planQuotaQuery",
    "providerAdapter.parseQuota",
  ]));
});
