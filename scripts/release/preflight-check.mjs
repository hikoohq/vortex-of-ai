import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  compareSemver,
  CORE_PLUGIN_REPOS,
  GITHUB_ORG_RE,
  GITHUB_REPO_RE,
  isStrictSemver,
  MAIN_REPO,
  SHA40_RE,
  validatePinsDoc,
} from "./release-catalog.mjs";

const releaseToken = "HIKOO_RELEASES_TOKEN";
const releaseAppSecrets = ["HIKOO_RELEASE_APP_ID", "HIKOO_RELEASE_APP_PRIVATE_KEY"];
const ed25519Secrets = ["HIKOO_RELEASE_PRIVATE_KEY_PEM", "HIKOO_RELEASE_PUBLIC_KEY_PEM"];
const macosSecrets = [
  "MACOS_CERTIFICATE_P12", "MACOS_CERTIFICATE_PASSWORD", "MACOS_SIGN_IDENTITY",
  "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER",
];
const windowsSecrets = ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD"];
const platformSecrets = ["HIKOO_PLATFORM_ORIGIN", "HIKOO_INTERNAL_SECRET"];
const releaseSecrets = [releaseToken, ...releaseAppSecrets, ...ed25519Secrets, ...macosSecrets, ...windowsSecrets, ...platformSecrets];

const DOWNSTREAM_REPOS = Object.freeze([...CORE_PLUGIN_REPOS, "market-of-ai"]);

export function extractContractVersion(source) {
  const constMatch = /\bexport\s+const\s+PLUGIN_VERSION\s*=\s*["']([^"']+)["']/.exec(source);
  if (constMatch) return constMatch[1];
  const manifestIdx = source.indexOf("PLUGIN_MANIFEST_VERSION");
  const slice = manifestIdx >= 0 ? source.slice(manifestIdx) : source;
  const fieldMatch = /\bversion\s*:\s*["']([^"']+)["']/.exec(slice);
  return fieldMatch?.[1];
}

export async function checkPinnedReposAlignment({ pins, reposDir, releaseVersion }) {
  const repos = validatePinsDoc(pins);
  const root = resolve(reposDir);
  if (!isStrictSemver(releaseVersion)) {
    throw new Error(`Release version must be strict SemVer, got "${releaseVersion}".`);
  }
  const expectedVortexSha = repos[MAIN_REPO];
  const errors = [];

  const desktopPkgPath = join(root, MAIN_REPO, "packages/ai-sky-shell/desktop/package.json");
  if (!existsSync(desktopPkgPath)) {
    errors.push(`${MAIN_REPO}/packages/ai-sky-shell/desktop/package.json: file is missing`);
  } else {
    const desktopPkg = JSON.parse(await readFile(desktopPkgPath, "utf8"));
    if (desktopPkg.version !== releaseVersion) {
      errors.push(
        `${MAIN_REPO}/packages/ai-sky-shell/desktop/package.json: version "${desktopPkg.version}" !== release version "${releaseVersion}"`,
      );
    }
  }

  for (const repo of DOWNSTREAM_REPOS) {
    const refPath = join(root, repo, "vortex.ref");
    if (!existsSync(refPath)) {
      errors.push(`${repo}/vortex.ref: file is missing`);
      continue;
    }
    const actualRef = (await readFile(refPath, "utf8")).trim();
    if (actualRef !== expectedVortexSha) {
      errors.push(`${repo}/vortex.ref: "${actualRef}" !== pinned ${MAIN_REPO} SHA "${expectedVortexSha}"`);
    }
  }

  for (const repo of CORE_PLUGIN_REPOS) {
    const pkgPath = join(root, repo, "package.json");
    if (!existsSync(pkgPath)) {
      errors.push(`${repo}/package.json: file is missing`);
    } else {
      const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
      if (pkg.version !== releaseVersion) {
        errors.push(`${repo}/package.json: version "${pkg.version}" !== release version "${releaseVersion}"`);
      }
    }

    const manifestPath = join(root, repo, "plugin.json");
    if (!existsSync(manifestPath)) {
      errors.push(`${repo}/plugin.json: file is missing`);
    } else {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      if (manifest.version !== releaseVersion) {
        errors.push(`${repo}/plugin.json: version "${manifest.version}" !== release version "${releaseVersion}"`);
      }
    }

    const contractPath = join(root, repo, "src/contract.ts");
    if (!existsSync(contractPath)) {
      errors.push(`${repo}/src/contract.ts: file is missing`);
    } else {
      const contractVersion = extractContractVersion(await readFile(contractPath, "utf8"));
      if (contractVersion !== releaseVersion) {
        errors.push(
          `${repo}/src/contract.ts: version "${contractVersion ?? "<missing>"}" !== release version "${releaseVersion}"`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Pinned repository alignment check failed:\n  - ${errors.join("\n  - ")}`);
  }

  return {
    releaseVersion,
    vortexSha: expectedVortexSha,
    checkedDownstreamRefs: DOWNSTREAM_REPOS.length,
    checkedCorePlugins: CORE_PLUGIN_REPOS.length,
  };
}

export function checkPreflight({ pins, desktopVersion, env = process.env }) {
  const plaintext = releaseSecrets.filter((name) => (env[name] ?? "") !== "");
  if (plaintext.length) throw new Error(`Preflight refuses plaintext release secrets: ${plaintext.join(", ")}.`);
  const present = new Set();
  for (const name of releaseSecrets) {
    const marker = env[`HAS_${name}`] ?? "";
    if (marker === "true") present.add(name);
    else if (marker !== "" && marker !== "false") throw new Error(`HAS_${name} must be a boolean presence marker.`);
  }
  const hasWindowsCertificate = present.has("WIN_CSC_LINK");
  if (hasWindowsCertificate !== present.has("WIN_CSC_KEY_PASSWORD")) {
    throw new Error("Half-configured Windows signing secrets: WIN_CSC_LINK and WIN_CSC_KEY_PASSWORD must be set together.");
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
  const dryRun = manual && env.DRY_RUN === "true";
  if (desktopVersion !== undefined) {
    if (!isStrictSemver(desktopVersion)) {
      throw new Error(`Desktop package version must be strict SemVer, got "${desktopVersion}".`);
    }
    if ((tagPush || !dryRun) && desktopVersion !== version) {
      throw new Error(
        `Desktop package.json version (${desktopVersion}) does not match release version (${version}).`,
      );
    }
  }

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
  if (appsMode === "main-only" && !dryRun) throw new Error("apps=main-only is only allowed when dry_run=true.");
  const allowUnsignedWindows = manual && env.ALLOW_UNSIGNED_WINDOWS === "true";
  if (dryRun && allowUnsignedWindows && env.ALLOW_UNSIGNED_DRY_RUN === "true") {
    throw new Error("ALLOW_UNSIGNED_DRY_RUN and ALLOW_UNSIGNED_WINDOWS cannot both be true when dry_run=true.");
  }
  const unsignedBuild = manual && !allowUnsignedWindows &&
    (dryRun ? env.ALLOW_UNSIGNED_DRY_RUN === "true" : env.ALLOW_UNSIGNED_PUBLISH === "true");
  const unsignedDryRun = dryRun && unsignedBuild;
  const requireMacosSigned = !unsignedBuild;
  const requireWindowsSigned = !unsignedBuild && (hasWindowsCertificate || !allowUnsignedWindows);
  const requireMetadataSigned = !unsignedDryRun;
  const skipPlatform = manual && env.SKIP_PLATFORM_REGISTER === "true";
  const hasReleaseAppId = present.has("HIKOO_RELEASE_APP_ID");
  const hasReleaseAppKey = present.has("HIKOO_RELEASE_APP_PRIVATE_KEY");
  const requireReleaseAppToken = !dryRun && isSameRepo && env.REQUIRE_RELEASE_APP_TOKEN === "true";
  if (hasReleaseAppId !== hasReleaseAppKey) {
    throw new Error(
      "Half-configured release GitHub App secrets: HIKOO_RELEASE_APP_ID and HIKOO_RELEASE_APP_PRIVATE_KEY must be set together.",
    );
  }
  const required = [
    ...(!dryRun && !isSameRepo ? [releaseToken] : []),
    ...(requireReleaseAppToken ? releaseAppSecrets : []),
    ...(requireMetadataSigned ? ed25519Secrets : []),
    ...(requireMacosSigned ? macosSecrets : []),
    ...(requireWindowsSigned ? windowsSecrets : []),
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
    macos_signed: requireMetadataSigned && macosSecrets.every((name) => present.has(name)),
    windows_signed: requireMetadataSigned && hasWindowsCertificate,
    require_macos_signed: requireMacosSigned,
    require_windows_signed: requireWindowsSigned,
    require_metadata_signed: requireMetadataSigned,
    use_release_app_token: !dryRun && isSameRepo && hasReleaseAppId && hasReleaseAppKey,
    skip_platform: skipPlatform,
    release_repo: releaseRepo,
    is_same_repo: isSameRepo,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    pins: { type: "string" },
    "vortex-dir": { type: "string" },
    "repos-dir": { type: "string" },
    "release-version": { type: "string" },
    "github-output": { type: "string" },
  } });
  if (!values.pins || (!values["vortex-dir"] && !values["repos-dir"])) {
    throw new Error("Pass --pins and either --vortex-dir or --repos-dir.");
  }
  const pins = JSON.parse(await readFile(values.pins, "utf8"));
  if (values["repos-dir"] && !values["vortex-dir"]) {
    const reposDir = resolve(values["repos-dir"]);
    const desktop = JSON.parse(await readFile(join(reposDir, MAIN_REPO, "packages/ai-sky-shell/desktop/package.json"), "utf8"));
    const releaseVersion = values["release-version"]?.trim() || desktop.version;
    const alignment = await checkPinnedReposAlignment({ pins, reposDir, releaseVersion });
    console.log(JSON.stringify(alignment, null, 2));
    return;
  }
  const desktop = JSON.parse(await readFile(join(values["vortex-dir"], "packages/ai-sky-shell/desktop/package.json"), "utf8"));
  const outputs = checkPreflight({ pins, desktopVersion: desktop.version });
  if (values["repos-dir"]) {
    await checkPinnedReposAlignment({
      pins,
      reposDir: values["repos-dir"],
      releaseVersion: values["release-version"]?.trim() || outputs.release_version,
    });
  }
  if (values["github-output"]) {
    await appendFile(values["github-output"], Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
  }
  console.log(JSON.stringify(outputs, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
