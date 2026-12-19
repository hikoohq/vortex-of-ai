import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AdapterCapabilitySummary,
  HarnessAccountRecord,
  HarnessAccountSummary,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import {
  formatHarnessAccountDisplayLabel,
  formatHarnessAccountIdDisplay,
  formatUsageAccountLabel,
  nativeHarnessAccountSubtitle,
} from "./account-display.js";
import { HarnessAccountsPanel } from "./harness-accounts-panel.js";
import { buildAccountPoolView } from "./identity-workbench/account-pool-view.js";
import { IdentityDerivedDetail } from "./identity-workbench/IdentityDerivedDetail.js";
import {
  createDraftFromIdentity,
  describeIdentityOverrides,
  evaluateIdentitySupplyDiagnostics,
  getIdentityLaunchRouteMode,
  isNativeFixedAccountIdentity,
  normalizeWorkbenchItem,
  resolveDerivedCoreSpecs,
} from "./identity-workbench/model.js";
import type { HarnessAdapterSummary, HarnessEntry } from "./harness-manager.js";

const NATIVE_ID = "native-codex-cli";

function makeAccount(overrides: Partial<HarnessAccountSummary> = {}): HarnessAccountSummary {
  return {
    id: "acc-managed-1",
    targetId: "codex-cli",
    label: "主力 Plus",
    accountLabel: "alice@example.com",
    lastAuthState: "logged-in",
    rank: 1,
    enabled: true,
    usedBy: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeNativeAccount(overrides: Partial<HarnessAccountSummary> = {}): HarnessAccountSummary {
  return makeAccount({
    id: NATIVE_ID,
    isNative: true,
    label: "本机原生",
    accountLabel: undefined,
    ...overrides,
  });
}


/** Visible text + user-visible string attributes (title/aria-label/placeholder) from SSR markup. */
function visibleStrings(html: string): string {
  const text = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const attrs = [...html.matchAll(/(?:^|\s)(?:title|aria-label|placeholder)="([^"]*)"/g)].map((m) => m[1] ?? "");
  return [text, ...attrs].join(" \n ");
}

function withLocale<T>(locale: string, fn: () => T): T {
  const prev = i18n.get();
  i18n.set(locale);
  try {
    return fn();
  } finally {
    i18n.set(prev);
  }
}

describe("Native local account slot display helpers", () => {
  it("formats native slots with localized labels and never falls back to the raw native-* ID", () => {
    const native = makeNativeAccount();
    withLocale("zh-CN", () => {
      assert.equal(formatHarnessAccountDisplayLabel(native), "本机原生");
      assert.equal(formatHarnessAccountIdDisplay(NATIVE_ID), "本机原生");
      assert.equal(formatHarnessAccountIdDisplay(NATIVE_ID, new Map([[NATIVE_ID, native]])), "本机原生");
      assert.equal(nativeHarnessAccountSubtitle(native), "本机 CLI 原生登录态");
      assert.equal(formatUsageAccountLabel(NATIVE_ID, NATIVE_ID), "本机原生");
    });
    withLocale("en", () => {
      assert.equal(formatHarnessAccountDisplayLabel(native), "Local Native");
      assert.equal(formatHarnessAccountIdDisplay(NATIVE_ID), "Local Native");
      assert.equal(nativeHarnessAccountSubtitle(native), "Local CLI native sign-in");
    });
    // Even a stale/raw label on a native record is overridden by the localized slot label.
    const stale = makeNativeAccount({ label: NATIVE_ID });
    withLocale("zh-CN", () => {
      assert.equal(formatHarnessAccountDisplayLabel(stale), "本机原生");
      assert.doesNotMatch(formatHarnessAccountDisplayLabel(stale), /native-/);
    });
    // accountLabel is shown as native subtitle when present.
    assert.equal(
      nativeHarnessAccountSubtitle({ accountLabel: "dev@example.com" }),
      "dev@example.com",
    );
    // N1 scheme B: a legacy managed row that happens to reuse a native-* ID (no isNative flag) keeps its own label.
    const legacy = makeAccount({ id: "native-backup", label: "旧托管", isNative: undefined });
    assert.equal(formatHarnessAccountDisplayLabel(legacy), "旧托管");
    assert.equal(formatHarnessAccountIdDisplay("native-backup", new Map([["native-backup", legacy]])), "旧托管");
    assert.equal(formatHarnessAccountDisplayLabel({ id: "native-backup", label: "旧托管" }), "旧托管");
    // A dirty machine-ID accountLabel falls back to the localized subtitle (never the raw native-* ID).
    withLocale("zh-CN", () => {
      assert.equal(nativeHarnessAccountSubtitle({ accountLabel: NATIVE_ID }), "本机 CLI 原生登录态");
      assert.equal(nativeHarnessAccountSubtitle({ accountLabel: NATIVE_ID, id: NATIVE_ID }), "本机 CLI 原生登录态");
      assert.equal(nativeHarnessAccountSubtitle({ accountLabel: "native-claude-code-cli" }), "本机 CLI 原生登录态");
    });
    assert.equal(
      withLocale("en", () => nativeHarnessAccountSubtitle({ accountLabel: NATIVE_ID })),
      "Local CLI native sign-in",
    );
  });

  it("keeps managed account labels intact and resolves ID display for managed accounts", () => {
    const managed = makeAccount();
    assert.equal(formatHarnessAccountDisplayLabel(managed), "主力 Plus");
    assert.equal(formatHarnessAccountIdDisplay(managed.id, new Map([[managed.id, managed]])), "主力 Plus");
    assert.equal(formatHarnessAccountDisplayLabel(makeAccount({ label: "", accountLabel: "bob@example.com" })), "bob@example.com");
    assert.equal(formatHarnessAccountDisplayLabel(makeAccount({ label: "", accountLabel: undefined })), "官方账号");
    assert.equal(formatHarnessAccountIdDisplay("acc-missing", new Map()), "acc-missing");
    assert.equal(formatUsageAccountLabel(managed.id, managed.accountLabel), managed.accountLabel);
    assert.equal(formatUsageAccountLabel("acc-other", "Work"), "Work");
  });
});

describe("HarnessAccountsPanel native slot rendering", () => {
  it("renders badge + localized label, hides destructive/auth actions, omits repair auth, and never leaks native-*", () => {
    const native = makeNativeAccount({
      rank: 1,
      quota: {
        scope: "account",
        scopeId: NATIVE_ID,
        state: "ok",
        source: "adapter-query",
        checkedAt: "2026-12-16T00:00:00.000Z",
      },
    });
    const managed = makeAccount({ id: "acc-2", label: "备用 Plus", rank: 2 });
    const html = withLocale("zh-CN", () =>
      renderToStaticMarkup(
        createElement(HarnessAccountsPanel, {
          harnessId: "codex-main",
          targetId: "codex-cli",
          targetName: "Codex",
          accounts: [native, managed],
          loading: false,
          onReload: async () => undefined,
        }),
      ),
    );
    assert.match(html, /本机原生/);
    assert.match(html, /sp-status[^"]*" data-tone="info">内置</);
    assert.match(html, /本机 CLI 原生登录态/);
    assert.match(html, /内置只读槽位/);
    assert.match(html, /检查状态/);
    assert.doesNotMatch(visibleStrings(html), /native-codex-cli/, "native slot machine ID must never be visible to users");
    // Managed row keeps its destructive/auth affordances.
    assert.match(html, /data-qmatrix-row-id="acc-2"/);
    assert.match(html, /aria-label="更多操作"/);

    // Expanded native-only panel: no auth/rename/logout/delete/repair entry.
    const nativeOnly = withLocale("zh-CN", () =>
      renderToStaticMarkup(
        createElement(HarnessAccountsPanel, {
          harnessId: "codex-main",
          targetId: "codex-cli",
          targetName: "Codex",
          accounts: [native],
          loading: false,
          onReload: async () => undefined,
        }),
      ),
    );
    assert.doesNotMatch(nativeOnly, /更多操作/);
    assert.doesNotMatch(nativeOnly, />重新登录<|>退出登录<|>改名<|>删除<|data-action="quota-matrix-remove"/);
    assert.doesNotMatch(nativeOnly, /重新配置/);
    assert.doesNotMatch(visibleStrings(nativeOnly), /native-codex-cli/);
  });

  it("keeps legacy managed rows that reuse a native-* ID as managed accounts (N1 scheme B)", () => {
    const legacy = makeAccount({ id: "native-backup", label: "旧托管", isNative: undefined, rank: 1 });
    const html = withLocale("zh-CN", () =>
      renderToStaticMarkup(
        createElement(HarnessAccountsPanel, {
          harnessId: "codex-main",
          targetId: "codex-cli",
          targetName: "Codex",
          accounts: [legacy],
          loading: false,
          onReload: async () => undefined,
        }),
      ),
    );
    // Shown as a normal managed account with its own label, NOT as the built-in native slot.
    const visible = visibleStrings(html);
    assert.match(visible, /旧托管/);
    assert.doesNotMatch(visible, /本机原生/);
    assert.doesNotMatch(visible, /本机 CLI 原生登录态/);
    assert.doesNotMatch(visible, /data-tone="info">内置</);
    // Management actions remain available (rename/logout/delete inside the overflow menu).
    assert.match(html, /aria-label="更多操作"/);
  });

  it("localizes the native row in English and switches the all-disabled copy to official accounts", () => {
    const nativeDisabled = makeNativeAccount({ enabled: false, lastAuthState: "logged-out" });
    const html = withLocale("en", () =>
      renderToStaticMarkup(
        createElement(HarnessAccountsPanel, {
          harnessId: "codex-main",
          targetId: "codex-cli",
          targetName: "Codex",
          accounts: [nativeDisabled],
          loading: false,
          onReload: async () => undefined,
        }),
      ),
    );
    assert.match(html, /Local Native/);
    assert.match(html, /data-tone="info">Built-in</);
    assert.match(html, /Local CLI native sign-in/);
    assert.match(html, /All official accounts are disabled/);
    assert.doesNotMatch(visibleStrings(html), /native-codex-cli/);

    const zh = withLocale("zh-CN", () =>
      renderToStaticMarkup(
        createElement(HarnessAccountsPanel, {
          harnessId: "codex-main",
          targetId: "codex-cli",
          targetName: "Codex",
          accounts: [nativeDisabled],
          loading: false,
          onReload: async () => undefined,
        }),
      ),
    );
    assert.match(zh, /所有官方账号均已停用/);
    assert.doesNotMatch(zh, /所有托管账号均已停用/);
  });
});

describe("Account pool view & identity model native slot compatibility", () => {
  it("labels inline pool items with localized native name and never raw native ID", () => {
    const native = makeNativeAccount({
      rank: 1,
      quota: {
        scope: "account",
        scopeId: NATIVE_ID,
        state: "ok",
        source: "adapter-query",
        checkedAt: "2026-12-16T00:00:00.000Z",
      },
    });
    const managed = makeAccount({ id: "acc-2", label: "备用 Plus", rank: 2, enabled: false });
    const view = withLocale("zh-CN", () => buildAccountPoolView("codex-cli", [native, managed], Date.parse("2026-12-16T00:00:10.000Z")));
    assert.equal(view.inlineItems[0]!.label, "本机原生");
    assert.equal(view.inlineItems[0]!.subtitle, "本机 CLI 原生登录态");
    assert.equal(view.inlineItems[1]!.label, "备用 Plus");
    assert.equal(view.statusKind, "active");
    assert.equal(view.activeAccount?.id, NATIVE_ID);

    const en = withLocale("en", () => buildAccountPoolView("codex-cli", [native], Date.parse("2026-12-16T00:00:10.000Z")));
    assert.equal(en.inlineItems[0]!.label, "Local Native");
  });

  it("keeps legacy native identities compatible and exposes fixed native slot identities cleanly", () => {
    const legacy = normalizeWorkbenchItem({
      ref: { identity: "legacy-native" },
      id: "legacy-native",
      default: false,
      name: "老身份",
      harnessId: "codex",
      targetId: "codex-cli",
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: { specVersion: "1", harness: "codex", name: "老身份" },
    });
    const legacyDraft = createDraftFromIdentity("codex", legacy);
    assert.equal(legacyDraft.supplyMode, "native");
    assert.equal(legacyDraft.accountId, "");
    assert.equal(isNativeFixedAccountIdentity(legacy), false);
    assert.equal(getIdentityLaunchRouteMode(legacy), "native");

    const fixedNative = normalizeWorkbenchItem({
      ref: { identity: "native-fixed" },
      id: "native-fixed",
      default: false,
      name: "固定本机",
      harnessId: "codex",
      targetId: "codex-cli",
      accountId: NATIVE_ID,
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: { specVersion: "1", harness: "codex", name: "固定本机", accountId: NATIVE_ID },
    });
    const draft = createDraftFromIdentity("codex", fixedNative);
    assert.equal(draft.supplyMode, "account");
    assert.equal(draft.accountPool, false);
    assert.equal(draft.accountId, NATIVE_ID);
    assert.equal(isNativeFixedAccountIdentity(fixedNative), true);
    assert.equal(getIdentityLaunchRouteMode(fixedNative), "native", "fixed native slot may launch native desktop");

    const native = makeNativeAccount();
    const accountsById = new Map([[NATIVE_ID, native]]);
    const chips = withLocale("zh-CN", () => describeIdentityOverrides(fixedNative, accountsById, new Map()));
    const supplyChip = chips.find((chip) => chip.key === "supply");
    assert.equal(supplyChip?.label, "账号 · 本机原生");
    assert.doesNotMatch(supplyChip?.label ?? "", /native-/);

    const specs = withLocale("zh-CN", () =>
      resolveDerivedCoreSpecs({
        draft,
        engineName: "Codex",
        account: native,
        candidates: [],
      }),
    );
    assert.match(specs[0]!.value, /官方账号 · 本机原生/);
    assert.doesNotMatch(specs[0]!.value, /native-/);

    const poolChips = withLocale("zh-CN", () =>
      describeIdentityOverrides(
        normalizeWorkbenchItem({
          ref: { identity: "pool-id" },
          id: "pool-id",
          default: false,
          name: "池身份",
          harnessId: "codex",
          targetId: "codex-cli",
          accountPool: true,
          userTags: [],
          fromMarket: false,
          marketCategories: [],
          issues: [],
          document: { specVersion: "1", harness: "codex", name: "池身份", accountPool: true },
        }),
        accountsById,
        new Map(),
      ),
    );
    assert.match(poolChips.find((chip) => chip.key === "supply")?.label ?? "", /顺序池/);
  });

  it("localizes native diagnostics and fixed native slot core specs in pool mode", () => {
    const native = makeNativeAccount();
    const managed = makeAccount({ id: "acc-2", label: "备用 Plus", rank: 2 });
    const harness = {
      id: "codex",
      name: "Codex",
      targetId: "codex-cli",
      entryPath: "/usr/local/bin/codex",
      available: true,
      granted: true,
      resolvedEntry: "/usr/local/bin/codex",
      usedBy: [],
    } as HarnessEntry;
    const adapter: HarnessAdapterSummary = {
      targetId: "codex-cli",
      displayName: "Codex",
      kind: "cli",
      capabilities: { identityLogin: true, modelOverride: true, supportedModelProtocols: [] } as unknown as HarnessAdapterSummary["capabilities"],
    };
    const draft = {
      id: "x",
      name: "X",
      avatar: "",
      harness: "codex",
      model: "",
      reasoningEffort: "",
      contextWindowTokens: "",
      supplyMode: "account" as const,
      accountPool: false,
      accountId: NATIVE_ID,
      gateway: "",
      systemPrompt: "",
      draftUserTags: [],
      tools: [],
    };
    // Missing native record still localizes (never renders raw native-* id).
    const missing = withLocale("zh-CN", () =>
      evaluateIdentitySupplyDiagnostics(
        draft,
        [harness],
        new Map([["codex-cli", adapter]]),
        new Map(),
        new Map(),
        [native, managed],
        {},
      ),
    );
    assert.ok(missing);
    assert.doesNotMatch(`${missing!.title}${missing!.text}`, /native-/);

    // Native slot mismatch diagnostic names the localized slot.
    const mismatch = withLocale("zh-CN", () =>
      evaluateIdentitySupplyDiagnostics(
        { ...draft, harness: "claude" },
        [{ ...harness, id: "claude", targetId: "claude-code-cli" }],
        new Map(),
        new Map(),
        new Map([[NATIVE_ID, native]]),
        [native],
        {},
      ),
    );
    assert.ok(mismatch);
    assert.match(mismatch!.text, /本机原生/);
    assert.doesNotMatch(mismatch!.text, /native-/);

    const specs = withLocale("zh-CN", () =>
      resolveDerivedCoreSpecs({
        draft: { ...draft, accountPool: true },
        engineName: "Codex",
        poolActiveAccount: native,
        candidates: [],
      }),
    );
    assert.match(specs[0]!.value, /#1 本机原生/);
    assert.doesNotMatch(specs[0]!.value, /native-/);
  });
});

describe("IdentityDerivedDetail native slot rendering", () => {
  const harness: HarnessEntry = {
    id: "codex",
    name: "Codex",
    targetId: "codex-cli",
    entryPath: "/usr/local/bin/codex",
    available: true,
    granted: true,
    resolvedEntry: "/usr/local/bin/codex",
    usedBy: [],
  };
  const native = makeNativeAccount({
    quota: {
      scope: "account",
      scopeId: NATIVE_ID,
      state: "ok",
      source: "adapter-query",
      checkedAt: "2026-12-16T00:00:00.000Z",
      windows: [{ key: "5h", usedPercent: 20 }],
    },
  });
  const managed = makeAccount({ id: "acc-2", label: "备用 Plus", rank: 2 });

  const renderDetail = (draftOverrides: Record<string, unknown>, accounts: HarnessAccountSummary[]) => {
    const accountsById = new Map(accounts.map((acc) => [acc.id, acc]));
    return renderToStaticMarkup(
      createElement(IdentityDerivedDetail, {
        creating: true,
        selected: null,
        draft: {
          id: "dev",
          name: "Dev",
          avatar: "",
          harness: "codex",
          model: "",
          reasoningEffort: "",
          contextWindowTokens: "",
          supplyMode: "account",
          accountPool: false,
          accountId: NATIVE_ID,
          gateway: "",
          systemPrompt: "",
          draftUserTags: [],
          tools: [],
          ...draftOverrides,
        },
        basicDirty: false,
        toolsPromptDirty: false,
        draftChangeToken: 0,
        saving: false,
        busyKey: null,
        checkingAccountId: null,
        harnesses: [harness],
        adaptersByTarget: new Map([["codex-cli", { targetId: "codex-cli", displayName: "Codex", kind: "cli" }]]),
        harnessCapabilities: {
          codex: { modelOverride: true, identityLogin: true, supportedModelProtocols: [] },
        },
        tools: [],
        gateways: [],
        gatewaysById: new Map(),
        accounts,
        accountsById,
        harnessQuotasById: new Map(),
        allTags: [],
        isMobile: false,
        onBack: () => {},
        onCancelCreate: () => {},
        onDraftChange: () => {},
        onCreateSave: () => {},
        onJumpBase: () => {},
        onRefreshAccountStatus: () => {},
        onReloadAccounts: () => {},
        onRefreshCatalog: () => {},
        onCopy: () => {},
        onRemove: () => {},
        onLaunch: () => {},
        onOpenDesktop: () => {},
        onOpenBrowser: () => {},
        onOpenShellDebug: () => {},
      } as never),
    );
  };

  it("supports selecting the native slot as fixed account with badge, readonly note, and zero raw ID", () => {
    const html = withLocale("zh-CN", () => renderDetail({}, [native, managed]));
    assert.match(html, /本机原生/);
    assert.match(html, /data-tone="info"/);
    assert.match(html, /内置只读槽位/);
    assert.doesNotMatch(visibleStrings(html), /native-codex-cli/);
    // Native detail subtitle uses the localized name and no raw ID is rendered.
    assert.match(html, /Codex · 本机原生/);
    assert.doesNotMatch(visibleStrings(html), /native-codex-cli/);
    // Core specs resolve the fixed native slot to its localized name (not raw ID).
    const specs = withLocale("zh-CN", () =>
      resolveDerivedCoreSpecs({
        draft: createDraftFromIdentity("codex", normalizeWorkbenchItem({
          ref: { identity: "dev" },
          id: "dev",
          default: false,
          name: "Dev",
          harnessId: "codex",
          targetId: "codex-cli",
          accountId: NATIVE_ID,
          userTags: [],
          fromMarket: false,
          marketCategories: [],
          issues: [],
          document: { specVersion: "1", harness: "codex", name: "Dev", accountId: NATIVE_ID },
        })),
        engineName: "Codex",
        account: native,
        candidates: [],
      }),
    );
    assert.equal(specs[0]!.value, "官方账号 · 本机原生");
    assert.doesNotMatch(specs[0]!.value, /native-/);
  });

  it("renders the pool mode with native slot as the active winner in localized form", () => {
    const html = withLocale("zh-CN", () => renderDetail({ accountPool: true, accountId: "" }, [native, managed]));
    assert.match(html, /当前池生效：#\d+ 本机原生/);
    assert.doesNotMatch(visibleStrings(html), /native-codex-cli/);
    const en = withLocale("en", () => renderDetail({ accountPool: true, accountId: "" }, [native, managed]));
    assert.match(en, /Local Native/);
    assert.doesNotMatch(visibleStrings(en), /native-codex-cli/);
  });

  it("allows native desktop launch for a saved fixed native slot identity", () => {
    const fixed = normalizeWorkbenchItem({
      ref: { identity: "native-desktop" },
      id: "native-desktop",
      default: false,
      name: "Native Desktop",
      harnessId: "codex",
      targetId: "codex-cli",
      accountId: NATIVE_ID,
      userTags: [],
      fromMarket: false,
      marketCategories: [],
      issues: [],
      document: { specVersion: "1", harness: "codex", name: "Native Desktop", accountId: NATIVE_ID },
    });
    assert.equal(getIdentityLaunchRouteMode(fixed), "native");
    const draft = createDraftFromIdentity("codex", fixed);
    assert.equal(draft.accountId, NATIVE_ID);
    assert.equal(tr("shared.harnessAccounts.nativeSlotLabel", ""), "本机原生");
  });
});
