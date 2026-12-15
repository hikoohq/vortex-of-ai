import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("plugin quota UI requires a quota stylesheet import", async t => {
  const root = await mkdtemp(join(tmpdir(), "quota-style-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["src", "ui/src/detail", "node_modules"]) await mkdir(join(root, dir), { recursive: true });
  const typescript = createRequire(import.meta.url).resolve("typescript/package.json");
  await symlink(dirname(typescript), join(root, "node_modules/typescript"), "junction");
  await writeFile(join(root, "package.json"), "{}");
  const script = fileURLToPath(new URL("../scripts/check-boundaries.mjs", import.meta.url));
  const verify = () => spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
  const css = join(root, "ui/src/styles.css"), source = join(root, "ui/src/detail/Detail.tsx");
  const styles = "@hikoo-core/ai-weaver-ui/styles/";
  const pass = () => { const result = verify(); assert.equal(result.status, 0, result.stderr); };
  const fail = () => {
    const result = verify();
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /\[QUOTA STYLE\]/);
  };

  await writeFile(source, "// IdentityWorkbench\nexport const caption = 'QuotaMetricGrid';");
  pass();
  await writeFile(source, 'import { QuotaInlineBadge as Badge } from "@hikoo-core/ai-weaver-ui/react";\nexport const card = <Badge />;');
  fail();
  await writeFile(css, `/* @import "${styles}quota-components.css"; */`);
  fail();
  await writeFile(css, `@import url('${styles}all.css');`);
  pass();
  await rm(source);
  await writeFile(css, `@import "${styles}identity-workbench.css";`);
  fail();
  await writeFile(css, `@import "${styles}identity-workbench.css";\n@import "${styles}quota-components.css";`);
  pass();
});
