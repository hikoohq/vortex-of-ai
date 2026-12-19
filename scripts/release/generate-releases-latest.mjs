import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { APPS, assertUniqueAssetNames, DEFAULT_RELEASE_REPO, GITHUB_REPO_RE, isStrictSemver, releaseRepoForApp, SHA256_RE } from "./release-catalog.mjs";

const osOrder = ["macos", "windows", "linux"];
const archOrder = ["arm64", "x64"];
const formatOrder = ["dmg", "zip", "exe", "deb", "tar.gz"];

function compareArtifacts(a, b) {
  return osOrder.indexOf(a.os) - osOrder.indexOf(b.os)
    || archOrder.indexOf(a.arch) - archOrder.indexOf(b.arch)
    || formatOrder.indexOf(a.format) - formatOrder.indexOf(b.format);
}

function assertFields(value, keys, label) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    throw new Error(`Invalid fields for ${label}.`);
  }
}

function httpsUrl(value) {
  if (typeof value !== "string" || !value.startsWith("https://") || value !== value.trim()) return undefined;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

function isIsoTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return false;
  const date = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date);
}

export function validateReleasesLatestDoc(doc, { requireAllApps = false } = {}) {
  assertFields(doc, ["schemaVersion", "version", "tag", "channel", "publishedAt", "releaseUrl", "notes", "apps"], "releases-latest.json");
  if (doc.schemaVersion !== 1 || !isStrictSemver(doc.version) || doc.tag !== `v${doc.version}`) {
    throw new Error("Invalid schemaVersion, version or tag in releases-latest.json.");
  }
  if (!["stable", "beta"].includes(doc.channel) || !isIsoTimestamp(doc.publishedAt)
    || !httpsUrl(doc.releaseUrl) || typeof doc.notes !== "string") {
    throw new Error("Invalid channel, publishedAt, releaseUrl or notes in releases-latest.json.");
  }
  if (!doc.apps || Object.getPrototypeOf(doc.apps) !== Object.prototype || Object.keys(doc.apps).length === 0) {
    throw new Error("releases-latest.json requires an apps map with artifacts.");
  }
  const expectedApps = APPS.filter(({ appCode }) => requireAllApps || Object.hasOwn(doc.apps, appCode));
  const actualAppCodes = Object.keys(doc.apps);
  if (actualAppCodes.length !== expectedApps.length || expectedApps.some(({ appCode }, index) => actualAppCodes[index] !== appCode)) {
    throw new Error("Invalid apps in releases-latest.json: expected canonical app codes in order.");
  }
  const filenames = [];
  for (const { appCode, name } of expectedApps) {
    const app = doc.apps[appCode];
    assertFields(app, ["name", "version", "artifacts"], appCode);
    if (app.name !== name || app.version !== doc.version || !Array.isArray(app.artifacts) || app.artifacts.length === 0) {
      throw new Error(`Invalid name, version or artifacts for ${appCode}.`);
    }
    let previous;
    for (const artifact of app.artifacts) {
      assertFields(artifact, ["os", "arch", "format", "filename", "url", "sha256", "sizeBytes"], `${appCode} artifact`);
      if (!osOrder.includes(artifact.os) || !archOrder.includes(artifact.arch) || !formatOrder.includes(artifact.format)) {
        throw new Error(`Invalid os, arch or format for ${appCode} artifact.`);
      }
      if (typeof artifact.filename !== "string") throw new Error(`Invalid filename for ${appCode} artifact.`);
      const url = httpsUrl(artifact.url);
      if (!url?.pathname.endsWith(`/${encodeURIComponent(artifact.filename)}`) || url.search || url.hash
        || typeof artifact.sha256 !== "string" || !SHA256_RE.test(artifact.sha256)
        || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes <= 0) {
        throw new Error(`Invalid url, sha256 or sizeBytes for ${appCode}/${artifact.filename}.`);
      }
      if (previous && compareArtifacts(previous, artifact) > 0) throw new Error(`Unsorted artifacts for ${appCode}.`);
      previous = artifact;
      filenames.push(artifact.filename);
    }
  }
  assertUniqueAssetNames(filenames);
  return doc;
}

export function buildReleasesLatestDoc(verified, {
  tag = `v${verified[0]?.version}`,
  channel = "stable",
  githubRepo = DEFAULT_RELEASE_REPO,
  notes = "",
  publishedAt = new Date().toISOString(),
  requireAllApps = false,
} = {}) {
  if (!GITHUB_REPO_RE.test(githubRepo) || githubRepo.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("A GitHub owner/repo is required to generate releases-latest.json.");
  }
  const version = verified[0]?.version;
  const encodedTag = encodeURIComponent(tag);
  const apps = {};
  for (const entry of verified) {
    if (!APPS.some(({ appCode }) => entry.appCode === appCode)) throw new Error(`Unknown app code: ${entry.appCode}`);
    if (entry.version !== version) throw new Error(`Release version mismatch for ${entry.appCode}/${entry.os}/${entry.arch}.`);
    const artifacts = apps[entry.appCode] ??= [];
    const repo = releaseRepoForApp(githubRepo, entry.appCode);
    for (const artifact of entry.artifacts) {
      artifacts.push({
        os: entry.os,
        arch: entry.arch,
        format: artifact.format,
        filename: artifact.filename,
        url: `https://github.com/${repo}/releases/download/${encodedTag}/${encodeURIComponent(artifact.filename)}`,
        sha256: artifact.sha256,
        sizeBytes: artifact.bytes,
      });
    }
  }
  const doc = {
    schemaVersion: 1,
    version,
    tag,
    channel,
    publishedAt,
    releaseUrl: `https://github.com/${githubRepo}/releases/tag/${encodedTag}`,
    notes,
    apps: Object.fromEntries(APPS.filter(({ appCode }) => apps[appCode]).map(({ appCode, name }) => [appCode, {
      name,
      version,
      artifacts: apps[appCode].sort(compareArtifacts),
    }])),
  };
  return validateReleasesLatestDoc(doc, { requireAllApps });
}

async function main() {
  const { values } = parseArgs({ options: {
    "release-dir": { type: "string", multiple: true },
    "github-repo": { type: "string", default: DEFAULT_RELEASE_REPO },
    tag: { type: "string" },
    channel: { type: "string", default: "stable" },
    "notes-file": { type: "string" },
    out: { type: "string", default: "releases-latest.json" },
    "require-all-apps": { type: "boolean" },
  } });
  if (!values["release-dir"]?.length) throw new Error("Pass at least one --release-dir.");
  const { verifyReleaseDir } = await import("./publish-release.mjs");
  const verified = [];
  for (const dir of values["release-dir"]) verified.push(await verifyReleaseDir(dir));
  const notes = values["notes-file"] ? await readFile(values["notes-file"], "utf8") : "";
  const doc = buildReleasesLatestDoc(verified, {
    tag: values.tag, channel: values.channel, githubRepo: values["github-repo"], notes,
    requireAllApps: values["require-all-apps"],
  });
  await writeFile(values.out, `${JSON.stringify(doc, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
