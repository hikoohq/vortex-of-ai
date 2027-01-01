import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type ClientRequest, type IncomingMessage, type RequestOptions as HttpRequestOptions, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type RequestOptions } from "node:https";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { connect as connectTcp, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildTrustForApp, unavailable } from "@hikoo-core/ai-law-contracts";
import { smokeUpdateOrigin } from "@hikoo-core/ai-tide-core";
import { probeProxyEndpoint } from "@hikoo-core/ai-tide-core/net";
import { configureProcessLogFile, PlatformAccountGateway, SecretVault } from "@hikoo-core/ai-throne-runtime";
import { buildReleaseSignaturePayload, compareSemver, DesktopUpdateService, detectLinuxInstallFormat, installMacosDmgUpdate, isValidFullSemver,
  loadOrCreateClientKey, resolveDesktopRelease, sweepMacosUpdateStaging, verifyNativeInstallerSignature,
  type DesktopUpdateServiceOptions, type UpdateChannel } from "./update-service.js";

function isolateHikooHome(t: TestContext, homeDir: string): void {
  const before = process.env.HIKOO_HOME;
  process.env.HIKOO_HOME = homeDir;
  t.after(() => {
    if (before === undefined) delete process.env.HIKOO_HOME;
    else process.env.HIKOO_HOME = before;
  });
}

test("the official key alone cannot authorize a re-signed Mac app or an ephemeral build", async t => {
  const root = await mkdtemp(join(tmpdir(), "release-key-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "Gate of AI.app"), resources = join(bundle, "Contents", "Resources");
  await mkdir(resources, { recursive: true });
  await writeFile(join(resources, "official-key.pem"),
    "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAG2biS9pzVKaNswmP+02YPxtl4a/5/aQFu1/YxIHP764=\n-----END PUBLIC KEY-----\n");
  const verify = t.mock.fn(async (_file: string, _args: string[]) => { throw Error("wrong team"); });
  const mac = await resolveDesktopRelease(resources, "hikoo.gate-of-ai", "darwin", verify);
  assert.equal(mac.buildTrust.reason, "macos-signature-untrusted");
  assert.equal(mac.buildTrust.releasesUrl, "https://github.com/hikoohq/gate-of-ai/releases");
  assert.equal(verify.mock.calls[0].arguments[1].at(-1), bundle);
  assert.match(verify.mock.calls[0].arguments[1].join(" "), /--verify .*subject\.OU\] = "6ZXW7D33SG"/);
  assert.equal((await resolveDesktopRelease(resources, undefined, "linux")).buildTrust.reason, "official");
  await writeFile(join(resources, "release-key.json"), '{"releaseKeyMode":"ephemeral"}');
  assert.equal((await resolveDesktopRelease(resources, undefined, "linux")).buildTrust.reason, "ephemeral-key");
});

test("the smoke exception needs both opt-in and an explicit loopback source", () => {
  const local = { HIKOO_MARKET_ORIGIN: "http://127.0.0.1:2345" };
  assert.equal(smokeUpdateOrigin(local), undefined);
  assert.equal(smokeUpdateOrigin({ HIKOO_ENABLE_SMOKE_UPDATES: "1", HIKOO_MARKET_ORIGIN: "https://example.invalid" }), undefined);
  assert.equal(smokeUpdateOrigin({ ...local, HIKOO_ENABLE_SMOKE_UPDATES: "1" }), local.HIKOO_MARKET_ORIGIN);
});

test("an unofficial build refuses desktop updates before any network or installer action", async t => {
  const network = t.mock.fn(async () => { throw unavailable("Unexpected network access"); });
  const options = { currentVersion: "0.1.0", downloadsDir: tmpdir(), egressEndpoint: network,
    buildTrust: buildTrustForApp("desktop-main", "third-party-key"), installAndRestart: async () => true };
  const service = new DesktopUpdateService(options);
  assert.partialDeepStrictEqual(await service.checkForUpdates(), {
    status: "unavailable", buildTrust: options.buildTrust, canAutoInstall: false,
  });
  for (const method of ["downloadVerifiedUpdate", "openDownloadedUpdate", "installAndRestart"] as const)
    await assert.rejects(service[method](), { details: { code: "UNOFFICIAL_BUILD" } });
  const unassessed = new DesktopUpdateService({ ...options, buildTrust: undefined, origin: "https://example.invalid" });
  assert.equal((await unassessed.checkForUpdates()).buildTrust?.reason, "unpackaged");
  assert.equal(network.mock.callCount(), 0);
});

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

test("the update channel defaults to stable even for prerelease versions unless explicitly selected", t => {
  const key = "HIKOO_UPDATE_CHANNEL", original = process.env[key];
  t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  delete process.env[key];
  const state = (currentVersion: string, channel?: "stable" | "beta") =>
    new DesktopUpdateService({ currentVersion, channel, downloadsDir: tmpdir() }).getState();
  assert.equal(state("0.1.4-dev.3").channel, "stable");
  assert.equal(state("0.1.7-beta.1").channel, "stable");
  assert.equal(state("0.1.4+build-tag").channel, "stable");
  assert.equal(state("0.1.4-dev.3", "stable").channel, "stable");
  process.env[key] = "stable";
  assert.match(state("0.1.4-dev.3").downloadPageUrl, /channel=stable$/);
  assert.equal(state("0.1.4", "beta").channel, "beta");
  process.env[key] = "beta";
  assert.equal(state("0.1.4").channel, "beta");
  assert.equal(state("0.1.4-dev.3", "stable").channel, "stable");
  process.env[key] = "unexpected";
  assert.equal(state("0.1.4-dev.3").channel, "stable");
  assert.throws(() => state("0.1.4", "unexpected" as UpdateChannel), { code: "INVALID_ARGUMENT" });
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
  const https = createRequire(import.meta.url)("node:https") as {
    request(url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest;
  };
  let tunnelRequests = 0;
  const request = https.request;
  const routed = t.mock.method(https, "request", (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    const connect = options.createConnection;
    if (!connect) return request(url, options, callback);
    return request(url, { ...options, createConnection: (...args) => {
      tunnelRequests++;
      return connect(...args);
    } }, callback);
  });
  syncBuiltinESMExports();
  t.after(() => { secured.mock.restore(); routed.mock.restore(); syncBuiltinESMExports(); });

  const origin = "https://updates.example.invalid";
  const payload = Buffer.from("fixture update transported through CONNECT");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const release = { appCode: "desktop-main", channel: "stable", version: "0.3.11", os: "macos", arch: "arm64" } as const;
  const signing = generateKeyPairSync("ed25519");
  const signature = cryptoSign(null, buildReleaseSignaturePayload(release, sha256), signing.privateKey).toString("base64");
  const requests: string[] = [];
  const hostHeaders: string[][] = [];
  let abortPlatformResponse = false;
  const upstream = createHttpsServer({ key, cert }, (req, res) => {
    const path = new URL(req.url!, origin).pathname;
    requests.push(path);
    hostHeaders.push(req.rawHeaders.flatMap((name, index) => index % 2 === 0 && name.toLowerCase() === "host" ? [req.rawHeaders[index + 1]] : []));
    if (path === "/api/releases/latest") {
      res.end(JSON.stringify({ app_code: release.appCode, channel: release.channel, version: release.version,
        os: release.os, arch: release.arch, sha256, signature, download_url: origin + "/asset.dmg" }));
    } else if (path === "/asset.dmg") {
      res.writeHead(302, { Location: "/artifact.dmg" }).end();
    } else if (path === "/api/eval/judge/latest") {
      if (abortPlatformResponse) {
        res.writeHead(200, { "Content-Length": "200" }).write("{");
        res.socket?.destroy();
      } else res.end(JSON.stringify({ proxied: true }));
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
    buildTrust: buildTrustForApp("desktop-main", "official"),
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
  assert.equal(tunnelRequests, 3);
  assert.deepEqual(hostHeaders, Array(3).fill(["updates.example.invalid"]));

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

  const proxyConfig = { mode: "custom" as const, url: (await options.egressEndpoint()).url };
  assert.equal((await probeProxyEndpoint(proxyConfig, { targetUrl: origin + "/probe" })).statusCode, 200);
  assert.equal(tunnelRequests, 5);
  assert.equal(connections.at(-1), "updates.example.invalid:443");
  assert.deepEqual(hostHeaders.at(-1), ["updates.example.invalid"]);

  const vault = await SecretVault.open(downloadsDir);
  const releaseRoute = t.mock.fn(async () => {});
  let waitForRoute: Promise<void> | undefined, routeRequested: (() => void) | undefined;
  const gateway = new PlatformAccountGateway({ origin, vault, allowedMarket: () => true, proxyFor: async () => {
    routeRequested?.();
    await waitForRoute;
    return { ...proxyConfig, release: releaseRoute };
  } });
  const host = { callerKind: "host", callerId: "test" } as const;
  const anonymous = { endpoint: "eval.judge.latest" };
  assert.deepEqual(await gateway.request(anonymous, host), { status: 200, body: { proxied: true } });
  assert.equal(tunnelRequests, 6);
  assert.equal(connections.at(-1), "updates.example.invalid:443");
  assert.deepEqual(hostHeaders.at(-1), ["updates.example.invalid"]);
  assert.equal(releaseRoute.mock.callCount(), 1);
  abortPlatformResponse = true;
  await assert.rejects(gateway.request(anonymous, host));
  assert.equal(releaseRoute.mock.callCount(), 2);

  await vault.oauthSet("market", "official", JSON.stringify({ origin, accessToken: "fixture-token", refreshToken: "fixture-refresh",
    expiresAt: new Date(Date.now() + 600_000).toISOString(), user: { id: "test" } }));
  let resumeRoute!: () => void;
  waitForRoute = new Promise(resolve => { resumeRoute = resolve; });
  const resolving = new Promise<void>(resolve => { routeRequested = resolve; });
  const priorRequests = requests.length;
  const response = assert.rejects(gateway.request({ endpoint: "market.me" }, host), { code: "FAILED_PRECONDITION" });
  await resolving;
  await gateway.logout(host);
  resumeRoute();
  await response;
  assert.equal(requests.length, priorRequests);
  assert.equal(releaseRoute.mock.callCount(), 3);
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
  const options: DesktopUpdateServiceOptions = {
    currentVersion: "0.3.10",
    origin,
    platform: "darwin",
    arch: "arm64",
    downloadsDir,
    allowLoopbackHttp: true,
    openPath: async (p) => { opened.push(p); return ""; },
    showItemInFolder: (p) => { revealed.push(p); },
    quitForInstaller: () => { handedOff = true; },
  };
  const svc = new DesktopUpdateService(options);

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
  // Installer handoff ends a service's update session. Keep a second service for the 404 check.
  const handoff = new DesktopUpdateService(options);
  await handoff.checkForUpdates();
  await handoff.downloadVerifiedUpdate();
  assert.equal(handoff.getState().canAutoInstall, false);
  assert.deepEqual(await handoff.installAndRestart(), { started: true, mode: "installer", path: s2.downloadedPath });
  assert.equal(handedOff, true);
  assert.deepEqual(opened, [s2.downloadedPath, s2.downloadedPath]);

  // 5. 404 yields unavailable and invalidates the verified installer
  mode = "notfound";
  const s4 = await svc.checkForUpdates();
  assert.equal(s4.status, "unavailable");
  await assert.rejects(svc.installAndRestart(), { code: "FAILED_PRECONDITION" });
  await assert.rejects(svc.openDownloadedUpdate(), { code: "FAILED_PRECONDITION" });
  assert.throws(() => svc.revealDownloadedUpdate(), { code: "FAILED_PRECONDITION" });
  assert.equal(s4.downloadState, "idle");
});

async function localUpdates(
  t: TestContext,
  respond: (url: URL, req: IncomingMessage, res: ServerResponse) => void,
  useLocalSocket = false,
): Promise<DesktopUpdateServiceOptions & { origin: string }> {
  const socketRoot = await mkdtemp(join(tmpdir(), "hikoo-update-race-"));
  t.after(() => rm(socketRoot, { recursive: true, force: true }));
  const root = await realpath(socketRoot);
  const downloadsDir = join(root, "Test User", "下载");
  const server = createServer((req, res) => respond(new URL(req.url ?? "/", origin), req, res));
  if (useLocalSocket) {
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${basename(socketRoot)}` : join(socketRoot, "http.sock");
    const http = createRequire(import.meta.url)("node:http") as typeof import("node:http");
    const original = http.request;
    const routed = t.mock.method(http, "request", (url: URL, options: HttpRequestOptions, callback: (res: IncomingMessage) => void) =>
      original(url, { ...options, socketPath, agent: false }, callback));
    syncBuiltinESMExports();
    t.after(() => { routed.mock.restore(); syncBuiltinESMExports(); });
    await once(server.listen(socketPath), "listening");
  } else await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = useLocalSocket ? "http://127.0.0.1" : `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return {
    currentVersion: "0.1.6", origin, channel: "stable", platform: "darwin", arch: "arm64",
    downloadsDir, clientKeyPath: join(root, ".hikoo", "local", "client-key"), allowLoopbackHttp: true,
  };
}

function fixtureRelease(origin: string, version: string, bytes: Buffer, channel: UpdateChannel = "stable") {
  return {
    channel, version, download_url: `${origin}/Hikoo-${version}.dmg`, file_size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test("BULL-07 an update under a symlinked temporary directory advertises the canonical download path", async t => {
  const base = await mkdtemp(join(tmpdir(), "up-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const temp = join(base, "temp");
  await mkdir(temp);
  const alias = join(base, "alias");
  await symlink(temp, alias, "dir");
  const os = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const mockedTmpdir = t.mock.method(os, "tmpdir", () => alias);
  syncBuiltinESMExports();
  t.after(() => { mockedTmpdir.mock.restore(); syncBuiltinESMExports(); });

  const bytes = Buffer.from("fixture installer");
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/api/releases/latest") res.end(JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)));
    else res.end(bytes);
  }, true);
  const service = new DesktopUpdateService(options);
  await service.checkForUpdates();
  const { downloadedPath } = await service.downloadVerifiedUpdate();
  assert.equal(downloadedPath, join(options.downloadsDir, "hikoo-updates", "Hikoo-0.1.7.dmg"));
  assert.equal(await realpath(downloadedPath!), downloadedPath);
});

test("W4-15 Linux package detection follows the XDG installer layout and launcher symlinks", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-linux-install-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, "data"), userShare = join(root, "home", ".local", "share");
  const install = async (path: string, marker = false) => {
    await mkdir(join(path, "app"), { recursive: true });
    const exe = join(path, "app", "Hikoo");
    await writeFile(exe, "fixture executable");
    if (marker) await writeFile(join(path, "install.sh"), "#!/bin/sh\n");
    return exe;
  };
  const launcher = join(root, "Hikoo"), dataAlias = join(root, "xdg-data");
  await symlink(await install(join(data, "hikoo", "hikoo"), true), launcher);
  await symlink(data, dataAlias, "dir");
  const env = { HOME: join(root, "home"), XDG_DATA_HOME: dataAlias };
  assert.equal(detectLinuxInstallFormat({ execPath: launcher, env, isPackaged: true }), "tar.gz");
  assert.equal(detectLinuxInstallFormat({ execPath: await install(join(data, "com.hikoohq.desktop")), env, isPackaged: true }), "tar.gz");
  assert.equal(detectLinuxInstallFormat({ execPath: await install(join(userShare, "hikoo", "hikoo")),
    env: { ...env, XDG_DATA_HOME: "relative" }, isPackaged: true }), "tar.gz");
  assert.equal(detectLinuxInstallFormat({ execPath: await install(join(root, "custom"), true), env, isPackaged: true }), "tar.gz");
  assert.equal(detectLinuxInstallFormat({ execPath: "/opt/Hikoo/hikoo", env, isPackaged: true }), "deb");
  assert.equal(detectLinuxInstallFormat({ execPath: "/usr/bin/node", env, isPackaged: false }), undefined);
  assert.equal(detectLinuxInstallFormat({ execPath: launcher, env: { ...env, APPIMAGE: "/media/Hikoo.AppImage" }, isPackaged: true }), "appimage");
});

test("W4-15 a tar.gz install selects and verifies the matching Linux artifact", async t => {
  const bytes = Buffer.from("tar.gz installer");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const version = "0.1.7";
  const unsigned = { appCode: "desktop-main", channel: "stable" as const, version, os: "linux", arch: "x64" };
  const artifact = (origin: string, filename: string, content: Buffer) => {
    const sha256 = createHash("sha256").update(content).digest("hex");
    return { download_url: `${origin}/${filename}`, file_size: content.length, sha256,
      signature: cryptoSign(null, buildReleaseSignaturePayload(unsigned, sha256), privateKey).toString("base64") };
  };
  const requests: string[] = [];
  let tampered = true;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/api/releases/latest") {
      requests.push(url.searchParams.get("format") ?? "");
      const deb = artifact(url.origin, "Hikoo.deb", Buffer.from("deb installer"));
      const tar = artifact(url.origin, "Hikoo-installer.tar.gz", bytes);
      res.end(JSON.stringify({ version, format: "deb", ...deb, artifacts: [{
        format: "tar.gz", ...tar, signature: tampered ? deb.signature : tar.signature,
      }] }));
      return;
    }
    requests.push(url.pathname);
    res.end(url.pathname.endsWith(".tar.gz") ? bytes : Buffer.from("deb installer"));
  }, true);
  const service = new DesktopUpdateService({ ...options, linuxInstallFormat: "tar.gz", platform: "linux", arch: "x64",
    releasePublicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() });
  const checked = await service.checkForUpdates();
  assert.equal(checked.latest?.downloadUrl, `${options.origin}/Hikoo-installer.tar.gz`);
  assert.equal(checked.latest?.fileSize, bytes.length);
  await assert.rejects(service.downloadVerifiedUpdate(), /Ed25519 release signature/);
  tampered = false;
  const current = await service.checkForUpdates();
  assert.equal(current.downloadState, "idle");
  const downloaded = await service.downloadVerifiedUpdate();
  assert.equal(downloaded.downloadState, "verified");
  assert.deepEqual(await readFile(downloaded.downloadedPath!), bytes);
  assert.deepEqual(requests, ["tar.gz", "/Hikoo-installer.tar.gz", "tar.gz", "/Hikoo-installer.tar.gz"]);
});

test("only verified Linux AppImages are owner-executable", { skip: process.platform === "win32" }, async t => {
  const bytes = Buffer.from("installer");
  const options = await localUpdates(t, (url, _req, res) => {
    const format = url.searchParams.get("format");
    res.end(format ? JSON.stringify({ ...fixtureRelease(url.origin, "0.1.7", bytes), format,
      download_url: `${url.origin}/Hikoo.${format}` }) : bytes);
  }, true);
  for (const linuxInstallFormat of ["tar.gz", "appimage"] as const) {
    const service = new DesktopUpdateService({ ...options, platform: "linux", linuxInstallFormat });
    await service.checkForUpdates();
    const { downloadedPath } = await service.downloadVerifiedUpdate();
    assert.equal((await stat(downloadedPath!)).mode & 0o777, linuxInstallFormat === "appimage" ? 0o700 : 0o600);
  }
});

test("W4-15 a deb-only response keeps release notes and rejects download for a tar.gz install", async t => {
  const requests: string[] = [];
  const options = await localUpdates(t, (url, _req, res) => {
    requests.push(url.pathname);
    const bytes = Buffer.from("installer");
    res.end(JSON.stringify({ ...fixtureRelease(url.origin, "0.1.7", bytes),
      download_url: `${url.origin}/Hikoo.deb`, github_release_url: `${url.origin}/releases/0.1.7`, notes_md: "Release notes",
    }));
  }, true);
  const service = new DesktopUpdateService({ ...options, linuxInstallFormat: "tar.gz", platform: "linux" });
  const state = await service.checkForUpdates();
  assert.equal(state.status, "update-available");
  assert.equal(state.manualChannelUpgradeOnly, true);
  assert.equal(state.installFormat, "tar.gz");
  assert.equal(state.availableFormat, "deb");
  assert.equal(state.latest?.version, "0.1.7");
  assert.equal(state.latest?.githubReleaseUrl, `${options.origin}/releases/0.1.7`);
  assert.equal(state.latest?.notesMd, "Release notes");
  assert.equal(state.latest?.downloadUrl, "");
  await assert.rejects(service.downloadVerifiedUpdate(), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(requests, ["/api/releases/latest"]);
});

test("W4-15 withdrawing the matching artifact cancels a download already in progress", { timeout: 10_000 }, async t => {
  const started = deferred<void>();
  const bytes = Buffer.from("installer");
  let hasArchive = true;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/api/releases/latest") {
      const release = fixtureRelease(url.origin, "0.1.7", bytes);
      res.end(JSON.stringify({ ...release, download_url: `${url.origin}/Hikoo.deb`, artifacts: hasArchive ? [{
        ...release, format: "tar.gz", download_url: `${url.origin}/Hikoo.tar.gz`,
      }] : [] }));
    } else {
      res.writeHead(200).write(bytes.subarray(0, 1));
      started.resolve();
    }
  }, true);
  const service = new DesktopUpdateService({ ...options, platform: "linux", linuxInstallFormat: "tar.gz" });
  await service.checkForUpdates();
  const pending = assert.rejects(service.downloadVerifiedUpdate(), { code: "FAILED_PRECONDITION" });
  await started.promise;
  hasArchive = false;
  const state = await service.checkForUpdates();
  await pending;
  assert.equal(state.manualChannelUpgradeOnly, true);
  assert.equal(state.downloadState, "idle");
  assert.equal(service.getState().downloadedPath, undefined);
  await assert.rejects(service.installAndRestart(), { code: "FAILED_PRECONDITION" });
});

test("update errors log the failing stage and status without signed URLs or proxy credentials", async t => {
  const bytes = Buffer.from("fixture installer");
  const privateRoot = await mkdtemp(join(tmpdir(), "update-log-"));
  const previousConsole = globalThis.console, previousStderr = process.stderr.write;
  configureProcessLogFile(privateRoot, "shell.log");
  t.after(async () => {
    globalThis.console = previousConsole;
    process.stderr.write = previousStderr;
    await rm(privateRoot, { recursive: true, force: true });
  });
  let stage = "check";
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/api/releases/latest") {
      if (stage === "check") return res.writeHead(502).end(JSON.stringify({ message: "untrusted metadata" }));
      return res.end(JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)));
    }
    if (stage === "download") return res.writeHead(503).end();
    res.end(bytes);
  });
  const service = new DesktopUpdateService({
    ...options,
    verifyOsSignature: async () => {
      if (stage === "verify") throw Error("signature rejected for https://updates.example.invalid/app?sig=fixture-signature");
    },
    installAndRestart: async () => {
      throw Error("installer failed after http://fixture-user:fixture-password@proxy.example.invalid");
    },
  });
  assert.equal((await service.checkForUpdates()).status, "error");
  stage = "download";
  assert.equal((await service.checkForUpdates()).status, "update-available");
  await assert.rejects(service.downloadVerifiedUpdate(), { code: "UNAVAILABLE" });
  stage = "verify";
  await assert.rejects(service.downloadVerifiedUpdate(), { code: "FAILED_PRECONDITION" });
  stage = "install";
  assert.equal((await service.downloadVerifiedUpdate()).downloadState, "verified");
  await assert.rejects(service.installAndRestart(), { code: "UNAVAILABLE" });
  const log = await readFile(join(privateRoot, "logs", "shell.log"), "utf8");
  for (const entry of [/Update check failed http=502/, /Update download failed http=503 code=UNAVAILABLE/,
    /Update verify failed code=FAILED_PRECONDITION/, /Update install failed/]) assert.match(log, entry);
  assert.doesNotMatch(log, /untrusted metadata|fixture-signature|fixture-user|fixture-password|https?:\/\//);
});

test("beta 404 falls back once to stable, retains the selected channel, and installs the signed stable release", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("stable installer");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const requests: Array<{ channel: string | null; key: string | null; header: string | undefined }> = [];
  const options = await localUpdates(t, (url, req, res) => {
    if (url.pathname !== "/api/releases/latest") return res.end(bytes);
    const channel = url.searchParams.get("channel");
    requests.push({ channel, key: url.searchParams.get("client_key"), header: req.headers["x-hikoo-client-key"] as string | undefined });
    if (channel === "beta") return res.writeHead(404).end();
    const release = fixtureRelease(url.origin, "0.1.7", bytes);
    const signature = cryptoSign(null, buildReleaseSignaturePayload({
      appCode: "desktop-main", channel: release.channel, version: release.version, os: "macos", arch: "arm64",
    }, release.sha256), privateKey).toString("base64");
    res.end(JSON.stringify({ ...release, signature }));
  });
  const svc = new DesktopUpdateService({
    ...options, releasePublicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    installAndRestart: async (path, release) => {
      assert.equal(release.channel, "stable");
      assert.deepEqual(await readFile(path), bytes);
    },
  });

  const checked = await svc.checkForUpdates({ channel: "beta" });
  assert.deepEqual(requests.map(request => request.channel), ["beta", "stable"]);
  const key = requests[0].key;
  assert.match(key ?? "", /^[0-9a-f]{64}$/);
  assert.ok(requests.every(request => request.key === key && request.header === key));
  assert.equal(checked.status, "update-available");
  assert.equal(checked.channel, "beta");
  assert.equal(checked.latest?.channel, "stable");
  assert.equal(checked.downloadPageUrl, `${options.origin}/download?channel=stable`);
  assert.equal((await svc.downloadVerifiedUpdate()).downloadState, "verified");
  assert.equal((await svc.installAndRestart()).mode, "auto-install");
});

test("beta 404 keeps its preference across failed fallbacks and rejects mismatched release channels", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("installer");
  const queries: string[] = [];
  let beta = 404, stable = 200;
  let releaseChannel: UpdateChannel | undefined = "stable";
  const options = await localUpdates(t, (url, _req, res) => {
    const channel = url.searchParams.get("channel")!;
    queries.push(channel);
    const status = channel === "beta" ? beta : stable;
    res.writeHead(status).end(status === 200
      ? JSON.stringify({ ...fixtureRelease(url.origin, "0.1.7", bytes), channel: releaseChannel }) : undefined);
  });
  const svc = new DesktopUpdateService({ ...options, channel: "beta" });
  assert.equal((await svc.checkForUpdates()).downloadPageUrl, `${options.origin}/download?channel=stable`);

  queries.length = 0;
  stable = 404;
  const missing = await svc.checkForUpdates();
  assert.deepEqual(queries, ["beta", "stable"]);
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.channel, "beta");
  assert.equal(missing.latest, undefined);
  assert.equal(missing.downloadPageUrl, `${options.origin}/download?channel=beta`);

  stable = 503;
  const failedFallback = await svc.checkForUpdates();
  assert.equal(failedFallback.status, "error");
  assert.equal(failedFallback.channel, "beta");
  assert.match(failedFallback.error ?? "", /HTTP 503/);

  queries.length = 0;
  beta = 503;
  const failedBeta = await svc.checkForUpdates();
  assert.equal(failedBeta.status, "error");
  assert.deepEqual(queries, ["beta"]);

  beta = 200;
  assert.equal((await svc.checkForUpdates()).status, "error");
  releaseChannel = undefined;
  assert.equal((await svc.checkForUpdates()).status, "error");
  releaseChannel = "beta";
  assert.equal((await svc.checkForUpdates()).latest?.channel, "beta");
  beta = 404;
  stable = 200;
  assert.equal((await svc.checkForUpdates()).status, "error");
  assert.equal((await svc.checkForUpdates({ channel: "stable" })).status, "error");
  releaseChannel = undefined;
  assert.equal((await svc.checkForUpdates()).latest?.channel, "stable");
});

test("#168 downloads wait for an in-flight check and share the newly discovered installer", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("installer");
  const nextCheck = deferred<ServerResponse>();
  const requestedInstallers: string[] = [];
  let holdCheck = false;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname !== "/api/releases/latest") {
      requestedInstallers.push(url.pathname);
      return res.end(bytes);
    }
    if (holdCheck) return nextCheck.resolve(res);
    res.end(JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)));
  });
  const svc = new DesktopUpdateService(options);
  assert.equal((await svc.checkForUpdates()).latest?.version, "0.1.7");
  holdCheck = true;
  const checking = svc.checkForUpdates();
  const response = await nextCheck.promise;
  const pending = Promise.all([svc.downloadVerifiedUpdate(), svc.downloadVerifiedUpdate()]);
  response.end(JSON.stringify(fixtureRelease(options.origin, "0.1.8", bytes)));
  await checking;
  const [first, second] = await pending;
  assert.deepEqual(requestedInstallers, ["/Hikoo-0.1.8.dmg"]);
  const path = join(options.downloadsDir, "hikoo-updates", "Hikoo-0.1.8.dmg");
  assert.deepEqual([first.downloadedPath, second.downloadedPath], [path, path]);
  assert.equal(await realpath(path), path);
  assert.deepEqual(await readFile(path), bytes);
});

test("#168 a newer release interrupts the old download and cannot install the old package", { timeout: 10_000 }, async t => {
  const oldBytes = Buffer.from("old installer"), newBytes = Buffer.from("new installer");
  const receivedBytes = deferred<void>();
  const firstStream = deferred<ServerResponse>();
  let version = "0.1.7";
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/api/releases/latest") {
      const bytes = version === "0.1.7" ? oldBytes : newBytes;
      return res.end(JSON.stringify(fixtureRelease(url.origin, version, bytes)));
    }
    if (url.pathname === "/Hikoo-0.1.7.dmg") {
      res.write(oldBytes.subarray(0, 1));
      firstStream.resolve(res);
      return;
    }
    res.end(newBytes);
  });
  const installed: string[] = [];
  const svc = new DesktopUpdateService({
    ...options,
    onChange: state => { if (state.downloadState === "downloading" && state.downloadedBytes) receivedBytes.resolve(); },
    installAndRestart: async (_path, release) => { installed.push(release.version); },
  });
  await svc.checkForUpdates();
  const pending = Promise.allSettled([svc.downloadVerifiedUpdate()]);
  const response = await firstStream.promise;
  await receivedBytes.promise;
  version = "0.1.8";
  await svc.checkForUpdates();
  response.end(oldBytes.subarray(1));
  const [oldDownload] = await pending;
  const oldInstall = await svc.installAndRestart().then(() => "started", error => error.code);
  assert.deepEqual({
    download: oldDownload.status === "rejected" ? oldDownload.reason.code : oldDownload.value.downloadState,
    install: oldInstall, installed, latest: svc.getState().latest?.version,
  }, { download: "FAILED_PRECONDITION", install: "FAILED_PRECONDITION", installed: [], latest: "0.1.8" });
  assert.equal(svc.getState().downloadState, "idle");
  assert.deepEqual(await readdir(join(options.downloadsDir, "hikoo-updates")), []);
  await svc.downloadVerifiedUpdate();
  await svc.installAndRestart();
  assert.deepEqual(installed, ["0.1.8"]);
});

test("#168 keeps an active installer through HTTP 503 and a matching check, then rejects a superseded digest", { timeout: 10_000 }, async t => {
  let bytes = Buffer.from("original installer"), checkingStatus = 200;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname !== "/api/releases/latest") return res.end(bytes);
    const release = fixtureRelease(url.origin, "0.1.7", bytes);
    res.writeHead(checkingStatus).end(checkingStatus === 200 ? JSON.stringify({ ...release, sha256: release.sha256.toUpperCase() }) : undefined);
  });
  const verifying = deferred<string>(), resumeVerification = deferred<void>();
  const verifyOsSignature = t.mock.fn(async (path: string) => {});
  verifyOsSignature.mock.mockImplementationOnce(async path => { verifying.resolve(path); await resumeVerification.promise; });
  const svc = new DesktopUpdateService({ ...options, verifyOsSignature });
  await svc.checkForUpdates();
  const oldDownload = svc.downloadVerifiedUpdate();
  const rejected = assert.rejects(oldDownload, { code: "FAILED_PRECONDITION" });
  void rejected.catch(() => {});
  try {
    assert.equal(svc.getState().downloadState, "downloading");
    assert.equal(svc.isDownloadInFlight(), true);
    const partPath = await verifying.promise;
    checkingStatus = 503;
    const transient = await svc.checkForUpdates();
    assert.deepEqual([transient.status, transient.downloadState, transient.latest?.version], ["error", "downloading", "0.1.7"]);
    checkingStatus = 200;
    assert.equal((await svc.checkForUpdates()).downloadState, "downloading");

    bytes = Buffer.from("replacement installer with the same filename");
    assert.equal((await svc.checkForUpdates()).downloadState, "idle");
    const current = await svc.downloadVerifiedUpdate();
    assert.equal(current.downloadState, "verified");
    resumeVerification.resolve();
    await rejected;
    assert.equal(existsSync(partPath), false);
    assert.deepEqual(svc.getState(), current);
    assert.deepEqual(await readFile(current.downloadedPath!), bytes);
    assert.deepEqual(await readdir(join(options.downloadsDir, "hikoo-updates")), ["Hikoo-0.1.7.dmg"]);
  } finally {
    resumeVerification.resolve();
  }
});

test("#168 switching channels cancels the old HTTP response and outstanding metadata check", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("installer");
  const streaming = deferred<void>(), streamClosed = deferred<boolean>();
  const checkingStable = deferred<void>(), stableClosed = deferred<boolean>();
  let holdStable = false;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname === "/stable/Hikoo-0.1.7.dmg") {
      res.once("close", () => streamClosed.resolve(res.writableFinished));
      res.write(bytes.subarray(0, 1));
      streaming.resolve();
      return;
    }
    if (url.pathname !== "/api/releases/latest") return res.end(bytes);
    const channel = url.searchParams.get("channel") === "beta" ? "beta" : "stable";
    if (channel === "stable" && holdStable) {
      res.once("close", () => stableClosed.resolve(res.writableFinished));
      checkingStable.resolve();
      return;
    }
    res.end(JSON.stringify(fixtureRelease(`${url.origin}/${channel}`, "0.1.7", bytes, channel)));
  });
  const svc = new DesktopUpdateService(options);
  await svc.checkForUpdates();
  const rejected = assert.rejects(svc.downloadVerifiedUpdate(), { code: "FAILED_PRECONDITION" });
  await streaming.promise;
  holdStable = true;
  const oldCheck = svc.checkForUpdates();
  await checkingStable.promise;
  const switching = svc.checkForUpdates({ channel: "beta" });
  assert.equal(svc.getState().latest, undefined);
  assert.equal((await switching).latest?.channel, "beta");
  await oldCheck;
  await rejected;
  assert.deepEqual(await Promise.all([streamClosed.promise, stableClosed.promise]), [false, false]);
  assert.deepEqual([svc.getState().channel, svc.getState().downloadState], ["beta", "idle"]);
  assert.deepEqual(await readdir(join(options.downloadsDir, "hikoo-updates")), []);

  assert.equal((await svc.downloadVerifiedUpdate()).downloadState, "verified");
  holdStable = false;
  const stable = await svc.checkForUpdates({ channel: "stable" });
  assert.deepEqual([stable.latest?.channel, stable.downloadState, stable.downloadedPath], ["stable", "idle", undefined]);
  await assert.rejects(svc.openDownloadedUpdate(), { code: "FAILED_PRECONDITION" });
  assert.throws(() => svc.revealDownloadedUpdate(), { code: "FAILED_PRECONDITION" });
});

test("#168 rechecks the advertised installer after rehashing the cached file", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("installer");
  const checkResponse = deferred<ServerResponse>();
  let holdCheck = false;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname !== "/api/releases/latest") return res.end(bytes);
    if (holdCheck) return checkResponse.resolve(res);
    res.end(JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)));
  });
  const install = t.mock.fn(async () => {});
  const svc = new DesktopUpdateService({ ...options, installAndRestart: install });
  await svc.checkForUpdates();
  const { downloadedPath } = await svc.downloadVerifiedUpdate();
  assert.ok(downloadedPath);

  const reading = deferred<void>(), finishReading = deferred<void>();
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const open = fs.open;
  const observedOpen = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    if (args[0] === downloadedPath) { reading.resolve(); await finishReading.promise; }
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { finishReading.resolve(); observedOpen.mock.restore(); syncBuiltinESMExports(); });
  holdCheck = true;
  const check = svc.checkForUpdates();
  const response = await checkResponse.promise;
  const rejected = assert.rejects(svc.installAndRestart(), { code: "FAILED_PRECONDITION" });
  await reading.promise;
  const latest = fixtureRelease(options.origin, "0.1.7", Buffer.from("updated installer bytes"));
  response.end(JSON.stringify(latest));
  await check;
  finishReading.resolve();
  await rejected;
  assert.equal(install.mock.callCount(), 0);
  assert.equal(svc.getState().latest?.sha256, latest.sha256);
  assert.equal(svc.getState().downloadState, "idle");
  assert.deepEqual([svc.getState().installState, svc.getState().installError], ["idle", undefined]);
});

for (const status of [200, 503]) {
  test(`W0-B01 installer waits for the pending HTTP ${status} check after the disk digest is ready`, { timeout: 10_000 }, async t => {
    const bytes = Buffer.from("installer A");
    const checkResponse = deferred<ServerResponse>();
    let holdCheck = false;
    const options = await localUpdates(t, (url, _req, res) => {
      if (url.pathname !== "/api/releases/latest") return res.end(bytes);
      if (holdCheck) return checkResponse.resolve(res);
      res.end(JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)));
    });
    const handoffs: string[] = [];
    const svc = new DesktopUpdateService({
      ...options,
      installAndRestart: async (_path, release) => { handoffs.push(release.version); },
    });
    await svc.checkForUpdates();
    const { downloadedPath } = await svc.downloadVerifiedUpdate();
    assert.ok(downloadedPath);

    const hashed = deferred<void>();
    const verifier = svc as unknown as { verifyCachedInstaller(path: string, sha256: string): Promise<void> };
    const verify = verifier.verifyCachedInstaller.bind(svc);
    t.mock.method(verifier, "verifyCachedInstaller", async (path: string, sha256: string) => {
      assert.equal(path, downloadedPath);
      await verify(path, sha256);
      hashed.resolve();
    });

    holdCheck = true;
    const check = svc.checkForUpdates();
    const response = await checkResponse.promise;
    const installing = svc.installAndRestart().then(result => result.mode, error => error.code);
    await hashed.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const beforeCheck = [...handoffs];
    const next = fixtureRelease(options.origin, "0.1.8", Buffer.from("installer B"));
    response.writeHead(status).end(status === 200 ? JSON.stringify(next) : undefined);
    await check;
    const result = await installing;
    assert.deepEqual({ beforeCheck, handoffs, result, latest: svc.getState().latest?.version }, status === 200
      ? { beforeCheck: [], handoffs: [], result: "FAILED_PRECONDITION", latest: "0.1.8" }
      : { beforeCheck: [], handoffs: ["0.1.7"], result: "auto-install", latest: "0.1.7" });
    assert.equal(svc.getState().installState, status === 200 ? "idle" : "installing");
  });
}

test("W0-B02 an install error belongs to its installer and is cleared before another release is downloaded", { timeout: 10_000 }, async t => {
  const bytes = Buffer.from("installer");
  let version = "0.1.7", status = 200;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname !== "/api/releases/latest") return res.end(bytes);
    res.writeHead(status).end(status === 200 ? JSON.stringify(fixtureRelease(url.origin, version, bytes)) : undefined);
  });
  const svc = new DesktopUpdateService({ ...options, installAndRestart: async () => { throw unavailable("handoff failed"); } });
  await svc.checkForUpdates();
  await svc.downloadVerifiedUpdate();
  const failing = svc.installAndRestart();
  const started = svc.getState().installState;
  await assert.rejects(failing, { code: "UNAVAILABLE" });
  status = 503;
  const sameRelease = await svc.checkForUpdates();
  assert.deepEqual([sameRelease.installState, sameRelease.installError], ["error", "handoff failed"]);

  status = 200;
  version = "0.1.8";
  const replacement = await svc.checkForUpdates();
  const downloaded = await svc.downloadVerifiedUpdate();
  status = 503;
  const transient = await svc.checkForUpdates();
  assert.deepEqual([replacement, downloaded, transient].map(state =>
    [state.latest?.version, state.downloadState, state.installState, state.installError]), [
    ["0.1.8", "idle", "idle", undefined], ["0.1.8", "verified", "idle", undefined], ["0.1.8", "verified", "idle", undefined],
  ]);
  assert.equal(transient.status, "error");
  assert.equal(started, "installing");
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

test("Windows update checks Authenticode and only accepts NotSigned with verified Ed25519 on an unsigned baseline", async t => {
  const payload = Buffer.from("Windows release fixture");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const release = { appCode: "desktop-main", channel: "stable", version: "0.1.7", os: "windows", arch: "x64" } as const;
  const digest = createHash("sha256").update(payload).digest("hex");
  const signature = cryptoSign(null, buildReleaseSignaturePayload(release, digest), privateKey).toString("base64");
  let servedSignature: string | undefined;
  const options = await localUpdates(t, (url, _req, res) => {
    if (url.pathname !== "/api/releases/latest") return res.end(payload);
    res.end(JSON.stringify({
      ...fixtureRelease(url.origin, release.version, payload),
      app_code: release.appCode, os: release.os, arch: release.arch,
      download_url: url.origin + "/Hikoo-win32-x64-setup.exe", signature: servedSignature,
    }));
  });

  const cases: {
    title: string;
    status: string;
    accepted: boolean;
    requireWindowsAuthenticode?: boolean;
    withoutKey?: boolean;
    invalidSignature?: boolean;
    publicKeyProblem?: "missing" | "invalid";
  }[] = [
    { title: "signed update on an unsigned baseline", status: "Valid", accepted: true },
    { title: "signed update on a signed baseline", status: "Valid", requireWindowsAuthenticode: true, accepted: true },
    { title: "unsigned update with verified Ed25519", status: "NotSigned", accepted: true },
    { title: "unsigned update without Ed25519", status: "NotSigned", withoutKey: true, accepted: false },
    { title: "unsigned update with invalid Ed25519", status: "NotSigned", invalidSignature: true, accepted: false },
    { title: "unsigned update would downgrade signed baseline", status: "NotSigned", requireWindowsAuthenticode: true, accepted: false },
    ...[false, true].flatMap(requireWindowsAuthenticode =>
      (["missing", "invalid"] as const).map(publicKeyProblem => ({
        title: "native Valid with a " + publicKeyProblem + " public key on " +
          (requireWindowsAuthenticode ? "signed" : "unsigned") + " baseline",
        status: "Valid", requireWindowsAuthenticode, publicKeyProblem, accepted: false,
      }))),
    ...["HashMismatch", "NotTrusted", "Incompatible", "UnknownError", "", "command failed"].flatMap(status =>
      [false, true].map(requireWindowsAuthenticode => ({
        title: (status || "empty status") + " on " + (requireWindowsAuthenticode ? "signed" : "unsigned") + " baseline",
        status, requireWindowsAuthenticode, accepted: false,
      }))),
  ];
  for (const fixture of cases) {
    await t.test(fixture.title, async t => {
      servedSignature = fixture.withoutKey ? undefined : fixture.invalidSignature ? "invalid" : signature;
      const run = t.mock.fn(async (file: string, args: string[]) => {
        assert.equal(file, "powershell");
        assert.ok(args.at(-1)?.includes("Get-AuthenticodeSignature"));
        assert.match(args.at(-1) ?? "", /\.exe'/);
        if (fixture.status === "command failed") throw new Error(fixture.status);
        return { stdout: fixture.status + "\r\n", stderr: "" };
      });
      const svc = new DesktopUpdateService({
        ...options, platform: "win32", arch: "x64",
        downloadsDir: join(options.downloadsDir, fixture.title),
        releasePublicKeyPem: fixture.publicKeyProblem === "invalid" ? "invalid fixture public key"
          : fixture.withoutKey || fixture.publicKeyProblem === "missing" ? undefined : pem,
        // Packaged builds require the release signature even without a usable public key.
        requireSignature: fixture.publicKeyProblem ? true : undefined,
        requireWindowsAuthenticode: fixture.requireWindowsAuthenticode,
        verifyNativeSignature: true,
        verifyOsSignature: (path, platform, allowUnsigned) => verifyNativeInstallerSignature(path, platform, allowUnsigned, run),
      });
      await svc.checkForUpdates();
      if (fixture.accepted) {
        const state = await svc.downloadVerifiedUpdate();
        assert.equal(state.downloadState, "verified");
        assert.deepEqual(await readFile(state.downloadedPath!), payload);
      } else {
        await assert.rejects(svc.downloadVerifiedUpdate(), fixture.invalidSignature || fixture.publicKeyProblem
          ? /Ed25519/ : /OS code-signature/);
        assert.equal(svc.getState().downloadedPath, undefined);
      }
      assert.equal(run.mock.callCount(), fixture.invalidSignature || fixture.publicKeyProblem ? 0 : 1);
    });
  }
});

test("macOS native verification still requires Ed25519 and invokes Gatekeeper for a DMG", async t => {
  const bytes = Buffer.from("unsigned DMG fixture");
  const options = await localUpdates(t, (url, _req, res) => {
    res.end(url.pathname === "/api/releases/latest" ? JSON.stringify(fixtureRelease(url.origin, "0.1.7", bytes)) : bytes);
  });
  const service = new DesktopUpdateService({ ...options, verifyNativeSignature: true });
  await service.checkForUpdates();
  await assert.rejects(service.downloadVerifiedUpdate(), /Ed25519 release signature/);
  const run = t.mock.fn(async (file: string, args: string[]) => {
    assert.equal(file, "/usr/sbin/spctl");
    assert.ok(args.includes("context:primary-signature"));
    throw new Error("Gatekeeper rejection");
  });
  await assert.rejects(verifyNativeInstallerSignature("fixture.dmg", "darwin", true, run), /Gatekeeper rejection/);
  assert.equal(run.mock.callCount(), 1);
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
