import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectWorkspaceTags,
  compactWorkspacePath,
  deriveWorkspaceIdFromName,
  deriveWorkspaceNameFromPath,
  filterAndSortWorkspaces,
  findWorkspaceByRootPath,
  isWorkspaceOptionDisabled,
  normalizeWorkspacePath,
  readRecentWorkspaceIds,
  recordRecentWorkspace,
  RECENT_WORKSPACES_STORAGE_KEY,
  requiresExplicitUnarchiveConfirmation,
  shouldApplyUnarchiveSelection,
  shouldExitQuickCreateOnWorkspacePick,
  type StorageLike,
  type WorkspaceOption,
} from "./workspace-select.js";

function memoryStorage(initial: Record<string, string> = {}): StorageLike {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const SAMPLE_WORKSPACES: WorkspaceOption[] = [
  {
    id: "beta-app",
    name: "Beta 客户端",
    rootPath: "/Users/alice/projects/beta-app",
    userTags: ["主力", "前端"],
    hasGroup: true,
    groupName: "前端迭代组",
  },
  {
    id: "alpha-core",
    name: "Alpha 核心库",
    rootPath: "/Users/alice/projects/alpha-core",
    userTags: ["主力", "后端"],
    hasGroup: false,
  },
  {
    id: "gamma-old",
    name: "Gamma 历史项目",
    rootPath: "/Users/alice/archive/gamma-old",
    userTags: ["后端", "归档专签"],
    archived: true,
    hasGroup: true,
    groupLifecycle: "completed",
  },
  {
    id: "delta-lab",
    name: "Delta 实验场",
    rootPath: "/Users/alice/projects/delta-lab",
    userTags: ["实验"],
    hasGroup: false,
  },
];

describe("WorkspaceSelect pure helpers", () => {
  it("hides archived workspaces by default, tracks archived matches, and sinks archived when revealed", () => {
    const def = filterAndSortWorkspaces(SAMPLE_WORKSPACES);
    assert.deepEqual(
      def.visible.map((w) => w.id),
      ["alpha-core", "beta-app", "delta-lab"],
    );
    assert.equal(def.activeTotal, 3);
    assert.equal(def.archivedTotal, 1);
    assert.equal(def.archivedMatchCount, 1);

    const searchArchivedOnly = filterAndSortWorkspaces(SAMPLE_WORKSPACES, { query: "gamma" });
    assert.deepEqual(searchArchivedOnly.visible, []);
    assert.equal(searchArchivedOnly.archivedMatchCount, 1);

    const revealed = filterAndSortWorkspaces(SAMPLE_WORKSPACES, { showArchived: true });
    assert.deepEqual(
      revealed.visible.map((w) => w.id),
      ["alpha-core", "beta-app", "delta-lab", "gamma-old"],
    );
  });

  it("pins recent workspaces ahead of non-recent while keeping archived at the bottom", () => {
    const res = filterAndSortWorkspaces(SAMPLE_WORKSPACES, {
      recentIds: ["gamma-old", "delta-lab", "beta-app"],
      showArchived: true,
    });
    assert.deepEqual(
      res.visible.map((w) => w.id),
      ["delta-lab", "beta-app", "alpha-core", "gamma-old"],
    );
  });

  it("filters by query (name, id, path, groupName, userTags) and tag capsules", () => {
    assert.deepEqual(
      filterAndSortWorkspaces(SAMPLE_WORKSPACES, { query: "前端迭代组" }).visible.map((w) => w.id),
      ["beta-app"],
    );
    assert.deepEqual(
      filterAndSortWorkspaces(SAMPLE_WORKSPACES, { query: "/projects/delta" }).visible.map((w) => w.id),
      ["delta-lab"],
    );
    assert.deepEqual(
      filterAndSortWorkspaces(SAMPLE_WORKSPACES, { tag: "主力" }).visible.map((w) => w.id),
      ["alpha-core", "beta-app"],
    );
    assert.deepEqual(
      filterAndSortWorkspaces(SAMPLE_WORKSPACES, { tag: "后端", showArchived: false }).visible.map((w) => w.id),
      ["alpha-core"],
    );
    assert.deepEqual(
      filterAndSortWorkspaces(SAMPLE_WORKSPACES, { tag: "后端", showArchived: true }).visible.map((w) => w.id),
      ["alpha-core", "gamma-old"],
    );
  });

  it("collects tag buckets respecting archive visibility and sorts by count desc then name", () => {
    assert.deepEqual(collectWorkspaceTags(SAMPLE_WORKSPACES), [
      { name: "主力", count: 2 },
      { name: "后端", count: 1 },
      { name: "前端", count: 1 },
      { name: "实验", count: 1 },
    ]);
    assert.deepEqual(collectWorkspaceTags(SAMPLE_WORKSPACES, { includeArchived: true }), [
      { name: "后端", count: 2 },
      { name: "主力", count: 2 },
      { name: "归档专签", count: 1 },
      { name: "前端", count: 1 },
      { name: "实验", count: 1 },
    ]);
  });

  it("normalizes root paths and detects duplicate registered directories", () => {
    assert.equal(normalizeWorkspacePath("/Users/alice/projects/beta-app///"), "/Users/alice/projects/beta-app");
    assert.equal(normalizeWorkspacePath("C:\\work\\demo\\"), "C:/work/demo");
    assert.equal(normalizeWorkspacePath("/"), "/");
    assert.equal(findWorkspaceByRootPath(SAMPLE_WORKSPACES, "/Users/alice/projects/beta-app/")?.id, "beta-app");
    assert.equal(findWorkspaceByRootPath(SAMPLE_WORKSPACES, "/Users/alice/archive/gamma-old")?.archived, true);
    assert.equal(findWorkspaceByRootPath(SAMPLE_WORKSPACES, "/Users/alice/projects/brand-new"), undefined);
    // macOS casefold + Unicode NFD/NFC normalization
    const nfcList: WorkspaceOption[] = [
      { id: "cafe", name: "Café", rootPath: "/Users/Alice/Projects/Caf\u00e9" },
    ];
    assert.equal(findWorkspaceByRootPath(nfcList, "/users/alice/projects/cafe\u0301", "darwin")?.id, "cafe");
    assert.equal(findWorkspaceByRootPath(nfcList, "/Users/Alice/Projects/Caf\u00e9", "linux")?.id, "cafe");
    assert.equal(findWorkspaceByRootPath(nfcList, "/users/alice/projects/caf\u00e9", "linux"), undefined);
  });

  it("derives workspace names and compliant kebab-case IDs safely", () => {
    assert.equal(deriveWorkspaceNameFromPath("/Users/alice/projects/My Cool App/"), "My Cool App");
    assert.equal(deriveWorkspaceNameFromPath("C:\\repos\\hikoo-web"), "hikoo-web");
    assert.equal(deriveWorkspaceNameFromPath("/"), "");

    assert.equal(deriveWorkspaceIdFromName("My Cool App!"), "my-cool-app");
    assert.equal(deriveWorkspaceIdFromName("Café 2026"), "cafe-2026");
    assert.equal(deriveWorkspaceIdFromName("con"), "con-1");
    assert.match(deriveWorkspaceIdFromName("口袋便笺"), /^ws-[a-z0-9]{4,}$/);
    assert.equal(deriveWorkspaceIdFromName("   "), "");
    assert.equal(deriveWorkspaceIdFromName("Beta App", ["beta-app"]), "beta-app-2");
    assert.equal(deriveWorkspaceIdFromName("Beta App", new Set(["beta-app", "beta-app-2"])), "beta-app-3");
    const veryLong = "a".repeat(80);
    const derivedLong = deriveWorkspaceIdFromName(veryLong, ["a".repeat(64)]);
    assert.ok(derivedLong.length <= 64);
    assert.ok(derivedLong.endsWith("-2"));
  });

  it("compacts long paths with tilde expansion and middle ellipsis", () => {
    assert.equal(compactWorkspacePath("/Users/alice/projects/beta-app", "/Users/alice", 46), "~/projects/beta-app");
    const longPath = "/Users/alice/Documents/company-org/monorepo-root/packages/workspace-picker";
    const compacted = compactWorkspacePath(longPath, "/Users/alice", 36);
    assert.ok(compacted.startsWith("~/"));
    assert.ok(compacted.includes("…"));
    assert.ok(compacted.endsWith("workspace-picker"));
    assert.ok(compacted.length <= 36);
  });

  it("persists and deduplicates recent workspace IDs safely", () => {
    const store = memoryStorage();
    assert.deepEqual(readRecentWorkspaceIds(store), []);
    assert.deepEqual(recordRecentWorkspace("ws-a", store), ["ws-a"]);
    assert.deepEqual(recordRecentWorkspace("ws-b", store), ["ws-b", "ws-a"]);
    assert.deepEqual(recordRecentWorkspace("ws-a", store), ["ws-a", "ws-b"]);
    assert.deepEqual(readRecentWorkspaceIds(store), ["ws-a", "ws-b"]);

    const corrupt = memoryStorage({ [RECENT_WORKSPACES_STORAGE_KEY]: "{not-json" });
    assert.deepEqual(readRecentWorkspaceIds(corrupt), []);
  });

  it("W6-11 & W6-14: exits quick-create only on valid pick and blocks direct selection or silent unarchive of archived workspaces", () => {
    const active: WorkspaceOption = { id: "ws-b", name: "Beta", rootPath: "/work/b" };
    const disabled: WorkspaceOption = { id: "ws-bad", name: "Bad", rootPath: "/work/bad", disabled: true };
    const archived: WorkspaceOption = { id: "ws-arch", name: "Old", rootPath: "/work/old", archived: true };

    // W6-11: valid existing pick (or explicit clear) exits quick-create; disabled/undefined does not
    assert.equal(shouldExitQuickCreateOnWorkspacePick(active, false), true);
    assert.equal(shouldExitQuickCreateOnWorkspacePick(null, false), true);
    assert.equal(shouldExitQuickCreateOnWorkspacePick(disabled, false), false);
    assert.equal(shouldExitQuickCreateOnWorkspacePick(undefined, false), false);

    // W6-14: when disallowArchivedSelection=true, archived items cannot be directly picked or silently unarchived
    assert.equal(isWorkspaceOptionDisabled(archived, false), false);
    assert.equal(isWorkspaceOptionDisabled(archived, true), true);
    assert.equal(shouldExitQuickCreateOnWorkspacePick(archived, true), false);
    assert.equal(requiresExplicitUnarchiveConfirmation(archived, true), true);
    assert.equal(requiresExplicitUnarchiveConfirmation(active, true), false);

    // W6-14 race: late unarchive completion only applies when no newer pick / quick-create superseded it
    assert.equal(shouldApplyUnarchiveSelection(3, 3), true);
    assert.equal(shouldApplyUnarchiveSelection(3, 4), false);
  });
});
