import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { probeCliVersion } from "./adapter.js";

test("CLI probes retry timeouts, cache recognized and unrecognized output, and refresh after replacement", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-cli-probe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "fixture cli");
  await writeFile(bin, `#!/bin/sh
printf '.' >> "$0.runs"
if [ "$(cat "$0.runs")" = "." ]; then sleep 1; fi
printf 'Fixture CLI 1.2.3\n'
`, { mode: 0o700 });
  const parse = (output: string) => /^Fixture CLI (\d+\.\d+\.\d+)$/.exec(output)?.[1];
  assert.deepEqual(await probeCliVersion(bin, parse, { timeoutMs: 200 }), { available: true, version: null });
  const firstAttempts = await readFile(bin + ".runs", "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await probeCliVersion(bin, parse), { available: true, version: "1.2.3" });
  }
  assert.equal(await readFile(bin + ".runs", "utf8"), firstAttempts + ".");
  await writeFile(bin, "#!/bin/sh\nprintf '.' >> \"$0.runs\"\nprintf 'other executable 1.2.3\\n'\n");
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await probeCliVersion(bin, parse), { available: false, version: null, reason: "VERSION_NOT_RECOGNIZED" });
  }
  assert.equal(await readFile(bin + ".runs", "utf8"), firstAttempts + "..");
});

test("CLI probes coalesce concurrent failures and retry nonzero exits and truncated output", {
  skip: process.platform === "win32", timeout: 8_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-cli-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parse = (output: string) => /^Fixture CLI (\d+\.\d+\.\d+)$/.exec(output)?.[1];
  for (const [name, firstAttempt] of [["nonzero", "printf 'Fixture CLI 1.2.3\\n'; exit 1"],
    ["truncated", "printf '%17000s' 'x'; exit 0"]]) {
    const bin = join(root, name);
    await writeFile(bin, `#!/bin/sh
printf '.' >> "$0.runs"
if [ "$(cat "$0.runs")" = "." ]; then
  sleep 0.1
  ${firstAttempt}
fi
printf 'Fixture CLI 1.2.3\\n'
`, { mode: 0o700 });
    const rejected = { available: false, version: null, reason: "VERSION_NOT_RECOGNIZED" };
    assert.deepEqual(await Promise.all([probeCliVersion(bin, parse), probeCliVersion(bin, parse)]), [rejected, rejected], name);
    assert.equal(await readFile(bin + ".runs", "utf8"), ".", name);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await probeCliVersion(bin, parse), { available: true, version: "1.2.3" }, name);
    }
    assert.equal(await readFile(bin + ".runs", "utf8"), "..", name);
  }
});
