import assert from "node:assert/strict";
import test from "node:test";
import { classifyMarketUpgradeSafety, UPDATE_CENTER_MARKET_CHANGED_EVENT } from "../dist/index.js";

const copy = {
  type: "skill", localId: "local-copy", name: "Market Skill",
  base: { id: "skills/example", version: "1.0.0", commit: "a".repeat(40) },
  update: { id: "skills/example", version: "2.0.0", commit: "b".repeat(40) },
};
const target = { packageId: copy.update.id, localId: copy.localId, status: "fast-forward", fields: [{ kind: "upstream" }] };
const preview = { previewId: "preview-token", ready: true, packages: [{}], upgrades: [target] };

test("classifies the requested local copy of a market package", () => {
  assert.equal(UPDATE_CENTER_MARKET_CHANGED_EVENT, "shell.update.marketChanged");
  const otherCopy = { ...target, localId: "other-copy", status: "three-way" };
  assert.deepEqual(classifyMarketUpgradeSafety(copy, { ...preview, upgrades: [otherCopy, target] }), {
    type: copy.type, localId: copy.localId, marketId: copy.update.id, name: copy.name,
    currentVersion: copy.base.version, targetVersion: copy.update.version, targetCommit: copy.update.commit,
    modified: false, batchEligible: true, previewId: preview.previewId,
  });
});

test("excludes all five local modification signals even when the preview is ready", () => {
  for (const upgrade of [
    ...["three-way", "conflicts"].map(status => ({ ...target, status })),
    ...["local", "conflict", "historical-drift"].map(kind => ({ ...target, fields: [{ kind }] })),
  ]) {
    const item = classifyMarketUpgradeSafety(copy, { ...preview, upgrades: [upgrade] });
    assert.equal(item.modified, true, JSON.stringify(upgrade));
    assert.equal(item.batchEligible, false);
    assert.equal(item.requiresManualReason, "modified");
  }
});

test("requires a ready fast-forward plan without additional confirmations", () => {
  const cases = [
    ["not ready", { ready: false }, "not-ready"],
    ["missing target", { upgrades: [] }, "not-ready"],
    ["install", { upgrades: [{ ...target, status: "install" }] }, "not-ready"],
    ["authorization", { packages: [{ requiresAuthorization: true }] }, "requires-confirmation"],
    ["workspace", { packages: [{ requiresWorkspace: true }] }, "requires-confirmation"],
    ["trust", { packages: [{ communityPluginRelease: { trustIntent: true } }] }, "requires-confirmation"],
    ["dependency choice", { dependencies: [{ requiresLocalConfirm: true }] }, "requires-confirmation"],
    ["modified dependency", { upgrades: [target, { ...target, packageId: "skills/dependency", status: "three-way" }] }, "requires-confirmation"],
    ["identity binding", { initialSelections: { identityBindings: [{ slot: { selected: null } }] } }, "requires-confirmation"],
    ["identity options", { initialSelections: { identities: [{ harness: { selected: "local" } }] } }, "requires-confirmation"],
    ["direct seat", { initialSelections: { directSeats: [{ slot: { selected: null } }] } }, "requires-confirmation"],
  ];
  for (const [name, overrides, reason] of cases) {
    const item = classifyMarketUpgradeSafety(copy, { ...preview, ...overrides });
    assert.equal(item.modified, false, name);
    assert.equal(item.batchEligible, false, name);
    assert.equal(item.requiresManualReason, reason, name);
  }

  const rebind = classifyMarketUpgradeSafety({ ...copy, needsRebind: true }, preview);
  assert.equal(rebind.batchEligible, false);
  assert.equal(rebind.requiresManualReason, "needs-rebind");
  const failed = classifyMarketUpgradeSafety(copy);
  assert.equal(failed.batchEligible, false);
  assert.equal(failed.requiresManualReason, "preview-failed");
  const selected = { selected: "existing" };
  assert.equal(classifyMarketUpgradeSafety(copy, {
    ...preview,
    initialSelections: {
      identityBindings: [{ slot: selected }], directSeats: [{ slot: selected }],
      identities: [{ harness: selected, supply: selected, model: selected }],
    },
  }).batchEligible, true);
});
