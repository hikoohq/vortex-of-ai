import * as assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rename, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runProcess } from "@hikoo-core/ai-tide-core";
import { hashFileSha256, inspectBinaryTrust, parseMacCodesignDetails } from "../harness-signature.js";

test("codesign details identify Apple distribution signatures and reject incomplete or untrusted identities", () => {
  const identity = "Identifier=com.example.cli\nTeamIdentifier=EXAMPLE123";
  const signature = { platform: "darwin", scheme: "apple-codesign", teamIdentifier: "EXAMPLE123", identifier: "com.example.cli" };
  const authority = "Authority=Developer ID Application: Example Corp (EXAMPLE123)\nAuthority=Developer ID Certification Authority";
  assert.deepEqual(parseMacCodesignDetails(`${identity}\n${authority}`), { status: "verified", signature });
  assert.deepEqual(parseMacCodesignDetails(`${identity}\nAuthority=Apple Distribution: Example Corp (EXAMPLE123)`), { status: "verified", signature });
  for (const [output, reason] of [
    [`${identity}\nSignature=adhoc`, "CODESIGN_ADHOC"],
    [`${identity.replace("EXAMPLE123", "not set")}\n${authority}`, "CODESIGN_IDENTITY_MISSING"],
    [`Identifier=\nTeamIdentifier=EXAMPLE123\n${authority}`, "CODESIGN_IDENTITY_MISSING"],
    [`${identity}\nAuthority=Local Self-Signed`, "CODESIGN_UNTRUSTED_CHAIN"],
  ]) assert.deepEqual(parseMacCodesignDetails(output), { status: "invalid", reason });
  assert.deepEqual(parseMacCodesignDetails("fixture: code object is not signed at all\n"), { status: "unsigned" });
});

test("binary trust hashes unsigned files and leaves directories unhashed", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-harness-signature-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "unsigned-cli"), bytes = Buffer.alloc(128 * 1024, 65);
  await writeFile(file, bytes, { mode: 0o755 });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(await hashFileSha256(file), sha256);
  assert.deepEqual(await inspectBinaryTrust(file), { sha256, signature: { status: "unsigned" } });
  assert.deepEqual(await inspectBinaryTrust(dir), { signature: { status: "unsigned" } });
});

function observeReads(t: TestContext, read: typeof createReadStream = createReadStream) {
  // Mock the writable CommonJS export and synchronize the ESM binding used by production.
  const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
  const stream = t.mock.method(fs, "createReadStream", read);
  syncBuiltinESMExports();
  t.after(() => { stream.mock.restore(); syncBuiltinESMExports(); });
  return stream.mock;
}

async function fastestWarmRead(path: string, expected: Awaited<ReturnType<typeof inspectBinaryTrust>>) {
  let fastest = Infinity;
  for (let attempt = 0; attempt < 5; attempt++) {
    const started = performance.now();
    const trust = await inspectBinaryTrust(path);
    fastest = Math.min(fastest, performance.now() - started);
    assert.deepEqual(trust, expected);
  }
  return fastest;
}

test("binary trust shares concurrent reads and rechecks file fingerprints", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-trust-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "engine"), other = join(dir, "other"), link = join(dir, "current");
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  await writeFile(file, "first");
  await symlink(file, link);
  const reads = observeReads(t);

  const first = await Promise.all(Array.from({ length: 8 }, () => inspectBinaryTrust(link)));
  assert.deepEqual(first.map(item => item.sha256), Array(8).fill(digest("first")));
  const warm = await fastestWarmRead(link, first[0]);
  assert.ok(warm < 5, `Warm trust lookup took ${warm.toFixed(2)} ms`);
  assert.equal(reads.callCount(), 1);

  await writeFile(file, "second");
  assert.equal((await inspectBinaryTrust(link)).sha256, digest("second"));
  const earlier = new Date(Date.now() - 3_600_000);
  await utimes(file, earlier, earlier);
  assert.equal((await inspectBinaryTrust(link)).sha256, digest("second"));
  assert.equal(reads.callCount(), 3);

  await writeFile(other, "third");
  await rename(other, file);
  assert.equal((await inspectBinaryTrust(link)).sha256, digest("third"));
  await writeFile(other, "fourth");
  await unlink(link);
  await symlink(other, link);
  assert.equal((await inspectBinaryTrust(link)).sha256, digest("fourth"));
  assert.equal(reads.callCount(), 5);
});

test("binary trust discards an inspection when the file changes during the read", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-trust-change-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "engine"), original = createReadStream;
  await writeFile(file, "original");
  let updated = false;
  const reads = observeReads(t, (...args: Parameters<typeof createReadStream>) => {
    const stream = original(...args);
    if (!updated) stream.once("end", () => {
      writeFileSync(file, "updated executable");
      updated = true;
    });
    return stream;
  });
  assert.deepEqual(await inspectBinaryTrust(file), {
    sha256: createHash("sha256").update("original").digest("hex"),
    signature: { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" },
  });
  assert.deepEqual(await inspectBinaryTrust(file), {
    sha256: createHash("sha256").update("updated executable").digest("hex"),
    signature: { status: "unsigned" },
  });
  assert.equal(reads.callCount(), 2);
});

test("binary trust retries a transient codesign launch failure without caching it", { skip: process.platform !== "darwin" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-trust-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "engine");
  await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prototype = ChildProcess.prototype as ChildProcess & { spawn(options: { file: string }): unknown };
  const spawn = prototype.spawn;
  let attempts = 0;
  t.mock.method(prototype, "spawn", function (this: ChildProcess, options: { file: string }) {
    if (options.file === "/usr/bin/codesign" && ++attempts === 1)
      throw Object.assign(new Error("codesign temporarily unavailable"), { code: "EAGAIN" });
    return spawn.call(this, options);
  });

  assert.deepEqual((await inspectBinaryTrust(file)).signature, { status: "invalid", reason: "CODESIGN_VERIFY_FAILED" });
  const recovered = await inspectBinaryTrust(file);
  assert.deepEqual(recovered.signature, { status: "unsigned" });
  assert.deepEqual(await inspectBinaryTrust(file), recovered);
  assert.equal(attempts, 2);
});

async function findSignedMacExecutable() {
  for (const directory of ["/Applications", join(homedir(), "Applications")]) {
    for (const name of await readdir(directory).catch(() => [])) {
      if (!name.endsWith(".app")) continue;
      const contents = join(directory, name, "Contents");
      const plist = await runProcess("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", join(contents, "Info.plist")]);
      const executable = plist.stdout.trim();
      if (plist.code !== 0 || !executable || basename(executable) !== executable) continue;
      const file = join(contents, "MacOS", executable);
      const details = await runProcess("/usr/bin/codesign", ["-dv", "--verbose=2", "--", file]);
      if (details.code !== 0 || !/^TeamIdentifier=\S+$/m.test(details.stderr) || !/^Authority=Developer ID Application:/m.test(details.stderr)) continue;
      const verify = await runProcess("/usr/bin/codesign", ["--verify", "--strict", "-R=anchor apple generic", "--", file], { timeoutMs: 5_000 });
      if (verify.code === 0) return file;
    }
  }
}

test("macOS verifies a real signed executable through a symlink and observes its retargeting", { skip: process.platform !== "darwin" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "hikoo-trust-macos-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signed = await findSignedMacExecutable();
  const link = join(dir, "current"), unsigned = join(dir, "unsigned");
  await writeFile(unsigned, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await symlink(signed ?? "/usr/bin/true", link);

  const cold = await inspectBinaryTrust(link);
  if (signed) assert.equal(cold.signature.status, "verified");
  else {
    t.diagnostic("No signed app with a TeamIdentifier was installed. Exercising a macOS-signed system binary.");
    assert.notEqual(cold.signature.status, "unsigned");
  }
  const warm = await fastestWarmRead(link, cold);
  t.diagnostic(`Warm real symlink lookup: ${warm.toFixed(3)} ms`);
  assert.ok(warm < 2, `Warm signed symlink lookup took ${warm.toFixed(2)} ms`);
  await unlink(link);
  await symlink(unsigned, link);
  const retargeted = await inspectBinaryTrust(link);
  assert.deepEqual(retargeted.signature, { status: "unsigned" });
  assert.notEqual(retargeted.sha256, cold.sha256);
});
