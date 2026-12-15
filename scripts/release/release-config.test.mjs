import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_RELEASE_REPO as localRepo, runSensitiveCommand } from "./local-release.mjs";
import { ALL_PINNED_REPOS, MAIN_REPO, validatePinsDoc } from "./release-catalog.mjs";
import { DEFAULT_RELEASE_REPO as syncRepo } from "./sync-github-release.mjs";

const pinsDoc = { schemaVersion: 1, repos: Object.fromEntries(ALL_PINNED_REPOS.map((repo) => [repo, "a".repeat(40)])) };

test("local builds use the complete Hikoo pins and the Hikoo release destination", () => {
  assert.equal(localRepo, "hikoohq/hikoo");
  assert.equal(syncRepo, localRepo);
  assert.deepEqual(validatePinsDoc(pinsDoc), pinsDoc.repos);
});

test("Hikoo pins reject extra or missing repositories and nonliteral SHAs", () => {
  const repo = MAIN_REPO;
  const { [repo]: sha, ...remaining } = pinsDoc.repos;
  assert.throws(() => validatePinsDoc({ ...pinsDoc, repos: [] }), /expected a repos object/);
  assert.throws(() => validatePinsDoc({ ...pinsDoc, repos: { ...pinsDoc.repos, extra: sha } }), /Unexpected repository pin/);
  assert.throws(() => validatePinsDoc({ ...pinsDoc, repos: remaining }), /Invalid or missing commit pin/);
  for (const value of [[sha], sha + " "]) {
    assert.throws(() => validatePinsDoc({ ...pinsDoc, repos: { ...remaining, [repo]: value } }), /Invalid or missing commit pin/);
  }
});

test("sensitive command failures expose only the operation and exit code", () => {
  const password = "fixture-p12-password";
  const args = ["-e", "console.error(process.argv[1]); process.exit(23)", password];
  assert.throws(
    () => runSensitiveCommand(process.execPath, args, "Import Developer ID certificate"),
    (error) => {
      assert.equal(error.message, "Import Developer ID certificate failed (exit 23)");
      assert.ok(!error.message.includes(password), error.message);
      return true;
    },
  );
});
