import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
