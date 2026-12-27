import * as assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { WorkspaceInspectTargetsResult } from "@hikoo-core/ai-law-contracts";
import { createDialogStack, ESCAPE_PRIORITY_POPOVER } from "./dialog-stack.js";
import {
  WORKSPACE_STORAGE_EDIT_ESCAPE_PRIORITY,
  buildWorkspaceCreateTargetsPayload,
  convergeExpandAggregate,
  convergeKeepChildrenOnly,
  convergeKeepParentOnly,
  deriveWorkspaceNameFromTargets,
  getTargetsBlockingError,
  hasBlockingTargetIssues,
  resolveEffectiveTargetPreview,
  resolvePendingTargetInput,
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

  it("F-12: resolves pasted pending paths with quotes, tilde, trailing slash, and macOS /var <-> /private/var deduplication", () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "wte-f12-"));
    const realTmp = realpathSync(tmpBase);
    try {
      // Blank & empty-quote inputs return null
      assert.equal(resolvePendingTargetInput("", []), null);
      assert.equal(resolvePendingTargetInput("   ", []), null);
      assert.equal(resolvePendingTargetInput('""', []), null);

      // Quoted real-host path with trailing slash resolves cleanly for submission
      const quoted = resolvePendingTargetInput(`  "${realTmp}/"  `, [], {
        homeDir: "/Users/alice",
        platform: process.platform,
      });
      assert.deepEqual(quoted, {
        expanded: `${realTmp}/`,
        error: null,
        duplicate: false,
      });
      assert.deepEqual(buildWorkspaceCreateTargetsPayload([quoted!.expanded]), [{ sourcePath: `${realTmp}/` }]);

      // Tilde path expands with homeDir
      const tilde = resolvePendingTargetInput("'~/projects/demo/'", [], {
        homeDir: "/Users/alice",
        platform: "darwin",
      });
      assert.deepEqual(tilde, {
        expanded: "/Users/alice/projects/demo/",
        error: null,
        duplicate: false,
      });

      // Anti-case: relative path returns explicit format error
      const invalid = resolvePendingTargetInput("relative/repo", [], {
        homeDir: "/Users/alice",
        platform: "darwin",
      });
      assert.ok(invalid, "non-blank invalid input must return a resolution object");
      assert.equal(invalid.expanded, "relative/repo");
      assert.ok(invalid.error, "relative path must return format error");
      assert.equal(invalid.duplicate, false);

      // Anti-case: pasting an isomorphic macOS /var vs /private/var path already in currentPaths marks duplicate=true
      const dup = resolvePendingTargetInput('"/var/tmp/repo/"', ["/private/var/tmp/repo"], {
        homeDir: "/Users/alice",
        platform: "darwin",
      });
      assert.deepEqual(dup, {
        expanded: "/var/tmp/repo/",
        error: null,
        duplicate: true,
      });
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("M-04: storage location edit Escape interceptor preempts inline quick-create card before restoring card Escape", () => {
    const listeners: Array<(event: KeyboardEvent) => void> = [];
    const doc = {
      activeElement: null,
      body: null,
      querySelectorAll: () => [],
      addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    } as unknown as Document;
    const stack = createDialogStack(doc);
    const fakeEl = { isConnected: true, closest: () => null } as unknown as HTMLElement;
    const events: string[] = [];
    let unregStorageEdit: (() => void) | null = null;
    const unregCreateCard = stack.registerEscapeInterceptor(
      () => fakeEl,
      () => {
        events.push("close-create-card");
        return true;
      },
      ESCAPE_PRIORITY_POPOVER - 1,
    );
    unregStorageEdit = stack.registerEscapeInterceptor(
      () => fakeEl,
      () => {
        events.push("cancel-storage-edit");
        unregStorageEdit?.();
        return true;
      },
      WORKSPACE_STORAGE_EDIT_ESCAPE_PRIORITY,
    );
    try {
      const fireEsc = () => {
        const ev = {
          key: "Escape",
          isComposing: false,
          keyCode: 27,
          preventDefault() {},
          stopImmediatePropagation() {},
        } as unknown as KeyboardEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      fireEsc();
      assert.deepEqual(events, ["cancel-storage-edit"]);
      fireEsc();
      assert.deepEqual(events, ["cancel-storage-edit", "close-create-card"]);
    } finally {
      unregCreateCard();
      stack.destroy();
    }
  });
});
