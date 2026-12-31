import * as assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  SHELL_NODE_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  VortexError,
  alreadyExists,
  failedPrecondition,
  forbidden,
  invalidArgument,
  notFound,
  type RuntimeTargetSnapshot,
  type ShellHostBridge,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import {
  createNodeScopedBridge,
  createShellUiBridge,
  detectOperatorPlatform,
  formatHikooHomeDisplay,
  isMobileCompactViewport,
  isOperatorMacPlatform,
  NodeScopedBridgeProvider,
  resolveViewportTier,
  UiBridgeProvider,
  useOperatorIsMac,
  useShellCapabilities,
  useUiBridge,
  useUiEvent,
  useUiPreferences,
} from "./bridge.js";
import { createDialogStack } from "./dialog-stack.js";
import {
  expandDirectoryTilde,
  normalizePastedDirectoryPath,
  validateDirectoryPathFormat,
} from "./inputs.js";
import { applyUiPreferences } from "../theme.js";
import { i18n } from "../i18n.js";
import { formatVortexError, formatVortexErrorDetail } from "./errors.js";
import { formatHarnessUnavailableError, resolveHarnessEntryHint } from "./harness-detail.js";
import { applyTurnEventToLiveTurn, transcriptFoldKey } from "./SessionTranscriptView.js";

const prefs: UiPreferences = {
  locale: "zh-CN",
  theme: "day",
  density: "compact",
  motion: "system",
};

test("createShellUiBridge degrades cleanly when absent and strips Electron views", async () => {
  assert.equal(createShellUiBridge(null), null);
  assert.equal(createShellUiBridge(undefined), null);

  const raw: ShellHostBridge = {
    platform: "darwin",
    invoke: async <T,>(method: string) => ({ method }) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => "/tmp/project",
    chooseDirectoryTarget: async () => ({
      path: "/tmp/project",
      dev: "1",
      ino: "2",
      parentDev: "1",
      parentIno: "1",
    }),
    chooseFile: async () => ["/tmp/a.txt"],
    openExternal: async () => undefined,
    views: {
      mount: async () => ({ id: "v", url: "http://localhost" }),
      setBounds: async () => undefined,
      show: async () => undefined,
      hide: async () => undefined,
      dispose: async () => undefined,
      capture: async () => null,
    },
  };

  const bridge = createShellUiBridge(raw)!;
  assert.equal(bridge.nodeId, "local");
  assert.equal(bridge.platform, "darwin");
  assert.equal("nativePreviewView" in bridge, false);
  assert.equal(createShellUiBridge({ ...raw, nativePreviewView: false })?.nativePreviewView, false);
  assert.equal(createShellUiBridge({ ...raw, nativePreviewView: true })?.nativePreviewView, true);
  assert.equal("views" in bridge, false);
  assert.deepEqual(await bridge.invoke("ping"), { method: "ping" });
  assert.equal(await bridge.chooseDirectory?.(), "/tmp/project");
  assert.deepEqual(await bridge.chooseDirectoryTarget?.(), {
    path: "/tmp/project",
    dev: "1",
    ino: "2",
    parentDev: "1",
    parentIno: "1",
  });

  // Bridge without optional host directory dialog omits chooseDirectory & chooseDirectoryTarget cleanly.
  const remoteRaw = {
    ...raw,
    chooseDirectory: undefined,
    chooseDirectoryTarget: undefined,
  } as unknown as ShellHostBridge;
  const remoteBridge = createShellUiBridge(remoteRaw)!;
  assert.equal(remoteBridge.chooseDirectory, undefined);
  assert.equal(remoteBridge.chooseDirectoryTarget, undefined);
});

test("resolveViewportTier maps mobile/tablet/desktop breakpoints and protects wide short desktop panes", () => {
  // Single-arg backward compatibility
  assert.equal(resolveViewportTier(375), "mobile");
  assert.equal(resolveViewportTier(768), "mobile");
  assert.equal(resolveViewportTier(769), "tablet");
  assert.equal(resolveViewportTier(1023), "tablet");
  assert.equal(resolveViewportTier(1024), "desktop");

  // Portrait & landscape phone (e.g. Redmi K60 Ultra 904x406dp, iPhone Pro Max 956x440dp)
  assert.equal(isMobileCompactViewport(406, 904, false), true);
  assert.equal(resolveViewportTier(406, 904, false), "mobile");
  assert.equal(isMobileCompactViewport(904, 406, false), true);
  assert.equal(resolveViewportTier(904, 406, false), "mobile");
  assert.equal(resolveViewportTier(956, 440, false), "mobile");
  assert.equal(resolveViewportTier(1024, 540, false), "mobile");

  // 001 §4.2 mandatory negative case: desktop Electron pane shortened by terminal dock (1180x420) must stay desktop
  assert.equal(isMobileCompactViewport(1180, 420, false), false);
  assert.equal(resolveViewportTier(1180, 420, false), "desktop");
  assert.equal(resolveViewportTier(1280, 800, false), "desktop");
  assert.equal(resolveViewportTier(1440, 900, false), "desktop");
  assert.equal(resolveViewportTier(900, 600, false), "tablet");

  // Capacitor mobile shell honors short height even above 1024px width
  assert.equal(isMobileCompactViewport(1180, 420, true), true);
  assert.equal(resolveViewportTier(1180, 420, true), "mobile");
});

test("createNodeScopedBridge passes shell.setMobileDetailState and shell.mobileDetail.changed directly to host bridge", async () => {
  const invoked: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const subscribedTopics: string[] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const baseBridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      invoked.push({ method, params });
      return { active: true } as T;
    },
    onEvent: (topic, fn) => {
      subscribedTopics.push(topic);
      listeners.set(topic, fn);
      return () => listeners.delete(topic);
    },
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
  };
  const target: RuntimeTargetSnapshot = {
    kind: "remote",
    hostId: "hk_host_remote",
    hostAlias: "Remote",
    platform: "linux",
    status: "connected",
  };
  const { bridge: scoped } = createNodeScopedBridge(baseBridge, target);
  await scoped.invoke("shell.setMobileDetailState", { active: true, pageId: "written-chat" });
  assert.deepEqual(invoked, [
    { method: "shell.setMobileDetailState", params: { active: true, pageId: "written-chat" } },
  ]);

  const received: unknown[] = [];
  const unsub = scoped.onEvent("shell.mobileDetail.changed", (payload) => received.push(payload));
  assert.deepEqual(subscribedTopics, ["shell.mobileDetail.changed"]);
  listeners.get("shell.mobileDetail.changed")?.({ active: true, pageId: "written-chat" });
  assert.deepEqual(received, [{ active: true, pageId: "written-chat" }]);
  unsub();
});

test("formatVortexError maps standard VortexError codes, Zod issues, and domain overrides", () => {
  const exists = formatVortexError(alreadyExists("Skill already exists: demo"));
  assert.match(exists, /同名项目已存在/);
  assert.doesNotMatch(exists, /Skill already exists: demo/);

  const internalFetch = formatVortexError(new VortexError("INTERNAL", "fetch failed"));
  assert.match(internalFetch, /这次操作没能完成/);
  assert.doesNotMatch(internalFetch, /fetch failed|复制错误详情/i);

  const sysRefused = formatVortexError(new VortexError("INTERNAL", "Internal error.", { sysCode: "ECONNREFUSED" }));
  assert.match(sysRefused, /连接失败，本机对应的服务没有响应/);
  assert.doesNotMatch(sysRefused, /ECONNREFUSED|Internal error/i);

  // Item 2: narrow compatibility mappings for unmodified as-ai@6f3e3db (distinct inputs & copy)
  const rawMismatch = formatVortexError("VortexError: Workspace registration does not match.");
  assert.match(rawMismatch, /登记记录不一致/);
  assert.doesNotMatch(rawMismatch, /VortexError|Workspace registration/);
  const groupExists = formatVortexError(alreadyExists("Workspace already has a project group."));
  assert.match(groupExists, /已绑定其他项目组.*更换工作区/);
  assert.notEqual(groupExists, exists);

  // Item 3: Chinese primary messages only allow explicit whitelisted sources, never CJK-in-path English errors or native TypeError
  const missingCjkRoot = formatVortexError(notFound("Workspace rootPath does not exist: /Users/alice/研发项目"));
  assert.equal(missingCjkRoot, "未找到对应记录");
  assert.doesNotMatch(missingCjkRoot, /Workspace|rootPath|\/Users\/|研发项目/);
  const missingCjkDetail = formatVortexErrorDetail(notFound("Workspace rootPath does not exist: /Users/alice/研发项目"));
  assert.match(missingCjkDetail, /NOT_FOUND · Workspace rootPath does not exist: \[LOCAL_PATH\]/);

  const whitelistedZh = formatVortexError(failedPrecondition("请先启用成员并恢复项目组。", { userFacing: true }));
  assert.equal(whitelistedZh, "请先启用成员并恢复项目组。");
  const unwhitelistedZh = formatVortexError(failedPrecondition("发送失败（ECONNREFUSED 127.0.0.1:4312）"));
  assert.doesNotMatch(unwhitelistedZh, /ECONNREFUSED/);

  const nativeTypeError = formatVortexError(new TypeError("Cannot read properties of undefined (reading 'foo')"));
  assert.match(nativeTypeError, /这次操作没能完成/);
  assert.doesNotMatch(nativeTypeError, /Cannot read properties|TypeError/);

  assert.match(
    formatVortexError(failedPrecondition("Not authorized", { code: "MACOS_PERMISSION_DENIED" })),
    /系统设置 → 隐私与安全性.*辅助功能/,
  );
  assert.match(
    formatVortexError(failedPrecondition("Unsupported", { code: "CLI_UNSUPPORTED", engineName: "Codex" })),
    /Codex 启动失败.*身份/,
  );
  assert.match(
    formatVortexError(failedPrecondition("Unverified", { code: "DELIVERY_UNVERIFIED", memberName: "Sol1" })),
    /消息可能已发给 Sol1.*确认没收到再重发/,
  );
  assert.match(
    formatVortexError(failedPrecondition("Incompatible Throne protocol.", { code: "PROTOCOL_INCOMPATIBLE" })),
    /旧版 Hikoo 后台服务.*退出 Hikoo 与后台服务/,
  );
  assert.match(
    formatVortexError(new Error("Host bridge (__vortexShell) is unavailable.")),
    /页面暂时无法连接 Hikoo 后台服务/,
  );
  assert.doesNotMatch(
    formatVortexError(new Error("Host bridge (__vortexShell) is unavailable.")),
    /__vortexShell/,
  );
  assert.match(formatVortexError(new Error("fetch failed")), /网络请求失败/);
  assert.doesNotMatch(formatVortexError(new Error("fetch failed")), /fetch failed/i);
  assert.match(formatVortexError(new Error("Unexpected token '<', \"<html>\" is not valid JSON")), /返回的数据格式异常/);
  assert.match(formatVortexError(new Error("TypeError: Cannot read properties of undefined")), /这次操作没能完成/);
  assert.doesNotMatch(formatVortexError(new Error("TypeError: Cannot read properties of undefined")), /TypeError/);

  const detail = formatVortexErrorDetail(
    new VortexError("INTERNAL", "Bearer secret-token-123 /Users/alice/private/key.pem\n    at foo.ts:1:1", { sysCode: "ECONNREFUSED" }),
  );
  assert.match(detail, /INTERNAL · ECONNREFUSED/);
  assert.match(detail, /Bearer \[REDACTED\]/);
  assert.match(detail, /\[LOCAL_PATH\]/);
  assert.doesNotMatch(detail, /secret-token-123|\/Users\/alice|at foo\.ts/);

  // Item 4: redact named OAuth/API credentials in both query/kv and JSON formats while preserving field names
  const oauthDetail = formatVortexErrorDetail(
    new Error("oauth callback access_token=测试占位值&token=abc123 secret:my-sec password=\"pw 99\" api_key=key_val"),
  );
  assert.match(oauthDetail, /access_token=\*\*\*/);
  assert.match(oauthDetail, /token=\*\*\*/);
  assert.match(oauthDetail, /secret:\*\*\*/);
  assert.match(oauthDetail, /password=\*\*\*/);
  assert.match(oauthDetail, /api_key=\*\*\*/);
  assert.doesNotMatch(oauthDetail, /测试占位值|abc123|my-sec|pw 99|key_val/);

  const oauthJsonDetail = formatVortexErrorDetail(
    new Error('OAuth response {"access_token":"测试占位值","refresh_token": "rt-secret-99","id_token":"idt-77"}'),
  );
  assert.match(oauthJsonDetail, /"access_token":"\*\*\*"/);
  assert.match(oauthJsonDetail, /"refresh_token": "\*\*\*"/);
  assert.match(oauthJsonDetail, /"id_token":"\*\*\*"/);
  assert.doesNotMatch(oauthJsonDetail, /测试占位值|rt-secret-99|idt-77/);

  const zodErr = invalidArgument("Invalid parameters", {
    issues: [
      { path: "name", message: "Required" },
      { path: "rootPath", message: "Must be absolute" },
    ],
  });
  const formattedZod = formatVortexError(zodErr);
  assert.match(formattedZod, /参数无效/);
  assert.match(formattedZod, /name: 必填项不能为空；rootPath: 内容格式不符合要求/);
  assert.doesNotMatch(formattedZod, /Must be absolute/);
  i18n.set("en");
  try {
    assert.match(formatVortexError(zodErr), /rootPath: Must be absolute/);
  } finally {
    i18n.set("zh-CN");
  }

  const precond = failedPrecondition("Unconfirmed", { code: "GATEWAY_UNCONFIRMED" });
  assert.equal(
    formatVortexError(precond, { GATEWAY_UNCONFIRMED: "请先在网关页签认目标地址。" }),
    "请先在网关页签认目标地址。",
  );
  assert.equal(
    formatVortexError(alreadyExists("dup"), { ALREADY_EXISTS: "工作区标识已存在。" }),
    "工作区标识已存在。",
  );
  assert.equal(formatVortexError(new Error("Plain failure")), "Plain failure");

  const notExec = invalidArgument("Not executable", { code: "ENTRY_NOT_EXECUTABLE" });
  assert.match(formatVortexError(notExec), /无法作为 AI 引擎启动/);
  assert.match(formatVortexError(notExec), /\.app/);
  assert.match(formatVortexError(notExec), /（错误编号 HN-\d{4}）$/);
  assert.match(formatVortexErrorDetail(notExec), /^HN-\d{4} · INVALID_ARGUMENT · ENTRY_NOT_EXECUTABLE/);
  assert.equal(
    formatVortexError(notExec, { ENTRY_NOT_EXECUTABLE: "自定义不可执行提示" }),
    "自定义不可执行提示",
  );

  const cliHint = resolveHarnessEntryHint({ kind: "cli" });
  const desktopHint = resolveHarnessEntryHint({ kind: "desktop" });
  assert.match(cliHint.hint, /CLI 引擎/);
  assert.match(cliHint.placeholder, /^\//);
  assert.match(desktopHint.hint, /桌面端引擎/);
  assert.match(desktopHint.placeholder, /\.app$/);
  assert.match(formatHarnessUnavailableError("Raw failure", "ENTRY_NOT_EXECUTABLE"), /无法作为 AI 引擎启动/);
  assert.equal(formatHarnessUnavailableError("Custom error", "UNKNOWN_CODE"), "Custom error");
  const prevLocale = i18n.get();
  try {
    i18n.set("en");
    assert.match(formatHarnessUnavailableError("Raw failure", "ENTRY_NOT_EXECUTABLE"), /cannot be launched as an AI engine/i);
    assert.match(
      formatVortexError(failedPrecondition("Workspace registration does not match.", { code: "WORKSPACE_NOT_FOUND" })),
      /does not match its registration/i,
    );
    assert.match(
      formatVortexError(failedPrecondition("Workspace not found.", { code: "WORKSPACE_NOT_FOUND" })),
      /Workspace not found/i,
    );
    assert.doesNotMatch(formatVortexError(new VortexError("INTERNAL", "fetch failed")), /fetch failed|copy the error details/i);
    assert.match(
      formatVortexError(failedPrecondition("Protocol mismatch", { code: "PROTOCOL_INCOMPATIBLE" })),
      /Quit Hikoo & Background Service/i,
    );
  } finally {
    i18n.set(prevLocale);
  }

  const wsMismatch = formatVortexError(
    failedPrecondition("Workspace registration does not match.", { code: "WORKSPACE_NOT_FOUND" }),
  );
  assert.match(wsMismatch, /工作区目录与登记记录不一致/);
  assert.doesNotMatch(wsMismatch, /Workspace registration does not match/);
  assert.match(
    formatVortexError(failedPrecondition("Workspace not found.", { code: "WORKSPACE_NOT_FOUND" })),
    /未找到对应工作区/,
  );
  assert.match(formatVortexError(failedPrecondition("Login required", { code: "LOGIN_REQUIRED" })), /身份/);
  assert.match(
    formatVortexError(failedPrecondition("Harness missing", { code: "HARNESS_UNAVAILABLE" })),
    /AI 引擎当前不可用/,
  );
  assert.equal(
    formatVortexError(failedPrecondition("Workspace registration does not match.", { code: "WORKSPACE_NOT_FOUND" }), {
      WORKSPACE_NOT_FOUND: "自定义覆盖文案",
    }),
    "自定义覆盖文案",
  );
});

test("applyTurnEventToLiveTurn merges deltas/tools by callId and keeps stable fold keys", () => {
  let live = applyTurnEventToLiveTurn(null, { type: "turn-started", messageId: "m-1" });
  live = applyTurnEventToLiveTurn(live, { type: "reasoning-delta", messageId: "m-1", delta: "plan " });
  live = applyTurnEventToLiveTurn(live, { type: "reasoning-delta", messageId: "m-1", delta: "ok" });
  live = applyTurnEventToLiveTurn(live, {
    type: "tool-update",
    messageId: "m-1",
    callId: "c-1",
    name: "Bash",
    status: "running",
    input: "ls",
  });
  live = applyTurnEventToLiveTurn(live, {
    type: "tool-update",
    messageId: "m-1",
    callId: "c-1",
    name: "Bash",
    status: "completed",
    output: "done",
  });
  live = applyTurnEventToLiveTurn(live, { type: "text-delta", messageId: "m-1", delta: "hello" });
  live = applyTurnEventToLiveTurn(live, { type: "notice", messageId: "steer-1", level: "info", code: "STEER_ACCEPTED", text: "steered" });

  assert.equal(live?.messageId, "m-1");
  assert.equal(live?.parts.length, 4);
  assert.deepEqual(live?.parts[0], { type: "reasoning", text: "plan ok" });
  assert.deepEqual(live?.parts[1], {
    type: "tool",
    callId: "c-1",
    name: "Bash",
    status: "completed",
    input: "ls",
    output: "done",
  });
  assert.deepEqual(live?.parts[2], { type: "text", text: "hello" });
  assert.deepEqual(live?.parts[3], { type: "notice", level: "info", code: "STEER_ACCEPTED", text: "steered" });
  assert.equal(transcriptFoldKey("m-1", live!.parts[1], 1), "m-1:tool:c-1");
  assert.equal(transcriptFoldKey("m-1", live!.parts[0], 0), "m-1:reasoning:0");
});

test("applyUiPreferences preserves data-sp-frame on partial preference updates (M8-3)", () => {
  const dataset: Record<string, string> = {};
  const prevWin = (globalThis as Record<string, unknown>).window;
  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).window = {};
  (globalThis as Record<string, unknown>).document = { documentElement: { dataset } };
  try {
    applyUiPreferences({ windowFrame: "borderless" });
    assert.equal(dataset.spFrame, "borderless");
    applyUiPreferences({ theme: "night" });
    assert.equal(dataset.spFrame, "borderless");
    applyUiPreferences({ windowFrame: "book" });
    assert.equal(dataset.spFrame, "book");
    applyUiPreferences({ transcriptLayout: "editorial" });
    assert.equal(dataset.spTranscriptLayout, "editorial");
    applyUiPreferences({ theme: "day" });
    assert.equal(dataset.spTranscriptLayout, "editorial");
    applyUiPreferences({ transcriptLayout: "bubble" });
    assert.equal(dataset.spTranscriptLayout, "bubble");
  } finally {
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWin;
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDoc;
  }
});

test("createShellUiBridge uses invokeEnvelope to restore error code/details while legacy invoke stays readable (P2-1/P2-2)", async () => {
  const raw: ShellHostBridge = {
    platform: "darwin",
    invokeEnvelope: async () => ({
      ok: false,
      error: { code: "CONFLICT", message: "Upstream updated", details: { code: "UPSTREAM_CHANGED", currentDigest: "abc" } },
    }),
    invoke: async () => { throw new Error("Upstream updated"); },
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
  };
  const bridge = createShellUiBridge(raw)!;
  await assert.rejects(bridge.invoke("market.update"), (err: unknown) => {
    const e = err as Error & { code?: string; details?: Record<string, unknown> };
    assert.deepEqual([e.message, e.code, e.details?.code], ["Upstream updated", "CONFLICT", "UPSTREAM_CHANGED"]);
    assert.equal(formatVortexError(e, { UPSTREAM_CHANGED: "上游已更新，请先对比合并。" }), "上游已更新，请先对比合并。");
    return true;
  });
  await assert.rejects(raw.invoke("market.update"), (err: unknown) => {
    assert.equal(formatVortexError(err), "Upstream updated");
    return true;
  });
});

test("createShellUiBridge uses setPreferencesEnvelope to restore error code/details across contextBridge (#9)", async () => {
  const raw: ShellHostBridge = {
    platform: "darwin",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async () => { throw new Error("Protected folder"); },
    setPreferencesEnvelope: async (patch) => {
      if (patch.defaultWorkspacesDir?.includes(".hikoo")) {
        return {
          ok: false,
          error: {
            code: "INVALID_ARGUMENT",
            message: "Default workspaces directory cannot use a protected folder.",
            details: { code: "DEFAULT_WORKSPACES_DIR_INVALID", reason: "protected_path" },
          },
        };
      }
      return { ok: true, result: { ...prefs, ...patch } };
    },
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
  };
  const bridge = createShellUiBridge(raw)!;
  const saved = await bridge.setPreferences({ defaultWorkspacesDir: "/Users/alice/ws" });
  assert.equal(saved.defaultWorkspacesDir, "/Users/alice/ws");
  await assert.rejects(
    bridge.setPreferences({ defaultWorkspacesDir: "/Users/alice/.hikoo/ws" }),
    (err: unknown) => {
      const e = err as Error & { code?: string; details?: Record<string, unknown> };
      assert.equal(e.code, "INVALID_ARGUMENT");
      assert.equal(e.details?.code, "DEFAULT_WORKSPACES_DIR_INVALID");
      assert.equal(e.details?.reason, "protected_path");
      assert.equal(e.details?.userFacing, undefined);
      return true;
    },
  );
});

test("createShellUiBridge forwards optional homeDir and DirectoryPickerField helpers normalize/expand/validate paths (#A1)", () => {
  const baseRaw: ShellHostBridge = {
    platform: "darwin",
    homeDir: "/Users/alice 测",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
  };
  assert.equal(createShellUiBridge(baseRaw)?.homeDir, "/Users/alice 测");
  assert.equal(createShellUiBridge({ ...baseRaw, homeDir: undefined })?.homeDir, undefined);
  assert.equal(
    createShellUiBridge({ ...baseRaw, hikooHome: "/Volumes/Work/hikoo-sandbox" })?.hikooHome,
    "/Volumes/Work/hikoo-sandbox",
  );
  assert.equal(createShellUiBridge({ ...baseRaw, hikooHome: undefined })?.hikooHome, undefined);

  assert.equal(formatHikooHomeDisplay(undefined, "/Users/alice"), "~/.hikoo");
  assert.equal(formatHikooHomeDisplay("/Users/alice/.hikoo", "/Users/alice"), "~/.hikoo");
  assert.equal(formatHikooHomeDisplay("/Users/alice/.hikoo/", "/Users/alice/"), "~/.hikoo");
  assert.equal(formatHikooHomeDisplay("C:\\Users\\alice\\.hikoo\\", "C:\\Users\\alice\\"), "~/.hikoo");
  assert.equal(
    formatHikooHomeDisplay("/Volumes/Data/sandbox/hikoo-home/", "/Users/alice"),
    "/Volumes/Data/sandbox/hikoo-home",
  );
  assert.equal(formatHikooHomeDisplay("/tmp/custom-hikoo", undefined), "/tmp/custom-hikoo");

  assert.equal(normalizePastedDirectoryPath("  \"/Users/alice/my proj\"\n"), "/Users/alice/my proj");
  assert.equal(normalizePastedDirectoryPath(" '~/demo'\r\n"), "~/demo");
  assert.equal(normalizePastedDirectoryPath("/tmp/plain"), "/tmp/plain");

  assert.equal(expandDirectoryTilde("~/proj", "/Users/alice/"), "/Users/alice/proj");
  assert.equal(expandDirectoryTilde("~/proj", "/Users/alice 测"), "/Users/alice 测/proj");
  assert.equal(expandDirectoryTilde("~", "/Users/alice", false), "~");
  assert.equal(expandDirectoryTilde("~", "/Users/alice", true), "/Users/alice");
  assert.equal(expandDirectoryTilde("~\\work", "C:\\Users\\alice", false, "win32"), "C:\\Users\\alice\\work");
  assert.equal(expandDirectoryTilde("~\\work", "/Users/alice", false, "darwin"), "~\\work");
  assert.equal(expandDirectoryTilde("~\\work", "/Users/alice"), "~\\work");
  assert.equal(expandDirectoryTilde("~/proj", undefined), "~/proj");

  assert.equal(validateDirectoryPathFormat("", "/Users/alice", "darwin"), null);
  assert.equal(validateDirectoryPathFormat("/Users/alice/demo", "/Users/alice", "darwin"), null);
  assert.equal(validateDirectoryPathFormat("~/demo", "/Users/alice", "darwin"), null);
  assert.equal(validateDirectoryPathFormat("~/demo", undefined, "darwin"), null);
  assert.ok(validateDirectoryPathFormat("C:\\work\\repo", "/Users/alice", "darwin"));
  assert.ok(validateDirectoryPathFormat("~\\repo", "/Users/alice", "darwin"));
  assert.ok(validateDirectoryPathFormat("C:\\work\\repo", "/Users/alice"));
  assert.equal(validateDirectoryPathFormat("C:\\work\\repo", "C:\\Users\\alice", "win32"), null);
  assert.equal(validateDirectoryPathFormat("~\\repo", "C:\\Users\\alice", "win32"), null);
  assert.equal(validateDirectoryPathFormat("\\\\server\\share", "C:\\Users\\alice", "win32"), null);
  assert.ok(validateDirectoryPathFormat("/unix/only", "C:\\Users\\alice", "win32"));
  assert.equal(validateDirectoryPathFormat("C:\\work\\repo", undefined), null);
  assert.equal(validateDirectoryPathFormat("\\\\server\\share", undefined), null);
  assert.ok(validateDirectoryPathFormat("relative/path", "/Users/alice"));
  assert.ok(validateDirectoryPathFormat("/tmp/bad\0path", "/Users/alice"));
  assert.ok(validateDirectoryPathFormat("/tmp/line1\nline2", "/Users/alice"));
});

test("createShellUiBridge forwards getShellCapabilities & resolveAssetUrl and cross-platform Linux remote path validation works", async () => {
  const raw: ShellHostBridge = {
    platform: "linux",
    homeDir: "/home/ubuntu",
    hikooHome: "/home/ubuntu/.hikoo",
    nodeId: "hk_host_0123456789abcdef0123456789abcdef",
    getShellCapabilities: async () => ({
      container: "web",
      runtimeLocation: "remote",
      nativeFileDialog: false,
      nativeDirectoryTarget: false,
      nativeWindowControls: false,
      nativePreviewView: false,
      powerSaveBlocker: false,
    }),
    resolveAssetUrl: (url) =>
      url.startsWith("vortex://avatars/")
        ? `/__vortex__/hk_host_1/avatars/${url.slice("vortex://avatars/".length)}`
        : url,
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
  };

  const bridge = createShellUiBridge(raw)!;
  const caps = await bridge.getShellCapabilities?.();
  assert.equal(caps?.runtimeLocation, "remote");
  assert.equal(caps?.nativeFileDialog, false);
  assert.equal(
    bridge.resolveAssetUrl?.("vortex://avatars/cat.png"),
    "/__vortex__/hk_host_1/avatars/cat.png",
  );
  // Remote Linux node on macOS client: ~ expands to /home/ubuntu and Windows paths are rejected
  assert.equal(expandDirectoryTilde("~/workspaces/app", bridge.homeDir, false, bridge.platform), "/home/ubuntu/workspaces/app");
  assert.equal(validateDirectoryPathFormat("~/workspaces/app", bridge.homeDir, bridge.platform), null);
  assert.ok(validateDirectoryPathFormat("C:\\work\\repo", bridge.homeDir, bridge.platform));
  assert.match(
    formatVortexError(failedPrecondition("Blocked", { code: "REMOTE_SECRET_REVEAL_DISABLED" })),
    /远程读取明文密钥/,
  );
  // UX-6: localize missing engine adapter error in zh-CN & en
  const missingAdapterErr = invalidArgument("No registered adapter for claude-code-cli");
  assert.match(formatVortexError(missingAdapterErr), /未安装或未启用对应引擎适配器（claude-code-cli）/);
  i18n.set("en");
  try {
    assert.match(
      formatVortexError(missingAdapterErr),
      /No adapter plugin is installed or enabled for claude-code-cli/,
    );
  } finally {
    i18n.set("zh-CN");
  }
});

async function withMiniReactDom(
  run: (ctx: {
    document: {
      body: { appendChild: <T>(el: T) => T };
      createElement: (tag: string) => unknown;
    };
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const savedKeys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLIFrameElement", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const saved = new Map<string, unknown>();
  for (const k of savedKeys) if (k in g) saved.set(k, g[k]);

  class MiniNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: MiniDoc | null;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    nodeValue = "";
    constructor(t: number, n: string, d: MiniDoc | null, v = "") {
      this.nodeType = t;
      this.nodeName = n;
      this.ownerDocument = d;
      this.nodeValue = v;
    }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
    get lastChild(): MiniNode | null { return this.childNodes.at(-1) ?? null; }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    appendChild<T extends MiniNode>(c: T): T {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    insertBefore<T extends MiniNode>(c: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(c);
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = this.childNodes.indexOf(ref);
      c.parentNode = this;
      if (i < 0) this.childNodes.push(c);
      else this.childNodes.splice(i, 0, c);
      return c;
    }
    removeChild<T extends MiniNode>(c: T): T {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
      return c;
    }
  }
  class MiniEl extends MiniNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    dataset: Record<string, string> = {};
    style: Record<string, unknown> = { setProperty() {}, removeProperty() {}, getPropertyValue() { return ""; } };
    constructor(tag: string, d: MiniDoc) { super(1, tag.toUpperCase(), d); this.tagName = tag.toUpperCase(); }
    setAttribute() {}
    removeAttribute() {}
    getAttribute() { return null; }
    addEventListener() {}
    removeEventListener() {}
  }
  class MiniDoc extends MiniNode {
    documentElement: MiniEl;
    body: MiniEl;
    defaultView: Record<string, unknown> | null = null;
    constructor() {
      super(9, "#document", null);
      this.documentElement = new MiniEl("html", this);
      this.body = new MiniEl("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) { return new MiniEl(tag, this); }
    createTextNode(t: string) { return new MiniNode(3, "#text", this, t); }
    createComment(t: string) { return new MiniNode(8, "#comment", this, t); }
    addEventListener() {}
    removeEventListener() {}
  }
  class MiniIFrameEl extends MiniEl {}

  const doc = new MiniDoc();
  const win: Record<string, unknown> = {
    document: doc,
    Node: MiniNode,
    Element: MiniEl,
    HTMLElement: MiniEl,
    HTMLIFrameElement: MiniIFrameEl,
  };
  doc.defaultView = win;
  g.window = win;
  g.document = doc;
  g.Node = MiniNode;
  g.Element = MiniEl;
  g.HTMLElement = MiniEl;
  g.HTMLIFrameElement = MiniIFrameEl;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await run({
      document: doc as unknown as {
        body: { appendChild: <T>(el: T) => T };
        createElement: (tag: string) => unknown;
      },
    });
  } finally {
    for (const k of savedKeys) {
      if (saved.has(k)) g[k] = saved.get(k);
      else delete g[k];
    }
  }
}

test("BEAR-1: UiBridgeProvider keeps effectiveBridge reference stable across non-identity runtime status updates", async () => {
  await withMiniReactDom(async ({ document: doc }) => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const baseBridge: UiBridge = {
      platform: "darwin",
      nodeId: "local",
      homeDir: "/Users/local",
      hikooHome: "/Users/local/.hikoo",
      invoke: async <T,>() => ({}) as T,
      onEvent: (topic, fn) => {
        const set = listeners.get(topic) ?? new Set();
        set.add(fn);
        listeners.set(topic, set);
        return () => set.delete(fn);
      },
      getPreferences: async () => prefs,
      setPreferences: async (patch) => ({ ...prefs, ...patch }),
      onPreferencesChange: () => () => undefined,
      getShellCapabilities: async () => ({
        container: "electron",
        runtimeLocation: "local",
        nativeFileDialog: true,
        nativeDirectoryTarget: true,
        nativeWindowControls: true,
        nativePreviewView: true,
        powerSaveBlocker: true,
      }),
      chooseDirectory: async () => "/tmp",
    };

    const observedBridges: Array<UiBridge | null> = [];
    function Probe() {
      const b = useUiBridge();
      observedBridges.push(b);
      return null;
    }

    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, {
          bridge: baseBridge,
          scrollbars: "native",
          children: createElement(Probe),
        }),
      );
      await Promise.resolve();
    });

    const emitRuntime = (payload: unknown) => {
      for (const fn of listeners.get(SHELL_RUNTIME_CHANGED_EVENT) ?? []) fn(payload);
    };

    // Switch to remote host A -> bridge adapts once
    await act(async () => {
      emitRuntime({
        activeTarget: {
          kind: "remote",
          hostId: "hk_host_A",
          hostAlias: "Node A",
          platform: "linux",
          homeDir: "/home/a",
          hikooHome: "/home/a/.hikoo",
          status: "connected",
          tier: "relay",
          lastOnlineAt: "2026-12-25T10:00:00.000Z",
        },
        capabilities: {
          container: "electron",
          runtimeLocation: "remote",
          nativeFileDialog: false,
          nativeDirectoryTarget: false,
          nativeWindowControls: true,
          nativePreviewView: false,
          powerSaveBlocker: true,
        },
      });
      await Promise.resolve();
    });

    const bridgeAfterRemoteA = observedBridges.at(-1)!;
    assert.equal(bridgeAfterRemoteA.nodeId, "hk_host_A");
    assert.equal(bridgeAfterRemoteA.platform, "linux");
    assert.equal(bridgeAfterRemoteA.chooseDirectory, undefined);
    const countAfterA = observedBridges.length;

    // Emit tier / lastOnlineAt / status micro-updates for SAME host A -> ZERO bridge identity churn & ZERO re-render!
    await act(async () => {
      emitRuntime({
        activeTarget: {
          kind: "remote",
          hostId: "hk_host_A",
          hostAlias: "Node A",
          platform: "linux",
          homeDir: "/home/a",
          hikooHome: "/home/a/.hikoo",
          status: "connected",
          tier: "lan",
          lastOnlineAt: "2026-12-25T10:05:00.000Z",
        },
        capabilities: {
          container: "electron",
          runtimeLocation: "remote",
          nativeFileDialog: false,
          nativeDirectoryTarget: false,
          nativeWindowControls: true,
          nativePreviewView: false,
          powerSaveBlocker: true,
        },
      });
      await Promise.resolve();
    });

    assert.equal(observedBridges.length, countAfterA, "Micro-update with identical host identity must not re-render consumers");
    assert.equal(observedBridges.at(-1), bridgeAfterRemoteA);

    await act(async () => {
      root.unmount();
    });
  });
});

test("createNodeScopedBridge & NodeScopedBridgeProvider enforce zero-cross-write routing, event isolation, avatar scoping, and remote capability degradation", async () => {
  const invoked: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (topic: string, payload: unknown) => {
    for (const fn of listeners.get(topic) ?? []) fn(payload);
  };

  const baseBridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    homeDir: "/Users/local",
    hikooHome: "/Users/local/.hikoo",
    invoke: async <T,>(method: string, params?: Record<string, unknown>) => {
      invoked.push({ method, params });
      return { ok: true } as T;
    },
    onEvent: (topic, fn) => {
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      set.add(fn);
      return () => set?.delete(fn);
    },
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    resolveAssetUrl: (url) => `resolved:${url}`,
    chooseDirectory: async () => "/Users/local/project",
    chooseDirectoryTarget: async () => ({
      path: "/Users/local/project",
      dev: "1",
      ino: "2",
      parentDev: "1",
      parentIno: "1",
    }),
    chooseFile: async () => ["/Users/local/a.png"],
  };

  const nodeA: RuntimeTargetSnapshot = {
    kind: "remote",
    hostId: "hk_host_0000000000000000000000000000000a",
    hostAlias: "Studio A",
    platform: "linux",
    homeDir: "/home/studio",
    hikooHome: "/home/studio/.hikoo",
    status: "connected",
    tier: "lan",
  };
  const nodeB: RuntimeTargetSnapshot = {
    kind: "remote",
    hostId: "hk_host_0000000000000000000000000000000b",
    hostAlias: "Cloud B",
    platform: "linux",
    homeDir: "/home/cloud",
    hikooHome: "/home/cloud/.hikoo",
    status: "connected",
    tier: "relay",
  };

  const scopedA = createNodeScopedBridge(baseBridge, nodeA, {
    container: "electron",
    runtimeLocation: "local",
    nativeFileDialog: true,
    nativeDirectoryTarget: true,
    nativeWindowControls: true,
    nativePreviewView: true,
    powerSaveBlocker: true,
  });

  assert.equal(scopedA.bridge.nodeId, nodeA.hostId);
  assert.equal(scopedA.bridge.platform, "linux");
  assert.equal(scopedA.bridge.homeDir, "/home/studio");
  assert.equal(scopedA.bridge.hikooHome, "/home/studio/.hikoo");
  assert.equal(scopedA.capabilities.runtimeLocation, "remote");
  assert.equal(scopedA.capabilities.nativeFileDialog, false);
  assert.equal(scopedA.capabilities.nativePreviewView, false);
  assert.equal(scopedA.bridge.chooseDirectory, undefined);
  assert.equal(scopedA.bridge.chooseDirectoryTarget, undefined);
  assert.equal(scopedA.bridge.chooseFile, undefined);

  // Business RPC is wrapped in shell.node.invoke with explicit nodeId; shell.runtime.* / shell.navigate pass through directly.
  await scopedA.bridge.invoke("chat.send", { workspaceId: "same-ws", text: "to A" });
  await scopedA.bridge.invoke("shell.navigate", { pageId: "written-chat" });
  await scopedA.bridge.invoke("shell.runtime.setViewMode", { multiViewMode: "overview" });
  assert.deepEqual(invoked, [
    {
      method: "shell.node.invoke",
      params: { nodeId: nodeA.hostId, method: "chat.send", params: { workspaceId: "same-ws", text: "to A" } },
    },
    { method: "shell.navigate", params: { pageId: "written-chat" } },
    { method: "shell.runtime.setViewMode", params: { multiViewMode: "overview" } },
  ]);

  // Avatar resolution scopes to ?nodeId=<hostId> and passes through baseBridge.resolveAssetUrl.
  assert.equal(
    scopedA.bridge.resolveAssetUrl?.("avatar://cat.png"),
    `resolved:vortex://avatars/cat.png?nodeId=${encodeURIComponent(nodeA.hostId)}`,
  );
  assert.equal(
    scopedA.bridge.resolveAssetUrl?.("vortex://avatars/dog.webp"),
    `resolved:vortex://avatars/dog.webp?nodeId=${encodeURIComponent(nodeA.hostId)}`,
  );
  assert.equal(scopedA.bridge.resolveAssetUrl?.("avatar://../escape.png"), "resolved:avatar://../escape.png");

  // Event isolation: Node B events never leak into Node A listener; direct single-node topic events do not cross-leak either.
  const receivedA: unknown[] = [];
  const offA = scopedA.bridge.onEvent("hikoo.as-ai-has-written.changed", (payload) => receivedA.push(payload));
  emit("hikoo.as-ai-has-written.changed", { workspaceId: "same-ws", from: "unscoped" });
  emit(SHELL_NODE_EVENT, {
    nodeId: nodeB.hostId,
    topic: "hikoo.as-ai-has-written.changed",
    payload: { workspaceId: "same-ws", from: "B" },
  });
  emit(SHELL_NODE_EVENT, {
    nodeId: nodeA.hostId,
    topic: "hikoo.as-ai-has-written.changed",
    payload: { workspaceId: "same-ws", from: "A" },
  });
  assert.deepEqual(receivedA, [{ workspaceId: "same-ws", from: "A" }]);
  offA();

  // Provider integration check with React DOM (reusing shared withMiniReactDom helper).
  await withMiniReactDom(async ({ document: fakeDoc }) => {
    let observedNodeId: string | undefined;
    let observedNativePreview: boolean | undefined;
    const seenInReact: unknown[] = [];
    function Consumer() {
      const b = useUiBridge();
      const caps = useShellCapabilities();
      observedNodeId = b?.nodeId;
      observedNativePreview = caps.nativePreviewView;
      useUiEvent("chat.ping", (p) => seenInReact.push(p));
      return null;
    }
    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        createElement(UiBridgeProvider, {
          bridge: baseBridge,
          scrollbars: "native",
          children: createElement(NodeScopedBridgeProvider, {
            target: nodeA,
            children: createElement(Consumer),
          }),
        }),
      );
      await Promise.resolve();
    });
    assert.equal(observedNodeId, nodeA.hostId);
    assert.equal(observedNativePreview, false);
    await act(async () => {
      emit(SHELL_NODE_EVENT, { nodeId: nodeB.hostId, topic: "chat.ping", payload: "from-B" });
      emit(SHELL_NODE_EVENT, { nodeId: nodeA.hostId, topic: "chat.ping", payload: "from-A" });
      await Promise.resolve();
    });
    assert.deepEqual(seenInReact, ["from-A"]);
    await act(async () => {
      root.unmount();
    });
  });

  // Bilingual error messages for mutual pairing error codes (MB-1060 / MB-1110 / MB-1120).
  const prevLocale = i18n.get();
  try {
    i18n.set("zh-CN");
    assert.match(formatVortexError(failedPrecondition("off", { code: "MOBILE_GATEWAY_DISABLED" })), /未开启远程接入/);
    assert.match(formatVortexError(forbidden("no", { code: "REMOTE_MUTUAL_NOT_OFFERED" })), /单向访问/);
    assert.match(formatVortexError(invalidArgument("self", { code: "REMOTE_MUTUAL_SELF_PAIR" })), /自我配对/);
    i18n.set("en");
    assert.match(formatVortexError(failedPrecondition("off", { code: "MOBILE_GATEWAY_DISABLED" })), /Remote access is disabled/i);
    assert.match(formatVortexError(forbidden("no", { code: "REMOTE_MUTUAL_NOT_OFFERED" })), /one-way access/i);
    assert.match(formatVortexError(invalidArgument("self", { code: "REMOTE_MUTUAL_SELF_PAIR" })), /Cannot pair a runtime node with itself/i);
  } finally {
    i18n.set(prevLocale);
  }
});

test("createShellUiBridge forwards registerBackHandler (including through createNodeScopedBridge) and omits when absent", async () => {
  const registered: Array<{ phase?: string; handler: () => boolean | Promise<boolean> }> = [];
  const raw: ShellHostBridge = {
    platform: "darwin",
    invoke: async <T,>() => ({}) as T,
    onEvent: () => () => undefined,
    getPreferences: async () => prefs,
    setPreferences: async (patch) => ({ ...prefs, ...patch }),
    onPreferencesChange: () => () => undefined,
    chooseDirectory: async () => null,
    chooseFile: async () => null,
    openExternal: async () => undefined,
    registerBackHandler: (handler, options) => {
      const entry = { phase: options?.phase, handler };
      registered.push(entry);
      return () => {
        const idx = registered.indexOf(entry);
        if (idx >= 0) registered.splice(idx, 1);
      };
    },
  };

  const bridge = createShellUiBridge(raw)!;
  assert.equal(typeof bridge.registerBackHandler, "function");
  const unregOverlay = bridge.registerBackHandler!(() => true, { phase: "overlay" });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].phase, "overlay");
  assert.equal(await registered[0].handler(), true);

  const scoped = createNodeScopedBridge(bridge, {
    kind: "remote",
    hostId: "hk_remote_1",
    hostAlias: "Remote",
    platform: "linux",
    status: "connected",
  });
  assert.equal(typeof scoped.bridge.registerBackHandler, "function");
  const unregNav = scoped.bridge.registerBackHandler!(() => false, { phase: "navigation" });
  assert.equal(registered.length, 2);
  assert.equal(registered[1].phase, "navigation");
  assert.equal(await registered[1].handler(), false);

  unregNav();
  unregOverlay();
  assert.equal(registered.length, 0);

  const legacyRaw: ShellHostBridge = { ...raw };
  delete legacyRaw.registerBackHandler;
  const legacyBridge = createShellUiBridge(legacyRaw)!;
  assert.equal(legacyBridge.registerBackHandler, undefined);
});

test("dialogStack.dismissTop respects interceptor priority, closes non-busy top modal, and refuses busy modal", () => {
  const fakeDoc = {
    body: { children: [] },
    activeElement: null,
    querySelectorAll: () => [],
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document;
  const stack = createDialogStack(fakeDoc);
  assert.equal(stack.dismissTop(), false);

  const calls: string[] = [];
  const lowEl = { isConnected: true, closest: () => null } as unknown as HTMLElement;
  const highEl = { isConnected: true, closest: () => null } as unknown as HTMLElement;
  const unregLow = stack.registerEscapeInterceptor(() => lowEl, () => { calls.push("low"); return true; }, 10);
  const unregHigh = stack.registerEscapeInterceptor(() => highEl, () => { calls.push("high"); return true; }, 20);

  assert.equal(stack.dismissTop(), true);
  assert.deepEqual(calls, ["high"]);
  unregHigh();

  assert.equal(stack.dismissTop(), true);
  assert.deepEqual(calls, ["high", "low"]);
  unregLow();

  let busy = true;
  let closeCount = 0;
  const modalLayer = {
    style: {},
    dataset: {},
    contains: () => false,
    removeAttribute: () => undefined,
    setAttribute: () => undefined,
    focus: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  const modalId = stack.push({
    getLayerElement: () => modalLayer,
    getDialogElement: () => modalLayer,
    isBusy: () => busy,
    onRequestClose: () => {
      closeCount += 1;
    },
  });

  // Busy modal must not close
  assert.equal(stack.dismissTop(), false);
  assert.equal(closeCount, 0);

  // Non-busy modal closes
  busy = false;
  assert.equal(stack.dismissTop(), true);
  assert.equal(closeCount, 1);

  stack.pop(modalId);
  assert.equal(stack.dismissTop(), false);
  stack.destroy();
});

test("BULL-03 & BULL-08: UiBridgeProvider guards stale setPreferences responses across runtime switch and keeps operator platform distinct from remote bridge.platform", async () => {
  assert.equal(detectOperatorPlatform("darwin"), "darwin");
  assert.equal(isOperatorMacPlatform("darwin"), true);
  assert.equal(isOperatorMacPlatform("linux"), false);

  const eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const prefListeners = new Set<(next: UiPreferences) => void>();
  let resolveStaleWrite!: (next: UiPreferences) => void;
  const localPrefs: UiPreferences = {
    ...prefs,
    theme: "day",
    chatImageLimit: 7,
    defaultWorkspacesDir: "/A/Local",
  };
  const remotePrefs: UiPreferences = {
    ...prefs,
    theme: "night",
    chatImageLimit: 16,
    defaultWorkspacesDir: "/B/Remote",
  };
  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: "local",
    homeDir: "/Users/macA",
    invoke: async <T,>() => ({} as T),
    onEvent: (topic, fn) => {
      let set = eventListeners.get(topic);
      if (!set) {
        set = new Set();
        eventListeners.set(topic, set);
      }
      set.add(fn);
      return () => set!.delete(fn);
    },
    getPreferences: async () => ({ ...localPrefs }),
    setPreferences: async () =>
      await new Promise<UiPreferences>((resolve) => {
        resolveStaleWrite = resolve;
      }),
    onPreferencesChange: (fn) => {
      prefListeners.add(fn);
      return () => prefListeners.delete(fn);
    },
  };
  const emit = (topic: string, payload: unknown) => {
    for (const fn of eventListeners.get(topic) ?? []) fn(payload);
  };

  await withMiniReactDom(async ({ document: fakeDoc }) => {
    const observed: {
      prefs: UiPreferences | null;
      bridgePlatform: string | undefined;
      operatorIsMac: boolean | undefined;
    } = { prefs: null, bridgePlatform: undefined, operatorIsMac: undefined };
    let triggerSetPreferences!: (patch: Partial<UiPreferences>) => Promise<UiPreferences>;

    function Probe() {
      const b = useUiBridge();
      const { preferences, setPreferences } = useUiPreferences();
      const opIsMac = useOperatorIsMac();
      observed.prefs = preferences;
      observed.bridgePlatform = b?.platform;
      observed.operatorIsMac = opIsMac;
      triggerSetPreferences = setPreferences;
      return null;
    }

    const container = fakeDoc.createElement("div");
    fakeDoc.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(
          createElement(UiBridgeProvider, {
            bridge,
            scrollbars: "native",
            children: createElement(Probe),
          }),
        );
        await Promise.resolve();
      });

      assert.equal(observed.bridgePlatform, "darwin");
      assert.equal(observed.operatorIsMac, true);

      // Start a local setPreferences write that remains in-flight across a switch to Linux remote node B
      let pendingWrite!: Promise<UiPreferences>;
      await act(async () => {
        pendingWrite = triggerSetPreferences({ theme: "night" });
        await Promise.resolve();
      });

      // Switch to Linux remote node B and deliver B's preferences
      await act(async () => {
        emit(SHELL_RUNTIME_CHANGED_EVENT, {
          activeTarget: {
            kind: "remote",
            hostId: "node-linux-b",
            hostAlias: "Ubuntu B",
            platform: "linux",
            homeDir: "/home/ubuntu",
            status: "connected",
          },
        });
        for (const fn of prefListeners) fn({ ...remotePrefs });
        await Promise.resolve();
      });

      assert.equal(observed.bridgePlatform, "linux", "effectiveBridge.platform must stay remote host platform for host paths");
      assert.equal(observed.operatorIsMac, true, "BULL-08: operator macOS platform must NOT flip to linux on remote switch");
      assert.equal(observed.prefs?.chatImageLimit, 16);
      assert.equal(observed.prefs?.defaultWorkspacesDir, "/B/Remote");

      // Stale in-flight local write resolves late with A's snapshot -> must NOT overwrite B's view (BULL-03)
      let returned!: UiPreferences;
      await act(async () => {
        resolveStaleWrite({ ...localPrefs, theme: "night" });
        returned = await pendingWrite;
        await Promise.resolve();
      });
      assert.equal(observed.prefs?.chatImageLimit, 16);
      assert.equal(observed.prefs?.defaultWorkspacesDir, "/B/Remote");
      assert.equal(returned.chatImageLimit, 16);
      assert.equal(returned.defaultWorkspacesDir, "/B/Remote");
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
