import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceInspectTargetsResult } from "@hikoo-core/ai-law-contracts";
import {
  buildWorkspaceCreateTargetsPayload,
  convergeExpandAggregate,
  convergeKeepChildrenOnly,
  convergeKeepParentOnly,
  deriveWorkspaceNameFromTargets,
  getTargetsBlockingError,
  hasBlockingTargetIssues,
  normalizeStorageSwitchTarget,
  resolveActiveCrossVolume,
  resolveEffectiveTargetPreview,
} from "./workspace-targets-editor.js";

describe("WorkspaceTargetsEditor pure helpers", () => {
  it("derives readable workspace names for 0, 1, 2, and 3+ targets", () => {
    assert.equal(deriveWorkspaceNameFromTargets([]), "");
    assert.equal(deriveWorkspaceNameFromTargets(["/Users/alice/projects/web-app"]), "web-app");
    assert.equal(
      deriveWorkspaceNameFromTargets(["/Users/alice/projects/web-app", "/Users/alice/projects/api-svc"]),
      "web-app + api-svc",
    );
    assert.equal(
      deriveWorkspaceNameFromTargets([
        "/Users/alice/projects/web",
        "/Users/alice/projects/api",
        "/Users/alice/projects/shared",
        "/Users/alice/projects/docs",
      ]),
      "web + api (+2)",
    );
  });

  it("converges Rule A nested Git parent/child selections across macOS /var and /private/var", () => {
    const inspection: WorkspaceInspectTargetsResult = {
      normalizedTargets: [
        {
          sourcePath: "/private/var/tmp/monorepo",
          suggestedName: "monorepo",
          isGitRepo: true,
          relation: "monorepo-parent",
        },
        {
          sourcePath: "/private/var/tmp/monorepo/packages/web",
          suggestedName: "monorepo-packages-web",
          isGitRepo: false,
          relation: "nested-in-git-parent",
          parentSourcePath: "/private/var/tmp/monorepo",
          conflictNote: "该目录属于已选 Git 仓库。",
        },
        {
          sourcePath: "/private/var/tmp/other-repo",
          suggestedName: "other-repo",
          isGitRepo: true,
          relation: "standalone",
        },
      ],
      warnings: [],
      errors: [],
    };
    const paths = ["/var/tmp/monorepo", "/var/tmp/monorepo/packages/web", "/var/tmp/other-repo"];

    assert.equal(hasBlockingTargetIssues(inspection, paths.length), true);
    assert.ok(getTargetsBlockingError({ loading: false, result: inspection, error: null }, paths.length));

    assert.deepEqual(
      convergeKeepParentOnly(paths, inspection, "/private/var/tmp/monorepo", "darwin"),
      ["/var/tmp/monorepo", "/var/tmp/other-repo"],
    );

    assert.deepEqual(
      convergeKeepChildrenOnly(paths, "/private/var/tmp/monorepo", undefined, "darwin"),
      ["/var/tmp/monorepo/packages/web", "/var/tmp/other-repo"],
    );
  });

  it("expands Rule B aggregate folders into checked child repositories without duplicates", () => {
    const paths = ["/tmp/suite", "/tmp/suite/repo-a", "/tmp/standalone"];
    assert.deepEqual(
      convergeExpandAggregate(
        paths,
        "/tmp/suite",
        ["/tmp/suite/repo-a", "/tmp/suite/repo-b"],
        "darwin",
      ),
      ["/tmp/suite/repo-a", "/tmp/suite/repo-b", "/tmp/standalone"],
    );
  });

  it("detects blocking errors vs clean inspected targets and builds payload", () => {
    const clean: WorkspaceInspectTargetsResult = {
      normalizedTargets: [
        { sourcePath: "/tmp/team-a/app", suggestedName: "team-a-app", isGitRepo: true, relation: "standalone" },
        { sourcePath: "/tmp/team-b/app", suggestedName: "team-b-app", isGitRepo: true, relation: "standalone" },
      ],
      warnings: [],
      errors: [],
    };
    assert.equal(hasBlockingTargetIssues(clean, 2), false);
    assert.equal(getTargetsBlockingError({ loading: false, result: clean, error: null }, 2), null);
    assert.ok(getTargetsBlockingError({ loading: true, result: null, error: null }, 2));

    const withErr: WorkspaceInspectTargetsResult = {
      normalizedTargets: [],
      warnings: [],
      errors: [{ sourcePath: "/tmp/missing", code: "TARGET_NOT_FOUND", message: "目标目录不存在。" }],
    };
    assert.equal(hasBlockingTargetIssues(withErr, 1), true);
    assert.equal(
      getTargetsBlockingError({ loading: false, result: withErr, error: null }, 1),
      "目标目录不存在。",
    );

    assert.deepEqual(buildWorkspaceCreateTargetsPayload([" /tmp/a ", "", "/tmp/b"]), [
      { sourcePath: "/tmp/a" },
      { sourcePath: "/tmp/b" },
    ]);

    // B04: alias deduplication collapsing 2 raw paths -> 1 physical target aligns preview with direct in-place write
    const dedupedInspect: WorkspaceInspectTargetsResult = {
      normalizedTargets: [
        {
          sourcePath: "/tmp/real-repo",
          suggestedName: "real-repo",
          isGitRepo: true,
          relation: "standalone",
        },
      ],
      warnings: ["指向同一目录已合并"],
      errors: [],
    };
    const preview = resolveEffectiveTargetPreview(["/tmp/real-repo", "/tmp/link-repo"], dedupedInspect, "in-place");
    assert.equal(preview.effectiveCount, 1);
    assert.equal(preview.isDirectSingleInPlace, true);
    assert.equal(preview.directInPlacePath, "/tmp/real-repo");
    assert.equal(preview.mergedAliasesToSingle, true);
  });

  it("handles cross-volume mode masking, non-blocking validation, and default-dir normalization", () => {
    const crossInspect: WorkspaceInspectTargetsResult = {
      normalizedTargets: [
        {
          sourcePath: "/Volumes/LocalDisk/repo-a",
          suggestedName: "repo-a",
          isGitRepo: true,
          relation: "standalone",
          crossVolume: true,
        },
      ],
      warnings: [],
      errors: [],
      crossVolume: {
        storageParentDir: "/Users/alice/hikoo-workspaces",
        crossVolumeSourcePaths: ["/Volumes/LocalDisk/repo-a"],
        multipleSourceVolumes: false,
        suggestedStorageParentDir: "/Volumes/LocalDisk/hikoo-workspaces",
        volumes: [
          {
            volumeRoot: "/Volumes/LocalDisk",
            suggestedStorageParentDir: "/Volumes/LocalDisk/hikoo-workspaces",
            sourcePaths: ["/Volumes/LocalDisk/repo-a"],
            matchesStorage: false,
          },
        ],
      },
    };

    // Non-blocking: user may still proceed cross-volume if desired
    assert.equal(hasBlockingTargetIssues(crossInspect, 1), false);
    assert.equal(getTargetsBlockingError({ loading: false, result: crossInspect, error: null }, 1), null);

    // Active only in isolated-copy with >= 1 target; immediately masked in in-place mode
    assert.equal(resolveActiveCrossVolume(crossInspect, "isolated-copy", 1), crossInspect.crossVolume);
    assert.equal(resolveActiveCrossVolume(crossInspect, "in-place", 1), null);
    assert.equal(resolveActiveCrossVolume(crossInspect, "isolated-copy", 0), null);

    // Switching back to effectiveDefaultDir cleanly normalizes to ""
    assert.equal(
      normalizeStorageSwitchTarget("/private/var/demo/hikoo-workspaces/", "/var/demo/hikoo-workspaces", "darwin"),
      "",
    );
    assert.equal(
      normalizeStorageSwitchTarget("/Volumes/LocalDisk/hikoo-workspaces", "/var/demo/hikoo-workspaces", "darwin"),
      "/Volumes/LocalDisk/hikoo-workspaces",
    );
  });
});
