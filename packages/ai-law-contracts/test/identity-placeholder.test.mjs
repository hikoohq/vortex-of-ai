import assert from "node:assert/strict";
import test from "node:test";
import {
  IDENTITY_NAME_PLACEHOLDER,
  hasIdentityNamePlaceholder,
  resolveIdentityNameTemplate,
} from "../dist/index.js";

test("detects {identity} placeholders cleanly", () => {
  assert.equal(IDENTITY_NAME_PLACEHOLDER, "{identity}");
  assert.equal(hasIdentityNamePlaceholder("架构{identity}"), true);
  assert.equal(hasIdentityNamePlaceholder("常识裁判{identity} A"), true);
  assert.equal(hasIdentityNamePlaceholder("架构大圣女"), false);
  assert.equal(hasIdentityNamePlaceholder(""), false);
  assert.equal(hasIdentityNamePlaceholder(undefined), false);
});

test("resolves {identity} placeholders and preserves static names", () => {
  assert.equal(resolveIdentityNameTemplate("架构{identity}", "大圣女"), "架构大圣女");
  assert.equal(resolveIdentityNameTemplate("常识裁判{identity} A", "大肥鱼"), "常识裁判大肥鱼 A");
  assert.equal(resolveIdentityNameTemplate("秘书{identity}", "猫猫"), "秘书猫猫");
  assert.equal(resolveIdentityNameTemplate("方向负责猫猫", "大圣女"), "方向负责猫猫");
});

test("guards against replacement patterns and nested placeholders", () => {
  assert.equal(resolveIdentityNameTemplate("架构{identity}", "$&{identity}猫猫"), "架构$&猫猫");
  assert.equal(resolveIdentityNameTemplate("架构{identity}", "  {identity}  "), "架构");
});

test("strips placeholder cleanly when identity name is missing and uses fallbacks if empty", () => {
  assert.equal(resolveIdentityNameTemplate("架构{identity}", ""), "架构");
  assert.equal(resolveIdentityNameTemplate("常识裁判{identity} A", undefined), "常识裁判 A");
  assert.equal(resolveIdentityNameTemplate("Lead {identity} A"), "Lead A");
  assert.equal(resolveIdentityNameTemplate("{identity}", "", ["missing-id", "seat-1"]), "missing-id");
  assert.equal(resolveIdentityNameTemplate("{identity}", "", ["", "  ", "seat-1"]), "seat-1");
  assert.equal(resolveIdentityNameTemplate("{identity}", ""), "");
});
