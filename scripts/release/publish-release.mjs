import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPrivateKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildReleasesLatestDoc, validateReleasesLatestDoc } from "./generate-releases-latest.mjs";
import { APPS, ARTIFACT_FILENAME_RE, artifactFormat, assertSingleSpkiPublicKeyPem, assertUniqueAssetNames, compareSemver, isStrictSemver, releaseRepoForApp, RELEASE_TARGETS, resolveReleaseChannel, SHA40_RE, SHA256_RE, validatePinsDoc } from "./release-catalog.mjs";

const FORMAT_PRIORITY = {
  macos: ["dmg", "zip"],
  windows: ["exe"],
  linux: ["deb", "appimage", "tar.gz"],
};

export function mapPlatformToReleaseOS(platform) {
  if (platform === "darwin" || platform === "macos") return "macos";
  if (platform === "win32" || platform === "windows") return "windows";
  if (platform === "linux") return "linux";
  throw new Error(`Unsupported release platform: ${platform}`);
}

export function mapArchToReleaseArch(arch) {
  if (arch === "arm64" || arch === "x64" || arch === "universal") return arch;
  throw new Error(`Unsupported release arch: ${arch}`);
}

export function selectPrimaryArtifact(osName, artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error(`No desktop artifacts found for ${osName}.`);
  }
  const order = FORMAT_PRIORITY[osName] ?? [];
  for (const fmt of order) {
    const found = artifacts.find((a) => a.format === fmt);
    if (found) return found;
  }
  return artifacts[0];
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Exact canonical payload shared with DesktopUpdateService
 * (packages/ai-sky-shell/src/update-service.ts) and the Go releases API.
 */
export function buildReleaseSignaturePayload(payload) {
  const sha = String(payload.sha256 ?? "").trim().toLowerCase();
  return Buffer.from(
    `hikoo-release-v1\n${payload.app_code}\n${payload.channel}\n${payload.version}\n${payload.os}\n${payload.arch}\n${sha}\n`,
    "utf8",
  );
}

export function signReleasePayload(payload, privateKeyPem, publicKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`Release signing key must be Ed25519 (got ${key.asymmetricKeyType ?? "unknown"}).`);
  }
  const message = buildReleaseSignaturePayload(payload);
  const sigBuf = cryptoSign(null, message, key);
  if (publicKeyPem?.trim()) {
    const pub = assertSingleSpkiPublicKeyPem(publicKeyPem);
    if (!cryptoVerify(null, message, pub, sigBuf)) {
      throw new Error("Generated Ed25519 release signature did not verify against the supplied public key.");
    }
  }
  return sigBuf.toString("base64");
}

export async function verifyReleaseDir(
  releaseDir,
  {
    requireSigned = false,
    requireMacosSigned = requireSigned,
    requireWindowsSigned = requireSigned,
    requireChecksums = false,
  } = {},
) {
  const dir = resolve(releaseDir);
  const manifestPath = join(dir, "release-manifest.json");
  const sumsPath = join(dir, "SHA256SUMS.txt");
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes);
  if (!manifest.desktop) throw new Error(`Release manifest has no desktop section: ${manifestPath}`);
  const standalonePlugin = manifest.desktop.standalonePlugin;
  const app = APPS.find((entry) => entry.pluginId === standalonePlugin);
  if (!app) throw new Error(`Unknown standalonePlugin in ${manifestPath}: ${JSON.stringify(standalonePlugin)}`);

  const sumsMap = new Map();
  const hasSums = existsSync(sumsPath);
  if (requireChecksums && !hasSums) throw new Error(`Missing SHA256SUMS.txt for ${dir}.`);
  if (hasSums) {
    for (const line of (await readFile(sumsPath, "utf8")).split(/\r?\n/)) {
      if (!line) continue;
      const [digest, relPath] = [line.slice(0, 64).toLowerCase(), line.slice(66)];
      if (!SHA256_RE.test(digest) || !["  ", " *"].includes(line.slice(64, 66)) || !relPath || sumsMap.has(relPath)) {
        throw new Error(`Invalid or duplicate entry in ${sumsPath}.`);
      }
      sumsMap.set(relPath, digest);
    }
  }
  if ((requireChecksums || sumsMap.has("release-manifest.json")) && sumsMap.get("release-manifest.json") !== sha256(manifestBytes)) {
    throw new Error(`SHA256SUMS.txt mismatch for ${manifestPath}.`);
  }

  const osName = mapPlatformToReleaseOS(manifest.desktop.platform);
  const arch = mapArchToReleaseArch(manifest.desktop.arch);
  const version = String(manifest.desktop.appVersion ?? "").trim().replace(/^v/, "");
  if (!isStrictSemver(version)) throw new Error(`Invalid desktop.appVersion in ${manifestPath}.`);

  const verifiedArtifacts = [];
  for (const artifact of manifest.desktop.artifacts ?? []) {
    const filename = typeof artifact.path === "string" && artifact.path.split("/")[1];
    if (!filename || !ARTIFACT_FILENAME_RE.test(filename) || filename === "." || filename === ".." || artifact.path !== `desktop/${filename}`) {
      throw new Error(`Invalid desktop artifact path in ${manifestPath}: ${JSON.stringify(artifact.path)}`);
    }
    if (artifact.format !== artifactFormat(filename)) throw new Error(`Artifact format mismatch for ${filename}.`);
    const absPath = join(dir, artifact.path);
    const st = await lstat(absPath);
    if (!st.isFile() || st.size === 0 || (artifact.bytes !== undefined && artifact.bytes !== st.size)) {
      throw new Error(`Invalid artifact size or file type for ${absPath}.`);
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(absPath)) hash.update(chunk);
    const actualSha = hash.digest("hex");
    if (actualSha !== String(artifact.sha256).toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${absPath}: manifest=${artifact.sha256}, actual=${actualSha}`);
    }
    if ((requireChecksums || sumsMap.has(artifact.path)) && sumsMap.get(artifact.path) !== actualSha) {
      throw new Error(`SHA256SUMS.txt mismatch for ${artifact.path}`);
    }
    if (osName === "macos" && requireMacosSigned && (artifact.signed !== true || artifact.notarized !== true)) {
      throw new Error(`macOS artifact ${artifact.path} must be signed and notarized when --require-signed or --require-macos-signed is enabled.`);
    }
    if (osName === "windows" && requireWindowsSigned && artifact.signed !== true) {
      throw new Error(`Windows artifact ${artifact.path} must be Authenticode-signed when --require-signed or --require-windows-signed is enabled.`);
    }
    verifiedArtifacts.push({
      format: artifact.format,
      path: artifact.path,
      absPath,
      filename,
      sha256: actualSha,
      bytes: st.size,
      signed: artifact.signed,
      notarized: artifact.notarized,
    });
  }

  const primary = selectPrimaryArtifact(osName, verifiedArtifacts);

  return {
    dir,
    manifest,
    appCode: app.appCode,
    version,
    os: osName,
    arch,
    minSupportedVersion: manifest.desktop.minSupportedVersion || "",
    primary,
    artifacts: verifiedArtifacts,
    sumsPath: hasSums ? sumsPath : undefined,
  };
}

export function buildReleasePayloads(verifiedList, options) {
  assertUniqueReleaseTargets(verifiedList);
  const {
    channel,
    tag,
    githubRepo,
    downloadBaseUrl,
    useVerifiedUrls = false,
    notesMd = "",
    minSupportedVersion = "",
    setLatest = true,
    signingPrivateKeyPem = "",
    signingPublicKeyPem = "",
    requireSigned = false,
    requireMetadataSigned = requireSigned,
  } = options;
  const normalizedBase = downloadBaseUrl?.trim().replace(/\/+$/, "");
  const repo = githubRepo?.trim();
  const releaseTag = tag?.trim() || (verifiedList[0] ? `v${verifiedList[0].version}` : "");
  const encodedTag = encodeURIComponent(releaseTag);
  const privPem = signingPrivateKeyPem?.trim() || "";
  const pubPem = signingPublicKeyPem?.trim() || "";
  if (requireMetadataSigned && !privPem) {
    throw new Error("--require-signed / --require-metadata-signed requires --signing-key (or HIKOO_RELEASE_PRIVATE_KEY_PEM) to sign release metadata.");
  }

  return verifiedList.map((entry) => {
    const releaseBase = repo && releaseTag ? `https://github.com/${releaseRepoForApp(repo, entry.appCode)}/releases` : "";
    const verifiedReleaseUrl = useVerifiedUrls === true ? entry.releaseUrl : undefined;
    const artifactUrl = (artifact) => {
      const filename = encodeURIComponent(artifact.filename);
      const verifiedUrl = useVerifiedUrls === true ? artifact.downloadUrl : undefined;
      const url = normalizedBase ? `${normalizedBase}/${filename}`
        : (verifiedUrl ?? (releaseBase ? `${releaseBase}/download/${encodedTag}/${filename}` : ""));
      if (!url) throw new Error("Supply either --download-base-url or --github-repo + --tag to construct artifact download URLs.");
      return url;
    };
    const effectiveMin = minSupportedVersion || entry.minSupportedVersion || "";
    if (effectiveMin && !isStrictSemver(effectiveMin)) throw new Error("min_supported_version must be strict SemVer.");
    if (effectiveMin && compareSemver(effectiveMin, entry.version) > 0) {
      throw new Error("min_supported_version must be less than or equal to the release version.");
    }
    const payload = {
      app_code: entry.appCode,
      channel: resolveReleaseChannel(entry.version, channel),
      version: entry.version,
      os: entry.os,
      arch: entry.arch,
      format: entry.primary.format,
      download_url: artifactUrl(entry.primary),
      github_release_url: verifiedReleaseUrl ?? (releaseBase ? `${releaseBase}/tag/${encodedTag}` : ""),
      sha256: entry.primary.sha256,
      file_size: entry.primary.bytes,
      ...(effectiveMin ? { min_supported_version: effectiveMin } : {}),
      notes_md: notesMd,
      set_latest: setLatest,
    };
    if (privPem) {
      payload.signature = signReleasePayload(payload, privPem, pubPem);
    }
    payload.artifacts = (entry.artifacts ?? [entry.primary]).map((artifact) => ({
      format: artifact.format,
      filename: artifact.filename,
      download_url: artifactUrl(artifact),
      sha256: artifact.sha256,
      file_size: artifact.bytes,
      ...(privPem ? { signature: signReleasePayload({ ...payload, sha256: artifact.sha256 }, privPem, pubPem) } : {}),
    }));
    return payload;
  });
}

function httpJson(urlStr, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(urlStr);
  const client = url.protocol === "https:" ? httpsRequest : httpRequest;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolvePromise, reject) => {
    const req = client(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : {}),
        ...headers,
      },
      timeout: 20_000,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.once("error", reject);
      res.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
        resolvePromise({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.once("timeout", () => req.destroy(new Error(`HTTP timeout: ${method} ${urlStr}`)));
    req.once("error", reject);
    req.end(payload);
  });
}

function validatePlatformRegistration({ platformOrigin, internalSecret }) {
  const origin = platformOrigin?.trim();
  if (!origin) throw new Error("Supply --platform-origin (or HIKOO_PLATFORM_ORIGIN) to register releases.");
  let endpoint;
  try {
    endpoint = new URL(origin.replace(/\/+$/, ""));
  } catch {
    throw new Error("HIKOO_PLATFORM_ORIGIN must be a valid URL.");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:"))
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") {
    throw new Error("HIKOO_PLATFORM_ORIGIN must be an HTTPS origin or a loopback HTTP origin.");
  }
  if (!internalSecret?.trim()) throw new Error("Missing internal secret (pass --internal-secret or HIKOO_INTERNAL_SECRET).");
  return { origin: endpoint.origin, internalSecret };
}

export async function registerAndVerifyReleases(payloads, options) {
  return registerReleases(payloads, validatePlatformRegistration(options));
}

async function registerReleases(payloads, { origin, internalSecret }) {
  const results = [];
  for (const payload of payloads) {
    const target = `${payload.app_code}/${payload.os}/${payload.arch}`;
    const pub = await httpJson(`${origin}/api/internal/releases`, {
      method: "POST",
      headers: { "X-Internal-Secret": internalSecret },
      body: payload,
    });
    if (pub.status !== 201 && pub.status !== 200) {
      throw new Error(`POST /api/internal/releases failed for ${target} (HTTP ${pub.status}): ${JSON.stringify(pub.body)}`);
    }
    const query = new URLSearchParams({
      app_code: payload.app_code,
      channel: payload.channel,
      os: payload.os,
      arch: payload.arch,
    });
    const historical = payload.set_latest === false;
    if (historical && (!pub.body?.id || pub.body.version !== payload.version || pub.body.is_latest !== false)) {
      throw new Error(`Post-publish verification failed for ${target}: invalid historical release receipt.`);
    }
    const verify = await httpJson(`${origin}/api/releases${historical ? "" : "/latest"}?${query}`);
    const remote = historical
      ? Array.isArray(verify.body?.releases) && verify.body.releases.find(row => row?.id === pub.body.id)
      : verify.body;
    const remoteArtifacts = remote?.artifacts;
    const artifactsMatch = !Array.isArray(remoteArtifacts) || !Array.isArray(payload.artifacts) ||
      (remoteArtifacts.length === payload.artifacts.length && payload.artifacts.every(artifact => remoteArtifacts.some(remote =>
        remote?.format === artifact.format && remote.sha256 === artifact.sha256 && (!artifact.signature || remote.signature === artifact.signature))));
    if (
      verify.status !== 200 ||
      !remote ||
      (historical && (remote.is_latest !== false || remote.app_code !== payload.app_code ||
        remote.channel !== payload.channel || remote.os !== payload.os || remote.arch !== payload.arch)) ||
      remote.sha256 !== payload.sha256 ||
      remote.version !== payload.version ||
      (payload.signature && remote.signature !== payload.signature) ||
      !artifactsMatch
    ) {
      throw new Error(
        `Post-publish verification failed for ${target}: HTTP ${verify.status} ${JSON.stringify(remote)}`,
      );
    }
    results.push({ target: `${payload.app_code}/${payload.channel}/${payload.os}/${payload.arch}`, id: pub.body.id, version: payload.version, sha256: payload.sha256, ...(payload.signature ? { signed: true } : {}) });
  }
  return results;
}

function assertUniqueReleaseTargets(entries) {
  const targets = new Set();
  for (const entry of entries) {
    const target = `${entry.appCode}/${entry.os}/${entry.arch}`;
    if (targets.has(target)) throw new Error(`Duplicate release target: ${target}`);
    targets.add(target);
  }
}

export function assertCompleteReleaseMatrix(entries, publicKeyPem) {
  assertUniqueReleaseTargets(entries);
  const officialFingerprint = publicKeyPem
    ? sha256(assertSingleSpkiPublicKeyPem(publicKeyPem).export({ type: "spki", format: "der" })).slice(0, 16)
    : undefined;
  for (const app of APPS) {
    for (const { os, arch, platform, suffixes } of RELEASE_TARGETS) {
      const target = `${app.appCode}/${os}/${arch}`;
      const entry = entries.find((item) => item.appCode === app.appCode && item.os === os && item.arch === arch);
      if (!entry) throw new Error(`Missing release target: ${target}`);
      const names = new Set(entry.artifacts.map(({ filename }) => filename));
      const expected = suffixes.map((suffix) => `${app.filenamePrefix}-${platform}-${arch}${suffix}`);
      if (names.size !== expected.length || !expected.every((name) => names.has(name))) {
        throw new Error(`Unexpected installers for ${target}; expected ${expected.join(", ")}.`);
      }
      const { desktop } = entry.manifest;
      if (desktop.appName !== app.name || desktop.bundleId !== app.bundleId) {
        throw new Error(`App name or bundle ID mismatch for ${target}.`);
      }
    }
  }
  for (const { os, arch } of RELEASE_TARGETS) {
    const fingerprints = new Set(entries.filter((entry) => entry.os === os && entry.arch === arch)
      .map(({ manifest }) => manifest.officialKeyFingerprint));
    const [fingerprint] = fingerprints;
    if (fingerprints.size !== 1 || !/^[0-9a-f]{16}$/.test(fingerprint)
      || (officialFingerprint && fingerprint !== officialFingerprint)) {
      throw new Error(`Apps for ${os}/${arch} must share an Ed25519 publisher key.`);
    }
  }
  if (entries.some(({ os, arch }) => !RELEASE_TARGETS.some((target) => target.os === os && target.arch === arch))) {
    throw new Error("Unexpected target in the unified release matrix.");
  }
}

function formatSums(artifacts) {
  return `${artifacts.map(({ filename, sha256 }) => [filename, sha256])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([filename, sha256]) => `${sha256}  ${filename}`).join("\n")}\n`;
}

function writeAppReleaseAssets(verified, appCode, metadataDir, extraMetadata = []) {
  const entries = verified.filter((entry) => entry.appCode === appCode);
  assertUniqueReleaseTargets(entries);
  const artifacts = entries.flatMap((entry) => entry.artifacts);
  if (!artifacts.length) throw new Error(`No artifacts to upload to GitHub Release for ${appCode}.`);
  const metadata = [["SHA256SUMS.txt", formatSums(artifacts)], ...extraMetadata];
  assertUniqueAssetNames([...artifacts.map(({ filename }) => filename), ...metadata.map(([name]) => name)]);
  const files = artifacts.map(({ absPath }) => absPath);
  for (const [name, contents] of metadata) {
    const file = join(metadataDir, name);
    writeFileSync(file, contents, { flag: "wx" });
    files.push(file);
  }
  return files;
}

export function writeReleaseAssets(verified, latestDoc, metadataDir) {
  return writeAppReleaseAssets(verified, "desktop-main", metadataDir, [
    ["releases-latest.json", `${JSON.stringify(latestDoc, null, 2)}\n`],
  ]);
}

export function writeStandaloneReleaseAssets(verified, appCode, metadataDir) {
  return writeAppReleaseAssets(verified, appCode, metadataDir);
}

function readGitHubResource(repoPath) {
  const result = spawnSync("gh", ["api", repoPath], { encoding: "utf8", maxBuffer: 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === 0) return JSON.parse(result.stdout);
  if (result.status === 1 && /\(HTTP 404\)\s*$/.test(result.stderr)) return undefined;
  throw new Error(`Unable to read GitHub API ${repoPath}: ${result.stderr.trim()}`);
}

function findPublishedRelease(githubRepo, tag) {
  return readGitHubResource(`repos/${githubRepo}/releases/tags/${encodeURIComponent(tag)}`);
}

export function assertRemoteTagMatchesTarget(githubRepo, tag, target, { requireExisting = false, targetOption = "--github-target" } = {}) {
  const gitPath = `repos/${githubRepo}/git`;
  const ref = readGitHubResource(`${gitPath}/ref/tags/${encodeURIComponent(tag)}`);
  if (ref === undefined) {
    if (requireExisting) throw new Error(`Required GitHub tag ${githubRepo}@${tag} is missing.`);
    return;
  }

  let object = ref?.object;
  const seen = new Set();
  while (object?.type === "tag") {
    if (!SHA40_RE.test(object.sha ?? "") || seen.has(object.sha)) {
      throw new Error(`Invalid annotated GitHub tag: ${githubRepo}@${tag}.`);
    }
    seen.add(object.sha);
    object = readGitHubResource(`${gitPath}/tags/${object.sha}`)?.object;
  }
  if (object?.type !== "commit" || object.sha !== target) {
    throw new Error(`GitHub tag ${githubRepo}@${tag} does not point to ${targetOption} ${target}.`);
  }
}

export function assertPublishedAssetsMatch(assets, files, artifactHashes) {
  const published = new Map(assets.map(({ name, digest }) => [name, digest]));
  const expected = new Map(files.map((file) => {
    const name = basename(file);
    return [name, `sha256:${artifactHashes.get(name) ?? sha256(readFileSync(file))}`];
  }));
  if (expected.size !== published.size || [...expected].some(([name, digest]) => published.get(name) !== digest)) {
    throw new Error("The existing GitHub release has different assets. Publish the updated build with a new version tag.");
  }
}

function uploadToGitHubRelease(files, { githubRepo, title, tag, channel, notesFile, target, verifyTag }) {
  assertUniqueAssetNames(files.map((file) => basename(file)));
  // gh stages the assets on a draft before making the release visible.
  execFileSync("gh", [
    "release", "create", tag, "--repo", githubRepo, "--title", title,
    ...(target ? ["--target", target] : []),
    ...(verifyTag ? ["--verify-tag"] : []),
    ...(channel === "beta" ? ["--prerelease"] : []),
    ...(notesFile ? ["--notes-file", notesFile] : ["--generate-notes"]),
    ...files,
  ], { stdio: ["ignore", 2, 2] });
}

function publishGitHubReleases(verified, latestDoc, { githubRepo, apps, pins, target, verifyTag, notesFile, requireAllApps }) {
  const { tag, channel } = latestDoc;
  const artifactHashes = new Map(verified.flatMap(({ artifacts }) => artifacts.map(({ filename, sha256 }) => [filename, sha256])));
  for (const { appCode, appRepo, name } of apps) {
    const repo = releaseRepoForApp(githubRepo, appCode);
    const releaseTarget = appRepo ? pins[appRepo] : target;
    const targetOption = appRepo ? "--pins" : undefined;
    const releaseVerifyTag = !appRepo && verifyTag;
    const existing = findPublishedRelease(repo, tag);
    if (releaseTarget) {
      assertRemoteTagMatchesTarget(repo, tag, releaseTarget, {
        requireExisting: releaseVerifyTag || Boolean(existing),
        targetOption,
      });
    }
    if (existing) {
      if (existing.draft || existing.prerelease !== (channel === "beta")) {
        throw new Error(`GitHub release ${repo}@${tag} is a draft or uses a different channel.`);
      }
      if (!appRepo) {
        const published = validateReleasesLatestDoc(JSON.parse(execFileSync("gh", [
          "release", "download", tag, "--repo", repo, "--pattern", "releases-latest.json", "--output", "-",
        ], { encoding: "utf8" })), { requireAllApps });
        latestDoc = { ...latestDoc, publishedAt: published.publishedAt };
      }
    }

    const metadataDir = mkdtempSync(join(tmpdir(), "hikoo-release-assets-"));
    try {
      const files = appRepo
        ? writeStandaloneReleaseAssets(verified, appCode, metadataDir)
        : writeReleaseAssets(verified, latestDoc, metadataDir);
      if (existing) {
        assertPublishedAssetsMatch(existing.assets, files, artifactHashes);
        console.error(`Reusing GitHub release ${repo}@${tag} after verifying its asset digests.`);
        continue;
      }
      let releaseNotesFile = notesFile;
      if (appRepo) {
        releaseNotesFile = join(metadataDir, "release-notes.md");
        writeFileSync(releaseNotesFile, `此版本提供 ${name} 的独立窗口安装包。\n\n主应用请前往 [Hikoo ${tag}](${latestDoc.releaseUrl})。\n`);
      }
      uploadToGitHubRelease(files, {
        githubRepo: repo, title: `${name} ${tag}`, tag, channel, target: releaseTarget,
        verifyTag: releaseVerifyTag, notesFile: releaseNotesFile,
      });
      if (releaseTarget) {
        assertRemoteTagMatchesTarget(repo, tag, releaseTarget, { requireExisting: true, targetOption });
      }
    } finally {
      rmSync(metadataDir, { recursive: true, force: true });
    }
  }
  return latestDoc;
}

async function main() {
  const { values } = parseArgs({
    options: {
      "release-dir": { type: "string", multiple: true },
      channel: { type: "string" },
      tag: { type: "string" },
      "github-repo": { type: "string" },
      "download-base-url": { type: "string" },
      "platform-origin": { type: "string" },
      "internal-secret": { type: "string" },
      "notes-file": { type: "string" },
      "releases-latest-out": { type: "string" },
      "require-all-apps": { type: "boolean" },
      "github-target": { type: "string" },
      pins: { type: "string" },
      "verify-tag": { type: "boolean", default: false },
      "min-supported-version": { type: "string" },
      "signing-key": { type: "string" },
      "signing-pub": { type: "string" },
      "set-latest": { type: "string", default: "true" },
      "upload-github": { type: "boolean", default: false },
      "skip-platform": { type: "boolean", default: false },
      "require-signed": { type: "boolean", default: false },
      "require-macos-signed": { type: "boolean", default: false },
      "require-windows-signed": { type: "boolean", default: false },
      "require-metadata-signed": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const releaseDirs = values["release-dir"] ?? [];
  if (!releaseDirs.length) throw new Error("Pass at least one --release-dir produced by assemble-release.mjs.");
  const target = values["github-target"];
  if (target && !SHA40_RE.test(target)) throw new Error("--github-target must be a full commit SHA.");
  const verifyTag = values["verify-tag"];
  if (verifyTag && !target) throw new Error("--verify-tag requires --github-target.");
  const githubRepo = values["github-repo"];
  if (values["upload-github"] && !githubRepo) throw new Error("--upload-github requires --github-repo (e.g. hikoohq/hikoo).");
  const platform = values["dry-run"] || values["skip-platform"] ? undefined : validatePlatformRegistration({
    platformOrigin: values["platform-origin"]?.trim() || process.env.HIKOO_PLATFORM_ORIGIN?.trim(),
    internalSecret: values["internal-secret"]?.trim() || process.env.HIKOO_INTERNAL_SECRET?.trim(),
  });
  const requireAllApps = Boolean(values["require-all-apps"]);
  const notesFile = values["notes-file"] ? resolve(values["notes-file"]) : undefined;
  const notesMd = notesFile ? await readFile(notesFile, "utf8") : "";
  const signingKeyFile = values["signing-key"]?.trim() || process.env.HIKOO_RELEASE_KEY_FILE?.trim();
  const signingPrivateKeyPem = signingKeyFile
    ? await readFile(resolve(signingKeyFile), "utf8")
    : (process.env.HIKOO_RELEASE_PRIVATE_KEY_PEM?.trim() || "");
  const signingPubFile = values["signing-pub"]?.trim();
  const signingPublicKeyPem = signingPubFile
    ? await readFile(resolve(signingPubFile), "utf8")
    : (process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim() || "");
  const requireSigned = Boolean(values["require-signed"]);
  const requireMacosSigned = requireSigned || Boolean(values["require-macos-signed"]);
  const requireWindowsSigned = requireSigned || Boolean(values["require-windows-signed"]);
  const requireMetadataSigned = requireSigned || Boolean(values["require-metadata-signed"]);
  const verified = [];
  for (const dir of releaseDirs) {
    verified.push(await verifyReleaseDir(dir, {
      requireSigned,
      requireMacosSigned,
      requireWindowsSigned,
      requireChecksums: requireAllApps,
    }));
  }
  if (requireAllApps) assertCompleteReleaseMatrix(verified, signingPublicKeyPem);
  assertUniqueAssetNames(verified.flatMap(({ artifacts }) => artifacts.map(({ filename }) => filename)));

  const tag = values.tag?.trim() || `v${verified[0].version}`;
  const channel = resolveReleaseChannel(verified[0].version, values.channel);
  const payloads = buildReleasePayloads(verified, {
    channel,
    tag,
    githubRepo,
    downloadBaseUrl: values["download-base-url"],
    notesMd,
    minSupportedVersion: values["min-supported-version"]?.trim() || "",
    setLatest: values["set-latest"] !== "false",
    signingPrivateKeyPem,
    signingPublicKeyPem,
    requireSigned,
    requireMetadataSigned,
  });
  const latestOut = values["releases-latest-out"] ?? (githubRepo ? "releases-latest.json" : undefined);
  let latestDoc = latestOut && buildReleasesLatestDoc(verified, { tag, channel, githubRepo, notes: notesMd, requireAllApps });
  const uploadGitHub = !values["dry-run"] && values["upload-github"];
  if (uploadGitHub) {
    const apps = APPS.filter(({ appCode, appRepo }) => !appRepo || verified.some((entry) => entry.appCode === appCode));
    let pins;
    if (apps.some(({ appRepo }) => appRepo)) {
      if (!values.pins) throw new Error("--upload-github with standalone apps requires --pins <path>.");
      pins = validatePinsDoc(JSON.parse(await readFile(values.pins, "utf8")));
    }
    latestDoc = publishGitHubReleases(verified, latestDoc, { githubRepo, apps, pins, target, verifyTag, notesFile, requireAllApps });
  }

  if (latestDoc) writeFileSync(latestOut, `${JSON.stringify(latestDoc, null, 2)}\n`);

  if (values["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, tag, payloads }, null, 2));
    return;
  }

  if (values["skip-platform"]) {
    console.log(JSON.stringify({ publishedToGitHub: Boolean(values["upload-github"]), skippedPlatform: true, tag, payloads }, null, 2));
    return;
  }

  const registered = await registerReleases(payloads, platform);
  console.log(JSON.stringify({ published: true, tag, payloads, registered }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
