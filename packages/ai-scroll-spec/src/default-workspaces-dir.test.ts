import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test, type TestContext } from "node:test";
import {
  allocatePlannedWorkspaceRootPath, allocateWorkspaceRootPath, planWorkspaceRootPath,
  readDefaultWorkspacesDir, validateDefaultWorkspacesDir,
} from "./default-workspaces-dir.js";
import { createWorkspace } from "./files.js";

async function fixture(t: TestContext) {
  const userHome = await realpath(await mkdtemp(join(tmpdir(), "hikoo-workspace-dir-")));
  t.after(() => rm(userHome, { recursive: true, force: true }));
  const home = join(userHome, ".hikoo");
  return { userHome, home, base: join(userHome, "hikoo-workspaces") };
}

test("default workspace directory rejects unsafe paths, including symlink targets and missing descendants", async t => {
  const { userHome, home, base } = await fixture(t);
  await mkdir(home);
  const alias = join(userHome, "alias");
  const broken = join(userHome, "broken");
  const file = join(userHome, "file");
  await Promise.all([symlink(home, alias, "dir"), symlink(join(userHome, "missing"), broken, "dir"), writeFile(file, "data")]);
  for (const [path, reason] of [
    ["relative", "relative_path"], [parse(userHome).root, "volume_root"], [userHome, "protected_path"],
    [join(alias, "nested"), "protected_path"], [join(broken, "nested"), "broken_symlink"],
    [join(file, "nested"), "not_directory"], [file, "not_directory"],
  ]) {
    await assert.rejects(validateDefaultWorkspacesDir(path, home, userHome), { code: "INVALID_ARGUMENT", details: { userFacing: true, reason } });
  }
  assert.equal(await validateDefaultWorkspacesDir("~/hikoo-workspaces", home, userHome), base);
  await assert.rejects(stat(base), { code: "ENOENT" });
});

test("automatic workspace planning is read-only and concurrent allocations skip existing and registered paths", async t => {
  const { userHome, home, base } = await fixture(t);
  const plan = () => planWorkspaceRootPath(base, "Project", home, userHome);
  const allocate = () => allocateWorkspaceRootPath(base, "Project", home, userHome);
  const first = join(base, "project"), second = join(base, "project-2");
  assert.equal(await readDefaultWorkspacesDir(home, userHome), base);
  assert.equal(await plan(), first);
  await assert.rejects(stat(base), { code: "ENOENT" });
  await mkdir(first, { recursive: true });
  await mkdir(join(second, "existing"), { recursive: true });
  await createWorkspace(home, { id: "existing", name: "Existing", rootPath: join(second, "existing"), repos: [] });
  await rm(second, { recursive: true });
  const third = join(base, "project-3"), fourth = join(base, "project-4");
  assert.equal(await plan(), third);
  assert.deepEqual((await Promise.all([allocate(), allocate()])).sort(), [third, fourth]);
  assert.equal((await stat(first)).isDirectory(), true);
});

test("approval can claim its published path only while the configured base and target are still available", async t => {
  const { userHome, home, base } = await fixture(t);
  const previous = await planWorkspaceRootPath(base, "Example", home, userHome);
  const custom = join(userHome, "custom");
  await mkdir(join(home, "desktop"), { recursive: true });
  await writeFile(join(home, "desktop", "ui-preferences.json"), JSON.stringify({ defaultWorkspacesDir: custom }));
  assert.equal(await readDefaultWorkspacesDir(home, userHome), custom);
  await assert.rejects(allocatePlannedWorkspaceRootPath(previous, home, userHome), { code: "FAILED_PRECONDITION" });
  await assert.rejects(stat(base), { code: "ENOENT" });
  const planned = await planWorkspaceRootPath(custom, "Example", home, userHome);
  assert.equal(await allocatePlannedWorkspaceRootPath(planned, home, userHome), planned);
  await assert.rejects(allocatePlannedWorkspaceRootPath(planned, home, userHome), { code: "FAILED_PRECONDITION" });
});
