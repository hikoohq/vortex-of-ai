import { strict as assert } from "node:assert";
import { lstat, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigChangedError, editConfig, parseJsonc, readConfigFile, writeConfigFile } from "./config-edit.js";

test("JSONC append cannot land inside a trailing multiline comment", () => {
  for (const comma of ["", ","]) {
    const source = '[{"id":"owned"}' + comma + ' /* user note\ncontinued */]';
    const { text } = editConfig(source, "jsonc", [{ path: [1], value: { id: "new" } }]);
    assert.deepEqual(parseJsonc(text), [{ id: "owned" }, { id: "new" }]);
    assert.ok(text.includes("/* user note\ncontinued */"));
  }
});

test("JSONC edits preserve comments, order, BOM and CRLF across array edits", () => {
  const source = "\uFEFF{\r\n  // personal settings\r\n  \"models\": [\r\n    {\"id\": \"old\", \"value\": 1}, // keep\r\n    {\"id\": \"next\"},\r\n  ],\r\n  \"extra\": true\r\n}\r\n";
  const { text } = editConfig(source, "jsonc", [
    { path: ["models", 0, "value"], value: 2 }, { path: ["models", 2], value: { id: "new" } }, { path: ["models", 1] },
  ]);
  assert.deepEqual(parseJsonc(text), { models: [{ id: "old", value: 2 }, { id: "new" }], extra: true });
  assert.match(text, /^\uFEFF/);
  assert.ok(!/(?<!\r)\n/.test(text));
  assert.match(text, /\/\/ personal settings/);
  assert.match(text, /\/\/ keep/);
  assert.throws(() => parseJsonc('{"models":[],"models":[]}'), SyntaxError);
});

test("TOML and YAML preserve adjacent annotations and update only the requested values", () => {
  const toml = '# preferences\nlist = [\n  "a",\n  "b",\n]\n[model.gateway]\nbase_url = "old" # local\nother = true\n';
  const next = editConfig(toml, "toml", [{ path: ["model", "gateway", "base_url"], value: "new" }]);
  assert.equal(next.text, toml.replace('"old"', '"new"'));
  const yaml = "# preferences\nmodel:\n  url: old # local\n  other: true\n";
  const edited = editConfig(yaml, "yaml", [{ path: ["model", "url"], value: "new" }]);
  assert.match(edited.text, /url: new # local/);
});

test("write follows owned symlink, preserves mode, and rejects stale writes", async t => {
  const root = await mkdtemp(join(process.cwd(), ".config-edit-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "real.jsonc"), link = join(root, "config.jsonc");
  await writeFile(target, "{}", { mode: 0o640 });
  await symlink(target, link);
  const first = await readConfigFile(link);
  await writeConfigFile(first, '{"myField":1}');
  assert.equal(await readlink(link), target);
  assert.equal((await lstat(target)).mode & 0o777, 0o640);
  assert.equal(await readFile(target, "utf8"), '{"myField":1}');
  await assert.rejects(writeConfigFile(first, '{"myField":2}'), ConfigChangedError);
  assert.equal(await readFile(target, "utf8"), '{"myField":1}');
});
