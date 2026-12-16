import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "../i18n.js";
import { avatarGlyph, stripHarnessDisplaySuffix } from "../avatar.js";
import { resolveAvatarSrc } from "./avatar-badge.js";
import { groupDiscoveredHarnesses, isVersionedHarnessPath } from "./harness-detail.js";
import { isDeriveIdExistsError } from "./quick-derive-identity-dialog.js";
import {
  collectIdentityTags,
  filterIdentityOptions,
  formatIdentitySummary,
  resolveIdentityQuotaTooltip,
  type IdentityOption,
} from "./identity-select.js";

describe("resolveAvatarSrc", () => {
  it("maps avatar:// to vortex://avatars/ and permits safe https & raster data URIs", () => {
    assert.equal(
      resolveAvatarSrc("avatar://0123456789abcdef.png"),
      "vortex://avatars/0123456789abcdef.png",
    );
    assert.equal(
      resolveAvatarSrc("vortex://avatars/0123456789abcdef.webp"),
      "vortex://avatars/0123456789abcdef.webp",
    );
    assert.equal(resolveAvatarSrc("https://example.com/a.jpg"), "https://example.com/a.jpg");
    assert.equal(
      resolveAvatarSrc("data:image/png;base64,iVBORw0KGgo="),
      "data:image/png;base64,iVBORw0KGgo=",
    );
  });

  it("rejects unsafe schemes, svg, credentials, and path traversal", () => {
    assert.equal(resolveAvatarSrc("http://example.com/a.png"), null);
    assert.equal(resolveAvatarSrc("file:///etc/passwd"), null);
    assert.equal(resolveAvatarSrc("javascript:alert(1)"), null);
    assert.equal(resolveAvatarSrc("data:image/svg+xml;base64,PHN2Zz4="), null);
    assert.equal(resolveAvatarSrc("avatar://../secret.png"), null);
    assert.equal(resolveAvatarSrc("avatar://bad.svg"), null);
    assert.equal(resolveAvatarSrc("https://user:pass@example.com/a.png"), null);
    assert.equal(resolveAvatarSrc(`https://example.com/${"a".repeat(2040)}.png`), null);
    assert.equal(
      resolveAvatarSrc(`data:image/png;base64,${Buffer.alloc(64 * 1024 + 1, 1).toString("base64")}`),
      null,
    );
    assert.equal(resolveAvatarSrc("   "), null);
  });
});

describe("IdentitySelect pure helpers", () => {
  const sample: IdentityOption[] = [
    {
      id: "sec-1",
      name: "青鸾秘书",
      userTags: ["秘书", "沟通", "晨报", "中英双语"],
      harness: "codex",
      model: "gpt-5",
    },
    {
      id: "hist-1",
      name: "司马忆庭",
      userTags: ["忆庭", "知识沉淀", "架构复盘"],
      harness: "claude-code",
      model: "claude-sonnet-4",
      gateway: "主网关",
    },
    {
      id: "eng-1",
      name: "Neon 前端",
      tags: ["研发", "TSX", "CSS"],
      summary: "自定义摘要",
    },
  ];

  it("formats identity summary cleanly", () => {
    assert.equal(formatIdentitySummary(sample[0]), "codex · gpt-5");
    assert.equal(formatIdentitySummary(sample[1]), "claude-code · claude-sonnet-4 · 主网关");
    assert.equal(formatIdentitySummary(sample[2]), "自定义摘要");
  });

  it("collects user tags with preferred order first and accurate counts", () => {
    const buckets = collectIdentityTags(sample, ["忆庭", "秘书"]);
    assert.deepEqual(buckets.slice(0, 2), [
      { name: "忆庭", count: 1 },
      { name: "秘书", count: 1 },
    ]);
    assert.equal(buckets.length, 10);
  });

  it("filters by user tag and keyword across name, id, tags, harness, and model", () => {
    assert.deepEqual(
      filterIdentityOptions(sample, "", "忆庭").map((item) => item.id),
      ["hist-1"],
    );
    assert.deepEqual(
      filterIdentityOptions(sample, "gpt-5").map((item) => item.id),
      ["sec-1"],
    );
    assert.deepEqual(
      filterIdentityOptions(sample, "tsx").map((item) => item.id),
      ["eng-1"],
    );
    assert.deepEqual(
      filterIdentityOptions(sample, "晨报", "秘书").map((item) => item.id),
      ["sec-1"],
    );
    assert.deepEqual(filterIdentityOptions(sample, "晨报", "忆庭"), []);
  });

  it("formats extended summary with reasoningEffort, accountLabel, and toolSummary without orphan separators", () => {
    assert.equal(
      formatIdentitySummary({
        harness: "claude",
        model: "claude-sonnet-4",
        reasoningEffort: "high",
        accountLabel: "主力 Pro",
        toolSummary: "ui-kit · 2 MCP",
      }),
      "claude · claude-sonnet-4 (high) · 主力 Pro · ui-kit · 2 MCP",
    );
    assert.equal(
      filterIdentityOptions(
        [{ id: "x", name: "Alpha", accountLabel: "TeamPro", toolSummary: "2 MCP" }],
        "teampro",
      ).length,
      1,
    );
  });
  it("resolves IdentitySelect quota tooltip labels with clear context in zh-CN and en", () => {
    const prev = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(resolveIdentityQuotaTooltip("ok", undefined), "额度正常");
      assert.equal(resolveIdentityQuotaTooltip("ok", "88%"), "额度正常 · 剩余 88%");
      assert.equal(resolveIdentityQuotaTooltip("ok", "额度正常 · 剩余 $12.50"), "额度正常 · 剩余 $12.50");
      assert.equal(resolveIdentityQuotaTooltip("low", undefined), "额度偏低");
      assert.equal(resolveIdentityQuotaTooltip("low", "余额偏低 31,721.55 credits"), "余额偏低 31,721.55 credits");
      assert.equal(resolveIdentityQuotaTooltip("exhausted", undefined), "已耗尽");
      assert.equal(resolveIdentityQuotaTooltip(undefined, undefined), "");

      i18n.set("en");
      assert.equal(resolveIdentityQuotaTooltip("ok", undefined), "Quota OK");
      assert.equal(resolveIdentityQuotaTooltip("ok", "88%"), "Quota OK · 88% left");
      assert.equal(resolveIdentityQuotaTooltip("low", undefined), "Low quota");
      assert.equal(resolveIdentityQuotaTooltip("exhausted", undefined), "Exhausted");
    } finally {
      i18n.set(prev);
    }
  });
});

describe("Batch C avatar, scan grouping, and derive error helpers", () => {
  it("strips brackets and distinguishes Claude/Codex/Gemini/OpenCode initials without C(", () => {
    assert.equal(avatarGlyph("Claude (Desktop / CLI) · 本机原生").text, "CL");
    assert.equal(avatarGlyph("Codex (Desktop / CLI) · 本机原生").text, "CX");
    assert.equal(avatarGlyph("Gemini CLI").text, "GM");
    assert.equal(avatarGlyph("OpenCode").text, "OC");
    assert.equal(avatarGlyph("青鸾秘书").text, "青");
    assert.equal(stripHarnessDisplaySuffix("Claude (Desktop / CLI)"), "Claude");
    assert.equal(stripHarnessDisplaySuffix("Codex (CLI / Desktop)"), "Codex");
    assert.equal(stripHarnessDisplaySuffix("Codex CLI (/Volumes/Work) (cli)"), "Codex CLI (/Volumes/Work) (cli)");
    assert.equal(stripHarnessDisplaySuffix("Codex CLI (/Volumes/Work) (Desktop)"), "Codex CLI (/Volumes/Work) (Desktop)");
  });

  it("groups discovered harnesses by targetId preferring registered then non-versioned stable path", () => {
    assert.equal(isVersionedHarnessPath("/Users/u/Library/Application Support/Claude/claude-code/2.1.335/claude"), true);
    assert.equal(isVersionedHarnessPath("/usr/local/bin/claude"), false);
    const groups = groupDiscoveredHarnesses(
      [
        { targetId: "claude-code-cli", displayName: "Claude", kind: "cli", entryPath: "/x/claude-code/2.1.335/claude", resolvedEntry: "/x/2.1.335", available: true, version: "2.1.335", registeredId: null },
        { targetId: "claude-code-cli", displayName: "Claude", kind: "cli", entryPath: "/usr/local/bin/claude", resolvedEntry: "/usr/local/bin/claude", available: true, version: "2.1.335", registeredId: null },
        { targetId: "claude-code-cli", displayName: "Claude", kind: "cli", entryPath: "/x/claude-code/2.1.330/claude", resolvedEntry: "/x/2.1.330", available: true, version: "2.1.330", registeredId: null },
      ],
      new Map(),
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].primary.entryPath, "/usr/local/bin/claude");
    assert.equal(groups[0].extras.length, 2);
  });

  it("detects structured ID_EXISTS conflict errors", () => {
    assert.equal(isDeriveIdExistsError({ code: "ALREADY_EXISTS", details: { code: "ID_EXISTS" } }), true);
    assert.equal(isDeriveIdExistsError({ code: "INTERNAL", message: "timeout" }), false);
  });
});
