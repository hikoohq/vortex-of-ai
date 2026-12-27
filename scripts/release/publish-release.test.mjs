import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http, { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildReleasesLatestDoc } from "./generate-releases-latest.mjs";
import {
  assertCompleteReleaseMatrix,
  buildReleasePayloads,
  buildReleaseSignaturePayload,
  registerAndVerifyReleases,
  selectPrimaryArtifact,
  verifyReleaseDir,
  writeReleaseAssets,
  writeStandaloneReleaseAssets,
} from "./publish-release.mjs";
import { ALL_PINNED_REPOS, APPS, RELEASE_TARGETS } from "./release-catalog.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const exec = promisify(execFile);

async function listen(t, server) {
  const port = Number(process.env.HIKOO_RELEASE_TEST_PORT ?? 0);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test("selectPrimaryArtifact prefers installable native formats per OS", () => {
  assert.equal(
    selectPrimaryArtifact("macos", [{ format: "zip" }, { format: "dmg" }]).format,
    "dmg",
  );
  assert.equal(
    selectPrimaryArtifact("linux", [{ format: "tar.gz" }, { format: "appimage" }, { format: "deb" }]).format,
    "deb",
  );
  assert.equal(
    selectPrimaryArtifact("linux", [{ format: "tar.gz" }, { format: "appimage" }]).format,
    "appimage",
  );
});

test("W6-28 release payloads derive the channel from SemVer and reject invalid overrides", () => {
  const entry = { appCode: "desktop-main", os: "linux", arch: "x64",
    primary: { format: "deb", filename: "Hikoo-linux-x64.deb", sha256: "a".repeat(64), bytes: 128 } };
  const build = (version, channel) => buildReleasePayloads([{ ...entry, version }], { githubRepo: "fixture/app", channel })[0];
  for (const version of ["0.4.2-rc.1", "0.4.2-beta.1+build-1"]) {
    const payload = build(version);
    assert.equal(payload.channel, "beta");
    assert.equal(payload.set_latest, true);
    assert.throws(() => build(version, "stable"), /Prerelease versions.*stable channel/);
  }
  assert.equal(build("0.4.2+build-1").channel, "stable");
  assert.equal(build("0.4.2", "beta").channel, "beta");
  assert.throws(() => build("0.4.2", "typo"), /channel must be stable or beta/);
});

test("W6-28 publish CLI derives beta from the verified artifact before writing the index", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-rc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = "desktop/Hikoo-linux-x64.deb";
  await mkdir(join(dir, "desktop"));
  await writeFile(join(dir, path), "installer");
  await writeFile(join(dir, "release-manifest.json"), JSON.stringify({ desktop: {
    platform: "linux", arch: "x64", appVersion: "0.4.2-rc.1",
    artifacts: [{ format: "deb", path, sha256: sha256("installer") }],
  } }));
  const cli = fileURLToPath(new URL("./publish-release.mjs", import.meta.url));
  const publish = (...args) => exec(process.execPath, [cli, "--release-dir", dir, "--github-repo", "fixture/app",
    "--dry-run", ...args], { cwd: dir, env: { PATH: process.env.PATH } });
  await assert.rejects(publish("--channel", "stable"), /Prerelease versions.*stable channel/);
  await assert.rejects(publish("--channel", "typo"), /channel must be stable or beta/);
  await assert.rejects(readFile(join(dir, "releases-latest.json")), { code: "ENOENT" });
  assert.equal(JSON.parse((await publish()).stdout).payloads[0].channel, "beta");
  assert.equal(JSON.parse(await readFile(join(dir, "releases-latest.json"), "utf8")).channel, "beta");
});

test("release payloads bound both requested and manifest minimum versions", () => {
  const options = { githubRepo: "hikoohq/hikoo" };
  const entry = {
    appCode: "desktop-main", os: "linux", arch: "x64", version: "0.4.1",
    minSupportedVersion: "9.0.0",
    primary: { filename: "Hikoo-linux-x64.deb", sha256: "a".repeat(64), bytes: 128 },
  };
  assert.throws(() => buildReleasePayloads([entry], options), /min_supported_version must be less than or equal/);
  for (const minimum of ["0.4.1", "0.4.1-beta.1"]) {
    assert.equal(buildReleasePayloads([entry], {
      ...options, minSupportedVersion: minimum,
    })[0].min_supported_version, minimum);
  }
  assert.throws(() => buildReleasePayloads([{ ...entry, version: "0.4.1-beta.1" }], {
    ...options, minSupportedVersion: "0.4.1",
  }), /min_supported_version must be less than or equal/);
});

test("W4-15 Linux release publication includes independently signed installers in one record", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const primary = { format: "deb", filename: "Hikoo-linux-x64.deb", sha256: "a".repeat(64), bytes: 128 };
  const archive = { format: "tar.gz", filename: "Hikoo-linux-x64-installer.tar.gz", sha256: "b".repeat(64), bytes: 192 };
  const rows = buildReleasePayloads([{
    appCode: "desktop-main", os: "linux", arch: "x64", version: "0.4.1", primary, artifacts: [primary, archive],
  }], {
    githubRepo: "hikoohq/hikoo", signingPrivateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    signingPublicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
  });
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.format, "deb");
  const [deb, tar] = row.artifacts;
  assert.equal(deb.download_url, row.download_url);
  assert.equal(deb.signature, row.signature);
  assert.equal(tar.filename, archive.filename);
  assert.equal(tar.format, "tar.gz");
  assert.equal(tar.file_size, archive.bytes);
  assert.equal(tar.sha256, archive.sha256);
  assert.equal(tar.download_url, `https://github.com/hikoohq/hikoo/releases/download/v0.4.1/${archive.filename}`);
  const statement = buildReleaseSignaturePayload({ ...row, sha256: tar.sha256 });
  assert.equal(cryptoVerify(null, statement, publicKey, Buffer.from(tar.signature, "base64")), true);
  assert.equal(cryptoVerify(null, statement, publicKey, Buffer.from(row.signature, "base64")), false);
});

test("W6-30 historical registration reads back the receipt ID for each target and verifies the record", async t => {
  const payloads = ["macos", "linux"].map(os => ({
    app_code: "desktop-main", channel: "stable", os, arch: "x64", version: "0.4.1",
    sha256: "a".repeat(64), signature: "fixture-signature", set_latest: false,
  }));
  let receipt = {}, record = {}, stored;
  const calls = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push([req.method, url.pathname, req.headers["x-internal-secret"]]);
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      stored = JSON.parse(Buffer.concat(chunks));
      res.writeHead(201).end(JSON.stringify({ id: stored.os, version: stored.version, is_latest: false, ...receipt }));
    } else if (url.pathname === "/api/releases") {
      const { app_code, channel, os, arch } = stored;
      assert.deepEqual(Object.fromEntries(url.searchParams), { app_code, channel, os, arch });
      res.end(JSON.stringify({ releases: [
        { ...stored, id: "latest", version: "0.5.0", is_latest: true },
        { ...stored, id: os, is_latest: false, ...record },
      ] }));
    } else {
      res.end(JSON.stringify({ ...stored, version: "0.5.0", is_latest: true }));
    }
  });
  const platformOrigin = await listen(t, server);
  const verify = (items = payloads) => registerAndVerifyReleases(items, { platformOrigin, internalSecret: "fixture" });
  assert.deepEqual((await verify()).map(row => row.id), ["macos", "linux"]);
  assert.deepEqual(calls, payloads.flatMap(() => [
    ["POST", "/api/internal/releases", "fixture"], ["GET", "/api/releases", undefined],
  ]));
  for (receipt of [{ id: "" }, { version: "0.5.0" }, { is_latest: true }, { is_latest: 0 }]) {
    calls.length = 0;
    await assert.rejects(verify(), /Post-publish verification failed/);
    assert.equal(calls.length, 1);
  }
  receipt = {};
  for (record of [{ id: "other" }, { is_latest: true }, { os: "windows" }, { arch: "arm64" }, { channel: "beta" },
    { app_code: "sub-gateway" }, { version: "0.5.0" }, { sha256: "bad" }, { signature: "bad" }]) {
    await assert.rejects(verify(), /Post-publish verification failed/);
  }
  await assert.rejects(verify([{ ...payloads[0], set_latest: true }]), /Post-publish verification failed/);
  assert.equal(calls.at(-1)[1], "/api/releases/latest");
});

test("W4-15 platform readback accepts legacy responses and rejects a mismatched alternate signature", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-release-readback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${basename(root)}` : join(root, "http.sock");
  const request = http.request;
  const routed = t.mock.method(http, "request", (url, options, callback) => request(url, { ...options, socketPath, agent: false }, callback));
  syncBuiltinESMExports();
  t.after(() => { routed.mock.restore(); syncBuiltinESMExports(); });
  const artifacts = [
    { format: "deb", sha256: "a".repeat(64), signature: "primary-signature" },
    { format: "tar.gz", sha256: "b".repeat(64), signature: "alternate-signature" },
  ];
  const payload = { app_code: "desktop-main", os: "linux", arch: "x64", channel: "stable", version: "0.4.1", ...artifacts[0], artifacts };
  let remote;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === "POST") res.writeHead(201).end('{"id":"release"}');
    else res.end(JSON.stringify({ version: payload.version, ...artifacts[0], artifacts: remote }));
  });
  await once(server.listen(socketPath), "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const verify = () => registerAndVerifyReleases([payload], { platformOrigin: "http://127.0.0.1", internalSecret: "fixture-secret" });
  assert.equal((await verify()).length, 1);
  remote = [...artifacts].reverse();
  assert.equal((await verify()).length, 1);
  remote = [artifacts[0], { ...artifacts[1], signature: payload.signature }];
  await assert.rejects(verify(), /Post-publish verification failed/);
});

test("release payloads accept artifact URLs only from explicitly verified entries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-release-urls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = "Gate-of-AI-linux-x64.deb";
  const bytes = "fixture installer";
  const urls = { downloadUrl: "https://mirror.example/x", releaseUrl: "https://mirror.example/tag" };
  await mkdir(join(dir, "desktop"));
  await writeFile(join(dir, "desktop", filename), bytes);
  await writeFile(join(dir, "release-manifest.json"), JSON.stringify({
    desktop: {
      platform: "linux", arch: "x64", appVersion: "0.1.2", standalonePlugin: "hikoo.gate-of-ai",
      artifacts: [{ format: "deb", path: `desktop/${filename}`, sha256: sha256(bytes), ...urls }],
      primary: urls,
    },
  }));
  const verified = await verifyReleaseDir(dir);
  for (const artifact of [verified.primary, ...verified.artifacts]) {
    assert.equal(Object.hasOwn(artifact, "downloadUrl"), false);
    assert.equal(Object.hasOwn(artifact, "releaseUrl"), false);
  }
  const options = { githubRepo: "hikoohq/hikoo" };
  const entry = { ...verified, releaseUrl: urls.releaseUrl, primary: { ...verified.primary, ...urls } };
  const derived = buildReleasePayloads([verified], options);
  assert.deepEqual(buildReleasePayloads([entry], options), derived);
  assert.equal(derived[0].download_url, `https://github.com/hikoohq/gate-of-ai/releases/download/v0.1.2/${filename}`);
  assert.equal(derived[0].github_release_url, "https://github.com/hikoohq/gate-of-ai/releases/tag/v0.1.2");
  const [synced] = buildReleasePayloads([entry], { ...options, useVerifiedUrls: true });
  assert.equal(synced.download_url, urls.downloadUrl);
  assert.equal(synced.github_release_url, urls.releaseUrl);
});

test("verifyReleaseDir validates checksums, enforces signing/notarization, and registers releases", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-publish-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const macDir = join(root, "mac");
  await mkdir(join(macDir, "desktop"), { recursive: true });
  const dmgBytes = Buffer.from("signed-notarized-dmg-bytes");
  const dmgSha = sha256(dmgBytes);
  await writeFile(join(macDir, "desktop", "Hikoo-darwin-arm64.dmg"), dmgBytes);
  await writeFile(
    join(macDir, "release-manifest.json"),
    JSON.stringify({
      specVersion: "2",
      build: "20261207",
      desktop: {
        path: "desktop",
        platform: "darwin",
        arch: "arm64",
        appVersion: "0.3.11",
        minSupportedVersion: "0.3.10",
        artifacts: [
          {
            format: "dmg",
            path: "desktop/Hikoo-darwin-arm64.dmg",
            sha256: dmgSha,
            bytes: dmgBytes.length,
            signed: true,
            notarized: true,
          },
        ],
      },
    }),
  );
  await writeFile(join(macDir, "SHA256SUMS.txt"), `${dmgSha}  desktop/Hikoo-darwin-arm64.dmg\n`);

  const verified = await verifyReleaseDir(macDir, { requireSigned: true });
  assert.equal(verified.os, "macos");
  assert.equal(verified.arch, "arm64");
  assert.equal(verified.primary.sha256, dmgSha);

  // Unsigned macOS artifact fails when requireSigned=true
  const unsignedDir = join(root, "mac-unsigned");
  await mkdir(join(unsignedDir, "desktop"), { recursive: true });
  await writeFile(join(unsignedDir, "desktop", "Hikoo-darwin-arm64.dmg"), dmgBytes);
  await writeFile(
    join(unsignedDir, "release-manifest.json"),
    JSON.stringify({
      desktop: {
        platform: "darwin",
        arch: "arm64",
        appVersion: "0.3.11",
        artifacts: [{ format: "dmg", path: "desktop/Hikoo-darwin-arm64.dmg", sha256: dmgSha, bytes: dmgBytes.length, signed: true, notarized: false }],
      },
    }),
  );
  await assert.rejects(() => verifyReleaseDir(unsignedDir, { requireSigned: true }), /signed and notarized/);
  await assert.rejects(
    () => verifyReleaseDir(unsignedDir, { requireMacosSigned: true, requireWindowsSigned: false }),
    /signed and notarized/,
  );

  // Per-platform flags allow unsigned Windows while still enforcing signed & notarized macOS
  const winUnsignedDir = join(root, "win-unsigned");
  await mkdir(join(winUnsignedDir, "desktop"), { recursive: true });
  const exeBytes = Buffer.from("unsigned-win-setup-exe");
  const exeSha = sha256(exeBytes);
  await writeFile(join(winUnsignedDir, "desktop", "Hikoo-win32-x64-setup.exe"), exeBytes);
  await writeFile(
    join(winUnsignedDir, "release-manifest.json"),
    JSON.stringify({
      desktop: {
        platform: "win32",
        arch: "x64",
        appVersion: "0.3.11",
        artifacts: [{ format: "exe", path: "desktop/Hikoo-win32-x64-setup.exe", sha256: exeSha, bytes: exeBytes.length, signed: false }],
      },
    }),
  );
  const winVerified = await verifyReleaseDir(winUnsignedDir, { requireMacosSigned: true, requireWindowsSigned: false });
  assert.equal(winVerified.os, "windows");
  await assert.rejects(
    () => verifyReleaseDir(winUnsignedDir, { requireMacosSigned: false, requireWindowsSigned: true }),
    /Authenticode-signed/,
  );

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  // requireSigned / requireMetadataSigned refuses to build unsigned payloads without an Ed25519 signing key.
  assert.throws(
    () =>
      buildReleasePayloads([verified], {
        channel: "stable",
        tag: "v0.3.11",
        githubRepo: "hikoohq/vortex-of-ai",
        requireSigned: true,
      }),
    /requires --signing-key/,
  );
  assert.throws(
    () =>
      buildReleasePayloads([verified], {
        channel: "stable",
        tag: "v0.3.11",
        githubRepo: "hikoohq/vortex-of-ai",
        requireMetadataSigned: true,
      }),
    /requires --signing-key/,
  );

  const payloads = buildReleasePayloads([verified], {
    channel: "stable",
    tag: "v0.3.11",
    githubRepo: "hikoohq/vortex-of-ai",
    notesMd: "Release notes",
    signingPrivateKeyPem: privPem,
    signingPublicKeyPem: pubPem,
    requireSigned: true,
  });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].download_url, "https://github.com/hikoohq/vortex-of-ai/releases/download/v0.3.11/Hikoo-darwin-arm64.dmg");
  assert.equal(payloads[0].min_supported_version, "0.3.10");
  assert.equal(payloads[0].file_size, dmgBytes.length);
  assert.ok(payloads[0].signature, "expected Ed25519 release signature");
  assert.equal(
    cryptoVerify(null, buildReleaseSignaturePayload(payloads[0]), pubPem, Buffer.from(payloads[0].signature, "base64")),
    true,
  );

  // End-to-end register & post-publish readback check against local mock server
  let stored = null;
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/internal/releases") {
      assert.equal(req.headers["x-internal-secret"], "secret-123");
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        stored = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "rel-uuid-1", version: stored.version, is_latest: true }));
      });
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/api/releases/latest?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(stored));
      return;
    }
    res.writeHead(404).end();
  });
  const origin = await listen(t, server);

  const registered = await registerAndVerifyReleases(payloads, {
    platformOrigin: origin,
    internalSecret: "secret-123",
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, "rel-uuid-1");
  assert.equal(registered[0].sha256, dmgSha);
});

test("mixed release directories produce six GitHub releases and 24 signed platform records", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-unified-publish-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const officialKeyFingerprint = sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
  const tag = "v0.4.1";
  const dirs = [];
  const verified = [];
  for (const app of APPS) {
    for (const { os, arch, platform, suffixes } of RELEASE_TARGETS) {
      const dir = join(root, "assembled", `release-${os}-${arch}`, app.appCode);
      await mkdir(join(dir, "desktop"), { recursive: true });
      const artifacts = [];
      for (const suffix of suffixes) {
        const filename = `${app.filenamePrefix}-${platform}-${arch}${suffix}`;
        const bytes = Buffer.from(`fixture installer for ${filename}`);
        artifacts.push({
          format: suffix.endsWith("tar.gz") ? "tar.gz" : suffix.split(".").at(-1),
          path: `desktop/${filename}`, bytes: bytes.length, sha256: sha256(bytes),
          signed: os !== "linux", notarized: os === "macos",
        });
        await writeFile(join(dir, "desktop", filename), bytes);
      }
      const manifest = JSON.stringify({
        specVersion: "2", build: "fixture", officialKeyFingerprint, bundledPluginCount: 1,
        desktop: { platform, arch, appVersion: "0.4.1", appName: app.name, bundleId: app.bundleId, standalonePlugin: app.pluginId, artifacts },
      });
      await writeFile(join(dir, "release-manifest.json"), manifest);
      await writeFile(join(dir, "SHA256SUMS.txt"), [
        `${sha256(manifest)}  release-manifest.json`, ...artifacts.map((artifact) => `${artifact.sha256}  ${artifact.path}`), "",
      ].join("\n"));
      dirs.push(dir);
      verified.push(await verifyReleaseDir(dir, { requireSigned: true, requireChecksums: true }));
    }
  }
  assert.doesNotThrow(() => assertCompleteReleaseMatrix(verified));
  assert.throws(() => assertCompleteReleaseMatrix(verified.slice(0, -1)), /Missing release target: sub-session\/linux\/x64/);
  assert.throws(() => buildReleasePayloads([...verified, verified[0]], {}), /Duplicate release target/);
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });
  const owner = "release-org";
  const repo = `${owner}/hikoo`;
  assert.doesNotThrow(() => assertCompleteReleaseMatrix(verified, publicPem));
  for (const pem of [publicPem + privatePem, publicPem + publicPem]) {
    assert.throws(() => assertCompleteReleaseMatrix(verified, pem), /single SPKI public key PEM block/);
    assert.throws(() => buildReleasePayloads(verified, {
      githubRepo: repo, tag, signingPrivateKeyPem: privatePem, signingPublicKeyPem: pem,
    }), /single SPKI public key PEM block/);
  }
  const payloads = buildReleasePayloads(verified, {
    githubRepo: repo, tag, minSupportedVersion: "0.4.0", requireSigned: true,
    signingPrivateKeyPem: privatePem, signingPublicKeyPem: publicPem,
  });
  assert.equal(payloads.length, 24);
  assert.equal(new Set(payloads.map((payload) => payload.download_url)).size, 24);
  assert.deepEqual([...new Set(payloads.map(({ app_code }) => app_code))], [
    "desktop-main", "sub-gateway", "sub-skill-mcp", "sub-identity", "sub-workspace", "sub-session",
  ]);
  assert.ok(payloads.every((payload) => cryptoVerify(null, buildReleaseSignaturePayload(payload), publicKey, Buffer.from(payload.signature, "base64"))));
  const gateway = payloads.find(({ app_code }) => app_code === "sub-gateway");
  assert.equal(gateway.download_url, "https://github.com/release-org/gate-of-ai/releases/download/v0.4.1/Gate-of-AI-darwin-arm64.dmg");
  assert.equal(gateway.github_release_url, "https://github.com/release-org/gate-of-ai/releases/tag/v0.4.1");
  const [mirrored] = buildReleasePayloads([verified.find(({ appCode }) => appCode === "sub-gateway")], {
    githubRepo: repo, tag, downloadBaseUrl: "https://cdn.example/installers/",
  });
  assert.equal(mirrored.download_url, "https://cdn.example/installers/Gate-of-AI-darwin-arm64.dmg");
  assert.equal(mirrored.github_release_url, gateway.github_release_url);

  const notesMd = "Hikoo main release notes\n";
  const notesFile = join(root, "release-notes.md");
  await writeFile(notesFile, notesMd);
  const latest = buildReleasesLatestDoc(verified, { tag, githubRepo: repo, notes: notesMd, requireAllApps: true });
  const releaseAssets = new Map();
  for (const { appCode, appRepo } of APPS) {
    const metadata = join(root, "metadata", appCode);
    await mkdir(metadata, { recursive: true });
    const files = appRepo ? writeStandaloneReleaseAssets(verified, appCode, metadata) : writeReleaseAssets(verified, latest, metadata);
    const manifestArtifacts = latest.apps[appCode].artifacts;
    const metadataNames = appRepo ? ["SHA256SUMS.txt"] : ["SHA256SUMS.txt", "releases-latest.json"];
    assert.equal(files.length, appRepo ? 8 : 9);
    assert.deepEqual(files.map((file) => basename(file)).sort(), [
      ...manifestArtifacts.map(({ filename }) => filename), ...metadataNames,
    ].sort());
    assert.deepEqual((await readdir(metadata)).sort(), metadataNames);
    const sums = await readFile(join(metadata, "SHA256SUMS.txt"), "utf8");
    assert.deepEqual(sums.trimEnd().split("\n").sort(),
      manifestArtifacts.map(({ sha256, filename }) => `${sha256}  ${filename}`).sort());
    const assets = await Promise.all(files.map(async (file) => ({
      name: basename(file), digest: `sha256:${sha256(await readFile(file))}`,
    })));
    releaseAssets.set(appRepo ? `${owner}/${appRepo}` : repo, assets);
  }
  assert.deepEqual(JSON.parse(await readFile(join(root, "metadata", "desktop-main", "releases-latest.json"), "utf8")), latest);
  const conflicting = structuredClone(verified);
  conflicting[1].artifacts[0].filename = conflicting[0].artifacts[0].filename;
  assert.throws(() => writeReleaseAssets(conflicting, latest, root), /Duplicate release asset filename/);

  const cli = fileURLToPath(new URL("./publish-release.mjs", import.meta.url));
  const args = [...dirs.flatMap((dir) => ["--release-dir", relative(root, dir)]),
    "--github-repo", repo, "--require-all-apps", "--notes-file", relative(root, notesFile)];
  const env = {
    ...process.env,
    HIKOO_RELEASE_PRIVATE_KEY_PEM: "", HIKOO_RELEASE_PUBLIC_KEY_PEM: "", HIKOO_RELEASE_KEY_FILE: "",
    HIKOO_PLATFORM_ORIGIN: "", HIKOO_INTERNAL_SECRET: "",
  };
  for (const [name, flags] of [["dry-run", ["--dry-run", "--upload-github"]], ["no-upload", ["--skip-platform"]]]) {
    const output = join(root, `${name}.json`);
    const { stdout } = await exec(process.execPath, [cli, ...args, ...flags, "--releases-latest-out", output], { cwd: root, env });
    assert.equal(JSON.parse(stdout).payloads.length, 24);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(output, "utf8")).apps), Object.keys(latest.apps));
  }

  const stored = new Map();
  const key = (values) => [values.app_code, values.channel, values.os, values.arch].join("/");
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/internal/releases") {
      if (req.headers["x-internal-secret"] !== "mock-secret") return res.writeHead(403).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      stored.set(key(payload), payload);
      res.writeHead(201).end(JSON.stringify({ id: key(payload) }));
    } else if (req.method === "GET" && url.pathname === "/api/releases/latest") {
      const payload = stored.get(key(Object.fromEntries(url.searchParams)));
      res.writeHead(payload ? 200 : 404).end(JSON.stringify(payload ?? null));
    } else {
      res.writeHead(404).end();
    }
  });
  const origin = await listen(t, server);
  const validPlatform = { HIKOO_PLATFORM_ORIGIN: origin, HIKOO_INTERNAL_SECRET: "mock-secret" };

  await t.test("GitHub publication checks platform credentials, the target tag, and release assets", async () => {
    const preload = join(root, "github-fixture.mjs");
    const fixturePath = join(root, "github-fixture.json");
    const pinsDir = join(root, "_hikoo");
    await mkdir(pinsDir);
    const pins = Object.fromEntries(ALL_PINNED_REPOS.map((name, index) => [name, String(index + 1).repeat(40)]));
    await writeFile(join(pinsDir, "release-pins.json"), JSON.stringify({ schemaVersion: 1, repos: pins }));
    await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const fixture = JSON.parse(readFileSync(process.env.HIKOO_GITHUB_TEST_FIXTURE, "utf8"));
childProcess.spawnSync = (command, args) => {
  assert.equal(command, "gh");
  assert.equal(args[0], "api");
  assert.ok(Object.hasOwn(fixture.api, args[1]), args[1]);
  const response = fixture.api[args[1]];
  if (typeof response === "number") return { status: 1, stderr: "gh: fixture (HTTP " + response + ")\n" };
  return { status: 0, stdout: JSON.stringify(response) };
};
childProcess.execFileSync = (command, args) => {
  assert.equal(command, "gh");
  assert.equal(args[0], "release");
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (args[1] === "download") {
    assert.equal(value("--repo"), fixture.mainRepo);
    assert.equal(value("--pattern"), "releases-latest.json");
    return JSON.stringify(fixture.published);
  }
  assert.equal(args[1], "create");
  assert.equal(args[2], fixture.published.tag);
  const notes = args.indexOf("--notes-file");
  assert.ok(notes > 0);
  const files = args.slice(notes + 2);
  const sums = files.find((file) => basename(file) === "SHA256SUMS.txt");
  appendFileSync(fixture.uploadLog, JSON.stringify({
    repo: value("--repo"), target: value("--target"), title: value("--title"),
    verifyTag: args.includes("--verify-tag"), notes: readFileSync(value("--notes-file"), "utf8"),
    files, sums: readFileSync(sums, "utf8"),
  }) + "\n");
  const refPath = "repos/" + value("--repo") + "/git/ref/tags/" + encodeURIComponent(args[2]);
  if (Object.hasOwn(fixture.postCreateRef, refPath)) {
    fixture.api[refPath] = fixture.postCreateRef[refPath];
  } else if (fixture.api[refPath] === 404) {
    fixture.api[refPath] = { object: { type: "commit", sha: value("--target") } };
  }
  return "";
};
syncBuiltinESMExports();
`);
    const releasePath = `repos/${repo}/releases/tags/${tag}`;
    const refPath = `repos/${repo}/git/ref/tags/${tag}`;
    const target = "a".repeat(40), other = "b".repeat(40), annotation = "c".repeat(40);
    const annotationPath = `repos/${repo}/git/tags/${annotation}`;
    const ref = (type, sha) => ({ object: { type, sha } });
    const publishedRelease = { prerelease: false, assets: releaseAssets.get(repo) };
    const standalone = APPS.filter(({ appRepo }) => appRepo).map((app) => ({
      ...app, repo: `${owner}/${app.appRepo}`, target: pins[app.appRepo],
      releasePath: `repos/${owner}/${app.appRepo}/releases/tags/${tag}`,
      refPath: `repos/${owner}/${app.appRepo}/git/ref/tags/${tag}`,
    }));
    const reuseStandalone = Object.fromEntries(standalone.flatMap((app) => [
      [app.releasePath, { prerelease: false, assets: releaseAssets.get(app.repo) }],
      [app.refPath, ref("commit", app.target)],
    ]));
    const newStandalone = Object.fromEntries(standalone.flatMap((app) => [[app.releasePath, 404], [app.refPath, 404]]));
    const [gate, hand] = standalone;
    const cases = [
      {
        name: "missing platform origin",
        api: { [refPath]: 404 },
        platform: { HIKOO_INTERNAL_SECRET: "mock-secret" },
        error: /HIKOO_PLATFORM_ORIGIN/,
      },
      {
        name: "missing internal secret",
        api: { [refPath]: 404 },
        platform: { HIKOO_PLATFORM_ORIGIN: "https://platform.example" },
        error: /HIKOO_INTERNAL_SECRET/,
      },
      {
        name: "plaintext platform origin",
        api: { [refPath]: 404 },
        platform: { HIKOO_PLATFORM_ORIGIN: "http://platform.example", HIKOO_INTERNAL_SECRET: "mock-secret" },
        error: /HTTPS origin or a loopback HTTP origin/,
      },
      {
        name: "all six releases with relative pins",
        api: { ...newStandalone, [refPath]: 404 },
        uploads: [repo, ...standalone.map((app) => app.repo)],
      },
      { name: "matching lightweight tag", api: { [refPath]: ref("commit", target) }, verifyTag: true, uploads: [repo] },
      {
        name: "main tag changes during release creation",
        api: { ...newStandalone, [refPath]: 404 },
        postCreateRef: { [refPath]: ref("commit", other) },
        platform: validPlatform,
        error: /hikoo.*does not point to --github-target/,
        uploads: [repo],
      },
      {
        name: "standalone tag changes during release creation",
        api: { ...newStandalone, [refPath]: 404 },
        postCreateRef: { [hand.refPath]: ref("commit", other) },
        platform: validPlatform,
        error: /hand-of-ai.*does not point to --pins/,
        uploads: [repo, gate.repo, hand.repo],
      },
      { name: "mismatched lightweight tag", api: { [refPath]: ref("commit", other) }, error: /does not point to --github-target/ },
      { name: "matching annotated tag", api: { [refPath]: ref("tag", annotation), [annotationPath]: ref("commit", target) }, uploads: [repo] },
      { name: "mismatched annotated tag", api: { [refPath]: ref("tag", annotation), [annotationPath]: ref("commit", other) }, error: /does not point to --github-target/ },
      { name: "tag lookup denied", api: { [refPath]: 403 }, error: /HTTP 403/ },
      { name: "required tag removed", api: { [refPath]: 404 }, verifyTag: true, error: /Required GitHub tag .* is missing/ },
      { name: "existing release", api: { [releasePath]: publishedRelease, [refPath]: ref("commit", target) } },
      {
        name: "existing release with a mismatched tag",
        api: { [releasePath]: publishedRelease, [refPath]: ref("commit", other) },
        error: /does not point to --github-target/,
      },
      {
        name: "existing release with a missing tag",
        api: { [releasePath]: publishedRelease, [refPath]: 404 },
        error: /Required GitHub tag .* is missing/,
      },
      {
        name: "existing release with different assets",
        api: { [releasePath]: { prerelease: false, assets: publishedRelease.assets.slice(1) }, [refPath]: ref("commit", target) },
        error: /existing GitHub release has different assets/,
      },
      {
        name: "partially published matrix",
        api: {
          [releasePath]: publishedRelease, [refPath]: ref("commit", target),
          ...Object.fromEntries(standalone.slice(1).flatMap((app) => [[app.releasePath, 404], [app.refPath, 404]])),
        },
        uploads: standalone.slice(1).map((app) => app.repo),
      },
      {
        name: "standalone digest mismatch",
        api: {
          [releasePath]: publishedRelease, [refPath]: ref("commit", target),
          [gate.releasePath]: { prerelease: false, assets: releaseAssets.get(gate.repo).map((asset, index) => (
            index === 0 ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : asset
          )) },
        },
        error: /existing GitHub release has different assets/,
      },
      {
        name: "standalone tag conflicts with its pin",
        api: { [releasePath]: publishedRelease, [refPath]: ref("commit", target), [gate.releasePath]: 404, [gate.refPath]: ref("commit", other) },
        error: /gate-of-ai.*does not point to --pins/,
      },
      { name: "missing pins", api: {}, omitPins: true, error: /requires --pins <path>/ },
    ];
    for (const { name, api, error, uploads = [], verifyTag = false, platform, omitPins, postCreateRef = {} } of cases) {
      const output = join(root, `${name}.json`);
      const uploadLog = join(root, `${name}.log`);
      await writeFile(uploadLog, "");
      await writeFile(fixturePath, JSON.stringify({
        api: omitPins ? {} : { ...reuseStandalone, [releasePath]: 404, ...api },
        mainRepo: repo, published: latest, uploadLog, postCreateRef,
      }));
      const run = exec(process.execPath, ["--import", pathToFileURL(preload).href, cli, ...args,
        "--upload-github", "--github-target", target, "--releases-latest-out", output,
        ...(platform ? [] : ["--skip-platform"]),
        ...(verifyTag ? ["--verify-tag"] : []),
        ...(omitPins ? [] : ["--pins", "_hikoo/release-pins.json"]),
      ], { cwd: root, env: { ...env, ...platform, HIKOO_GITHUB_TEST_FIXTURE: fixturePath } });
      if (error) {
        await assert.rejects(run, error, name);
        await assert.rejects(readFile(output), { code: "ENOENT" });
      } else {
        await run;
        const written = JSON.parse(await readFile(output, "utf8"));
        assert.equal(written.tag, tag);
        if (!uploads.includes(repo)) assert.equal(written.publishedAt, latest.publishedAt);
      }
      const created = (await readFile(uploadLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      assert.deepEqual(created.map((upload) => upload.repo), uploads, name);
      for (const upload of created) {
        const app = upload.repo === repo ? APPS[0] : standalone.find((app) => app.repo === upload.repo);
        assert.equal(upload.title, `${app.name} ${tag}`);
        assert.equal(upload.target, app.appRepo ? app.target : target);
        assert.equal(upload.verifyTag, !app.appRepo && verifyTag);
        if (app.appRepo) {
          assert.match(upload.notes, /独立窗口安装包/);
          assert.ok(upload.notes.includes(latest.releaseUrl));
        } else {
          assert.equal(upload.notes, notesMd);
        }
        assert.equal(upload.files.length, app.appRepo ? 8 : 9);
        assert.deepEqual(new Set(upload.files.map((file) => basename(file))), new Set(releaseAssets.get(upload.repo).map(({ name }) => name)));
        const installers = verified.filter(({ appCode }) => appCode === app.appCode).flatMap(({ artifacts }) => artifacts);
        assert.ok(installers.every(({ absPath }) => upload.files.includes(absPath)));
        assert.deepEqual(upload.sums.trimEnd().split("\n").sort(), installers.map(({ sha256, filename }) => `${sha256}  ${filename}`).sort());
      }
    }
  });

  assert.equal(stored.size, 0, "tag conflicts must stop platform registration");
  const registered = await registerAndVerifyReleases(payloads, { platformOrigin: origin, internalSecret: "mock-secret" });
  assert.deepEqual(registered.map(({ id }) => id), payloads.map(key));

  const unknownDir = join(root, "invalid-plugin");
  await mkdir(unknownDir);
  const unknown = structuredClone(verified[0].manifest);
  unknown.desktop.standalonePlugin = "constructor";
  await writeFile(join(unknownDir, "release-manifest.json"), JSON.stringify(unknown));
  await assert.rejects(() => verifyReleaseDir(unknownDir), /Unknown standalonePlugin.*constructor/);
});
