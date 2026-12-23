import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { unavailable } from "@hikoo-core/ai-law-contracts";
import { buildReleaseSignaturePayload, compareSemver, DesktopUpdateService, installMacosDmgUpdate, isValidFullSemver,
  loadOrCreateClientKey, sweepMacosUpdateStaging } from "./update-service.js";

function isolateHikooHome(t: TestContext, homeDir: string): void {
  const before = process.env.HIKOO_HOME;
  process.env.HIKOO_HOME = homeDir;
  t.after(() => {
    if (before === undefined) delete process.env.HIKOO_HOME;
    else process.env.HIKOO_HOME = before;
  });
}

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
test("signed update checks and downloads traverse the chosen CONNECT proxy with verified TLS", { timeout: 10_000 }, async t => {
  // A fixture certificate scoped to a reserved DNS name and trusted only in this test.
  const key = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIK9IJz5HLJjp0kUGEqR7ukG+SusJWtnW2zR6j0RYsNOVoAoGCCqGSM49\nAwEHoUQDQgAErb2l7SEh2h5AEjD25KkZ51aoVn+YErqqbkcYucp09Ejo/9SYTMsC\ngMOC4pF4DUr43ogUd6Xt8riT+Lv2Z/jk9A==\n-----END EC PRIVATE KEY-----\n";
  const cert = "-----BEGIN CERTIFICATE-----\nMIIBnTCCAUOgAwIBAgIBATAKBggqhkjOPQQDAjAiMSAwHgYDVQQDDBd1cGRhdGVz\nLmV4YW1wbGUuaW52YWxpZDAgFw0yMDAxMDEwMDAwMDBaGA8yMDk5MTIzMTIzNTk1\nOVowIjEgMB4GA1UEAwwXdXBkYXRlcy5leGFtcGxlLmludmFsaWQwWTATBgcqhkjO\nPQIBBggqhkjOPQMBBwNCAAStvaXtISHaHkASMPbkqRnnVqhWf5gSuqpuRxi5ynT0\nSOj/1JhMywKAw4LikXgNSvjeiBR3pe3yuJP4u/Zn+OT0o2gwZjAiBgNVHREEGzAZ\nghd1cGRhdGVzLmV4YW1wbGUuaW52YWxpZDAMBgNVHRMBAf8EAjAAMBMGA1UdJQQM\nMAoGCCsGAQUFBwMBMB0GA1UdDgQWBBS4S+CqipuoShSrOCTo59Aw38dUzjAKBggq\nhkjOPQQDAgNIADBFAiEA6mWkjSppDpB13KP43mReE/7pa9Qmb31xuRc8qTKyrQwC\nIDdpZNYltuiM/VFrCvMlkoAfeuaWyKL2MhI9ASpXnshX\n-----END CERTIFICATE-----\n";
  const tls = createRequire(import.meta.url)("node:tls") as typeof import("node:tls");
  const connect = tls.connect;
  const secured = t.mock.method(tls, "connect", (options: import("node:tls").ConnectionOptions) => {
    assert.equal(options.servername, "updates.example.invalid");
    assert.equal(options.rejectUnauthorized, true);
    return connect({ ...options, ca: cert });
  });
  syncBuiltinESMExports();
  t.after(() => { secured.mock.restore(); syncBuiltinESMExports(); });

  const origin = "https://updates.example.invalid";
  const payload = Buffer.from("fixture update transported through CONNECT");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const release = { appCode: "desktop-main", channel: "stable", version: "0.3.11", os: "macos", arch: "arm64" } as const;
  const signing = generateKeyPairSync("ed25519");
  const signature = cryptoSign(null, buildReleaseSignaturePayload(release, sha256), signing.privateKey).toString("base64");
  const requests: string[] = [];
  const upstream = createHttpsServer({ key, cert }, (req, res) => {
    const path = new URL(req.url!, origin).pathname;
    requests.push(path);
    if (path === "/api/releases/latest") {
      res.end(JSON.stringify({ app_code: release.appCode, channel: release.channel, version: release.version,
        os: release.os, arch: release.arch, sha256, signature, download_url: origin + "/asset.dmg" }));
    } else if (path === "/asset.dmg") {
      res.writeHead(302, { Location: "/artifact.dmg" }).end();
    } else {
      res.end(payload);
    }
  });
  await once(upstream.listen(0, "127.0.0.1"), "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const connections: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket, head) => {
    connections.push(req.url!);
    if (req.url !== "updates.example.invalid:443") {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    const route = connectTcp((upstream.address() as AddressInfo).port, "127.0.0.1");
    route.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) route.write(head);
      socket.pipe(route).pipe(socket);
    });
    socket.once("close", () => route.destroy());
    socket.on("error", () => route.destroy());
    route.on("error", () => socket.destroy());
  });
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  t.after(() => proxy.close());
  const downloadsDir = await mkdtemp(join(tmpdir(), "hikoo-proxied-update-"));
  t.after(() => rm(downloadsDir, { force: true, recursive: true }));
  isolateHikooHome(t, join(downloadsDir, "hikoo-home"));
  const options = { currentVersion: "0.3.9", origin, downloadsDir, platform: "darwin" as const, arch: "arm64",
    releasePublicKeyPem: signing.publicKey.export({ format: "pem", type: "spki" }).toString(),
    egressEndpoint: async () => ({ mode: "proxy" as const, nodeId: null, url: "http://127.0.0.1:" + (proxy.address() as AddressInfo).port }),
  };
  const service = new DesktopUpdateService(options);
  const latest = await service.checkForUpdates();
  assert.equal(latest.status, "update-available", latest.error);
  const downloaded = await service.downloadVerifiedUpdate();
  assert.equal(downloaded.downloadState, "verified", downloaded.downloadError);
  assert.equal(downloaded.verifiedSha256, sha256);
  assert.deepEqual(await readFile(downloaded.downloadedPath!), payload);
  assert.deepEqual(requests, ["/api/releases/latest", "/asset.dmg", "/artifact.dmg"]);
  assert.deepEqual(connections, Array(3).fill("updates.example.invalid:443"));
  assert.equal(secured.mock.callCount(), 3);

  const previous = { https_proxy: process.env.https_proxy, no_proxy: process.env.no_proxy };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.https_proxy = (await options.egressEndpoint()).url;
  process.env.no_proxy = "";
  const disconnected = new DesktopUpdateService({ ...options, egressEndpoint: async () => {
    throw unavailable("Daemon not running.", { code: "DAEMON_STOPPED" });
  } });
  assert.equal((await disconnected.checkForUpdates()).status, "update-available");
  assert.equal(connections.length, 4);
  const blocked = new DesktopUpdateService({ ...options, egressEndpoint: async () => {
    throw unavailable("Selected proxy is missing.", { code: "PROXY_KERNEL_MISSING" });
  } });
  assert.equal((await blocked.checkForUpdates()).status, "error");
  assert.equal(connections.length, 4);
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
  isolateHikooHome(t, join(downloadsDir, "hikoo-home"));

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
  isolateHikooHome(t, join(tmpDir, "hikoo-home"));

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

test("DesktopUpdateService persists a 0600 32-byte random hex client key, reuses it, and heals corrupted or symlinked files atomically", async (t) => {
  const tmpDir = await mkdtemp(join(tmpdir(), "hikoo-client-key-test-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const keyPath = join(tmpDir, "local", "client-key");
  const seenRequests: Array<{ header?: string; query?: string | null }> = [];

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/releases/latest") {
      seenRequests.push({
        header: typeof req.headers["x-hikoo-client-key"] === "string" ? req.headers["x-hikoo-client-key"] : undefined,
        query: reqUrl.searchParams.get("client_key"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "rel-key",
        app_code: "desktop-main",
        channel: "stable",
        version: "0.1.7",
        os: "macos",
        arch: "arm64",
        download_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/pkg.dmg`,
        sha256: "a".repeat(64),
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 1. First instance generates a 32-byte random hex key with 0600 permissions and sends header + query
  const svc1 = new DesktopUpdateService({
    currentVersion: "0.1.6",
    origin,
    downloadsDir: tmpDir,
    clientKeyPath: keyPath,
    allowLoopbackHttp: true,
  });
  assert.equal((await svc1.checkForUpdates()).status, "update-available");
  const persisted = (await readFile(keyPath, "utf8")).trim();
  assert.match(persisted, /^[0-9a-f]{64}$/);
  if (process.platform !== "win32") {
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
  }
  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0]!.header, persisted);
  assert.equal(seenRequests[0]!.query, persisted);

  // 2. Second instance reuses the exact persisted key
  const svc2 = new DesktopUpdateService({
    currentVersion: "0.1.6",
    origin,
    downloadsDir: tmpDir,
    clientKeyPath: keyPath,
    allowLoopbackHttp: true,
  });
  await svc2.checkForUpdates();
  assert.equal(seenRequests[1]!.header, persisted);
  assert.equal(seenRequests[1]!.query, persisted);

  // 3. Corrupted file is healed atomically with a new valid 0600 key and leaves no temp files
  await writeFile(keyPath, "corrupted-invalid-key\n", { mode: 0o644 });
  const svc3 = new DesktopUpdateService({
    currentVersion: "0.1.6",
    origin,
    downloadsDir: tmpDir,
    clientKeyPath: keyPath,
    allowLoopbackHttp: true,
  });
  await svc3.checkForUpdates();
  const healed = (await readFile(keyPath, "utf8")).trim();
  assert.match(healed, /^[0-9a-f]{64}$/);
  assert.notEqual(healed, persisted);
  assert.equal(seenRequests[2]!.header, healed);
  assert.equal(seenRequests[2]!.query, healed);
  if (process.platform !== "win32") {
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
  }
  assert.deepEqual(await readdir(join(tmpDir, "local")), ["client-key"]);

  // 4. Symlink at clientKeyPath is replaced atomically without modifying symlink target
  const decoyTarget = join(tmpDir, "decoy-target");
  await writeFile(decoyTarget, "untouched");
  await rm(keyPath, { force: true });
  await symlink(decoyTarget, keyPath);
  const replaced = await loadOrCreateClientKey(keyPath);
  assert.match(replaced, /^[0-9a-f]{64}$/);
  assert.equal((await lstat(keyPath)).isSymbolicLink(), false);
  assert.equal(await readFile(decoyTarget, "utf8"), "untouched");
});

test("DesktopUpdateService sends X-Hikoo-Client-Key only on same-origin download hops and strips it on cross-origin redirects", async (t) => {
  const tmpDir = await mkdtemp(join(tmpdir(), "hikoo-redirect-key-test-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  const keyPath = join(tmpDir, "client-key");
  const payload = Buffer.from("cross-origin-redirect-safe-installer-bytes");
  const sha256 = createHash("sha256").update(payload).digest("hex");

  const hops: Array<{ host: "release" | "cdn"; path: string; clientKey?: string }> = [];
  const cdnServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    hops.push({
      host: "cdn",
      path: reqUrl.pathname,
      clientKey: typeof req.headers["x-hikoo-client-key"] === "string" ? req.headers["x-hikoo-client-key"] : undefined,
    });
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(payload.length) });
    res.end(payload);
  });
  await once(cdnServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => cdnServer.close(() => resolve())));
  const cdnOrigin = `http://127.0.0.1:${(cdnServer.address() as AddressInfo).port}`;

  let downloadMode: "redirect" | "direct-cdn" = "redirect";
  const releaseServer = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const releaseOrigin = `http://127.0.0.1:${(releaseServer.address() as AddressInfo).port}`;
    const clientKey = typeof req.headers["x-hikoo-client-key"] === "string" ? req.headers["x-hikoo-client-key"] : undefined;
    if (reqUrl.pathname === "/api/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "rel-redir",
        app_code: "desktop-main",
        channel: "stable",
        version: "0.1.7",
        os: "macos",
        arch: "arm64",
        download_url: downloadMode === "redirect" ? `${releaseOrigin}/dl/hop1` : `${cdnOrigin}/direct/Hikoo-0.1.7.dmg`,
        sha256,
        file_size: payload.length,
      }));
      return;
    }
    if (reqUrl.pathname === "/dl/hop1") {
      hops.push({ host: "release", path: reqUrl.pathname, clientKey });
      res.writeHead(302, { Location: "/dl/hop2" }).end();
      return;
    }
    if (reqUrl.pathname === "/dl/hop2") {
      hops.push({ host: "release", path: reqUrl.pathname, clientKey });
      res.writeHead(302, { Location: `${cdnOrigin}/cdn/Hikoo-0.1.7.dmg` }).end();
      return;
    }
    res.writeHead(404).end();
  });
  await once(releaseServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => releaseServer.close(() => resolve())));
  const releaseOrigin = `http://127.0.0.1:${(releaseServer.address() as AddressInfo).port}`;

  const svc = new DesktopUpdateService({
    currentVersion: "0.1.6",
    origin: releaseOrigin,
    downloadsDir: tmpDir,
    clientKeyPath: keyPath,
    allowLoopbackHttp: true,
  });
  assert.equal((await svc.checkForUpdates()).status, "update-available");
  const expectedKey = (await readFile(keyPath, "utf8")).trim();
  const dl1 = await svc.downloadVerifiedUpdate();
  assert.equal(dl1.downloadState, "verified");
  assert.deepEqual(hops, [
    { host: "release", path: "/dl/hop1", clientKey: expectedKey },
    { host: "release", path: "/dl/hop2", clientKey: expectedKey },
    { host: "cdn", path: "/cdn/Hikoo-0.1.7.dmg", clientKey: undefined },
  ]);

  // Direct cross-origin download URL must also never receive X-Hikoo-Client-Key
  hops.length = 0;
  downloadMode = "direct-cdn";
  const svcDirect = new DesktopUpdateService({
    currentVersion: "0.1.6",
    origin: releaseOrigin,
    downloadsDir: tmpDir,
    clientKeyPath: keyPath,
    allowLoopbackHttp: true,
  });
  await svcDirect.checkForUpdates();
  const dl2 = await svcDirect.downloadVerifiedUpdate();
  assert.equal(dl2.downloadState, "verified");
  assert.deepEqual(hops, [
    { host: "cdn", path: "/direct/Hikoo-0.1.7.dmg", clientKey: undefined },
  ]);
});
