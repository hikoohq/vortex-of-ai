import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, readlink, rename, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { normalizeScenarioRef, resolvePlatformEndpoint } from "@hikoo-core/ai-law-contracts";
import {
  PLATFORM_CALLBACK_PATH,
  PLATFORM_CONTRIBUTION_CALLBACK_PATH,
  PlatformAccountGateway,
  resolveAnchoredIntakeTarget,
  writeConfinedResponseFile,
} from "../platform-auth.js";
import { readConfinedBodyFile } from "../fs-confinement.js";
import { RequiredDownloadProxyError } from "../public-download.js";
import { openExternalBrowser } from "../launchers.js";
import { SecretVault } from "../vault.js";
import { listenLoopback, temporaryDirectory } from "./daemon-fixture.js";

const marketCaller = { callerKind: "plugin", callerId: "hikoo.market", callerPrivileges: ["market"] } as const;
const evalCaller = { callerKind: "plugin", callerId: "hikoo.evaluation", callerPrivileges: ["evaluation"] } as const;
const pathCaller = { callerKind: "plugin", callerId: "hikoo.path-of-ai", callerPrivileges: ["identity-auth"] } as const;
const getMe = { endpoint: "market.me" } as const;
const scenarioId = "8a0e3a3a-69e0-4a3f-b72b-c09673daf444";
const frozenDigest = "a".repeat(64);
const frozenVersion = `/api/eval/private-scenarios/${scenarioId}?version=1.0.0&content_sha256=${frozenDigest}`;

function callbackStatus(url: URL, host: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    request(url, { headers: { host }, agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    }).once("error", reject).end();
  });
}

test("L0 resolvePlatformEndpoint and normalizeScenarioRef enforce strict contracts", () => {
  assert.deepEqual(
    resolvePlatformEndpoint("market.taxonomy", undefined, { include: "identity_targets" }).path,
    "/api/market/taxonomy?include=identity_targets",
  );
  assert.throws(() => resolvePlatformEndpoint("market.taxonomy", undefined, { include: "other" }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => resolvePlatformEndpoint("admin.sync"), { code: "FORBIDDEN" });
  assert.throws(() => resolvePlatformEndpoint("eval.runs.get", { runId: "../etc" }), { code: "INVALID_ARGUMENT" });
  assert.equal(
    resolvePlatformEndpoint("eval.assessmentPackage", undefined, {
      id: "scenarios/shift-handoff",
      commit_sha: "b".repeat(40),
      version: "1.0.0",
    }).path,
    `/api/eval/assessment-package?id=scenarios%2Fshift-handoff&commit_sha=${"b".repeat(40)}&version=1.0.0`,
  );
  assert.throws(() => resolvePlatformEndpoint("eval.assessmentPackage", undefined, {
    id: "skills/not-eval",
    commit_sha: "b".repeat(40),
  }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(
    normalizeScenarioRef({ id: "scenarios/check", version: "1.0.0", commit: "a".repeat(40), prNumber: 12 }),
    { id: "scenarios/check", version: "1.0.0", commit: "a".repeat(40), prNumber: 12 },
  );
  assert.equal(normalizeScenarioRef({ id: "../escape" }), undefined);
  assert.equal(normalizeScenarioRef({ id: "scenarios/check", prUrl: "javascript:alert(1)" }), undefined);
});

test("Linux browser exit failure releases the login listener and allows retry", {
  skip: process.platform === "win32", timeout: 10_000,
}, async t => {
  const home = await temporaryDirectory(t, "browser-failure-"), vault = await SecretVault.open(home);
  await writeFile(join(home, "xdg-open"), "#!/bin/sh\nexit 9\n", { mode: 0o700 });
  let port: string, failed!: () => void;
  const failure = new Promise<void>(resolve => { failed = resolve; });
  const gateway = new PlatformAccountGateway({ home, vault, origin: "https://platform.example.invalid",
    allowedMarket: () => true,
    async openBrowser(address, monitor) {
      port = new URL(address).searchParams.get("port")!;
      assert.equal((await openExternalBrowser(address, { platform: "linux", env: { PATH: home }, monitor })).code, 0);
    },
    emit(event) { if (event.reason === "LOGIN_FAILED") failed(); },
  });
  t.after(() => gateway.dispose());
  await gateway.start(marketCaller);
  await failure;
  const status = gateway.status(marketCaller);
  assert.deepEqual([status.state, status.flowId], ["logged-out", undefined]);
  await assert.rejects(callbackStatus(new URL("http://127.0.0.1:" + port!), "localhost"), { code: "ECONNREFUSED" });
  await gateway.start(marketCaller);
  assert.equal(gateway.cancel(marketCaller).cancelled, true);
});

test("platform requests fail closed when the required egress proxy is unavailable", async t => {
  const vault = await SecretVault.open(await temporaryDirectory(t, "platform-egress-"));
  const unavailable = new RequiredDownloadProxyError(new Error("Configured proxy is unavailable"));
  const proxyFor = t.mock.fn(async () => { throw unavailable; });
  const options = { vault, origin: "https://platform.example.invalid", proxyFor };
  const gateway = new PlatformAccountGateway(options);
  await assert.rejects(gateway.request({ endpoint: "eval.judge.latest" }, evalCaller), error => error === unavailable);
  assert.equal(proxyFor.mock.callCount(), 1);
});

test("platform account gateway enforces privilege-scoped named endpoints, PKCE, refresh rotation, and logout", async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const vault = await SecretVault.open(home);
  let challenge = "", callbackPort = "", refreshes = 0;
  let credentialsExpired = false;
  let slowResponse: (() => void) | undefined;
  let requestStarted: (() => void) | undefined;
  const code = "a".repeat(64);
  const server = createServer(async (req, res) => {
    const raw = await text(req);
    const token = (access: string) => JSON.stringify({
      access_token: access, refresh_token: "refresh", expires_in: 7200, user: { id: "alice" },
    });
    if (req.url === "/api/auth/desktop/token") {
      const grant = JSON.parse(raw);
      const digest = createHash("sha256").update(grant.code_verifier).digest("base64url");
      if (grant.code !== code || String(grant.port) !== callbackPort || digest !== challenge) {
        res.writeHead(400).end(); return;
      }
      res.end(token("original"));
    } else if (req.url === "/api/market/contributions/d1/authorize") {
      const { loopback_port, desktop_state } = JSON.parse(raw);
      const callback = new URL(PLATFORM_CONTRIBUTION_CALLBACK_PATH, "http://127.0.0.1:" + loopback_port);
      callback.search = new URLSearchParams({ state: desktop_state, draft_id: "d1", authorization: "ready" }).toString();
      res.end(JSON.stringify({ authorization_url: callback.href }));
    } else if (req.url === "/api/auth/refresh" && JSON.parse(raw).refresh_token === "refresh") {
      refreshes++;
      if (credentialsExpired) res.writeHead(401).end();
      else res.end(token("rotated"));
    } else if (req.url === "/api/me" && (credentialsExpired || req.headers.authorization === "Bearer original")) {
      res.writeHead(401).end();
    } else if (req.url === "/api/me" && req.headers.authorization === "Bearer rotated") {
      if (requestStarted) {
        requestStarted();
        await new Promise<void>(resolve => { slowResponse = resolve; });
      }
      res.end('{"id":"alice"}');
    } else if (req.url === frozenVersion && req.headers.authorization === "Bearer rotated") {
      res.end('{"scenario":"frozen"}');
    } else if (req.url === "/api/eval/runs" && req.headers.authorization === "Bearer rotated") {
      res.writeHead(201).end(raw);
    } else if (req.url === "/api/eval/private-scenarios" && req.method === "POST" && req.headers.authorization === "Bearer rotated") {
      res.writeHead(201).end(raw);
    } else if (req.url === `/api/eval/assessment-package?id=scenarios%2Fshift-handoff&commit_sha=${"b".repeat(40)}&version=1.0.0` && !req.headers.authorization) {
      res.end('{"id":"scenarios/shift-handoff","version":"1.0.0","files":[]}');
    } else {
      res.writeHead(404).end();
    }
  });
  t.after(() => slowResponse?.());
  const origin = await listenLoopback(t, server);
  const gateway = new PlatformAccountGateway({
    home,
    vault,
    origin,
    allowedMarket: caller => caller.callerId === marketCaller.callerId,
    allowedEvaluation: caller => caller.callerId === evalCaller.callerId,
    async openBrowser(address) {
      const url = new URL(address);
      if (url.pathname === PLATFORM_CONTRIBUTION_CALLBACK_PATH) {
        assert.equal(await callbackStatus(url, "invalid.example:" + url.port), 403);
        assert.equal(await callbackStatus(url, "LOCALHOST:" + url.port), 200);
        return;
      }
      const params = url.searchParams;
      assert.equal(params.get("code_challenge_method"), "S256");
      callbackPort = params.get("port")!;
      challenge = params.get("code_challenge")!;
      const callback = new URL(PLATFORM_CALLBACK_PATH, "http://127.0.0.1:" + callbackPort);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", "incorrect");
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set("state", params.get("state")!);
      assert.equal(await callbackStatus(callback, "invalid.example:" + callbackPort), 403);
      assert.equal((await fetch(callback)).status, 200);
    },
  });
  t.after(() => gateway.dispose());
  assert.throws(() => gateway.status({ callerKind: "plugin", callerId: "other" }), { code: "FORBIDDEN" });
  assert.throws(() => gateway.status(pathCaller), { code: "FORBIDDEN" });
  assert.equal(gateway.status(evalCaller).state, "logged-out");
  // Public anonymous eval endpoint works without sign-in for evaluation privilege, never for market privilege.
  const assessmentPkgReq = {
    endpoint: "eval.assessmentPackage",
    query: { id: "scenarios/shift-handoff", commit_sha: "b".repeat(40), version: "1.0.0" },
  } as const;
  await assert.rejects(gateway.request(assessmentPkgReq, marketCaller), { code: "FORBIDDEN" });
  assert.deepEqual(
    await gateway.request(assessmentPkgReq, evalCaller),
    { status: 200, body: { id: "scenarios/shift-handoff", version: "1.0.0", files: [] } },
  );
  await assert.rejects(gateway.request(getMe, marketCaller), { code: "FAILED_PRECONDITION" });
  await gateway.start(marketCaller);
  assert.equal(gateway.status(marketCaller).user?.id, "alice");
  assert.equal(gateway.status(evalCaller).user?.id, "alice");

  const responses = await Promise.all([gateway.request(getMe, marketCaller), gateway.request(getMe, marketCaller)]);
  assert.deepEqual(responses.map(response => response.body), [{ id: "alice" }, { id: "alice" }]);
  assert.equal(refreshes, 1);

  // Strict cross-privilege isolation: market cannot call eval.* and evaluation cannot call market.*
  const frozenReq = {
    endpoint: "eval.privateScenarios.get",
    pathParams: { scenarioId },
    query: { version: "1.0.0", content_sha256: frozenDigest },
    expectedUserId: "alice",
  } as const;
  await assert.rejects(gateway.request(frozenReq, marketCaller), { code: "FORBIDDEN" });
  await assert.rejects(gateway.request(getMe, evalCaller), { code: "FORBIDDEN" });
  assert.deepEqual((await gateway.request(frozenReq, evalCaller)).body, { scenario: "frozen" });

  const draft = { endpoint: "eval.runs.create", expectedUserId: "alice", body: { visibility: "private" } } as const;
  await assert.rejects(gateway.request({ ...draft, expectedUserId: "bob" }, evalCaller), { code: "FAILED_PRECONDITION" });
  await assert.rejects(gateway.request({ ...draft, body: {} }, evalCaller), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await gateway.request(draft, evalCaller), { status: 201, body: draft.body });
  await assert.rejects(gateway.request(draft, pathCaller), { code: "FORBIDDEN" });
  await assert.rejects(gateway.request(draft, marketCaller), { code: "FORBIDDEN" });
  assert.deepEqual(
    await gateway.request({ endpoint: "eval.privateScenarios.sync", expectedUserId: "alice", body: { slug: "s1" } }, evalCaller),
    { status: 201, body: { slug: "s1" } },
  );
  await assert.rejects(gateway.request({ endpoint: "internal.sync" }, marketCaller), { code: "FORBIDDEN" });
  await assert.rejects(gateway.authorizeContribution({ draftId: "d1" }, evalCaller), { code: "FORBIDDEN" });
  assert.equal((await gateway.authorizeContribution({ draftId: "d1" }, marketCaller)).status, 200);

  credentialsExpired = true;
  await assert.rejects(gateway.request(getMe, marketCaller), { code: "FAILED_PRECONDITION" });
  assert.equal(vault.oauthHas("market", "official"), false);
  credentialsExpired = false;
  await gateway.start(evalCaller);
  await gateway.request(getMe, marketCaller);

  const received = new Promise<void>(resolve => { requestStarted = resolve; });
  const late = assert.rejects(gateway.request(getMe, marketCaller), { code: "FAILED_PRECONDITION" });
  await received;
  await gateway.logout(marketCaller);
  slowResponse!();
  await late;
  assert.equal(vault.oauthHas("market", "official"), false);
});

test("confined writer publishes receipt for the exact file and cleans up an invalidated session", async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const dir = join(home, "cache", "market", "intake");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "response.json");
  const original = Buffer.from('{"previous":true}');
  const payload = Buffer.from('{"private":true}');
  await writeFile(path, original);
  const target = await resolveAnchoredIntakeTarget(home, path, true);
  t.after(() => target.dirHandle?.close());

  let checks = 0;
  await assert.rejects(writeConfinedResponseFile(target, payload, 1024, () => {
    if (++checks === 2) {
      assert.ok(readdirSync(dir).some(name => /^\.market-resp-.*\.tmp$/.test(name)));
      throw new Error("SESSION_CHANGED");
    }
  }), /SESSION_CHANGED/);
  assert.deepEqual(await readdir(dir), ["response.json"]);
  assert.deepEqual(await readFile(path), original);

  const delivered = await writeConfinedResponseFile(target, payload, 1024, () => {});
  const file = await stat(path, { bigint: true });
  assert.deepEqual(delivered, {
    written: payload.length, dev: file.dev, ino: file.ino, sha256: createHash("sha256").update(payload).digest("hex"),
  });
  if (process.platform !== "win32") assert.equal(file.mode & 0o777n, 0o600n);
  assert.deepEqual(await readFile(path), payload);
  assert.deepEqual(await readConfinedBodyFile(home, path, payload.length), payload);
  await assert.rejects(readConfinedBodyFile(home, path, payload.length - 1), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await readdir(dir), ["response.json"]);
});

test("confined writer rejects a directory switch, a symlink target and an oversized response", async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const intake = join(home, "cache", "market", "intake");
  const dir = join(intake, "request");
  const moved = join(intake, "moved");
  const outside = join(home, "outside");
  const path = join(dir, "response.json");
  const outsideFile = join(outside, "response.json");
  await mkdir(dir, { recursive: true });
  await mkdir(outside);
  await writeFile(path, "original");
  await writeFile(outsideFile, "outside");
  const target = await resolveAnchoredIntakeTarget(home, path, true);
  t.after(() => target.dirHandle?.close());
  const payload = Buffer.from("new response");

  await assert.rejects(writeConfinedResponseFile(target, payload, payload.length - 1, () => {}), { code: "UNAVAILABLE" });
  assert.deepEqual(await readdir(dir), ["response.json"]);
  assert.equal(await readFile(path, "utf8"), "original");
  await assert.rejects(writeConfinedResponseFile(target, payload, 1024, () => {}, {
    async beforePublish() {
      await rename(dir, moved);
      await symlink(outside, dir, process.platform === "win32" ? "junction" : "dir");
    },
  }), { code: "FORBIDDEN" });
  assert.deepEqual(await readdir(moved), ["response.json"]);
  assert.deepEqual(await readdir(outside), ["response.json"]);
  assert.equal(await readFile(join(moved, "response.json"), "utf8"), "original");
  assert.equal(await readFile(outsideFile, "utf8"), "outside");

  const symlinkPath = join(moved, "linked.json");
  const linkedTarget = await resolveAnchoredIntakeTarget(home, symlinkPath, true);
  t.after(() => linkedTarget.dirHandle?.close());
  await symlink(outsideFile, symlinkPath, "file");
  await assert.rejects(writeConfinedResponseFile(linkedTarget, payload, 1024, () => {}), { code: "FORBIDDEN" });
  assert.equal(await readlink(symlinkPath), outsideFile);
  assert.equal(await readFile(outsideFile, "utf8"), "outside");
  assert.deepEqual((await readdir(moved)).sort(), ["linked.json", "response.json"]);
});

test("confined writer does not overwrite a response created by another in-flight writer", async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const path = join(home, "cache", "market", "intake", "response.json");
  const [first, second] = await Promise.all([
    resolveAnchoredIntakeTarget(home, path, true),
    resolveAnchoredIntakeTarget(home, path, true),
  ]);
  t.after(async () => { await first.dirHandle?.close(); await second.dirHandle?.close(); });
  await assert.rejects(writeConfinedResponseFile(first, Buffer.from("loser"), 1024, () => {}, {
    async beforePublish() {
      await writeConfinedResponseFile(second, Buffer.from("winner"), 1024, () => {});
    },
  }), { code: "FORBIDDEN" });
  assert.equal(await readFile(path, "utf8"), "winner");
  assert.deepEqual(await readdir(first.dir), ["response.json"]);
});

test("confined writer keeps the primary error and zeroes a temporary file in a read-only directory", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const dir = join(home, "cache", "market", "intake");
  const path = join(dir, "response.json");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(path, "previous response");
  const target = await resolveAnchoredIntakeTarget(home, path, true);
  t.after(() => target.dirHandle?.close());

  const primary = new Error("SESSION_CHANGED");
  let checks = 0;
  try {
    await assert.rejects(writeConfinedResponseFile(target, Buffer.from("new response"), 1024, () => {
      if (++checks === 2) {
        chmodSync(dir, 0o500);
        throw primary;
      }
    }), error => error === primary);
    const entries = await readdir(dir);
    const temporary = entries.filter(name => /^\.market-resp-.*\.tmp$/.test(name));
    assert.equal(temporary.length, 1);
    assert.deepEqual(entries.sort(), [temporary[0], "response.json"]);
    assert.equal((await stat(join(dir, temporary[0]))).size, 0);
    assert.equal(await readFile(path, "utf8"), "previous response");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("confined writer zeroes its temporary file when the destination directory moves after writing", {
  skip: process.platform === "win32",
}, async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const dir = join(home, "cache", "market", "intake", "request");
  const relocated = join(dir, "..", "relocated");
  const path = join(dir, "response.json");
  await mkdir(dir, { recursive: true });
  await writeFile(path, "previous response");
  const target = await resolveAnchoredIntakeTarget(home, path, true);
  t.after(() => target.dirHandle?.close());

  let checks = 0;
  let temporary: string | undefined;
  await assert.rejects(writeConfinedResponseFile(target, Buffer.from("new response"), 1024, () => {
    if (++checks === 2) {
      temporary = readdirSync(dir).find(name => /^\.market-resp-.*\.tmp$/.test(name));
      assert.ok(temporary);
      renameSync(dir, relocated);
      mkdirSync(dir);
      writeFileSync(path, "replacement response");
      writeFileSync(join(dir, temporary), "replacement fixture");
    }
  }), { code: "FORBIDDEN" });

  assert.ok(temporary);
  assert.equal(await readFile(join(relocated, "response.json"), "utf8"), "previous response");
  assert.equal((await stat(join(relocated, temporary))).size, 0);
  assert.deepEqual((await readdir(dir)).sort(), [temporary, "response.json"]);
  assert.equal(await readFile(path, "utf8"), "replacement response");
  assert.equal(await readFile(join(dir, temporary), "utf8"), "replacement fixture");
});

test("confined writer cleans up its temporary file when exclusive publication loses to a peer", {
  skip: process.platform === "win32",
}, async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const path = join(home, "cache", "market", "intake", "response.json");
  const target = await resolveAnchoredIntakeTarget(home, path, true);
  t.after(() => target.dirHandle?.close());
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const nativeLink = fs.linkSync;
  const link = t.mock.method(fs, "linkSync", (...[source, destination]: Parameters<typeof nativeLink>) => {
    assert.equal(destination, target.filePath);
    const peer = spawnSync(process.execPath, ["-e",
      'require("node:fs").writeFileSync(process.argv[1], "peer response", { flag: "wx" });', path],
    { encoding: "utf8" });
    assert.ifError(peer.error);
    assert.equal(peer.status, 0, peer.stderr);
    nativeLink(source, destination);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(writeConfinedResponseFile(target, Buffer.from("our response"), 1024, () => {}), { code: "FORBIDDEN" });
    assert.equal(link.mock.callCount(), 1);
    assert.equal(await readFile(path, "utf8"), "peer response");
    assert.deepEqual(await readdir(target.dir), ["response.json"]);
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }
});
