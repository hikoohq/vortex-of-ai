import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { i18n } from "../i18n.js";
import { formatVortexError } from "./errors.js";
import {
  describeSecretaryUninstallPreview,
  normalizeConfirmedChannels,
  parseSecretaryChannelConfirmationDetails,
  parseSecretaryIdentityInUseDetails,
} from "./market-uninstall-helpers.js";

describe("market uninstall helpers & error formatting (W14-D4-4/5/6/7)", () => {
  it("parses and formats SECRETARY_IDENTITY_IN_USE across primary/fallback/both matches", () => {
    const err = {
      code: "FAILED_PRECONDITION",
      details: {
        code: "SECRETARY_IDENTITY_IN_USE",
        identityId: "neko",
        secretaries: [
          { id: "sec-a", name: "大秘书", match: "primary" },
          { id: "sec-b", name: "副秘书", match: "both" },
        ],
      },
    };
    const parsed = parseSecretaryIdentityInUseDetails(err);
    assert.deepEqual(parsed, {
      identityId: "neko",
      secretaries: [
        { id: "sec-a", name: "大秘书", match: "primary" },
        { id: "sec-b", name: "副秘书", match: "both" },
      ],
    });
    i18n.set("zh-CN");
    const zh = formatVortexError(err);
    assert.match(zh, /大秘书.*主身份/);
    assert.match(zh, /副秘书.*主身份与替补/);
    i18n.set("en");
    assert.match(formatVortexError(err), /大秘书.*Primary/);
    i18n.set("zh-CN");
  });

  it("describes secretary uninstall channel reassignment, chat-only clear, and unbind cleanly", () => {
    const err = {
      code: "FAILED_PRECONDITION",
      details: {
        code: "SECRETARY_CHANNEL_CONFIRMATION_REQUIRED",
        takeoverSecretary: { id: "chief", name: "秘书长" },
        affectedChannels: [
          { pluginId: "hikoo.channel-telegram", accountId: "bot-1", label: "主群 Bot", reassignedToSecretaryId: "chief" },
          { pluginId: "hikoo.channel-lark", accountId: "lark-2", reassignedToSecretaryId: null },
        ],
      },
    };
    const preview = parseSecretaryChannelConfirmationDetails(err);
    assert.ok(preview);
    assert.deepEqual(normalizeConfirmedChannels(preview.affectedChannels), [
      { pluginId: "hikoo.channel-telegram", accountId: "bot-1", reassignedToSecretaryId: "chief" },
      { pluginId: "hikoo.channel-lark", accountId: "lark-2", reassignedToSecretaryId: null },
    ]);
    const zhCopy = describeSecretaryUninstallPreview(preview, "普通秘书", false);
    assert.equal(zhCopy.hasAffected, true);
    assert.equal(zhCopy.hasReassigned, true);
    assert.match(zhCopy.summaryText, /秘书长/);
    assert.match(zhCopy.accountLines[0], /主群 Bot.*秘书长/);
    assert.match(zhCopy.accountLines[1], /仅清理会话级绑定/);

    const lastSecCopy = describeSecretaryUninstallPreview(
      { takeoverSecretary: null, affectedChannels: [{ pluginId: "hikoo.channel-telegram", accountId: "bot-1", reassignedToSecretaryId: null }] },
      "唯一秘书",
      true,
    );
    assert.equal(lastSecCopy.hasReassigned, false);
    assert.match(lastSecCopy.summaryText, /unbound/i);
  });
});
