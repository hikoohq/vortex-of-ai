import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { unavailable } from "@hikoo-core/ai-law-contracts";
import { buildReleaseSignaturePayload, compareSemver, DesktopUpdateService, installMacosDmgUpdate, isValidFullSemver,
  sweepMacosUpdateStaging } from "./update-service.js";

test("SemVer parser and comparator handle stable and prerelease versions", () => {
  assert.equal(isValidFullSemver("0.3.10"), true);
  assert.equal(isValidFullSemver("1.2.3-beta.1+build.4"), true);
  assert.equal(isValidFullSemver("0.3"), false);
  assert.equal(isValidFullSemver("1.0.0-01"), false);
  assert.equal(compareSemver("0.3.9", "0.3.10"), -1);
  assert.equal(compareSemver("0.3.10", "0.3.10"), 0);
  assert.equal(compareSemver("0.3.10-beta.1", "0.3.10"), -1);
  assert.equal(compareSemver("0.3.10-beta.2", "0.3.10-beta.10"), -1);
  assert.equal(compareSemver("0.4.0", "0.3.99"), 1);
});

test("DMG update retains the running app until a later startup and force-detaches a busy image", async t => {
  const tmpHome = await realpath(await mkdtemp(join(tmpdir(), "hikoo-update-home-")));
  t.after(() => rm(tmpHome, { recursive: true, force: true }));
  const applications = join(tmpHome, "Applications");
  const bundle = join(applications, "Hikoo.app");
  const executable = join("Contents", "MacOS", "Hikoo");
  const bundleId = "com.hikoohq.hikoo";
  const plist = { CFBundleIdentifier: bundleId, CFBundleExecutable: "Hikoo", CFBundleShortVersionString: "0.1.4" };
  await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
  await writeFile(join(bundle, executable), "previous", { mode: 0o755 });
  const detach: string[][] = [];

  const run = async (file: string, args: string[]) => {
    if (file === "/usr/bin/hdiutil") {
      if (args[0] === "attach") {
        const staged = join(args[args.indexOf("-mountpoint") + 1], "Hikoo.app");
        await mkdir(join(staged, "Contents", "MacOS"), { recursive: true });
        await writeFile(join(staged, executable), "replacement", { mode: 0o755 });
        await writeFile(join(staged, "Contents", "Info.plist"),
          `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`);
      } else {
        assert.equal(args[0], "detach");
        detach.push(args);
        if (!args.includes("-force")) throw new Error("resource busy");
        await rm(join(args[1], "Hikoo.app"), { recursive: true });
      }
    } else if (file === "/usr/bin/ditto") {
      await cp(args[0], args[1], { recursive: true });
    } else if (file === "/usr/bin/plutil") {
      return { stdout: JSON.stringify(plist), stderr: "" };
    } else if (file === "/usr/bin/codesign") {
      return { stdout: "", stderr: args[0] === "--display" ? `designated => identifier "${bundleId}"` : "" };
    } else {
      assert.equal(file, "/usr/bin/osascript");
      const [current, staged] = args.slice(-2);
      await rename(current, staged + ".swap");
      await rename(staged, current);
      await rename(staged + ".swap", staged);
    }
    return { stdout: "", stderr: "" };
  };
  const install = (relaunch: (path: string) => Promise<void>) =>
    installMacosDmgUpdate(join(tmpHome, "Hikoo.dmg"), bundle, bundleId, "0.1.4", relaunch, run);
  const failure = new Error("relaunch failed");
  await assert.rejects(install(async () => { throw failure; }), { message: failure.message });
  assert.deepEqual(await readdir(applications), ["Hikoo.app"]);
  assert.equal(await readFile(join(bundle, executable), "utf8"), "previous");

  const relaunch = t.mock.fn(async (path: string) => {
    assert.equal(path, bundle);
    assert.equal(await readFile(join(path, executable), "utf8"), "replacement");
  });
  assert.equal(await install(relaunch), true);
  assert.equal(relaunch.mock.callCount(), 1);
  const [plain, forced] = detach.slice(2);
  assert.deepEqual(forced, [...plain, "-force"]);
  const [stageName] = (await readdir(applications)).filter(name => name.startsWith(".hikoo-update-"));
  const staging = join(applications, stageName);
  const oldExecutable = join(staging, "Hikoo.app", executable);
  await sweepMacosUpdateStaging(bundle);
  assert.equal(await readFile(oldExecutable, "utf8"), "previous");

  const previous = spawn(process.execPath, ["--version"], { stdio: "ignore" });
  await once(previous, "exit");
  const retiredStaging = join(applications, stageName.replace(`-${process.pid}-`, `-${previous.pid}-`));
  await rename(staging, retiredStaging);
  const backup = await mkdtemp(join(applications, `.hikoo-update-${previous.pid}-`));
  await sweepMacosUpdateStaging(bundle);
  assert.equal(existsSync(retiredStaging), false);
  assert.equal(existsSync(backup), true);
  assert.equal(await readFile(join(bundle, executable), "utf8"), "replacement");
});

test("the update channel follows the version unless explicitly selected", t => {
  const key = "HIKOO_UPDATE_CHANNEL", original = process.env[key];
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  delete process.env[key];
  const state = (currentVersion: string, channel?: "stable" | "beta") =>
    new DesktopUpdateService({ currentVersion, channel, downloadsDir: tmpdir() }).getState();
  assert.equal(state("0.1.4-dev.3").channel, "beta");
  assert.equal(state("0.1.4+build-tag").channel, "stable");
  assert.equal(state("0.1.4-dev.3", "stable").channel, "stable");
  process.env[key] = "stable";
  assert.match(state("0.1.4-dev.3").downloadPageUrl, /channel=stable$/);
  process.env[key] = "beta";
  assert.equal(state("0.1.4").channel, "beta");
  assert.equal(state("0.1.4-dev.3", "stable").channel, "stable");
});
test("DesktopUpdateService checks /api/releases/latest, detects mandatory updates, and verifies SHA-256 on download", async (t) => {
  const payload = Buffer.from("fake-hikoo-installer-bytes-v0.3.11");
  const digest = createHash("sha256").update(payload).digest("hex");
  let mode: "available" | "required" | "tampered" | "notfound" = "available";
  let seenClientHeader = "";
  let seenQuery = "";

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    seenClientHeader = String(req.headers["x-hikoo-client-version"] ?? "");
    if (reqUrl.pathname === "/api/releases/latest") {
      seenQuery = reqUrl.search;
      if (mode === "notfound") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "NOT_FOUND" }));
        return;
      }
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      res.writeHead(200, { "Content-Type": "application/json", "X-Hikoo-API-Version": "1" });
      res.end(JSON.stringify({
        id: "rel-1",
        app_code: "desktop-main",
        channel: "stable",
        version: "0.3.11",
        os: "macos",
        arch: "arm64",
        download_url: `${origin}/downloads/Hikoo-0.3.11-macos-arm64.dmg`,
        github_release_url: "https://github.com/hikoohq/vortex-of-ai/releases/tag/v0.3.11",
        sha256: digest,
        file_size: payload.length,
        min_supported_version: mode === "required" ? "0.3.11" : "0.3.9",
        notes_md: "- Adds verified updates",
        api_version: "1",
      }));
      return;
    }
    if (reqUrl.pathname === "/downloads/Hikoo-0.3.11-macos-arm64.dmg") {
      const body = mode === "tampered" ? Buffer.from("tampered-hikoo-installer-bytes-v0!") : payload;
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const downloadsDir = await mkdtemp(join(tmpdir(), "hikoo-update-test-"));
  t.after(() => rm(downloadsDir, { recursive: true, force: true }));

  const opened: string[] = [];
  const revealed: string[] = [];
  let handedOff = false;
  const svc = new DesktopUpdateService({
    currentVersion: "0.3.10",
    origin,
    platform: "darwin",
    arch: "arm64",
    downloadsDir,
    allowLoopbackHttp: true,
    openPath: async (p) => { opened.push(p); return ""; },
    showItemInFolder: (p) => { revealed.push(p); },
    quitForInstaller: () => { handedOff = true; },
  });

  // 1. Optional update available
  const s1 = await svc.checkForUpdates();
  assert.equal(seenClientHeader, "0.3.10");
  assert.match(seenQuery, /app_code=desktop-main/);
  assert.match(seenQuery, /os=macos/);
  assert.match(seenQuery, /arch=arm64/);
  assert.equal(s1.status, "update-available");
  assert.equal(s1.latest?.version, "0.3.11");
  assert.equal(s1.minSupportedVersion, "0.3.9");

  // 2. Tampered download is rejected and temporary .part file is cleaned up
  mode = "tampered";
  await assert.rejects(() => svc.downloadVerifiedUpdate(), /SHA-256 verification/);
  assert.equal(svc.getState().downloadState, "error");
  assert.deepEqual(await readdir(join(downloadsDir, "hikoo-updates")), []);

  // 3. Valid download succeeds, matches SHA-256, and can be opened/revealed
  mode = "available";
  const s2 = await svc.downloadVerifiedUpdate();
  assert.equal(s2.downloadState, "verified");
  assert.equal(s2.verifiedSha256, digest);
  assert.ok(s2.downloadedPath);
  assert.deepEqual(await readFile(s2.downloadedPath!), payload);
  await svc.openDownloadedUpdate();
  svc.revealDownloadedUpdate();
  assert.deepEqual(opened, [s2.downloadedPath]);
  assert.deepEqual(revealed, [s2.downloadedPath]);

  // 4. Mandatory update detected when currentVersion < min_supported_version
  mode = "required";
  const s3 = await svc.checkForUpdates();
  assert.equal(s3.status, "update-required");
  assert.equal(s3.minSupportedVersion, "0.3.11");

  // 5. 404 yields unavailable without throwing
  mode = "notfound";
  const s4 = await svc.checkForUpdates();
  assert.equal(s4.status, "unavailable");
  assert.equal(svc.getState().canAutoInstall, false);
  assert.deepEqual(await svc.installAndRestart(), { started: true, mode: "installer", path: s2.downloadedPath });
  assert.equal(handedOff, true);
  assert.deepEqual(opened, [s2.downloadedPath, s2.downloadedPath]);
});

test("DesktopUpdateService verifies Ed25519 release signatures and OS code signatures before accepting updates", async (t) => {
  const tmpDir = await mkdtemp(join(tmpdir(), "hikoo-update-sig-test-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const payload = Buffer.from("signed-hikoo-installer-bytes-v0.4.0");
  const goodSha = createHash("sha256").update(payload).digest("hex");
  const validSig = cryptoSign(
    null,
    buildReleaseSignaturePayload({ appCode: "desktop-main", channel: "stable", version: "0.4.0", os: "macos", arch: "arm64" }, goodSha),
    privateKey,
  ).toString("base64");

  let servedSig: string | undefined = validSig;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/api/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "rel-signed",
        app_code: "desktop-main",
        channel: "stable",
        version: "0.4.0",
        os: "macos",
        arch: "arm64",
        download_url: `${origin}/downloads/Hikoo-0.4.0.dmg`,
        sha256: goodSha,
        ...(servedSig ? { signature: servedSig } : {}),
        file_size: payload.length,
        update_available: true,
      }));
      return;
    }
    if (url.pathname === "/downloads/Hikoo-0.4.0.dmg") {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;

  // 1. Missing signature fails closed when releasePublicKeyPem is configured
  servedSig = undefined;
  const svcNoSig = new DesktopUpdateService({
    currentVersion: "0.3.10",
    origin,
    platform: "darwin",
    arch: "arm64",
    downloadsDir: tmpDir,
    allowLoopbackHttp: true,
    releasePublicKeyPem: pubPem,
  });
  await svcNoSig.checkForUpdates();
  await assert.rejects(() => svcNoSig.downloadVerifiedUpdate(), /Ed25519 release signature/);

  // 2. Valid Ed25519 signature + failing OS signature hook fails closed
  servedSig = validSig;
  const svcBadOs = new DesktopUpdateService({
    currentVersion: "0.3.10",
    origin,
    platform: "darwin",
    arch: "arm64",
    downloadsDir: tmpDir,
    allowLoopbackHttp: true,
    releasePublicKeyPem: pubPem,
    verifyOsSignature: async () => { throw new Error("untrusted developer cert"); },
  });
  await svcBadOs.checkForUpdates();
  await assert.rejects(() => svcBadOs.downloadVerifiedUpdate(), /OS code-signature verification/);

  // 3. Valid Ed25519 signature + passing OS signature succeeds
  let osVerifiedPath = "";
  const install = t.mock.fn(async () => {});
  install.mock.mockImplementationOnce(async () => { throw unavailable("无法启动新版 Hikoo。"); });
  const svcGood = new DesktopUpdateService({
    currentVersion: "0.3.10",
    origin,
    platform: "darwin",
    arch: "arm64",
    downloadsDir: tmpDir,
    allowLoopbackHttp: true,
    releasePublicKeyPem: pubPem,
    verifyOsSignature: async (p) => { osVerifiedPath = p; },
    installAndRestart: install,
  });
  assert.equal(svcGood.getState().canAutoInstall, true);
  await assert.rejects(svcGood.installAndRestart(), { code: "FAILED_PRECONDITION" });
  await svcGood.checkForUpdates();
  const dl = await svcGood.downloadVerifiedUpdate();
  assert.equal(dl.downloadState, "verified");
  assert.match(osVerifiedPath, /\.download-[^/\\]+[/\\]Hikoo-0\.4\.0\.dmg$/);
  assert.ok(dl.downloadedPath && existsSync(dl.downloadedPath));
  await writeFile(dl.downloadedPath, "tampered after download");
  await assert.rejects(svcGood.installAndRestart(), { code: "FAILED_PRECONDITION" });
  assert.equal(svcGood.getState().downloadState, "error");
  assert.equal(install.mock.callCount(), 0);
  await svcGood.downloadVerifiedUpdate();
  await assert.rejects(svcGood.installAndRestart(), { code: "UNAVAILABLE" });
  assert.deepEqual([svcGood.getState().installState, svcGood.getState().installError], ["error", "无法启动新版 Hikoo。"]);
  const result = { started: true, mode: "auto-install", path: dl.downloadedPath };
  assert.deepEqual(await Promise.all([svcGood.installAndRestart(), svcGood.installAndRestart()]), [result, result]);
  assert.equal(install.mock.callCount(), 2);
});
