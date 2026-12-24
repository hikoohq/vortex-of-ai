import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test, type TestContext } from "node:test";
import { DETAIL_CODES, failedPrecondition } from "@hikoo-core/ai-law-contracts";
import {
  allocatePlannedWorkspaceRootPath, allocateWorkspaceRootPath, createWorkspaceInDefaultDir, planWorkspaceRootPath,
  defaultWorkspacesDirPath, readDefaultWorkspacesDir, readExternalMcpEnabled, validateDefaultWorkspacesDir, validateDefaultWorkspacesDirSetting,
} from "./default-workspaces-dir.js";
import { createWorkspace } from "./files.js";

async function fixture(t: TestContext) {
  const userHome = await realpath(await mkdtemp(join(tmpdir(), "hikoo-workspace-dir-")));
  t.after(() => rm(userHome, { recursive: true, force: true }));
  const home = join(userHome, ".hikoo");
  return { userHome, home, base: join(userHome, "hikoo-workspaces") };
}

test("external MCP reads the saved boolean on each call and fails closed on old or damaged preferences", async t => {
  const { home } = await fixture(t);
  const dir = join(home, "desktop"), file = join(dir, "ui-preferences.json");
  assert.equal(await readExternalMcpEnabled(home), false);
  await mkdir(dir, { recursive: true });
  for (const [body, enabled] of [
    ['{"locale":"en","theme":"night"}', false],
    ['{"externalMcpEnabled":"true"}', false],
    ['{"externalMcpEnabled":1}', false],
    ['{"externalMcpEnabled":true}', true],
    ['{"externalMcpEnabled":', false],
    ['{"externalMcpEnabled":true}', true],
    ['{"externalMcpEnabled":false}', false],
  ] as const) {
    await writeFile(file, body);
    assert.equal(await readExternalMcpEnabled(home), enabled, body);
  }
  await rm(file);
  await mkdir(file);
  assert.equal(await readExternalMcpEnabled(home), false);
});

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
    await assert.rejects(validateDefaultWorkspacesDir(path, home, userHome), {
      code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason },
    });
  }
  assert.equal(await validateDefaultWorkspacesDir("~/hikoo-workspaces", home, userHome), base);
  await assert.rejects(stat(base), { code: "ENOENT" });
});

test("default workspace directory requires the nearest existing directory to be writable", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { userHome, home } = await fixture(t);
  const base = join(userHome, "custom-workspaces");
  const writable = join(base, "writable");
  await mkdir(writable, { recursive: true });
  await chmod(base, 0o500);
  try {
    const error = { code: "INVALID_ARGUMENT", details: {
      code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason: "parent_not_writable",
    } };
    await assert.rejects(validateDefaultWorkspacesDirSetting(base, home, userHome), error);
    await assert.rejects(validateDefaultWorkspacesDir(join(base, "missing", "nested"), home, userHome), error);
    const virtualHome = join(writable, "account");
    assert.equal(await validateDefaultWorkspacesDir("~/hikoo-workspaces", join(virtualHome, ".hikoo"), virtualHome),
      join(virtualHome, "hikoo-workspaces"));
  } finally {
    await chmod(base, 0o700);
  }
});

test("workspace directory settings can restore the system default from a read-only home", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { userHome, home } = await fixture(t);
  const systemDefault = defaultWorkspacesDirPath(userHome);
  await chmod(userHome, 0o555);
  try {
    assert.equal(await validateDefaultWorkspacesDirSetting(systemDefault, home, userHome), undefined);
    await assert.rejects(validateDefaultWorkspacesDirSetting(join(userHome, "custom"), home, userHome), {
      code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason: "parent_not_writable" },
    });
    await assert.rejects(stat(systemDefault), { code: "ENOENT" });
  } finally {
    await chmod(userHome, 0o700);
  }
});

test("workspace directory preferences normalize the implicit default through a home-directory alias", async t => {
  const { userHome } = await fixture(t);
  const account = join(userHome, "account"), alias = join(userHome, "alias");
  const home = join(account, ".hikoo"), base = join(account, "hikoo-workspaces");
  await mkdir(home, { recursive: true });
  await symlink(account, alias, "junction");

  assert.equal(await validateDefaultWorkspacesDirSetting("", home, alias), undefined);
  assert.equal(await validateDefaultWorkspacesDirSetting(" ~/hikoo-workspaces/ ", home, alias), undefined);
  assert.equal(await validateDefaultWorkspacesDirSetting(base, home, alias), undefined);
  assert.equal(await validateDefaultWorkspacesDirSetting(join(alias, "custom"), home, alias), join(account, "custom"));
  await assert.rejects(stat(base), { code: "ENOENT" });

  const protectedError = {
    code: "INVALID_ARGUMENT", details: { code: DETAIL_CODES.DEFAULT_WORKSPACES_DIR_INVALID, reason: "protected_path" },
  };
  await assert.rejects(validateDefaultWorkspacesDirSetting("~/.hikoo", home, alias), protectedError);
  await symlink(home, base, "junction");
  await assert.rejects(validateDefaultWorkspacesDirSetting("~/hikoo-workspaces", home, alias), protectedError);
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

test("workspace preparation preserves its original error when rollback cannot remove a copy", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { home, base } = await fixture(t);
  const locked = join(base, "project", "locked");
  const copied = join(locked, "copied.txt");
  const failure = failedPrecondition("Cannot copy a named pipe.", { code: "COW_COPY_SPECIAL_FILE", relativePath: "pipe" });
  try {
    await assert.rejects(createWorkspaceInDefaultDir(home, { id: "project", name: "Project", repos: [], storageParentDir: base }, {
      async prepare(rootPath) {
        const partial = join(rootPath, "locked");
        await mkdir(partial);
        await writeFile(join(partial, "copied.txt"), "partial copy");
        await chmod(partial, 0o500);
        throw failure;
      },
    }), error => error === failure);
    assert.equal(await readFile(copied, "utf8"), "partial copy");
  } finally {
    await chmod(locked, 0o700).catch(() => undefined);
  }
});
