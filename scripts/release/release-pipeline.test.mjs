import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { buildReleasesLatestDoc, validateReleasesLatestDoc } from "./generate-releases-latest.mjs";
import { checkPinnedReposAlignment, checkPreflight, extractContractVersion } from "./preflight-check.mjs";
import { buildReleasePayloads } from "./publish-release.mjs";
import { ALL_PINNED_REPOS, APPS, artifactFormat, assertUniqueAssetNames, CORE_PLUGIN_REPOS, normalizeArtifactFilename, releaseRepositories, RELEASE_TARGETS } from "./release-catalog.mjs";
import { collectGitHubReleaseEntries } from "./sync-github-release.mjs";

test("W4-15 GitHub backfill keeps both Linux installers after checking their release assets", () => {
  const names = ["Hikoo-linux-x64.deb", "Hikoo-linux-x64-installer.tar.gz"];
  const sums = names.map((name, i) => `${String(i + 1).repeat(64)}  ${name}`).join("\n");
  const release = {
    tag_name: "v0.4.1", html_url: "https://github.com/hikoohq/hikoo/releases/tag/v0.4.1",
    assets: names.map(name => ({ name, size: 50, browser_download_url: `https://github.com/hikoohq/hikoo/releases/download/v0.4.1/${name}` })),
  };
  const [entry] = collectGitHubReleaseEntries({ release, sums, allowPartial: true });
  assert.equal(entry.primary.format, "deb");
  assert.deepEqual(entry.artifacts.map(({ format, filename, downloadUrl, releaseUrl }) => [format, filename, downloadUrl, releaseUrl]),
    release.assets.map(({ name, browser_download_url }, i) => [i === 0 ? "deb" : "tar.gz", name, browser_download_url, undefined]));
  assert.throws(() => collectGitHubReleaseEntries({ release, sums: sums.split("\n")[0], allowPartial: true }), /does not match release metadata/);
});

const pins = { schemaVersion: 1, repos: Object.fromEntries(ALL_PINNED_REPOS.map((repo) => [repo, "a".repeat(40)])) };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
const signingEnv = {
  HAS_HIKOO_RELEASE_PRIVATE_KEY_PEM: "true",
  HAS_HIKOO_RELEASE_PUBLIC_KEY_PEM: "true",
  HAS_MACOS_CERTIFICATE_P12: "true",
  HAS_MACOS_CERTIFICATE_PASSWORD: "true",
  HAS_MACOS_SIGN_IDENTITY: "true",
  HAS_APPLE_API_KEY_P8: "true",
  HAS_APPLE_API_KEY_ID: "true",
  HAS_APPLE_API_ISSUER: "true",
  HAS_WIN_CSC_LINK: "true",
  HAS_WIN_CSC_KEY_PASSWORD: "true",
  HAS_HIKOO_PLATFORM_ORIGIN: "true",
  HAS_HIKOO_INTERNAL_SECRET: "true",
};
const manual = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "hikoohq/hikoo",
  GITHUB_SHA: "b".repeat(40),
};
const push = { ...manual, GITHUB_EVENT_NAME: "push", GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v0.4.2-beta.1" };
const desktopVersion = "0.4.1";
const assembler = fileURLToPath(new URL("./assemble-release.mjs", import.meta.url));

test("filenames normalize consistently for all six applications and reject collisions", () => {
  const names = APPS.map((app) => normalizeArtifactFilename(`${app.name}-darwin-arm64.dmg`));
  assert.deepEqual(names, [
    "Hikoo-darwin-arm64.dmg", "Gate-of-AI-darwin-arm64.dmg", "Hand-of-AI-darwin-arm64.dmg",
    "Path-of-AI-darwin-arm64.dmg", "Library-of-AI-darwin-arm64.dmg", "Echoes-of-AI-darwin-arm64.dmg",
  ]);
  assert.equal(normalizeArtifactFilename("Gate  of--AI-setup.exe"), "Gate-of-AI-setup.exe");
  for (const invalid of ["../Hikoo.exe", "Gate&AI.dmg", "..", ""]) {
    assert.throws(() => normalizeArtifactFilename(invalid), /Invalid artifact filename/);
  }
  assert.doesNotThrow(() => assertUniqueAssetNames(names));
  assert.throws(() => assertUniqueAssetNames([...names, names[1].toLowerCase()]), /Duplicate release asset/);
});

test("release workflow resolves the GitHub App installation scope from the pinned catalog", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-release-repos-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await symlink(fileURLToPath(new URL("../../", import.meta.url)), join(root, "_vortex"), "junction");
  const repo = "test-org/hikoo";
  const names = ["hikoo", "gate-of-ai", "hand-of-ai", "path-of-ai", "library-of-ai", "echoes-of-ai"];
  for (const [mode, expected] of [["all", names], ["main-only", ["hikoo"]]]) {
    assert.deepEqual(releaseRepositories(repo, mode), expected.map((name) => `test-org/${name}`));
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { releaseRepositories } from "./_vortex/scripts/release/release-catalog.mjs";
      const { RELEASE_REPO, APPS_MODE } = process.env;
      console.log("repositories=" + releaseRepositories(RELEASE_REPO, APPS_MODE).map((repo) => repo.split("/")[1]).join(","));
    `], { cwd: root, encoding: "utf8", env: { ...process.env, RELEASE_REPO: repo, APPS_MODE: mode } });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trimEnd(), `repositories=${expected.join(",")}`);
  }
});

test("assembly rejects public key files with private material or multiple blocks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-public-key-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pub = join(root, "mixed.pem");
  for (const pem of [publicPem + privatePem, publicPem + publicPem]) {
    await writeFile(pub, pem, { mode: 0o600 });
    const result = spawnSync(process.execPath, [assembler, "--out", join(root, "out"),
      "--pub", pub, "--reuse-plugins", root,
    ], { encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /single SPKI public key PEM block/);
    assert.doesNotMatch(result.stderr, /-----BEGIN/);
  }
});

test("assembly rejects a mismatched Ed25519 keypair before creating output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-keypair-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pub = join(root, "public.pem"), key = join(root, "private.pem"), out = join(root, "output");
  const otherKey = generateKeyPairSync("ed25519").privateKey;
  await writeFile(pub, publicPem);
  await writeFile(key, otherKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const result = spawnSync(process.execPath, [assembler, "--workspace", root, "--out", out, "--pub", pub, "--key", key], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /matching Ed25519 keypair/);
  assert.doesNotMatch(result.stderr, /-----BEGIN/);
  await assert.rejects(stat(out), { code: "ENOENT" });
});

test("assemble-release forwards installer identity for the main app and all five reused plugins", async (t) => {
  const { releaseStatement } = await import("../../packages/ai-law-contracts/dist/plugin.js");
  const root = await mkdtemp(join(tmpdir(), "hikoo-assemble-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pub = join(root, "public.pem");
  await writeFile(pub, publicPem);
  const fixtures = join(root, "signed-plugins");
  const pluginDirs = new Map();
  const channels = ["wechat", "discord"].map(appCode => ({ appCode, pluginId: "hikoo.channel-" + appCode }));
  for (const { appCode, pluginId } of [...APPS, ...channels]) {
    if (!pluginId) continue;
    const pluginDir = join(root, "plugins", appCode);
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({
      id: pluginId, version: desktopVersion, ui: { modes: ["standalone"] },
    }));
    pluginDirs.set(pluginId, pluginDir);
    const archiveName = `${pluginId}-${desktopVersion}-any`;
    const archiveDir = join(fixtures, archiveName);
    await mkdir(archiveDir, { recursive: true });
    const archive = join(archiveDir, `${archiveName}.tar.gz`);
    const bytes = "fixture-plugin-archive";
    await writeFile(archive, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const statement = { pluginId, version: desktopVersion, target: "any", sha256 };
    const signature = sign(null, Buffer.from(releaseStatement(statement)), privateKey).toString("base64");
    await writeFile(archive + ".sha256", `${sha256}  ${basename(archive)}\n`);
    await writeFile(archive + ".signature.json", JSON.stringify({ ...statement, signature }));
  }

  // Exercise Windows pnpm dispatch and run the installer packer on POSIX hosts.
  const preload = join(root, "desktop-fixture.mjs");
  const pnpmEntry = join(root, "pnpm fixture.cjs");
  await writeFile(pnpmEntry, "");
  await writeFile(preload, String.raw`
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";

const hostPlatform = process.platform;
Object.defineProperty(process, "platform", { value: "win32" });
const execFileSync = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) => {
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (args.includes("pack:desktop")) {
    assert.equal(command, process.execPath);
    assert.equal(args[0], process.env.npm_execpath);
    assert.ok(!options.shell);
    if (!args.includes("--standalone-plugin")) {
      const channels = readdirSync(value("--bundled")).filter(name => name.startsWith("hikoo.channel-"));
      assert.ok(channels.some(name => name.startsWith("hikoo.channel-wechat-")));
      assert.ok(!channels.some(name => name.startsWith("hikoo.channel-discord-")));
    }
    const name = value("--name");
    writeFileSync(join(value("--out"), "..", "desktop-args.json"), JSON.stringify(args));
    const directory = join(value("--out"), [name, value("--platform"), value("--arch")].join("-"));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return directory + "\n";
  }
  if (basename(args[0]) === "pack-installer.mjs") {
    writeFileSync(join(value("--out"), "..", "installer-args.json"), JSON.stringify(args.slice(1)));
    if (hostPlatform === "win32") {
      writeFileSync(join(value("--out"), basename(value("--input")) + "-installer.tar.gz"), "fixture installer");
      return "";
    }
  }
  return execFileSync(command, args, options);
};
syncBuiltinESMExports();
`);

  const mainOutput = join(root, "desktop-main");
  const mainBundleId = APPS.find(({ appCode }) => appCode === "desktop-main").bundleId;
  for (const app of APPS) {
    const out = join(root, app.appCode);
    const pluginPaths = app.pluginId ? [pluginDirs.get(app.pluginId)] : [...pluginDirs.values()];
    const reusedPlugins = app.pluginId ? join(mainOutput, "plugins") : fixtures;
    const standalone = app.pluginId ? ["--standalone-plugin", app.pluginId] : [];
    const args = ["--import", pathToFileURL(preload).href, assembler,
      "--workspace", root, "--out", out, "--pub", pub, "--reuse-plugins", reusedPlugins,
      "--app-name", app.name, "--bundle-id", app.bundleId, ...standalone,
      "--platform", "linux", "--arch", "x64", "--installer-formats", "tar.gz",
      ...pluginPaths.flatMap((dir) => ["--plugin", dir]),
    ];
    if (app.appCode === "sub-gateway") {
      const missing = spawnSync(process.execPath, args, {
        encoding: "utf8", env: { ...process.env, npm_execpath: join(root, "missing.cjs") },
      });
      assert.ifError(missing.error);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /npm_execpath to point to an existing pnpm\.cjs/);
    }
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8", env: { ...process.env, npm_execpath: pnpmEntry },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${app.name}\n${result.stderr}`);
    const desktopArgs = JSON.parse(await readFile(join(out, "desktop-args.json"), "utf8"));
    const desktopIconArg = desktopArgs[desktopArgs.indexOf("--icon") + 1];
    assert.equal(basename(desktopIconArg), `${app.iconName}.png`);
    const installerArgs = JSON.parse(await readFile(join(out, "installer-args.json"), "utf8"));
    const { values } = parseArgs({ args: installerArgs, strict: false, options: {
      "app-name": { type: "string" },
      "bundle-id": { type: "string" },
      "standalone-plugin": { type: "string" },
      icon: { type: "string" },
    } });
    assert.equal(values["app-name"], app.name);
    assert.equal(values["bundle-id"], app.bundleId);
    assert.equal(values["standalone-plugin"], app.pluginId);
    assert.equal(basename(values.icon), `${app.iconName}.png`);
    if (app.pluginId) assert.notEqual(values["bundle-id"], mainBundleId);
    const manifest = JSON.parse(await readFile(join(out, "release-manifest.json"), "utf8"));
    const artifact = `desktop/${app.filenamePrefix}-linux-x64-installer.tar.gz`;
    assert.ok(manifest.desktop.artifacts.some(({ path, format }) => path === artifact && format === "tar.gz"));
    const installerResult = process.platform === "win32" ? "installer fixture" : "pack-installer exit=0";
    t.diagnostic(`${app.name} assemble-release exit=${result.status}, ${installerResult}, ${artifact}`);
  }
});

const entry = (app, os, arch, format, part) => ({
  appCode: app.appCode, os, arch, version: desktopVersion,
  artifacts: [{ filename: `${app.filenamePrefix}-${part}.${format}`, format, sha256: "a".repeat(64), bytes: 128 }],
});

test("releases-latest serializes Schema v1 in site order and rejects invalid document fields", () => {
  const verified = APPS.toReversed().flatMap((app) => [
    entry(app, "linux", "x64", "tar.gz", "linux-x64-installer"),
    entry(app, "linux", "x64", "deb", "linux-x64"),
    entry(app, "windows", "x64", "exe", "win32-x64-setup"),
    entry(app, "macos", "x64", "dmg", "darwin-x64"),
    entry(app, "macos", "arm64", "zip", "darwin-arm64"),
    entry(app, "macos", "arm64", "dmg", "darwin-arm64"),
  ]);
  const doc = buildReleasesLatestDoc(verified, { requireAllApps: true, notes: "Release notes" });
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.tag, "v0.4.1");
  assert.equal(doc.releaseUrl, "https://github.com/hikoohq/hikoo/releases/tag/v0.4.1");
  assert.deepEqual(Object.keys(doc.apps), ["desktop-main", "sub-gateway", "sub-skill-mcp", "sub-identity", "sub-workspace", "sub-session"]);
  const artifacts = doc.apps["sub-gateway"].artifacts;
  assert.deepEqual(artifacts.map((item) => [item.os, item.arch, item.format]), [
    ["macos", "arm64", "dmg"], ["macos", "arm64", "zip"], ["macos", "x64", "dmg"],
    ["windows", "x64", "exe"], ["linux", "x64", "deb"], ["linux", "x64", "tar.gz"],
  ]);
  assert.equal(artifacts[0].sizeBytes, 128);
  assert.equal(artifacts[0].url, "https://github.com/hikoohq/gate-of-ai/releases/download/v0.4.1/Gate-of-AI-darwin-arm64.dmg");
  const invalidDocs = [
    [(bad) => { bad.schemaVersion = 2; }, /schemaVersion/],
    [(bad) => { bad.publishedAt = "2026-02-30T12:00:00Z"; }, /publishedAt/],
    [(bad) => { delete bad.apps["sub-session"]; }, /canonical app codes/],
    [(bad) => { bad.apps["sub-session"].artifacts = []; }, /sub-session/],
    [(bad) => { bad.apps["sub-gateway"].artifacts.reverse(); }, /Unsorted/],
    [(bad) => { bad.apps["sub-gateway"].artifacts[0].bytes = 128; }, /Invalid fields/],
    [(bad) => { bad.apps["sub-gateway"].artifacts[0].sizeBytes = 0; }, /sizeBytes/],
    [(bad) => { bad.apps["sub-gateway"].artifacts[0].format = "pkg"; }, /format/],
    [(bad) => { bad.apps["sub-gateway"].artifacts[0].url += "?redirect=1"; }, /url/],
  ];
  for (const [mutate, expected] of invalidDocs) {
    const bad = structuredClone(doc);
    mutate(bad);
    assert.throws(() => validateReleasesLatestDoc(bad, { requireAllApps: true }), expected);
  }
  const partial = buildReleasesLatestDoc(verified.filter(({ appCode }) => appCode === "desktop-main"));
  assert.deepEqual(Object.keys(partial.apps), ["desktop-main"]);
  assert.throws(() => validateReleasesLatestDoc(partial, { requireAllApps: true }), /canonical app codes/);
});

test("release sync validates split and v0.1.1 single-repository assets and preserves their URLs", async (t) => {
  const repo = "hikoohq/hikoo";
  const verified = APPS.flatMap(({ appCode, filenamePrefix }) => RELEASE_TARGETS.map(({ os, platform, arch, suffixes }) => {
    return { appCode, os, arch, version: "0.1.2", artifacts: suffixes.map((suffix) => {
      const filename = `${filenamePrefix}-${platform}-${arch}${suffix}`;
      return { filename, format: artifactFormat(filename), sha256: "a".repeat(64), bytes: 128 };
    }) };
  }));
  const latest = buildReleasesLatestDoc(verified, { requireAllApps: true });
  const githubRelease = (source, tag, apps) => ({
    tag_name: tag,
    html_url: `https://github.com/${source}/releases/tag/${tag}`,
    assets: apps.flatMap(({ artifacts }) => artifacts.map(({ filename, sizeBytes, url, sha256 }) => ({
      name: filename, size: sizeBytes, browser_download_url: url, digest: `sha256:${sha256}`,
    }))),
  });
  const release = { ...githubRelease(repo, latest.tag, [latest.apps["desktop-main"]]), prerelease: false };
  const subReleases = Object.fromEntries(APPS.filter(({ appRepo }) => appRepo).map(({ appCode, appRepo }) => {
    const source = `hikoohq/${appRepo}`;
    return [source, githubRelease(source, latest.tag, [latest.apps[appCode]])];
  }));
  const entries = collectGitHubReleaseEntries({ release, latest, subReleases });
  const urlOptions = { githubRepo: repo, useVerifiedUrls: true };
  const payloads = buildReleasePayloads(entries, urlOptions);
  assert.equal(payloads.length, verified.length);
  const [main, ...standalone] = APPS;
  for (const [app, source] of [[main, release], ...standalone.map((app) => [app, subReleases[`hikoohq/${app.appRepo}`]])]) {
    const appPayloads = payloads.filter(({ app_code }) => app_code === app.appCode);
    assert.equal(appPayloads.length, RELEASE_TARGETS.length);
    for (const payload of appPayloads) {
      assert.equal(payload.github_release_url, source.html_url);
      assert.ok(source.assets.some(({ browser_download_url }) => payload.download_url === browser_download_url));
    }
  }

  const legacy = buildReleasesLatestDoc(verified.map((item) => ({ ...item, version: "0.1.1" })), { requireAllApps: true });
  for (const { artifacts } of Object.values(legacy.apps)) {
    for (const artifact of artifacts) {
      artifact.url = `https://github.com/${repo}/releases/download/${legacy.tag}/${artifact.filename}`;
    }
  }
  assert.equal(validateReleasesLatestDoc(legacy, { requireAllApps: true }), legacy);
  assert.equal(validateReleasesLatestDoc(latest, { requireAllApps: true }), latest);
  const oldRelease = githubRelease(repo, legacy.tag, Object.values(legacy.apps));
  const legacyPayloads = buildReleasePayloads(collectGitHubReleaseEntries({ release: oldRelease, latest: legacy }), urlOptions);
  const sums = oldRelease.assets.map(({ name, digest }) => `${digest.slice("sha256:".length)}  ${name}`).join("\n");
  assert.deepEqual(buildReleasePayloads(collectGitHubReleaseEntries({ release: oldRelease, sums }), urlOptions), legacyPayloads);
  assert.deepEqual(legacyPayloads.map(({ download_url, github_release_url }) => [download_url, github_release_url]),
    payloads.map(({ download_url }) => [
      `https://github.com/${repo}/releases/download/v0.1.1/${download_url.split("/").at(-1)}`,
      oldRelease.html_url,
    ]));

  const gateRepo = "hikoohq/gate-of-ai";
  const gate = subReleases[gateRepo];
  assert.throws(() => collectGitHubReleaseEntries({ release, latest }), /Missing GitHub release for hikoohq\/gate-of-ai@v0\.1\.2/);
  assert.throws(() => collectGitHubReleaseEntries({
    release, latest, subReleases: { ...subReleases, [gateRepo]: { ...gate, tag_name: legacy.tag } },
  }), /Missing GitHub release for hikoohq\/gate-of-ai@v0\.1\.2/);
  const badDigest = { ...gate, assets: [{ ...gate.assets[0], digest: `sha256:${"b".repeat(64)}` }, ...gate.assets.slice(1)] };
  assert.throws(() => collectGitHubReleaseEntries({
    release, latest, subReleases: { ...subReleases, [gateRepo]: badDigest },
  }), /does not match release metadata: sub-gateway/);
  assert.throws(() => collectGitHubReleaseEntries({
    release, latest, subReleases: { ...subReleases, [gateRepo]: { ...gate, prerelease: true } },
  }), /GitHub release for hikoohq\/gate-of-ai@v0\.1\.2 uses a different channel/);

  const gatewayFrom = (source) => {
    const doc = structuredClone(latest);
    for (const artifact of doc.apps["sub-gateway"].artifacts) {
      artifact.url = `https://github.com/${source}/releases/download/${doc.tag}/${artifact.filename}`;
    }
    return doc;
  };
  const outsideOrg = gatewayFrom("other/gate-of-ai");
  const unexpectedRepo = /sub-gateway\/.*unexpected repository other\/gate-of-ai/;
  assert.throws(() => collectGitHubReleaseEntries({ release, latest: outsideOrg, subReleases }), unexpectedRepo);
  const handRepo = "hikoohq/hand-of-ai";
  const wrongApp = gatewayFrom(handRepo);
  const wrongRelease = githubRelease(handRepo, latest.tag, [wrongApp.apps["sub-gateway"], latest.apps["sub-skill-mcp"]]);
  assert.throws(() => collectGitHubReleaseEntries({
    release, latest: wrongApp, subReleases: { ...subReleases, [handRepo]: wrongRelease },
  }), /sub-gateway\/.*unexpected repository hikoohq\/hand-of-ai/);

  const swapped = structuredClone(latest);
  const mainApp = swapped.apps["desktop-main"], gateApp = swapped.apps["sub-gateway"];
  [mainApp.artifacts, gateApp.artifacts] = [gateApp.artifacts, mainApp.artifacts];
  assert.throws(() => collectGitHubReleaseEntries({ release, latest: swapped, subReleases }), /does not match its app, target or format/);

  const wrongFormat = structuredClone(latest);
  wrongFormat.apps["desktop-main"].artifacts[0].format = "zip";
  assert.throws(() => collectGitHubReleaseEntries({ release, latest: wrongFormat, subReleases }), /does not match its app, target or format/);

  const missingTarget = structuredClone(latest);
  missingTarget.apps["desktop-main"].artifacts = missingTarget.apps["desktop-main"].artifacts.filter(({ os }) => os !== "linux");
  assert.throws(() => collectGitHubReleaseEntries({ release, latest: missingTarget, subReleases }), /Missing release target: desktop-main\/linux\/x64/);

  const mainOnly = { ...latest, apps: { "desktop-main": latest.apps["desktop-main"] } };
  assert.throws(() => collectGitHubReleaseEntries({ release, latest: mainOnly }), /expected canonical app codes/);
  const partial = collectGitHubReleaseEntries({ release, latest: mainOnly, allowPartial: true });
  assert.deepEqual(partial.map(({ appCode, os, arch }) => ({ appCode, os, arch })),
    RELEASE_TARGETS.map(({ os, arch }) => ({ appCode: "desktop-main", os, arch })));

  const root = await mkdtemp(join(tmpdir(), "hikoo-release-sync-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preload = join(root, "fetch-fixture.mjs");
  await writeFile(preload, `
import assert from "node:assert/strict";

const responses = new Map(Object.entries(JSON.parse(process.env.HIKOO_SYNC_TEST_FIXTURE)));
globalThis.fetch = async (url) => {
  assert.ok(responses.has(url), url);
  const response = responses.get(url);
  responses.delete(url);
  return Response.json(response);
};
process.on("exit", (code) => {
  if (code === 0) assert.deepEqual([...responses.keys()], []);
});
`);
  const sync = fileURLToPath(new URL("./sync-github-release.mjs", import.meta.url));
  const withoutGate = { ...subReleases };
  delete withoutGate[gateRepo];
  for (const [selected, doc, expected, tagPath, refs] of [
    [release, latest, payloads, "latest", subReleases],
    [oldRelease, legacy, legacyPayloads, "tags/v0.1.1", {}],
    [release, outsideOrg, unexpectedRepo, "latest", withoutGate],
  ]) {
    const latestUrl = `https://github.com/${repo}/releases/download/${doc.tag}/releases-latest.json`;
    const responses = {
      [`https://api.github.com/repos/${repo}/releases/${tagPath}`]: {
        ...selected, assets: [...selected.assets, { name: "releases-latest.json", browser_download_url: latestUrl }],
      },
      [latestUrl]: doc,
      ...Object.fromEntries(Object.entries(refs).map(([source, data]) => [
        `https://api.github.com/repos/${source}/releases/tags/${doc.tag}`, data,
      ])),
    };
    const result = spawnSync(process.execPath, [
      "--import", pathToFileURL(preload).href, sync, "--dry-run",
      ...(tagPath === "latest" ? [] : ["--tag", doc.tag]),
    ], {
      encoding: "utf8",
      env: { ...process.env, HIKOO_SYNC_TEST_FIXTURE: JSON.stringify(responses),
        HIKOO_RELEASE_KEY_FILE: "", HIKOO_RELEASE_PRIVATE_KEY_PEM: "", HIKOO_RELEASE_PUBLIC_KEY_PEM: "" },
    });
    assert.ifError(result.error);
    if (expected instanceof RegExp) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, expected);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).payloads, expected);
    }
  }
});

test("tag pushes force all apps, signing, platform registration, and desktop version parity", () => {
  const env = {
    ...signingEnv, ...push, APPS: "main-only", CHANNEL: "stable", DRY_RUN: "true",
    ALLOW_UNSIGNED_DRY_RUN: "true", ALLOW_UNSIGNED_PUBLISH: "true", ALLOW_UNSIGNED_WINDOWS: "true",
    SKIP_PLATFORM_REGISTER: "true",
    RELEASE_VERSION: "9.9.9",
  };
  assert.throws(
    () => checkPreflight({ pins, desktopVersion, env }),
    /Desktop package\.json version \(0\.4\.1\) does not match release version \(0\.4\.2-beta\.1\)/,
  );
  const out = checkPreflight({ pins, desktopVersion: "0.4.2-beta.1", env });
  assert.equal(out.apps_mode, "all");
  assert.equal(out.release_version, "0.4.2-beta.1");
  assert.equal(out.release_tag, "v0.4.2-beta.1");
  assert.equal(out.channel, "beta");
  assert.equal(out.dry_run, false);
  assert.equal(out.unsigned_build, false);
  assert.equal(out.macos_signed, true);
  assert.equal(out.windows_signed, true);
  assert.equal(out.require_macos_signed, true);
  assert.equal(out.require_windows_signed, true);
  assert.equal(out.require_metadata_signed, true);
  assert.equal(out.use_release_app_token, false);
  assert.equal(out.skip_platform, false);
  assert.equal(out.hikoo_sha, push.GITHUB_SHA);
  assert.equal(out.vortex_sha, pins.repos["vortex-of-ai"]);
  assert.equal(out.release_repo, "hikoohq/hikoo");
  assert.equal(out.is_same_repo, true);
  assert.equal(checkPreflight({ pins, env: { ...env, GITHUB_REF_NAME: "v0.4.2+build-1" } }).channel, "stable");
  assert.throws(() => checkPreflight({ pins, env: { ...env, GITHUB_REF_NAME: "v0.4.2-beta.01" } }), /strict SemVer/);
  assert.throws(() => checkPreflight({ pins, env: { ...env, HAS_MACOS_CERTIFICATE_P12: "" } }), /MACOS_CERTIFICATE_P12/);
  assert.throws(() => checkPreflight({ pins, env: { ...env, HAS_WIN_CSC_LINK: "" } }), /WIN_CSC_LINK/);
  assert.throws(() => checkPreflight({ pins, env: { ...env, HAS_HIKOO_INTERNAL_SECRET: "false" } }), /HIKOO_INTERNAL_SECRET/);
});

test("preflight outputs the full triggering Hikoo commit and rejects malformed SHAs", () => {
  const env = { ...manual, DRY_RUN: "true", ALLOW_UNSIGNED_DRY_RUN: "true" };
  const preflight = (overrides) => checkPreflight({ pins, desktopVersion, env: { ...env, ...overrides } });
  assert.equal(preflight({}).hikoo_sha, manual.GITHUB_SHA);
  for (const GITHUB_SHA of [undefined, "b".repeat(39), "B".repeat(40), manual.GITHUB_SHA + "\n"]) {
    assert.throws(() => preflight({ GITHUB_SHA }), /GITHUB_SHA must be a full lowercase Hikoo commit SHA/);
  }
});

test("preflight rejects plaintext credentials and malformed presence markers without exposing values", () => {
  const env = { ...manual, DRY_RUN: "true", ALLOW_UNSIGNED_DRY_RUN: "true" };
  const value = "fixture credential";
  for (const marker of [
    ...Object.keys(signingEnv),
    "HAS_HIKOO_RELEASES_TOKEN",
    "HAS_HIKOO_RELEASE_APP_ID",
    "HAS_HIKOO_RELEASE_APP_PRIVATE_KEY",
  ]) {
    const original = marker.slice(4);
    for (const name of [marker, original]) {
      assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, [name]: value } }),
        (error) => error.message.includes(name) && !error.message.includes(value));
    }
  }
});

test("manual preflight supports main-only and requires a write PAT to publish across repositories", () => {
  const env = { ...manual, APPS: "main-only", DRY_RUN: "true", ALLOW_UNSIGNED_DRY_RUN: "true" };
  const out = checkPreflight({ pins, desktopVersion, env: { ...env, MIN_SUPPORTED_VERSION: "0.4.0-rc.1" } });
  assert.equal(out.release_tag, "v0.4.1");
  assert.equal(out.apps_mode, "main-only");
  assert.equal(out.dry_run, true);
  assert.equal(out.unsigned_build, true);
  const withCredentials = checkPreflight({ pins, desktopVersion, env: { ...env, ...signingEnv } });
  assert.equal(withCredentials.macos_signed, false);
  assert.equal(withCredentials.windows_signed, false);
  assert.equal(out.min_supported_version, "0.4.0-rc.1");
  assert.equal(out.release_repo, "hikoohq/hikoo");
  for (const bad of ["v0.4.0", "0.04.0", "0.4.0-01", " 0.4.0", "0.4.0\n", "0.4.0+$value", "0.4.0;echo"]) {
    assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, MIN_SUPPORTED_VERSION: bad } }), /min_supported_version/);
  }
  assert.throws(() => checkPreflight({ pins, desktopVersion: "v0.4.1", env }), /strict SemVer/);
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, APPS: "other" } }), /apps/);
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, CHANNEL: "other" } }), /channel/);
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, HIKOO_GITHUB_ORG: "invalid/org" } }), /HIKOO_GITHUB_ORG/);
  const releaseEnv = { ...signingEnv, ...manual, HIKOO_RELEASE_REPO: "example/releases" };
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: {
    ...releaseEnv, APPS: "main-only", DRY_RUN: "false",
  } }), /main-only is only allowed when dry_run=true/);
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: releaseEnv }), /HIKOO_RELEASES_TOKEN/);
  const publish = checkPreflight({ pins, desktopVersion, env: { ...releaseEnv, HAS_HIKOO_RELEASES_TOKEN: "true" } });
  assert.equal(publish.release_repo, "example/releases");
  assert.equal(publish.is_same_repo, false);
  assert.equal(checkPreflight({ pins, desktopVersion, env: { ...manual, ...signingEnv } }).is_same_repo, true);
});

test("allowing unsigned installers still requires official metadata signatures for publication", () => {
  const env = { ...manual, ALLOW_UNSIGNED_PUBLISH: "true", SKIP_PLATFORM_REGISTER: "true" };
  assert.throws(() => checkPreflight({ pins, desktopVersion, env }), /HIKOO_RELEASE_PRIVATE_KEY_PEM/);
  const out = checkPreflight({ pins, desktopVersion, env: {
    ...env, HAS_HIKOO_RELEASE_PRIVATE_KEY_PEM: "true", HAS_HIKOO_RELEASE_PUBLIC_KEY_PEM: "true",
  } });
  assert.equal(out.unsigned_build, true);
  assert.equal(out.macos_signed, false);
  assert.equal(out.windows_signed, false);
  assert.equal(out.require_macos_signed, false);
  assert.equal(out.require_windows_signed, false);
  assert.equal(out.require_metadata_signed, true);
});

test("allow_unsigned_windows strictly keeps macOS and metadata signing mandatory on publish and dry run", () => {
  const macOnlySigningEnv = { ...signingEnv };
  delete macOnlySigningEnv.HAS_WIN_CSC_LINK;
  delete macOnlySigningEnv.HAS_WIN_CSC_KEY_PASSWORD;

  for (const dryRun of ["false", "true"]) {
    const env = { ...manual, ...macOnlySigningEnv, DRY_RUN: dryRun, ALLOW_UNSIGNED_WINDOWS: "true" };
    const out = checkPreflight({ pins, desktopVersion, env });
    assert.equal(out.unsigned_build, false);
    assert.equal(out.macos_signed, true);
    assert.equal(out.windows_signed, false);
    assert.equal(out.require_macos_signed, true);
    assert.equal(out.require_windows_signed, false);
    assert.equal(out.require_metadata_signed, true);

    // Dropping any single macOS signing/notarization secret must fail immediately.
    for (const missingKey of [
      "HAS_MACOS_CERTIFICATE_P12",
      "HAS_MACOS_CERTIFICATE_PASSWORD",
      "HAS_MACOS_SIGN_IDENTITY",
      "HAS_APPLE_API_KEY_P8",
      "HAS_APPLE_API_KEY_ID",
      "HAS_APPLE_API_ISSUER",
    ]) {
      assert.throws(
        () => checkPreflight({ pins, desktopVersion, env: { ...env, [missingKey]: "false" } }),
        new RegExp(missingKey.slice(4)),
      );
    }
  }
});

test("preflight rejects combining both unsigned policies in a dry run", () => {
  assert.throws(() => checkPreflight({ pins, desktopVersion, env: {
    ...manual, ...signingEnv, DRY_RUN: "true", ALLOW_UNSIGNED_DRY_RUN: "true", ALLOW_UNSIGNED_WINDOWS: "true",
  } }), /ALLOW_UNSIGNED_DRY_RUN.*ALLOW_UNSIGNED_WINDOWS/);
});

test("Windows signing credentials must be paired and take precedence over allow_unsigned_windows", () => {
  const env = { ...manual, ...signingEnv, ALLOW_UNSIGNED_WINDOWS: "true", ALLOW_UNSIGNED_PUBLISH: "true" };
  for (const key of ["HAS_WIN_CSC_LINK", "HAS_WIN_CSC_KEY_PASSWORD"]) {
    assert.throws(() => checkPreflight({ pins, desktopVersion, env: { ...env, [key]: "false" } }),
      /Half-configured Windows signing secrets: WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD must be set together/);
  }
  const out = checkPreflight({ pins, desktopVersion, env });
  assert.equal(out.windows_signed, true);
  assert.equal(out.require_windows_signed, true);
  assert.equal(out.require_macos_signed, true);
  assert.equal(out.require_metadata_signed, true);
});

test("preflight validates release GitHub App secret pairing and enables app token only on same-repo publish", () => {
  const base = { ...manual, ...signingEnv };
  assert.throws(
    () => checkPreflight({ pins, desktopVersion, env: { ...base, HAS_HIKOO_RELEASE_APP_ID: "true" } }),
    /Half-configured release GitHub App secrets/,
  );
  assert.throws(
    () => checkPreflight({ pins, desktopVersion, env: { ...base, HAS_HIKOO_RELEASE_APP_PRIVATE_KEY: "true" } }),
    /Half-configured release GitHub App secrets/,
  );
  const withApp = {
    ...base,
    HAS_HIKOO_RELEASE_APP_ID: "true",
    HAS_HIKOO_RELEASE_APP_PRIVATE_KEY: "true",
  };
  assert.equal(checkPreflight({ pins, desktopVersion, env: withApp }).use_release_app_token, true);
  assert.equal(checkPreflight({ pins, desktopVersion, env: { ...withApp, DRY_RUN: "true" } }).use_release_app_token, false);
  assert.equal(
    checkPreflight({
      pins,
      desktopVersion,
      env: { ...withApp, HIKOO_RELEASE_REPO: "example/releases", HAS_HIKOO_RELEASES_TOKEN: "true" },
    }).use_release_app_token,
    false,
  );
  // REQUIRE_RELEASE_APP_TOKEN=true fails fast on same-repo publish if App secrets are missing,
  // while still allowing dry runs and cross-repo releases.
  assert.throws(
    () => checkPreflight({ pins, desktopVersion, env: { ...base, REQUIRE_RELEASE_APP_TOKEN: "true" } }),
    /HIKOO_RELEASE_APP_ID.*HIKOO_RELEASE_APP_PRIVATE_KEY/,
  );
  assert.equal(
    checkPreflight({ pins, desktopVersion, env: { ...withApp, REQUIRE_RELEASE_APP_TOKEN: "true" } }).use_release_app_token,
    true,
  );
  assert.equal(
    checkPreflight({ pins, desktopVersion, env: { ...base, DRY_RUN: "true", REQUIRE_RELEASE_APP_TOKEN: "true" } }).use_release_app_token,
    false,
  );
});
test("manual preflight uses a strict SemVer version override", () => {
  const env = { ...manual, DRY_RUN: "true", ALLOW_UNSIGNED_DRY_RUN: "true" };
  const withOverride = (RELEASE_VERSION) => checkPreflight({ pins, desktopVersion, env: { ...env, RELEASE_VERSION } });
  assert.equal(withOverride("").release_version, desktopVersion);
  assert.equal(withOverride("0.4.2+build.1").release_tag, "v0.4.2+build.1");
  for (const bad of ["v0.4.2", "0.4.2-01", "0.4.2\n"]) {
    assert.throws(() => withOverride(bad), /Release version must be strict SemVer/);
  }
});

test("manual preflight keeps prereleases on beta and bounds the minimum supported version", () => {
  const env = { ...signingEnv, ...manual, DRY_RUN: "true" };
  const prerelease = "0.4.1-beta.10";
  assert.throws(() => checkPreflight({ pins, desktopVersion: prerelease, env }), /Prerelease versions.*stable channel/);
  assert.equal(checkPreflight({ pins, desktopVersion: prerelease, env: { ...env, CHANNEL: "beta" } }).channel, "beta");

  for (const [version, minimum] of [[desktopVersion, "9.0.0"], [prerelease, desktopVersion]]) {
    assert.throws(() => checkPreflight({ pins, desktopVersion: version, env: {
      ...env, CHANNEL: "beta", MIN_SUPPORTED_VERSION: minimum,
    } }), /min_supported_version must be less than or equal/);
  }
  for (const [version, minimum] of [[desktopVersion, desktopVersion], [desktopVersion, "0.4.1+build.1"], [prerelease, "0.4.1-beta.2"]]) {
    assert.equal(checkPreflight({ pins, desktopVersion: version, env: {
      ...env, CHANNEL: "beta", MIN_SUPPORTED_VERSION: minimum,
    } }).min_supported_version, minimum);
  }
});

test("checkPinnedReposAlignment validates all 7 vortex.ref files and all 19 version points across 8 checked-out repos", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-preflight-align-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targetVersion = "0.1.0";
  const vortexSha = pins.repos["vortex-of-ai"];

  await mkdir(join(root, "vortex-of-ai", "packages/ai-sky-shell/desktop"), { recursive: true });
  await writeFile(
    join(root, "vortex-of-ai", "packages/ai-sky-shell/desktop/package.json"),
    JSON.stringify({ version: targetVersion }),
  );
  for (const repo of CORE_PLUGIN_REPOS) {
    await mkdir(join(root, repo, "src"), { recursive: true });
    await writeFile(join(root, repo, "vortex.ref"), `${vortexSha}\n`);
    await writeFile(join(root, repo, "package.json"), JSON.stringify({ version: targetVersion }));
    await writeFile(join(root, repo, "plugin.json"), JSON.stringify({ version: targetVersion }));
    const contractSource = repo === "hand-of-ai"
      ? `export const PLUGIN_VERSION = "${targetVersion}" as const;\nexport const M = { manifestVersion: PLUGIN_MANIFEST_VERSION, version: PLUGIN_VERSION };\n`
      : `export const M = { manifestVersion: PLUGIN_MANIFEST_VERSION, version: '${targetVersion}' };\n`;
    await writeFile(join(root, repo, "src/contract.ts"), contractSource);
  }
  await mkdir(join(root, "market-of-ai"), { recursive: true });
  await writeFile(join(root, "market-of-ai", "vortex.ref"), `${vortexSha}\n`);

  assert.equal(extractContractVersion(`export const PLUGIN_VERSION = "0.1.0" as const;`), "0.1.0");
  assert.equal(extractContractVersion(`manifestVersion: PLUGIN_MANIFEST_VERSION, version: '0.1.0'`), "0.1.0");

  const ok = await checkPinnedReposAlignment({ pins, reposDir: root, releaseVersion: targetVersion });
  assert.equal(ok.checkedDownstreamRefs, 7);
  assert.equal(ok.checkedCorePlugins, 6);

  // Any single vortex.ref mismatch must fail.
  await writeFile(join(root, "market-of-ai", "vortex.ref"), "b".repeat(40) + "\n");
  await assert.rejects(
    checkPinnedReposAlignment({ pins, reposDir: root, releaseVersion: targetVersion }),
    /market-of-ai\/vortex\.ref/,
  );
  await writeFile(join(root, "market-of-ai", "vortex.ref"), `${vortexSha}\n`);

  // Any single src/contract.ts version drift must fail.
  await writeFile(
    join(root, "gate-of-ai", "src/contract.ts"),
    `export const M = { manifestVersion: PLUGIN_MANIFEST_VERSION, version: "0.1.0-beta.1" };\n`,
  );
  await assert.rejects(
    checkPinnedReposAlignment({ pins, reposDir: root, releaseVersion: targetVersion }),
    /gate-of-ai\/src\/contract\.ts/,
  );
  await writeFile(
    join(root, "gate-of-ai", "src/contract.ts"),
    `export const M = { manifestVersion: PLUGIN_MANIFEST_VERSION, version: "${targetVersion}" };\n`,
  );

  // Desktop package.json drift must fail.
  await writeFile(
    join(root, "vortex-of-ai", "packages/ai-sky-shell/desktop/package.json"),
    JSON.stringify({ version: "0.1.0-beta.1" }),
  );
  await assert.rejects(
    checkPinnedReposAlignment({ pins, reposDir: root, releaseVersion: targetVersion }),
    /vortex-of-ai\/packages\/ai-sky-shell\/desktop\/package\.json/,
  );
});
