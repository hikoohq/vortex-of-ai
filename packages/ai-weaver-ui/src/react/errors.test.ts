import * as assert from "node:assert/strict";
import { test } from "node:test";
import { DETAIL_CODES, failedPrecondition, invalidArgument, unavailable, VortexError } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { describeAccountAuthReason, formatAccountError } from "./account-auth-dialog.js";
import { formatVortexError } from "./errors.js";

test("localizes resource ID failures in issues, coded errors, and raw fallbacks", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));
  const rawMessages = ["Invalid Hikoo resource ID.", "Invalid resource ID: My_Item", "Invalid local adapter ID."];
  for (const [locale, rule, requiredRule] of [
    ["zh-CN", /须以小写字母或数字开头.*系统保留名/, /draft\.name: 必填项不能为空/],
    ["en", /starting with a letter or digit \(no underscores or reserved names\)/, /draft\.name: Required/],
  ] as const) {
    i18n.set(locale);
    for (const raw of rawMessages) {
      const issues = [{ path: "draft.id", message: raw }, { path: "draft.name", message: "Required" }];
      const issueText = formatVortexError(invalidArgument("Invalid input", { issues }));
      assert.match(issueText, /draft\.id: /);
      assert.match(issueText, rule);
      assert.match(issueText, requiredRule);
      for (const error of [invalidArgument(raw), new Error(raw), raw]) {
        const text = formatVortexError(error);
        assert.match(text, rule);
        assert.ok(!text.includes(raw));
      }
    }
  }
});

test("preserves the caller's error copy override", () => {
  const error = invalidArgument("Invalid local adapter ID.");
  assert.equal(formatVortexError(error, { INVALID_ARGUMENT: "Choose another adapter ID." }), "Choose another adapter ID.");
});

test("formats COW_COPY_* errors in zh-CN and en with path, reason, and LB error ref without LOCAL_PATH_RE fallback", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));

  const cases = [
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Cannot copy FIFO at /Volumes/Projects/repo/sub/pipe.fifo",
        details: {
          code: "COW_COPY_SPECIAL_FILE",
          ref: "LB-1273",
          fsCode: "ERR_FS_CP_FIFO_PIPE",
          relativePath: "sub/pipe.fifo",
          path: "/Volumes/Projects/repo/sub/pipe.fifo",
        },
      },
      zh: [/命名管道（FIFO）/, /sub\/pipe\.fifo/, /（错误编号 LB-1273）/],
      en: [/named pipe \(FIFO\)/, /sub\/pipe\.fifo/, /\(error LB-1273\)/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Cannot copy socket",
        details: {
          code: "COW_COPY_SPECIAL_FILE",
          ref: "LB-1273",
          fsCode: "ERR_FS_CP_SOCKET",
          relativePath: ".",
          path: "/Volumes/Projects/repo/app.sock",
        },
      },
      zh: [/Unix 套接字/, /\/Volumes\/Projects\/repo\/app\.sock/, /LB-1273/],
      en: [/Unix socket/, /\/Volumes\/Projects\/repo\/app\.sock/, /LB-1273/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Permission denied at /Volumes/Projects/repo/secret",
        details: {
          code: "COW_COPY_PERMISSION_DENIED",
          ref: "LB-1284",
          fsCode: "EACCES",
          relativePath: "secret",
          path: "/Volumes/Projects/repo/secret",
        },
      },
      zh: [/没有权限/, /secret/, /LB-1284/],
      en: [/permission denied/, /secret/, /LB-1284/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Read-only volume",
        details: {
          code: "COW_COPY_PERMISSION_DENIED",
          ref: "LB-1284",
          fsCode: "EROFS",
          path: "/Volumes/ReadOnly/ws",
        },
      },
      zh: [/只读文件系统/, /\/Volumes\/ReadOnly\/ws/, /LB-1284/],
      en: [/read-only/, /\/Volumes\/ReadOnly\/ws/, /LB-1284/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "No space left",
        details: {
          code: "COW_COPY_NO_SPACE",
          ref: "LB-1295",
          fsCode: "ENOSPC",
          path: "/tmp/ws-out/repo",
        },
      },
      zh: [/可用空间不足/, /\/tmp\/ws-out\/repo/, /LB-1295/],
      en: [/not enough free disk space/, /\/tmp\/ws-out\/repo/, /LB-1295/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Copy failed",
        details: {
          code: "COW_COPY_FAILED",
          ref: "LB-1306",
          fsCode: "EIO",
          relativePath: "data/blob.bin",
          path: "/Volumes/Projects/repo/data/blob.bin",
        },
      },
      zh: [/复制工作区文件失败/, /data\/blob\.bin/, /EIO/, /LB-1306/],
      en: [/Failed to copy workspace files/, /data\/blob\.bin/, /EIO/, /LB-1306/],
    },
  ];

  for (const item of cases) {
    i18n.set("zh-CN");
    const zhText = formatVortexError(item.err);
    assert.ok(!zhText.includes("暂时无法确定原因"), `Unexpected INTERNAL fallback: ${zhText}`);
    for (const pattern of item.zh) assert.match(zhText, pattern);

    i18n.set("en");
    const enText = formatVortexError(item.err);
    assert.ok(!enText.includes("unknown error"), `Unexpected INTERNAL fallback: ${enText}`);
    for (const pattern of item.en) assert.match(enText, pattern);
  }
});

test("formats managed account auth errors cleanly in zh-CN and en without generic precondition copy", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));

  const isolatedErr = failedPrecondition("Isolated login requires a private profile.", {
    code: DETAIL_CODES.ISOLATED_PROFILE_INVALID,
  });
  const loginFailedErr = failedPrecondition("Auth process exited.", {
    code: DETAIL_CODES.LOGIN_FAILED,
  });
  const terminalErr = unavailable("Could not open the isolated login terminal.", {
    code: DETAIL_CODES.TERMINAL_START_FAILED,
  });
  const busyErr = new VortexError("BUSY", "Sign-in already running.");

  i18n.set("zh-CN");
  const zhIsolated = formatVortexError(isolatedErr);
  assert.match(zhIsolated, /无法启动隔离登录/);
  assert.match(zhIsolated, /ID-1120/);
  assert.ok(!zhIsolated.includes("缺少必要前置条件"));
  assert.match(formatAccountError(isolatedErr), /无法启动隔离登录/);
  assert.match(formatVortexError(loginFailedErr), /登录失败.*切换其他登录方式/);
  assert.match(formatVortexError(loginFailedErr), /ID-1071/);
  assert.match(formatAccountError(loginFailedErr), /登录失败.*切换其他登录方式/);
  assert.match(formatAccountError(terminalErr), /终端启动失败/);
  assert.match(formatAccountError(busyErr), /该账号正在进行登录/);
  assert.match(describeAccountAuthReason("ISOLATED_PROFILE_INVALID"), /无法启动隔离登录/);
  assert.match(describeAccountAuthReason("TERMINAL_START_FAILED"), /终端启动失败/);

  i18n.set("en");
  const enIsolated = formatVortexError(isolatedErr);
  assert.match(enIsolated, /Could not start isolated sign-in/);
  assert.match(enIsolated, /ID-1120/);
  assert.ok(!enIsolated.includes("required precondition"));
  assert.match(formatVortexError(loginFailedErr), /Sign-in failed.*another sign-in method/);
  assert.match(formatAccountError(busyErr), /already in progress/);
});

test("blocks raw English userFacing messages in zh-CN and localizes DEFAULT_WORKSPACES_DIR_INVALID reasons", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));

  i18n.set("zh-CN");
  const leakedEn = invalidArgument("Default workspaces directory cannot use a protected folder.", {
    userFacing: true,
  });
  const zhOut = formatVortexError(leakedEn);
  assert.doesNotMatch(zhOut, /Default workspaces directory/i);
  assert.match(zhOut, /参数无效/);

  const zhWhitelisted = invalidArgument("请换一个目录再保存。", { userFacing: true });
  assert.equal(formatVortexError(zhWhitelisted), "请换一个目录再保存。");

  const dirErr = invalidArgument("Default workspaces directory cannot use a protected folder.", {
    code: "DEFAULT_WORKSPACES_DIR_INVALID",
    reason: "protected_path",
  });
  const zhDir = formatVortexError(dirErr);
  assert.match(zhDir, /受保护路径/);
  assert.doesNotMatch(zhDir, /cannot use a protected/i);

  i18n.set("en");
  const enDir = formatVortexError(dirErr);
  assert.match(enDir, /overlaps a protected folder/i);

  // Array issue paths and Zod v4 "Invalid input:" messages localize cleanly in zh-CN; localized=true English is blocked.
  i18n.set("zh-CN");
  const zodArrErr = invalidArgument("Invalid payload", {
    issues: [{ path: ["routing", "marketMirrorUrl"], message: "Invalid input: expected string, received undefined" }],
  });
  const zhZod = formatVortexError(zodArrErr);
  assert.match(zhZod, /routing\.marketMirrorUrl/);
  assert.match(zhZod, /请输入有效的文字内容/);
  assert.doesNotMatch(zhZod, /expected string|Invalid input/i);

  const localizedEn = Object.assign(new Error("Select a directory"), {
    details: { localized: true },
  });
  assert.doesNotMatch(formatVortexError(localizedEn), /Select a directory/i);
});

test("localizes MARKET_CATALOG_* errors in en with error ref while keeping zh-CN copy intact", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));

  const fetchErr = unavailable("市场目录拉取失败，请检查网络连接或目录源后重试。", {
    code: "MARKET_CATALOG_FETCH_FAILED",
    ref: "MK-2470",
    userFacing: true,
  });
  const incompatibleErr = failedPrecondition("市场清单版本或字段格式与当前客户端不兼容，请升级 Hikoo 客户端后重试。", {
    code: "MARKET_CATALOG_INCOMPATIBLE",
    ref: "MK-2480",
    userFacing: true,
  });
  const invalidErr = failedPrecondition("市场目录校验未通过（摘要异常），可能是目录版本不兼容或源目录异常，请刷新或升级 Hikoo 客户端后重试。", {
    code: "MARKET_CATALOG_INVALID",
    ref: "MK-2490",
    userFacing: true,
  });

  i18n.set("en");
  const enFetch = formatVortexError(fetchErr);
  assert.match(enFetch, /Failed to fetch the market catalog/i);
  assert.match(enFetch, /network connection or catalog source/i);
  assert.match(enFetch, /\(error MK-2470\)/);
  assert.doesNotMatch(enFetch, /[\u4e00-\u9fff]/);

  const enIncompatible = formatVortexError(incompatibleErr);
  assert.match(enIncompatible, /incompatible/i);
  assert.match(enIncompatible, /Upgrade Hikoo/i);
  assert.match(enIncompatible, /\(error MK-2480\)/);
  assert.doesNotMatch(enIncompatible, /[\u4e00-\u9fff]/);

  const enInvalid = formatVortexError(invalidErr);
  assert.match(enInvalid, /verification failed/i);
  assert.match(enInvalid, /Refresh or upgrade Hikoo/i);
  assert.match(enInvalid, /\(error MK-2490\)/);
  assert.doesNotMatch(enInvalid, /[\u4e00-\u9fff]/);

  i18n.set("zh-CN");
  assert.equal(formatVortexError(fetchErr), "市场目录拉取失败，请检查网络连接或目录源后重试。");
  assert.equal(
    formatVortexError(incompatibleErr),
    "市场清单版本或字段格式与当前客户端不兼容，请升级 Hikoo 客户端后重试。",
  );
  assert.equal(
    formatVortexError(invalidErr),
    "市场目录校验未通过（摘要异常），可能是目录版本不兼容或源目录异常，请刷新或升级 Hikoo 客户端后重试。",
  );
});

test("formats gateway route/reference, missing capability, and secretary uninstall blocking errors in zh-CN and en", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));

  const noRoute = failedPrecondition("请为公开模型「fast-model」至少启用一条供应商路线，或下架该模型。", {
    code: "GATEWAY_GROUP_NO_READY_ROUTE",
    gatewayId: "g1",
    field: "routes",
    virtualModelIndex: 1,
    modelId: "fast-model",
    reasons: ["NO_ENABLED_ROUTES"],
  });
  const nonModelRoute = failedPrecondition("未找到目标供应商「gone-gw」，请重新选择。", {
    code: "GATEWAY_GROUP_NO_READY_ROUTE",
    gatewayId: "g1",
    field: "gatewayId",
    reasons: ["ROUTE_TARGET_NOT_FOUND:gone-gw"],
  });
  const inUseModel = failedPrecondition("in use", {
    code: "GATEWAY_IN_USE",
    references: [{ modelId: "fast-model", identityId: "coder", name: "编码猫" }],
  });
  const identityInUse = failedPrecondition("identity in use", {
    code: "SECRETARY_IDENTITY_IN_USE",
    identityId: "neko",
    secretaries: [
      { id: "sec-a", name: "大秘书", match: "primary" },
      { id: "sec-b", name: "副秘书", match: "both" },
    ],
  });
  const mixedChannels = failedPrecondition("channel confirm", {
    code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED",
    secretaryName: "渠道值班秘书",
    takeoverSecretary: { id: "chief", name: "秘书长" },
    affectedChannels: [
      { pluginId: "hikoo.channel-telegram", accountId: "bot-1", label: "主群 Bot", reassignedToSecretaryId: "chief" },
      { pluginId: "hikoo.channel-lark", accountId: "lark-2", label: "飞书共享", reassignedToSecretaryId: null, chatBindingsOnly: true },
    ],
  });
  const chatOnlyChannel = failedPrecondition("channel confirm", {
    code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED",
    secretaryName: "渠道值班秘书",
    takeoverSecretary: null,
    affectedChannels: [
      { pluginId: "hikoo.channel-lark", accountId: "default", label: "飞书共享", reassignedToSecretaryId: null, chatBindingsOnly: true },
    ],
  });
  const missingIdentities = Object.assign(new Error('No plugin registered for capability "identities".'), {
    code: "NOT_FOUND",
    details: { capability: "identities" },
  });

  i18n.set("zh-CN");
  assert.match(formatVortexError(noRoute), /fast-model.*对外展示/);
  assert.doesNotMatch(formatVortexError(nonModelRoute), /gone-gw/);
  assert.match(formatVortexError(inUseModel), /fast-model.*编码猫/);
  assert.match(formatVortexError(identityInUse), /大秘书.*主身份/);
  assert.match(formatVortexError(identityInUse), /副秘书.*主身份与替补/);
  const zhMixed = formatVortexError(mixedChannels);
  assert.match(zhMixed, /渠道值班秘书.*主群 Bot.*秘书长/);
  assert.match(zhMixed, /飞书共享.*仅清理会话级绑定/);
  const zhChatOnly = formatVortexError(chatOnlyChannel);
  assert.match(zhChatOnly, /飞书共享.*仅清理会话级绑定/);
  assert.doesNotMatch(zhChatOnly, /转为未绑定|转交/);
  const zhMissingCap = formatVortexError(missingIdentities);
  assert.match(zhMissingCap, /身份/);
  assert.doesNotMatch(zhMissingCap, /未找到|identities/);

  i18n.set("en");
  assert.match(formatVortexError(noRoute), /fast-model/);
  assert.match(formatVortexError(inUseModel), /public model "fast-model" is still directly bound by identity 编码猫/);
  assert.doesNotMatch(formatVortexError(inUseModel), /identit\(ies\)/);
  assert.match(formatVortexError(identityInUse), /大秘书.*Primary/);
  const enChatOnly = formatVortexError(chatOnlyChannel);
  assert.match(enChatOnly, /chat bindings only/i);
  assert.doesNotMatch(enChatOnly, /become unbound|transfer/i);
  const enMissingCap = formatVortexError(missingIdentities);
  assert.match(enMissingCap, /Identities plugin/i);
  assert.doesNotMatch(enMissingCap, /not found|"identities"/i);
});

test("formatVortexError localizes W18 TOOL_CONFLICT, TOOL_IN_USE, and GROUP_IDENTITY_IN_USE in ZH and EN", (t) => {
  const prev = i18n.get();
  t.after(() => i18n.set(prev));
  const toolConflict = {
    code: "INVALID_ARGUMENT",
    details: { code: "TOOL_CONFLICT", target: "skill:review-guide", sources: ["skill:review-a", "combination:kit/skill:review-b"] },
  };
  const toolInUse = failedPrecondition("tool in use", {
    code: "TOOL_IN_USE",
    kind: "skill",
    id: "review-a",
    users: [{ ref: "member:ws-1:lead", label: "项目组席位", name: "龙女组 · 负责人" }],
    combinations: [{ id: "combo-dev", name: "研发组合" }],
    complete: true,
  });
  const groupIdentityInUse = failedPrecondition("group identity in use", {
    code: "GROUP_IDENTITY_IN_USE",
    identityId: "worker",
    seats: [{ workspaceId: "ws-1", groupName: "核心研发组", memberId: "lead", memberName: "负责人", match: "primary" }],
  });

  i18n.set("zh-CN");
  const zhConflict = formatVortexError(toolConflict);
  assert.match(zhConflict, /Skill「review-a」、工具组合「kit」 \/ Skill「review-b」共用同一目标标识 Skill「review-guide」且内容不同/);
  assert.doesNotMatch(zhConflict, /skill:|combination:|」\s+且/);
  assert.match(formatVortexError(toolInUse), /研发组合.*龙女组 · 负责人/);
  assert.match(formatVortexError(groupIdentityInUse), /核心研发组.*负责人.*主身份/);

  i18n.set("en");
  const enConflict = formatVortexError(toolConflict);
  assert.match(enConflict, /Skill "review-a", Combination "kit" \/ Skill "review-b".*Skill "review-guide"/);
  assert.doesNotMatch(enConflict, /skill:|combination:/);
  assert.match(formatVortexError(toolInUse), /combination\(s\) "研发组合".*Group seat "龙女组 · 负责人"/);
  assert.doesNotMatch(formatVortexError(toolInUse), /项目组席位/);
  assert.match(formatVortexError(groupIdentityInUse), /"核心研发组" · 负责人 \(Primary\)/);
});
