import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_UI_PREFERENCES, EVALUATION_COMING_SOON_CODE, EVALUATION_FEATURE_MODE, HISTORIAN_COMING_SOON_CODE, HISTORIAN_FEATURE_MODE,
  SHELL_BOOKMARK_PAGE_IDS, TERMINAL_HOST_EVENTS, classifyHarnessInstallSource, disambiguateHarnessInstallations, formatContextWindowTokens,
  formatHarnessInstallName, isEvaluationFeatureEnabled, isHistorianFeatureEnabled, mergeHarnessCapabilities, nameDiscoveredHarnessInstallations,
  isPeriodicQuotaWindow, isValidQuotaBucket, normalizeModelFamilyBucket, projectExpiredPeriodicWindow, projectQuotaSnapshot,
  quotaAlertDedupKey, quotaScopeKey, registeredHarnessDisplayNames, resolveHarnessInstallGuide, resolveModelContextWindow, resolveSystemLocale,
  sanitizeUiPreferences, uiPreferencesEqual, validateAdapterInfo,
} from "@hikoo-core/ai-law-contracts";

test("installation names retain the outer app and the original package or volume source", () => {
  const names = { appBaseName: "Codex", cliName: "Codex CLI" };
  const app = "/Applications/ChatGPT.app/Contents/Resources/CodexCLI.app/Contents/MacOS/codex";
  const npmEntry = "/tools/node_modules/codex/bin/codex";
  const cli = { targetId: "codex-cli", entryPath: "/opt/homebrew/bin/codex", kind: "cli", version: "1.2.3", available: true,
    displayName: formatHarnessInstallName(names, classifyHarnessInstallSource("/opt/homebrew/bin/codex", npmEntry)) };
  const bundled = { ...cli, entryPath: app, displayName: formatHarnessInstallName(names, classifyHarnessInstallSource(app)) };
  assert.deepEqual(nameDiscoveredHarnessInstallations([cli], names).map(row => row.displayName), ["Codex CLI"]);
  assert.deepEqual(nameDiscoveredHarnessInstallations([cli, bundled], names).map(row => row.displayName),
    ["Codex CLI (Homebrew)", "Codex (ChatGPT.app)"]);
  assert.equal(nameDiscoveredHarnessInstallations([{ ...cli, displayName: "Old discovery label" }], names)[0].displayName, "Codex CLI");
  assert.equal(nameDiscoveredHarnessInstallations([{ ...bundled, displayName: "Codex CLI (older app label)" }], names)[0].displayName,
    "Codex CLI (older app label)");
  assert.equal(classifyHarnessInstallSource("/usr/local/bin/codex", npmEntry).sourceLabel, "npm");
  assert.equal(classifyHarnessInstallSource("/Volumes/Work/bin/codex", npmEntry).sourceLabel, "/Volumes/Work");
  assert.equal(classifyHarnessInstallSource("/Users/example/Library/Application Support/Claude/claude-code/2.1.0/claude").appBundleName,
    "Claude.app");
});

test("duplicate installation names use distinguishable directories and stay safe to save", () => {
  const entries = ["/install/alpha/bin/cli", "/install/beta/bin/cli"].map(entryPath => ({
    targetId: "sample-cli", displayName: "Sample CLI", entryPath, version: "1.0.0",
  }));
  assert.deepEqual(disambiguateHarnessInstallations(entries).map(row => row.displayName),
    ["Sample CLI (alpha/bin)", "Sample CLI (beta/bin)"]);
  const names = disambiguateHarnessInstallations(entries.map(row => ({ ...row, displayName: "Sample\u2028" + "🚀".repeat(35) })));
  assert.equal(new Set(names.map(row => row.displayName)).size, entries.length);
  assert.ok(names.every(row => row.displayName.length <= 60 && !/[\p{Cc}\u2028\u2029]/u.test(row.displayName)));
});

test("duplicated automatic registration labels follow each actual installation source", () => {
  const names = registeredHarnessDisplayNames([
    { id: "one", name: "Codex CLI (Homebrew)", targetId: "codex-cli", entryPath: "/opt/homebrew/bin/codex" },
    { id: "two", name: "Codex CLI (Homebrew)", targetId: "codex-cli", entryPath: "/Volumes/Work/cli/codex" },
  ]);
  assert.deepEqual([...names], [["one", "Codex CLI (Homebrew)"], ["two", "Codex CLI (/Volumes/Work)"]]);
});

test("installation overrides narrow launch, managed accounts and gateway protocols", () => {
  const base = { openTui: true, tuiResume: true, openDesktop: true, openDesktopDirectory: true,
    supportedModelProtocols: ["openai-chat"], identityLogin: true };
  const restricted = mergeHarnessCapabilities(base, { openTui: false, openDesktop: false, identityLogin: false, supportedModelProtocols: [] });
  assert.deepEqual(restricted, {
    openTui: false, tuiResume: false, openDesktop: false, openDesktopDirectory: false, supportedModelProtocols: [], identityLogin: false,
  });
  assert.deepEqual(mergeHarnessCapabilities(restricted, { ...base, supportedModelProtocols: ["anthropic-messages"] }), restricted);
  assert.deepEqual(mergeHarnessCapabilities(base, { supportedModelProtocols: ["anthropic-messages", "openai-chat"] }).supportedModelProtocols,
    ["openai-chat"]);
  assert.equal(base.openTui, true);
});

test("historian defaults to coming soon and supports the enabled mode", () => {
  assert.equal(HISTORIAN_FEATURE_MODE, "coming-soon");
  assert.equal(HISTORIAN_COMING_SOON_CODE, "HISTORIAN_COMING_SOON");
  assert.equal(isHistorianFeatureEnabled(), false);
  assert.equal(isHistorianFeatureEnabled("enabled"), true);
  assert.equal(isHistorianFeatureEnabled("coming-soon"), false);
});

test("evaluation defaults to coming soon and supports the enabled mode", () => {
  assert.equal(EVALUATION_FEATURE_MODE, "coming-soon");
  assert.equal(EVALUATION_COMING_SOON_CODE, "EVALUATION_COMING_SOON");
  assert.equal(isEvaluationFeatureEnabled(), false);
  assert.equal(isEvaluationFeatureEnabled("enabled"), true);
  assert.equal(isEvaluationFeatureEnabled("coming-soon"), false);
});

test("deferred slots sit before feedback/settings in canonical bookmarks and saved evaluation pages migrate", () => {
  assert.deepEqual(SHELL_BOOKMARK_PAGE_IDS, [
    "written-chat", "written-secretary", "written-groups",
    "plugin-hikoo-library-of-ai", "plugin-hikoo-echoes-of-ai",
    "written-usage", "plugin-hikoo-gate-of-ai", "plugin-hikoo-path-of-ai",
    "written-templates", "plugin-hikoo-hand-of-ai",
    "market",
    "written-historian", "evaluation",
    "feedback", "settings",
  ]);
  for (const [lastPageId, expected] of [
    ["path-evaluation", "evaluation"],
    ["evaluation", "evaluation"],
    ["market", "market"],
    ["cli-workbench", "written-chat"],
    ["harness", "plugin-hikoo-path-of-ai"],
    ["plugin-hikoohq-path", "plugin-hikoo-path-of-ai"],
  ]) {
    const preferences = sanitizeUiPreferences({ lastPageId, showEvalDistillActions: true });
    assert.equal(preferences.lastPageId, expected);
    assert.equal(preferences.showEvalDistillActions, true);
  }
});

test("the legacy terminal preference remains valid and the host exposes terminal state events", () => {
  assert.equal(sanitizeUiPreferences({ defaultTerminalApp: "cli-workbench" }, { ...DEFAULT_UI_PREFERENCES, defaultTerminalApp: "auto" })
    .defaultTerminalApp, "cli-workbench");
  assert.deepEqual(TERMINAL_HOST_EVENTS, ["terminal.opened", "terminal.data", "terminal.exit", "terminal.state"]);
});

test("busy sends default to queue and preserve a valid saved mode", () => {
  const { busySendMode, ...legacy } = DEFAULT_UI_PREFERENCES;
  assert.equal(busySendMode, "queue");
  assert.equal(sanitizeUiPreferences(undefined, legacy).busySendMode, "queue");
  const saved = sanitizeUiPreferences({ busySendMode: "steer" });
  assert.equal(sanitizeUiPreferences({ busySendMode: "invalid" }, saved).busySendMode, "steer");
  const changed = sanitizeUiPreferences({ busySendMode: "interrupt" }, saved);
  assert.equal(changed.busySendMode, "interrupt");
  assert.equal(uiPreferencesEqual(saved, changed), false);
});

test("system languages normalize to Simplified Chinese or English", () => {
  for (const locale of ["zh", "zh-Hans", " ZH_cn ", "zh_TW.UTF-8"]) {
    assert.equal(resolveSystemLocale(locale), "zh-CN");
  }
  for (const locale of [undefined, "", "C.UTF-8", "ja-JP", "en-US"]) {
    assert.equal(resolveSystemLocale(locale), "en");
  }
});

test("save confirmation defaults to off and preserves an explicit opt-in", () => {
  const { confirmBeforeSave, ...legacyPreferences } = DEFAULT_UI_PREFERENCES;
  assert.equal(confirmBeforeSave, false);
  assert.equal(sanitizeUiPreferences(undefined).confirmBeforeSave, false);
  assert.equal(sanitizeUiPreferences({}, legacyPreferences).confirmBeforeSave, false);
  const enabled = sanitizeUiPreferences({ confirmBeforeSave: true });
  assert.equal(enabled.confirmBeforeSave, true);
  assert.equal(sanitizeUiPreferences({ theme: "night" }, enabled).confirmBeforeSave, true);
  assert.equal(sanitizeUiPreferences({ confirmBeforeSave: false }, enabled).confirmBeforeSave, false);
});

test("model context resolves normalized model names with specific families first", () => {
  for (const [model, tokens] of [
    [" $runtime|native|Anthropic/Claude-Sonnet-5-1 (1M) ", 1_000_000],
    ["claude-opus-5-1", 200_000], ["gemini-4-pro", 1_000_000],
    ["openai/gpt-5.2-codex(high)", 272_000], ["gpt-5.2", 400_000],
    ["gpt-4.1", 1_047_576], ["gpt-4o", 128_000], ["o4-mini", 200_000],
    ["deepseek-v4", 1_000_000], ["DeepSeek/DeepSeek-v4-pro", 1_000_000],
    ["deepseek-v3", 128_000], ["kimi-k3", 256_000],
    ["qwen3-coder-plus", 256_000], ["qwen3.5", 128_000], ["qwen4", 128_000],
    ["glm-4.5", 128_000], ["glm-5", 200_000], ["minimax-m4", 204_800],
    ["grok-3", 131_072], ["grok-4", 256_000],
    ["gpt-6.1-sol", undefined], ["invalid/vendor-model", undefined], ["  ", undefined],
  ]) assert.equal(resolveModelContextWindow(model), tokens, model);
});

test("context lengths display in decimal or binary units according to the token count", () => {
  for (const [tokens, label] of [
    [512, "512"], [128_000, "128K"], [131_072, "128K"], [200_000, "200K"],
    [204_800, "200K"], [262_144, "256K"], [272_000, "272K"],
    [1_000_000, "1M"], [1_047_576, "1M"], [1_048_576, "1M"], [1_500_000, "1.5M"],
    [undefined, null], [NaN, null], [Infinity, null], [0, null], [-1000, null],
  ]) assert.equal(formatContextWindowTokens(tokens), label, String(tokens));
});

test("periodic quota classification gives short windows and runtime errors precedence", () => {
  for (const key of ["5h", "7d", "30d", "1d", "daily", "weekly", "monthly", "spark-5h", "rpd", "tpd", "tpmonth"]) {
    assert.equal(isPeriodicQuotaWindow({ key }), true, key);
  }
  assert.equal(isPeriodicQuotaWindow({ key: "custom", windowMinutes: 60 }), true);
  assert.equal(isPeriodicQuotaWindow({ key: "5h", windowMinutes: 59 }), false);
  assert.equal(isPeriodicQuotaWindow({ key: "5h", windowMinutes: 300 }, "runtime-error"), false);
  assert.equal(isPeriodicQuotaWindow({ key: "10m" }), false);
  for (const key of ["rpm", "tpm", "text-itpm", "native_otpm"]) {
    assert.equal(isPeriodicQuotaWindow({ key, windowMinutes: 60 }), false, key);
  }
});

test("quota projection retains auxiliary windows and determines state from the text group", () => {
  const checkedAt = "2026-12-14T00:00:00Z";
  const resetsAt = "2026-12-14T01:00:00Z";
  const image = { key: "image-7d", group: "image", usedPercent: 100 };
  const snapshot = { scope: "gateway", scopeId: "grouped", checkedAt, source: "adapter-query", state: "low",
    rateLimited: true, paidCreditsFallback: true, resetsAt, windows: [
      { key: "text-5h", group: "text", usedPercent: 100, resetsAt }, image,
    ] };
  const now = Date.parse(resetsAt);
  const result = projectQuotaSnapshot(snapshot, now);
  assert.equal(result.state, "ok");
  assert.deepEqual(result.windows, [{ key: "text-5h", group: "text", usedPercent: 0, resetElapsed: true }, image]);
  assert.equal(result.paidCreditsFallback, undefined);
  assert.equal(result.rateLimited, undefined);
  assert.equal(projectQuotaSnapshot(snapshot, now - 1).rateLimited, true);
  const unsupported = { ...snapshot, state: "unsupported" };
  assert.deepEqual(projectQuotaSnapshot(unsupported, now), unsupported);
});

test("quota projection clears a rate-limit marker when a window resets and state recovers", () => {
  const checkedAt = "2026-12-14T00:00:00Z";
  const reset = "2026-12-14T01:00:00Z";
  const snapshot = { scope: "gateway", scopeId: "provider", checkedAt, source: "adapter-query", state: "low",
    rateLimited: true, windows: [{ key: "5h", usedPercent: 82, resetsAt: reset }] };
  const result = projectQuotaSnapshot(snapshot, Date.parse(reset));
  assert.equal(result.state, "ok");
  assert.equal(result.rateLimited, undefined);
});

test("native quota model families use explicit names and provider prefixes at word boundaries", () => {
  for (const [model, bucket] of [
    [" Gemini-4-neon-xhigh ", "gemini"], ["models/google/imagen-4", "gemini"], ["google/custom-v1", "gemini"],
    ["claude-opus-5-5-high", "claude"], ["anthropic/custom", "claude"], ["google/claude-haiku", "claude"],
    ["openai/private", "openai"], ["models/o4-mini", "openai"], ["o1", "openai"], ["codex_2026", "openai"],
    ["deepseek/custom", "deepseek"], ["deepseek-v4", "deepseek"],
    ["fo1-catalog", "other"], ["gpto4", "other"], ["other-geminix", "other"],
    ["  ", undefined], [undefined, undefined], [null, undefined],
  ]) assert.equal(normalizeModelFamilyBucket(model), bucket, String(model));
});

test("quota scope and alert keys keep the shared format and distinguish model buckets", () => {
  assert.equal(quotaScopeKey({ scope: "harness", id: "local" }), "harness:local");
  assert.equal(quotaScopeKey({ scope: "harness", id: "local", bucket: "gemini" }), "harness:local:gemini");
  const alert = { scope: "harness", scopeId: "local", level: "exhausted", now: new Date("2026-01-01") };
  assert.equal(quotaAlertDedupKey(alert), "harness:local:balance:2026-01-01:exhausted");
  assert.equal(quotaAlertDedupKey({ ...alert, bucket: "claude" }), "harness:local:claude:balance:2026-01-01:exhausted");
  assert.equal(isValidQuotaBucket("custom-v2_1"), true);
  assert.equal(isValidQuotaBucket("harness:other"), false);
});

test("adapter install guides preserve legacy strings and validate optional English translations", () => {
  const adapter = { targetId: "fixture-cli", displayName: "Fixture CLI", cliVersionRange: "*", kind: "cli",
    loginSharing: "relogin", capabilities: { detect: true } };
  const legacy = { summary: "安装工具", downloadUrl: "https://example.test/download", steps: ["登录账户"] };
  const parse = installGuide => validateAdapterInfo({ ...adapter, installGuide }).installGuide;
  assert.deepEqual(parse(legacy), legacy);
  const translated = { ...legacy, summaryEn: "Install the tool", stepsEn: ["Sign in"] };
  assert.deepEqual(parse(translated), translated);
  assert.deepEqual(resolveHarnessInstallGuide(legacy, "en"), legacy);
  assert.deepEqual(resolveHarnessInstallGuide(translated, "zh-CN"), translated);
  assert.deepEqual(resolveHarnessInstallGuide(translated, "en-US"),
    { ...translated, summary: translated.summaryEn, steps: translated.stepsEn });
  assert.deepEqual(resolveHarnessInstallGuide({ ...legacy, stepsEn: translated.stepsEn }, "en").steps, translated.stepsEn);
  assert.equal(resolveHarnessInstallGuide({ ...legacy, summaryEn: translated.summaryEn }, "en").steps, legacy.steps);
  for (const invalid of [{ summaryEn: "en\nline" }, { summaryEn: "a".repeat(201) }, { stepsEn: [] },
    { stepsEn: ["one", "two", "three", "four", "five"] }, { stepsEn: ["bad\nline"] }]) {
    assert.throws(() => parse({ ...legacy, ...invalid }), { code: "INVALID_ARGUMENT" });
  }
});

test("adapter info accepts a declared quota bucket mode and legacy metadata", () => {
  const adapter = { targetId: "native-test", displayName: "Native test", cliVersionRange: "*", kind: "desktop",
    loginSharing: "relogin", capabilities: { detect: true } };
  assert.deepEqual(validateAdapterInfo(adapter).capabilities, adapter.capabilities);
  for (const quotaBuckets of ["shared", "model-family"]) {
    assert.equal(validateAdapterInfo({ ...adapter, capabilities: { detect: true, quotaBuckets } }).capabilities.quotaBuckets, quotaBuckets);
  }
  assert.throws(() => validateAdapterInfo({ ...adapter, capabilities: { detect: true, quotaBuckets: "per-model" } }),
    { code: "INVALID_ARGUMENT" });
});

test("adapter info accepts only booleans for an optional context window capability", () => {
  const adapter = { targetId: "native-test", displayName: "Native test", cliVersionRange: "*", kind: "cli",
    loginSharing: "relogin", capabilities: { detect: true } };
  for (const contextWindowOverride of [undefined, true, false]) {
    const capabilities = { ...adapter.capabilities, contextWindowOverride };
    assert.equal(validateAdapterInfo({ ...adapter, capabilities }).capabilities.contextWindowOverride, contextWindowOverride);
  }
  assert.throws(() => validateAdapterInfo({ ...adapter, capabilities: { detect: true, contextWindowOverride: "true" } }),
    { code: "INVALID_ARGUMENT" });
});

test("adapter info accepts ordered managed login methods and legacy metadata", () => {
  const parse = authMethods => validateAdapterInfo({ targetId: "native-test", displayName: "Native test",
    cliVersionRange: "*", kind: "cli", loginSharing: "relogin", capabilities: { detect: true, authMethods } });
  for (const authMethods of [undefined, ["browser", "device-code"], ["terminal"]]) {
    assert.deepEqual(parse(authMethods).capabilities.authMethods, authMethods);
  }
  for (const invalid of [[], ["browser", "browser"], ["invalid"], "browser", ["browser", ,]]) {
    assert.throws(() => parse(invalid), { code: "INVALID_ARGUMENT" });
  }
});

test("adapter info checks the optional native command contract", () => {
  const parse = nativeCommands => validateAdapterInfo({ targetId: "native-test", displayName: "Native test",
    cliVersionRange: "*", kind: "cli", loginSharing: "relogin", capabilities: { detect: true, nativeCommands } });
  const command = { name: "review:security-v2.1", dispatch: "rpc", description: "Review changes", argHint: "[base]", source: "project" };
  for (const commands of [undefined, [], [command, { name: "help", dispatch: "prompt" }]]) {
    assert.deepEqual(parse(commands).capabilities.nativeCommands, commands);
  }
  for (const commands of [null, {}, [null], Array(1), [command, { ...command, name: command.name.toUpperCase() }]]) {
    assert.throws(() => parse(commands), { code: "INVALID_ARGUMENT" });
  }
  for (const patch of [
    ...["", "/review", "review/set", " review", "re\u0085view", "x".repeat(129)].map(name => ({ name })),
    { dispatch: undefined }, { dispatch: "send" }, { description: "first\nsecond" }, { description: " " },
    { argHint: null }, { argHint: "two\u2028lines" }, { source: "workspace" },
  ]) assert.throws(() => parse([{ ...command, ...patch }]), { code: "INVALID_ARGUMENT" });
});

test("an elapsed cycle preserves its identity and restores only the window's declared capacity", () => {
  const observed = Object.freeze({
    key: "spark-5h", label: "Spark", poolId: "spark", group: "text", models: ["spark"],
    windowMinutes: 300, unit: "requests", usedPercent: 100, remaining: 0,
    resetsAt: "2026-01-01T05:00:00Z",
  });
  const { remaining, resetsAt, ...metadata } = observed;
  const reset = projectExpiredPeriodicWindow({ ...observed, limit: 50 });
  assert.deepEqual(reset, { ...metadata, limit: 50, remaining: 50, usedPercent: 0, resetElapsed: true });
  assert.deepEqual(projectExpiredPeriodicWindow(reset), reset);
  assert.deepEqual(projectExpiredPeriodicWindow(observed), { ...metadata, usedPercent: 0, resetElapsed: true });
  assert.deepEqual(projectExpiredPeriodicWindow({ ...observed, limit: 0 }), {
    ...metadata, limit: 0, usedPercent: 0, resetElapsed: true,
  });
});
