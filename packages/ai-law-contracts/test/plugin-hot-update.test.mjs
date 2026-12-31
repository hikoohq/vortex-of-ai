import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  canonicalHotUpdateJson, compareStrictSemver, hotUpdateChannelForVersion, hotUpdateManifestStatement,
  isHotUpdatableOfficialPluginId, isValidStrictSemver, validateOfficialPluginHotUpdateManifest,
  validatePluginManifest,
} from "../dist/index.js";

test("canonical hot-update payload uses UTF-8 key order and Node-compatible SHA-256 bytes", () => {
  assert.equal(canonicalHotUpdateJson({ 2: null, 10: true, "\u{10000}": 1, "\ue000": { z: 2, a: [3, 1] } }),
    '{"10":true,"2":null,"\ue000":{"a":[3,1],"z":2},"\u{10000}":1}');
  const manifest = { schemaVersion: 1, channel: "stable", revision: 7, generatedAt: "2026-12-29T00:00:00.000Z",
    repo: "hikoohq/market-of-ai", entries: [], withdrawn: [], signature: "outside the signed payload" };
  const payload = '{"channel":"stable","entries":[],"generatedAt":"2026-12-29T00:00:00.000Z","repo":"hikoohq/market-of-ai",' +
    '"revision":7,"schemaVersion":1,"withdrawn":[]}';
  const payloadSha256 = createHash("sha256").update(payload).digest("hex");
  assert.deepEqual(hotUpdateManifestStatement(manifest),
    { payloadSha256, statement: "hikoo-plugin-hot-update-manifest-v1\nstable\n7\n" + payloadSha256 + "\n" });
  for (const length of [1, 27, 56, 63, 64, 65, 211, 1234]) {
    const value = { ...manifest, entries: [{ reason: "中🎛".repeat(length) }] };
    const { signature, ...unsigned } = value;
    assert.equal(hotUpdateManifestStatement(value).payloadSha256,
      createHash("sha256").update(canonicalHotUpdateJson(unsigned)).digest("hex"));
  }
});

test("strict SemVer ordering closes a hot prerelease with the formal desktop bundle", () => {
  const versions = ["0.1.11", "0.1.12-alpha.1", "0.1.12-beta.1", "0.1.12-rc.1", "0.1.12"];
  for (let i = 1; i < versions.length; i++) assert.ok(compareStrictSemver(versions[i], versions[i - 1]) > 0);
  assert.ok(compareStrictSemver("1.2.3-9007199254740993", "1.2.3-9007199254740992") > 0);
  assert.equal(compareStrictSemver("1.2.3+alpha", "1.2.3+beta"), 0);
  for (const raw of ["v1.2.3", "01.2.3", "1.2.3\n", "1.2.3-01", "1.2"])
    assert.equal(isValidStrictSemver(raw), false);
  const plugin = { id: "hikoo.sample", name: "Sample", version: "0.1.12", kind: "ui", manifestVersion: 1, protocolMajor: 1 };
  assert.equal(validatePluginManifest(plugin).protocolMajor, 1);
  assert.throws(() => validatePluginManifest({ ...plugin, protocolMajor: 2 }), { code: "INVALID_ARGUMENT" });
});

test("hot versions require the defined prerelease tag and canonical numeric identifiers", () => {
  assert.equal(hotUpdateChannelForVersion("0.1.12-alpha.1"), "beta");
  assert.equal(hotUpdateChannelForVersion("0.1.12-beta.a.0"), "beta");
  assert.equal(hotUpdateChannelForVersion("0.1.12-rc.1"), "stable");
  assert.equal(hotUpdateChannelForVersion("0.1.12-rc.build-01"), "stable");
  for (const version of ["0.1.12", "0.1.12+build", "0.1.12-rc.1+build", "0.1.12-RC.1", "0.1.12-rc",
    "0.1.12-rc.01", "0.01.12-beta.1", "0.1.12-alpha.1.00", "0.1.12-preview.1", "0.1.12-rc.1\n"])
    assert.equal(hotUpdateChannelForVersion(version), undefined, version);
});

test("manifest rejects virtual plugins, ambiguous entries and unapproved HTTP", () => {
  const signature = Buffer.alloc(64).toString("base64");
  const row = { pluginId: "hikoo.sample", version: "1.1.0-rc.1", target: "any", commitSha: "a".repeat(40),
    sha256: "b".repeat(64), sizeBytes: 100, signature, publishedAt: "2026-12-29T00:00:00Z",
    downloadUrl: "http://127.0.0.1:9001/sample.tar.gz", releaseTag: "plugin-hot-hikoo.sample-v1.1.0-rc.1-aaaaaaaa" };
  const manifest = { schemaVersion: 1, channel: "stable", revision: 1, generatedAt: "2026-12-29T00:00:00Z",
    repo: "hikoohq/market-of-ai", entries: [row], withdrawn: [], signature };
  const options = { allowLoopbackHttp: true };
  assert.deepEqual(validateOfficialPluginHotUpdateManifest(manifest, options), manifest);
  assert.throws(() => validateOfficialPluginHotUpdateManifest(manifest), { code: "INVALID_ARGUMENT" });
  for (const pluginId of ["vortex.core", "vortex.chase", "vortex.core\n"]) {
    assert.equal(isHotUpdatableOfficialPluginId(pluginId), false);
    assert.throws(() => validateOfficialPluginHotUpdateManifest({ ...manifest, entries: [{ ...row, pluginId }] }, options));
  }
  assert.throws(() => validateOfficialPluginHotUpdateManifest({ ...manifest, entries: [row, row] }, options));
  assert.throws(() => validateOfficialPluginHotUpdateManifest(
    { ...manifest, entries: [{ ...row, downloadUrl: "http://localhost:9001/sample.tar.gz" }] }, options));
});

test("a signed channel only admits its designated entries and withdrawals can point to an installed formal release", () => {
  const signature = Buffer.alloc(64).toString("base64");
  const entry = { pluginId: "hikoo.channel-test", version: "0.1.12-rc.1", target: "any",
    commitSha: "a".repeat(40), sha256: "b".repeat(64), sizeBytes: 20, signature, publishedAt: "2026-12-29T00:00:00Z",
    downloadUrl: "https://example.com/archive", releaseTag: "plugin-hot-hikoo.channel-test-v0.1.12-rc.1-aaaaaaaa" };
  const withdrawal = { pluginId: entry.pluginId, version: "0.1.12-rc.1", action: "rollback",
    rollbackToVersion: "0.1.11", reason: "Fixture", withdrawnAt: "2026-12-29T00:00:00Z" };
  const manifest = { schemaVersion: 1, channel: "stable", revision: 1, generatedAt: "2026-12-29T00:00:00Z",
    repo: "hikoohq/market-of-ai", entries: [entry], withdrawn: [withdrawal], signature };
  assert.equal(validateOfficialPluginHotUpdateManifest(manifest).withdrawn[0].rollbackToVersion, "0.1.11");
  const check = (channel, version) => validateOfficialPluginHotUpdateManifest({ ...manifest, channel, entries: [{ ...entry, version }] });
  assert.equal(check("stable", entry.version).entries[0].version, entry.version);
  for (const version of ["0.1.12-alpha.1", "0.1.12-beta.1"]) {
    assert.equal(check("beta", version).entries[0].version, version);
    assert.throws(() => check("stable", version), { code: "INVALID_ARGUMENT" });
  }
  assert.throws(() => check("beta", entry.version), { code: "INVALID_ARGUMENT" });
  for (const channel of ["stable", "beta"]) assert.throws(() => check(channel, "0.1.12"), { code: "INVALID_ARGUMENT" });
  assert.throws(() => validateOfficialPluginHotUpdateManifest(
    { ...manifest, withdrawn: [{ ...withdrawal, version: "0.1.12" }] }), { code: "INVALID_ARGUMENT" });
});
