import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadIdentityReferences, projectIdentityReferences, WRITTEN_PLUGIN_ID } from "./identity-references.js";

describe("identity-references", () => {
  it("propagates a failed group lookup instead of reporting incomplete references", async () => {
    const failure = new Error("group failed");
    await assert.rejects(loadIdentityReferences({ getPluginManifest: () => ({ id: WRITTEN_PLUGIN_ID }), async call(_, method) {
      if (method === "groups.get") throw failure;
      return { groups: [{ workspaceId: "ws" }], secretaries: [] };
    } }, { identityId: "neko" }), failure);
  });

  it("propagates PLUGIN_NOT_FOUND from a group lookup while Written is registered", async () => {
    const failure = new Error("PLUGIN_NOT_FOUND");
    await assert.rejects(loadIdentityReferences({
      getPluginManifest: id => id === WRITTEN_PLUGIN_ID ? { id } : undefined,
      async call(_, method) {
        if (method === "groups.get") throw failure;
        return { groups: [{ workspaceId: "ws" }], secretaries: [] };
      },
    }, { identityId: "neko" }), failure);
  });

  it("projects primary, fallback, both, fallbackOrigin, and archived matches without raw leaks", () => {
    const items = projectIdentityReferences({
      target: { identityId: "neko" },
      templates: [
        {
          id: "flagship-team",
          name: "旗舰全栈研发组",
          members: [
            { id: "lead", identity: "neko", fallbackIdentities: ["saintess"] },
            { id: "qa", identity: "whale", fallbackIdentities: ["neko"] },
          ],
        },
        {
          id: "review-only",
          name: "审查小队",
          members: [{ id: "rev", identity: "whale", fallbackIdentities: ["neko"] }],
        },
        {
          id: "unrelated",
          name: "无关模板",
          members: [{ id: "dev", identity: "dragon" }],
        },
      ],
      secretaries: [
        { id: "sec-main", name: "实习秘书猫猫", identity: "neko", fallbackIdentities: ["saintess"] },
        { id: "sec-backup", name: "总管大圣女", identity: "saintess", fallbackIdentities: ["neko"] },
        { id: "sec-degraded", name: "降级中秘书", identity: "saintess", fallbackOrigin: { identity: "neko" } },
      ],
      groups: [
        {
          workspaceId: "ws-active",
          name: "书签重排专项组",
          archived: false,
          members: [{ identity: "neko" }],
        },
        {
          workspaceId: "ws-archived",
          name: "历史归档项目组",
          archived: true,
          members: [{ identity: "whale", fallbackIdentities: ["neko"] }],
        },
      ],
    });

    assert.deepEqual(items, [
      { kind: "template", targetId: "flagship-team", name: "旗舰全栈研发组", match: "both" },
      { kind: "template", targetId: "review-only", name: "审查小队", match: "fallback" },
      { kind: "secretary", targetId: "sec-degraded", name: "降级中秘书", match: "primary" },
      { kind: "secretary", targetId: "sec-main", name: "实习秘书猫猫", match: "primary" },
      { kind: "secretary", targetId: "sec-backup", name: "总管大圣女", match: "fallback" },
      { kind: "group", targetId: "ws-active", name: "书签重排专项组", match: "primary" },
      { kind: "group", targetId: "ws-archived", name: "历史归档项目组", match: "fallback", archived: true },
    ]);
  });

  it("loads references from existing as-ai-has-written read-only RPCs and falls back cleanly when absent", async () => {
    const unavailable = await loadIdentityReferences(
      {
        getPluginManifest: () => undefined,
        call: async () => {
          throw new Error("PLUGIN_NOT_FOUND");
        },
      },
      { identityId: "neko" },
    );
    assert.deepEqual(unavailable, { available: false, items: [] });

    const calls: Array<{ pluginId: string; method: string; params?: Record<string, unknown> }> = [];
    const res = await loadIdentityReferences(
      {
        getPluginManifest: () => ({ id: WRITTEN_PLUGIN_ID }),
        call: async (pluginId, method, params) => {
          calls.push({ pluginId, method, params });
          assert.equal(pluginId, WRITTEN_PLUGIN_ID);
          if (method === "templates.list") {
            return {
              templates: [
                { id: "tpl-a", name: "前端精修模板", members: [{ id: "lead", identity: "neko" }] },
              ],
            };
          }
          if (method === "groups.list") {
            return {
              groups: [{ workspaceId: "ws-1", name: "活跃项目组" }],
              workspaces: [{ id: "ws-1", archived: false }],
              secretaries: [{ id: "sec-1", name: "猫猫秘书", identity: "neko" }],
            };
          }
          if (method === "groups.get") {
            assert.deepEqual(params, { workspaceId: "ws-1", includeWorktrees: false });
            return {
              group: {
                name: "活跃项目组",
                members: [{ id: "dev", identity: "whale", fallbackIdentities: ["neko"] }],
              },
            };
          }
          throw new Error("unexpected " + method);
        },
      },
      { identityId: "neko" },
    );

    assert.equal(res.available, true);
    assert.deepEqual(res.items, [
      { kind: "template", targetId: "tpl-a", name: "前端精修模板", match: "primary" },
      { kind: "secretary", targetId: "sec-1", name: "猫猫秘书", match: "primary" },
      { kind: "group", targetId: "ws-1", name: "活跃项目组", match: "fallback" },
    ]);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["templates.list", "groups.list", "groups.get"],
    );
  });

  it("matches direct base harness bindings without matching derived identities", () => {
    const items = projectIdentityReferences({
      target: { harnessId: "codex" },
      templates: [
        {
          id: "tpl-harness",
          name: "直绑引擎模板",
          members: [
            { id: "m1", harness: "codex" },
            { id: "m2", identity: "neko", harness: "codex" },
          ],
        },
        {
          id: "tpl-derived-only",
          name: "仅派生身份模板",
          members: [{ id: "m1", identity: "neko", harness: "codex" }],
        },
      ],
      secretaries: [
        { id: "sec-h", name: "原生秘书", harness: "codex" },
      ],
      groups: [],
    });

    assert.deepEqual(items, [
      { kind: "template", targetId: "tpl-harness", name: "直绑引擎模板", match: "primary" },
      { kind: "secretary", targetId: "sec-h", name: "原生秘书", match: "primary" },
    ]);
  });
});
