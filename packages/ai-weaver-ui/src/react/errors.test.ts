import * as assert from "node:assert/strict";
import { test } from "node:test";
import { invalidArgument } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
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
