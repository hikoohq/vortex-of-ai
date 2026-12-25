import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const skyStylesPath = resolve(repoRoot, "packages/ai-sky-shell/desktop/ui-src/styles.css");
const themeCssPath = resolve(repoRoot, "packages/ai-weaver-ui/styles/theme.css");
const motionCssPath = resolve(repoRoot, "packages/ai-weaver-ui/styles/motion.css");

function extractCssBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(match, `expected CSS block for ${selector}`);
  return match[1];
}

function parseTokens(block) {
  const tokens = new Map();
  for (const match of block.matchAll(/(--sp-[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens.set(match[1], match[2].trim());
  }
  return tokens;
}

function resolveColorToken(rawValue, tokens, depth = 0) {
  assert.ok(depth < 8, `circular CSS var resolution for ${rawValue}`);
  const trimmed = rawValue.trim();
  const varMatch = /^var\(\s*(--sp-[a-z0-9-]+)\s*\)$/i.exec(trimmed);
  if (varMatch) {
    const resolved = tokens.get(varMatch[1]);
    assert.ok(resolved, `undefined design token ${varMatch[1]}`);
    return resolveColorToken(resolved, tokens, depth + 1);
  }
  return trimmed;
}

function parseHexRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  assert.ok(m, `expected 6-digit solid hex color, got: ${hex}`);
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function relativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(parseHexRgb(hexA));
  const l2 = relativeLuminance(parseHexRgb(hexB));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function validateBookmarkCountBlock(block, dayTokens, nightTokens) {
  // 0 hardcoded hex colors in component stylesheet rule
  assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b/i, "sky-bookmark-count must not use hardcoded hex colors");

  const referencedTokens = [...block.matchAll(/var\(\s*(--sp-[a-z0-9-]+)\s*\)/gi)].map((m) => m[1]);
  assert.ok(referencedTokens.length > 0, "expected design token references in sky-bookmark-count");
  for (const token of referencedTokens) {
    assert.ok(dayTokens.has(token), `token ${token} is not defined in day theme`);
    assert.ok(nightTokens.has(token), `token ${token} is not defined in night theme`);
  }

  const bgMatch = /\bbackground\s*:\s*([^;]+);/i.exec(block);
  const colorMatch = /\bcolor\s*:\s*([^;]+);/i.exec(block);
  assert.ok(bgMatch, "sky-bookmark-count must declare background");
  assert.ok(colorMatch, "sky-bookmark-count must declare color");

  const ratios = {};
  for (const [mode, tokens] of [["day", dayTokens], ["night", nightTokens]]) {
    const bgHex = resolveColorToken(bgMatch[1], tokens);
    const fgHex = resolveColorToken(colorMatch[1], tokens);
    assert.ok(!/gradient\(/i.test(bgHex), `${mode} background must be a solid semantic token, not gradient: ${bgHex}`);
    const ratio = contrastRatio(bgHex, fgHex);
    assert.ok(ratio >= 4.5, `${mode} contrast ratio ${ratio.toFixed(2)}:1 is below WCAG AA 4.5:1 (${bgHex} vs ${fgHex})`);
    ratios[mode] = ratio;
  }
  return ratios;
}

describe("F-03: sky-bookmark-count design token and contrast contract", () => {
  const themeCss = readFileSync(themeCssPath, "utf8");
  const motionCss = readFileSync(motionCssPath, "utf8");
  const motionTokens = parseTokens(extractCssBlock(motionCss, ":root"));
  const dayTokens = new Map([...motionTokens, ...parseTokens(extractCssBlock(themeCss, ":root"))]);
  const nightTokens = new Map([...dayTokens, ...parseTokens(extractCssBlock(themeCss, ':root[data-sp-theme="night"]'))]);

  it("uses defined solid semantic tokens with >= 4.5:1 contrast in both day and night themes", () => {
    const skyCss = readFileSync(skyStylesPath, "utf8");
    const badgeBlock = extractCssBlock(skyCss, ".capability-tabs button .sky-bookmark-count");
    const ratios = validateBookmarkCountBlock(badgeBlock, dayTokens, nightTokens);
    assert.ok(ratios.day >= 9.0, `expected day ratio >= 9.0, got ${ratios.day.toFixed(2)}`);
    assert.ok(ratios.night >= 9.0, `expected night ratio >= 9.0, got ${ratios.night.toFixed(2)}`);
  });

  it("anti-case: rejects undefined --sp-primary and gradient-only --sp-primary-bg fallback", () => {
    const brokenUndefinedBlock = `
      background: var(--sp-primary);
      color: var(--sp-primary-ink);
    `;
    assert.throws(
      () => validateBookmarkCountBlock(brokenUndefinedBlock, dayTokens, nightTokens),
      /token --sp-primary is not defined/,
    );

    const gradientFallbackBlock = `
      background: var(--sp-primary-bg);
      color: var(--sp-primary-ink);
    `;
    assert.throws(
      () => validateBookmarkCountBlock(gradientFallbackBlock, dayTokens, nightTokens),
      /must be a solid semantic token, not gradient/,
    );
  });
});
