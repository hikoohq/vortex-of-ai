import * as assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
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
import { RequiredDownloadProxyError } from "../public-download.js";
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

test("confined writer verifies its open file and reports an unconfirmed rollback", async t => {
  const home = await temporaryDirectory(t, "throne-platform-");
  const dir = join(home, "cache", "market", "intake");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  async function target(name: string) {
    const file = await resolveAnchoredIntakeTarget(home, join(dir, name), true);
    t.after(() => file.dirHandle?.close());
    return file;
  }
  const payload = Buffer.from('{"private":true}');
  const received = await target("delivered.json");
  const delivered = await writeConfinedResponseFile(received, payload, 1024, () => {});
  assert.equal(delivered.sha256, createHash("sha256").update(payload).digest("hex"));
  assert.deepEqual(await readFile(received.filePath), payload);
  const original = await target("rollback.json");
  const heldFile = join(dir, "original.json");
  let valid = true;
  const sessionChanged = () => { if (!valid) throw new Error("SESSION_CHANGED"); };
  await assert.rejects(writeConfinedResponseFile(original, payload, 1024, sessionChanged, {
    async afterCommit() {
      await rename(original.filePath, heldFile);
      await writeFile(original.filePath, "user replacement");
      valid = false;
    },
  }), { details: { rollback: { verifiedZero: true, truncated: true, cleaned: false, retained: ["rollback.json"], reason: "PENDING_NAME_RETAINED_ZERO_BYTES" } } });
  assert.equal((await readFile(heldFile)).length, 0);
  assert.equal(await readFile(original.filePath, "utf8"), "user replacement");
  assert.deepEqual(await readFile(received.filePath), payload);

  const pending = await target("interrupted.json");
  let writer: ChildProcess | undefined;
  await assert.rejects(writeConfinedResponseFile(pending, payload, 1024, () => {}, {
    onChildSpawned(child) { writer = child; },
    afterCommit() { writer!.kill("SIGKILL"); throw new Error("SESSION_CHANGED"); },
  }), { details: { rollback: { truncated: false, verifiedZero: false, cleaned: false, retained: ["interrupted.json"], reason: "MISSING_ROLLBACK_RECEIPT" } } });
});
