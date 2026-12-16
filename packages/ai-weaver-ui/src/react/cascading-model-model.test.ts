import * as assert from "node:assert/strict";
import { test } from "node:test";
import type { HarnessListModelsResult } from "@hikoo-core/ai-law-contracts";
import {
  filterCascadingModels,
  partitionCascadingModels,
  resolveCascadingViewMode,
  toCascadingModelOptions,
} from "./cascading-model-model.js";
import {
  resolveModelCandidates,
  resolveModelCatalogGrouping,
  resolveOptionReasoningEfforts,
} from "./model-effort-model.js";

test("provider columns require a declaration and at least two real provider IDs", () => {
  const catalog: HarnessListModelsResult = {
    models: [
      { id: "gpt-5", providerId: " West " },
      { id: "gemini-3", providerId: "west" },
      { id: "anthropic/claude-sonnet-4" },
      { id: "other-channel/gpt-5", providerId: "East" },
    ],
    source: "protocol",
  };
  const candidates = resolveModelCandidates({ supplyMode: "native", discovered: catalog });
  const options = toCascadingModelOptions(candidates);

  const flat = partitionCascadingModels(options);
  assert.equal(flat.providerGrouped, false);
  assert.deepEqual(flat.groups, []);
  assert.equal(flat.flat[2]?.resolvedGroup, undefined);

  const oneProvider = partitionCascadingModels(options.slice(0, 3), "provider");
  assert.equal(oneProvider.providerGrouped, false);
  assert.deepEqual(oneProvider.groups, []);
  assert.equal(oneProvider.flat.length, 3);

  const grouping = resolveModelCatalogGrouping({ supplyMode: "native", discovered: { ...catalog, grouping: "provider" } });
  const grouped = partitionCascadingModels(options, grouping);
  assert.equal(grouped.providerGrouped, true);
  assert.deepEqual(grouped.groups.slice(0, 2).map(({ label }) => label), ["West", "East"]);
  assert.deepEqual(grouped.groups.map(({ items }) => items.map(({ id }) => id)), [
    ["gpt-5", "gemini-3"], ["other-channel/gpt-5"], ["anthropic/claude-sonnet-4"],
  ]);
  assert.deepEqual(filterCascadingModels(grouped.flat, "anthropic sonnet").map(({ id }) => id), ["anthropic/claude-sonnet-4"]);
});

test("model choices carry all three effort states through the cascade", () => {
  const discovered: HarnessListModelsResult = {
    models: [
      { id: "gemini-pro", reasoningEfforts: ["high", " low ", "high", ""] },
      { id: "gemini-flash", reasoningEfforts: [] },
      { id: "gemini-other" },
    ],
    reasoningEfforts: ["medium"],
    source: "cli",
  };
  const candidates = resolveModelCandidates({ supplyMode: "native", discovered });
  const [pro, flash, other] = toCascadingModelOptions(candidates);
  assert.deepEqual(flash?.reasoningEfforts, []);
  assert.equal(other?.reasoningEfforts, undefined);

  const capabilities = { reasoningEfforts: ["max"] };
  assert.deepEqual(resolveOptionReasoningEfforts({ option: pro, discovered, capabilities }), {
    mode: "select", supported: ["high", "low"],
  });
  assert.deepEqual(resolveOptionReasoningEfforts({ option: flash, discovered, capabilities }), {
    mode: "unsupported", supported: [],
  });
  assert.deepEqual(resolveOptionReasoningEfforts({ option: { reasoningEfforts: [" "] }, discovered, capabilities }), {
    mode: "unsupported", supported: [],
  });
  assert.deepEqual(resolveOptionReasoningEfforts({ option: other, discovered, capabilities }), {
    mode: "select", supported: ["medium"],
  });
});

test("view mode follows provider grouping, usable efforts, and a saved effort that can be cleared", () => {
  const capable = { id: "reasoning-model", group: "West", reasoningEfforts: ["high"] };
  const plain = { id: "plain-model", group: "East", reasoningEfforts: [] };
  const partition = partitionCascadingModels([capable, plain]);
  const grouped = partitionCascadingModels([capable, plain], "provider");
  assert.equal(resolveCascadingViewMode({ partition: grouped, effortEnabled: true }), "provider-model");
  assert.equal(resolveCascadingViewMode({ partition, effortEnabled: true }), "model-effort");
  assert.equal(resolveCascadingViewMode({ partition, effortEnabled: false }), "single");

  const capabilities = { reasoningEfforts: ["high"] };
  assert.equal(resolveCascadingViewMode({
    partition: partitionCascadingModels([plain]), effortEnabled: true, capabilities,
  }), "single");
  assert.equal(resolveCascadingViewMode({
    partition: partitionCascadingModels([]), effortEnabled: true, capabilities,
  }), "model-effort");
  assert.equal(resolveCascadingViewMode({
    partition: partitionCascadingModels([plain]), effortEnabled: true,
    capabilities: { reasoningEfforts: [] }, effortValue: " high ",
  }), "model-effort");
});
