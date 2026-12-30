import * as assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TRAY_BOOK_FRAMES } from "./tray-book.js";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = join(pkgDir, "desktop");
const iconsDir = join(desktopDir, "icons");

const STANDALONE_ICON_NAMES = [
  "Gate-of-AI",
  "Hand-of-AI",
  "Path-of-AI",
  "Library-of-AI",
  "Echoes-of-AI",
];

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);

test("tray book frames are 1x/2x RGBA PNGs with an identical open fallback", () => {
  for (const [suffix, size] of [[".png", 20], ["@2x.png", 40]] as const) {
    for (const frame of TRAY_BOOK_FRAMES) {
      const file = `tray-book-${frame}${suffix}`;
      const png = readFileSync(join(desktopDir, file));
      assert.deepEqual(png.subarray(0, 8), PNG_MAGIC, file);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[25]], [size, size, 6], file);
      if (frame === "open") assert.deepEqual(png, readFileSync(join(desktopDir, "tray" + suffix)));
    }
  }
});

test("desktop startup disables renderer backgrounding before launch", () => {
  const mainSource = readFileSync(join(desktopDir, "main.mjs"), "utf8");
  const startup = mainSource.match(/if \(process\.argv\.includes\("--throne-service"\)\) \{([\s\S]*?)\n\} else \{([\s\S]*)/);
  assert.ok(startup);
  assert.match(startup[1], /service-entry\.mjs/);
  assert.doesNotMatch(startup[1], /disable-renderer-backgrounding/);
  const rendererSwitch = /app\.commandLine\.appendSwitch\(\s*["']disable-renderer-backgrounding["']\s*\)/.exec(startup[2]);
  const launch = /\b(?:app\.whenReady|launchSkyDesktop)\s*\(/.exec(startup[2]);
  assert.ok(rendererSwitch);
  assert.ok(launch);
  assert.ok(rendererSwitch.index < launch.index);
  assert.equal(JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")).main, "main.mjs");
});

function assertValidIconSet(dir: string, baseName: string) {
  const icns = readFileSync(join(dir, `${baseName}.icns`));
  assert.equal(icns.subarray(0, 4).toString("ascii"), "icns", `${baseName}.icns header`);
  assert.ok(icns.length > 50_000, `${baseName}.icns should include full macOS iconset resolutions`);

  const png = readFileSync(join(dir, `${baseName}.png`));
  assert.deepEqual(png.subarray(0, 8), PNG_MAGIC, `${baseName}.png must be a valid PNG`);
  assert.equal(png.readUInt32BE(16), 512, `${baseName}.png width must be 512`);
  assert.equal(png.readUInt32BE(20), 512, `${baseName}.png height must be 512`);
  assert.ok(png.length > 10_000, `${baseName}.png must be non-empty high-res PNG`);

  const ico = readFileSync(join(dir, `${baseName}.ico`));
  assert.deepEqual(ico.subarray(0, 4), ICO_MAGIC, `${baseName}.ico must be a valid ICO`);
  assert.ok(ico.readUInt16LE(4) >= 5, `${baseName}.ico must embed multiple taskbar resolutions`);
}

test("desktop closed/idle, open/running, and all 5 standalone app icons have valid binary headers", () => {
  assertValidIconSet(desktopDir, "Hikoo");

  for (const name of ["Hikoo-open.png"]) {
    const data = readFileSync(join(desktopDir, name));
    assert.deepEqual(data.subarray(0, 8), PNG_MAGIC, `${name} must be a valid PNG`);
    assert.ok(data.length > 10_000, `${name} must be non-empty high-res PNG`);
  }
  const openIco = readFileSync(join(desktopDir, "Hikoo-open.ico"));
  assert.deepEqual(openIco.subarray(0, 4), ICO_MAGIC, "Hikoo-open.ico must be a valid ICO");
  assert.ok(openIco.readUInt16LE(4) >= 5, "Hikoo-open.ico must embed multiple taskbar resolutions");

  // Idle (closed book) and running (open book) assets must be distinct binaries.
  const mainPng = readFileSync(join(desktopDir, "Hikoo.png"));
  assert.notDeepEqual(mainPng, readFileSync(join(desktopDir, "Hikoo-open.png")));
  assert.notDeepEqual(
    readFileSync(join(desktopDir, "Hikoo.ico")),
    openIco,
  );

  // All 5 standalone apps must ship valid, distinct icon sets with no preview/1024 bloat files.
  const files = readdirSync(iconsDir).sort();
  const expectedFiles = STANDALONE_ICON_NAMES.flatMap((name) => [
    `${name}.icns`,
    `${name}.ico`,
    `${name}.png`,
  ]).sort();
  assert.deepEqual(files, expectedFiles);

  for (const name of STANDALONE_ICON_NAMES) {
    assertValidIconSet(iconsDir, name);
    assert.notDeepEqual(
      readFileSync(join(iconsDir, `${name}.png`)),
      mainPng,
      `${name}.png must not reuse the main Hikoo icon`,
    );
  }
});

test("main entry and pack-desktop isolate standalone icons and avoid unsafe macOS DMG folders", () => {
  const mainSource = readFileSync(join(desktopDir, "main.mjs"), "utf8");
  assert.match(mainSource, /if\s*\(!standalonePlugin\s*&&\s*process\.platform\s*===\s*"darwin"\)/);
  assert.match(mainSource, /Hikoo-open\.png/);
  assert.match(mainSource, /Hikoo-open\.ico/);
  assert.match(mainSource, /product\.runtimeIcon/);
  assert.match(mainSource, /app\.dock\?\.setIcon/);
  assert.match(mainSource, /windowIcon:\s*runtimeWindowIcon/);

  const packDesktopSource = readFileSync(join(pkgDir, "scripts", "pack-desktop.mjs"), "utf8");
  assert.match(packDesktopSource, /"desktop\/icons"/);
  assert.match(packDesktopSource, /"desktop\/Hikoo-open\.png",\s*"desktop\/Hikoo-open\.ico"/);
  assert.doesNotMatch(packDesktopSource, /join\(dmgStage,\s*["']Hikoo["']\)/);
});
