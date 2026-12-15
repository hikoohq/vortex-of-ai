import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSemver, GITHUB_ORG_RE, GITHUB_REPO_RE, isStrictSemver, SHA40_RE, validatePinsDoc } from "./release-catalog.mjs";

const releaseToken = "HIKOO_RELEASES_TOKEN";
const ed25519Secrets = ["HIKOO_RELEASE_PRIVATE_KEY_PEM", "HIKOO_RELEASE_PUBLIC_KEY_PEM"];
const macosSecrets = [
  "MACOS_CERTIFICATE_P12", "MACOS_CERTIFICATE_PASSWORD", "MACOS_SIGN_IDENTITY",
  "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER",
];
const windowsSecrets = ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"];
const platformSecrets = ["HIKOO_PLATFORM_ORIGIN", "HIKOO_INTERNAL_SECRET"];
const releaseSecrets = [releaseToken, ...ed25519Secrets, ...macosSecrets, ...windowsSecrets, ...platformSecrets];

export function checkPreflight({ pins, desktopVersion, env = process.env }) {
  const plaintext = releaseSecrets.filter((name) => (env[name] ?? "") !== "");
  if (plaintext.length) throw new Error(`Preflight refuses plaintext release secrets: ${plaintext.join(", ")}.`);
  const present = new Set();
  for (const name of releaseSecrets) {
    const marker = env[`HAS_${name}`] ?? "";
    if (marker === "true") present.add(name);
    else if (marker !== "" && marker !== "false") throw new Error(`HAS_${name} must be a boolean presence marker.`);
  }

  const hikooSha = env.GITHUB_SHA;
  if (typeof hikooSha !== "string" || !SHA40_RE.test(hikooSha)) {
    throw new Error("GITHUB_SHA must be a full lowercase Hikoo commit SHA.");
  }
  const repos = validatePinsDoc(pins);
  const tagPush = env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF_TYPE === "tag";
  const manual = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if (!tagPush && !manual) throw new Error("Release preflight requires a tag push or workflow_dispatch.");

  const version = tagPush ? /^v(.+)$/.exec(env.GITHUB_REF_NAME ?? "")?.[1] : env.RELEASE_VERSION || desktopVersion;
  if (!isStrictSemver(version)) throw new Error("Release version must be strict SemVer (tag pushes require a v prefix).");
  const appsMode = manual ? env.APPS || "all" : "all";
  if (appsMode !== "all" && appsMode !== "main-only") throw new Error("apps must be all or main-only.");
  const prerelease = version.split("+")[0].includes("-");
  const channel = tagPush ? (prerelease ? "beta" : "stable") : env.CHANNEL || "stable";
  if (channel !== "stable" && channel !== "beta") throw new Error("channel must be stable or beta.");
  if (prerelease && channel === "stable") throw new Error("Prerelease versions cannot be published to the stable channel.");
  const minSupportedVersion = env.MIN_SUPPORTED_VERSION ?? "";
  if (minSupportedVersion !== "" && !isStrictSemver(minSupportedVersion)) {
    throw new Error("min_supported_version must be strict SemVer.");
  }
  if (minSupportedVersion && compareSemver(minSupportedVersion, version) > 0) {
    throw new Error("min_supported_version must be less than or equal to the release version.");
  }

  const releaseRepo = env.HIKOO_RELEASE_REPO || env.GITHUB_REPOSITORY;
  if (!GITHUB_REPO_RE.test(releaseRepo ?? "") || releaseRepo.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("HIKOO_RELEASE_REPO must be a GitHub owner/repo.");
  }
  if (!GITHUB_ORG_RE.test(env.HIKOO_GITHUB_ORG || "hikoohq")) throw new Error("Invalid HIKOO_GITHUB_ORG.");
  const isSameRepo = releaseRepo.toLowerCase() === env.GITHUB_REPOSITORY?.toLowerCase();
  const dryRun = manual && env.DRY_RUN === "true";
  if (appsMode === "main-only" && !dryRun) throw new Error("apps=main-only is only allowed when dry_run=true.");
  const unsignedBuild = manual && (dryRun ? env.ALLOW_UNSIGNED_DRY_RUN === "true" : env.ALLOW_UNSIGNED_PUBLISH === "true");
  const unsignedDryRun = dryRun && unsignedBuild;
  const skipPlatform = manual && env.SKIP_PLATFORM_REGISTER === "true";
  const required = [
    ...(!dryRun && !isSameRepo ? [releaseToken] : []),
    ...(!unsignedDryRun ? ed25519Secrets : []),
    ...(!unsignedBuild ? [...macosSecrets, ...windowsSecrets] : []),
    ...(!dryRun && !skipPlatform ? platformSecrets : []),
  ];
  const missing = required.filter((name) => !present.has(name));
  if (missing.length) throw new Error(`Missing required release secrets: ${missing.join(", ")}.`);

  return {
    hikoo_sha: hikooSha,
    release_version: version,
    release_tag: `v${version}`,
    vortex_sha: repos["vortex-of-ai"],
    apps_mode: appsMode,
    channel,
    min_supported_version: minSupportedVersion,
    dry_run: dryRun,
    unsigned_build: unsignedBuild,
    macos_signed: !unsignedDryRun && macosSecrets.every((name) => present.has(name)),
    windows_signed: !unsignedDryRun && windowsSecrets.every((name) => present.has(name)),
    skip_platform: skipPlatform,
    release_repo: releaseRepo,
    is_same_repo: isSameRepo,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    pins: { type: "string" },
    "vortex-dir": { type: "string" },
    "github-output": { type: "string" },
  } });
  if (!values.pins || !values["vortex-dir"]) throw new Error("Pass --pins and --vortex-dir.");
  const pins = JSON.parse(await readFile(values.pins, "utf8"));
  const desktop = JSON.parse(await readFile(join(values["vortex-dir"], "packages/ai-sky-shell/desktop/package.json"), "utf8"));
  const outputs = checkPreflight({ pins, desktopVersion: desktop.version });
  if (values["github-output"]) {
    await appendFile(values["github-output"], Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
  }
  console.log(JSON.stringify(outputs, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
