import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessInstallGuide } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import {
  HarnessInstallGuideCard,
  HarnessUninstalledGuideList,
} from "./harness-install-guide.js";
import { ListDetailLayout } from "./layout.js";

const stylesDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../styles");

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `expected CSS block for ${selector}`);
  return match[1];
}

afterEach(() => {
  i18n.set("zh-CN");
});

describe("Wave 0 patrol UI fixes (UI-01, UI-05, UI-C3, UI-C2)", () => {
  it("UI-01: defines semantic --sp-accent/--sp-ok/--sp-danger aliases in day and night themes without hardcoded hex", () => {
    const themeCss = readFileSync(resolve(stylesDir, "theme.css"), "utf8");
    const dayBlock = extractCssBlock(themeCss, ":root");
    const nightBlock = extractCssBlock(themeCss, ':root[data-sp-theme="night"]');
    const expectedMappings: ReadonlyArray<readonly [string, string]> = [
      ["--sp-accent", "var(--sp-gold)"],
      ["--sp-accent-soft", "var(--sp-tag-bg)"],
      ["--sp-ok", "var(--sp-tone-ok)"],
      ["--sp-danger", "var(--sp-tone-error)"],
      ["--sp-tone-danger", "var(--sp-tone-error)"],
    ];
    for (const [label, block] of [["day", dayBlock], ["night", nightBlock]] as const) {
      for (const [token, value] of expectedMappings) {
        const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        assert.match(
          block,
          new RegExp(`${token}\\s*:\\s*${escapedValue}\\s*;`),
          `expected ${label} theme to map ${token} to ${value}`,
        );
      }
    }
  });

  it("UI-05: disables pointer-events on hidden .sld-rail-knob and fixes rail tooltip/aria-label direction", () => {
    const listDetailCss = readFileSync(resolve(stylesDir, "list-detail.css"), "utf8");
    const knobBlock = extractCssBlock(listDetailCss, ".sld-rail-knob");
    assert.match(knobBlock, /opacity\s*:\s*0\s*;/);
    assert.match(knobBlock, /pointer-events\s*:\s*none\s*;/);
    assert.doesNotMatch(listDetailCss, /\.sld-root:hover\s+\.sld-rail-knob\s*\{/);

    const revealMatch = listDetailCss.match(
      /\.sld-rail:hover\s+\.sld-rail-knob[\s\S]*?\.sld-root\[data-sld-mode="detail"\]\s+\.sld-rail-knob\s*\{([^}]*)\}/,
    );
    assert.ok(revealMatch, "expected visible .sld-rail-knob selector group");
    assert.match(revealMatch[1], /opacity\s*:\s*1\s*;/);
    assert.match(revealMatch[1], /pointer-events\s*:\s*auto\s*;/);

    const noHoverMatch = listDetailCss.match(/@media\s*\(hover:\s*none\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(noHoverMatch, "expected @media (hover: none) block");
    assert.match(noHoverMatch[1], /pointer-events\s*:\s*auto\s*;/);

    const renderMode = (mode: "split" | "list" | "detail") =>
      renderToStaticMarkup(
        <ListDetailLayout
          listTitle="Items"
          mode={mode}
          list={<div>list</div>}
          detail={<div>detail</div>}
        />,
      );

    i18n.set("zh-CN");
    const splitZh = renderMode("split");
    assert.match(splitZh, /sld-rail-left"[^>]*data-tooltip="收起列表"[^>]*aria-label="收起列表"/);
    assert.doesNotMatch(splitZh, /展开详情/);
    assert.match(splitZh, /sld-rail-right"[^>]*data-tooltip="展开列表"[^>]*aria-label="展开列表"/);

    const listZh = renderMode("list");
    assert.match(listZh, /sld-rail-left"[^>]*data-tooltip="恢复双栏"[^>]*aria-label="恢复双栏"/);

    const detailZh = renderMode("detail");
    assert.match(detailZh, /sld-rail-right"[^>]*data-tooltip="恢复双栏"[^>]*aria-label="恢复双栏"/);

    i18n.set("en");
    const splitEn = renderMode("split");
    assert.match(splitEn, /sld-rail-left"[^>]*data-tooltip="Collapse list"[^>]*aria-label="Collapse list"/);
    assert.doesNotMatch(splitEn, /Expand details/);
    assert.match(splitEn, /sld-rail-right"[^>]*data-tooltip="Expand list"[^>]*aria-label="Expand list"/);

    const listEn = renderMode("list");
    assert.match(listEn, /sld-rail-left"[^>]*data-tooltip="Restore split view"[^>]*aria-label="Restore split view"/);

    const detailEn = renderMode("detail");
    assert.match(detailEn, /sld-rail-right"[^>]*data-tooltip="Restore split view"[^>]*aria-label="Restore split view"/);
  });

  it("UI-C3: imports install-guide.css from harness-panel.css so uninstalled guide cards always receive styles", () => {
    const harnessPanelCss = readFileSync(resolve(stylesDir, "harness-panel.css"), "utf8");
    const installGuideCss = readFileSync(resolve(stylesDir, "install-guide.css"), "utf8");
    assert.match(harnessPanelCss, /@import\s+["']\.\/install-guide\.css["']\s*;/);
    for (const selector of [
      ".sp-install-row-top",
      ".sp-install-card-title-row",
      ".sp-install-kind-pill",
      ".sp-install-card-summary",
      ".sp-install-row-actions",
    ]) {
      assert.ok(installGuideCss.includes(selector), `expected install-guide.css to define ${selector}`);
    }
  });

  it("UI-C2: renders localized English installGuide copy in en locale and preserves zh-CN and legacy fallback", () => {
    const bilingualGuide: HarnessInstallGuide = {
      summary: "终端编程助手（支持通过网关接入模型）",
      summaryEn: "Terminal coding assistant with gateway model support",
      downloadUrl: "https://example.com/aider",
      installCommand: "pip install aider-chat",
      steps: ["安装 Aider 命令行工具", "配置模型或网关后开始使用"],
      stepsEn: ["Install the Aider CLI tool", "Configure a model or gateway and start coding"],
    };
    const legacyGuide: HarnessInstallGuide = {
      summary: "仅中文简介旧适配器",
      downloadUrl: "https://example.com/legacy",
      steps: ["仅中文安装步骤"],
    };

    i18n.set("en");
    const cardEn = renderToStaticMarkup(
      <HarnessInstallGuideCard adapterName="Aider" targetId="aider" kind="cli" guide={bilingualGuide} />,
    );
    assert.ok(cardEn.includes("Terminal coding assistant with gateway model support"));
    assert.ok(cardEn.includes("Install the Aider CLI tool"));
    assert.ok(cardEn.includes("Configure a model or gateway and start coding"));
    assert.ok(!cardEn.includes("终端编程助手"));
    assert.ok(!cardEn.includes("安装 Aider"));

    const listEn = renderToStaticMarkup(
      <HarnessUninstalledGuideList
        items={[
          { targetId: "aider", displayName: "Aider", kind: "cli", installGuide: bilingualGuide },
          { targetId: "legacy", displayName: "Legacy", kind: "cli", installGuide: legacyGuide },
        ]}
        focusTargetId="aider"
      />,
    );
    assert.ok(listEn.includes("Terminal coding assistant with gateway model support"));
    assert.ok(listEn.includes("Install the Aider CLI tool"));
    assert.ok(!listEn.includes("终端编程助手"));
    assert.ok(listEn.includes("仅中文简介旧适配器"), "legacy guide without summaryEn must fall back cleanly");

    i18n.set("zh-CN");
    const cardZh = renderToStaticMarkup(
      <HarnessInstallGuideCard adapterName="Aider" targetId="aider" kind="cli" guide={bilingualGuide} />,
    );
    assert.ok(cardZh.includes("终端编程助手（支持通过网关接入模型）"));
    assert.ok(cardZh.includes("安装 Aider 命令行工具"));
    assert.ok(!cardZh.includes("Terminal coding assistant"));
  });
});
