import * as assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createWorkspace, globalKnowledgeDir, putSkill, readCatalog, readResource, writeResource } from "./files.js";
import { appendEvent, browserPath, countWorkspaceRelayThreads, harnessPath, inspectRelayCleanupGuard, memberPaths, readCursors, readEvents, readGroup,
  readSessionIndex, readWorkspaceFile, relayThreadPaths, repoKnowledgeDir, resolveWorkspaceArchived, subagentWorktreeMemberId, workspacePaths,
  validateGroup, validateWorkspaceFile, validateWorkspacePortRange, validateWorkspaceServices,
  worktreePath, writeCursors, writeGroup, writeSessionIndex, writeWorkspaceFile, type GroupEvent } from "./workspace.js";
import { resolveResourceUserTags, userTagKey } from "./user-tags.js";
import { inspectWorkspacePath, verifyWorkspacePath } from "./workspace-path.js";

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-scroll-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const message = (seq: number): GroupEvent => ({ seq, id: "message-" + seq, ts: "2026-11-26T12:00:00Z", type: "message",
  from: "user", text: "Message " + seq, mentions: [], rootUserMessageId: "message-" + seq });

test("workspace paths return the disk spelling of each segment and still reject symlinks", async t => {
  const root = await temporary(t);
  const docs = join(root, "Docs");
  await mkdir(docs);
  await writeFile(join(docs, "Notes.md"), "test");
  await symlink(docs, join(root, "Alias"), "junction");

  await assert.rejects(inspectWorkspacePath(root, "Alias/Notes.md"), { code: "FORBIDDEN" });
  await assert.rejects(inspectWorkspacePath(root, "Docs/../Alias"), { code: "INVALID_ARGUMENT" });
  const exact = await inspectWorkspacePath(root, "Docs/Notes.md");
  assert.equal(exact.relativePath, "Docs/Notes.md");

  const lowercaseDir = await lstat(join(root, "docs")).catch(error => {
    assert.equal(error.code, "ENOENT");
  });
  if (lowercaseDir === undefined) {
    await assert.rejects(inspectWorkspacePath(root, "docs/notes.md"), { code: "NOT_FOUND" });
    return;
  }
  const parent = await inspectWorkspacePath(root, "docs");
  assert.equal(parent.relativePath, "Docs");
  assert.equal(parent.path, docs);
  assert.deepEqual(await verifyWorkspacePath(root, "docs/notes.md", exact.identity), exact);
});

test("service healthTimeoutMs accepts bounded integer durations and older specs", () => {
  const service = { id: "web", name: "Web", command: ["node", "server.js"] };
  assert.deepEqual(validateWorkspaceServices([service]), [service]);
  const configured = { ...service, healthTimeoutMs: 3_600_000 };
  assert.deepEqual(validateWorkspaceServices([configured]), [configured]);
  for (const healthTimeoutMs of [0, -1, 1.5, 3_600_001, "300", null]) {
    assert.throws(() => validateWorkspaceServices([{ ...service, healthTimeoutMs }]), { code: "INVALID_ARGUMENT" });
  }
});

test("workspace create registers one root and rejects collisions with registered roots or Hikoo homes", async (t) => {
  const root = await temporary(t), home = join(root, "home"), workspace = join(root, "workspace");
  await mkdir(workspace);
  const register = (patch = {}) => createWorkspace(home, { name: "Project Alpha", rootPath: workspace, repos: [], ...patch });
  await assert.rejects(register({ rootPath: "relative" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(register({ rootPath: join(root, "missing") }), { code: "NOT_FOUND" });
  assert.deepEqual(await register(), { id: "project-alpha" });
  assert.equal((await readResource(home, "workspace", "project-alpha")).name, "Project Alpha");
  await assert.rejects(register(), { code: "ALREADY_EXISTS" });
  await assert.rejects(register({ id: "another", name: "Another" }), { code: "ALREADY_EXISTS" });
  assert.deepEqual(await readWorkspaceFile(workspace), { specVersion: "1", id: "project-alpha", name: "Project Alpha", repos: [], ownership: "in-place" });
  assert.equal((await readCatalog(home)).resources.some(r => r.kind === "workspace" && r.id === "another"), false);
  const importSkill = () => putSkill(home, "demo", { files: { "SKILL.md": "---\nname: Demo\ndescription: Demo\n---\n" } }, {});
  await importSkill();
  await assert.rejects(importSkill(), { code: "ALREADY_EXISTS" });

  const adopted = join(root, ".hikoo"), nested = join(workspace, ".hikoo", "nested-home");
  for (const path of [adopted, nested]) await mkdir(path, { recursive: true });
  await writeFile(join(adopted, "keep.txt"), "open data");
  for (const [dir, hikooHome] of [[root, adopted], [workspace, nested]]) {
    await assert.rejects(createWorkspace(hikooHome, { name: "Collision", rootPath: dir, repos: [] }), /holds the Hikoo home/);
  }
  assert.deepEqual(await readdir(join(adopted, "workspaces")), []);
  await assert.rejects(readFile(join(adopted, "workspace.json")), { code: "ENOENT" });
  assert.equal(await readFile(join(adopted, "keep.txt"), "utf8"), "open data");
});

test("workspace ownership accepts managed and in-place and preserves older manifests", () => {
  const legacy = { specVersion: "1", id: "project", name: "Project", repos: [] };
  assert.equal(validateWorkspaceFile(legacy).ownership, undefined);
  assert.equal(validateWorkspaceFile({ ...legacy, ownership: "managed" }).ownership, "managed");
  assert.equal(validateWorkspaceFile({ ...legacy, ownership: "in-place" }).ownership, "in-place");
  assert.throws(() => validateWorkspaceFile({ ...legacy, ownership: "unknown" }), { code: "INVALID_ARGUMENT" });
});

test("identity edits preserve unknown fields and reject invalid writes before replacement", async (t) => {
  const home = await temporary(t);
  await writeResource(home, "identity", "daily", { specVersion: "1", harness: "local", "x-demo": { value: 42 },
    tools: [{ kind: "skill", id: "hello", "x-owner": "team" }] });
  await writeResource(home, "identity", "daily", { name: "Daily", tools: [{ kind: "skill", id: "hello" }] });
  const identity = await readResource(home, "identity", "daily");
  assert.deepEqual(identity.document["x-demo"], { value: 42 });
  assert.deepEqual(identity.document.tools, [{ kind: "skill", id: "hello", "x-owner": "team" }]);
  await assert.rejects(writeResource(home, "identity", "daily", { harness: "../escape" }));
  assert.equal((await readResource(home, "identity", "daily")).name, "Daily");
  assert.deepEqual((await readCatalog(home)).errors, []);
});

test("legacy context windows fall back without losing the identity or blocking edits", async t => {
  const home = await temporary(t), dir = join(home, "identities");
  await mkdir(dir);
  await writeFile(join(dir, "daily.json"), JSON.stringify({ specVersion: "1", harness: "local", contextWindowTokens: 1 }));
  assert.equal((await readResource(home, "identity", "daily")).document.contextWindowTokens, undefined);
  await assert.rejects(writeResource(home, "identity", "daily", { contextWindowTokens: 1 }), { code: "INVALID_ARGUMENT" });
  await writeResource(home, "identity", "daily", { name: "Daily" });
  assert.equal((await readResource(home, "identity", "daily")).name, "Daily");
  await assert.rejects(writeResource(home, "identity", "daily", { contextWindowTokens: 100_000_001 }), { code: "INVALID_ARGUMENT" });
  await writeResource(home, "identity", "daily", { contextWindowTokens: 1_024 });
  assert.equal((await readResource(home, "identity", "daily")).document.contextWindowTokens, 1_024);
});

test("shared workspace layout persists project settings, group, session and cursor contracts", async (t) => {
  const root = await temporary(t);
  assert.equal(harnessPath(root, "lead", "codex"), join(root, ".hikoo", "harness", "lead", "codex"));
  assert.equal(worktreePath(root, "lead", "web"), join(root, "worktrees", "lead", "web"));
  assert.equal(browserPath(root, "daily", "chromium"), join(root, "browsers", "daily", "chromium"));
  assert.equal(workspacePaths(root).chronicle, join(root, ".hikoo", "chronicle"));
  assert.equal(repoKnowledgeDir(root, "web"), join(root, ".hikoo", "repo-knowledge", "web"));
  assert.equal(globalKnowledgeDir(root), join(root, "knowledge"));
  assert.throws(() => repoKnowledgeDir(root, "../escape"), { code: "INVALID_ARGUMENT" });
  assert.throws(() => memberPaths(root, "../escape"));
  assert.equal(await readGroup(root), undefined);
  assert.deepEqual(await readCursors(root), {});
  const workspace = { specVersion: "1", id: "site", name: "Site", repos: [] };
  for (const document of [workspace, { ...workspace, "x-demo": true }]) {
    await writeWorkspaceFile(root, document);
    assert.deepEqual(await readWorkspaceFile(root), document);
  }
  const clone = { path: "materials/note", clonedFrom: join(root, "source"), clonedAt: "2026-01-01T12:00:00Z" };
  await writeWorkspaceFile(root, { ...workspace, clonedPaths: [clone] });
  assert.deepEqual((await readWorkspaceFile(root))?.clonedPaths, [clone]);
  for (const clonedPaths of [[clone, clone], [{ ...clone, path: ".hikoo/data" }], [{ ...clone, path: "a/../data" }],
    [{ ...clone, clonedFrom: "relative" }], [{ ...clone, clonedAt: "yesterday" }]]) {
    await assert.rejects(writeWorkspaceFile(root, { ...workspace, clonedPaths }), { code: "INVALID_ARGUMENT" });
  }
  const group = { specVersion: "1", name: "Team", leadMemberId: "lead", rules: "", members: [{ id: "lead", name: "Lead", harness: "local", role: "Coordination" }] };
  for (const document of [group, { ...group, avatar: "avatar://team-01.png" }, { ...group, avatar: "https://example.invalid/team.webp" }]) {
    await writeGroup(root, document);
    assert.deepEqual(await readGroup(root), document);
  }
  for (const avatar of ["file:///a.png", "http://example.invalid/a.png", "javascript:alert(1)",
    "avatar://../escape.png", "avatar://a..b.png", "https://user@example.invalid/a.png", "", null]) {
    assert.throws(() => validateGroup({ ...group, avatar }), { code: "INVALID_ARGUMENT" });
  }
  const member = { ...group.members[0], overrideName: "Coordinator", overrideAvatar: "avatar://portrait.png", permissionMode: "inherit" as const };
  await writeGroup(root, { ...group, members: [member] });
  assert.deepEqual((await readGroup(root))?.members, [member]);
  const remote = { ...member, nodeId: "hk_host_" + "a".repeat(32) };
  await writeGroup(root, { ...group, members: [remote] });
  assert.deepEqual((await readGroup(root))?.members, [remote]);
  await assert.rejects(writeGroup(root, { ...group, members: [{ ...member, nodeId: "local" }] }), { code: "INVALID_ARGUMENT" });
  for (const invalid of [{ overrideName: "a\nb" }, { overrideAvatar: "file:///portrait.png" }])
    await assert.rejects(writeGroup(root, { ...group, members: [{ ...member, ...invalid }] }), { code: "INVALID_ARGUMENT" });
  for (const permissionMode of ["unknown", null])
    assert.throws(() => validateGroup({ ...group, members: [{ ...member, permissionMode }] }), { code: "INVALID_ARGUMENT" });
  const index = { specVersion: "1", current: "r1", records: [{ id: "r1", harness: "local", harnessId: "local", targetId: "codex",
    harnessDir: harnessPath(root, "lead", "codex"), nativeSessionId: "native-1", createdAt: "2026-11-26T12:00:00Z" }] };
  await writeSessionIndex(root, "lead", index);
  assert.deepEqual(await readSessionIndex(root, "lead"), index);
  const windowsDir = "C:\\Work Space\\Worker\\Harness";
  const windowsIndex = { ...index, records: index.records.map(row => ({ ...row, nodeId: remote.nodeId, harnessDir: windowsDir })) };
  await writeSessionIndex(root, "lead", windowsIndex);
  assert.deepEqual(await readSessionIndex(root, "lead"), windowsIndex);
  await assert.rejects(writeSessionIndex(root, "lead", {
    ...windowsIndex, records: [{ ...windowsIndex.records[0], harnessDir: "C:relative" }],
  }), { code: "INVALID_ARGUMENT" });
  if (process.platform !== "win32") await assert.rejects(writeSessionIndex(root, "lead", {
    ...windowsIndex, records: [{ ...windowsIndex.records[0], nodeId: undefined }],
  }), { code: "INVALID_ARGUMENT" });
  await writeCursors(root, { lead: 3 });
  await assert.rejects(writeCursors(root, { lead: -1 }));
  assert.deepEqual(await readCursors(root), { lead: 3 });
  const relay = relayThreadPaths(root, "review"), worktreeMemberId = subagentWorktreeMemberId("draft");
  assert.equal(await countWorkspaceRelayThreads(root), 0);
  const tree = worktreePath(root, worktreeMemberId, "web"), done = { id: "draft", status: "completed", worktreeMemberId, repoId: "web" };
  await Promise.all([mkdir(relay.dir, { recursive: true }), mkdir(tree, { recursive: true })]);
  await symlink(relay.dir, join(workspacePaths(root).relayThreads, "alias"), "dir");
  assert.equal(await countWorkspaceRelayThreads(root), 1);
  await Promise.all([writeFile(relay.meta, JSON.stringify({ status: "idle", activeTurnId: "turn" })),
    writeFile(relay.subagents, JSON.stringify({ specVersion: "1", items: [{ id: "run", status: "running" }, done] }))]);
  const guard = await inspectRelayCleanupGuard(root);
  assert.deepEqual([guard.blocked, guard.activeThreads[0].activeTurnId, guard.activeSubagents.map(run => run.status)], [true, "turn", ["running", "completed"]]);
  await Promise.all([rm(relay.meta), rm(tree, { recursive: true }), writeFile(relay.subagents, JSON.stringify([done]))]);
  assert.deepEqual(await inspectRelayCleanupGuard(root), { blocked: false, activeThreads: [], activeSubagents: [] });
  await Promise.all([mkdir(tree), writeFile(relay.subagents, JSON.stringify([{ ...done, repoId: undefined }]))]);
  assert.equal((await inspectRelayCleanupGuard(root)).blocked, true);
  await rm(tree, { recursive: true });
  assert.equal((await inspectRelayCleanupGuard(root)).blocked, false);

  const historian = { enabled: true, identityId: "daily", overrideName: "Archivist", overrideAvatar: "avatar://portrait.png",
    promptOnClose: true, autoIntervalMinutes: 10080, repoDocsRelPath: "docs/history" };
  const configured = { ...workspace, description: "", cowPolicy: "copy" as const,
    defaultClonePaths: ["node_modules"], exportExcludes: ["out/**"], historian };
  await writeWorkspaceFile(root, configured);
  assert.deepEqual(await readWorkspaceFile(root), configured);
  for (const invalid of [
    { description: 1 }, { cowPolicy: "off" }, { defaultClonePaths: "node_modules" },
    { defaultClonePaths: [" "] }, { exportExcludes: [null] },
    { defaultClonePaths: Array(33).fill("cache") }, { exportExcludes: Array(65).fill("out/**") },
  ]) {
    await assert.rejects(writeWorkspaceFile(root, { ...configured, ...invalid } as typeof configured),
      { code: "INVALID_ARGUMENT" });
  }
  for (const invalid of [{ identityId: "../other" }, { autoIntervalMinutes: 10081 }, { autoIntervalMinutes: 0.5 },
    { harnessId: "local" }, { identityId: undefined, harnessId: "../other" },
    { repoDocsRelPath: "docs/../other" }, { repoDocsRelPath: "docs\\other" }, { repoDocsRelPath: "C:other" }])
    await assert.rejects(writeWorkspaceFile(root, { ...configured, historian: { ...historian, ...invalid } }),
      { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await readWorkspaceFile(root), configured);
  await writeWorkspaceFile(root, { ...configured, archived: true });
  assert.equal((await readWorkspaceFile(root))?.archived, true);
  await writeWorkspaceFile(root, { ...configured, archived: false });
  assert.equal((await readWorkspaceFile(root))?.archived, false);
  await assert.rejects(writeWorkspaceFile(root, { ...configured, archived: "yes" } as unknown as typeof configured),
    { code: "INVALID_ARGUMENT" });
  assert.equal(resolveWorkspaceArchived({ archived: true }, "active", false), true);
  assert.equal(resolveWorkspaceArchived({ archived: false }, "completed", true), false);
  assert.equal(resolveWorkspaceArchived({}, "completed", false), true);
  assert.equal(resolveWorkspaceArchived({}, "active", true), true);
  assert.equal(resolveWorkspaceArchived({}, "active", false), false);
  assert.equal(userTagKey("workspace", "site"), "workspace:site");
  assert.deepEqual(resolveResourceUserTags({ specVersion: "1", items: { "workspace:site": ["主力", "前端"] } }, "workspace", "site"), ["主力", "前端"]);
  await writeWorkspaceFile(root, { ...configured, historian: { ...historian, identityId: undefined, harnessId: "local" } });
  assert.equal((await readWorkspaceFile(root))?.historian?.harnessId, "local");
});

test("workspace service config round trips extensions and remains optional", async (t) => {
  const root = await temporary(t);
  const legacy = { specVersion: "1", id: "site", name: "Site", repos: [], "x-layout": { page: "web" } };
  const portRange = { start: 1024, end: 65535, "x-team": "website" };
  const services = [
    { id: "web", name: "Web", command: ["node", "web.js", ""], cwd: "apps/web",
      env: { APP_MODE: "dev" }, port: { preferred: 65535, envVar: "WEB_PORT", protocol: "https" as const, "x-port": true },
      urlTemplate: "https://localhost:{port}", healthPath: "/health", autoStart: true, "x-service": [42] },
    { id: "worker", name: "Worker", command: "node worker.js", cwd: "" },
  ];
  const configured = { ...legacy, portRange, services };
  for (const document of [legacy, configured]) {
    await writeWorkspaceFile(root, document);
    assert.deepEqual(await readWorkspaceFile(root), document);
  }
  assert.notEqual(validateWorkspaceFile(configured), configured);
  assert.notEqual(validateWorkspacePortRange(portRange), portRange);
  assert.notEqual(validateWorkspaceServices(services)[0], services[0]);
});

test("workspace service config rejects invalid ranges, duplicate IDs and unsafe fields", () => {
  const valid = { id: "web", name: "Web", command: ["node", "web.js"] };
  for (const invalid of [[], null, { start: 1023, end: 4100 }, { start: 4100, end: 65536 },
    { start: 4100.5, end: 4200 }, { start: 4200, end: 4100 }])
    assert.throws(() => validateWorkspacePortRange(invalid), { code: "INVALID_ARGUMENT" });
  for (const invalid of [null, {}, [valid, valid], Array.from({ length: 33 }, (_, i) => ({ ...valid, id: `web-${i}` }))])
    assert.throws(() => validateWorkspaceServices(invalid), { code: "INVALID_ARGUMENT" });
  for (const invalid of [
    { id: "con" }, { id: "../web" }, { name: " " }, { name: "Web\nServer" }, { name: "x".repeat(81) },
    { command: " " }, { command: "x".repeat(2049) }, { command: "node\x00" }, { command: [] },
    { command: ["node\t"] }, { command: ["node", "x\x00"] }, { command: ["node", 1] }, { command: Array(65).fill("node") },
    { cwd: "../web" }, { cwd: "/web" }, { cwd: "C:\\web" }, { cwd: "app\x01" },
    { env: [] }, { env: new Date() }, { env: { "BAD-KEY": "value" } }, { env: { APP_MODE: 1 } },
    { env: { APP_MODE: "x\x00" } }, { env: { APP_MODE: "x".repeat(4097) } },
    { env: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`ENV_${i}`, "value"])) },
    { port: null }, { port: { preferred: 80 } }, { port: { protocol: "udp" } }, { port: { envVar: "1PORT" } },
    { urlTemplate: "file:///tmp/web" }, { urlTemplate: "http://host\t" }, { urlTemplate: "http://" + "x".repeat(512) },
    { healthPath: "health" }, { healthPath: "/health check" }, { healthPath: "/\x7f" }, { healthPath: "/" + "x".repeat(256) },
    { autoStart: "true" },
  ]) assert.throws(() => validateWorkspaceServices([{ ...valid, ...invalid }]), { code: "INVALID_ARGUMENT" });
  for (const key of ["hikoo_workspace_id", "Hikoo_Service_Id", "hikoo_member_key", "Hikoo_Daemon_Token",
    "electron_run_as_node", "ld_preload", "ld_library_path", "dyld_insert_libraries", "dyld_library_path", "Node_Options"]) {
    assert.throws(() => validateWorkspaceServices([{ ...valid, env: { [key]: "value" } }]), { code: "INVALID_ARGUMENT" });
    assert.throws(() => validateWorkspaceServices([{ ...valid, port: { envVar: key } }]), { code: "INVALID_ARGUMENT" });
  }
});

test("event logs handle incomplete tails and reject invalid rows and symlinks", async (t) => {
  const root = await temporary(t), file = workspacePaths(root).events;
  assert.deepEqual(await readEvents(file), []);
  await appendEvent(file, message(1));
  await appendEvent(file, message(2));
  assert.deepEqual(await readEvents(file, 1), [message(2)]);
  await assert.rejects(appendEvent(file, { ...message(3), seq: 0 }), { code: "INVALID_ARGUMENT" });
  // Windows lacks O_NOFOLLOW for opening the event log.
  if (process.platform !== "win32") {
    const link = join(root, "events-link");
    await symlink(file, link);
    await assert.rejects(readEvents(link));
    await assert.rejects(appendEvent(link, message(3)));
  }
  await appendFile(file, '{"seq":3,"id":');
  assert.deepEqual(await readEvents(file), [message(1), message(2)]);
  await appendFile(file, '\nnot-json\n');
  await assert.rejects(readEvents(file), { code: "INVALID_ARGUMENT" });
});
