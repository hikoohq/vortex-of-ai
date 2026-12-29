import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  FakeElement as SharedFakeElement,
  getReactProps,
  withFakeDom,
} from "@hikoo-core/ai-weaver-ui/testing/dom";
import { useAccountPoolExpiryClock } from "./identity-workbench/account-pool-view.js";
import { deepEqualSlice } from "./page-draft-state.js";
import { PaperTabs } from "./paper-tabs.js";
import { useSurfaceScopeActive } from "./surface-scope.js";
import { WorkbenchList } from "./workbench-list.js";

type FakeElement = Omit<SharedFakeElement, "querySelectorAll"> & {
  properties: Map<string, string>;
  querySelectorAll(selector: string): FakeElement[];
};

function patchRedrawEl(el: SharedFakeElement): FakeElement {
  const rec = el as FakeElement;
  rec.offsetHeight = 120;
  rec.properties = new Map<string, string>();
  const origSet = rec.style.setProperty.bind(rec.style);
  rec.style.setProperty = (name: string, value: string) => {
    rec.properties.set(name, value);
    origSet(name, value);
  };
  /** Lookups for measuring; nothing here has a size to animate. */
  rec.querySelector = () => null;
  return rec;
}

async function withHost(run: (host: FakeElement, render: (node: React.ReactNode) => Promise<void>) => Promise<void>) {
  await withFakeDom(async ({ doc, container }) => {
    const origCreate = doc.createElement.bind(doc);
    const origCreateNS = doc.createElementNS.bind(doc);
    doc.createElement = (tag: string) => patchRedrawEl(origCreate(tag));
    doc.createElementNS = (ns: string, tag: string) => patchRedrawEl(origCreateNS(ns, tag));
    patchRedrawEl(doc.documentElement);
    patchRedrawEl(doc.body);
    const host = patchRedrawEl(container);
    const root = createRoot(host as unknown as Element);
    try {
      await run(host, (node) => act(async () => { root.render(node); }));
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
}

function reactProps(el: FakeElement): Record<string, (event: unknown) => void> {
  return getReactProps(el) as Record<string, (event: unknown) => void>;
}

interface Item { id: string; title: string; version: number }

describe("WorkbenchList redraws", () => {
  it("draws only the cards whose content changed, and opens the newest item", async () => {
    const drawn: string[] = [];
    function Badge({ id }: { id: string }) {
      drawn.push(id);
      return <i>{id}</i>;
    }
    const opened: number[] = [];
    const list = (items: Item[], selectedKey: string | null = null) => (
      <WorkbenchList
        mode="split"
        items={items}
        getKey={(item) => item.id}
        card={(item) => ({ title: item.title, leading: <Badge id={item.id} />, metrics: [{ label: "n", value: item.title.length }] })}
        selectedKey={selectedKey}
        onOpen={(item) => opened.push(item.version)}
      />
    );
    const items = (version: number, second = "two"): Item[] => [
      { id: "a", title: "one", version },
      { id: "b", title: second, version },
      { id: "c", title: "three", version },
    ];
    await withHost(async (host, render) => {
      const drawnBy = async (node: React.ReactNode) => {
        drawn.length = 0;
        await render(node);
        return [...new Set(drawn)].sort().join("");
      };
      assert.equal(await drawnBy(list(items(1))), "abc");
      assert.equal(await drawnBy(list(items(2))), "", "same content from new objects and closures");
      assert.equal(await drawnBy(list(items(3, "changed"))), "b");
      assert.equal(await drawnBy(list(items(3, "changed"), "c")), "c", "only the selected card");
      reactProps(host.querySelectorAll(".paper-card-hit")[0]).onClick({ preventDefault() {}, stopPropagation() {}, currentTarget: null, target: null });
      assert.deepEqual(opened, [3], "a card that was not redrawn still opens its current item");
    });
  });

  it("builds cards again only for new items or a new builder", async () => {
    let built = 0;
    const card = (key: string) => { built += 1; return { title: key }; };
    const items = ["a", "b"];
    const list = (keys: string[], builder: typeof card, selectedKey: string) => (
      <WorkbenchList mode="split" items={keys} getKey={(key) => key} card={builder} selectedKey={selectedKey} />
    );
    await withHost(async (_host, render) => {
      const builtBy = async (node: React.ReactNode) => {
        built = 0;
        await render(node);
        return built;
      };
      assert.equal(await builtBy(list(items, card, "a")), 2);
      assert.equal(await builtBy(list(items, card, "b")), 0);
      assert.equal(await builtBy(list([...items, "c"], card, "b")), 3);
      assert.equal(await builtBy(list(items, (key) => card(key), "b")), 2);
    });
  });

  it("gives skipped cells the height of the drawn ones, in long lists only", async () => {
    const list = (count: number) => (
      <WorkbenchList mode="split" items={Array.from({ length: count }, (_, i) => `k${i}`)} getKey={(key) => key} card={(key) => ({ title: key })} />
    );
    await withHost(async (host, render) => {
      await render(list(24));
      const grid = host.querySelectorAll(".paper-cardlist")[0];
      assert.equal(grid.properties.get("--paper-cell-height"), undefined);
      await render(list(25));
      assert.equal(grid.properties.get("--paper-cell-height"), "120px");
    });
  });

  it("compares rendered elements by what they draw", () => {
    const One = () => null;
    const Two = () => null;
    assert.equal(deepEqualSlice(<b key="k">{["x"]}</b>, <b key="k">{["x"]}</b>), true);
    assert.equal(deepEqualSlice(<One key="k" />, <One key="l" />), false);
    assert.equal(deepEqualSlice(<One />, <Two />), false);
    assert.equal(deepEqualSlice(<b>x</b>, <b>y</b>), false);
    assert.equal(deepEqualSlice(<b />, { type: "b", key: null, props: {} }), false);
    assert.equal(deepEqualSlice(<b onClick={() => {}} />, <b onClick={() => {}} />), false);
  });
});

describe("PaperTabs redraws", () => {
  it("leaves hidden panels alone until they are shown, and tells a tab when it is left", async () => {
    const log: string[] = [];
    function Page({ id, value }: { id: string; value: number }) {
      const active = useSurfaceScopeActive();
      log.push(`${id}${value}${active ? "" : " hidden"}`);
      return <p>{value}</p>;
    }
    const tabs = (activeId: string, value: number) => (
      <PaperTabs
        surface="embedded"
        animated={false}
        activeId={activeId}
        onChange={() => {}}
        tabs={["a", "b"].map((id) => ({ id, label: id, content: <Page id={id} value={value} /> }))}
      />
    );
    await withHost(async (_host, render) => {
      const drawnBy = async (node: React.ReactNode) => {
        log.length = 0;
        await render(node);
        return [...new Set(log)];
      };
      assert.deepEqual(await drawnBy(tabs("a", 1)), ["a1", "b1 hidden"], "every panel is mounted");
      assert.deepEqual(await drawnBy(tabs("a", 2)), ["a2"], "a hidden panel keeps its drawing");
      assert.deepEqual(await drawnBy(tabs("b", 3)), ["a3 hidden", "b3"], "one catches up, the other gets the render that leaves it");
      assert.deepEqual(await drawnBy(tabs("b", 4)), ["b4"]);
    });
  });
});

describe("Account pool clock", () => {
  it("keeps its time between renders, and moves it once an expiry has passed", async () => {
    const start = Date.parse("2026-01-01T00:00:00Z");
    const accountsUntil = (...seconds: number[]) => seconds.map((s) => ({
      quota: { scope: "account" as const, scopeId: "a", state: "ok" as const, source: "adapter-query" as const, checkedAt: new Date(start).toISOString(), resetsAt: new Date(start + s * 1000).toISOString() },
    }));
    const realNow = Date.now;
    let shown = 0;
    function Clock({ accounts }: { accounts: ReturnType<typeof accountsUntil> }) {
      shown = (useAccountPoolExpiryClock(accounts) - start) / 1000;
      return null;
    }
    try {
      await withHost(async (_host, render) => {
        const at = async (seconds: number, accounts: ReturnType<typeof accountsUntil>) => {
          Date.now = () => start + seconds * 1000;
          await render(<Clock accounts={accounts} />);
          return shown;
        };
        assert.equal(await at(0, accountsUntil(5)), 0);
        assert.equal(await at(4, accountsUntil(5)), 0, "nothing expired yet, not even with new accounts");
        assert.equal(await at(5, accountsUntil(5)), 5);
        assert.equal(await at(9, accountsUntil(8, 500)), 9, "an account that arrives already expired counts as expired");
        assert.equal(await at(38, accountsUntil(500)), 9);
        assert.equal(await at(39, accountsUntil(500)), 39, "quotas of other kinds are never more than 30 s behind");
      });
    } finally {
      Date.now = realNow;
    }
  });
});
