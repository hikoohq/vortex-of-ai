import { strict as assert } from "node:assert";
import { promises as fs } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mountHarnessSkills, readNativeMcpFile } from "./native-assets.js";

test("empty native MCP files read as an empty configuration", async t => {
  const root = await mkdtemp(join(tmpdir(), "native-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "mcp_config.json");
  for (const raw of ["", "\n\t  ", "\uFEFF\n"]) {
    await writeFile(file, raw);
    assert.deepEqual(await readNativeMcpFile(file), { mcps: [] });
  }
  await writeFile(file, "{");
  assert.match((await readNativeMcpFile(file)).warning ?? "", /Invalid JSON/);
});

test("identical frozen skills share a mount until the last session releases it", async t => {
  const root = await mkdtemp(join(tmpdir(), "native-skill-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "skills"), name = "fixture";
  const sources = ["first", "second", "different"].map(part => join(root, part));
  await Promise.all(sources.map(async (dir, i) => {
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "# Fixture");
    await writeFile(join(dir, "support.txt"), i === 2 ? "Bad" : "Good");
  }));
  const [first, second] = await Promise.all(sources.slice(0, 2).map(dirPath => mountHarnessSkills(directory, [{ name, dirPath }])));
  await assert.rejects(mountHarnessSkills(directory, [{ name, dirPath: sources[2] }]), { code: "FAILED_PRECONDITION" });
  await first();
  await rm(sources[0], { recursive: true });
  assert.equal(await readFile(join(directory, name, "support.txt"), "utf8"), "Good");
  await second();
  await assert.rejects(readFile(join(directory, name, "SKILL.md")), { code: "ENOENT" });
});

test("W2-31 Windows uses junctions and falls back to a reference-counted frozen copy", async t => {
  const root = await mkdtemp(join(tmpdir(), "native skill 张三-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "Users", "Test User", "配置", ".qwen", "skills");
  const source = join(root, "frozen release"), target = join(directory, "fixture");
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "# Fixture");
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const symlink = fs.symlink;
  let denyJunction = false;
  const types: Array<string | undefined> = [];
  t.mock.method(fs, "symlink", async (link: string, path: string, type?: "dir" | "junction") => {
    types.push(type);
    if (type !== "junction" || denyJunction) throw Object.assign(new Error("Fixture filesystem denied link"), { code: "EPERM" });
    await symlink(originalPlatform.value === "win32" ? link : link + "/", path, originalPlatform.value === "win32" ? "junction" : "dir");
  });
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => {
    Object.defineProperty(process, "platform", originalPlatform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const skills = [{ name: "fixture", dirPath: source }];
  try {
    const release = await mountHarnessSkills(directory, skills);
    assert.equal((await lstat(target)).isSymbolicLink(), true);
    const staging = (await readdir(directory)).find(name => name.startsWith(".hikoo-mount-"))!;
    await assert.rejects(lstat(join(directory, staging, ".hikoo-copy.json")), { code: "ENOENT" });
    await release();
    assert.deepEqual(await readdir(directory), []);

    denyJunction = true;
    const [first, second] = await Promise.all([mountHarnessSkills(directory, skills), mountHarnessSkills(directory, skills)]);
    assert.deepEqual(types, ["junction", "junction"]);
    assert.equal((await lstat(target)).isSymbolicLink(), false);
    assert.deepEqual(await readdir(target), ["SKILL.md"]);
    const copy = (await readdir(directory)).find(name => name.startsWith(".hikoo-mount-"))!;
    assert.equal(await readFile(join(directory, copy, ".hikoo-copy.json"), "utf8"), JSON.stringify("fixture"));
    await first();
    assert.equal(await readFile(join(target, "SKILL.md"), "utf8"), "# Fixture");
    await second();
    assert.deepEqual(await readdir(directory), []);
    assert.equal(await readFile(join(source, "SKILL.md"), "utf8"), "# Fixture");
    await writeFile(target, "user-owned");
    await assert.rejects(mountHarnessSkills(directory, skills), { code: "FAILED_PRECONDITION" });
    assert.equal(await readFile(target, "utf8"), "user-owned");
  } finally {
    t.diagnostic("symlink modes " + JSON.stringify(types));
  }
});

test("W2-31 B4 a pre-existing native skill link to the same source stays user-owned", async t => {
  const root = await mkdtemp(join(tmpdir(), "Users Test User 技能配置-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "skills"), source = join(root, "frozen release"), target = join(directory, "fixture");
  await Promise.all([mkdir(source), mkdir(directory)]);
  await writeFile(join(source, "SKILL.md"), "# Fixture");
  await symlink(source, target, process.platform === "win32" ? "junction" : "dir");
  const original = await readlink(target);
  const release = await mountHarnessSkills(directory, [{ name: "fixture", dirPath: source }]);
  await release();
  assert.equal(await readlink(target), original);
  assert.deepEqual(await readdir(directory), ["fixture"]);
});

test("W2-31 orphan skill copies are reclaimed only when they match their registered snapshot", async t => {
  const root = await mkdtemp(join(tmpdir(), "native skill 张三-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "fixture", directory = join(root, "skills"), target = join(directory, name), source = join(root, "new skill");
  await mkdir(directory);
  const staging = await mkdtemp(join(directory, ".hikoo-mount-")), snapshot = join(staging, name);
  for (const dir of [target, snapshot, source]) await mkdir(dir);
  await writeFile(join(staging, ".hikoo-copy.json"), JSON.stringify(name));
  await writeFile(join(snapshot, "SKILL.md"), "old snapshot");
  await writeFile(join(source, "SKILL.md"), "new snapshot");
  await writeFile(join(target, "SKILL.md"), "user-owned");
  const skills = [{ name, dirPath: source }];
  await assert.rejects(mountHarnessSkills(directory, skills), { code: "FAILED_PRECONDITION" });
  assert.equal(await readFile(join(target, "SKILL.md"), "utf8"), "user-owned");
  await writeFile(join(target, "SKILL.md"), "old snapshot");
  const release = await mountHarnessSkills(directory, skills);
  assert.equal(await readFile(join(target, "SKILL.md"), "utf8"), "new snapshot");
  await release();
  assert.deepEqual(await readdir(directory), []);
});
