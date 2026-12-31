import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { UiBridge, UiPreferences } from "@hikoo-core/ai-law-contracts";
import {
  FakeElement,
  FakeNode,
  withFakeDom as withSharedFakeDom,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import { i18n, tr } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import {
  buildIdentityReferenceNavigatePayload,
  IdentityReferencesSection,
  type IdentityReferenceItem,
} from "./identity-workbench/IdentityReferencesSection.js";
import {
  classifyIdentityReferencesOutcome,
  resolveRemoveIdentityDeleteGate,
} from "./identity-workbench/IdentityWorkbenchDrawers.js";

function patchBubblingEl(el: FakeElement): FakeElement {
  el.dispatchEvent = <E extends { type: string }>(event: E): boolean => {
    const ev = {
      target: el,
      currentTarget: el,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...event,
    };
    let cur: FakeNode | null = el;
    while (cur) {
      const set = cur.listeners.get(ev.type);
      if (set) for (const fn of [...set]) fn(ev);
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  };
  return el;
}

async function withFakeDom(run: (ctx: { container: FakeElement }) => Promise<void>) {
  await withSharedFakeDom(async ({ doc, container }) => {
    const origCreate = doc.createElement.bind(doc);
    const origCreateNS = doc.createElementNS.bind(doc);
    doc.createElement = (tag: string) => patchBubblingEl(origCreate(tag));
    doc.createElementNS = (ns: string, tag: string) => patchBubblingEl(origCreateNS(ns, tag));
    patchBubblingEl(doc.documentElement);
    patchBubblingEl(doc.body);
    patchBubblingEl(container);
    await run({ container });
  });
}

function makeBridge(handler: (method: string, params?: Record<string, unknown>) => Promise<unknown>): UiBridge {
  const prefs: UiPreferences = {
    locale: "zh-CN",
    theme: "day",
    density: "compact",
    motion: "system",
  };
  return {
    invoke: <T = unknown>(method: string, params?: Record<string, unknown>) => handler(method, params) as Promise<T>,
    onEvent: () => () => {},
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => {},
  };
}

describe("IdentityReferencesSection", () => {
  it("builds shell.navigate payloads with returnPageId for template, secretary, and group targets", () => {
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "template", targetId: "tpl-flagship", name: "旗舰组", match: "primary" }),
      { pageId: "written-templates", section: "templates", tab: "mine", itemId: "tpl-flagship", returnPageId: "plugin-hikoo-path-of-ai" },
    );
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "secretary", targetId: "sec-neko", name: "实习秘书猫猫", match: "primary" }),
      { pageId: "written-secretary", section: "secretary", tab: "mine", secretaryId: "sec-neko", returnPageId: "plugin-hikoo-path-of-ai" },
    );
    assert.deepEqual(
      buildIdentityReferenceNavigatePayload({ kind: "group", targetId: "ws-todo-o", name: "书签重排组", match: "fallback" }),
      { pageId: "written-groups", section: "groups", workspaceId: "ws-todo-o", returnPageId: "plugin-hikoo-path-of-ai" },
    );
  });

  it("stays silent when standalone host rejects and never flashes empty state while loading or at 0 references", async () => {
    await withFakeDom(async ({ container }) => {
      const calls: string[] = [];
      let rejectStandalone = true;
      let resolveRefs: ((value: unknown) => void) | null = null;
      const bridge = makeBridge((method) => {
        calls.push(method);
        if (method === "shell.identityReferences") {
          if (rejectStandalone) return Promise.reject(new Error("NOT_SUPPORTED"));
          return new Promise((resolve) => { resolveRefs = resolve; });
        }
        return Promise.resolve(true);
      });
      const root = createRoot(container as unknown as Element);
      try {
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityReferencesSection key="standalone" identityId="neko" surface="standalone" active />
            </UiBridgeProvider>,
          );
        });
        assert.deepEqual(calls, ["shell.identityReferences"]);
        assert.equal(container.textContent, "");

        calls.length = 0;
        rejectStandalone = false;
        await act(async () => {
          root.render(
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <IdentityReferencesSection key="embedded" identityId="neko" surface="embedded" active />
            </UiBridgeProvider>,
          );
        });
        assert.deepEqual(calls, ["shell.identityReferences"]);
        // Loading must never flash an empty state.
        assert.equal(container.textContent, "");

        await act(async () => {
          resolveRefs?.({ available: true, items: [] });
          await Promise.resolve();
        });
        // 0 references stays quiet and takes 0 vertical clutter.
        assert.equal(container.textContent, "");
      } finally {
        await act(async () => { root.unmount(); });
      }
    });
  });

  it("renders readable reference pills without raw IDs and navigates on click", async () => {
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const navCalls: Array<Record<string, unknown>> = [];
        const items: IdentityReferenceItem[] = [
          { kind: "template", targetId: "tpl-secret-raw-id", name: "旗舰研发模板", match: "primary" },
          { kind: "secretary", targetId: "sec-secret-raw-id", name: "实习秘书猫猫", match: "fallback" },
          { kind: "group", targetId: "ws-secret-raw-id", name: "书签与跳转专项组", match: "both" },
        ];
        const bridge = makeBridge(async (method, params) => {
          if (method === "shell.identityReferences") return { available: true, items };
          if (method === "shell.navigate") {
            navCalls.push(params ?? {});
            return true;
          }
          return null;
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityReferencesSection identityId="neko" surface="embedded" active />
              </UiBridgeProvider>,
            );
            await Promise.resolve();
          });
          const text = container.textContent;
          assert.ok(text.includes("关联使用"));
          assert.ok(text.includes("旗舰研发模板"));
          assert.ok(text.includes("实习秘书猫猫"));
          assert.ok(text.includes("替补"));
          assert.ok(text.includes("书签与跳转专项组"));
          assert.ok(text.includes("主/替补"));
          assert.equal(text.includes("tpl-secret-raw-id"), false);
          assert.equal(text.includes("sec-secret-raw-id"), false);
          assert.equal(text.includes("ws-secret-raw-id"), false);

          const buttons = container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-ref-target") !== null);
          assert.equal(buttons.length, 3);
          for (const btn of buttons) {
            const propsKey = Object.keys(btn).find((k) => k.startsWith("__reactProps$"));
            const onClick = propsKey
              ? ((btn as unknown as Record<string, Record<string, unknown>>)[propsKey]?.onClick as
                  | ((event: { preventDefault: () => void; stopPropagation: () => void }) => void)
                  | undefined)
              : undefined;
            assert.ok(onClick, "expected React onClick handler on reference button");
            await act(async () => {
              onClick({ preventDefault: () => {}, stopPropagation: () => {} });
              await Promise.resolve();
            });
          }
          assert.deepEqual(navCalls, [
            { pageId: "written-templates", section: "templates", tab: "mine", itemId: "tpl-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
            { pageId: "written-secretary", section: "secretary", tab: "mine", secretaryId: "sec-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
            { pageId: "written-groups", section: "groups", workspaceId: "ws-secret-raw-id", returnPageId: "plugin-hikoo-path-of-ai" },
          ]);

          // Standalone surface renders read-only spans without navigation buttons or jump arrows (P1-4).
          await act(async () => {
            root.render(
              <UiBridgeProvider bridge={bridge} scrollbars="native">
                <IdentityReferencesSection identityId="neko" surface="standalone" active />
              </UiBridgeProvider>,
            );
            await Promise.resolve();
          });
          assert.equal(container.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-ref-target") !== null).length, 0);
          assert.equal(container.findAll((el) => el.tagName === "SPAN" && el.getAttribute("data-ref-target") !== null).length, 3);
          assert.equal(container.textContent.includes("↗"), false);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("governs standalone informed delete unlock while preserving embedded & real-error blocks", () => {
    assert.deepEqual(classifyIdentityReferencesOutcome({ available: true, items: [] }), { status: "ok", items: [] });
    assert.deepEqual(classifyIdentityReferencesOutcome({ available: false, items: [] }), { status: "unavailable" });
    assert.deepEqual(classifyIdentityReferencesOutcome(undefined), { status: "failed" });

    // Standalone + missing provider: blocked until user explicitly acknowledges, then unlocked.
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "standalone",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: false,
      }),
      { blocked: true, canAcknowledgeUnavailable: true },
    );
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "standalone",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: true,
      }),
      { blocked: false, canAcknowledgeUnavailable: true },
    );

    // Embedded + missing provider: keeps existing main-app protection (no bypass).
    assert.deepEqual(
      resolveRemoveIdentityDeleteGate({
        hasIdentityId: true,
        surface: "embedded",
        refsStatus: "unavailable",
        refsMatched: true,
        acknowledgedUnavailable: true,
      }),
      { blocked: true, canAcknowledgeUnavailable: false },
    );

    // Real lookup error stays blocked in both standalone and embedded surfaces.
    for (const surface of ["standalone", "embedded"] as const) {
      assert.deepEqual(
        resolveRemoveIdentityDeleteGate({
          hasIdentityId: true,
          surface,
          refsStatus: "failed",
          refsMatched: true,
          acknowledgedUnavailable: true,
        }),
        { blocked: true, canAcknowledgeUnavailable: false },
      );
    }

    const prevLocale = i18n.get();
    try {
      i18n.set("en");
      assert.equal(tr("shared.identity.refs.labelSep", "："), ": ");
      assert.equal(
        tr("shared.identity.removeActiveRefsTitle", "", { count: 1 }),
        "Referenced by 1 active item — deleting will immediately break this binding",
      );
      assert.equal(
        tr("shared.identity.removeActiveRefsTitle", "", { count: 2 }),
        "Referenced by 2 active items — deleting will immediately break these bindings",
      );
    } finally {
      i18n.set(prevLocale);
    }
  });
});
