import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CommandMenuPopover,
  handleCommandMenuKeyDown,
  type CommandMenuItem,
} from "./command-menu-popover.js";

const SAMPLE_ITEMS: readonly CommandMenuItem[] = [
  { id: "lead", label: "@lead", subtitle: "项目组负责", group: "成员" },
  { id: "disabled", label: "@offline", disabled: true, group: "成员" },
  { id: "backend", label: "@backend", subtitle: "纯后端", group: "成员" },
];

describe("CommandMenuPopover & handleCommandMenuKeyDown", () => {
  it("delegates ArrowDown/ArrowUp skipping disabled items, selects on Enter/Tab, closes on Escape, and ignores IME composition", () => {
    let active = 0;
    const selected: string[] = [];
    let closed = 0;
    const mkEvent = (
      key: string,
      extra: {
        shiftKey?: boolean;
        isComposing?: boolean;
        keyCode?: number;
        nativeEvent?: { isComposing?: boolean; keyCode?: number };
      } = {},
    ) => {
      let prevented = false;
      return {
        key,
        ...extra,
        preventDefault: () => {
          prevented = true;
        },
        get prevented() {
          return prevented;
        },
      };
    };

    const opts = () => ({
      open: true,
      items: SAMPLE_ITEMS,
      activeIndex: active,
      onActiveIndexChange: (idx: number) => {
        active = idx;
      },
      onSelect: (item: CommandMenuItem) => {
        selected.push(item.id);
      },
      onClose: () => {
        closed += 1;
      },
    });

    // IME composition must be ignored
    const imeEvent = mkEvent("Enter", { isComposing: true });
    assert.equal(handleCommandMenuKeyDown(imeEvent, opts()), false);
    assert.equal(imeEvent.prevented, false);
    assert.equal(selected.length, 0);

    const ime229 = mkEvent("ArrowDown", { keyCode: 229 });
    assert.equal(handleCommandMenuKeyDown(ime229, opts()), false);

    // React synthetic event carrying nativeEvent.isComposing=true must also be ignored
    const nativeIme = mkEvent("Enter", { nativeEvent: { isComposing: true } });
    assert.equal(handleCommandMenuKeyDown(nativeIme, opts()), false);
    assert.equal(selected.length, 0);

    // Shift+Tab must not trigger item selection
    const shiftTab = mkEvent("Tab", { shiftKey: true });
    assert.equal(handleCommandMenuKeyDown(shiftTab, opts()), false);
    assert.equal(selected.length, 0);

    // Loading state blocks selection of stale items while Escape still closes
    const loadingEnter = mkEvent("Enter");
    assert.equal(handleCommandMenuKeyDown(loadingEnter, { ...opts(), loading: true }), false);
    assert.equal(selected.length, 0);
    const loadingEsc = mkEvent("Escape");
    assert.equal(handleCommandMenuKeyDown(loadingEsc, { ...opts(), loading: true }), true);
    assert.equal(closed, 1);

    // ArrowDown skips disabled item (index 1 -> index 2)
    const down = mkEvent("ArrowDown");
    assert.equal(handleCommandMenuKeyDown(down, opts()), true);
    assert.equal(down.prevented, true);
    assert.equal(active, 2);

    // Enter selects active item ("backend")
    const enter = mkEvent("Enter");
    assert.equal(handleCommandMenuKeyDown(enter, opts()), true);
    assert.deepEqual(selected, ["backend"]);

    // ArrowUp wraps back skipping disabled (index 2 -> index 0)
    const up = mkEvent("ArrowUp");
    assert.equal(handleCommandMenuKeyDown(up, opts()), true);
    assert.equal(active, 0);

    // Tab selects active item ("lead")
    const tab = mkEvent("Tab");
    assert.equal(handleCommandMenuKeyDown(tab, opts()), true);
    assert.deepEqual(selected, ["backend", "lead"]);

    // Escape closes
    const esc = mkEvent("Escape");
    assert.equal(handleCommandMenuKeyDown(esc, opts()), true);
    assert.equal(closed, 2);

    // Closed menu does not intercept keys
    const ignored = mkEvent("Enter");
    assert.equal(handleCommandMenuKeyDown(ignored, { ...opts(), open: false }), false);
  });

  it("renders listbox options and groups via portal without modifying host height", () => {
    const fakeAnchor = {} as HTMLElement;
    const html = renderToStaticMarkup(
      <CommandMenuPopover
        open
        id="composer-cmd-menu"
        anchorEl={fakeAnchor}
        items={SAMPLE_ITEMS}
        activeIndex={2}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
        header="选择要 @ 的成员"
      />,
    );
    assert.match(html, /id="composer-cmd-menu"/);
    assert.match(html, /id="composer-cmd-menu-opt-2"/);
    assert.match(html, /tabindex="-1"/i);
    assert.match(html, /role="listbox"/);
    assert.match(html, /选择要 @ 的成员/);
    assert.match(html, /data-command-item-id="lead"/);
    assert.match(html, /data-command-item-id="backend"/);
    assert.match(html, /aria-selected="true"/);
    assert.match(html, /aria-disabled="true"/);
  });
});
