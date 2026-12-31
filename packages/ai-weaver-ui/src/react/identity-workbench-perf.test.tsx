import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  CORE_QUOTA_CHANGED_EVENT,
  DEFAULT_UI_PREFERENCES,
  type HarnessAccountSummary,
  type QuotaChangedEvent,
  type UiBridge,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import {
  FakeElement,
  getReactProps,
  withFakeDom as withSharedFakeDom,
  type FakeDocument,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { PaperToastProvider } from "./paper-toast.js";
import { IdentityWorkbench } from "./identity-workbench/IdentityWorkbench.js";
import type { IdentityCatalogResponse } from "./identity-workbench/model.js";
import type { HarnessEntry } from "./harness-manager.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

async function withFakeDom<T>(fn: (env: { container: FakeElement; document: FakeDocument }) => Promise<T>): Promise<T> {
  return withSharedFakeDom(async ({ container, document }) => {
    (document as unknown as { lang: string }).lang = "zh-CN";
    return await fn({ container, document });
  });
}

function makeFixtureCatalog(): IdentityCatalogResponse {
  return {
    harnesses: [
      { id: "claude-main", name: "Claude Code", targetId: "claude-code-cli", entryPath: "/usr/local/bin/claude" },
    ],
    identities: [
      {
        ref: { identity: "writer" },
        id: "writer",
        name: "写作助手",
        default: false,
        harnessId: "claude-main",
        targetId: "claude-code-cli",
        userTags: [],
        fromMarket: false,
        marketCategories: [],
        issues: [],
        document: {
          specVersion: "1",
          harness: "claude-main",
          name: "写作助手",
          accountId: "acc-1",
        },
      },
      {
        ref: { identity: "reviewer" },
        id: "reviewer",
        name: "审查助手",
        default: false,
        harnessId: "claude-main",
        targetId: "claude-code-cli",
        userTags: [],
        fromMarket: false,
        marketCategories: [],
        issues: [],
        document: {
          specVersion: "1",
          harness: "claude-main",
          name: "审查助手",
          gateway: "gw-1",
        },
      },
    ],
    gateways: [
      { id: "gw-1", name: "Primary Gateway", entryKind: "provider", protocols: ["anthropic-messages"] },
    ],
    tools: [],
    issues: [],
    adapterCapabilities: {
      "claude-code-cli": {
        accounts: true,
        quotaRefresh: true,
        supportedModelProtocols: ["anthropic-messages"],
      } as never,
    },
    harnessCapabilities: {
      "claude-main": {
        accounts: true,
        quotaRefresh: true,
        supportedModelProtocols: ["anthropic-messages"],
      } as never,
    },
  };
}

function makeFullHarness(): HarnessEntry {
  return {
    id: "claude-main",
    name: "Claude Code",
    targetId: "claude-code-cli",
    entryPath: "/usr/local/bin/claude",
    resolvedEntry: "/usr/local/bin/claude",
    available: true,
    granted: true,
    usedBy: [{ id: "writer", name: "写作助手" }],
  };
}

describe("Wave 0 Item 2 base: IdentityWorkbench shared catalog & progressive quota/account loading", () => {
  it("renders selectable identity rows immediately when catalog settles without waiting for slow quota.list/accounts, uses injected loadCatalog + onCatalogLoaded, and guards quota-dependent actions until Phase B settles", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const catalogDef = createDeferred<IdentityCatalogResponse>();
        const harnessesDef = createDeferred<{ harnesses: HarnessEntry[]; adapters: unknown[]; issues: unknown[] }>();
        const accountsDef = createDeferred<{ accounts: HarnessAccountSummary[] }>();
        const harnessQuotaDef = createDeferred<{ items: UnifiedQuotaSnapshot[] }>();
        const gwQuotaDef = createDeferred<{ items: UnifiedQuotaSnapshot[] }>();

        let directCatalogCalls = 0;
        let injectedCatalogCalls = 0;
        const reportedCatalogs: IdentityCatalogResponse[] = [];
        const listeners = new Map<string, Set<(payload: unknown) => void>>();

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "core.identities.catalog") {
              directCatalogCalls += 1;
              return catalogDef.promise as Promise<T>;
            }
            if (method === "harnesses.list") return harnessesDef.promise as Promise<T>;
            if (method === "harnessAccounts.list") return accountsDef.promise as Promise<T>;
            if (method === "quota.list") {
              const scope = (params as { scope?: string } | undefined)?.scope;
              return (scope === "gateway" ? gwQuotaDef.promise : harnessQuotaDef.promise) as Promise<T>;
            }
            if (method === "harnesses.nativeAssets") return { id: "claude-main", skills: [], mcps: [], plugins: [] } as T;
            if (method === "harnesses.listModels") return { models: [], source: "none" } as T;
            return {} as T;
          },
          onEvent: (topic, handler) => {
            const set = listeners.get(topic) ?? new Set();
            set.add(handler);
            listeners.set(topic, set);
            return () => set.delete(handler);
          },
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const loadCatalog = () => {
          injectedCatalogCalls += 1;
          return catalogDef.promise;
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, {
                    surface: "embedded",
                    active: true,
                    loadCatalog,
                    onCatalogLoaded: (cat) => reportedCatalogs.push(cat),
                  }),
                }),
              }),
            );
            await flushMicrotasks();
          });

          // Must call host loadCatalog once and 0 direct bridge core.identities.catalog calls.
          assert.equal(injectedCatalogCalls, 1);
          assert.equal(directCatalogCalls, 0);

          // Resolve ONLY catalog while harnesses.list, accounts, and both quota.list remain pending!
          await act(async () => {
            catalogDef.resolve(makeFixtureCatalog());
            await flushMicrotasks(10);
          });

          assert.equal(reportedCatalogs.length, 1, "onCatalogLoaded must sync latest catalog back to host");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-loading") === "true").length,
            0,
            "tree skeleton must clear immediately once catalog settles",
          );
          const writerNode = container.findAll((el) => el.getAttribute("data-tree-node") === "identity:writer")[0];
          const reviewerNode = container.findAll((el) => el.getAttribute("data-tree-node") === "identity:reviewer")[0];
          assert.ok(writerNode, "derived identity row 'writer' must render before quotas settle");
          assert.ok(reviewerNode, "derived identity row 'reviewer' must render before quotas settle");

          // Batch quota refresh button must stay disabled while accounts/quotas are loading.
          const batchQuotaBtn = container.findAll((el) => el.getAttribute("data-action") === "refresh-all-quotas")[0];
          assert.ok(batchQuotaBtn, "expected batch quota refresh button");
          assert.equal(batchQuotaBtn.disabled, true, "refresh-all-quotas must be disabled until accounts/quotas settle");

          // User selects 'writer' (bound to acc-1) BEFORE accounts & quotas arrive -> must NOT flash "已删除账号".
          const writerSelectBtn = writerNode.findAll((el) => el.classList.contains("sp-idw-derived-select"))[0];
          assert.ok(writerSelectBtn);
          await act(async () => {
            (getReactProps(writerSelectBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(8);
          });
          assert.doesNotMatch(container.textContent, /已删除账号/, "must not flash missing-account error while accounts are loading");
          assert.match(container.textContent, /额度载入中…|正在加载账号…/, "should show explicit loading state before Phase B settles");

          // Newer real-time quota event arrives BEFORE slow quota.list resolves -> must NOT be overwritten by older quota.list!
          const freshEventSnap: UnifiedQuotaSnapshot = {
            scope: "gateway",
            scopeId: "gw-1",
            state: "ok",
            source: "adapter-query",
            checkedAt: "2026-12-23T01:05:00.000Z",
            remaining: 95,
            limit: 100,
            unit: "usd",
          };
          const staleListSnap: UnifiedQuotaSnapshot = {
            scope: "gateway",
            scopeId: "gw-1",
            state: "low",
            source: "adapter-query",
            checkedAt: "2026-12-23T00:01:00.000Z",
            remaining: 5,
            limit: 100,
            unit: "usd",
          };
          await act(async () => {
            const ev: QuotaChangedEvent = { scope: "gateway", scopeId: "gw-1", snapshot: freshEventSnap };
            for (const fn of listeners.get(CORE_QUOTA_CHANGED_EVENT) ?? []) fn(ev);
            await flushMicrotasks(6);
          });

          // User switches selection to 'reviewer' (bound to gw-1) BEFORE Phase B settles.
          const reviewerSelectBtn = reviewerNode.findAll((el) => el.classList.contains("sp-idw-derived-select"))[0];
          assert.ok(reviewerSelectBtn);
          await act(async () => {
            (getReactProps(reviewerSelectBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(8);
          });

          // Now resolve Phase B (harnesses, accounts, and older quota.list).
          await act(async () => {
            harnessesDef.resolve({ harnesses: [makeFullHarness()], adapters: [], issues: [] });
            accountsDef.resolve({
              accounts: [
                {
                  id: "acc-1",
                  targetId: "claude-code-cli",
                  label: "Work Pro",
                  enabled: true,
                  rank: 1,
                  lastAuthState: "logged-in",
                  quota: null,
                } as HarnessAccountSummary,
              ],
            });
            harnessQuotaDef.resolve({ items: [] });
            gwQuotaDef.resolve({ items: [staleListSnap] });
            await flushMicrotasks(12);
          });

          // Selection stayed on 'reviewer' (late harnesses.list did NOT hijack selection back to base harness).
          const selectedReviewer = container.findAll((el) => el.getAttribute("data-tree-node") === "identity:reviewer")[0];
          assert.equal(selectedReviewer?.getAttribute("aria-selected"), "true", "late Phase B must preserve user selection");

          // Newer quota event ($95) must win over stale quota.list ($5)!
          assert.match(container.textContent, /95/, "newer quota.changed event must take precedence over stale quota.list response");
          assert.doesNotMatch(container.textContent, /\$5\b/, "stale quota.list response must not overwrite newer quota.changed event");

          // Batch quota refresh button is now enabled once Phase B has settled.
          const batchQuotaBtnAfter = container.findAll((el) => el.getAttribute("data-action") === "refresh-all-quotas")[0];
          assert.equal(batchQuotaBtnAfter?.disabled, false, "refresh-all-quotas should unlock once Phase B settles");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("drops stale Phase B responses when a newer refresh (e.g. account switch / refreshKey bump) supersedes an earlier in-flight batch", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const accountsCall1 = createDeferred<{ accounts: HarnessAccountSummary[] }>();
        const accountsCall2 = createDeferred<{ accounts: HarnessAccountSummary[] }>();
        let accountsCount = 0;

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string) => {
            if (method === "core.identities.catalog") return makeFixtureCatalog() as T;
            if (method === "harnesses.list") return { harnesses: [makeFullHarness()], adapters: [], issues: [] } as T;
            if (method === "harnessAccounts.list") {
              accountsCount += 1;
              return (accountsCount === 1 ? accountsCall1.promise : accountsCall2.promise) as Promise<T>;
            }
            if (method === "quota.list") return { items: [] } as T;
            if (method === "harnesses.nativeAssets") return { id: "claude-main", skills: [], mcps: [], plugins: [] } as T;
            if (method === "harnesses.listModels") return { models: [], source: "none" } as T;
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, {
                    surface: "embedded",
                    active: true,
                    initialRef: { identity: "writer" },
                    refreshKey: 1,
                  }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(accountsCount, 1);

          // Trigger a second refresh (simulating account switch / refreshKey bump) BEFORE batch 1 accounts settle.
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, {
                    surface: "embedded",
                    active: true,
                    initialRef: { identity: "writer" },
                    refreshKey: 2,
                  }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(accountsCount, 2);

          // Resolve batch 2 first with "Fresh Account B", then resolve stale batch 1 with "Stale Account A".
          await act(async () => {
            accountsCall2.resolve({
              accounts: [
                {
                  id: "acc-1",
                  targetId: "claude-code-cli",
                  label: "Fresh Account B",
                  enabled: true,
                  rank: 1,
                  lastAuthState: "logged-in",
                  quota: null,
                } as HarnessAccountSummary,
              ],
            });
            await flushMicrotasks(10);
          });
          assert.match(container.textContent, /Fresh Account B/);

          await act(async () => {
            accountsCall1.resolve({
              accounts: [
                {
                  id: "acc-1",
                  targetId: "claude-code-cli",
                  label: "Stale Account A",
                  enabled: true,
                  rank: 1,
                  lastAuthState: "logged-in",
                  quota: null,
                } as HarnessAccountSummary,
              ],
            });
            await flushMicrotasks(10);
          });
          assert.match(container.textContent, /Fresh Account B/, "fresh account must remain visible");
          assert.doesNotMatch(container.textContent, /Stale Account A/, "stale batch 1 accounts must be discarded");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("preserves user draft edits and does not stall pending Phase B accounts/quotas when saving before Phase B resolves", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const harnessesDef = createDeferred<{ harnesses: HarnessEntry[]; adapters: unknown[]; issues: unknown[] }>();
        const accountsDef = createDeferred<{ accounts: HarnessAccountSummary[] }>();
        const quotaDef = createDeferred<{ items: UnifiedQuotaSnapshot[] }>();
        let savedName = "";

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string, params?: unknown) => {
            if (method === "core.identities.catalog") return makeFixtureCatalog() as T;
            if (method === "harnesses.list") return harnessesDef.promise as Promise<T>;
            if (method === "harnessAccounts.list") return accountsDef.promise as Promise<T>;
            if (method === "quota.list") return quotaDef.promise as Promise<T>;
            if (method === "core.identities.save") {
              const doc = (params as { document?: { name?: string } })?.document ?? {};
              savedName = String(doc.name ?? "");
              return {
                ...makeFixtureCatalog().identities[0]!,
                name: savedName,
                document: { ...makeFixtureCatalog().identities[0]!.document, name: savedName },
              } as T;
            }
            if (method === "harnesses.nativeAssets") return { id: "claude-main", skills: [], mcps: [], plugins: [] } as T;
            if (method === "harnesses.listModels") return { models: [], source: "none" } as T;
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, {
                    surface: "embedded",
                    active: true,
                    initialRef: { identity: "writer" },
                  }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });

          // Edit name input BEFORE harnesses.list/accounts/quotas resolve.
          const nameInput = container.findAll((el) => el.tagName === "INPUT" && el.value === "写作助手")[0];
          assert.ok(nameInput, "expected derived identity name input immediately after catalog");
          await act(async () => {
            (getReactProps(nameInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
              target: { value: "写作助手 Pro" },
            });
            await flushMicrotasks(6);
          });

          // Late harnesses.list settles while draft is dirty -> must NOT reset edited name!
          await act(async () => {
            harnessesDef.resolve({ harnesses: [makeFullHarness()], adapters: [], issues: [] });
            await flushMicrotasks(8);
          });
          const nameInputAfterHarness = container.findAll((el) => el.tagName === "INPUT" && el.value === "写作助手 Pro")[0];
          assert.ok(nameInputAfterHarness, "late harnesses.list must not clobber dirty draft");

          // Click Save BEFORE accounts/quotas settle -> save succeeds AND accounts/quotas still settle afterward!
          const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "page-save")[0];
          assert.ok(saveBtn, "expected page-save button");
          await act(async () => {
            (getReactProps(saveBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(10);
          });
          assert.equal(savedName, "写作助手 Pro");

          await act(async () => {
            accountsDef.resolve({
              accounts: [
                {
                  id: "acc-1",
                  targetId: "claude-code-cli",
                  label: "Saved-Race Account",
                  enabled: true,
                  rank: 1,
                  lastAuthState: "logged-in",
                  quota: null,
                } as HarnessAccountSummary,
              ],
            });
            quotaDef.resolve({ items: [] });
            await flushMicrotasks(10);
          });
          assert.match(container.textContent, /Saved-Race Account/, "in-flight accounts must still settle after saving derived identity");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("redraws only the tree rows that an edit, a selection or one account's quota touches", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const catalog = makeFixtureCatalog();
        const reviewer = catalog.identities[1]!;
        catalog.identities.push({ ...reviewer, ref: { identity: "tester" }, id: "tester", name: "测试助手" });
        const account = {
          id: "acc-1",
          targetId: "claude-code-cli",
          label: "Main",
          enabled: true,
          rank: 1,
          lastAuthState: "logged-in",
          quota: null,
        } as HarnessAccountSummary;
        const listeners = new Map<string, Set<(payload: unknown) => void>>();
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string) => {
            if (method === "core.identities.catalog") return catalog as T;
            if (method === "harnesses.list") return { harnesses: [makeFullHarness()], adapters: [], issues: [] } as T;
            if (method === "harnessAccounts.list") return { accounts: [account] } as T;
            if (method === "quota.list") return { items: [] } as T;
            if (method === "harnesses.nativeAssets") return { id: "claude-main", skills: [], mcps: [], plugins: [] } as T;
            if (method === "harnesses.listModels") return { models: [], source: "none" } as T;
            return {} as T;
          },
          onEvent: (topic, handler) => {
            const set = listeners.get(topic) ?? new Set();
            listeners.set(topic, set.add(handler));
            return () => set.delete(handler);
          },
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };
        const rows = ["writer", "reviewer", "tester"];
        const row = (id: string) => container.findAll((el) => el.getAttribute("data-tree-node") === `identity:${id}`)[0]!;
        /** Rows drawn again while `step` runs: React hands a drawn element new props. */
        const redrawn = async (step: () => void): Promise<string[]> => {
          const before = rows.map((id) => getReactProps(row(id)));
          await act(async () => {
            step();
            await flushMicrotasks(10);
          });
          return rows.filter((id, index) => getReactProps(row(id)) !== before[index]);
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, { surface: "embedded", active: true, initialRef: { identity: "writer" } }),
                }),
              }),
            );
            await flushMicrotasks(20);
          });

          const select = row("reviewer").findAll((el) => el.className === "sp-idw-derived-select")[0]!;
          assert.deepEqual(await redrawn(() => (getReactProps(select)!.onClick as () => void)()), ["writer", "reviewer"]);

          const snapshot = { scope: "account", scopeId: "acc-1", state: "ok", source: "adapter-query", checkedAt: new Date().toISOString() };
          assert.deepEqual(
            await redrawn(() => {
              for (const handler of listeners.get(CORE_QUOTA_CHANGED_EVENT) ?? []) handler({ scope: "account", scopeId: "acc-1", snapshot });
            }),
            ["writer"],
          );

          const nameInput = container.findAll((el) => el.tagName === "INPUT" && el.value === "审查助手")[0]!;
          const edit = getReactProps(nameInput)!.onChange as (event: { target: { value: string } }) => void;
          assert.deepEqual(await redrawn(() => edit({ target: { value: "审查助手 2" } })), []);
          assert.ok(container.findAll((el) => el.tagName === "INPUT" && el.value === "审查助手 2")[0], "the edit reaches the form");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("BULL/B-03 & BULL/B-06: keeps catalog-seeded base unverified (not trusted/launchable) while harnesses.list is pending or rejected, and preserves account binding with retry when harnessAccounts.list fails", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        let harnessesAttempt = 0;
        let accountsAttempt = 0;
        let harnessesDef = createDeferred<{ harnesses: HarnessEntry[]; adapters: unknown[]; issues: unknown[] }>();
        let accountsDef = createDeferred<{ accounts: HarnessAccountSummary[] }>();

        const catalogWithOpenTui: IdentityCatalogResponse = {
          ...makeFixtureCatalog(),
          harnessCapabilities: {
            "claude-main": {
              openTui: true,
              identityLogin: true,
              modelOverride: true,
              supportedModelProtocols: [],
            },
          },
        };

        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(method: string) => {
            if (method === "core.identities.catalog") return catalogWithOpenTui as T;
            if (method === "harnesses.list") {
              harnessesAttempt += 1;
              return harnessesDef.promise as Promise<T>;
            }
            if (method === "harnessAccounts.list") {
              accountsAttempt += 1;
              return accountsDef.promise as Promise<T>;
            }
            if (method === "quota.list") return { items: [] } as T;
            if (method === "harnesses.nativeAssets") return { id: "claude-main", skills: [], mcps: [], plugins: [] } as T;
            if (method === "harnesses.listModels") return { models: [], source: "none" } as T;
            return {} as T;
          },
          onEvent: () => () => undefined,
          getPreferences: async () => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false }),
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, confirmBeforeSave: false, ...patch }),
          onPreferencesChange: () => () => undefined,
          chooseDirectory: async () => null,
          chooseFile: async () => null,
          openExternal: async () => undefined,
        };

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, {
                  children: createElement(IdentityWorkbench, {
                    surface: "embedded",
                    active: true,
                    initialRef: { harness: "claude-main" },
                  }),
                }),
              }),
            );
            await flushMicrotasks(10);
          });

          // Pending harnesses.list: base row must show verifying state, NEVER trusted, and launch must be disabled.
          assert.doesNotMatch(container.textContent, /基类已信任|已信任/, "provisional base must not show trusted before harnesses.list resolves");
          assert.match(container.textContent, /核验中/, "provisional base should show verifying state");
          const launchBtnPending = container.findAll((el) => el.getAttribute("data-action") === "launch-base-identity")[0];
          assert.ok(launchBtnPending, "expected launch-base-identity button");
          assert.equal(launchBtnPending.disabled, true, "launch must stay disabled while harnesses.list is pending");

          // Reject harnesses.list: must STILL stay unverified/disabled and offer explicit retry button.
          await act(async () => {
            harnessesDef.reject(new Error("daemon probe timeout"));
            await flushMicrotasks(10);
          });
          assert.doesNotMatch(container.textContent, /基类已信任|已信任/, "rejected harnesses.list must not mark base trusted");
          assert.match(container.textContent, /核验失败/, "rejected harnesses.list must surface verification failure");
          const launchBtnFailed = container.findAll((el) => el.getAttribute("data-action") === "launch-base-identity")[0];
          assert.equal(launchBtnFailed?.disabled, true, "launch must stay disabled after harnesses.list failure");
          const retryHarnessBtn = container.findAll((el) => el.getAttribute("data-action") === "retry-harnesses-verify")[0];
          assert.ok(retryHarnessBtn, "expected retry button when harnesses.list fails");

          // Retry harnesses.list -> succeeds; reject harnessAccounts.list -> check BULL/B-06 on derived identity!
          harnessesDef = createDeferred();
          accountsDef = createDeferred();
          await act(async () => {
            (getReactProps(retryHarnessBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(4);
            harnessesDef.resolve({ harnesses: [makeFullHarness()], adapters: [], issues: [] });
            accountsDef.reject(new Error("accounts backend unavailable"));
            await flushMicrotasks(10);
          });
          assert.ok(harnessesAttempt >= 2, "retry must re-invoke harnesses.list");
          const launchBtnVerified = container.findAll((el) => el.getAttribute("data-action") === "launch-base-identity")[0];
          assert.equal(launchBtnVerified?.disabled, false, "launch should enable once real harnesses.list confirms trusted");

          // Switch to derived identity 'writer' bound to acc-1 -> must NOT falsely say '已删除账号' / '官方账号不存在'.
          const writerNode = container.findAll((el) => el.getAttribute("data-tree-node") === "identity:writer")[0];
          const writerSelectBtn = writerNode?.findAll((el) => el.classList.contains("sp-idw-derived-select"))[0];
          assert.ok(writerSelectBtn);
          await act(async () => {
            (getReactProps(writerSelectBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(10);
          });
          assert.doesNotMatch(container.textContent, /已删除账号|官方账号不存在|请重新绑定官方账号/, "account list failure must not claim bound account was deleted");
          assert.match(container.textContent, /官方账号列表加载失败|账号加载失败/, "must surface explicit account load failure");
          const retryAccBtn = container.findAll((el) => el.getAttribute("data-action") === "retry-accounts-load")[0];
          assert.ok(retryAccBtn, "expected retry button when harnessAccounts.list fails");

          // Retry recovers accounts cleanly.
          const accBeforeRetry = accountsAttempt;
          accountsDef = createDeferred();
          await act(async () => {
            (getReactProps(retryAccBtn)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(4);
            accountsDef.resolve({
              accounts: [
                {
                  id: "acc-1",
                  targetId: "claude-code-cli",
                  label: "Recovered Official Account",
                  enabled: true,
                  rank: 1,
                  lastAuthState: "logged-in",
                  quota: null,
                } as HarnessAccountSummary,
              ],
            });
            await flushMicrotasks(10);
          });
          assert.ok(accountsAttempt > accBeforeRetry, "retry must re-invoke harnessAccounts.list");
          assert.match(container.textContent, /Recovered Official Account/, "retry must restore official account display");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("P1-1: market keep-alive skips discard modal and keeps subsequent leave guard", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container, document }) => {
        let marketOpened = 0;
        const adapters = [{ targetId: "codex-cli", displayName: "Codex", kind: "cli" }];
        const res: Record<string, unknown> = {
          "core.identities.catalog": { identities: [], harnesses: [], tools: [], gateways: [], issues: [] },
          "harnesses.list": { harnesses: [], adapters, issues: [] },
          "harnesses.discover": { adapters, discovered: [] },
          "harnessAccounts.list": { accounts: [] },
          "quota.list": { items: [] },
        };
        const bridge: UiBridge = {
          platform: "darwin",
          invoke: async <T,>(m: string) => (res[m] ?? {}) as T,
          onEvent: () => () => {},
          getPreferences: async () => DEFAULT_UI_PREFERENCES,
          setPreferences: async () => DEFAULT_UI_PREFERENCES,
          onPreferencesChange: () => () => {},
        };
        const root = createRoot(container as unknown as Element);
        const click = async (action: string) => {
          const btn = container.findAll((el) => el.getAttribute("data-action") === action)[0];
          assert.ok(btn);
          await act(async () => { (getReactProps(btn)?.onClick as (() => void) | undefined)?.(); await flushMicrotasks(6); });
        };
        try {
          await act(async () => {
            root.render(<UiBridgeProvider bridge={bridge} scrollbars="native"><PaperToastProvider><IdentityWorkbench surface="embedded" active onOpenMarket={() => { marketOpened += 1; }} /></PaperToastProvider></UiBridgeProvider>);
            await flushMicrotasks(10);
          });
          await click("register-harness");
          const labelInput = container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("id") ?? "").endsWith("-label"))[0];
          const entryInput = container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("placeholder") ?? "").includes("codex"))[0];
          await act(async () => {
            (getReactProps(labelInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({ target: { value: "UX Draft Codex" } });
            (getReactProps(entryInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({ target: { value: "/tmp/ux-draft-codex" } });
            await flushMicrotasks(6);
          });
          const openDialogs = () => document.body.findAll((el) => el.getAttribute("role") === "alertdialog" && el.getAttribute("aria-modal") === "true");
          await click("open-identity-market");
          assert.equal(marketOpened, 1);
          assert.equal(openDialogs().length, 0);
          assert.equal(labelInput.value, "UX Draft Codex");
          assert.equal(entryInput.value, "/tmp/ux-draft-codex");
          await click("open-capability-matrix");
          const dialog = openDialogs()[0];
          assert.ok(dialog && !/切换节点/.test(dialog.textContent) && /离开后将丢失这些改动/.test(dialog.textContent));
          const confirmBtn = dialog.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes("放弃并离开"))[0];
          assert.ok(confirmBtn);
          await act(async () => { (getReactProps(confirmBtn)?.onClick as (() => void) | undefined)?.(); await flushMicrotasks(6); });
          assert.equal(openDialogs().length, 0);
          await click("close-capability-matrix");
          assert.equal(container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("id") ?? "").endsWith("-label")).length, 0);
          await click("register-harness");
          const freshLabel = container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("id") ?? "").endsWith("-label"))[0];
          const freshEntry = container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("placeholder") ?? "").includes("codex"))[0];
          assert.equal(freshLabel?.value, "Codex");
          assert.equal(freshEntry?.value, "");
          const cancelBtn = container.findAll((el) => el.tagName === "BUTTON" && el.textContent.trim() === "取消")[0];
          assert.ok(cancelBtn);
          await act(async () => { (getReactProps(cancelBtn)?.onClick as (() => void) | undefined)?.(); await flushMicrotasks(6); });
          assert.equal(openDialogs().length, 0);
          assert.equal(container.findAll((el) => el.tagName === "INPUT" && String(el.getAttribute("id") ?? "").endsWith("-label")).length, 0);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally { i18n.set(prevLocale); }
  });
});
