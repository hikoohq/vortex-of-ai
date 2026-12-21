import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { tr } from "../i18n.js";
import { AdvancedSection } from "./advanced-section.js";
import { dialogStack } from "./dialog-stack.js";
import { HelpTip } from "./help-tip.js";
import { focusFormField, SearchInput } from "./inputs.js";

test("empty HelpTip content leaves no trigger", () => {
  for (const content of [undefined, null, false, ""]) {
    assert.equal(renderToStaticMarkup(<HelpTip content={content} />), "");
  }
});

test("AdvancedSection renders collapsed with either defaults or three chips and overflow", () => {
  const defaults = renderToStaticMarkup(<AdvancedSection><input id="advanced-field" /></AdvancedSection>);
  assert.match(defaults, /aria-expanded="false"/);
  assert.ok(defaults.includes('id="advanced-field"'));
  assert.ok(defaults.includes(tr("shared.advanced.allDefault", "全部默认")));
  const summaryItems = ["轮转", "巡检", "替补", "标签"].map((label) => ({ key: label, label }));
  const summary = renderToStaticMarkup(<AdvancedSection summaryItems={summaryItems}>Fields</AdvancedSection>);
  for (const { label } of summaryItems.slice(0, 3)) assert.ok(summary.includes(`>${label}<`));
  assert.ok(summary.includes(">+1<"));
  assert.ok(!summary.includes(">标签<"));
});

async function checkInteractions() {
  function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.documentElement.dataset.spReducedMotion = "true";
  const mount = document.body.appendChild(document.createElement("main"));
  const root = createRoot(mount);
  let labelClicks = 0;
  let lowerPriorityEscapes = 0;
  let searchValue = "model";
  const stopIntercepting = dialogStack.registerEscapeInterceptor(() => mount, () => {
    lowerPriorityEscapes += 1;
    return true;
  });
  const render = (hasError: boolean) => act(async () => {
    root.render(createElement("div", null,
      createElement("input", { id: "choice", type: "checkbox" }),
      createElement("label", { htmlFor: "choice", onClick: () => { labelClicks += 1; } },
        createElement(HelpTip, { content: "Field help", ariaLabel: "More information" })),
      createElement(SearchInput, {
        value: searchValue, label: "Filter models", onChange: (value: string) => { searchValue = value; },
      }),
      createElement(AdvancedSection, {
        id: "advanced", hasError, children: createElement("div", { id: "advanced-field-group" },
          createElement(HelpTip, { content: "Field help", ariaLabel: "Advanced field help" }),
          createElement("input", { id: "advanced-field" }),
        ),
      }),
    ));
  });
  try {
    await render(false);
    const search = mount.querySelector<HTMLInputElement>('input[type="search"]');
    const clearSearch = mount.querySelector<HTMLButtonElement>(".sp-search-clear");
    check(search?.labels?.[0]?.textContent === "Filter models", "search input lost its associated label");
    check(clearSearch && !clearSearch.closest("label"), "clear action is nested in the search label");
    await act(async () => { clearSearch.click(); });
    check(searchValue === "", "clear action did not send an empty search value");

    const tip = mount.querySelector<HTMLButtonElement>('button[aria-label="More information"]');
    const choice = mount.querySelector<HTMLInputElement>("#choice");
    const field = mount.querySelector<HTMLInputElement>("#advanced-field");
    const toggle = mount.querySelector<HTMLButtonElement>("#advanced > button");
    check(tip && choice && field && toggle, "fixture controls did not render");
    await act(async () => { tip.click(); });
    const popup = document.getElementById(tip.getAttribute("aria-controls") ?? "");
    check(popup?.getAttribute("role") === "region", "click did not pin the tip");
    check(!choice.checked && labelClicks === 0, "tip click activated the parent label");
    popup.tabIndex = -1;
    popup.focus();
    await act(async () => {
      popup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    check(tip.getAttribute("aria-expanded") === "false", "Escape did not close the tip");
    check(lowerPriorityEscapes === 0, "Escape reached the underlying layer");
    check(document.activeElement === tip, "Escape did not return focus to the trigger");

    field.value = "keep my draft";
    await render(true);
    check(toggle.getAttribute("aria-expanded") === "true", "validation did not expand the section");
    await act(async () => { toggle.click(); });
    check(toggle.getAttribute("aria-expanded") === "false", "the section did not collapse");
    check(mount.querySelector("#advanced-field") === field && field.value === "keep my draft", "collapse remounted the field");
    await act(async () => { check(focusFormField("advanced-field-group"), "focusFormField did not find the field group"); });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    check(toggle.getAttribute("aria-expanded") === "true", "focusFormField did not reopen the section");
    check(document.activeElement === field, "focusFormField did not focus the reopened input ahead of its help button");
  } finally {
    stopIntercepting();
    await act(async () => { root.unmount(); });
  }
}

const chromium = process.env.HIKOO_TEST_CHROMIUM ?? [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find(existsSync);

test("search labeling, HelpTip Escape and validation focus behavior in Chromium", { skip: !chromium }, async () => {
  assert.ok(chromium);
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
      contents: `
        import { act, createElement } from "react";
        import { createRoot } from "react-dom/client";
        import { AdvancedSection } from "./advanced-section.js";
        import { dialogStack } from "./dialog-stack.js";
        import { HelpTip } from "./help-tip.js";
        import { focusFormField, SearchInput } from "./inputs.js";
        globalThis.declutterChecks = (${checkInteractions.toString()})();
      `,
    },
    bundle: true, write: false, define: { "process.env.NODE_ENV": '"development"' },
  });
  const profile = await mkdtemp(join(tmpdir(), "hikoo-declutter-"));
  const browser = spawn(chromium, [
    "--headless", "--disable-gpu", "--disable-background-networking", "--disable-crash-reporter", "--no-first-run",
    "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    ...(process.env.HIKOO_TEST_CHROMIUM_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve) => { browser.once("close", () => resolve()); });
  const [, , , commands, responses] = browser.stdio;
  const timeout = setTimeout(() => {
    responses?.destroy(new Error("Chromium interaction checks exceeded 15 seconds"));
  }, 15_000);
  try {
    assert.ok(commands instanceof Writable && responses instanceof Readable);
    const writer = commands;
    const reader = responses;
    browser.once("error", (error) => { responses.destroy(error); });
    responses.setEncoding("utf8");
    type Reply = { id?: number; result: unknown; error?: { message: string } };
    async function* readReplies() {
      let buffer = "";
      for await (const chunk of reader) {
        const frames = (buffer + chunk).split("\0");
        buffer = frames.pop() ?? "";
        for (const frame of frames) yield JSON.parse(frame) as Reply;
      }
    }
    const replies = readReplies();
    let id = 0;
    async function request<Result>(method: string, params: object, sessionId?: string) {
      const requestId = ++id;
      writer.write(JSON.stringify({ id: requestId, method, params, sessionId }) + "\0");
      for (;;) {
        const reply = await replies.next();
        assert.ok(!reply.done, `Chromium exited while running ${method}`);
        if (reply.value.id !== requestId) continue;
        assert.equal(reply.value.error, undefined, reply.value.error?.message);
        return reply.value.result as Result;
      }
    }
    const { targetId } = await request<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await request<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const result = await request<{ exceptionDetails?: { exception?: { description: string }; text: string } }>(
      "Runtime.evaluate", { expression: `${outputFiles[0].text}\nglobalThis.declutterChecks`, awaitPromise: true }, sessionId,
    );
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description ?? result.exceptionDetails?.text);
  } finally {
    clearTimeout(timeout);
    browser.kill("SIGKILL");
    commands?.destroy();
    responses?.destroy();
    await closed;
    await rm(profile, { recursive: true, force: true });
  }
});
