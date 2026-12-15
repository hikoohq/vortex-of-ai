import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..", "desktop");

test("desktop closed/idle and open/running app icons are present with valid binary headers", () => {
  const icns = readFileSync(join(desktopDir, "Hikoo.icns"));
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns");
  assert.ok(icns.length > 50_000, "Hikoo.icns should include full macOS iconset resolutions");

  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const name of ["Hikoo.png", "Hikoo-open.png"]) {
    const data = readFileSync(join(desktopDir, name));
    assert.deepEqual(data.subarray(0, 8), pngMagic, `${name} must be a valid PNG`);
    assert.ok(data.length > 10_000, `${name} must be non-empty high-res PNG`);
  }

  const icoMagic = Buffer.from([0x00, 0x00, 0x01, 0x00]);
  for (const name of ["Hikoo.ico", "Hikoo-open.ico"]) {
    const data = readFileSync(join(desktopDir, name));
    assert.deepEqual(data.subarray(0, 4), icoMagic, `${name} must be a valid ICO`);
    assert.ok(data.readUInt16LE(4) >= 5, `${name} must embed multiple taskbar resolutions`);
  }

  // Idle (closed book) and running (open book) assets must be distinct binaries.
  assert.notDeepEqual(
    readFileSync(join(desktopDir, "Hikoo.png")),
    readFileSync(join(desktopDir, "Hikoo-open.png")),
  );
  assert.notDeepEqual(
    readFileSync(join(desktopDir, "Hikoo.ico")),
    readFileSync(join(desktopDir, "Hikoo-open.ico")),
  );
});

test("desktop main entry switches to open-book icon on launch across macOS, Windows, and Linux", () => {
  const mainSource = readFileSync(join(desktopDir, "main.mjs"), "utf8");
  assert.match(mainSource, /Hikoo-open\.png/);
  assert.match(mainSource, /Hikoo-open\.ico/);
  assert.match(mainSource, /app\.dock\?\.setIcon/);
  assert.match(mainSource, /windowIcon:\s*runtimeWindowIcon/);
});
