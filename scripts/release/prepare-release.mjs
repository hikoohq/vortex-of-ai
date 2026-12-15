import { existsSync, realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isStrictSemver, MAIN_REPO, validatePinsDoc } from "./release-catalog.mjs";
import {
  collectRemotePins,
  inspectReleaseRepos,
  syncReleaseRepos,
} from "./release-git-guard.mjs";

function normalizeVersion(raw) {
  const version = String(raw).trim().replace(/^v/, "");
  if (!isStrictSemver(version)) {
    throw new Error(`Invalid SemVer version "${raw}". Expected format like 0.3.11 or 0.4.0-beta.1.`);
  }
  return version;
}

export function collectPinnedCommits(
  workspaceDir,
  {
    vortexDir,
    allowDirty = false,
    requireSynced = true,
    remote = "origin",
    branch = "main",
  } = {},
) {
  const workspace = resolve(workspaceDir);
  const resolvedVortex = vortexDir ? resolve(vortexDir) : join(workspace, MAIN_REPO);
  const report = inspectReleaseRepos({
    vortexDir: resolvedVortex,
    workspaceDir: workspace,
    checkRemote: requireSynced,
    remote,
    branch,
  });

  if (report.missingRepos.length > 0) {
    throw new Error(`Missing required git repositories:\n  - ${report.missingRepos.join("\n  - ")}`);
  }

  if (!allowDirty && report.dirtyRepos.length > 0) {
    const details = report.dirtyRepos.map((item) => `${item.repo}: ${item.summary}`);
    throw new Error(
      `Found uncommitted changes in release repositories. Commit and push first (or pass --allow-dirty):\n  - ${details.join("\n  - ")}`,
    );
  }

  if (requireSynced && report.remoteErrors.length > 0) {
    throw new Error(
      `Failed to verify live remote ${remote}/${branch}:\n  - ${report.remoteErrors.join("\n  - ")}`,
    );
  }

  if (requireSynced && report.remoteMismatches.length > 0) {
    const details = report.remoteMismatches.map((item) => item.message);
    throw new Error(
      `Release repositories are not synced with live ${remote}/${branch}:\n  - ${details.join("\n  - ")}\nRun with --sync to fast-forward behind repos, or push unpushed local commits before preparing a release.`,
    );
  }

  return report.heads;
}

export async function prepareRelease({
  vortexDir,
  workspaceDir,
  hikooDir,
  pins,
  pinsOnly = false,
  fromRemote = false,
  org = "hikoohq",
  version,
  allowDirty = false,
  requireSynced = true,
  sync = false,
  dryRun = false,
  remote = "origin",
  branch = "main",
}) {
  const root = resolve(vortexDir);
  const workspace = resolve(workspaceDir ?? join(root, ".."));
  if ((hikooDir === undefined) === (pins === undefined) || hikooDir === "" || pins === "") {
    throw new Error("Pass exactly one of --hikoo-dir <path> or --pins <path>.");
  }
  const pinsPath = pins ? resolve(pins) : resolve(hikooDir, "release-pins.json");
  const desktopPkgPath = join(root, "packages/ai-sky-shell/desktop/package.json");
  if (fromRemote && sync) throw new Error("Use either --sync or --from-remote.");
  if (sync && dryRun) throw new Error("--sync cannot be combined with --dry-run.");
  if (fromRemote && !pinsOnly && version === undefined) {
    throw new Error("--from-remote requires --version <X.Y.Z> or --pins-only.");
  }
  const requestedVersion = version === undefined ? undefined : normalizeVersion(version);

  let synced = null;
  if (sync) {
    if (allowDirty) {
      throw new Error("--sync cannot be combined with --allow-dirty.");
    }
    synced = syncReleaseRepos({ vortexDir: root, workspaceDir: workspace, remote, branch });
  }

  const repos = fromRemote ? collectRemotePins(root, { org, branch }) : collectPinnedCommits(workspace, {
    vortexDir: root,
    allowDirty,
    requireSynced,
    remote,
    branch,
  });
  const pinsDoc = {
    schemaVersion: 1,
    description: "Pinned commit SHAs for all 8 Hikoo repositories used by hikoohq/hikoo unified releases.",
    repos,
  };
  validatePinsDoc(pinsDoc);

  const desktopPkg = fromRemote && pinsOnly ? undefined : JSON.parse(await readFile(desktopPkgPath, "utf8"));
  const previousVersion = desktopPkg ? String(desktopPkg.version ?? "") : undefined;
  const nextVersion = requestedVersion ?? (previousVersion === undefined ? undefined : normalizeVersion(previousVersion));
  if (!dryRun) {
    await writeFile(pinsPath, `${JSON.stringify(pinsDoc, null, 2)}\n`, "utf8");
    if (!pinsOnly) {
      desktopPkg.version = nextVersion;
      await writeFile(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`, "utf8");
    }
  }

  return {
    dryRun,
    ...(synced ? { synced } : {}),
    ...(previousVersion === undefined ? {} : { previousVersion }),
    ...(nextVersion === undefined ? {} : { version: nextVersion, tag: `v${nextVersion}` }),
    pinsPath,
    desktopPkgPath,
    repos,
  };
}

function usage() {
  console.log(`Usage: pnpm run release:prepare -- [version] [options]

Verifies all 8 Hikoo repositories (vortex-of-ai + 7 pinned sibling repos) are clean and
match live origin/main via git ls-remote, then updates release-pins.json & desktop/package.json.

Options:
  -v, --version <X.Y.Z>  Target SemVer version (or pass as first positional argument)
  --workspace <path>     Parent directory containing sibling repos (default: ..)
  --hikoo-dir <path>     Write release-pins.json in this Hikoo repository (choose this or --pins)
  --pins <path>          Write all 8 pins to this file
  --pins-only            Refresh only the pins file
  --from-remote          Read all 8 live GitHub main refs (requires --pins-only or a version)
  --org <org>            GitHub organization for --from-remote (default: hikoohq)
  --sync                 Fast-forward all 8 clean repos from origin/main (incompatible with --dry-run)
  --allow-dirty          Skip clean working-tree check (not allowed with --sync)
  --skip-sync-check      Skip live git ls-remote origin/main parity check
  --dry-run              Verify and print changes without writing files
  --help                 Show this help
`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      version: { type: "string", short: "v" },
      workspace: { type: "string" },
      "hikoo-dir": { type: "string" },
      pins: { type: "string" },
      "pins-only": { type: "boolean" },
      "from-remote": { type: "boolean" },
      org: { type: "string" },
      sync: { type: "boolean", default: false },
      "allow-dirty": { type: "boolean", default: false },
      "skip-sync-check": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    usage();
    return;
  }
  const vortexDir = fileURLToPath(new URL("../../", import.meta.url));
  const version = values.version ?? positionals[0];
  const result = await prepareRelease({
    vortexDir,
    workspaceDir: values.workspace,
    hikooDir: values["hikoo-dir"],
    pins: values.pins,
    pinsOnly: values["pins-only"],
    fromRemote: values["from-remote"],
    org: values.org,
    version,
    allowDirty: Boolean(values["allow-dirty"]),
    requireSynced: !values["skip-sync-check"],
    sync: Boolean(values.sync),
    dryRun: Boolean(values["dry-run"]),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.dryRun) return;

  console.log("");
  if (!values["pins-only"] && result.previousVersion !== result.version) {
    console.log("Land the desktop version in vortex-of-ai and refresh the pins with --pins-only before tagging Hikoo.");
  }
  console.log("Land the reviewed release-pins.json on hikoohq/hikoo main and tag that commit.");
  const dispatch = "gh workflow run release.yml --repo hikoohq/hikoo --ref main";
  if (result.tag) {
    const channel = result.version.split("+")[0].includes("-") ? "beta" : "stable";
    console.log(`  git tag ${result.tag} && git push origin ${result.tag}`);
    console.log("Or dispatch the workflow in the protected release environment.");
    console.log(`  ${dispatch} -f version=${result.version} -f channel=${channel}`);
  } else {
    console.log("Use the pinned Vortex version when tagging, or dispatch the workflow with its default version.");
    console.log(`  ${dispatch}`);
    console.log("Select the beta channel if the pinned version is a prerelease.");
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
