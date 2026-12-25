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

test("external HTTP URLs reject empty credentials, missing authority and internal control characters", () => {
  for (const raw of [null, {}, "http:/example.test", "https:////@example.test/", "https://@example.test/",
    "https://example.test/a\rb", "https://example.test/a\tb", "https://example.test/a\u0085b"]) {
    assert.throws(() => parseExternalHttpUrl(raw), { code: "INVALID_ARGUMENT" });
  }
});
