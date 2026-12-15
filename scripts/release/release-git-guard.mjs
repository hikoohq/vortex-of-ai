import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ALL_PINNED_REPOS, GITHUB_ORG_RE, MAIN_REPO, SHA40_RE } from "./release-catalog.mjs";

function git(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getReleaseRepoEntries(vortexDir, workspaceDir) {
  const root = resolve(vortexDir);
  const workspace = resolve(workspaceDir ?? join(root, ".."));
  return ALL_PINNED_REPOS.map((name) => ({ name, dir: name === MAIN_REPO ? root : join(workspace, name) }));
}

export function queryRemoteBranchHead(dir, { remote = "origin", branch = "main", repoName = dir } = {}) {
  const ref = `refs/heads/${branch}`;
  let out = "";
  try {
    out = git(dir, ["ls-remote", "--exit-code", "--", remote, ref]);
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "").trim() : "";
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    throw new Error(`Failed to query remote ${remote}/${branch} for "${repoName}": ${detail}`);
  }
  const [sha, actualRef] = out.split("\t");
  if (!SHA40_RE.test(sha) || actualRef !== ref) {
    throw new Error(`Unexpected ls-remote output for "${repoName}" (${remote}/${branch}): ${out || "<empty>"}`);
  }
  return sha;
}

export function collectRemotePins(dir, { org = "hikoohq", branch = "main" } = {}) {
  if (!GITHUB_ORG_RE.test(org)) throw new Error("Invalid GitHub organization for --from-remote.");
  return Object.fromEntries(ALL_PINNED_REPOS.map((repo) => [repo, queryRemoteBranchHead(dir, {
    remote: `https://github.com/${org}/${repo}.git`, branch, repoName: repo,
  })]));
}

export function getRemoteUrl(dir, remote = "origin") {
  return git(dir, ["remote", "get-url", remote]);
}

function hasLocalCommit(dir, sha) {
  try {
    execFileSync("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function isAncestor(dir, maybeAncestor, descendant) {
  try {
    execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", maybeAncestor, descendant], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function describeDivergence(dir, localSha, remoteSha, { remote = "origin", branch = "main" } = {}) {
  const target = `${remote}/${branch}`;
  if (!hasLocalCommit(dir, remoteSha)) {
    return `behind ${target} (unfetched remote commits)`;
  }
  if (isAncestor(dir, localSha, remoteSha)) {
    return `behind ${target}`;
  }
  if (isAncestor(dir, remoteSha, localSha)) {
    return `ahead of ${target} (unpushed local commits)`;
  }
  return `diverged from ${target}`;
}

function formatDirtyLines(dirtyOutput) {
  const lines = dirtyOutput
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  if (lines.length <= 5) return lines.join("; ");
  return `${lines.slice(0, 5).join("; ")} (+${lines.length - 5} more)`;
}

/**
 * Fast-forwards all clean release repositories (vortex-of-ai + 7 sibling repos)
 * to latest <remote>/<branch>. Refuses to modify any dirty repo or repo on another branch.
 */
export function syncReleaseRepos({
  vortexDir,
  workspaceDir,
  remote = "origin",
  branch = "main",
}) {
  const entries = getReleaseRepoEntries(vortexDir, workspaceDir);
  const preSyncErrors = [];

  for (const entry of entries) {
    if (!existsSync(join(entry.dir, ".git"))) {
      preSyncErrors.push(`Missing git repository "${entry.name}" at ${entry.dir}.`);
      continue;
    }
    const dirty = git(entry.dir, ["status", "--porcelain"]);
    if (dirty) {
      preSyncErrors.push(`${entry.name}: uncommitted changes (${formatDirtyLines(dirty)})`);
      continue;
    }
    let currentBranch = "";
    try {
      currentBranch = git(entry.dir, ["symbolic-ref", "--short", "HEAD"]);
    } catch {
      currentBranch = "(detached HEAD)";
    }
    if (currentBranch !== branch) {
      preSyncErrors.push(`${entry.name}: on branch "${currentBranch}", expected "${branch}"`);
    }
  }

  if (preSyncErrors.length > 0) {
    throw new Error(
      `Cannot --sync release repositories until all repos are clean and on "${branch}":\n  - ${preSyncErrors.join("\n  - ")}`,
    );
  }

  const synced = {};
  for (const entry of entries) {
    const before = git(entry.dir, ["rev-parse", "HEAD"]);
    try {
      git(entry.dir, ["fetch", remote, branch]);
      git(entry.dir, ["pull", "--ff-only", remote, branch]);
    } catch (err) {
      const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "").trim() : "";
      const detail = stderr || (err instanceof Error ? err.message : String(err));
      throw new Error(`Failed to fast-forward "${entry.name}" from ${remote}/${branch}: ${detail}`);
    }
    const after = git(entry.dir, ["rev-parse", "HEAD"]);
    synced[entry.name] = { before, after, updated: before !== after };
  }
  return synced;
}

/**
 * Inspects release repositories (vortex-of-ai + 7 sibling repos) against:
 * 1) repository existence
 * 2) clean working tree (git status --porcelain)
 * 3) optional pinned commit map (release-pins.json)
 * 4) live remote <remote>/<branch> HEAD via `git ls-remote`
 */
export function inspectReleaseRepos({
  vortexDir,
  workspaceDir,
  pinnedCommits = null,
  checkRemote = true,
  remote = "origin",
  branch = "main",
}) {
  const entries = getReleaseRepoEntries(vortexDir, workspaceDir);
  const heads = {};
  const remoteHeads = {};
  const missingRepos = [];
  const dirtyRepos = [];
  const pinMismatches = [];
  const remoteMismatches = [];
  const remoteErrors = [];

  for (const entry of entries) {
    if (!existsSync(join(entry.dir, ".git"))) {
      missingRepos.push(`${entry.name} (${entry.dir})`);
      continue;
    }

    const dirty = git(entry.dir, ["status", "--porcelain"]);
    if (dirty) {
      dirtyRepos.push({
        repo: entry.name,
        dir: entry.dir,
        summary: formatDirtyLines(dirty),
        raw: dirty,
      });
    }

    const sha = git(entry.dir, ["rev-parse", "HEAD"]);
    if (!SHA40_RE.test(sha)) {
      throw new Error(`Invalid HEAD SHA for "${entry.name}": ${sha}`);
    }
    heads[entry.name] = sha;

    if (pinnedCommits) {
      const pinnedSha = pinnedCommits[entry.name] ?? "";
      if (sha !== pinnedSha) {
        pinMismatches.push({
          repo: entry.name,
          head: sha,
          pinned: pinnedSha,
          message: `${entry.name}: HEAD=${sha.slice(0, 7)} != pin=${pinnedSha.slice(0, 7)}`,
        });
      }
    }

    if (checkRemote) {
      try {
        const remoteSha = queryRemoteBranchHead(entry.dir, { remote, branch, repoName: entry.name });
        remoteHeads[entry.name] = remoteSha;
        if (sha !== remoteSha) {
          const reason = describeDivergence(entry.dir, sha, remoteSha, { remote, branch });
          remoteMismatches.push({
            repo: entry.name,
            head: sha,
            remote: remoteSha,
            reason,
            message: `${entry.name}: HEAD=${sha.slice(0, 7)} != ${remote}/${branch}=${remoteSha.slice(0, 7)} (${reason})`,
          });
        }
      } catch (err) {
        remoteErrors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  return {
    heads,
    remoteHeads,
    missingRepos,
    dirtyRepos,
    pinMismatches,
    remoteMismatches,
    remoteErrors,
  };
}
