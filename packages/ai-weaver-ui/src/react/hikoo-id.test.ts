import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import {
  i18n,
  normalizeHikooIdInput,
  slugifyHikooId,
  validateHikooIdInput,
  type HikooIdValidationCode,
  type ValidateHikooIdOptions,
} from "../index.js";
import { suggestForkedIdentityId } from "./identity-workbench/model.js";

test("validates backend-compatible IDs and reports the first failed rule", () => {
  for (const id of ["a", "9", "abc-", "a".repeat(64)]) {
    assert.ok(isValidHikooId(id));
    assert.deepEqual(validateHikooIdInput(id), { valid: true, code: "ok", message: "" });
  }

  const strict = { minLength: 3, allowTrailingHyphen: false };
  const cases: Array<[string, ValidateHikooIdOptions, HikooIdValidationCode, string?]> = [
    [" ", {}, "empty"],
    ["", { required: false, minLength: 3 }, "ok"],
    [" \t", { required: false }, "invalid_chars"],
    ["-Bad_", strict, "invalid_chars", "bad"],
    ["中文", {}, "invalid_chars"],
    ["-abc-", strict, "starts_with_hyphen", "abc"],
    ["a-", strict, "ends_with_hyphen", "a-1"],
    ["ab", strict, "too_short", "ab-1"],
    ["a".repeat(65), {}, "too_long", "a".repeat(64)],
    ["con", { existingIds: ["con", "con-2"], reservedIds: new Set(["con-1"]) }, "reserved", "con-3"],
    ["worktrees", { reservedIds: ["worktrees"] }, "reserved", "worktrees-1"],
    ["demo", { existingIds: new Set(["demo", "demo-2"]), reservedIds: ["demo-3"] }, "duplicate", "demo-4"],
  ];
  for (const [raw, opts, code, suggestion] of cases) {
    const result = validateHikooIdInput(raw, opts);
    assert.equal(result.code, code, JSON.stringify(raw));
    assert.equal(result.valid, code === "ok");
    assert.equal(result.suggestion, suggestion);
    if (suggestion) {
      assert.notEqual(suggestion, raw);
      assert.doesNotMatch(suggestion, /^-|-$/);
      assert.ok(validateHikooIdInput(suggestion, opts).valid);
    }
  }
  for (const id of ["prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9"]) {
    assert.equal(validateHikooIdInput(id).code, "reserved");
  }
});

test("localizes specific invalid characters and field copy", (t) => {
  const previousLocale = i18n.get();
  t.after(() => i18n.set(previousLocale));
  const samples: Array<[string, RegExp, RegExp]> = [
    ["Demo", /大写字母/, /uppercase/],
    ["my_id", /下划线/, /underscores/],
    ["my id", /空格/, /spaces/],
    ["中文", /中文或特殊符号/, /invalid characters/i],
  ];
  i18n.set("zh-CN");
  for (const [input, zh] of samples) assert.match(validateHikooIdInput(input).message, zh);
  assert.match(i18n.translate("shared.resourceId.fixTitle", { id: "my-id" }), /修正.*my-id/);

  i18n.set("en-US");
  for (const [input, , en] of samples) {
    const { message } = validateHikooIdInput(input);
    assert.match(message, en);
  }
  assert.match(validateHikooIdInput("x".repeat(65)).message, /currently 65/);
  assert.match(i18n.translate("shared.resourceId.defaultHintMinLen", { min: 3 }), /3–64/);
  assert.doesNotMatch(i18n.translate("shared.resourceId.defaultHintMinLen", { min: 3 }), /end with/i);
  assert.match(i18n.translate("shared.resourceId.defaultHintStrict", { min: 3 }), /3–64/);
  assert.match(i18n.translate("shared.resourceId.defaultHintStrict", { min: 3 }), /end with/i);
  assert.match(i18n.translate("shared.resourceId.fixAria", { id: "my-id" }), /Fix resource ID.*my-id/);
});

test("normalizes ASCII input without discarding characters the validator needs to identify", () => {
  assert.equal(normalizeHikooIdInput(" \t__My--Agent__  "), "my-agent");
  assert.equal(normalizeHikooIdInput(" É_中文 "), "É-中文");
  const stem = "a".repeat(63);
  assert.equal(normalizeHikooIdInput(`${stem}_tail`), stem);
});

test("derives readable, deterministic IDs and avoids both kinds of reserved names and existing IDs", () => {
  assert.equal(slugifyHikooId("　 "), "");
  assert.equal(slugifyHikooId(" Café__déjà vu "), "cafe-deja-vu");
  assert.equal(slugifyHikooId(" CON ", { reservedIds: ["con-1"], existingIds: new Set(["con-2"]) }), "con-3");
  assert.equal(slugifyHikooId("Worktrees", { reservedIds: new Set(["worktrees"]) }), "worktrees-1");
  const id = slugifyHikooId("资源名称", "My_Items");
  assert.match(id, /^my-items-[a-z0-9]{4}$/);
  assert.equal(slugifyHikooId(" 资源名称 ", "My_Items"), id);
  assert.notEqual(slugifyHikooId("其他资源", "My_Items"), id);
  assert.equal(slugifyHikooId("资源名称", "My_Items", [id]), `${id}-2`);
});

test("keeps generated IDs and corrections within the requested length limits", () => {
  const opts = { minLength: 6, maxLength: 6, allowTrailingHyphen: false, existingIds: ["x-0001"] };
  for (const name of ["x", "foo---bar", "中文"]) {
    const id = slugifyHikooId(name, opts);
    assert.equal(id.length, 6);
    assert.ok(validateHikooIdInput(id, opts).valid, id);
  }
  const full = "a".repeat(64);
  const existingIds = [full, `${full.slice(0, 62)}-2`];
  assert.equal(validateHikooIdInput(full, { existingIds }).suggestion, `${full.slice(0, 62)}-3`);
  const compact = slugifyHikooId("a", { maxLength: 1, existingIds: ["a"] });
  assert.equal(compact.length, 1);
  assert.ok(validateHikooIdInput(compact, { existingIds: ["a"] }).valid);
  assert.throws(() => slugifyHikooId("a", { minLength: 3, maxLength: 2 }), RangeError);
});

test("forked identity IDs remove underscores and avoid collisions", () => {
  const existing = new Set(["dev-bad-ui-kit", "dev-bad-ui-kit-2"]);
  const id = suggestForkedIdentityId("Dev_BAD__", "UI_Kit", existing);
  assert.equal(id, "dev-bad-ui-kit-3");
  assert.ok(isValidHikooId(id));
  assert.equal(suggestForkedIdentityId("中文", "_", new Set()), "identity-combo");
});
