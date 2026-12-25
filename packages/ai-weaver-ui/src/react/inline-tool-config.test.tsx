import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_UI_PREFERENCES,
  type InlineToolCombinationDetail,
  type InlineToolMcpDetail,
  type InlineToolSkillDetail,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { formatVortexError } from "./errors.js";
import { IdentityMountedToolsList } from "./identity-workbench/IdentityMountedToolsList.js";
import { IdentityToolConfigDrawer } from "./identity-workbench/IdentityToolConfigDrawer.js";
import { IdentityToolPicker } from "./identity-workbench/IdentityToolPicker.js";
import { PaperToastProvider } from "./paper-toast.js";
import {
  buildCombinationSavePayload,
  buildMcpSavePayload,
  buildMountedToolRows,
  buildSiblingVariantOptions,
  buildSkillSavePayload,
  countMcpSecretMutations,
  createCombinationDrawerDraft,
  createMcpDrawerDraft,
  createSkillDrawerDraft,
  declaredMcpSecretKeys,
  emptyOwnMap,
  inlineMcpHttpUrlErrorMessage,
  isCombinationDrawerDirty,
  isMcpDrawerDirty,
  isSensitivePublicBindingKey,
  isSkillDrawerDirty,
  isValidHttpUrl,
  ownString,
  parseArgsLines,
  replaceMountedToolVariant,
  resolveToolDisplayName,
  setOwnEntry,
  summarizeCombinationMissingSecrets,
  validateInlineMcpHttpUrl,
} from "./identity-workbench/inline-tool-model.js";
import {
  describeIdentityIssue,
  type IdentityToolSelection,
  type IdentityToolSummary,
} from "./identity-workbench/model.js";
import { identityToolKey } from "./identity-workbench/tool-picker-model.js";

const noop = () => {};

describe("Inline tool configuration model, mounted list, and drawer payloads", () => {
  const skillV1: IdentityToolSummary = {
    kind: "skill",
    id: "code-review-v1",
    targetId: "code-review",
    name: "代码审查 v1",
    description: "旧版代码审查规范",
    userTags: ["质量"],
  };
  const skillV2: IdentityToolSummary = {
    kind: "skill",
    id: "code-review-v2",
    targetId: "code-review",
    name: "代码审查 v2",
    description: "新版严格代码审查规范",
    userTags: ["质量", "主力"],
  };
  const nativeSkill: IdentityToolSummary = {
    kind: "skill",
    id: "codex-native-skill",
    targetId: "codex-lint",
    name: "Codex 原生检查",
    harnessSource: {
      harnessId: "codex-local",
      targetId: "codex-cli",
      displayName: "Codex",
      sourcePath: "/Users/demo/.codex/skills/codex-lint",
      origin: "native",
    },
  };
  const mcpMissing: IdentityToolSummary = {
    kind: "mcp",
    id: "github-mcp",
    targetId: "github",
    name: "GitHub MCP",
    description: "读取仓库与 PR",
    missingSecretCount: 2,
  };
  const mcpUnnamed: IdentityToolSummary = {
    kind: "mcp",
    id: "unnamed-raw-mcp-id",
    targetId: "unnamed-raw",
    name: "   ",
    missingSecretCount: 0,
  };
  const mcpReady: IdentityToolSummary = {
    kind: "mcp",
    id: "docs-mcp",
    targetId: "docs",
    name: "文档检索 MCP",
    missingSecretCount: 0,
  };
  const comboWithMissingSecret: IdentityToolSummary = {
    kind: "combination",
    id: "dev-suite",
    name: "研发常用套件",
    itemCount: 3,
    items: [
      { kind: "skill", id: "code-review-v2" },
      { kind: "mcp", id: "github-mcp" },
      { kind: "skill", id: "deleted-child-skill" },
    ],
  };

  const catalogTools: IdentityToolSummary[] = [
    skillV1,
    skillV2,
    nativeSkill,
    mcpMissing,
    mcpUnnamed,
    mcpReady,
    comboWithMissingSecret,
  ];
  const toolsByKey = new Map(catalogTools.map((t) => [identityToolKey(t), t]));

  it("computes mounted row status priority without frontend conflict guessing and names missing-secret MCPs", () => {
    const mounted: IdentityToolSelection[] = [
      { kind: "skill", id: "code-review-v1" },
      { kind: "mcp", id: "github-mcp" },
      { kind: "skill", id: "codex-native-skill" },
      { kind: "combination", id: "dev-suite" },
      { kind: "skill", id: "deleted-skill" },
      { kind: "mcp", id: "docs-mcp", version: "1.0.0" },
      { kind: "mcp", id: "unnamed-raw-mcp-id" },
    ];

    const rows = buildMountedToolRows({
      mountedTools: mounted,
      tools: catalogTools,
      toolingConfigAvailable: true,
      hikooShortLabel: "Hikoo",
    });

    // No frontend conflict pill between code-review-v1 and dev-suite's code-review-v2 (P1 #7)
    assert.equal(rows[0]!.displayName, "代码审查 v1");
    assert.equal(rows[0]!.siblings.length, 2);
    assert.equal(rows[0]!.primaryIssue, null);
    assert.equal(rows[0]!.canConfigure, true);
    assert.equal(rows[0]!.readOnly, false);

    // Direct MCP missing secrets
    assert.equal(rows[1]!.primaryIssue?.kind, "secrets");
    assert.equal(rows[1]!.missingSecrets, 2);
    assert.deepEqual(rows[1]!.missingSecretMcpNames, ["GitHub MCP"]);
    assert.equal(rows[1]!.canConfigure, true);

    // Native read-only tool
    assert.equal(rows[2]!.readOnly, true);
    assert.equal(rows[2]!.canConfigure, true);
    assert.equal(rows[2]!.source?.isNative, true);
    assert.equal(rows[2]!.source?.label, "Codex");

    // Combination aggregates child missing secrets and names the MCP (P1 #8, #11), no yellow comboMissing pill (P1 #7)
    assert.equal(rows[3]!.primaryIssue?.kind, "secrets");
    assert.equal(rows[3]!.missingSecrets, 2);
    assert.deepEqual(rows[3]!.missingSecretMcpNames, ["GitHub MCP"]);
    assert.match(rows[3]!.primaryIssue!.tooltip, /GitHub MCP/);

    // Missing tool
    assert.equal(rows[4]!.primaryIssue?.kind, "missing");
    assert.equal(rows[4]!.canConfigure, false);
    assert.ok(!rows[4]!.displayName.includes("deleted-skill"));

    // Legacy version pin (D3: read-only red pill, no clear button)
    assert.equal(rows[5]!.hasLegacyVersion, true);
    assert.equal(rows[5]!.primaryIssue?.kind, "version");

    // Unnamed tool uses readable placeholder rather than raw ID (P1 #9)
    assert.equal(rows[6]!.displayName, "未命名 MCP");
    assert.ok(!rows[6]!.displayName.includes("unnamed-raw-mcp-id"));
    assert.equal(resolveToolDisplayName({ kind: "skill", name: "" }, "skill"), "未命名 Skill");
    assert.equal(resolveToolDisplayName({ kind: "combination", name: "" }, "combination"), "未命名组合");

    const comboSummary = summarizeCombinationMissingSecrets(comboWithMissingSecret, toolsByKey);
    assert.deepEqual(comboSummary, { count: 2, mcpNames: ["GitHub MCP"] });

    // Smooth degradation
    const degraded = buildMountedToolRows({
      mountedTools: [{ kind: "mcp", id: "github-mcp" }],
      tools: catalogTools,
      toolingConfigAvailable: false,
      hikooShortLabel: "Hikoo",
    });
    assert.equal(degraded[0]!.canConfigure, false);
    assert.equal(degraded[0]!.primaryIssue?.kind, "secrets");
  });

  it("formats sibling variant options as name (source) with #n only on same name + same source (P2 #17)", () => {
    const switched = replaceMountedToolVariant(
      [
        { kind: "skill", id: "code-review-v1", version: "1.0" },
        { kind: "mcp", id: "docs-mcp" },
      ],
      0,
      "code-review-v2",
    );
    assert.deepEqual(switched, [
      { kind: "skill", id: "code-review-v2" },
      { kind: "mcp", id: "docs-mcp" },
    ]);

    // Distinct names -> no #n suffix
    const distinctOptions = buildSiblingVariantOptions({
      current: { kind: "skill", id: "code-review-v1" },
      siblings: [skillV1, skillV2],
      mountedKeys: new Set(["skill:code-review-v1", "skill:code-review-v2"]),
      hikooShortLabel: "Hikoo",
    });
    assert.equal(distinctOptions.length, 2);
    assert.equal(distinctOptions[0]!.label, "代码审查 v1 (Hikoo)");
    assert.equal(distinctOptions[1]!.label, "代码审查 v2 (Hikoo)");
    assert.equal(distinctOptions[0]!.disabled, false);
    assert.equal(distinctOptions[1]!.disabled, true);

    // Same name + same source -> #1 / #2 disambiguation; different source -> no #n
    const dupA: IdentityToolSummary = { kind: "skill", id: "dup-a", targetId: "dup", name: "代码审查" };
    const dupB: IdentityToolSummary = { kind: "skill", id: "dup-b", targetId: "dup", name: "代码审查" };
    const dupNative: IdentityToolSummary = {
      kind: "skill",
      id: "dup-native",
      targetId: "dup",
      name: "代码审查",
      harnessSource: {
        harnessId: "codex-local",
        targetId: "codex-cli",
        displayName: "Codex",
        sourcePath: "/tmp/codex/dup",
        origin: "native",
      },
    };
    const dupOptions = buildSiblingVariantOptions({
      current: { kind: "skill", id: "dup-a" },
      siblings: [dupA, dupB, dupNative],
      mountedKeys: new Set(["skill:dup-a"]),
      hikooShortLabel: "Hikoo",
    });
    assert.equal(dupOptions[0]!.label, "代码审查 (Hikoo #1)");
    assert.equal(dupOptions[1]!.label, "代码审查 (Hikoo #2)");
    assert.equal(dupOptions[2]!.label, "代码审查 (Codex)");
  });

  it("renders mounted tools list cleanly without duplicate names, header attention pill, red configure button, or clear-version button", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));

    const mounted: IdentityToolSelection[] = [
      { kind: "skill", id: "code-review-v1" },
      { kind: "mcp", id: "github-mcp" },
      { kind: "skill", id: "codex-native-skill" },
      { kind: "skill", id: "deleted-tool-xyz" },
      { kind: "mcp", id: "docs-mcp", version: "2.0" },
      { kind: "mcp", id: "unnamed-raw-mcp-id" },
    ];

    i18n.set("zh-CN");
    const zhHtml = renderToStaticMarkup(
      <IdentityMountedToolsList
        idPrefix="test-mounted-zh"
        mountedTools={mounted}
        tools={catalogTools}
        toolingConfigAvailable={true}
        onConfigureTool={noop}
        onRemoveTool={noop}
        onClearAllTools={noop}
        onReplaceVariant={noop}
      />,
    );
    assert.match(zhHtml, /代码审查 v1 \(Hikoo\)/);
    // Sibling Select replaces duplicate <strong> name (P2 #17)
    assert.equal(zhHtml.includes('<strong class="sp-idw-mounted-name sp-idw-truncate">代码审查 v1</strong>'), false);
    assert.match(zhHtml, /GitHub MCP/);
    assert.match(zhHtml, /Codex 原生检查/);
    assert.match(zhHtml, /已失效工具/);
    assert.match(zhHtml, /未命名 MCP/);
    assert.match(zhHtml, /缺 2 项密钥/);
    assert.match(zhHtml, /版本固定暂不支持/);
    assert.match(zhHtml, /清空/);
    assert.match(zhHtml, /配置/);
    assert.match(zhHtml, /查看/);
    // Removed bloat checks (P1 #7, #8, #9)
    assert.equal(zhHtml.includes("待处理"), false);
    assert.equal(zhHtml.includes("is-attention"), false);
    assert.equal(zhHtml.includes("clear-tool-version"), false);
    assert.equal(zhHtml.includes("清除版本"), false);
    assert.equal(zhHtml.includes("Vault"), false);
    assert.equal(zhHtml.includes("$secret"), false);
    const visibleZh = zhHtml.replace(/<[^>]+>/g, " ");
    for (const rawId of [
      "code-review-v1",
      "github-mcp",
      "codex-native-skill",
      "deleted-tool-xyz",
      "docs-mcp",
      "unnamed-raw-mcp-id",
    ]) {
      assert.ok(!visibleZh.includes(rawId), `raw ID leaked in visible text: ${rawId}`);
    }

    i18n.set("en");
    const enHtml = renderToStaticMarkup(
      <IdentityMountedToolsList
        idPrefix="test-mounted-en"
        mountedTools={mounted}
        tools={catalogTools}
        toolingConfigAvailable={true}
        onConfigureTool={noop}
        onRemoveTool={noop}
        onClearAllTools={noop}
        onReplaceVariant={noop}
      />,
    );
    assert.match(enHtml, /Mounted Tools \(6\)/);
    assert.match(enHtml, /Clear all/);
    assert.match(enHtml, /Configure/);
    assert.match(enHtml, /View/);
    assert.match(enHtml, /2 missing secrets/);
    assert.match(enHtml, /Unsupported version pin/);
    assert.match(enHtml, /Unnamed MCP/);
    assert.equal(enHtml.includes("Clear version"), false);
  });

  it("hides Configure/View buttons smoothly when toolingConfigAvailable is false and renders nothing when empty", () => {
    const emptyHtml = renderToStaticMarkup(
      <IdentityMountedToolsList
        idPrefix="test-empty"
        mountedTools={[]}
        tools={catalogTools}
        toolingConfigAvailable={true}
        onConfigureTool={noop}
        onRemoveTool={noop}
        onClearAllTools={noop}
        onReplaceVariant={noop}
      />,
    );
    assert.equal(emptyHtml, "");

    const html = renderToStaticMarkup(
      <IdentityMountedToolsList
        idPrefix="test-degraded"
        mountedTools={[{ kind: "mcp", id: "github-mcp" }]}
        tools={catalogTools}
        toolingConfigAvailable={false}
        onConfigureTool={noop}
        onRemoveTool={noop}
        onClearAllTools={noop}
        onReplaceVariant={noop}
      />,
    );
    assert.ok(!html.includes('data-action="configure-mounted-tool"'));
    assert.ok(!html.includes('data-action="view-mounted-tool"'));
    assert.match(html, /移除/);
  });

  it("preserves MCP args verbatim when unmodified, parses D5 verbatim lines when modified, and omits env/headers & userTags", () => {
    const mcpDetail: InlineToolMcpDetail = {
      kind: "mcp",
      id: "github-mcp",
      name: "GitHub MCP",
      description: "仓库接口",
      targetId: "github",
      digest: "abc123",
      transport: "stdio",
      command: "npx",
      args: ["  leading-space  ", "", "line1\nline2", "-y"],
      cwd: "/tmp/work",
      env: [
        { key: "GITHUB_TOKEN", secret: true, configured: true },
        { key: "BACKUP_TOKEN", secret: true, configured: false },
        { key: "API_HOST", secret: false, configured: true, publicValue: "https://api.github.com" },
      ],
      headers: [],
      userTags: ["研发"],
      readOnly: false,
    };
    const mcpDraft = createMcpDrawerDraft(mcpDetail);
    assert.equal(isMcpDrawerDirty(mcpDraft, mcpDetail), false);

    // Editing description + secrets without touching argsText preserves detail.args strictly and omits env/headers/userTags
    const editedSecrets = {
      ...mcpDraft,
      description: "更新后的说明",
      secretValues: setOwnEntry(mcpDraft.secretValues, "BACKUP_TOKEN", "s3cr3t-val"),
      clearSecretKeys: ["GITHUB_TOKEN"],
    };
    assert.equal(isMcpDrawerDirty(editedSecrets, mcpDetail), true);
    assert.equal(countMcpSecretMutations(editedSecrets, mcpDetail), 2);
    const payload = buildMcpSavePayload(editedSecrets, mcpDetail);
    assert.deepEqual(payload.args, ["  leading-space  ", "", "line1\nline2", "-y"]);
    assert.equal("env" in payload, false);
    assert.equal("headers" in payload, false);
    assert.equal("userTags" in payload, false);
    assert.deepEqual({ ...payload.secretValues }, { BACKUP_TOKEN: "s3cr3t-val" });
    assert.deepEqual(payload.clearSecretKeys, ["GITHUB_TOKEN"]);

    // D5: modified argsText strips trailing \r and empty lines without trimming spaces inside args
    assert.deepEqual(parseArgsLines("  keep-spaces  \r\n\r\n--flag=1 \n"), ["  keep-spaces  ", "--flag=1 "]);
    const editedArgs = { ...mcpDraft, argsText: "  keep  \r\n\n-y" };
    const argsPayload = buildMcpSavePayload(editedArgs, mcpDetail);
    assert.deepEqual(argsPayload.args, ["  keep  ", "-y"]);

    // Transport scope rules: stdio -> http drops declared secrets; http -> sse preserves headers secrets
    assert.deepEqual(declaredMcpSecretKeys(mcpDetail, "stdio"), ["GITHUB_TOKEN", "BACKUP_TOKEN"]);
    assert.deepEqual(declaredMcpSecretKeys(mcpDetail, "http"), []);
    const httpDetail: InlineToolMcpDetail = {
      ...mcpDetail,
      transport: "http",
      command: undefined,
      args: undefined,
      cwd: undefined,
      url: "https://example.com/mcp",
      env: [],
      headers: [{ key: "Authorization", secret: true, configured: true }],
    };
    assert.deepEqual(declaredMcpSecretKeys(httpDetail, "sse"), ["Authorization"]);
    assert.deepEqual(declaredMcpSecretKeys(httpDetail, "stdio"), []);
    const ssePayload = buildMcpSavePayload({ ...createMcpDrawerDraft(httpDetail), transport: "sse" }, httpDetail);
    assert.equal(ssePayload.transport, "sse");
    assert.equal("headers" in ssePayload, false);

    assert.equal(isValidHttpUrl("https://example.com/mcp"), true);
    assert.equal(isValidHttpUrl("ftp://example.com"), false);
  });

  it("UX-05: classifies all 5 inline MCP HTTP URL error states with bilingual messages and preserves valid URLs", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));

    // Valid HTTP/HTTPS endpoints (including @ in path/query, loopback, IPv6, surrounding spaces)
    for (const okUrl of [
      "https://example.com/mcp",
      "http://127.0.0.1:8080/mcp",
      "https://[::1]:8443/sse",
      "  HTTPS://example.com/users/@alice?email=a@b.com#top  ",
    ]) {
      assert.equal(validateInlineMcpHttpUrl(okUrl), null, `expected valid URL: ${okUrl}`);
      assert.equal(isValidHttpUrl(okUrl), true);
      assert.equal(inlineMcpHttpUrlErrorMessage(okUrl), undefined);
    }

    // 5-state invalid classification matching hand-of-ai D02 & ai-scroll-spec model.ts:233
    const cases: Array<{ raw: string; code: ReturnType<typeof validateInlineMcpHttpUrl>; zh: RegExp; en: RegExp }> = [
      { raw: "   ", code: "required", zh: /请输入服务地址 URL/, en: /enter an endpoint URL/i },
      { raw: "https://example.com/mcp path", code: "whitespace", zh: /不能包含空格或换行/, en: /spaces or line breaks/i },
      { raw: "https://example.com/\nmcp", code: "whitespace", zh: /不能包含空格或换行/, en: /spaces or line breaks/i },
      { raw: "ftp://example.com/mcp", code: "protocol", zh: /http:\/\/ 或 https:\/\//, en: /start with http:\/\/ or https:\/\//i },
      { raw: "example.com/mcp", code: "protocol", zh: /http:\/\/ 或 https:\/\//, en: /start with http:\/\/ or https:\/\//i },
      { raw: "http://", code: "invalid", zh: /合法的服务地址 URL/, en: /valid endpoint URL/i },
      { raw: "https://[broken", code: "invalid", zh: /合法的服务地址 URL/, en: /valid endpoint URL/i },
      { raw: "https://user:pass@example.com/mcp", code: "credentials", zh: /用户名或密码.*访问密钥/, en: /embed credentials.*Access Secrets/i },
      { raw: "https://@example.com/mcp", code: "credentials", zh: /用户名或密码.*访问密钥/, en: /embed credentials.*Access Secrets/i },
    ];

    for (const tc of cases) {
      assert.equal(validateInlineMcpHttpUrl(tc.raw), tc.code, `wrong code for ${JSON.stringify(tc.raw)}`);
      assert.equal(isValidHttpUrl(tc.raw), false, `isValidHttpUrl must reject ${JSON.stringify(tc.raw)}`);

      i18n.set("zh-CN");
      const zhMsg = inlineMcpHttpUrlErrorMessage(tc.raw);
      assert.ok(zhMsg, `missing zh-CN message for ${tc.code}`);
      assert.match(zhMsg, tc.zh);
      if (tc.code === "credentials") {
        assert.doesNotMatch(zhMsg, /下方/, "credentials hint must not use wrong directional word 下方");
      }

      i18n.set("en");
      const enMsg = inlineMcpHttpUrlErrorMessage(tc.raw);
      assert.ok(enMsg, `missing en message for ${tc.code}`);
      assert.match(enMsg, tc.en);
      if (tc.code === "credentials") {
        assert.doesNotMatch(enMsg, /\bbelow\b/i, "credentials hint must not use wrong directional word below");
      }
      assert.doesNotMatch(enMsg, /[\u4e00-\u9fff]/, `en message for ${tc.code} must have zero Chinese leakage`);
    }
  });

  it("UX-05 / UX-P1-2 / BULL-08: live-syncs drawer top alert with URL edits and clears completely when reverting to original valid URL", async (t) => {
    const prevLocale = i18n.get();
    t.after(() => i18n.set(prevLocale));

    class MiniNode {
      parentNode: MiniNode | null = null;
      childNodes: MiniNode[] = [];
      constructor(public nodeType: number, public nodeName: string, public ownerDocument: MiniDocument | null, private _t = "") {}
      get firstChild() { return this.childNodes[0] ?? null; }
      get nodeValue() { return this._t; }
      set nodeValue(v: string) { this._t = String(v ?? ""); }
      get textContent(): string {
        return this.nodeType === 3 || this.nodeType === 8 ? this._t : this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) { this._t = String(v ?? ""); return; }
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (v) this.appendChild(new MiniNode(3, "#text", this.ownerDocument, String(v)));
      }
      appendChild<T extends MiniNode>(c: T): T { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
      insertBefore<T extends MiniNode>(c: T, b: MiniNode | null): T {
        if (!b) return this.appendChild(c);
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = this.childNodes.indexOf(b);
        c.parentNode = this;
        if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
        return c;
      }
      removeChild<T extends MiniNode>(c: T): T { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
      contains(node: MiniNode | null): boolean {
        let cur = node;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      }
    }
    class MiniElement extends MiniNode {
      tagName: string;
      attrs = new Map<string, string>();
      dataset: Record<string, string> = {};
      style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => {} };
      value = "";
      type = "";
      disabled = false;
      tabIndex = 0;
      constructor(tag: string, doc: MiniDocument, public namespaceURI = "http://www.w3.org/1999/xhtml") {
        super(1, tag.toUpperCase(), doc);
        this.tagName = tag.toUpperCase();
      }
      get className() { return this.attrs.get("class") ?? ""; }
      set className(v: string) { this.attrs.set("class", v); }
      get classList() {
        const self = this;
        const list = () => self.className.split(/\s+/).filter(Boolean);
        return {
          contains: (c: string) => list().includes(c),
          add: (...cs: string[]) => {
            const set = new Set(list());
            for (const c of cs) set.add(c);
            self.className = [...set].join(" ");
          },
          remove: (...cs: string[]) => {
            const set = new Set(list());
            for (const c of cs) set.delete(c);
            self.className = [...set].join(" ");
          },
        };
      }
      get id() { return this.attrs.get("id") ?? ""; }
      set id(v: string) { this.attrs.set("id", v); }
      get children() { return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement); }
      get isConnected() {
        let cur: MiniNode | null = this;
        while (cur) { if (cur === this.ownerDocument) return true; cur = cur.parentNode; }
        return false;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
        if (k === "value") this.value = String(v);
        if (k === "type") this.type = String(v);
        if (k === "disabled") this.disabled = true;
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
        if (k === "type") this.type = "";
        if (k === "disabled") this.disabled = false;
      }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      hasAttribute(k: string) { return this.attrs.has(k); }
      addEventListener() {}
      removeEventListener() {}
      querySelector() { return null; }
      querySelectorAll() { return []; }
      closest() { return null; }
      getBoundingClientRect() { return { top: 0, left: 0, bottom: 32, right: 240, width: 240, height: 32 }; }
      focus() {}
      findAll(p: (el: MiniElement) => boolean): MiniElement[] {
        const out: MiniElement[] = [];
        const walk = (n: MiniNode) => { if (n instanceof MiniElement && p(n)) out.push(n); for (const c of n.childNodes) walk(c); };
        walk(this);
        return out;
      }
    }
    class MiniDocument extends MiniNode {
      documentElement: MiniElement;
      body: MiniElement;
      activeElement: MiniElement | null = null;
      defaultView: Record<string, unknown> | null = null;
      constructor() {
        super(9, "#document", null);
        this.ownerDocument = this;
        this.documentElement = new MiniElement("html", this);
        this.body = new MiniElement("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(tag: string) { return new MiniElement(tag, this); }
      createElementNS(ns: string, tag: string) { return new MiniElement(tag, this, ns); }
      createTextNode(text: string) { return new MiniNode(3, "#text", this, text); }
      createComment(text: string) { return new MiniNode(8, "#comment", this, text); }
      getElementById(id: string) { return this.body.findAll((el) => el.id === id)[0] ?? null; }
      querySelector() { return null; }
      querySelectorAll() { return []; }
      addEventListener() {}
      removeEventListener() {}
    }

    const g = globalThis as Record<string, unknown>;
    const domKeys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "SVGElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
    const saved = new Map<string, unknown>();
    for (const k of domKeys) if (k in g) saved.set(k, g[k]);

    const doc = new MiniDocument();
    const win = {
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      SVGElement: MiniElement,
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: (cb: () => void) => { cb(); return 1; },
      cancelAnimationFrame: () => {},
      getComputedStyle: () => ({ maxWidth: "", getPropertyValue: () => "" }),
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    doc.defaultView = win;
    Object.assign(g, {
      window: win,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      HTMLIFrameElement: MiniElement,
      SVGElement: MiniElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const rProps = (el: MiniElement) => {
      const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
      return k ? ((el as unknown as Record<string, unknown>)[k] as Record<string, unknown>) : undefined;
    };
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await new Promise<void>((r) => setTimeout(r, 0));
      });
    };

    try {
      for (const locale of ["zh-CN", "en"] as const) {
        i18n.set(locale);
        let saveCalls = 0;
        const httpDetail: InlineToolMcpDetail = {
          kind: "mcp",
          id: "http-demo",
          name: "HTTP Demo MCP",
          description: "Remote endpoint",
          targetId: "http-demo",
          digest: "d-http",
          transport: "http",
          url: "https://example.com/mcp",
          env: [],
          headers: [],
          userTags: [],
          readOnly: false,
        };
        const bridge: UiBridge = {
          platform: "darwin",
          nodeId: "local",
          invoke: async <T,>(method: string) => {
            if (method === "identities.tool.get") return httpDetail as T;
            if (method === "identities.tool.save") {
              saveCalls++;
              return { ok: true } as T;
            }
            return {} as T;
          },
          onEvent: () => () => {},
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale }),
          setPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, locale }),
          onPreferencesChange: () => () => {},
        };

        const host = doc.createElement("div");
        doc.body.appendChild(host);
        const root = createRoot(host as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <PaperToastProvider>
                  <IdentityToolConfigDrawer
                    target={{ kind: "mcp", id: "http-demo" }}
                    surface="standalone"
                    tools={catalogTools}
                    allToolTags={[]}
                    onClose={noop}
                    onRefreshCatalog={noop}
                  />
                </PaperToastProvider>
              </UiBridgeProvider>,
            );
          });
          await flush();

          const getUrlInput = () =>
            doc.body.findAll((el) => el.tagName === "INPUT" && (el.type === "url" || el.getAttribute("type") === "url"))[0]!;
          const getSaveBtn = () => doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "save-inline-tool")[0]!;
          const getTopAlerts = () => doc.body.findAll((el) => el.getAttribute("role") === "alert");
          const getFieldErrors = () => doc.body.findAll((el) => el.className.includes("sp-field-error"));

          assert.equal(getTopAlerts().length, 0);
          assert.equal(getSaveBtn().disabled, true);

          // 1) Invalid URL with space -> Save blocks RPC and shows whitespace error in both top alert and field error
          await act(async () => {
            (rProps(getUrlInput())?.onChange as (e: { target: { value: string } }) => void)({
              target: { value: "https://example.com/mcp path" },
            });
          });
          assert.equal(getSaveBtn().disabled, false);
          await act(async () => {
            (rProps(getSaveBtn())?.onClick as () => void)();
          });
          await flush();
          assert.equal(saveCalls, 0);
          const wsPattern = locale === "zh-CN" ? /不能包含空格或换行/ : /spaces or line breaks/i;
          assert.equal(getTopAlerts().length, 1);
          assert.match(getTopAlerts()[0]!.textContent, wsPattern);
          assert.match(getFieldErrors().map((el) => el.textContent).join(" "), wsPattern);

          // 2) Edit to ftp:// -> BOTH top alert and field error update live (no stale whitespace text)
          await act(async () => {
            (rProps(getUrlInput())?.onChange as (e: { target: { value: string } }) => void)({
              target: { value: "ftp://example.com/mcp" },
            });
          });
          const protoPattern = locale === "zh-CN" ? /http:\/\/ 或 https:\/\// : /start with http:\/\/ or https:\/\//i;
          assert.equal(getTopAlerts().length, 1);
          assert.match(getTopAlerts()[0]!.textContent, protoPattern);
          assert.doesNotMatch(getTopAlerts()[0]!.textContent, wsPattern);
          assert.match(getFieldErrors().map((el) => el.textContent).join(" "), protoPattern);

          // 3) Revert back to original valid URL -> BOTH top alert and field error clear completely, Save disables
          await act(async () => {
            (rProps(getUrlInput())?.onChange as (e: { target: { value: string } }) => void)({
              target: { value: "https://example.com/mcp" },
            });
          });
          assert.equal(getTopAlerts().length, 0, "top role=alert must clear when URL reverts to original valid value");
          assert.equal(getFieldErrors().length, 0, "inline field error must clear when URL reverts to valid value");
          assert.equal(getSaveBtn().disabled, true);
        } finally {
          await act(async () => { root.unmount(); });
          if (host.parentNode) host.parentNode.removeChild(host);
        }
      }
    } finally {
      for (const k of domKeys) {
        if (saved.has(k)) g[k] = saved.get(k);
        else delete g[k];
      }
    }
  });

  it("handles prototype-named MCP secret keys safely without crashing or polluting Object.prototype (P1 #5)", () => {
    const protoDetail: InlineToolMcpDetail = {
      kind: "mcp",
      id: "proto-mcp",
      name: "Proto MCP",
      targetId: "proto",
      digest: "d1",
      transport: "stdio",
      command: "node",
      args: [],
      env: [
        { key: "constructor", secret: true, configured: false },
        { key: "__proto__", secret: true, configured: true },
        { key: "toString", secret: true, configured: false },
      ],
      headers: [],
      userTags: [],
      readOnly: false,
    };
    const draft = createMcpDrawerDraft(protoDetail);
    assert.equal(ownString(draft.secretValues, "constructor"), "");
    assert.equal(ownString(draft.secretValues, "toString"), "");
    assert.equal(isMcpDrawerDirty(draft, protoDetail), false);

    let secretValues = setOwnEntry(emptyOwnMap<string>(), "constructor", "ctor-secret");
    secretValues = setOwnEntry(secretValues, "__proto__", "proto-secret");
    const edited = { ...draft, secretValues };
    assert.equal(isMcpDrawerDirty(edited, protoDetail), true);
    assert.equal(countMcpSecretMutations(edited, protoDetail), 2);
    const payload = buildMcpSavePayload(edited, protoDetail);
    assert.equal(Object.hasOwn(payload.secretValues!, "constructor"), true);
    assert.equal(payload.secretValues!["constructor"], "ctor-secret");
    assert.equal(Object.hasOwn(payload.secretValues!, "__proto__"), true);
    assert.equal(payload.secretValues!["__proto__"], "proto-secret");
    assert.equal(({} as Record<string, unknown>)["constructor"], Object);
  });

  it("sends Skill userTags only when changed (including [] when cleared) and omits Combination userTags (P1 #10)", () => {
    const skillDetail: InlineToolSkillDetail = {
      kind: "skill",
      id: "code-review-v2",
      name: "代码审查 v2",
      description: "审查规范",
      targetId: "code-review",
      digest: "def456",
      entryFile: "SKILL.md",
      content: "---\nname: Review\n---\nBody",
      userTags: ["质量"],
      warnings: [],
      readOnly: false,
    };
    const skillDraft = createSkillDrawerDraft(skillDetail);
    assert.equal(isSkillDrawerDirty(skillDraft, skillDetail), false);

    // Unchanged tags -> omitted from payload
    const renamedPayload = buildSkillSavePayload({ ...skillDraft, name: "代码审查 Pro" }, skillDetail);
    assert.equal("userTags" in renamedPayload, false);

    // Cleared tags -> explicitly sends []
    const clearedPayload = buildSkillSavePayload({ ...skillDraft, userTags: [] }, skillDetail);
    assert.deepEqual(clearedPayload.userTags, []);

    // Modified tags -> included
    const taggedPayload = buildSkillSavePayload({ ...skillDraft, userTags: ["质量", "精选"] }, skillDetail);
    assert.deepEqual(taggedPayload.userTags, ["质量", "精选"]);

    // Combination payload keeps expectedRevision & items, omits userTags
    const comboDetail: InlineToolCombinationDetail = {
      kind: "combination",
      id: "dev-suite",
      name: "研发套件",
      description: "常用组合",
      revision: "rev-001",
      items: [{ kind: "skill", id: "code-review-v2" }],
      userTags: ["老标签"],
      readOnly: false,
    };
    const comboDraft = createCombinationDrawerDraft(comboDetail);
    assert.equal(isCombinationDrawerDirty(comboDraft, comboDetail), false);
    const comboPayload = buildCombinationSavePayload(
      {
        ...comboDraft,
        items: [
          { kind: "skill", id: "code-review-v2" },
          { kind: "mcp", id: "github-mcp" },
        ],
      },
      comboDetail,
    );
    assert.equal("userTags" in comboPayload, false);
    assert.deepEqual(comboPayload, {
      kind: "combination",
      id: "dev-suite",
      expectedRevision: "rev-001",
      name: "研发套件",
      description: "常用组合",
      items: [
        { kind: "skill", id: "code-review-v2" },
        { kind: "mcp", id: "github-mcp" },
      ],
    });
  });

  it("masks sensitive legacy public binding keys while keeping normal public settings readable (P2 #19)", () => {
    for (const sensitive of [
      "Authorization",
      "GITHUB_TOKEN",
      "API_KEY",
      "OPENAI_APIKEY",
      "DB_PASSWORD",
      "CLIENT_SECRET",
      "COOKIE",
      "X_AUTH_HEADER",
      "CLOUD_CREDENTIAL",
    ]) {
      assert.equal(isSensitivePublicBindingKey(sensitive), true, `expected ${sensitive} to be masked`);
    }
    for (const safe of ["REGION", "API_HOST", "LOG_LEVEL", "NODE_ENV", "WORKSPACE_NAME"]) {
      assert.equal(isSensitivePublicBindingKey(safe), false, `expected ${safe} to remain readable`);
    }
  });

  it("reuses IdentityToolPicker in skill+mcp mode for combination editing (P1 #6, D2)", () => {
    const html = renderToStaticMarkup(
      <IdentityToolPicker
        idPrefix="combo-reuse"
        tools={catalogTools}
        selectedTools={[{ kind: "skill", id: "code-review-v2" }]}
        allowedKinds={["skill", "mcp"]}
        label="组合包含项 (1)"
        onToggleTool={noop}
      />,
    );
    assert.match(html, /组合包含项 \(1\)/);
    assert.match(html, /已选 1 项/);
    assert.match(html, /GitHub MCP/);
    assert.match(html, /缺 2 项密钥/);
    assert.match(html, /未命名 MCP/);
    // Combination kind excluded in skill+mcp mode
    assert.equal(html.includes('data-tool-kind="combination"'), false);
    assert.equal(html.includes("研发常用套件"), false);
  });

  it("localizes inline tool error codes, version issue guidance, and folder picker label in zh-CN and en", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));

    i18n.set("zh-CN");
    assert.equal(tr("shared.form.chooseFolder", "选择目录"), "选择目录");
    const zhVersionIssue = describeIdentityIssue({
      code: "TOOL_VERSION_UNSUPPORTED",
      severity: "error",
      details: {},
    });
    assert.match(zhVersionIssue.text, /移除再重新挂载/);
    assert.equal(zhVersionIssue.text.includes("清除版本固定"), false);
    assert.match(
      formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "TOOLING_PROVIDER_UNAVAILABLE" } }),
      /工具/,
    );
    assert.match(
      formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "HARNESS_ASSET_READONLY" } }),
      /只读/,
    );
    assert.match(
      formatVortexError({ code: "CONFLICT", details: { code: "COMBINATION_CONFLICT" } }),
      /重新加载/,
    );

    i18n.set("en");
    assert.equal(tr("shared.form.chooseFolder", "选择目录"), "Choose folder");
    const enVersionIssue = describeIdentityIssue({
      code: "TOOL_VERSION_UNSUPPORTED",
      severity: "error",
      details: {},
    });
    assert.match(enVersionIssue.text, /Remove and re-mount/);
    assert.match(
      formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "TOOLING_PROVIDER_UNAVAILABLE" } }),
      /Tools/,
    );
    assert.match(
      formatVortexError({ code: "FAILED_PRECONDITION", details: { code: "HARNESS_ASSET_READONLY" } }),
      /read-only/,
    );
    assert.match(
      formatVortexError({ code: "CONFLICT", details: { code: "COMBINATION_CONFLICT" } }),
      /Reload the latest version/,
    );
  });
});
