import assert from "node:assert/strict";
import test from "node:test";
import { parseExternalHttpUrl } from "../dist/index.js";

test("external HTTP URLs are normalized and bounded to 4096 characters", () => {
  assert.equal(parseExternalHttpUrl("  HTTPS://Example.test:443/a?q=1#section  "), "https://example.test/a?q=1#section");
  const prefix = "http://127.0.0.1:3000/";
  const longest = prefix + "a".repeat(4096 - prefix.length);
  assert.equal(parseExternalHttpUrl(longest), longest);
  assert.throws(() => parseExternalHttpUrl(longest + "a"), { code: "INVALID_ARGUMENT" });
});

test("external HTTP URLs enforce the length limit on their canonical form", () => {
  const maxLength = 4096;
  const unicode = "https://example.test/" + "中".repeat(452);
  const query = "https://example.test?q=";
  for (const prefix of [unicode, query]) {
    const boundary = prefix + "a".repeat(maxLength - new URL(prefix).href.length);
    const canonical = parseExternalHttpUrl(boundary);
    assert.equal(canonical.length, maxLength);
    assert.equal(parseExternalHttpUrl(canonical), canonical);
    const overflow = boundary + "a";
    assert.ok(overflow.length <= maxLength);
    assert.throws(() => parseExternalHttpUrl(overflow), { code: "INVALID_ARGUMENT" });
  }
});

test("external HTTP URLs reject empty credentials, missing authority and internal control characters", () => {
  for (const raw of [null, {}, "http:/example.test", "https:////@example.test/", "https://@example.test/",
    "https://example.test/a\rb", "https://example.test/a\tb", "https://example.test/a\u0085b"]) {
    assert.throws(() => parseExternalHttpUrl(raw), { code: "INVALID_ARGUMENT" });
  }
});
