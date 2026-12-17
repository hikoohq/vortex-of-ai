import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_UI_PREFERENCES, disambiguateHarnessInstallations, type UiBridge } from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "@hikoo-core/ai-weaver-ui";
import { UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  buildOnboardingScenarioNavigation,
  mergeOnboardingCandidates,
  normalizeComparablePath,
  parseStoredOnboardingState,
  pickFeaturedInstallGuideAdapters,
  pickPreferredTrustedHarnessId,
  resolveInitialOnboardingStep,
  serializeOnboardingState,
  shouldAutoOpenOnboarding,
  trustSelectedHarnesses,
  type OnboardingCandidateItem,
  type OnboardingDiscoveredLike,
  type OnboardingHarnessLike,
} from "./onboarding-model.js";

function found(overrides: Partial<OnboardingDiscoveredLike> = {}): OnboardingDiscoveredLike {
  return {
    targetId: "codex-cli", displayName: "Codex (CLI)", kind: "cli", entryPath: "/example/bin/codex",
    resolvedEntry: "/example/codex", available: true, registeredId: null, ...overrides,
  };
}

function registered(overrides: Partial<OnboardingHarnessLike> = {}): OnboardingHarnessLike {
  return {
    id: "codex", name: "Codex", targetId: "codex-cli", entryPath: "/example/bin/codex",
    resolvedEntry: "/example/codex", available: true, granted: false, ...overrides,
  };
}

function candidate(overrides: Partial<OnboardingCandidateItem> = {}): OnboardingCandidateItem {
  return {
    ...mergeOnboardingCandidates([], [found()])[0],
    ...overrides,
  };
}

test("auto-open honors old collapse state and skip/completion; manual entry uses available trust", () => {
  const legacy = parseStoredOnboardingState('{"collapsed":true,"checkedIds":["step-cli"]}');
  assert.deepEqual(legacy, { collapsed: true });
  const state = { dismissed: true, completed: false, version: 1 };
  assert.deepEqual(parseStoredOnboardingState(serializeOnboardingState(state)), state);
  assert.deepEqual(parseStoredOnboardingState("broken"), {});
  const firstRun = { loaded: true, trustedHarnessCount: 0, stored: {} };
  assert.equal(shouldAutoOpenOnboarding(firstRun), true);
  for (const stored of [legacy, state, { completed: true }]) {
    assert.equal(shouldAutoOpenOnboarding({ ...firstRun, stored }), false);
  }
  assert.equal(shouldAutoOpenOnboarding({ ...firstRun, loaded: false }), false);
  assert.equal(shouldAutoOpenOnboarding({ ...firstRun, trustedHarnessCount: 1 }), false);
  assert.equal(resolveInitialOnboardingStep(0), 1);
  assert.equal(resolveInitialOnboardingStep(1), 2);
});

test("discovery deduplicates registration IDs and resolved aliases while keeping distinct installations", () => {
  const existing = registered({ approvalState: "changed" });
  const trusted = registered({ id: "other", resolvedEntry: "/other/codex", granted: true });
  const candidates = mergeOnboardingCandidates([trusted, existing], [
    found({ entryPath: "/alias/codex", resolvedEntry: "/example/codex/" }),
    found({ registeredId: "codex", version: "1.2.3", resolvedEntry: "/package/codex.app" }),
    found({ entryPath: "/alias/codex.app", resolvedEntry: "/package/codex.app/" }),
    found({ registeredId: "codex", entryPath: "/another/alias", resolvedEntry: "/another/codex" }),
    found({ entryPath: "/fresh/codex", resolvedEntry: undefined }),
    found({ entryPath: "/missing/codex", resolvedEntry: undefined, available: false }),
  ]);
  assert.deepEqual(
    candidates.map(({ status, expectedResolvedEntry, registeredId, defaultChecked, version }) =>
      [status, expectedResolvedEntry, registeredId, defaultChecked, version]),
    [
      ["changed", "/example/codex", "codex", false, "1.2.3"],
      ["unregistered", "/fresh/codex", null, true, null],
      ["trusted", "/other/codex", "other", false, null],
    ],
  );
  assert.equal(normalizeComparablePath(" / "), "/");
  assert.equal(normalizeComparablePath("C:\\"), "C:\\");
  const changedOnly = mergeOnboardingCandidates(
    [
      registered({
        id: "moved",
        granted: false,
        approvalState: "changed",
        resolvedEntry: "/moved/codex",
        previousResolvedEntry: "/old/codex",
        previousTargetId: "legacy-cli",
      }),
      registered({
        id: "external-pending",
        granted: false,
        approvalState: "pending",
        resolvedEntry: "/external/codex",
      }),
      registered({
        id: "discovered-pending",
        granted: false,
        approvalState: "pending",
        resolvedEntry: "/discovered/codex",
      }),
      registered({
        id: "space-pending",
        granted: false,
        approvalState: "pending",
        resolvedEntry: "/space/codex ",
      }),
    ],
    [
      found({ registeredId: "discovered-pending", entryPath: "/discovered/bin/codex", resolvedEntry: "/discovered/codex" }),
      found({ registeredId: "space-pending", entryPath: "/space/bin/codex", resolvedEntry: "/space/codex" }),
    ],
  );
  const byKey = new Map(changedOnly.map((item) => [item.registeredId, item]));
  assert.equal(byKey.get("moved")?.status, "changed");
  assert.equal(byKey.get("moved")?.defaultChecked, false);
  assert.equal(byKey.get("moved")?.previousResolvedEntry, "/old/codex");
  assert.equal(byKey.get("moved")?.previousTargetId, "legacy-cli");
  assert.equal(byKey.get("external-pending")?.status, "pending");
  assert.equal(byKey.get("external-pending")?.defaultChecked, false);
  assert.equal(byKey.get("discovered-pending")?.status, "pending");
  assert.equal(byKey.get("discovered-pending")?.defaultChecked, true);
  assert.equal(byKey.get("space-pending")?.status, "pending");
  assert.equal(byKey.get("space-pending")?.defaultChecked, false);
});

test("trust skips approved registrations, previews pending ones, and saves+confirms unregistered in one RPC", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const ready = candidate({ key: "desktop", registeredId: "desktop", kind: "desktop", status: "trusted" });
  const pending = candidate({ key: "pending", registeredId: "pending", status: "pending" });
  const fresh = candidate({ key: "fresh", entryPath: "/fresh/bin/codex", expectedResolvedEntry: "/fresh/codex",
    displayName: "Codex (CLI / Desktop)" });
  const result = await trustSelectedHarnesses({
    async invoke<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params]);
      if (method === "harnesses.save") {
        return {
          id: "fresh",
          targetId: "codex-cli",
          resolvedEntry: "/fresh/codex",
          available: true,
          granted: true,
        } as T;
      }
      if (method === "harness.preview") {
        const resolvedEntry = params.harnessId === "pending" ? "/example/codex" : "/fresh/codex";
        return { target: { resolvedEntry }, digest: "reviewed-" + params.harnessId } as T;
      }
      return true as T;
    },
  }, [ready, pending, fresh]);
  assert.deepEqual(calls, [
    ["harness.preview", { harnessId: "pending" }],
    ["harness.confirm", { harnessId: "pending", digest: "reviewed-pending" }],
    ["harnesses.save", {
      targetId: "codex-cli",
      entryPath: "/fresh/bin/codex",
      label: "Codex",
      create: true,
      confirm: true,
      expectedResolvedEntry: "/fresh/codex",
      shareNativeAssets: true,
    }],
  ]);
  assert.deepEqual(result.outcomes.map((outcome) => outcome.status), ["already-trusted", "trusted", "trusted"]);
  assert.deepEqual(result.trustedHarnessIds, ["desktop", "pending", "fresh"]);
  assert.equal(result.succeededCount, 2);
  assert.equal(result.skippedTrustedCount, 1);
  assert.equal(result.recommendedHarnessId, "pending");
});

test("onboarding projects old labels and saves directory suffixes from discovery", async () => {
  const entryPaths = ["/Volumes/Work/cli/codex", "/Volumes/Work/Desktop/codex"];
  const old = entryPaths.map((entryPath, i) => registered({ id: `codex-${i}`, entryPath, resolvedEntry: entryPath,
    label: "Codex (Desktop / CLI)", granted: true }));
  const discovered = disambiguateHarnessInstallations(entryPaths.map(entryPath => ({
    ...found({ entryPath, resolvedEntry: entryPath, displayName: "Codex CLI (/Volumes/Work)" }), version: "1.2.3",
  })));
  const expected = ["Codex CLI (/Volumes/Work) (cli)", "Codex CLI (/Volumes/Work) (Desktop)"];
  assert.deepEqual(mergeOnboardingCandidates(old, discovered).map(row => row.displayName), expected);
  const labels: unknown[] = [];
  await trustSelectedHarnesses({ async invoke<T>(_method: string, params: Record<string, unknown> = {}) {
    labels.push(params.label);
    return { id: `codex-${labels.length}`, granted: true, resolvedEntry: params.expectedResolvedEntry } as T;
  } }, mergeOnboardingCandidates([], discovered));
  assert.deepEqual(labels, expected);
});

test("an install with neither launch mode never displaces a launchable CLI", async () => {
  const capabilities = { openTui: false, openDesktop: false };
  const unavailable = found({ entryPath: "/unavailable/codex", resolvedEntry: undefined, version: "2.0.0", capabilities });
  const cli = found({ version: "1.0.0", capabilities: { openTui: true } });
  const choices = [registered({ id: "unavailable", granted: true, capabilities }), registered({ granted: true })];
  const checked = mergeOnboardingCandidates([], [unavailable, cli]).filter(item => item.defaultChecked);
  assert.deepEqual(checked.map(item => item.entryPath), [cli.entryPath]);
  assert.equal(pickPreferredTrustedHarnessId(choices, "unavailable"), "codex");
  const selected = choices.map(row => candidate({ key: row.id, registeredId: row.id, status: "trusted",
    ...(row.capabilities && { launchUnavailable: true }) }));
  const unused = { async invoke(): Promise<never> { return assert.fail("Trusted items need no RPC"); } };
  assert.equal((await trustSelectedHarnesses(unused, selected)).recommendedHarnessId, "codex");
  assert.equal((await trustSelectedHarnesses(unused, selected.slice(0, 1))).recommendedHarnessId, null);
});

test("onboarding ranks installs sharing one data directory and keeps distinct native profiles checked", async () => {
  const codexCli = found({ displayName: "Codex CLI (Homebrew)", entryPath: "/opt/homebrew/bin/codex",
    resolvedEntry: undefined, configDir: "/user/.codex", version: "1.2.3" });
  const codexApp = found({ displayName: "Codex (ChatGPT.app)", entryPath: "/Applications/ChatGPT.app/Contents/MacOS/codex",
    resolvedEntry: undefined, configDir: "/user/.codex/", version: "1.2.3" });
  for (const [version, winner] of [["1.2.3", codexCli], ["1.2.3-rc.2", codexCli], ["1.2.10", codexApp]] as const) {
    const items = mergeOnboardingCandidates([], [{ ...codexApp, version }, codexCli]);
    assert.deepEqual(items.map(row => row.displayName), [codexApp.displayName, codexCli.displayName]);
    assert.deepEqual(items.filter(row => row.defaultChecked).map(row => row.entryPath), [winner.entryPath]);
  }

  const kimiApp = found({ targetId: "kimi-cli", displayName: "Kimi (Kimi.app)", entryPath: "/Applications/Kimi.app/Contents/kimi-daimon",
    resolvedEntry: undefined, configDir: "/user/Library/Application Support/kimi-desktop/daimon-share",
    capabilities: { openTui: false, openDesktop: true } });
  const kimiCli = found({ targetId: "kimi-cli", displayName: "Kimi CLI (/Volumes/Work)", entryPath: "/Volumes/Work/bin/kimi",
    resolvedEntry: undefined, configDir: "/user/.kimi-code" });
  const selected = mergeOnboardingCandidates([], [kimiApp, kimiCli]).filter(row => row.defaultChecked);
  assert.deepEqual(selected.map(({ kind, entryPath }) => [kind, entryPath]), [["desktop", kimiApp.entryPath], ["cli", kimiCli.entryPath]]);
  const labels: unknown[] = [];
  const result = await trustSelectedHarnesses({ async invoke<T>(method: string, params: Record<string, unknown> = {}) {
    assert.equal(method, "harnesses.save");
    labels.push(params.label);
    return { id: params.entryPath === kimiApp.entryPath ? "kimi-app" : "kimi-cli", granted: true,
      resolvedEntry: params.expectedResolvedEntry } as T;
  } }, selected);
  assert.deepEqual(labels, [kimiApp.displayName, kimiCli.displayName]);
  assert.equal(result.recommendedHarnessId, "kimi-cli");
});

test("trust fails closed on HARNESS_PATH_MISMATCH, target mismatch, or changed preview paths", async () => {
  const calls: string[] = [];
  const items = [
    candidate({ key: "swapped" }),
    candidate({ key: "untrusted-save", entryPath: "/untrusted/bin/codex", expectedResolvedEntry: "/untrusted/codex" }),
    candidate({ key: "target-changed", entryPath: "/target/bin/codex", expectedResolvedEntry: "/target/codex" }),
    candidate({ key: "space", registeredId: "space", status: "pending", expectedResolvedEntry: "/example/codex " }),
    candidate({ key: "missing", registeredId: "missing", status: "pending" }),
    candidate({ key: "no-digest", registeredId: "no-digest", status: "pending" }),
    candidate({ key: "raced", registeredId: "raced", status: "pending", expectedResolvedEntry: "/example/codex/" }),
  ];
  const result = await trustSelectedHarnesses({
    async invoke<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push(method);
      if (method === "harnesses.save") {
        if (params.expectedResolvedEntry === "/example/codex") {
          const err = new Error("Harness resolved path mismatch.") as Error & {
            code: string;
            details: Record<string, unknown>;
          };
          err.code = "FAILED_PRECONDITION";
          err.details = {
            code: "HARNESS_PATH_MISMATCH",
            expectedResolvedEntry: "/example/codex",
            actualResolvedEntry: "/other/codex",
          };
          throw err;
        }
        if (params.expectedResolvedEntry === "/untrusted/codex") {
          return { id: "untrusted", targetId: "codex-cli", resolvedEntry: "/untrusted/codex", available: true, granted: false } as T;
        }
        return { id: "target-changed", targetId: "other-cli", resolvedEntry: "/target/codex", available: true, granted: true } as T;
      }
      const resolvedEntry = params.harnessId === "missing" ? undefined : "/example/codex";
      return { target: { resolvedEntry }, granted: params.harnessId !== "no-digest" } as T;
    },
  }, items);
  assert.deepEqual(calls, [
    "harnesses.save",
    "harnesses.save",
    "harnesses.save",
    "harness.preview",
    "harness.preview",
    "harness.preview",
    "harness.preview",
  ]);
  assert.equal(calls.includes("harness.confirm"), false);
  assert.equal(calls.includes("harnesses.setNativeOptions"), false);
  assert.deepEqual(result.outcomes[0], {
    key: "swapped",
    targetId: "codex-cli",
    displayName: "Codex (CLI)",
    harnessId: undefined,
    status: "path-mismatch",
    expectedResolvedEntry: "/example/codex",
    actualResolvedEntry: "/other/codex",
  });
  assert.deepEqual(result.outcomes.map((outcome) => outcome.status),
    ["path-mismatch", "failed", "failed", "path-mismatch", "path-mismatch", "failed", "trusted"]);
  assert.equal(result.mismatchCount, 3);
  assert.equal(result.failedCount, 3);
  assert.deepEqual(result.trustedHarnessIds, ["raced"]);
});

test("installation guides are selected from live metadata and overflow remains discoverable", () => {
  const guide = { summary: "Install", steps: ["Follow the official setup"] };
  const adapters = ["zzz-cli", "desktop", "gemini-cli", "opencode-cli", "codex-cli", "claude-code-cli"]
    .map((id) => ({ targetId: id, displayName: id, installGuide: guide }));
  const { featured, totalWithGuide, hasMore } = pickFeaturedInstallGuideAdapters(
    [...adapters, { targetId: "no-guide", displayName: "No guide", installGuide: { ...guide, summary: " " } }], 100,
  );
  assert.deepEqual(featured.map(({ targetId }) => targetId), ["claude-code-cli", "codex-cli", "opencode-cli", "gemini-cli"]);
  assert.equal(totalWithGuide, adapters.length);
  assert.equal(hasMore, true);
  assert.deepEqual(pickFeaturedInstallGuideAdapters(adapters.slice(0, 1)), {
    featured: adapters.slice(0, 1), totalWithGuide: 1, hasMore: false,
  });
});

test("scenarios use existing shell focus, validated options and plugin settings fallback", () => {
  const installedPageIds = new Set(["written-templates", "written-secretary"]);
  const options = { installedPageIds, selectedHarnessId: "codex" };
  assert.deepEqual(buildOnboardingScenarioNavigation({ ...options, scenario: "write-code", cwd: " /code/project " }), {
    pageId: "cli-workbench", focus: { action: "write-code", selectedHarnessId: "codex", cwd: "/code/project" },
  });
  for (const cwd of ["/code\nproject", "/" + "a".repeat(1024)]) {
    assert.deepEqual(buildOnboardingScenarioNavigation({ ...options, scenario: "write-code", selectedHarnessId: "bad/id", cwd }), {
      pageId: "cli-workbench", focus: { action: "write-code" },
    });
  }
  assert.deepEqual(buildOnboardingScenarioNavigation({ ...options, scenario: "browse-templates" }), {
    pageId: "written-templates", focus: { section: "templates", action: "browse-templates", selectedHarnessId: "codex" },
  });
  assert.deepEqual(buildOnboardingScenarioNavigation({ ...options, scenario: "new-secretary" }), {
    pageId: "written-secretary", focus: { section: "secretary", action: "new-secretary", selectedHarnessId: "codex" },
  });
  assert.deepEqual(buildOnboardingScenarioNavigation({ ...options, scenario: "new-secretary", installedPageIds: new Set() }), {
    pageId: "market", focus: { tab: "installed" }, requiresPluginInstall: true, missingPluginPageId: "written-secretary",
  });

  const choices = [
    registered({ id: "bad/id", granted: true }),
    registered({ id: "desktop", targetId: "example-desktop", granted: true }),
    registered({ id: "missing", available: false, granted: true }),
    registered({ granted: true }),
  ];
  assert.equal(pickPreferredTrustedHarnessId(choices, "desktop"), "desktop");
  assert.equal(pickPreferredTrustedHarnessId(choices, "missing"), "codex");
});

test("CatalogOnboardingWizard renders previous and current paths for changed candidates in zh-CN and en", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const uiSrcDir = join(dirname(here), "desktop", "ui-src");
  const tmpFile = join(here, `.tmp-onboarding-wizard-${process.pid}-${randomUUID()}.mjs`);
  const prevLocale = i18n.get();
  try {
    await build({
      stdin: {
        contents: 'export { CatalogOnboardingWizard } from "./CatalogOnboardingWizard.tsx";\nexport { registerSkyI18n } from "./i18n.ts";\n',
        resolveDir: uiSrcDir,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      jsx: "automatic",
      packages: "external",
      outfile: tmpFile,
    });
    const mod = (await import(pathToFileURL(tmpFile).href)) as {
      CatalogOnboardingWizard: ComponentType<Record<string, unknown>>;
      registerSkyI18n: () => void;
    };
    mod.registerSkyI18n();
    const stubBridge: UiBridge = {
      platform: "darwin",
      nodeId: "local",
      invoke: async <T,>() => ({}) as T,
      onEvent: () => () => {},
      getPreferences: async () => DEFAULT_UI_PREFERENCES,
      setPreferences: async () => DEFAULT_UI_PREFERENCES,
      onPreferencesChange: () => () => {},
    };
    const renderWizard = () =>
      renderToStaticMarkup(
        createElement(
          UiBridgeProvider,
          {
            bridge: stubBridge,
            scrollbars: "native",
            children: createElement(mod.CatalogOnboardingWizard, {
              open: true,
              initialStep: 1,
              harnesses: [
                registered({
                  id: "codex-changed",
                  name: "Codex",
                  targetId: "codex-cli",
                  entryPath: "/custom/codex",
                  resolvedEntry: "/custom/untrusted/codex",
                  previousResolvedEntry: "/Applications/ChatGPT.app/Contents/Resources/codex",
                  previousTargetId: "legacy-cli",
                  available: true,
                  granted: false,
                  approvalState: "changed",
                }),
              ],
              adapters: [{ targetId: "codex-cli", displayName: "Codex", kind: "cli" }],
              installedAdapterCount: 1,
              installedPageIds: new Set<string>(),
              onDismiss: () => {},
              onCompleteAndNavigate: () => {},
              onHarnessesChanged: () => {},
              onOpenPathManager: () => {},
              onOpenPlugins: () => {},
              onOpenGate: () => {},
            }),
          },
        ),
      );

    i18n.set("zh-CN");
    const zhHtml = renderWizard();
    assert.ok(zhHtml.includes("上次信任位置"));
    assert.ok(zhHtml.includes("当前程序位置"));
    assert.ok(zhHtml.includes("/Applications/ChatGPT.app/Contents/Resources/codex"));
    assert.ok(zhHtml.includes("/custom/untrusted/codex"));
    assert.ok(zhHtml.includes("legacy-cli → codex-cli"));

    i18n.set("en");
    const enHtml = renderWizard();
    assert.ok(enHtml.includes("Previously trusted"));
    assert.ok(enHtml.includes("Current location"));
    assert.ok(enHtml.includes("Adapter changed"));

    // UX-1 regression: after HARNESS_PATH_MISMATCH, wizard must NOT auto-rescan,
    // must uncheck the mismatched candidate & disable trust button, and even after
    // manual Rescan must keep the previously mismatched candidate unchecked.
    class NodeStub {
      parentNode: NodeStub | null = null;
      childNodes: NodeStub[] = [];
      constructor(public nodeType: number, public nodeName: string, public ownerDocument: DocStub | null, private _t = "") {}
      get firstChild() { return this.childNodes[0] ?? null; }
      get nodeValue() { return this._t; }
      set nodeValue(v: string) { this._t = String(v ?? ""); }
      get textContent(): string { return this.nodeType === 3 || this.nodeType === 8 ? this._t : this.childNodes.map((c) => c.textContent).join(""); }
      set textContent(v: string) {
        if (this.nodeType === 3 || this.nodeType === 8) { this._t = String(v ?? ""); return; }
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (v) this.appendChild(new NodeStub(3, "#text", this.ownerDocument, String(v)));
      }
      appendChild<T extends NodeStub>(c: T): T { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
      insertBefore<T extends NodeStub>(c: T, b: NodeStub | null): T {
        if (!b) return this.appendChild(c);
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = this.childNodes.indexOf(b);
        c.parentNode = this;
        if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
        return c;
      }
      removeChild<T extends NodeStub>(c: T): T { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
    }
    class ElStub extends NodeStub {
      tagName: string;
      attrs = new Map<string, string>();
      style: Record<string, unknown> = { setProperty: () => {}, removeProperty: () => {} };
      checked = false;
      disabled = false;
      value = "";
      type = "";
      constructor(tag: string, doc: DocStub, public namespaceURI = "http://www.w3.org/1999/xhtml") { super(1, tag.toUpperCase(), doc); this.tagName = tag.toUpperCase(); }
      get className() { return this.attrs.get("class") ?? ""; }
      set className(v: string) { this.attrs.set("class", v); }
      setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === "disabled") this.disabled = true; if (k === "type") this.type = String(v); }
      removeAttribute(k: string) { this.attrs.delete(k); if (k === "disabled") this.disabled = false; if (k === "type") this.type = ""; }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      addEventListener() {}
      removeEventListener() {}
      findAll(p: (el: ElStub) => boolean): ElStub[] {
        const out: ElStub[] = [];
        const walk = (n: NodeStub) => { if (n instanceof ElStub && p(n)) out.push(n); for (const c of n.childNodes) walk(c); };
        walk(this);
        return out;
      }
    }
    class DocStub extends NodeStub {
      documentElement: ElStub;
      body: ElStub;
      defaultView: Record<string, unknown> | null = null;
      constructor() {
        super(9, "#document", null);
        this.ownerDocument = this;
        this.documentElement = new ElStub("html", this);
        this.body = new ElStub("body", this);
        this.documentElement.appendChild(this.body);
        this.appendChild(this.documentElement);
      }
      createElement(t: string) { return new ElStub(t, this); }
      createElementNS(ns: string, t: string) { return new ElStub(t, this, ns); }
      createTextNode(t: string) { return new NodeStub(3, "#text", this, String(t)); }
      createComment(t: string) { return new NodeStub(8, "#comment", this, String(t)); }
      addEventListener() {}
      removeEventListener() {}
    }
    const g = globalThis as Record<string, unknown>;
    const domKeys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
    const savedDom = new Map<string, unknown>();
    for (const k of domKeys) if (k in g) savedDom.set(k, g[k]);
    class IFrameStub extends ElStub {}
    const doc = new DocStub();
    const win = { document: doc, innerWidth: 1280, innerHeight: 800, Node: NodeStub, Element: ElStub, HTMLElement: ElStub, HTMLIFrameElement: IFrameStub, addEventListener: () => {}, removeEventListener: () => {} };
    doc.defaultView = win;
    Object.assign(g, { window: win, document: doc, Node: NodeStub, Element: ElStub, HTMLElement: ElStub, HTMLIFrameElement: IFrameStub, IS_REACT_ACT_ENVIRONMENT: true });
    try {
      let discoverCalls = 0;
      let swapped = false;
      let saveCalls = 0;
      const liveBridge: UiBridge = {
        ...stubBridge,
        invoke: async <T,>(method: string) => {
          if (method === "harnesses.discover") {
            discoverCalls++;
            return {
              adapters: [{ targetId: "demo-cli", displayName: "Demo CLI", kind: "cli" }],
              discovered: [{
                targetId: "demo-cli",
                displayName: "Demo CLI",
                kind: "cli",
                entryPath: "/opt/bin/demo-cli",
                resolvedEntry: swapped ? "/opt/bin/untrusted-cli" : "/opt/bin/v1/demo-cli",
                version: "1.0.0",
                available: true,
                registeredId: null,
              }],
            } as T;
          }
          if (method === "harnesses.save") {
            saveCalls++;
            const err = new Error("mismatch") as Error & { code: string; details: Record<string, unknown> };
            err.code = "FAILED_PRECONDITION";
            err.details = {
              code: "HARNESS_PATH_MISMATCH",
              expectedResolvedEntry: "/opt/bin/v1/demo-cli",
              actualResolvedEntry: "/opt/bin/untrusted-cli",
            };
            throw err;
          }
          return {} as T;
        },
      };
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      const rProps = (el: ElStub) => {
        const k = Object.keys(el).find((key) => key.startsWith("__reactProps$"));
        return k ? ((el as unknown as Record<string, unknown>)[k] as Record<string, unknown>) : undefined;
      };
      const flush = async () => {
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
      };
      const findCheckboxes = () =>
        doc.body.findAll((el) => el.tagName === "INPUT" && (el.type === "checkbox" || el.getAttribute("type") === "checkbox"));
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge: liveBridge,
            scrollbars: "native",
            children: createElement(mod.CatalogOnboardingWizard, {
              open: true,
              initialStep: 1,
              harnesses: [],
              adapters: [{ targetId: "demo-cli", displayName: "Demo CLI", kind: "cli" }],
              installedAdapterCount: 1,
              installedPageIds: new Set<string>(),
              onDismiss: () => {},
              onCompleteAndNavigate: () => {},
              onHarnessesChanged: () => {},
              onOpenPathManager: () => {},
              onOpenPlugins: () => {},
              onOpenGate: () => {},
            }),
          }),
        );
      });
      await flush();
      assert.equal(discoverCalls, 1);
      const checkbox1 = findCheckboxes()[0]!;
      const trustBtn1 = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "onboarding-trust-selected")[0]!;
      assert.equal(checkbox1.checked, true);
      assert.equal(trustBtn1.disabled, false);

      // Swap target externally, then click trust.
      swapped = true;
      await act(async () => {
        (rProps(trustBtn1)?.onClick as () => void)();
      });
      await flush();
      assert.equal(saveCalls, 1);
      assert.equal(discoverCalls, 1, "must not auto-rescan on HARNESS_PATH_MISMATCH");
      const checkboxAfterMismatch = findCheckboxes()[0]!;
      const trustBtnAfterMismatch = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "onboarding-trust-selected")[0]!;
      assert.equal(checkboxAfterMismatch.checked, false, "mismatched candidate must be unchecked");
      assert.equal(trustBtnAfterMismatch.disabled, true, "primary trust button must disable when all selected mismatched");
      const pathCodeBeforeRescan = doc.body.findAll((el) => el.getAttribute("data-candidate-path") !== null)[0]!;
      assert.equal(pathCodeBeforeRescan.textContent, "/opt/bin/v1/demo-cli");

      // Manual Rescan updates displayed path to /opt/bin/untrusted-cli, while keeping it unchecked!
      const rescanLabel = tr("sky.onboarding.rescan", "重新扫描");
      const rescanBtn = doc.body.findAll((el) => el.tagName === "BUTTON" && el.textContent.includes(rescanLabel))[0]!;
      await act(async () => {
        (rProps(rescanBtn)?.onClick as () => void)();
      });
      await flush();
      assert.equal(discoverCalls, 2);
      const pathCodeAfterRescan = doc.body.findAll((el) => el.getAttribute("data-candidate-path") !== null)[0]!;
      assert.equal(pathCodeAfterRescan.textContent, "/opt/bin/untrusted-cli");
      const checkboxAfterRescan = findCheckboxes()[0]!;
      assert.equal(checkboxAfterRescan.checked, false, "previously mismatched entry must remain unchecked after manual rescan until user explicitly checks it");

      // Explicit user re-check re-enables the primary trust button.
      await act(async () => {
        (rProps(checkboxAfterRescan)?.onChange as () => void)();
      });
      await flush();
      const checkboxAfterUserCheck = findCheckboxes()[0]!;
      const trustBtnAfterUserCheck = doc.body.findAll((el) => el.tagName === "BUTTON" && el.getAttribute("data-action") === "onboarding-trust-selected")[0]!;
      assert.equal(checkboxAfterUserCheck.checked, true);
      assert.equal(trustBtnAfterUserCheck.disabled, false);

      await act(async () => { root.unmount(); });
    } finally {
      for (const k of domKeys) {
        if (savedDom.has(k)) g[k] = savedDom.get(k);
        else delete g[k];
      }
    }
  } finally {
    i18n.set(prevLocale);
    await rm(tmpFile, { force: true });
  }
});
