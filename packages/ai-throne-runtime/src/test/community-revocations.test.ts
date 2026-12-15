import * as assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { communitySpkiSha256, type CommunityRevocations } from "@hikoo-core/ai-tide-core";
import { CommunityRevocationStore, type CommunityInstalled } from "../community-revocations.js";
import { saveCommunityHistory, readCommunityHistory } from "../community-history.js";
import { communityEgressUrl, fetchCommunity, publicCommunityAddress } from "../community-egress.js";
import { temporaryDirectory } from "./daemon-fixture.js";

test("signed community revocations rank notices, keep critical history and persist only the matching disable", async t => {
  const root = await temporaryDirectory(t, "hikoo-revocations-");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const stamp = "2026-12-01T00:00:00Z", publisher = "900000000000007", hash = "a".repeat(64);
  const signed = (revision: number, releases: CommunityRevocations["revoked_releases"] = [],
    publishers: CommunityRevocations["revoked_publishers"] = []) => {
    const bytes = Buffer.from(JSON.stringify({ schema_version: "1", catalog_revision: revision, generated_at: stamp,
      revoked_releases: releases, revoked_publishers: publishers }) + "\n");
    return { catalogHeadSha: "b".repeat(40), payload: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64") };
  };
  const released: CommunityInstalled = { version: "1.0.2", target: "any", sha256: hash, signerSpkiSha256: communitySpkiSha256(pem),
    community: { marketId: "channels/qa-channel", publisherPem: pem, egressHosts: [],
      release: { owner_github_id: publisher, owner_namespace_slug: "qa", native_plugin_id: "community.qa.qa-channel",
        signer_spki_sha256: communitySpkiSha256(pem), archive_sha256: hash } } };
  const peer = { ...released, signerSpkiSha256: "c".repeat(64), community: { ...released.community, marketId: "channels/qa-peer",
    release: { ...released.community.release, native_plugin_id: "community.qa.qa-peer", signer_spki_sha256: "c".repeat(64) } } };
  const notice = (severity: "advisory" | "yank" | "critical") => ({ id: released.community.marketId, version: released.version,
    plugin_id: released.community.release.native_plugin_id, target: released.target, archive_sha256: released.sha256,
    severity, reason: "Test record", issued_at: stamp, fixed_version: "1.0.3" });
  const store = new CommunityRevocationStore(root, pem);
  await store.load();
  const sync = async (value: ReturnType<typeof signed>) => store.commit(store.prepare(value), [released, peer]);
  await sync(signed(1, [notice("advisory")]));
  assert.equal(store.match(released)?.severity, "advisory");
  assert.equal(store.disabled(released), undefined);
  await sync(signed(2, [notice("yank"), notice("advisory")]));
  assert.equal(store.match(released)?.severity, "yank");
  assert.equal(store.disabled(released), undefined);
  const critical = { owner_github_id: publisher, spki_sha256: released.signerSpkiSha256, severity: "critical" as const,
    reason: "Test signing key incident", issued_at: stamp };
  await sync(signed(3, [notice("yank")], [critical]));
  assert.equal(store.match(released)?.severity, "critical");
  assert.equal(store.disabled(released), critical.reason);
  assert.equal(store.disabled(peer), undefined);
  const state = join(root, "revocations-state.json"), before = await readFile(state);
  assert.throws(() => store.prepare(signed(3)), { code: "CONFLICT" });
  assert.throws(() => store.prepare(signed(2)), { code: "CONFLICT" });
  const invalid = signed(4);
  assert.throws(() => store.prepare({ ...invalid, payload: Buffer.from("{}").toString("base64") }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await readFile(state), before);
  await sync(signed(4, [notice("advisory")]));
  const reopened = new CommunityRevocationStore(root, pem);
  await reopened.load();
  assert.equal(reopened.revision, 4);
  assert.equal(reopened.disabled(released), critical.reason);
  assert.equal(reopened.disabled(peer), undefined);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(state, "utf8")).disabledPlugins), [released.community.release.native_plugin_id]);
});

test("community history is retained by the host with exact target and paginated native session ID", async t => {
  const root = await temporaryDirectory(t, "hikoo-community-history-");
  await mkdir(join(root, "market"));
  const target = "community-900000000000007-qa-cli", session = "native-1";
  const user = { id: "m1", role: "user" as const, parts: [{ type: "text" as const, text: "example" }] };
  const assistant = { id: "m2", role: "assistant" as const, parts: [{ type: "text" as const, text: "response" }] };
  await saveCommunityHistory(root, target, session, [user]);
  await saveCommunityHistory(root, target, session, [user, assistant]);
  assert.deepEqual((await readCommunityHistory(root, target, session))?.messages, [user, assistant]);
  assert.deepEqual((await readCommunityHistory(root, target, session, { beforeId: "m2" }))?.messages, [user]);
  assert.equal(await readCommunityHistory(root, "another-adapter", session), undefined);
});

test("community egress requires the declared HTTPS endpoint and a public address", async () => {
  const destinations = ["qa.example.com"];
  assert.equal(communityEgressUrl("https://qa.example.com/v1?q=one", destinations).hostname, destinations[0]);
  for (const url of ["http://qa.example.com/", "https://qa.example.com:8080/", "https://other.example.com/",
    "https://qa.example.com.other.example.com/", "https://user@qa.example.com/", "https://127.0.0.1/"]) {
    assert.throws(() => communityEgressUrl(url, destinations), { code: "FORBIDDEN" });
  }
  for (const address of ["127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.1.1", "192.168.1.1", "::1", "::ffff:127.0.0.1", "fe80::1"]) {
    assert.equal(publicCommunityAddress(address), false, address);
  }
  assert.equal(publicCommunityAddress("1.1.1.1"), true);
  assert.equal(publicCommunityAddress("2606:4700::1111"), true);
  await assert.rejects(fetchCommunity({ url: "https://qa.example.com/", method: "GET", headers: { Host: "other.example.com" } },
    destinations, new AbortController().signal), { code: "INVALID_ARGUMENT" });
});
