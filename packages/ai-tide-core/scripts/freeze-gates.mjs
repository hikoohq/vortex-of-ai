/**
 * Freeze gates: static checks for the patterns behind the 0.3.2 desktop freeze, so the same kind
 * of change fails `check-repo-health` instead of reaching a release.
 *
 * - FREEZE-ANIMATION: an `infinite` CSS animation whose keyframes change anything but transform or
 *   opacity repaints on the main thread every frame for as long as it is rendered.
 * - FREEZE-CAPTURE: `webContents.capturePage()` can hang under GPU pressure; it must go through a
 *   gate or timeout helper (`gate(() => contents.capturePage())`).
 * - FREEZE-INERT: making existing UI `inert` and then awaiting without a `finally` leaves the
 *   window locked when the await never settles.
 * - FREEZE-SHOW: showing a native view after an await without re-checking that its page is still
 *   the active one puts a stale view over the page the user moved to.
 * - FREEZE-CRASH: the desktop shell must handle renderer crashes and hangs.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "gallery", "release", ".git", ".test-dist"]);
const COMPOSITOR_PROPERTIES = new Set(["transform", "opacity", "translate", "rotate", "scale", "offset"]);

async function collect(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) =>
    error.code === "ENOENT" ? [] : Promise.reject(error));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await collect(full, out);
    else if (/\.(css|tsx?|[cm]ts)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Built bundles: a plugin's root `ui/styles.css` and the shell's packaged `desktop/ui/`.
const isBundle = (rel) => /^ui\/styles\.css$/.test(rel) || rel.includes("/desktop/ui/");
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const blankComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));

/** Body of the innermost function around `index` ([start, end) offsets), or the whole file. */
function functionBody(text, index) {
  let depth = 0;
  for (let i = index; i > 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{") {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (!/(=>|\)|\basync\b[^{]*)\s*$/.test(text.slice(Math.max(0, i - 120), i))) continue;
      let level = 0;
      for (let j = i; j < text.length; j++) {
        if (text[j] === "{") level++;
        else if (text[j] === "}" && --level === 0) return [i, j];
      }
      return [i, text.length];
    }
  }
  return [0, text.length];
}

export async function checkFreezeGates(root) {
  const errors = [];
  const files = [];
  for (const file of await collect(root)) {
    const rel = relative(root, file).replace(/\\/g, "/");
    if (!isBundle(rel)) files.push({ rel, text: await readFile(file, "utf8") });
  }

  const css = files.filter(({ rel }) => rel.endsWith(".css")).map((file) => ({ ...file, text: blankComments(file.text) }));
  const keyframes = new Map();
  for (const { text } of css) {
    for (const match of text.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?\})\s*\}/g)) {
      const properties = keyframes.get(match[1]) ?? new Set();
      for (const property of match[2].matchAll(/([a-z-]+)\s*:/g)) properties.add(property[1]);
      keyframes.set(match[1], properties);
    }
  }
  for (const { rel, text } of css) {
    for (const match of text.matchAll(/animation\s*:\s*([^;}]*\binfinite\b[^;}]*)/g)) {
      const names = match[1].split(/[\s,]+/).filter((token) => keyframes.has(token));
      const repainted = [...new Set(names.flatMap((name) => [...keyframes.get(name)].filter((p) => !COMPOSITOR_PROPERTIES.has(p))))];
      if (repainted.length) {
        errors.push(`[FREEZE-ANIMATION] ${rel}:${lineOf(text, match.index)} infinite ${names.join(", ")} animates ${repainted.join(", ")}; animate transform/opacity or stop it`);
      }
    }
  }

  const sources = files.filter(({ rel }) => !rel.endsWith(".css"));
  for (const { rel, text } of sources) {
    for (const match of text.matchAll(/\b((?:[\w$]+\.)*(?:webContents|sender|contents))\.capturePage\(/g)) {
      if (!/\(\s*\(\)\s*=>\s*$/.test(text.slice(Math.max(0, match.index - 40), match.index))) {
        errors.push(`[FREEZE-CAPTURE] ${rel}:${lineOf(text, match.index)} ${match[1]}.capturePage() without a gate or timeout`);
      }
    }
    for (const match of text.matchAll(/([\w$!.]+)\.inert\s*=\s*true/g)) {
      const [start, end] = functionBody(text, match.index);
      const name = match[1].replace(/!$/, "");
      if (new RegExp(`\\b${name.replace(/[.$]/g, "\\$&")}\\s*=\\s*document\\.createElement\\(`).test(text.slice(start, match.index))) continue;
      const after = text.slice(match.index, end);
      if (/\bawait\b/.test(after) && !/\bfinally\b/.test(text.slice(start, end))) {
        errors.push(`[FREEZE-INERT] ${rel}:${lineOf(text, match.index)} ${name}.inert = true is held across an await with no finally`);
      }
    }
    for (const match of text.matchAll(/await\s+views\.show\(/g)) {
      const [start] = functionBody(text, match.index);
      const before = text.slice(start, match.index);
      const lastAwait = before.lastIndexOf("await ");
      if (lastAwait < 0) continue;
      const since = before.slice(lastAwait).split("\n").slice(1).join("\n");
      if (!/activePageRef\.current\s*[!=]==|token\s*[!=]==|isCurrent\w*\(/.test(since)) {
        errors.push(`[FREEZE-SHOW] ${rel}:${lineOf(text, match.index)} views.show() after an await without re-checking the active page`);
      }
    }
  }

  const shell = sources.filter(({ rel }) => rel.startsWith("packages/ai-sky-shell/src/")).map(({ text }) => text).join("\n");
  if (shell) {
    for (const event of ["render-process-gone", "unresponsive"]) {
      if (!shell.includes(`"${event}"`)) errors.push(`[FREEZE-CRASH] packages/ai-sky-shell/src has no "${event}" handler`);
    }
  }

  // Architecture boundary gates: prevent re-introducing retired core MarketService or hardcoding hikoo.path-of-ai for market/eval.
  const ALLOWED_PATH_ID_FILES = new Set([
    "packages/ai-law-contracts/src/rpc.ts",
    "packages/ai-throne-runtime/src/installer.ts",
    "packages/ai-throne-runtime/src/secretary-delegate.ts",
    "packages/ai-throne-runtime/src/sessions.ts",
    "packages/ai-sky-shell/src/core-ui-method.ts",
    "packages/ai-sky-shell/src/shell.ts",
    "packages/ai-sky-shell/src/update-service.ts",
    "packages/ai-sky-shell/desktop/ui-src/types.ts",
    "packages/ai-sky-shell/desktop/ui-src/CatalogEmblems.tsx",
    "packages/ai-sky-shell/desktop/ui-src/i18n.ts",
  ]);
  // Ratchet 1: L1 ai-weaver-ui market UI allowlist & strictly non-increasing LOC ceiling (awaiting shell plugin UI slot primitive).
  const FROZEN_L1_MARKET_UI_FILES = new Set([
    "packages/ai-weaver-ui/src/react/market-bookmark.ts",
    "packages/ai-weaver-ui/src/react/market-bookmarks.ts",
    "packages/ai-weaver-ui/src/react/market-catalog-list.tsx",
    "packages/ai-weaver-ui/src/react/market-dialogs.tsx",
    "packages/ai-weaver-ui/src/react/market-install-panel.tsx",
    "packages/ai-weaver-ui/src/react/market-model.ts",
    "packages/ai-weaver-ui/src/react/market-org-chart-view.tsx",
    "packages/ai-weaver-ui/src/react/market-org-chart.ts",
    "packages/ai-weaver-ui/src/react/market-package-fields.tsx",
    "packages/ai-weaver-ui/src/react/market-panel.tsx",
    "packages/ai-weaver-ui/src/react/market-preview-model.ts",
    "packages/ai-weaver-ui/src/react/market-release-notice.tsx",
  ]);
  // TODO #S: seat/secretary permission badges & elevated install opt-in checkboxes (honest LOC after reverting line compression).
  // B9 stage 5 (W10-17): baseline 467879d = 5004 -> 5098 (+94 honest LOC: market-install-panel.tsx +72, market-preview-model.ts +22 for
  // dangling-combination restore confirmation card, security modal isolation, and P1-2 result page feedback); reverted unrelated stage-2
  // market-dialogs.tsx compression (631 lines, byte-identical to 467879d). Authorized per dual judges docs/015 & docs/016 and secretary seq 718.
  const FROZEN_L1_MARKET_UI_MAX_LINES = 5098;
  // Ratchet 2: legacy "path-evaluation" pageId is only permitted in the two read/route compatibility shims.
  const ALLOWED_LEGACY_EVAL_PAGE_FILES = new Set([
    "packages/ai-law-contracts/src/shell.ts",
    "packages/ai-sky-shell/src/shell.ts",
  ]);
  let l1MarketUiLines = 0;
  for (const { rel, text } of sources) {
    if (rel.startsWith("packages/ai-throne-runtime/src/")) {
      if (/\bMarketService\b|["']\.\/market-service\.js["']/.test(text)) {
        errors.push(`[BOUNDARY-ENGINE] ${rel}: retired core MarketService must not be reintroduced in ai-throne-runtime`);
      }
      if (/["']market\.catalog\.list["']/.test(text)) {
        errors.push(`[BOUNDARY-ENGINE] ${rel}: market catalog RPCs belong in hikoo.market, not vortex.core`);
      }
    }
    if (rel.startsWith("packages/") && !ALLOWED_PATH_ID_FILES.has(rel)) {
      if (/["']hikoo\.path-of-ai["']|\bAGORA_PATH_PLUGIN_ID\b/.test(text)) {
        errors.push(`[BOUNDARY-PLUGIN-ID] ${rel}: do not hardcode hikoo.path-of-ai or AGORA_PATH_PLUGIN_ID in vortex-of-ai; resolve by capability`);
      }
    }
    if (rel.startsWith("packages/ai-weaver-ui/src/")) {
      if (FROZEN_L1_MARKET_UI_FILES.has(rel)) {
        l1MarketUiLines += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      } else if (/\/(?:market|evaluation)[^/]*\.(?:tsx?|css)$/i.test(rel)) {
        errors.push(`[BOUNDARY-L1-UI] ${rel}: do not add new market/evaluation business UI files to L1 ai-weaver-ui; place them in plugins/system/*`);
      }
    }
    if (rel.startsWith("packages/") && !ALLOWED_LEGACY_EVAL_PAGE_FILES.has(rel)) {
      if (/["']path-evaluation["']/.test(text)) {
        errors.push(`[BOUNDARY-LEGACY-PAGE] ${rel}: do not reference retired pageId "path-evaluation"; use pageId "evaluation" or shell.overlay.setEvaluation`);
      }
    }
  }
  if (l1MarketUiLines > FROZEN_L1_MARKET_UI_MAX_LINES) {
    errors.push(`[BOUNDARY-L1-UI] packages/ai-weaver-ui market UI grew to ${l1MarketUiLines} lines (ceiling ${FROZEN_L1_MARKET_UI_MAX_LINES}); this L1 surface is ratchet-frozen (shrink only)`);
  }

  return errors;
}
