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
  for (const [locale, rule] of [
    ["zh-CN", /须以小写字母或数字开头.*系统保留名/],
    ["en", /starting with a letter or digit \(no underscores or reserved names\)/],
  ] as const) {
    i18n.set(locale);
    for (const raw of rawMessages) {
      const issues = [{ path: "draft.id", message: raw }, { path: "draft.name", message: "Required" }];
      const issueText = formatVortexError(invalidArgument("Invalid input", { issues }));
      assert.match(issueText, /draft\.id: /);
      assert.match(issueText, rule);
      assert.match(issueText, /draft\.name: Required/);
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
        message: "Cannot copy FIFO at /Volumes/LocalDisk/repo/sub/pipe.fifo",
        details: {
          code: "COW_COPY_SPECIAL_FILE",
          ref: "LB-1273",
          fsCode: "ERR_FS_CP_FIFO_PIPE",
          relativePath: "sub/pipe.fifo",
          path: "/Volumes/LocalDisk/repo/sub/pipe.fifo",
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
          path: "/Volumes/LocalDisk/repo/app.sock",
        },
      },
      zh: [/Unix 套接字/, /\/Volumes\/LocalDisk\/repo\/app\.sock/, /LB-1273/],
      en: [/Unix socket/, /\/Volumes\/LocalDisk\/repo\/app\.sock/, /LB-1273/],
    },
    {
      err: {
        code: "FAILED_PRECONDITION",
        message: "Permission denied at /Volumes/LocalDisk/repo/secret",
        details: {
          code: "COW_COPY_PERMISSION_DENIED",
          ref: "LB-1284",
          fsCode: "EACCES",
          relativePath: "secret",
          path: "/Volumes/LocalDisk/repo/secret",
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
          path: "/Volumes/LocalDisk/repo/data/blob.bin",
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
