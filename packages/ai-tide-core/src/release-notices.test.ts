import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface Notice {
  name: string;
  version: string;
  license: string;
  text: string;
}

interface ReleaseNotices {
  packageNoticesForFiles(files: string[], ownRoot: string): Promise<Notice[]>;
  packageNoticesForTree(nodeModules: string): Promise<Notice[]>;
  formatNotices(title: string, packages: Notice[]): string;
}

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "release-notices.mjs");
const { packageNoticesForFiles, packageNoticesForTree, formatNotices } =
  await import(pathToFileURL(script).href) as ReleaseNotices;
const moduleMarker = '{"type":"module"}';

async function fixture(t: TestContext, files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "release-notices-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  return root;
}

test("bundled subpaths use the owning package's license and exclude the component itself", async (t) => {
  const zod = "node_modules/.pnpm/zod@4.6.7/node_modules/zod";
  const subpaths = ["classic", "core", "locales"].map((name) => `${zod}/v4/${name}`);
  const scopedPackage = "node_modules/@scope/pkg";
  const license = "MIT License\n\nCopyright (c) Fixture Authors";
  const files: Record<string, string> = {
    "package.json": '{"name":"fixture-app"}',
    "dist/package.json": moduleMarker,
    "dist/index.js": "",
    [`${zod}/package.json`]: '{"name":"zod","version":"4.6.7","license":"MIT"}',
    [`${zod}/LICENSE`]: license,
    [`${scopedPackage}/package.json`]: '{"name":"@scope/pkg","version":"1.0.0","license":"ISC"}',
    [`${scopedPackage}/dist/esm/package.json`]: moduleMarker,
    [`${scopedPackage}/dist/esm/index.js`]: "",
  };
  for (const dir of subpaths) {
    files[`${dir}/package.json`] = moduleMarker;
    files[`${dir}/index.js`] = "";
  }
  const root = await fixture(t, files);
  const inputs = [...subpaths.map((dir) => `${dir}/index.js`), `${scopedPackage}/dist/esm/index.js`, "dist/index.js"];
  const entries = await packageNoticesForFiles(inputs.map((file) => join(root, file)), root);
  const notices = formatNotices("Bundled software", entries);

  assert.deepEqual(entries.map(({ name }) => name), ["@scope/pkg", "zod"]);
  assert.match(notices, /^zod 4\.6\.7 \(MIT\)$/m);
  assert.ok(notices.includes(license));
  assert.doesNotMatch(notices, /UNDECLARED/);
  assert.ok(!notices.includes(root));
});

test("unnamed dependencies keep their own license and use directory names in notices", async (t) => {
  const nameless = "node_modules/nameless-pkg";
  const blank = "node_modules/blank-name";
  const root = await fixture(t, {
    "package.json": '{"name":"enclosing-repo"}',
    [`${nameless}/package.json`]: '{"version":"1.0.0","license":"MIT"}',
    [`${nameless}/index.js`]: "",
    [`${blank}/package.json`]: '{"name":"   ","license":"ISC"}',
    [`${blank}/sub/package.json`]: moduleMarker,
    [`${blank}/sub/index.js`]: "",
  });
  const inputs = [join(root, nameless, "index.js"), join(root, blank, "sub", "index.js")];
  const fromFiles = await packageNoticesForFiles(inputs, root);
  const fromTree = await packageNoticesForTree(join(root, "node_modules"));

  for (const entries of [fromFiles, fromTree]) {
    const packages = entries.map(({ name, version, license }) => ({ name, version, license }));
    assert.deepEqual(packages, [
      { name: "blank-name", version: "", license: "ISC" },
      { name: "nameless-pkg", version: "1.0.0", license: "MIT" },
    ]);
    assert.ok(!formatNotices("Bundled software", entries).includes(root));
  }
});

test("tree scan follows pnpm symlinks, virtual store entries, and package NOTICE files", async (t) => {
  const uiStore = "node_modules/.pnpm/ui@1.0.0/node_modules/@scope/ui";
  const depStore = "node_modules/.pnpm/dep@2.0.0/node_modules/dep";
  const root = await fixture(t, {
    [`${uiStore}/package.json`]: '{"name":"@scope/ui","version":"1.0.0","license":"Apache-2.0"}',
    [`${uiStore}/LICENSE`]: "Apache License 2.0",
    [`${uiStore}/NOTICE`]: "Third-party MIT notice for vendored code",
    [`${depStore}/package.json`]: '{"name":"dep","version":"2.0.0","license":"MIT"}',
    [`${depStore}/LICENSE`]: "MIT License",
  });
  await mkdir(join(root, "node_modules", "@scope"), { recursive: true });
  await symlink(join(root, uiStore), join(root, "node_modules", "@scope", "ui"), "dir");

  const entries = await packageNoticesForTree(join(root, "node_modules"));
  assert.deepEqual(entries.map(({ name, version, license }) => ({ name, version, license })), [
    { name: "@scope/ui", version: "1.0.0", license: "Apache-2.0" },
    { name: "dep", version: "2.0.0", license: "MIT" },
  ]);
  const text = formatNotices("Bundled software", entries);
  assert.ok(text.includes("Third-party MIT notice for vendored code"));
  assert.ok(text.includes("MIT License"));
});
