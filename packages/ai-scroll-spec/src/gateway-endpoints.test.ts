import * as assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectGroupModels, collectProviderModels, effectiveGatewayAuth, gatewayDestinationDigest, getGatewayIngressProtocols, getProviderNativeProtocols,
  isGatewayGroup, isProviderGateway, projectProviderEndpoint, resolveProviderModelEndpoint, validateGateway,
} from "./gateway.js";
import { configDigest } from "./primitives.js";

test("provider endpoints keep legacy confirmation and resolve models across enabled protocols", () => {
  const legacy = { specVersion: "1", protocol: "openai-chat", upstreamUrl: "https://provider.example/chat/",
    defaultModel: "common", models: [{ id: "common", requestModel: "chat-common" }], headers: { "X-Tenant": "primary" } };
  const provider = (endpoints?: unknown) => {
    const gateway = validateGateway("provider", { ...legacy, endpoints });
    assert.ok(isProviderGateway(gateway));
    return gateway;
  };
  const oldDigest = configDigest({ protocol: legacy.protocol, upstreamUrl: "https://provider.example/chat", authMode: "api-key",
    authHeader: "authorization", authPrefix: "Bearer ", headers: { "x-tenant": "primary" } });
  assert.equal(gatewayDestinationDigest(provider()), oldDigest);
  const redundant = provider({ "openai-chat": { upstreamUrl: legacy.upstreamUrl } });
  assert.equal(redundant.document.endpoints, undefined);
  assert.equal(gatewayDestinationDigest(redundant), oldDigest);

  const endpoint = { upstreamUrl: "https://provider.example/messages", defaultModel: "native",
    models: [{ id: "common", requestModel: "messages-common" }], headers: { "x-tenant": "secondary" } };
  const entries = { "anthropic-messages": endpoint, "openai-responses": { upstreamUrl: legacy.upstreamUrl, enabled: false } };
  const gateway = provider(entries);
  assert.deepEqual(getProviderNativeProtocols(gateway), ["openai-chat", "anthropic-messages"]);
  assert.deepEqual(getGatewayIngressProtocols(gateway), ["openai-chat", "openai-responses", "anthropic-messages"]);
  assert.deepEqual(collectProviderModels(gateway).map(({ id, protocols }) => [id, protocols]), [
    ["common", ["openai-chat", "anthropic-messages"]], ["native", ["anthropic-messages"]],
  ]);
  assert.deepEqual(projectProviderEndpoint(gateway, "anthropic-messages").headers, { "x-tenant": "secondary" });
  const native = resolveProviderModelEndpoint(gateway, "common", "anthropic-messages");
  assert.equal(native.endpoint.models?.[0]?.requestModel, "messages-common");
  assert.equal(native.bridged, false);
  const bridged = resolveProviderModelEndpoint(gateway, "native", "openai-chat");
  assert.equal(bridged.endpoint.protocol, "anthropic-messages");
  assert.equal(bridged.bridged, true);
  const changed = (change: object) => provider({ ...entries, "anthropic-messages": { ...endpoint, ...change } });
  const digest = gatewayDestinationDigest(gateway);
  assert.notEqual(digest, gatewayDestinationDigest(changed({ upstreamUrl: legacy.upstreamUrl })));
  assert.notEqual(digest, gatewayDestinationDigest(changed({ headers: { "x-tenant": "changed" } })));
  assert.throws(() => changed({ headers: { "X-API-Key": "fixture" } }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => changed({ apiKey: "fixture" }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => changed({ upstreamUrl: "https://user:fixture@provider.example/v1" }), { code: "INVALID_ARGUMENT" });
});

test("implicit bearer auth stays on OpenAI endpoints and explicit headers keep their prefix", () => {
  const document = { specVersion: "1", protocol: "openai-chat", upstreamUrl: "https://provider.example/chat",
    endpoints: { "anthropic-messages": { upstreamUrl: "https://provider.example/messages" } } };
  const gateway = validateGateway("provider", { ...document, authPrefix: "Bearer " });
  assert.ok(isProviderGateway(gateway));
  assert.deepEqual(effectiveGatewayAuth(gateway), { authMode: "api-key", authHeader: "Authorization", authPrefix: "Bearer " });
  const anthropic = projectProviderEndpoint(gateway, "anthropic-messages");
  assert.deepEqual(effectiveGatewayAuth(anthropic), { authMode: "api-key", authHeader: "x-api-key", authPrefix: "" });
  assert.deepEqual(effectiveGatewayAuth({ ...anthropic, authHeader: "X-Custom-Key", authPrefix: "Token " }),
    { authMode: "api-key", authHeader: "X-Custom-Key", authPrefix: "Token " });
  assert.deepEqual(effectiveGatewayAuth({ ...anthropic, authHeader: "x-api-key" }),
    { authMode: "api-key", authHeader: "x-api-key", authPrefix: "Bearer " });
  assert.equal(gatewayDestinationDigest(gateway), gatewayDestinationDigest(validateGateway("provider", document)));
});

test("model context lengths survive gateway validation and keep protocol-specific values", () => {
  const primary = { id: "common", requestModel: "chat-common", contextLength: 128_000 };
  const native = { id: "common", requestModel: "native-common", contextLength: 200_000 };
  const config = {
    specVersion: "1", protocol: "openai-chat", upstreamUrl: "https://provider.example/chat",
    models: [primary, { id: "undeclared" }],
    endpoints: { "anthropic-messages": { upstreamUrl: "https://provider.example/messages", models: [native] } },
  };
  const validate = (document: object) => {
    const gateway = validateGateway("provider", document);
    assert.ok(isProviderGateway(gateway));
    return gateway;
  };
  const gateway = validate(config);
  assert.deepEqual(projectProviderEndpoint(gateway, "openai-chat").models, config.models);
  assert.deepEqual(projectProviderEndpoint(gateway, "anthropic-messages").models, [native]);
  assert.equal(collectProviderModels(gateway)[0]?.contextLength, primary.contextLength);
  assert.equal(collectProviderModels(gateway, { protocol: "anthropic-messages" })[0]?.contextLength, native.contextLength);
  const after = validate({ ...config, models: [{ ...primary, contextLength: 272_000 }] });
  assert.equal(gatewayDestinationDigest(after), gatewayDestinationDigest(gateway));
  for (const contextLength of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "128000", null]) {
    assert.throws(() => validate({ ...config, models: [{ ...primary, contextLength }] }), { code: "INVALID_ARGUMENT" });
    assert.throws(() => validate({ ...config, endpoints: {
      "anthropic-messages": { ...config.endpoints["anthropic-messages"], models: [{ ...native, contextLength }] },
    } }), { code: "INVALID_ARGUMENT" });
  }
  const withLimit = validate({ ...config, models: [{ ...primary, maxOutputTokens: 16_384 }] });
  assert.equal(collectProviderModels(withLimit)[0]?.maxOutputTokens, 16_384);
  assert.throws(() => validate({ ...config, models: [{ ...primary, maxOutputTokens: 0 }] }), { code: "INVALID_ARGUMENT" });

  const bareGroup = validateGateway("team", { specVersion: "1", entryKind: "group", routes: [{ gatewayId: "provider" }] });
  const legacyGroup = validateGateway("team", { specVersion: "1", entryKind: "group", protocol: "anthropic-messages", routes: [{ gatewayId: "provider" }] });
  assert.ok(isGatewayGroup(bareGroup) && bareGroup.protocol === undefined && isGatewayGroup(legacyGroup));
  assert.equal(gatewayDestinationDigest(bareGroup), gatewayDestinationDigest(legacyGroup));
  assert.deepEqual(getGatewayIngressProtocols(bareGroup), ["openai-chat", "openai-responses", "anthropic-messages"]);
  assert.deepEqual(collectGroupModels(bareGroup, [withLimit]), [
    { id: "common", providerId: withLimit.id, providerName: withLimit.name,
      contextLength: 128_000, maxOutputTokens: 16_384, protocols: ["openai-chat", "anthropic-messages"] },
  ]);
  const smaller = validate({ ...config, endpoints: { "anthropic-messages": { upstreamUrl: "https://provider.example/messages", models: [{ ...native, contextLength: 32_000, maxOutputTokens: 4_096 }] } } });
  assert.deepEqual([collectProviderModels(smaller)[0]?.contextLength, collectProviderModels(smaller)[0]?.maxOutputTokens], [32_000, 4_096]);
  const passthrough = validateGateway("pass", { specVersion: "1", protocol: "openai-chat", upstreamUrl: "https://provider.example/pass" });
  const withDefault = validateGateway("def", { specVersion: "1", entryKind: "group", defaultModel: "public", routes: [{ gatewayId: "pass" }] });
  assert.ok(isGatewayGroup(withDefault));
  assert.deepEqual(collectGroupModels(withDefault, [passthrough]), [
    { id: "public", providerId: passthrough.id, providerName: passthrough.name, protocols: ["openai-chat"] },
  ]);
});

test("model groups identify the first enabled provider for virtual and directly routed models", () => {
  const first = validateGateway("first", {
    specVersion: "1", name: "First", protocol: "openai-chat", upstreamUrl: "https://first.example/v1",
  });
  const second = validateGateway("second", {
    specVersion: "1", name: "Second", protocol: "anthropic-messages", upstreamUrl: "https://second.example/v1",
  });
  const disabledRoute = { gatewayId: first.id, model: "shared", enabled: false };
  const routes = [
    disabledRoute,
    { gatewayId: "missing", model: "shared" },
    { gatewayId: second.id, model: "shared" },
    { gatewayId: first.id, model: "shared" },
    { gatewayId: first.id, model: "first-only" },
  ];

  const routed = collectGroupModels({ routes }, [first, second]);
  assert.deepEqual(routed.map(({ id, providerId, providerName, protocols }) => [id, providerId, providerName, protocols]), [
    ["shared", "second", "Second", ["anthropic-messages", "openai-chat"]],
    ["first-only", "first", "First", ["openai-chat"]],
  ]);
  assert.deepEqual(collectGroupModels({
    routes: [],
    virtualModels: [
      { id: "alias", displayName: "Public Alias", routes },
      { id: "unassigned", routes: [disabledRoute] },
      { id: "private", exposed: false, routes },
    ],
  }, [first, second]), [
    { id: "alias", displayName: "Public Alias", providerId: "second", providerName: "Second",
      protocols: ["anthropic-messages", "openai-chat"] },
    { id: "unassigned", protocols: [] },
  ]);
});
