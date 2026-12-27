import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveLinuxPtyHelperArtifact, resolveWindowsPtyHelperArtifact } from "../../packages/ai-throne-runtime/scripts/build-pty-helper.mjs";
import { ALL_PINNED_REPOS, DEFAULT_RELEASE_REPO, isStrictSemver, MAIN_REPO, resolveReleaseChannel, validatePinsDoc } from "./release-catalog.mjs";
import {
  getRemoteUrl,
  inspectReleaseRepos,
  queryRemoteBranchHead,
} from "./release-git-guard.mjs";

export { DEFAULT_RELEASE_REPO };

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const defaultWorkspace = resolve(root, "..");
const defaultKeysDir = join(homedir(), ".hikoo-release-keys");
const defaultEnvFile = join(defaultKeysDir, "release.env");

const ALL_TARGETS = ["macos-arm64", "macos-x64", "windows-x64", "linux-x64"];
const REFRESH_PINS = "pnpm run release:prepare -- --pins-only --hikoo-dir <dir>";

function expandHome(p) {
  if (!p) return "";
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function isInsideGitRepo(targetPath) {
  let cur = resolve(targetPath);
  while (true) {
    if (existsSync(join(cur, ".git"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function assertPrivateFile(filePath, label) {
  const abs = resolve(expandHome(filePath));
  if (!existsSync(abs)) {
    throw new Error(`Missing required ${label}: ${abs}`);
  }
  if (isInsideGitRepo(abs)) {
    throw new Error(`Security block: ${label} (${abs}) must NOT be stored inside a Git repository.`);
  }
  const mode = statSync(abs).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `Security block: ${label} (${abs}) has overly broad permissions (${mode.toString(8)}). Run: chmod 600 "${abs}"`,
    );
  }
  return abs;
}

function parseEnvFile(filePath) {
  const result = {};
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function commandExists(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function runStep(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

export function runSensitiveCommand(cmd, args, label, opts = {}) {
  try {
    execFileSync(cmd, args, { ...opts, stdio: "ignore" });
  } catch (err) {
    throw new Error(`${label} failed (exit ${err.status ?? "unknown"})`);
  }
}

export function validateLocalWorkspace({
  vortexDir,
  workspaceDir,
  pins,
  dryRun = false,
  allowUnpinned = false,
  allowDirty = false,
  allowBehind = false,
  remote = "origin",
  branch = "main",
}) {
  const report = inspectReleaseRepos({
    vortexDir,
    workspaceDir,
    pinnedCommits: pins,
    checkRemote: true,
    remote,
    branch,
  });

  if (report.missingRepos.length > 0) {
    throw new Error(`Missing required repositories:\n  - ${report.missingRepos.join("\n  - ")}`);
  }

  const warnings = [];

  if (report.dirtyRepos.length > 0) {
    const details = report.dirtyRepos.map((item) => `${item.repo}: ${item.summary}`);
    const msg = `Workspace repos have uncommitted changes:\n  - ${details.join("\n  - ")}`;
    if (dryRun && allowDirty) {
      warnings.push(msg);
    } else {
      throw new Error(
        `${msg}\nCommit/stash all changes before building from --local-workspace (or drop --local-workspace to build cleanly from remote ${remote}/${branch}).`,
      );
    }
  }

  if (report.pinMismatches.length > 0) {
    const details = report.pinMismatches.map((item) => item.message);
    const msg = `Workspace repos do not match the release pins:\n  - ${details.join("\n  - ")}`;
    if (dryRun && allowUnpinned) {
      warnings.push(msg);
    } else {
      throw new Error(`${msg}\nCheck out the pinned commits or refresh the pins with ${REFRESH_PINS}.`);
    }
  }

  if (report.remoteErrors.length > 0) {
    const msg = `Failed to verify live remote ${remote}/${branch}:\n  - ${report.remoteErrors.join("\n  - ")}`;
    if (allowBehind || (dryRun && allowUnpinned)) {
      warnings.push(msg);
    } else {
      throw new Error(`${msg}\nCheck network/GitHub access or pass --allow-behind only for intentional offline/backport builds.`);
    }
  }

  if (report.remoteMismatches.length > 0) {
    const details = report.remoteMismatches.map((item) => item.message);
    const msg = `Workspace repos do not match live ${remote}/${branch}:\n  - ${details.join("\n  - ")}`;
    if (allowBehind || (dryRun && allowUnpinned)) {
      warnings.push(`${msg} (allowed via ${allowBehind ? "--allow-behind" : "--allow-unpinned --dry-run"})`);
    } else {
      throw new Error(
        `${msg}\nSync your workspace or pass --allow-behind for an intentional backport build.`,
      );
    }
  }

  return { report, warnings };
}

export function resolveRemoteRepoUrl(vortexDir, workspaceDir, repoName, remote = "origin") {
  if (repoName === MAIN_REPO) {
    return getRemoteUrl(vortexDir, remote);
  }
  const siblingDir = join(workspaceDir, repoName);
  if (existsSync(join(siblingDir, ".git"))) {
    try {
      return getRemoteUrl(siblingDir, remote);
    } catch {
      // Fall back to deriving from vortex-of-ai's origin URL
    }
  }
  const mainUrl = getRemoteUrl(vortexDir, remote);
  const derived = mainUrl.replace(/vortex-of-ai(\.git)?\/?$/, `${repoName}$1`);
  if (derived === mainUrl) {
    throw new Error(`Could not derive remote URL for "${repoName}" from "${mainUrl}".`);
  }
  return derived;
}

export function shallowCheckoutCommit({ targetDir, remoteUrl, commitSha, fetchRef = "" }) {
  mkdirSync(targetDir, { recursive: true });
  execFileSync("git", ["-C", targetDir, "init", "-q"], { stdio: "ignore" });
  execFileSync("git", ["-C", targetDir, "remote", "add", "origin", remoteUrl], { stdio: "ignore" });

  let fetchedExact = false;
  if (fetchRef) {
    execFileSync("git", ["-C", targetDir, "fetch", "--depth=1", "-q", "origin", fetchRef], {
      stdio: "inherit",
    });
    const fetched = execFileSync("git", ["-C", targetDir, "rev-parse", "FETCH_HEAD"], { encoding: "utf8" }).trim();
    fetchedExact = fetched === commitSha;
  }
  if (!fetchedExact) {
    execFileSync("git", ["-C", targetDir, "fetch", "--depth=1", "-q", "origin", commitSha], { stdio: "inherit" });
  }
  execFileSync("git", ["-C", targetDir, "checkout", "--detach", "-q", "FETCH_HEAD"], { stdio: "ignore" });
  const actual = execFileSync("git", ["-C", targetDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (actual !== commitSha) {
    throw new Error(`Checkout SHA mismatch at ${targetDir}: expected ${commitSha}, got ${actual}`);
  }
  return actual;
}

export function prepareCleanRemoteWorkspace({
  vortexDir,
  workspaceDir,
  cleanWorkspaceDir,
  pins,
  requestedTag = "",
  allowBehind = false,
  remote = "origin",
  branch = "main",
  checkOnly = false,
}) {
  const warnings = [];
  const plan = ALL_PINNED_REPOS.map((repo) => {
    const repoUrl = resolveRemoteRepoUrl(vortexDir, workspaceDir, repo, remote);
    const liveSha = queryRemoteBranchHead(vortexDir, { remote: repoUrl, branch, repoName: repo });
    return { repo, repoUrl, pinnedSha: pins[repo], liveSha };
  });
  const remoteMismatches = plan.filter(({ pinnedSha, liveSha }) => pinnedSha !== liveSha)
    .map(({ repo, pinnedSha, liveSha }) => `${repo}: pin=${pinnedSha.slice(0, 7)} != ${remote}/${branch}=${liveSha.slice(0, 7)}`);

  if (remoteMismatches.length > 0) {
    const msg = `Release pins do not match live ${remote}/${branch}:\n  - ${remoteMismatches.join("\n  - ")}`;
    if (allowBehind) {
      warnings.push(`${msg} (allowed via --allow-behind)`);
    } else {
      throw new Error(
        `${msg}\nRefresh the pins with ${REFRESH_PINS} or pass --allow-behind for a backport build.`,
      );
    }
  }

  const checkout = ({ repo, repoUrl, pinnedSha, liveSha }) => shallowCheckoutCommit({
    targetDir: join(cleanWorkspaceDir, repo),
    remoteUrl: repoUrl,
    commitSha: pinnedSha,
    fetchRef: pinnedSha === liveSha ? `refs/heads/${branch}` : "",
  });
  checkout(plan.find(({ repo }) => repo === MAIN_REPO));
  const clonedVortexDir = join(cleanWorkspaceDir, MAIN_REPO);
  const desktopPkg = JSON.parse(readFileSync(join(clonedVortexDir, "packages/ai-sky-shell/desktop/package.json"), "utf8"));
  const packageTag = `v${String(desktopPkg.version ?? "").trim()}`;
  if (requestedTag && requestedTag !== packageTag) {
    throw new Error(
      `Requested --tag ${requestedTag} does not match pinned ${MAIN_REPO} desktop/package.json version (${packageTag}).`,
    );
  }
  if (!checkOnly) {
    for (const item of plan) {
      if (item.repo === MAIN_REPO) continue;
      console.log(`[from-remote] Cloning ${item.repo} @ ${item.pinnedSha.slice(0, 7)}...`);
      checkout(item);
    }
  }

  return {
    vortexDir: clonedVortexDir,
    workspaceDir: cleanWorkspaceDir,
    tag: requestedTag || packageTag,
    desktopPkg,
    warnings,
  };
}

function usage() {
  console.log(`Usage: pnpm run release:local -- [options]

Secure local macOS build, Developer ID sign, Apple notarization, GitHub Releases upload,
and platform API registration — without storing any secrets inside Git.

DEFAULT MODE (Clean-Room Remote Build):
  Shallow-clones all 8 repositories (vortex-of-ai + 7 sibling repos) directly from remote
  origin into a fresh temp workspace, verifies the Hikoo release pins match live
  origin/main, installs dependencies with --frozen-lockfile, and builds with zero local
  workspace contamination (identical to CI).

LOCAL MODE (--local-workspace):
  Builds from your local 8-repo workspace after enforcing clean working trees, pin alignment,
  and live origin/main parity across all 8 repositories.

Options:
  --env-file <path>      Private chmod-600 env file (default: ~/.hikoo-release-keys/release.env)
  --workspace <path>     Parent directory containing vortex-of-ai + 7 sibling repos (default: ..)
  --pins <path>          Hikoo source pins (default: <workspace>/hikoo/release-pins.json)
  --channel <name>       stable | beta (defaults to beta for prereleases, stable otherwise)
  --tag <vX.Y.Z>         Release tag (must match the selected vortex-of-ai desktop version)
  --targets <list>       Comma-separated subset of: ${ALL_TARGETS.join(",")}
  --notes-file <path>    Custom Markdown release notes file
  --out <path>           Output staging directory (default: temporary directory under os.tmpdir())
  --check                Preflight only: validate env file permissions, tools, GitHub auth, pins & remote origin/main
  --dry-run              Build, sign & notarize locally without uploading or registering
  --from-remote          Explicit alias for the default clean-room remote build mode
  --local-workspace      Opt out of clean-room remote clone and build from local workspace repos
  --allow-behind         Allow building historical pins behind live origin/main (for backports)
  --allow-dirty          Allow dirty working trees (ONLY with --local-workspace --dry-run)
  --allow-unpinned       Skip strict HEAD == release-pins.json & remote check (ONLY with --local-workspace --dry-run)
  --skip-build-vortex    Skip pnpm build in vortex-of-ai if already built (ONLY with --local-workspace)
  --help                 Show this help
`);
}

function main() {
  const { values } = parseArgs({
    args: process.argv.slice(process.argv[2] === "--" ? 3 : 2),
    options: {
      "env-file": { type: "string" },
      workspace: { type: "string" },
      pins: { type: "string" },
      channel: { type: "string" },
      tag: { type: "string" },
      targets: { type: "string", default: ALL_TARGETS.join(",") },
      "notes-file": { type: "string" },
      out: { type: "string" },
      check: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "from-remote": { type: "boolean", default: false },
      "local-workspace": { type: "boolean", default: false },
      "allow-behind": { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "allow-unpinned": { type: "boolean", default: false },
      "skip-build-vortex": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    usage();
    return;
  }

  if (process.platform !== "darwin") {
    throw new Error("Local signed/notarized release builds require macOS.");
  }

  if (values["from-remote"] && values["local-workspace"]) {
    throw new Error("--from-remote and --local-workspace cannot be used together.");
  }

  const useRemote = !values["local-workspace"];
  if (useRemote && (values["allow-dirty"] || values["allow-unpinned"])) {
    throw new Error("--allow-dirty and --allow-unpinned only apply with --local-workspace --dry-run.");
  }

  const requestedTag = (values.tag || "").trim();
  if (requestedTag && (!requestedTag.startsWith("v") || !isStrictSemver(requestedTag.slice(1)))) {
    throw new Error(`Invalid release tag: ${requestedTag}`);
  }

  const workspace = resolve(expandHome(values.workspace || defaultWorkspace));
  if (values.pins === "") throw new Error("--pins requires a file path.");
  const pinsPath = values.pins ? resolve(expandHome(values.pins)) : join(workspace, "hikoo", "release-pins.json");
  if (!existsSync(pinsPath)) throw new Error(`Release pins not found at ${pinsPath}. Pass --pins <path>.`);
  const pins = validatePinsDoc(JSON.parse(readFileSync(pinsPath, "utf8")));
  const envFilePath = assertPrivateFile(values["env-file"] || defaultEnvFile, "release env file");
  const fileEnv = parseEnvFile(envFilePath);
  const cfg = (key, fallback = "") => (process.env[key] ?? fileEnv[key] ?? fallback).trim();

  const targets = values.targets
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const t of targets) {
    if (!ALL_TARGETS.includes(t)) {
      throw new Error(`Unsupported target "${t}". Valid targets: ${ALL_TARGETS.join(", ")}`);
    }
  }
  const hasMacos = targets.some((t) => t.startsWith("macos-"));
  const hasWindows = targets.some((target) => target.startsWith("windows-"));
  const hasLinux = targets.includes("linux-x64");
  const winPtyHelper = hasWindows ? resolveWindowsPtyHelperArtifact(expandHome(cfg("HIKOO_WIN_PTY_HELPER")), true) : undefined;
  const linuxPtyHelper = hasLinux ? resolveLinuxPtyHelperArtifact(expandHome(cfg("HIKOO_LINUX_PTY_HELPER")), true) : undefined;

  // 1. Validate required secrets/files (never logging values)
  const releaseKeyFile = assertPrivateFile(cfg("HIKOO_RELEASE_KEY_FILE", join(defaultKeysDir, "release-private.pem")), "Ed25519 private key");
  const releasePubFile = resolve(expandHome(cfg("HIKOO_RELEASE_PUB_FILE", join(defaultKeysDir, "release-public.pem"))));
  if (!existsSync(releasePubFile)) throw new Error(`Missing Ed25519 public key: ${releasePubFile}`);

  const releaseRepo = cfg("HIKOO_RELEASE_REPO", DEFAULT_RELEASE_REPO);
  const platformOrigin = cfg("HIKOO_PLATFORM_ORIGIN");
  const internalSecret = cfg("HIKOO_INTERNAL_SECRET");
  if (!values["dry-run"]) {
    if (!platformOrigin) throw new Error("HIKOO_PLATFORM_ORIGIN is required in release.env (or pass --dry-run).");
    if (!internalSecret) throw new Error("HIKOO_INTERNAL_SECRET is required in release.env (or pass --dry-run).");
  }

  let signIdentity = "";
  let appleApiKey = "";
  let appleApiKeyId = "";
  let appleApiIssuer = "";
  let p12Path = "";
  let p12Password = "";
  let devKeyFile = "";
  let devCertFile = "";

  if (hasMacos) {
    signIdentity = cfg("MACOS_SIGN_IDENTITY");
    appleApiKey = assertPrivateFile(cfg("APPLE_API_KEY"), "Apple API .p8 key");
    appleApiKeyId = cfg("APPLE_API_KEY_ID");
    appleApiIssuer = cfg("APPLE_API_ISSUER");
    if (!signIdentity || !appleApiKeyId || !appleApiIssuer) {
      throw new Error("macOS signing requires MACOS_SIGN_IDENTITY, APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER in release.env.");
    }
    const rawP12 = cfg("MACOS_CERTIFICATE_P12_FILE");
    const rawDevKey = cfg("MACOS_DEVELOPER_ID_KEY");
    const rawDevCert = cfg("MACOS_DEVELOPER_ID_CERT");
    if (rawP12) {
      p12Path = assertPrivateFile(rawP12, "Developer ID .p12 file");
      p12Password = cfg("MACOS_CERTIFICATE_PASSWORD");
      if (!p12Password) throw new Error("MACOS_CERTIFICATE_PASSWORD is required when using MACOS_CERTIFICATE_P12_FILE.");
    } else if (rawDevKey && rawDevCert) {
      devKeyFile = assertPrivateFile(rawDevKey, "Developer ID private key");
      devCertFile = resolve(expandHome(rawDevCert));
      if (!existsSync(devCertFile)) throw new Error(`Missing Developer ID cert PEM: ${devCertFile}`);
    } else {
      throw new Error(
        "Provide either MACOS_CERTIFICATE_P12_FILE + MACOS_CERTIFICATE_PASSWORD, or MACOS_DEVELOPER_ID_KEY + MACOS_DEVELOPER_ID_CERT in release.env.",
      );
    }
  }

  // 2. Validate required local CLI tools
  const missingTools = [];
  for (const tool of ["pnpm", "git", "openssl", "xcrun"]) {
    if (!commandExists(tool)) missingTools.push(tool);
  }
  if (!values["dry-run"] && !commandExists("gh")) missingTools.push("gh");
  if (hasWindows && !commandExists("makensis")) missingTools.push("makensis (brew install makensis)");
  if (hasLinux && !commandExists("dpkg-deb")) missingTools.push("dpkg-deb (brew install dpkg)");
  if (missingTools.length > 0) {
    throw new Error(`Missing required local tools: ${missingTools.join(", ")}`);
  }

  if (!values["dry-run"]) {
    try {
      execFileSync("gh", ["auth", "status"], { stdio: "ignore" });
    } catch {
      throw new Error("GitHub CLI is not authenticated. Run: gh auth login");
    }
  }

  // 3. Validate clean remote state (default) or local 8-repo workspace (--local-workspace)
  let buildRoot = root;
  let buildWorkspace = workspace;
  let initialTag = requestedTag;
  let channel;

  if (useRemote) {
    if (values.check) {
      const checkCleanWorkspaceDir = mkdtempSync(join(tmpdir(), "hikoo-remote-check-"));
      try {
        const remoteInfo = prepareCleanRemoteWorkspace({
          vortexDir: root,
          workspaceDir: workspace,
          cleanWorkspaceDir: checkCleanWorkspaceDir,
          pins,
          requestedTag,
          allowBehind: Boolean(values["allow-behind"]),
          checkOnly: true,
        });
        for (const w of remoteInfo.warnings) console.warn(`[warn] ${w}`);
        channel = resolveReleaseChannel(remoteInfo.tag.slice(1), values.channel);
        console.log(
          `[preflight] OK (clean-remote) — tag=${remoteInfo.tag} vortex=${pins[MAIN_REPO].slice(0, 7)} channel=${channel} targets=${targets.join(",")} repo=${releaseRepo} dryRun=${values["dry-run"]}`,
        );
        console.log("[preflight] --check complete; no build or publish executed.");
        return;
      } finally {
        rmSync(checkCleanWorkspaceDir, { recursive: true, force: true });
      }
    }
  } else {
    const desktopPkg = JSON.parse(readFileSync(join(root, "packages/ai-sky-shell/desktop/package.json"), "utf8"));
    const packageTag = `v${String(desktopPkg.version ?? "").trim()}`;
    if (requestedTag && requestedTag !== packageTag && !(values["dry-run"] && values["allow-unpinned"])) {
      throw new Error(`Requested --tag ${requestedTag} does not match local desktop/package.json version (${packageTag}).`);
    }
    const { warnings } = validateLocalWorkspace({
      vortexDir: root,
      workspaceDir: workspace,
      pins,
      dryRun: Boolean(values["dry-run"]),
      allowUnpinned: Boolean(values["allow-unpinned"]),
      allowDirty: Boolean(values["allow-dirty"]),
      allowBehind: Boolean(values["allow-behind"]),
    });
    for (const w of warnings) console.warn(`[warn] ${w}`);
    initialTag = requestedTag || packageTag;
    channel = resolveReleaseChannel(initialTag.slice(1), values.channel);
    if (values.check) {
      console.log(
        `[preflight] OK (--local-workspace) — tag=${initialTag} channel=${channel} targets=${targets.join(",")} repo=${releaseRepo} dryRun=${values["dry-run"]} (8 repos clean & synced with live origin/main)`,
      );
      console.log("[preflight] --check complete; no build or publish executed.");
      return;
    }
  }

  // 4. Prepare staging directory and ephemeral macOS keychain
  const outPrefix = initialTag ? `hikoo-release-${initialTag}-` : "hikoo-release-";
  const outRoot = values.out ? resolve(expandHome(values.out)) : mkdtempSync(join(tmpdir(), outPrefix));
  mkdirSync(outRoot, { recursive: true });
  let cleanWorkspaceDir = "";
  let originalKeychains;
  let tmpKeychain = "";
  let tmpP12 = "";

  // Always finish cleanup and leave any primary build/signing error intact.
  const cleanupStep = (label, run) => {
    try { run(); }
    catch (error) {
      console.error(label, error.message);
      process.exitCode = 1;
    }
  };
  const cleanup = () => {
    if (tmpKeychain) {
      cleanupStep("Could not restore keychain search list:", () =>
        execFileSync("security", ["list-keychains", "-d", "user", "-s", ...originalKeychains], { stdio: "ignore" }));
      cleanupStep("Could not delete temporary keychain:", () =>
        execFileSync("security", ["delete-keychain", tmpKeychain], { stdio: "ignore" }));
      tmpKeychain = "";
    }
    if (tmpP12) {
      cleanupStep("Could not delete temporary certificate:", () => rmSync(tmpP12, { force: true }));
      tmpP12 = "";
    }
    if (cleanWorkspaceDir) {
      cleanupStep("Could not remove clean workspace:", () => rmSync(cleanWorkspaceDir, { recursive: true, force: true }));
      cleanWorkspaceDir = "";
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  try {
    let tag = initialTag;

    if (useRemote) {
      cleanWorkspaceDir = join(outRoot, ".clean-workspace");
      console.log(`[from-remote] Preparing clean remote workspace at ${cleanWorkspaceDir}...`);
      const remoteInfo = prepareCleanRemoteWorkspace({
        vortexDir: root,
        workspaceDir: workspace,
        cleanWorkspaceDir,
        pins,
        requestedTag,
        allowBehind: Boolean(values["allow-behind"]),
        checkOnly: false,
      });
      for (const w of remoteInfo.warnings) console.warn(`[warn] ${w}`);
      buildRoot = remoteInfo.vortexDir;
      buildWorkspace = remoteInfo.workspaceDir;
      tag = remoteInfo.tag;
      channel = resolveReleaseChannel(tag.slice(1), values.channel);
      console.log(
        `[from-remote] Installing dependencies and building clean remote checkout (${tag} @ ${pins[MAIN_REPO].slice(0, 7)})...`,
      );
      runStep("pnpm", ["install", "--frozen-lockfile"], { cwd: buildRoot });
      runStep("pnpm", ["run", "build"], { cwd: buildRoot });
      for (const repo of Object.keys(pins)) {
        if (repo === MAIN_REPO) continue;
        runStep("pnpm", ["install", "--frozen-lockfile"], { cwd: join(buildWorkspace, repo) });
      }
      runStep("pnpm", ["run", "build"], { cwd: join(buildWorkspace, "market-of-ai") });
    }

    console.log(
      `[preflight] OK — tag=${tag} channel=${channel} targets=${targets.join(",")} repo=${releaseRepo} mode=${useRemote ? "clean-remote" : "local-workspace"} dryRun=${values["dry-run"]}`,
    );

    if (hasMacos) {
      originalKeychains = execFileSync("security", ["list-keychains", "-d", "user"], { encoding: "utf8" })
        .split(/\r?\n/).map(line => line.trim().replace(/^"(.*)"$/, "$1")).filter(path => path.trim());
      if (!originalKeychains.length) throw new Error("Cannot sign with an empty user keychain search list.");
      const keychainPath = join(outRoot, "hikoo-signing.keychain-db");
      const kcPass = randomBytes(24).toString("hex");
      let importP12 = p12Path;
      let importPass = p12Password;
      if (!importP12) {
        tmpP12 = join(outRoot, "ephemeral.p12");
        importPass = randomBytes(24).toString("hex");
        runSensitiveCommand(
          "openssl",
          ["pkcs12", "-export", "-legacy", "-inkey", devKeyFile, "-in", devCertFile, "-passout", `pass:${importPass}`, "-out", tmpP12],
          "Export temporary PKCS#12 certificate",
        );
        execFileSync("chmod", ["600", tmpP12]);
        importP12 = tmpP12;
      }

      runSensitiveCommand("security", ["create-keychain", "-p", kcPass, keychainPath], "Create temporary keychain");
      tmpKeychain = keychainPath;
      execFileSync("security", ["set-keychain-settings", "-lut", "21600", tmpKeychain]);
      runSensitiveCommand("security", ["unlock-keychain", "-p", kcPass, tmpKeychain], "Unlock temporary keychain");
      runSensitiveCommand(
        "security",
        ["import", importP12, "-P", importPass, "-A", "-t", "cert", "-f", "pkcs12", "-k", tmpKeychain],
        "Import Developer ID certificate",
      );
      runSensitiveCommand(
        "security",
        ["set-key-partition-list", "-S", "apple-tool:,apple:", "-k", kcPass, tmpKeychain],
        "Grant code signing access to the temporary keychain",
      );
      execFileSync("security", ["list-keychains", "-d", "user", "-s", tmpKeychain, ...originalKeychains]);
      if (tmpP12) {
        rmSync(tmpP12, { force: true });
        tmpP12 = "";
      }

      const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning", tmpKeychain], { encoding: "utf8" });
      if (!identities.includes("1 valid identities found")) {
        throw new Error(`Expected 1 valid codesigning identity in temporary keychain, got:\n${identities}`);
      }
      console.log("[sign] Temporary macOS keychain ready (1 valid Developer ID identity).");
    }

    // 5. Build vortex-of-ai if requested (already built in clean-remote mode)
    if (!useRemote && !values["skip-build-vortex"]) {
      console.log("[build] Building vortex-of-ai workspace...");
      runStep("pnpm", ["run", "build"], { cwd: buildRoot });
    }

    // 6. Assemble all requested targets (reusing plugins after the first target)
    const assembleEnv = {
      ...process.env,
      ...(winPtyHelper && { HIKOO_WIN_PTY_HELPER: winPtyHelper }),
      ...(linuxPtyHelper && { HIKOO_LINUX_PTY_HELPER: linuxPtyHelper }),
      ...(hasMacos
        ? {
            APPLE_API_KEY: appleApiKey,
            APPLE_API_KEY_ID: appleApiKeyId,
            APPLE_API_ISSUER: appleApiIssuer,
          }
        : {}),
    };
    const assembleScript = join(buildRoot, "scripts/release/assemble-release.mjs");
    let reusablePluginsDir = "";
    const releaseDirs = [];

    for (const target of targets) {
      const targetOut = join(outRoot, target);
      const [osLabel, arch] = target.split("-");
      const platform = osLabel === "macos" ? "darwin" : osLabel === "windows" ? "win32" : "linux";
      const args = [
        assembleScript,
        "--out",
        targetOut,
        ...(reusablePluginsDir ? ["--reuse-plugins", reusablePluginsDir] : ["--key", releaseKeyFile]),
        "--pub",
        releasePubFile,
        "--workspace",
        buildWorkspace,
        "--platform",
        platform,
        "--arch",
        arch,
      ];
      if (platform === "darwin") {
        args.push("--identity", signIdentity, "--dmg", "--zip", "--notarize", "--require-signed");
      } else if (platform === "linux") {
        args.push("--installer-formats", "tar.gz,deb");
      }
      console.log(`\n[assemble] Building ${target}...`);
      runStep(process.execPath, args, { env: assembleEnv });
      if (!reusablePluginsDir) {
        reusablePluginsDir = join(targetOut, "plugins");
      }
      releaseDirs.push(targetOut);
    }

    // 7. Verify stapler tickets on macOS DMGs
    for (const target of targets.filter((t) => t.startsWith("macos-"))) {
      const arch = target.split("-")[1];
      const dmg = join(outRoot, target, "desktop", `Hikoo-darwin-${arch}.dmg`);
      runStep("xcrun", ["stapler", "validate", dmg]);
    }

    // 8. Prepare release notes & publish
    let notesFile = values["notes-file"] ? resolve(expandHome(values["notes-file"])) : "";
    if (!notesFile) {
      notesFile = join(outRoot, "release-notes.md");
      writeFileSync(
        notesFile,
        [
          `## Hikoo ${tag} 桌面工作台`,
          "",
          "- 完整内置全部 6 款官方插件：如AI所书、AI之手、万径通、命途、友AI之馆、AI的回响",
          "- 支持 macOS（Apple Silicon / Intel）、Windows 64 位与 Linux 64 位",
          "- 本地零密钥上传，支持从网页开源市场一键唤起安装",
          "",
          ...(hasMacos ? ["macOS 签名说明：已通过 Apple Developer ID 签名与公证，双击即可直接安装运行。", ""] : []),
          ...(hasWindows ? ["Windows 提示：首次运行如遇 SmartScreen 提示请点「更多信息 → 仍要运行」。", ""] : []),
        ].join("\n"),
        "utf8",
      );
    }

    const publishScript = join(buildRoot, "scripts/release/publish-release.mjs");
    const publishArgs = [
      publishScript,
      ...releaseDirs.flatMap((dir) => ["--release-dir", dir]),
      "--channel",
      channel,
      "--tag",
      tag,
      "--github-repo",
      releaseRepo,
      "--notes-file",
      notesFile,
      "--releases-latest-out",
      join(outRoot, "releases-latest.json"),
      ...(values["dry-run"] ? ["--dry-run"] : ["--upload-github"]),
    ];
    const publishEnv = {
      ...process.env,
      HIKOO_RELEASE_PRIVATE_KEY_PEM: readFileSync(releaseKeyFile, "utf8"),
      HIKOO_RELEASE_PUBLIC_KEY_PEM: readFileSync(releasePubFile, "utf8"),
      ...(platformOrigin ? { HIKOO_PLATFORM_ORIGIN: platformOrigin } : {}),
      ...(internalSecret ? { HIKOO_INTERNAL_SECRET: internalSecret } : {}),
    };
    console.log(`\n[publish] ${values["dry-run"] ? "Dry-run verifying" : "Uploading & registering"} ${tag}...`);
    runStep(process.execPath, publishArgs, { env: publishEnv });
    console.log(`\n[done] Local release ${tag} completed. Artifacts staged at: ${outRoot}`);
  } finally {
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
