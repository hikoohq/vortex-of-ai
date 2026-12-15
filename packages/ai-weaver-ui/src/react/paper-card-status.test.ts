import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PaperCard } from "./paper-card.js";

const stylesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../styles");

function findStatusTag(html: string): string {
  const match = html.match(/<span\b[^>]*\bclass="[^"]*\bpaper-card-status\b[^"]*"[^>]*>/);
  assert.ok(match, "expected .paper-card-status element");
  return match[0];
}

test("PaperCard renders high-contrast status capsule with dot and check icon variants", () => {
  const workingHtml = renderToStaticMarkup(
    createElement(PaperCard, {
      title: "研发组",
      variant: "compact",
      status: { tone: "working", label: "运行中 · 2 人" },
    }),
  );
  const workingTag = findStatusTag(workingHtml);
  assert.match(workingTag, /\bdata-tone="working"/);
  assert.match(workingTag, /\bdata-icon="dot"/);
  assert.match(workingHtml, /\bclass="[^"]*\bpaper-card-dot\b[^"]*"/);
  assert.doesNotMatch(workingHtml, /\bclass="[^"]*\bpaper-card-status-check\b[^"]*"/);
  assert.match(workingHtml, /运行中 · 2 人/);

  const doneHtml = renderToStaticMarkup(
    createElement(PaperCard, {
      title: "已完结项目组",
      variant: "expanded",
      status: { tone: "ok", icon: "check", label: "已完成" },
    }),
  );
  const doneTag = findStatusTag(doneHtml);
  assert.match(doneTag, /\bdata-tone="ok"/);
  assert.match(doneTag, /\bdata-icon="check"/);
  assert.match(doneHtml, /\bclass="[^"]*\bpaper-card-status-check\b[^"]*"/);
  assert.match(doneHtml, /<svg\b[^>]*>[\s\S]*<path\b/);
  assert.doesNotMatch(doneHtml, /\bclass="[^"]*\bpaper-card-dot\b[^"]*"/);
  assert.match(doneHtml, /已完成/);
});

test("PaperCard renders Hikoo brand back face as a native flip-back button and supports flippable & showCompactFooter", () => {
  const html = renderToStaticMarkup(
    createElement(PaperCard, {
      title: "回响来源",
      variant: "compact",
      showCompactFooter: true,
      footer: createElement("button", { type: "button" }, "仅同步此源"),
    }),
  );
  assert.match(html, /<button\b[^>]*\bclass="paper-card-corner"[^>]*\baria-label="翻到背面"/);
  assert.doesNotMatch(html, /class="paper-card-corner"[^>]*><svg/);
  assert.match(
    html,
    /<button\b[^>]*\bclass="paper-card-face paper-card-back"[^>]*\baria-label="Hikoo 牌背 · 点击返回「回响来源」正面"/,
  );
  assert.match(html, /<span\b[^>]*\bclass="paper-card-brand-mark"[^>]*>Hikoo<\/span>/);
  assert.doesNotMatch(html, /paper-card-actions|paper-card-return|paper-card-confirm/);
  assert.match(html, /class="paper-card-footer"/);
  assert.match(html, /仅同步此源/);

  const compactDefaultHtml = renderToStaticMarkup(
    createElement(PaperCard, {
      title: "常规简略卡",
      variant: "compact",
      footer: createElement("span", null, "底部内容"),
    }),
  );
  assert.doesNotMatch(compactDefaultHtml, /class="paper-card-footer"/);

  const staticHtml = renderToStaticMarkup(
    createElement(PaperCard, {
      title: "不可翻面卡",
      variant: "expanded",
      flippable: false,
    }),
  );
  assert.doesNotMatch(staticHtml, /paper-card-corner/);
  assert.doesNotMatch(staticHtml, /paper-card-back/);
});

test("paper-card.css and paper-card-back.css obey zero-hex, zero transition:all, equal-height back, and dual reduced-motion guards", () => {
  for (const filename of ["paper-card.css", "paper-card-back.css"]) {
    const css = readFileSync(resolve(stylesDir, filename), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(stripped, /#[0-9a-fA-F]{3,8}\b/, `${filename} must not hardcode hex colors`);
    assert.doesNotMatch(stripped, /transition\s*:\s*all\b/, `${filename} must not use transition: all`);
    assert.doesNotMatch(stripped, /\binfinite\b/, `${filename} must not use infinite animations`);
    assert.doesNotMatch(stripped, /contain\s*:\s*size\b/, `${filename} must not use contain: size on flip faces`);
    assert.doesNotMatch(stripped, /paper-card-actions|paper-card-confirm|paper-card-return/, `${filename} must remove dead back-action CSS`);
  }
  const cardCss = readFileSync(resolve(stylesDir, "paper-card.css"), "utf8");
  assert.match(cardCss, /\.paper-card-back\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?inset:\s*0;/);
  const backCss = readFileSync(resolve(stylesDir, "paper-card-back.css"), "utf8");
  assert.match(backCss, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/);
  assert.match(backCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(backCss, /:root\[data-sp-reduced-motion="true"\]/);
});
