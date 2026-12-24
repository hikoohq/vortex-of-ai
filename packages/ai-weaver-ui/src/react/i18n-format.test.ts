import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createI18n } from "../i18n.js";

describe("translated counts", () => {
  const messages = {
    files: { en: { one: "{count} file in {place}", other: "{count} files in {place}" }, "zh-CN": "{place} 中有 {count} 个文件" },
  };

  it("formats numbers and plural forms for the current language", () => {
    const store = createI18n({ initialLocale: "en", messages });
    assert.equal(store.translate("files", { count: 1, place: "docs" }), "1 file in docs");
    assert.equal(store.translate("files", { count: 12345, place: "docs" }), "12,345 files in docs");
    assert.equal(store.translate("files", { count: "12345", place: null }), "12345 files in ");
    assert.equal(store.translate("files", { count: 2 }), "2 files in {place}");
    store.set("zh-CN");
    assert.equal(store.translate("files", { count: 12345, place: "docs" }), "docs 中有 12,345 个文件");
  });

  it("does not build a new formatter for every text", (t) => {
    const store = createI18n({ initialLocale: "en", messages });
    const numbers = t.mock.method(Intl, "NumberFormat");
    const plurals = t.mock.method(Intl, "PluralRules");
    for (let count = 0; count < 50; count++) store.translate("files", { count, place: "docs" });
    assert.ok(numbers.mock.callCount() + plurals.mock.callCount() <= 2);
  });
});
