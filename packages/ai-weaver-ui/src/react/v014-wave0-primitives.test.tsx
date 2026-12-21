import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DETAIL_CODES, failedPrecondition, invalidArgument, type HarnessAccountSummary } from "@hikoo-core/ai-law-contracts";
import { DEFAULT_MESSAGES, i18n, type LocalizedMessageValue } from "../i18n.js";
import { formatAccountStatusRefresh } from "./account-auth-dialog.js";
import { CASCADING_MODEL_MESSAGES } from "./cascading-model-messages.js";
import { formatVortexError } from "./errors.js";
import { isAbsoluteHarnessEntryPath, validateHarnessEntryPathInput } from "./harness-detail.js";
import { buildAccountPoolView } from "./identity-workbench/account-pool-view.js";
import { isInvalidAvatarUri } from "./identity-workbench/IdentityWorkbenchDrawers.js";
import { computeSaveBarFocusOverlap, deepEqualSlice, reconcilePageDraftCommit, reconcilePageDraftSync } from "./page-save-bar.js";

describe("Wave 0 Weaver contracts", () => {
  it("#64/#67: draft sync and commit merge remote updates and preserve edits made during save", () => {
    const base = { name: "Alpha", desc: "Old desc", entryPath: "~/bin/codex" };
    const draft = { name: "Alpha Local", desc: "Old desc", entryPath: "~/bin/codex" };
    const remoteNonConflict = { name: "Alpha", desc: "Updated remotely", entryPath: "~/bin/codex" };

    const merged = reconcilePageDraftSync({
      draft,
      baseline: base,
      nextServer: remoteNonConflict,
      entityChanged: false,
    });
    assert.deepEqual(merged.draft, { name: "Alpha Local", desc: "Updated remotely", entryPath: "~/bin/codex" });
    assert.equal(merged.dirty, true);
    assert.equal(merged.conflictedKeys, undefined);

    const remoteConflict = { name: "Alpha Remote", desc: "Updated remotely", entryPath: "~/bin/codex" };
    const conflicted = reconcilePageDraftSync({
      draft,
      baseline: base,
      nextServer: remoteConflict,
      entityChanged: false,
    });
    assert.deepEqual(conflicted.draft, { name: "Alpha Local", desc: "Updated remotely", entryPath: "~/bin/codex" });
    assert.deepEqual(conflicted.conflictedKeys, ["name"]);

    // #67: saving `~/bin/codex` when server returns normalized `/Users/me/bin/codex` clears dirty state cleanly
    const committedClean = reconcilePageDraftCommit(
      {
        entityKey: "h-1",
        baseline: { name: "Alpha", entryPath: "/old/codex" },
        draft: { name: "Alpha", entryPath: "~/bin/codex" },
        changeToken: 1,
        conflictedKeys: ["entryPath"],
      },
      { name: "Alpha", entryPath: "/Users/me/bin/codex" },
      "h-1",
      { name: "Alpha", entryPath: "~/bin/codex" },
    );
    assert.equal(deepEqualSlice(committedClean.draft, committedClean.baseline), true);
    assert.deepEqual(committedClean.draft, { name: "Alpha", entryPath: "/Users/me/bin/codex" });
    assert.deepEqual(committedClean.conflictedKeys, []);

    // While preserving a field modified by the user while the save request was in flight
    const committedInFlightEdit = reconcilePageDraftCommit(
      {
        entityKey: "h-1",
        baseline: { name: "Alpha", entryPath: "/old/codex" },
        draft: { name: "Alpha Edited Mid-Save", entryPath: "~/bin/codex" },
        changeToken: 2,
      },
      { name: "Alpha", entryPath: "/Users/me/bin/codex" },
      "h-1",
      { name: "Alpha", entryPath: "~/bin/codex" },
    );
    assert.equal(deepEqualSlice(committedInFlightEdit.draft, committedInFlightEdit.baseline), false);
    assert.deepEqual(committedInFlightEdit.draft, {
      name: "Alpha Edited Mid-Save",
      entryPath: "/Users/me/bin/codex",
    });
  });

  it("#58: focus overlap applies only when the save bar covers the control", () => {
    const activeRect = { top: 730, bottom: 780, left: 40, right: 440, width: 400, height: 50 };
    const barRect = { top: 740, bottom: 796, left: 0, right: 800, width: 800, height: 56 };
    assert.equal(computeSaveBarFocusOverlap(activeRect, barRect, 16), 56);
    assert.equal(
      computeSaveBarFocusOverlap({ top: 650, bottom: 700, left: 40, right: 440, width: 400, height: 50 }, barRect, 16),
      0,
    );
  });

  it("#19: reports auth-required for a mixed pool and exhausted for an all-exhausted pool", () => {
    const checkedAt = "2026-01-01T00:00:00.000Z";
    const account = { targetId: "codex-cli", enabled: true, usedBy: [], createdAt: checkedAt, updatedAt: checkedAt };
    const authAccount: HarnessAccountSummary = {
      ...account,
      id: "acc-auth",
      label: "Work Account",
      rank: 0,
      lastAuthState: "logged-out",
      quota: {
        scope: "account",
        scopeId: "acc-auth",
        state: "unknown",
        source: "adapter-query",
        checkedAt,
        errorKind: "auth",
        message: "Token expired",
        windows: [],
      },
    };
    const exhaustedAccount: HarnessAccountSummary = {
      ...account,
      id: "acc-exhausted",
      label: "Backup Account",
      rank: 1,
      lastAuthState: "logged-in",
      quota: {
        scope: "account",
        scopeId: "acc-exhausted",
        state: "exhausted",
        source: "adapter-query",
        checkedAt,
        windows: [],
      },
    };

    const mixedPool = buildAccountPoolView("codex-cli", [authAccount, exhaustedAccount]);
    assert.equal(mixedPool.statusKind, "auth-required");
    const pureExhaustedPool = buildAccountPoolView("codex-cli", [exhaustedAccount]);
    assert.equal(pureExhaustedPool.statusKind, "exhausted");
  });

  it("#67/#76: validates absolute harness entry paths and exports isInvalidAvatarUri", () => {
    assert.equal(isAbsoluteHarnessEntryPath("/usr/local/bin/codex"), true);
    assert.equal(isAbsoluteHarnessEntryPath("~/bin/codex"), true);
    assert.equal(isAbsoluteHarnessEntryPath("bin/codex"), false);
    assert.equal(isAbsoluteHarnessEntryPath("./codex"), false);
    assert.ok(validateHarnessEntryPathInput("codex"));
    assert.equal(validateHarnessEntryPathInput("/usr/local/bin/codex"), undefined);

    assert.equal(isInvalidAvatarUri(""), false);
    assert.equal(isInvalidAvatarUri("https://example.com/a.png"), false);
    assert.equal(isInvalidAvatarUri("HTTPS://example.com/a.png"), false);
    assert.equal(isInvalidAvatarUri("avatar://cat.png"), false);
    assert.equal(isInvalidAvatarUri("http://example.com/a.png"), true);
    assert.equal(isInvalidAvatarUri("javascript:alert(1)"), true);
    assert.equal(isInvalidAvatarUri("https://user:pass@example.com/a.png"), true);
    assert.equal(isInvalidAvatarUri("vortex://avatars/cat.png"), true);
  });

  it("formats typed errors, export conflicts, and custom field labels in the selected language", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    const cases: Array<[string, Record<string, unknown>, RegExp, RegExp]> = [
      [DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, { reason: "parent_not_writable" }, /无写入权限/, /not writable/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "invalid_url" }, /https:\/\//, /https:\/\//i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "credentials" }, /凭据/, /credentials/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "query_or_fragment" }, /查询参数/, /query parameters/i],
      [DETAIL_CODES.MARKET_MIRROR_URL_INVALID, { reason: "private_host" }, /本机|内网/, /localhost|private/i],
      [DETAIL_CODES.HARNESS_ENTRY_RELATIVE, {}, /绝对路径/, /absolute path/i],
      [DETAIL_CODES.HARNESS_ENTRY_NOT_FOUND, {}, /未找到该路径对应的引擎程序/, /No AI engine executable was found/i],
      [DETAIL_CODES.SKILL_MISSING_ENTRYPOINT, {}, /SKILL\.md/, /SKILL\.md/],
      [DETAIL_CODES.EXPORT_DEST_EXISTS, { conflicts: ["a.txt", "b.txt"] }, /a\.txt、b\.txt/, /a\.txt, b\.txt/],
      [DETAIL_CODES.MCP_COMMAND_NOT_FOUND, { command: "uvx" }, /uvx/, /uvx/],
      [DETAIL_CODES.MCP_PREVIEW_INVALID_COMMAND, {}, /启动命令/, /MCP command/i],
      [DETAIL_CODES.PUBLISHER_RESERVED_PREFIX, {}, /hikoo\.\*/, /hikoo\.\*/],
      [DETAIL_CODES.PUBLISHER_INVALID_PEM, {}, /BEGIN PUBLIC KEY/, /BEGIN PUBLIC KEY/],
      [DETAIL_CODES.INVALID_AVATAR_URI, {}, /头像地址格式无效/, /Invalid avatar URI/i],
      [
        DETAIL_CODES.INVALID_PROXY_ROUTE_PATTERN,
        { pattern: "bad.host/path", ruleName: "OpenAI" },
        /OpenAI.*bad\.host\/path/,
        /OpenAI.*bad\.host\/path/,
      ],
    ];
    for (const [code, extra, zhRe, enRe] of cases) {
      i18n.set("zh-CN");
      assert.match(formatVortexError(invalidArgument("raw", { code, ...extra })), zhRe, `zh failed for ${code}`);
      i18n.set("en");
      assert.match(formatVortexError(invalidArgument("raw", { code, ...extra })), enRe, `en failed for ${code}`);
    }

    // Strict contract: non-contract alias `entries` must not be read by EXPORT_DEST_EXISTS
    i18n.set("en");
    const aliasOnly = formatVortexError(
      invalidArgument("raw", { code: DETAIL_CODES.EXPORT_DEST_EXISTS, entries: ["ignored.txt"] }),
    );
    assert.doesNotMatch(aliasOnly, /ignored\.txt/);

    // Caller-supplied fieldLabels map downstream field paths without hardcoding them in errors.ts
    i18n.set("zh-CN");
    const issueErr = invalidArgument("Invalid", {
      issues: [{ path: ["progress", "title"], message: "must be a single line of at most 160 characters" }],
    });
    assert.match(formatVortexError(issueErr), /progress\.title: 单行内容不能超过 160 个字符/);
    assert.match(
      formatVortexError(issueErr, undefined, { fieldLabels: { "progress.title": "进展主题" } }),
      /进展主题: 单行内容不能超过 160 个字符/,
    );

    const mcpNotFound = formatVortexError(failedPrecondition("not found", { code: DETAIL_CODES.MCP_COMMAND_NOT_FOUND }));
    assert.match(mcpNotFound, /HN-1127/);
  });

  it("localizes the message catalogs and account status explanations", (t) => {
    const prev = i18n.get();
    t.after(() => i18n.set(prev));
    const legacyTerms = /(?:万径通|AI之手|友AI之馆|命途|AI的回响|忆庭|Path of AI|Library of AI|Gate of AI|Hand of AI|Echoes of AI)/;
    const hanRe = /[\u4e00-\u9fff]/;

    const toText = (val: LocalizedMessageValue | undefined): string =>
      typeof val === "string" ? val : JSON.stringify(val ?? "");

    for (const [bundleName, bundle] of [
      ["DEFAULT_MESSAGES", DEFAULT_MESSAGES],
      ["CASCADING_MODEL_MESSAGES", CASCADING_MODEL_MESSAGES],
    ] as const) {
      for (const [key, entry] of Object.entries(bundle)) {
        const zhVal = toText(entry["zh-CN"]);
        const enVal = toText(entry.en);
        assert.doesNotMatch(zhVal, legacyTerms, `${bundleName}[${key}]["zh-CN"] must not contain legacy names`);
        assert.doesNotMatch(enVal, legacyTerms, `${bundleName}[${key}]["en"] must not contain legacy names`);
        assert.doesNotMatch(enVal, hanRe, `${bundleName}[${key}]["en"] must not contain Chinese characters`);
      }
    }

    // Verify EN rendering of all 4 account-auth refresh fallback reasons has zero Chinese characters
    i18n.set("en");
    for (const sample of [
      { state: "unknown" as const, supported: true, reason: "HARNESS_UNAVAILABLE", targetId: "codex-cli" },
      { state: "unsupported" as const, supported: false, reason: "IDENTITY_LOGIN_UNSUPPORTED", targetId: "codex-cli" },
      { state: "unknown" as const, supported: true, reason: "HARNESS_UNCONFIRMED", targetId: "codex-cli" },
      { state: "unknown" as const, supported: true, targetId: "codex-cli" },
    ]) {
      const formatted = formatAccountStatusRefresh(sample);
      assert.doesNotMatch(formatted.text, hanRe, `EN formatAccountStatusRefresh leaked Chinese: ${formatted.text}`);
    }

  });
});
