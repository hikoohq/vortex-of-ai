import { createPublicKey } from "node:crypto";
import { join } from "node:path";

export const DEFAULT_RELEASE_REPO = "hikoohq/hikoo";
export const MAIN_REPO = "vortex-of-ai";
export const isMainBundledPlugin = id =>
  !id.startsWith("hikoo.channel-") || id === "hikoo.channel-wechat" || id === "hikoo.channel-lark";
export const CORE_PLUGIN_REPOS = Object.freeze([
  "as-ai-has-written", "gate-of-ai", "hand-of-ai", "path-of-ai", "library-of-ai", "echoes-of-ai",
]);
export const ALL_PINNED_REPOS = Object.freeze([MAIN_REPO, ...CORE_PLUGIN_REPOS, "market-of-ai"]);

export const APPS = Object.freeze([
  { appCode: "desktop-main", name: "Hikoo", bundleId: "com.hikoohq.desktop", filenamePrefix: "Hikoo", iconName: "Hikoo" },
  { appCode: "sub-gateway", appRepo: "gate-of-ai", pluginId: "hikoo.gate-of-ai", name: "Gate of AI", bundleId: "com.hikoohq.gate-of-ai", filenamePrefix: "Gate-of-AI", iconName: "Gate-of-AI" },
  { appCode: "sub-skill-mcp", appRepo: "hand-of-ai", pluginId: "hikoo.hand-of-ai", name: "Hand of AI", bundleId: "com.hikoohq.hand-of-ai", filenamePrefix: "Hand-of-AI", iconName: "Hand-of-AI" },
  { appCode: "sub-identity", appRepo: "path-of-ai", pluginId: "hikoo.path-of-ai", name: "Path of AI", bundleId: "com.hikoohq.path-of-ai", filenamePrefix: "Path-of-AI", iconName: "Path-of-AI" },
  { appCode: "sub-workspace", appRepo: "library-of-ai", pluginId: "hikoo.library-of-ai", name: "Library of AI", bundleId: "com.hikoohq.library-of-ai", filenamePrefix: "Library-of-AI", iconName: "Library-of-AI" },
  { appCode: "sub-session", appRepo: "echoes-of-ai", pluginId: "hikoo.echoes-of-ai", name: "Echoes of AI", bundleId: "com.hikoohq.echoes-of-ai", filenamePrefix: "Echoes-of-AI", iconName: "Echoes-of-AI" },
]);

export function findReleaseApp({ appCode, pluginId, bundleId, name } = {}) {
  if (appCode) return APPS.find((app) => app.appCode === appCode);
  if (pluginId) return APPS.find((app) => app.pluginId === pluginId);
  if (bundleId) return APPS.find((app) => app.bundleId === bundleId);
  if (name) return APPS.find((app) => app.name === name);
  return undefined;
}

export function releaseRepoForApp(githubRepo, appCode) {
  const appRepo = findReleaseApp({ appCode })?.appRepo;
  return appRepo ? `${githubRepo.split("/")[0]}/${appRepo}` : githubRepo;
}

export function releaseRepositories(githubRepo, appsMode) {
  return appsMode === "all" ? APPS.map(({ appCode }) => releaseRepoForApp(githubRepo, appCode)) : [githubRepo];
}

export function resolveDesktopIconPath(desktopDir, app, platform) {
  const ext = platform === "win32" ? "ico" : platform === "linux" ? "png" : "icns";
  const iconName = app?.iconName || "Hikoo";
  if (!app?.pluginId) return join(desktopDir, `${iconName}.${ext}`);
  return join(desktopDir, "icons", `${iconName}.${ext}`);
}

export const RELEASE_TARGETS = Object.freeze([
  { os: "macos", platform: "darwin", arch: "arm64", suffixes: [".dmg", ".zip"] },
  { os: "macos", platform: "darwin", arch: "x64", suffixes: [".dmg", ".zip"] },
  { os: "windows", platform: "win32", arch: "x64", suffixes: ["-setup.exe"] },
  { os: "linux", platform: "linux", arch: "x64", suffixes: [".deb", "-installer.tar.gz"] },
]);

export const SHA40_RE = /^[0-9a-f]{40}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const ARTIFACT_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
export const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
export const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(value) {
  const match = typeof value === "string" && SEMVER_RE.exec(value);
  return match && !match[4]?.split(".").some((part) => /^0\d+$/.test(part)) ? match : undefined;
}

export function isStrictSemver(value) {
  return Boolean(parseSemver(value));
}

export function resolveReleaseChannel(version, requested) {
  const parsed = parseSemver(version);
  if (!parsed) throw new Error("Release version must be strict SemVer.");
  const channel = requested === undefined ? (parsed[4] ? "beta" : "stable") : requested;
  if (channel !== "stable" && channel !== "beta") throw new Error("channel must be stable or beta.");
  if (parsed[4] && channel === "stable") throw new Error("Prerelease versions cannot be published to the stable channel.");
  return channel;
}

export function compareSemver(left, right) {
  const a = parseSemver(left), b = parseSemver(right);
  if (!a || !b) throw new Error("Both versions must be strict SemVer.");
  const compare = (x, y) => x < y ? -1 : x > y ? 1 : 0;
  for (const index of [1, 2, 3]) {
    const order = compare(BigInt(a[index]), BigInt(b[index]));
    if (order) return order;
  }
  if (a[4] === b[4]) return 0;
  if (!a[4] || !b[4]) return a[4] ? -1 : 1;

  const aIds = a[4].split("."), bIds = b[4].split(".");
  for (let i = 0; i < Math.min(aIds.length, bIds.length); i++) {
    if (aIds[i] === bIds[i]) continue;
    const aNumeric = /^\d+$/.test(aIds[i]), bNumeric = /^\d+$/.test(bIds[i]);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aNumeric ? compare(BigInt(aIds[i]), BigInt(bIds[i])) : compare(aIds[i], bIds[i]);
  }
  return compare(aIds.length, bIds.length);
}

export function assertSingleSpkiPublicKeyPem(pem) {
  const match = typeof pem === "string" && !/PRIVATE KEY/i.test(pem)
    && /^-----BEGIN PUBLIC KEY-----\r?\n((?:[A-Za-z0-9+/=]+\r?\n)+)-----END PUBLIC KEY-----$/.exec(pem.trimEnd());
  if (!match) throw new Error("Expected a single SPKI public key PEM block.");
  const publicKey = createPublicKey(pem);
  if (publicKey.asymmetricKeyType !== "ed25519"
    || !publicKey.export({ type: "spki", format: "der" }).equals(Buffer.from(match[1], "base64"))) {
    throw new Error("Expected exactly one Ed25519 SPKI public key.");
  }
  return publicKey;
}

export function normalizeArtifactFilename(filename) {
  const normalized = filename.replace(/\s+/g, "-").replace(/-+/g, "-");
  if (!ARTIFACT_FILENAME_RE.test(normalized) || normalized === "." || normalized === "..") {
    throw new Error(`Invalid artifact filename: ${JSON.stringify(filename)}`);
  }
  return normalized;
}

export function artifactFormat(filename) {
  if (filename.endsWith(".tar.gz")) return "tar.gz";
  const extension = filename.split(".").at(-1).toLowerCase();
  return ["dmg", "zip", "exe", "deb", "appimage"].includes(extension) ? extension : "file";
}

export function assertUniqueAssetNames(filenames) {
  const seen = new Set();
  for (const filename of filenames) {
    if (!ARTIFACT_FILENAME_RE.test(filename) || filename === "." || filename === "..") {
      throw new Error(`Invalid release asset filename: ${JSON.stringify(filename)}`);
    }
    const key = filename.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate release asset filename: ${filename}`);
    seen.add(key);
  }
}

export function validatePinsDoc(doc) {
  if (doc?.schemaVersion !== 1) throw new Error("release-pins.json requires schemaVersion 1.");
  const repos = doc.repos;
  if (!repos || Object.getPrototypeOf(repos) !== Object.prototype) {
    throw new Error("Invalid release-pins.json: expected a repos object.");
  }
  for (const repo of Object.keys(repos)) {
    if (!ALL_PINNED_REPOS.includes(repo)) throw new Error(`Unexpected repository pin: ${repo}`);
  }
  return Object.fromEntries(ALL_PINNED_REPOS.map((repo) => {
    const sha = repos[repo];
    if (!Object.hasOwn(repos, repo) || typeof sha !== "string" || !SHA40_RE.test(sha)) {
      throw new Error(`Invalid or missing commit pin for ${repo}.`);
    }
    return [repo, sha];
  }));
}
