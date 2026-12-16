import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { buildReleasesLatestDoc } from "./generate-releases-latest.mjs";
import {
  assertCompleteReleaseMatrix,
  assertPublishedAssetsMatch,
  buildReleasePayloads,
  buildReleaseSignaturePayload,
  registerAndVerifyReleases,
  selectPrimaryArtifact,
  verifyReleaseDir,
  writeReleaseAssets,
} from "./publish-release.mjs";
import { APPS, RELEASE_TARGETS } from "./release-catalog.mjs";
import { collectGitHubReleaseEntries } from "./sync-github-release.mjs";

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

test("mixed release directories produce six isolated app manifests and 24 signed platform records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-unified-publish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const officialKeyFingerprint = sha256(publicKey.export({ type: "spki", format: "der" })).slice(0, 16);
  const tag = "v0.4.1";
  const dirs = [];
  const verified = [];
  for (const app of APPS) {
    for (const { os, arch, platform, suffixes } of RELEASE_TARGETS) {
      const dir = join(root, app.appCode, `${os}-${arch}`);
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
  const repo = "hikoohq/hikoo";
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

  const metadata = join(root, "metadata");
  await mkdir(metadata);
  const latest = buildReleasesLatestDoc(verified, { tag, githubRepo: repo, requireAllApps: true });
  const files = writeReleaseAssets(verified, latest, metadata);
  assert.equal(new Set(files.map((file) => basename(file))).size, files.length);
  const sums = await readFile(join(metadata, "SHA256SUMS.txt"), "utf8");
  const release = { tag_name: tag, html_url: latest.releaseUrl, assets: [] };
  for (const [appCode, app] of Object.entries(latest.apps)) {
    const manifest = JSON.parse(await readFile(join(metadata, `manifest-${appCode}.json`), "utf8"));
    assert.equal(manifest.appCode, appCode);
    assert.deepEqual(Object.keys(manifest.targets), ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"]);
    const appSums = await readFile(join(metadata, `SHA256SUMS-${appCode}.txt`), "utf8");
    assert.deepEqual(appSums.trimEnd().split("\n").sort(), app.artifacts.map(({ sha256, filename }) => `${sha256}  ${filename}`).sort());
    for (const artifact of app.artifacts) {
      assert.ok(sums.includes(`${artifact.sha256}  ${artifact.filename}\n`));
      release.assets.push({ name: artifact.filename, size: artifact.sizeBytes, browser_download_url: artifact.url, digest: `sha256:${artifact.sha256}` });
    }
  }
  assert.deepEqual(JSON.parse(await readFile(join(metadata, "releases-latest.json"), "utf8")), latest);
  const artifactHashes = new Map(release.assets.map(({ name, digest }) => [name, digest.slice("sha256:".length)]));
  const existingAssets = [];
  for (const file of files) existingAssets.push({ name: basename(file), digest: `sha256:${sha256(await readFile(file))}` });
  assert.doesNotThrow(() => assertPublishedAssetsMatch(existingAssets, files, artifactHashes));
  assert.throws(() => assertPublishedAssetsMatch(existingAssets.slice(1), files, artifactHashes), /existing GitHub release has different assets/);
  for (const source of [{ latest }, { sums }]) {
    const synced = buildReleasePayloads(collectGitHubReleaseEntries({ release, ...source }), { githubRepo: repo, tag });
    assert.deepEqual(synced.map(({ app_code, download_url }) => [app_code, download_url]), payloads.map(({ app_code, download_url }) => [app_code, download_url]));
  }
  const conflicting = structuredClone(verified);
  conflicting[1].artifacts[0].filename = conflicting[0].artifacts[0].filename;
  assert.throws(() => writeReleaseAssets(conflicting, latest, metadata), /Duplicate release asset filename/);

  const cli = fileURLToPath(new URL("./publish-release.mjs", import.meta.url));
  const args = [...dirs.flatMap((dir) => ["--release-dir", dir]), "--github-repo", repo, "--require-all-apps"];
  const env = {
    ...process.env,
    HIKOO_RELEASE_PRIVATE_KEY_PEM: "", HIKOO_RELEASE_PUBLIC_KEY_PEM: "", HIKOO_RELEASE_KEY_FILE: "",
    HIKOO_PLATFORM_ORIGIN: "", HIKOO_INTERNAL_SECRET: "",
  };
  for (const [name, flags] of [["dry-run", ["--dry-run", "--upload-github"]], ["no-upload", ["--skip-platform"]]]) {
    const output = join(root, `${name}.json`);
    const { stdout } = await exec(process.execPath, [cli, ...args, ...flags, "--releases-latest-out", output], { env });
    assert.equal(JSON.parse(stdout).payloads.length, 24);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(output, "utf8")).apps), Object.keys(latest.apps));
  }

  await t.test("GitHub publication checks platform credentials, the target tag, and release assets", async () => {
    const preload = join(root, "github-fixture.mjs");
    const fixturePath = join(root, "github-fixture.json");
    await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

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
  if (args[1] === "download") return JSON.stringify(fixture.published);
  assert.equal(args[1], "create");
  assert.equal(args[args.indexOf("--target") + 1], fixture.target);
  assert.equal(args.includes("--verify-tag"), fixture.verifyTag);
  appendFileSync(fixture.uploadLog, "release create\n");
  return "";
};
syncBuiltinESMExports();
`);
    const releasePath = `repos/${repo}/releases/tags/${tag}`;
    const refPath = `repos/${repo}/git/ref/tags/${tag}`;
    const target = "a".repeat(40), other = "b".repeat(40), annotation = "c".repeat(40);
    const annotationPath = `repos/${repo}/git/tags/${annotation}`;
    const ref = (type, sha) => ({ object: { type, sha } });
    const publishedRelease = { prerelease: false, assets: existingAssets };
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
      { name: "new tag", api: { [refPath]: 404 }, upload: true },
      { name: "matching lightweight tag", api: { [refPath]: ref("commit", target) }, verifyTag: true, upload: true },
      { name: "mismatched lightweight tag", api: { [refPath]: ref("commit", other) }, error: /does not point to --github-target/ },
      { name: "matching annotated tag", api: { [refPath]: ref("tag", annotation), [annotationPath]: ref("commit", target) }, upload: true },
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
        api: { [releasePath]: { prerelease: false, assets: existingAssets.slice(1) }, [refPath]: ref("commit", target) },
        error: /existing GitHub release has different assets/,
      },
    ];
    for (const { name, api, error, upload, verifyTag = false, platform } of cases) {
      const output = join(root, `${name}.json`);
      const uploadLog = join(root, `${name}.log`);
      await writeFile(fixturePath, JSON.stringify({ api: { [releasePath]: 404, ...api }, published: latest, uploadLog, target, verifyTag }));
      const run = exec(process.execPath, ["--import", pathToFileURL(preload).href, cli, ...args,
        "--upload-github", "--github-target", target, "--releases-latest-out", output,
        ...(platform ? [] : ["--skip-platform"]),
        ...(verifyTag ? ["--verify-tag"] : []),
      ], { env: { ...env, ...platform, HIKOO_GITHUB_TEST_FIXTURE: fixturePath } });
      if (error) {
        await assert.rejects(run, error, name);
        await assert.rejects(readFile(output), { code: "ENOENT" });
      } else {
        await run;
        const written = JSON.parse(await readFile(output, "utf8"));
        assert.equal(written.tag, tag);
        if (!upload) assert.equal(written.publishedAt, latest.publishedAt);
      }
      if (upload) assert.equal(await readFile(uploadLog, "utf8"), "release create\n");
      else await assert.rejects(readFile(uploadLog), { code: "ENOENT" });
    }
  });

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
  const registered = await registerAndVerifyReleases(payloads, { platformOrigin: origin, internalSecret: "mock-secret" });
  assert.deepEqual(registered.map(({ id }) => id), payloads.map(key));

  const unknownDir = join(root, "invalid-plugin");
  await mkdir(unknownDir);
  const unknown = structuredClone(verified[0].manifest);
  unknown.desktop.standalonePlugin = "constructor";
  await writeFile(join(unknownDir, "release-manifest.json"), JSON.stringify(unknown));
  await assert.rejects(() => verifyReleaseDir(unknownDir), /Unknown standalonePlugin.*constructor/);
});
