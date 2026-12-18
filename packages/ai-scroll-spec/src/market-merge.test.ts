import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyResolutions, marketAssetFingerprint, normalizeProviderPresetBaseline, stripPrivateMarketFields, threeWayMerge,
} from "./market-merge.js";
import { assertPublicMarketAsset, readMarketAdoptedIds } from "./market-assets.js";

test("combines independent file hunks, additions and compound route keys", () => {
  const route = (model: string, enabled?: boolean) => ({ gatewayId: "provider", model, enabled });
  const base = {
    files: { "SKILL.md": "first\nmiddle\nlast\n", "old.md": "old" },
    virtualModels: [{ id: "code", routes: [route("alpha"), route("beta")] }],
  };
  const local = {
    files: { ...base.files, "SKILL.md": "mine\nmiddle\nlast\n", "notes.md": "local addition" },
    virtualModels: [{ id: "code", routes: [route("alpha", false), route("beta")] }],
  };
  const upstream = {
    files: { "SKILL.md": "first\nmiddle\nnew\n", "extra.md": "upstream addition" },
    virtualModels: [{ id: "code", routes: [route("alpha"), route("beta", false)] }],
  };
  const plan = threeWayMerge(base, local, upstream);
  assert.equal(plan.status, "clean");
  assert.deepEqual(plan.merged, {
    files: { "SKILL.md": "mine\nmiddle\nnew\n", "notes.md": "local addition", "extra.md": "upstream addition" },
    virtualModels: [{ id: "code", routes: [route("alpha", false), route("beta", false)] }],
  });
  assert.ok(plan.changes.some(c => c.path === "/files/old.md" && c.kind === "file" && c.op === "removed"));
});

test("retains priority changes and applies explicit choices after transport", () => {
  const one = { id: "one", role: "base" }, two = { id: "two", role: "base" }, three = { id: "three", role: "base" };
  const base = { members: [one, two, three], files: { "notes/a~b.md": "a\nb\n" } };
  const local = { members: [three, two], files: { "notes/a~b.md": "mine\nb\n" } };
  const upstream = { members: [{ ...one, role: "new" }, two, { ...three, role: "new" }], files: { "notes/a~b.md": "theirs\nb\n" } };
  const plan = JSON.parse(JSON.stringify(threeWayMerge(base, local, upstream)));
  assert.equal(plan.status, "conflicts");
  assert.throws(() => applyResolutions(plan, {}), { code: "INVALID_ARGUMENT" });
  const choices = Object.fromEntries(plan.conflicts.map(({ id, kind }: { id: string; kind: string }) => [
    id, kind === "file" ? { choice: "custom", customValue: "combined\nb\n" } : { choice: "local" },
  ]));
  assert.deepEqual(applyResolutions(plan, choices), {
    members: [{ ...three, role: "new" }, two],
    files: { "notes/a~b.md": "combined\nb\n" },
  });
  const twoWay = threeWayMerge(undefined, { name: "local" }, { name: "remote", enabled: true });
  assert.equal(twoWay.degradedTwoWay, true);
  assert.equal(twoWay.status, "conflicts");
  assert.deepEqual(twoWay.merged, { name: "local" });
});

test("separates the raw market fingerprint from private metadata and mapped provider baselines", () => {
  const identity = { harness: "local", accountId: "work", marketRecommendations: { model: "recommended-model" },
    "x-demo": { accountId: "nested" } };
  assert.deepEqual(stripPrivateMarketFields(identity), { harness: "local", "x-demo": {} });
  assert.throws(() => assertPublicMarketAsset("identity-template", identity), { code: "INVALID_ARGUMENT" });
  const permission = { harness: "local", permissionMode: "full-access" };
  const stripped = new Set<string>();
  assert.deepEqual(stripPrivateMarketFields(permission, stripped), { harness: "local" });
  assert.deepEqual([...stripped], ["permissionMode"]);
  assert.throws(() => assertPublicMarketAsset("identity-template", permission), { code: "INVALID_ARGUMENT" });
  assert.doesNotThrow(() => assertPublicMarketAsset("group-template", { members: [{ permissionMode: "read-only" }] }));
  assert.doesNotThrow(() => assertPublicMarketAsset("secretary-template", { recommendedGovernance: { permissionMode: "edits" } }));
  assert.throws(() => assertPublicMarketAsset("group-template", { members: [{ permissionMode: "unknown" }] }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => assertPublicMarketAsset("secretary-template", { permissionMode: "full-access" }), { code: "INVALID_ARGUMENT" });
  const raw = { id: "openai", name: "OpenAI", supportedProtocols: ["openai-responses", "openai-chat"],
    defaultUpstreamUrl: "https://example.com/v1", updatedAt: "old" };
  const baseline = normalizeProviderPresetBaseline(raw, "openai-chat");
  assert.equal(baseline.protocol, "openai-chat");
  assert.equal(baseline.upstreamUrl, raw.defaultUpstreamUrl);
  assert.equal(baseline.adapter, "openai");
  assert.equal(normalizeProviderPresetBaseline({ ...raw, id: "community" }).adapter, undefined);
  assert.equal(normalizeProviderPresetBaseline({ ...raw, adapter: "custom" }).adapter, undefined);
  assert.equal(normalizeProviderPresetBaseline({ ...raw, id: "dashscope" }).adapter, "dashscope");
  assert.equal(normalizeProviderPresetBaseline({ ...raw, id: "groq" }).adapter, "groq");
  assert.equal(normalizeProviderPresetBaseline({ ...raw, id: "qianfan" }).adapter, "qianfan");
  assert.equal(normalizeProviderPresetBaseline({ ...raw, id: "community", adapter: "opencode-go" }).adapter, "opencode-go");
  const multiProto = normalizeProviderPresetBaseline({
    ...raw, id: "deepseek", supportedProtocols: ["openai-chat", "anthropic-messages"],
    defaultUpstreamUrl: "https://api.deepseek.com/v1",
    protocolUpstreamUrls: { "openai-chat": "https://api.deepseek.com/v1", "anthropic-messages": "https://api.deepseek.com/anthropic" },
    defaultAuthHeader: "Authorization", defaultAuthPrefix: "Bearer ",
  }, "anthropic-messages");
  assert.deepEqual([multiProto.protocol, multiProto.upstreamUrl, multiProto.authHeader, multiProto.authPrefix],
    ["anthropic-messages", "https://api.deepseek.com/anthropic", undefined, undefined]);
  assert.equal(marketAssetFingerprint("provider-preset", raw), marketAssetFingerprint("provider-preset", { ...raw, updatedAt: "new" }));
  assert.notEqual(marketAssetFingerprint("provider-preset", raw), marketAssetFingerprint("provider-preset", baseline));
  const files = { "SKILL.md": "body", "docs/usage.md": "instructions" };
  assert.equal(marketAssetFingerprint("skill", files), marketAssetFingerprint("skill", { files: { ...files, ".hikoo-skill.json": "{}" } }));
  assert.deepEqual(stripPrivateMarketFields({
    localCategories: ["private"], nested: [{ userTags: ["private"], "x-hikoo-market": { id: "upstream" }, name: "shared" }],
  }), { nested: [{ name: "shared" }] });
  assert.throws(() => stripPrivateMarketFields({ headers: { Authorization: "test-secret" } }), { code: "INVALID_ARGUMENT" });
  const env = { API_KEY: { $secret: "mcp/example/API_KEY" } };
  assert.deepEqual(stripPrivateMarketFields({ env }), { env });
});

test("readMarketAdoptedIds reads v2 instances and tiered gateway packages without coupling to hikoo.market", async () => {
  const home = await mkdtemp(join(tmpdir(), "scroll-adopted-"));
  try {
    const empty = await readMarketAdoptedIds(home);
    assert.equal(empty.mcp.size, 0);
    await mkdir(join(home, "market"), { recursive: true });
    await writeFile(join(home, "market", "installations.json"), JSON.stringify({
      schemaVersion: 2,
      packages: {
        "provider-presets/tiered": { targets: [{ kind: "gateway", id: "tiered-gw" }] },
      },
      identityInstances: { "dragon-astra": { localId: "dragon-astra", marketId: "identity-templates/dragon-astra" } },
      skillInstances: { "hikoo-group-lead": { localId: "hikoo-group-lead", marketId: "skills/hikoo-group-lead" } },
      mcpInstances: { context7: { localId: "context7", marketId: "mcps/context7" } },
      templateInstances: {
        "provider_preset/openai": { resourceType: "provider_preset", localId: "openai", marketId: "provider-presets/openai" },
        "group_template/flagship": { resourceType: "group_template", localId: "flagship", marketId: "group-templates/flagship" },
        "secretary_template/neko-sec": { resourceType: "secretary_template", localId: "neko-sec", marketId: "secretary-templates/neko-sec" },
      },
    }));
    const adopted = await readMarketAdoptedIds(home);
    assert.deepEqual([...adopted.identity], ["dragon-astra"]);
    assert.deepEqual([...adopted.skill], ["hikoo-group-lead"]);
    assert.deepEqual([...adopted.mcp], ["context7"]);
    assert.deepEqual([...adopted.gateway].sort(), ["openai", "tiered-gw"]);
    assert.deepEqual([...adopted.groupTemplate], ["flagship"]);
    assert.deepEqual([...adopted.secretary], ["neko-sec"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("market assets reject credentials in group and member avatar URLs", () => {
  const image = "https://example.invalid/team.png";
  const credential = "fixture-credential";
  for (const uri of [
    image + "?access_token=" + credential,
    image + "?token=" + credential,
    "https://fixture:" + credential + "@example.invalid/team.png",
  ]) {
    for (const payload of [{ avatar: uri }, { members: [{ overrideAvatar: uri }] }]) {
      assert.throws(() => stripPrivateMarketFields(payload), (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error);
        assert.equal(error.code, "INVALID_ARGUMENT");
        assert.ok(!error.message.includes(credential));
        return true;
      });
    }
  }
  const payload = { avatar: image + "?version=2", members: [{ overrideAvatar: "avatar://team.png" }] };
  assert.deepEqual(stripPrivateMarketFields(payload), payload);
});
