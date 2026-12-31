import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { validateReleasesLatestDoc } from "./generate-releases-latest.mjs";
import { buildReleasePayloads, registerAndVerifyReleases, selectPrimaryArtifact } from "./publish-release.mjs";
import { APPS, artifactFormat, DEFAULT_RELEASE_REPO, GITHUB_REPO_RE, isStrictSemver, releaseRepoForApp, RELEASE_TARGETS } from "./release-catalog.mjs";

export { DEFAULT_RELEASE_REPO };

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "hikoo-release-sync" },
  });
  if (!res.ok) throw new Error(`GET ${url} failed (HTTP ${res.status}): ${await res.text()}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "User-Agent": "hikoo-release-sync" } });
  if (!res.ok) throw new Error(`GET ${url} failed (HTTP ${res.status})`);
  return res.text();
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(trimmed);
    if (!match || map.has(match[2])) throw new Error("Invalid or duplicate line in GitHub SHA256SUMS.txt.");
    map.set(match[2], match[1].toLowerCase());
  }
  return map;
}

function repositoryFromReleaseUrl(url) {
  return new URL(url).pathname.split("/").slice(1, 3).join("/");
}

export function collectGitHubReleaseEntries({ release, latest, sums, allowPartial = false, subReleases = {} }) {
  const version = String(release.tag_name ?? "").slice(1);
  if (release.tag_name !== `v${version}` || !isStrictSemver(version)) throw new Error("GitHub release tag must be v followed by strict SemVer.");
  const assets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
  if (latest) {
    validateReleasesLatestDoc(latest, { requireAllApps: !allowPartial });
    if (latest.tag !== release.tag_name || latest.releaseUrl !== release.html_url) {
      throw new Error("releases-latest.json does not identify the selected GitHub release.");
    }
  }
  const mainRepo = repositoryFromReleaseUrl(release.html_url);
  const sources = new Map([[mainRepo, { assets, releaseUrl: release.html_url }]]);
  const sumsMap = latest ? undefined : parseSha256Sums(sums);
  const entries = [];
  for (const { appCode, filenamePrefix } of APPS) {
    const expectedRepo = releaseRepoForApp(mainRepo, appCode);
    for (const { os, arch, platform, suffixes } of RELEASE_TARGETS) {
      const filenames = suffixes.map((suffix) => `${filenamePrefix}-${platform}-${arch}${suffix}`);
      const candidates = latest
        ? (latest.apps[appCode]?.artifacts ?? []).filter((item) => item.os === os && item.arch === arch)
        : filenames.flatMap((filename) => {
          const asset = assets.get(filename);
          return asset ? [{ filename, format: artifactFormat(filename), sha256: sumsMap.get(filename), sizeBytes: asset.size }] : [];
        });
      if (!candidates.length && latest && !allowPartial) {
        throw new Error(`Missing release target: ${appCode}/${os}/${arch}.`);
      }
      if (!candidates.length) continue;
      const artifacts = candidates.map((artifact) => {
        if (!filenames.includes(artifact.filename) || artifact.format !== artifactFormat(artifact.filename)) {
          throw new Error(`GitHub asset does not match its app, target or format: ${appCode}/${os}/${arch}/${artifact.filename}.`);
        }
        const repo = artifact.url ? repositoryFromReleaseUrl(artifact.url) : mainRepo;
        if (repo !== mainRepo && repo !== expectedRepo) {
          throw new Error(`Release metadata URL for ${appCode}/${artifact.filename} points to unexpected repository ${repo}.`);
        }
        if (!sources.has(repo)) {
          const subRelease = subReleases[expectedRepo];
          if (!subRelease || subRelease.tag_name !== release.tag_name) {
            throw new Error(`Missing GitHub release for ${repo}@${release.tag_name}.`);
          }
          if (Boolean(subRelease.prerelease) !== Boolean(release.prerelease)) {
            throw new Error(`GitHub release for ${repo}@${release.tag_name} uses a different channel.`);
          }
          sources.set(repo, {
            assets: new Map((subRelease.assets ?? []).map((asset) => [asset.name, asset])),
            releaseUrl: subRelease.html_url,
          });
        }
        const source = sources.get(repo);
        const asset = source.assets.get(artifact.filename);
        if (!asset || !artifact.sha256 || artifact.sizeBytes !== asset.size
          || ((repo !== mainRepo || asset.digest) && asset.digest !== `sha256:${artifact.sha256}`)
          || (artifact.url && decodeURI(artifact.url) !== decodeURI(asset.browser_download_url))) {
          throw new Error(`GitHub asset does not match release metadata: ${appCode}/${artifact.filename}.`);
        }
        return { ...artifact, bytes: artifact.sizeBytes, downloadUrl: asset.browser_download_url, releaseUrl: source.releaseUrl };
      });
      const { releaseUrl, ...primary } = selectPrimaryArtifact(os, artifacts);
      entries.push({ appCode, os, arch, version, primary, releaseUrl,
        artifacts: artifacts.map(({ releaseUrl: _releaseUrl, ...artifact }) => artifact),
      });
    }
  }
  if (latest && Object.values(latest.apps).flatMap(({ artifacts }) => artifacts)
    .some(({ os, arch }) => !RELEASE_TARGETS.some((target) => target.os === os && target.arch === arch))) {
    throw new Error("releases-latest.json includes an unsupported platform target.");
  }
  if (!entries.length) throw new Error(`No matching desktop installers for ${release.tag_name}.`);
  return entries;
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", default: DEFAULT_RELEASE_REPO },
      tag: { type: "string" },
      channel: { type: "string" },
      "platform-origin": { type: "string" },
      "internal-secret": { type: "string" },
      "signing-key": { type: "string" },
      "signing-pub": { type: "string" },
      "allow-partial": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const repo = values.repo.trim();
  if (!GITHUB_REPO_RE.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) throw new Error("--repo must be a GitHub owner/repo.");
  const tag = values.tag?.trim();
  const releaseApi = tag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;

  const release = await fetchJson(releaseApi);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const latestAsset = assets.find((a) => a.name === "releases-latest.json");
  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!latestAsset && !sumsAsset) throw new Error(`Release ${release.tag_name} in ${repo} is missing releases-latest.json and SHA256SUMS.txt.`);
  const latest = latestAsset ? JSON.parse(await fetchText(latestAsset.browser_download_url)) : undefined;
  const sums = latestAsset ? undefined : await fetchText(sumsAsset.browser_download_url);
  const channel = values.channel ?? latest?.channel ?? (release.prerelease ? "beta" : "stable");
  if (!["stable", "beta"].includes(channel) || (latest && latest.channel !== channel)) {
    throw new Error("--channel must match the selected release channel (stable or beta).");
  }

  const signingKeyFile = values["signing-key"]?.trim() || process.env.HIKOO_RELEASE_KEY_FILE?.trim();
  const signingPrivateKeyPem = signingKeyFile
    ? await readFile(resolve(signingKeyFile), "utf8")
    : (process.env.HIKOO_RELEASE_PRIVATE_KEY_PEM?.trim() || "");
  const signingPubFile = values["signing-pub"]?.trim();
  const signingPublicKeyPem = signingPubFile
    ? await readFile(resolve(signingPubFile), "utf8")
    : (process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim() || "");

  const subReleases = {};
  if (latest) {
    const mainRepo = repositoryFromReleaseUrl(release.html_url);
    const subTag = encodeURIComponent(tag || release.tag_name);
    for (const { appCode, appRepo } of APPS) {
      if (!appRepo) continue;
      const expectedRepo = releaseRepoForApp(mainRepo, appCode);
      const artifacts = latest.apps[appCode]?.artifacts ?? [];
      if (artifacts.some(({ url }) => repositoryFromReleaseUrl(url) === expectedRepo)) {
        subReleases[expectedRepo] = await fetchJson(`https://api.github.com/repos/${expectedRepo}/releases/tags/${subTag}`);
      }
    }
  }
  const entries = collectGitHubReleaseEntries({ release, latest, sums, allowPartial: values["allow-partial"], subReleases });
  const payloads = buildReleasePayloads(entries, {
    tag: release.tag_name, channel, githubRepo: repo, notesMd: latest?.notes ?? String(release.body ?? ""),
    useVerifiedUrls: true, signingPrivateKeyPem, signingPublicKeyPem,
  });

  if (values["dry-run"]) {
    console.log(JSON.stringify({ dryRun: true, repo, tag: release.tag_name, payloads }, null, 2));
    return;
  }

  const platformOrigin = values["platform-origin"]?.trim() || process.env.HIKOO_PLATFORM_ORIGIN?.trim();
  const internalSecret = values["internal-secret"]?.trim() || process.env.HIKOO_INTERNAL_SECRET?.trim();
  if (!platformOrigin) throw new Error("Supply --platform-origin (or HIKOO_PLATFORM_ORIGIN).");
  const registered = await registerAndVerifyReleases(payloads, { platformOrigin, internalSecret });
  console.log(JSON.stringify({ synced: true, repo, tag: release.tag_name, registered }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
