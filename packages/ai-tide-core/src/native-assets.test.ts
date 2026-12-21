import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
