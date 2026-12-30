import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_UI_PREFERENCES, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { FakeElement, FakeNode, getReactProps, withFakeDom } from "@hikoo-core/ai-weaver-ui/testing/dom";
import { i18n } from "../i18n.js";
import { UiBridgeProvider } from "./bridge.js";
import { DirectoryPickerField } from "./inputs.js";

function reactProps(el: FakeElement): Record<string, unknown> {
  return getReactProps(el) ?? {};
}

function dispatchKeyDownBubble(
  el: FakeElement,
  opts: { key: string; keyCode?: number; isComposing?: boolean; shiftKey?: boolean },
): { prevented: boolean } {
  let prevented = false;
  let cur: FakeNode | null = el;
  const ev = {
    key: opts.key,
    keyCode: opts.keyCode ?? (opts.key === "Enter" ? 13 : 0),
    shiftKey: Boolean(opts.shiftKey),
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    nativeEvent: { isComposing: Boolean(opts.isComposing) },
    target: el,
    currentTarget: el,
    preventDefault() { prevented = true; },
    stopPropagation() {},
  };
  while (cur instanceof FakeElement) {
    const props = reactProps(cur);
    if (typeof props.onKeyDown === "function") {
      ev.currentTarget = cur;
      (props.onKeyDown as (e: unknown) => void)(ev);
    }
    cur = cur.parentNode;
  }
  return { prevented };
}

describe("W3-25 DirectoryPickerField onEnter & W3-20 ConfirmDialog CSS guards", () => {
  it("W3-25: invokes onEnter only on input non-composing Enter, expands ~ to real homeDir, and leaves Choose button Enter untouched", async () => {
    const realTempHome = mkdtempSync(join(tmpdir(), "hikoo-w3-25-home-"));
    const realParentDir = mkdtempSync(join(tmpdir(), "hikoo-w3-25-parent-"));
    try {
      await withFakeDom(async ({ container }) => {
        const entered: string[] = [];
        const picked: string[] = [];
        const bridge: UiBridge = {
          platform: "darwin",
          homeDir: realTempHome,
          nodeId: "local",
          invoke: async <T,>() => ({}) as T,
          onEvent: () => () => {},
          getPreferences: async () => DEFAULT_UI_PREFERENCES,
          setPreferences: async (patch) => ({ ...DEFAULT_UI_PREFERENCES, ...patch }),
          onPreferencesChange: () => () => {},
          chooseDirectory: async () => `${realParentDir}/child`,
        };

        function Harness() {
          const [val, setVal] = useState(realParentDir);
          return (
            <UiBridgeProvider bridge={bridge} scrollbars="native">
              <DirectoryPickerField
                id="w3-25-picker"
                value={val}
                chooseLabel="选择目录…"
                onChange={setVal}
                onEnter={(next) => entered.push(next)}
                onPick={(chosen) => picked.push(chosen)}
              />
            </UiBridgeProvider>
          );
        }

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(<Harness />);
            await Promise.resolve();
          });

          const input = container.findAll((el) => el.tagName === "INPUT")[0]!;
          const chooseBtn = container.findAll((el) => el.tagName === "BUTTON")[0]!;
          assert.ok(input && chooseBtn);

          // 1) Pressing Enter on "选择目录…" button must NOT trigger onEnter or preventDefault
          const btnKey = dispatchKeyDownBubble(chooseBtn, { key: "Enter" });
          assert.equal(btnKey.prevented, false);
          assert.deepEqual(entered, []);

          // 2) Pressing Enter on input during IME composition (isComposing / keyCode 229) must NOT trigger onEnter
          const ime1 = dispatchKeyDownBubble(input, { key: "Enter", isComposing: true });
          const ime2 = dispatchKeyDownBubble(input, { key: "Enter", keyCode: 229 });
          assert.equal(ime1.prevented, false);
          assert.equal(ime2.prevented, false);
          assert.deepEqual(entered, []);

          // 3) Shift+Enter on input must NOT trigger onEnter
          const shiftEnter = dispatchKeyDownBubble(input, { key: "Enter", shiftKey: true });
          assert.equal(shiftEnter.prevented, false);
          assert.deepEqual(entered, []);

          // 4) Plain Enter on input triggers onEnter with real parent path
          const plainEnter = dispatchKeyDownBubble(input, { key: "Enter" });
          assert.equal(plainEnter.prevented, true);
          assert.deepEqual(entered, [realParentDir]);

          // 5) Typing "~" and pressing Enter expands to realTempHome before passing to onEnter
          await act(async () => {
            input.value = "~";
            (reactProps(input).onChange as (e: unknown) => void)({ target: input, currentTarget: input });
          });
          await act(async () => {
            dispatchKeyDownBubble(input, { key: "Enter" });
          });
          assert.deepEqual(entered, [realParentDir, realTempHome]);

          // 6) Clicking "选择目录…" button still picks directory normally
          await act(async () => {
            (reactProps(chooseBtn).onClick as () => void)();
            await Promise.resolve();
          });
          assert.deepEqual(picked, [`${realParentDir}/child`]);
        } finally {
          await act(async () => { root.unmount(); });
        }
      });
    } finally {
      rmSync(realTempHome, { recursive: true, force: true });
      rmSync(realParentDir, { recursive: true, force: true });
    }
  });

  it("W3-20: feedback.css & responsive.css enforce border-box, minmax(0,1fr), anywhere wrapping, and flex-wrap on ConfirmDialog", () => {
    const stylesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../styles");
    const feedback = readFileSync(join(stylesDir, "feedback.css"), "utf8");
    const responsive = readFileSync(join(stylesDir, "responsive.css"), "utf8");

    assert.match(feedback, /\.sp-confirm\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(feedback, /\.sp-confirm\s*\{[^}]*box-sizing:\s*border-box/);
    assert.match(feedback, /\.sp-confirm-title\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(feedback, /\.sp-confirm-text\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.match(feedback, /\.sp-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    assert.match(responsive, /\.sp-confirm-backdrop\s*\{[^}]*box-sizing:\s*border-box/);
    assert.match(responsive, /@media\s*\(max-width:\s*768px\)[\s\S]*\.sp-confirm-backdrop\s*\{[^}]*padding:\s*16px\s+8px/);
    assert.match(responsive, /@media\s*\(max-width:\s*768px\)[\s\S]*\.sp-confirm--modal\s*\{[^}]*box-sizing:\s*border-box/);
  });

  it("F21-05: DirectoryPickerField default choose button localizes in zh-CN and en when chooseLabel is omitted", () => {
    const prev = i18n.get();
    const bridge: UiBridge = {
      invoke: (async () => undefined) as UiBridge["invoke"],
      onEvent: () => () => {},
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async () => DEFAULT_UI_PREFERENCES,
      onPreferencesChange: () => () => {},
      chooseDirectory: async () => null,
    };
    const render = () => renderToStaticMarkup(
      <UiBridgeProvider bridge={bridge}>
        <DirectoryPickerField value="" onChange={() => {}} />
      </UiBridgeProvider>,
    );
    try {
      i18n.set("zh-CN");
      assert.match(render(), />选择目录</);
      i18n.set("en");
      const enHtml = render();
      assert.match(enHtml, />Choose folder</);
      assert.doesNotMatch(enHtml, /选择目录/);
    } finally {
      i18n.set(prev);
    }
  });
});
