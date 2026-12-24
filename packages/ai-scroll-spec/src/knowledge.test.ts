import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createKnowledgeBase, formatKnowledgeMarkdown, readKnowledgeEntry, resolveKnowledgeFolder, scanKnowledge, writeKnowledgeEntry,
} from "./knowledge.js";
import {
  patchGlobalHistorianConfig, readGlobalHistorianConfig, readGlobalHistorianConfigWithDiagnostic,
  resolveEffectiveHistorianConfig, writeGlobalHistorianConfig,
} from "./historian.js";

test("knowledge tiers preserve Markdown and reject traversal and symbolic links", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-knowledge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const global = resolveKnowledgeFolder(root, { tier: "global" });
  const workspace = resolveKnowledgeFolder(root, { tier: "workspace", workspaceRoot: root, workspaceId: "work" });
  const repo = resolveKnowledgeFolder(root, { tier: "repo", workspaceRoot: root, repoId: "project" });
  assert.equal(repo.directory, join(root, ".hikoo", "repo-knowledge", "project"));
  const frontmatter = { source: "manual", createdAt: "2026-01-02T00:00:00.000Z", tags: ["复盘"] } as const;
  await writeKnowledgeEntry(global, "guide.md", formatKnowledgeMarkdown("# Guide\n\nOld", { ...frontmatter, tags: [...frontmatter.tags] }));
  await Promise.all(["Next", "Last"].map((text) => writeKnowledgeEntry(global, "guide.md", text, "append")));
  const saved = await readKnowledgeEntry(global, "guide.md");
  assert.deepEqual(saved.frontmatter, frontmatter);
  assert.match(saved.content, /Old\n\n(?:Next\n\nLast|Last\n\nNext)$/);
  await writeKnowledgeEntry(workspace, "legacy.md", "# Legacy\n\nOriginal");
  assert.equal((await scanKnowledge(workspace))[0].excerpt, "Original");
  await assert.rejects(writeKnowledgeEntry(global, "../outside.md", "forbidden"), { code: "INVALID_ARGUMENT" });
  await mkdir(repo.directory, { recursive: true });
  try { await symlink(join(global.directory, "guide.md"), join(repo.directory, "linked.md"), "file"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return; throw error; }
  await assert.rejects(readKnowledgeEntry(repo, "linked.md"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(writeKnowledgeEntry(repo, "linked.md", "forbidden", "overwrite"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(writeKnowledgeEntry(global, "guide.md", "dup", "create"), { code: "ALREADY_EXISTS" });
});

test("global historian config, inheritance resolution, and multi-workspace KnowledgeBase", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-hist-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), wsA = join(root, "ws-a"), wsB = join(root, "ws-b"), repoA = join(root, "repo-a");
  await Promise.all([wsA, wsB, repoA].map((d) => mkdir(d, { recursive: true })));
  const def = await readGlobalHistorianConfig(home);
  assert.deepEqual(def, { specVersion: "1", enabled: false, promptOnClose: true, autoIntervalMinutes: 0 });
  assert.equal("repoDocsRelPath" in def, false);
  assert.equal(resolveEffectiveHistorianConfig(def, undefined).mode, "inherit");
  assert.equal(resolveEffectiveHistorianConfig(def, {}).mode, "inherit");
  const saved = await writeGlobalHistorianConfig(home, { ...def, enabled: true, harnessId: "codex", repoDocsRelPath: "" });
  assert.equal("repoDocsRelPath" in saved, false);
  // Windows stat does not report POSIX owner-only permissions.
  if (process.platform !== "win32") assert.equal((await stat(join(home, "historian.json"))).mode & 0o777, 0o600);
  const patched = await patchGlobalHistorianConfig(home, { identityId: "hist-1", defaultInstruction: "Focus on pitfalls" });
  assert.equal(patched.identityId, "hist-1");
  assert.equal(patched.harnessId, undefined);
  assert.equal(patched.enabled, true);
  await Promise.all([
    patchGlobalHistorianConfig(home, { identityId: "writer" }),
    patchGlobalHistorianConfig(home, { autoIntervalMinutes: 45 }),
  ]);
  const merged = await readGlobalHistorianConfig(home);
  assert.deepEqual([merged.identityId, merged.autoIntervalMinutes], ["writer", 45]);
  assert.equal(resolveEffectiveHistorianConfig(patched, { enabled: false }).mode, "disabled");
  const ov = resolveEffectiveHistorianConfig(patched, { harnessId: "claude" });
  assert.deepEqual([ov.mode, ov.config.harnessId, ov.config.identityId], ["override", "claude", undefined]);
  const badHome = join(root, "corrupt");
  await mkdir(badHome, { recursive: true });
  await writeFile(join(badHome, "historian.json"), "{broken", "utf8");
  const fallback = await readGlobalHistorianConfigWithDiagnostic(badHome);
  assert.deepEqual([fallback.config.enabled, fallback.diagnostic?.reason, await readFile(join(badHome, "historian.json"), "utf8")], [false, "invalid_json", "{broken"]);
  const kb = createKnowledgeBase(home);
  const targets = [
    { workspaceId: "ws-a", workspaceRoot: wsA, repos: [{ id: "app", path: repoA }] },
    { workspaceId: "ws-b", workspaceRoot: wsB, repoDocsRelPath: "docs/kb", repos: [{ id: "app", path: repoA }] },
    { workspaceId: "gone", workspaceRoot: join(root, "missing") },
  ];
  await kb.save({ tier: "global" }, "same.md", "# Global", "create", targets);
  await kb.save({ tier: "workspace", workspaceId: "ws-a" }, "same.md", "# A", "create", targets);
  await kb.save({ tier: "workspace", workspaceId: "ws-b" }, "same.md", "# B", "create", targets);
  await kb.save({ tier: "repo", workspaceId: "ws-a", repoId: "app" }, "arch.md", "# RepoDefault", "create", targets);
  await kb.save({ tier: "repo", workspaceId: "ws-b", repoId: "app" }, "arch.md", "# RepoExplicit", "create", targets);
  await assert.rejects(kb.save({ tier: "repo", workspaceId: "ws-a", repoId: "removed" }, "x.md", "# X", "create", targets), { code: "NOT_FOUND" });
  const listed = await kb.list(targets);
  assert.equal(listed.length, 5);
  assert.equal((await kb.read({ tier: "workspace", workspaceId: "ws-a" }, "same.md", targets)).content, "# A");
  assert.equal((await kb.read({ tier: "workspace", workspaceId: "ws-b" }, "same.md", targets)).content, "# B");
});
