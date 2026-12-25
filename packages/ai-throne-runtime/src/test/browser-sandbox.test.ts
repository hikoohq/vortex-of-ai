import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { promisify } from "node:util";
import { probeWorkspaceSeatbelt, readGroup, readWorkspaceFile, workspacePaths, writeGroup, writeResource,
  writeWorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { NetworkService } from "../network-service.js";
import { resolveSessionSandbox } from "../session-helpers.js";
import { listenLoopback, setTestEnv } from "./daemon-fixture.js";
import { setupSessions, written } from "./session-fixture.js";

const browser = { kind: "mcp", id: "headless-browser" } as const;
const execute = promisify(execFile);

async function confirmBrowser(f: Awaited<ReturnType<typeof setupSessions>>) {
  await writeResource(f.home, "mcp", browser.id, { command: process.execPath, args: ["@playwright/mcp"] });
  const params = { harnessId: "local", mcpId: browser.id };
  await f.core("mcp.confirm", { ...params, ...await f.core<{ digest: string }>("mcp.preview", params) });
}

function throughProxy(proxy: string, target: string) {
  return new Promise<{ status?: number; denied?: string | string[]; body: string }>((resolve, reject) => {
    request(proxy, { path: target, agent: false }, response => {
      void text(response).then(body => resolve({ status: response.statusCode, denied: response.headers["x-hikoo-sandbox-deny"], body }), reject);
    }).once("error", reject).end();
  });
}

test("a browser seat can reach an unapproved loopback port while its workspace peer is blocked", async t => {
  const f = await setupSessions(t);
  setTestEnv(t, "HOME", f.root);
  Object.assign(f.adapter.capabilities, { workspaceSandboxLaunch: true });
  await f.confirm();
  await confirmBrowser(f);
  const workspace = (await readWorkspaceFile(f.workspace))!;
  const save = (egressMode: "proxy-only" | "offline") =>
    writeWorkspaceFile(f.workspace, { ...workspace, sandbox: { localPortMode: "restricted", egressMode, allowedDomains: ["allowed.invalid"] } });
  await save("proxy-only");
  const group = (await readGroup(f.workspace))!;
  await writeGroup(f.workspace, { ...group, members: [group.members[0], {
    ...group.members[0], id: "reviewer", name: "Reviewer", permissionMode: "read-only", tools: [browser],
  }] });
  const url = await listenLoopback(t, createServer((_req, res) => res.end("local CDP fixture")));
  const openProxy = t.mock.method(NetworkService.prototype, "openHarnessProxy");
  const policyFile = workspacePaths(f.workspace).workspace;
  const before = await readFile(policyFile, "utf8");
  const open = async (memberId: string) => {
    const { id } = await f.call<{ id: string }>("sessions.openMember", { workspaceId: "project", memberId });
    const env = f.adapter.opened.at(-1)!.environment!.env!;
    return { id, proxy: env.HTTP_PROXY, env };
  };
  const normal = await open("lead");
  const review = await open("reviewer");
  assert.equal(await readFile(policyFile, "utf8"), before);
  assert.equal((await throughProxy(normal.proxy, url)).denied, "local-port-restricted");
  assert.deepEqual(await throughProxy(review.proxy, url), { status: 200, denied: undefined, body: "local CDP fixture" });
  assert.deepEqual(openProxy.mock.calls.map(({ arguments: [options] }) => options?.policy?.localPortMode), ["restricted", "all-local"]);

  const seatbelt = process.platform === "darwin" ? await probeWorkspaceSeatbelt() : undefined;
  await t.test("Seatbelt permits direct loopback only for the browser seat", {
    skip: !seatbelt || (seatbelt.nested === true && "Outer Seatbelt rejects nested profiles"),
  }, async () => {
    const dial = `require("node:http").get(process.argv[1], { agent: false }, res => res.pipe(process.stdout))
      .on("error", error => { console.error(error.code); process.exitCode = 1; });`;
    const direct = async ({ env }: typeof normal) => {
      assert.equal(env.HIKOO_SANDBOX_WRITE_BOUNDARY, "1");
      return execute(env.HIKOO_SANDBOX_EXEC, [process.execPath, "-e", dial, url], { env: { ...process.env, ...env }, timeout: 5000 });
    };
    await assert.rejects(direct(normal), { stderr: /EPERM/ });
    assert.equal((await direct(review)).stdout, "local CDP fixture");
  });

  assert.equal((await throughProxy(review.proxy, "http://blocked.invalid/")).denied, "domain-not-allowed");
  await save("offline");
  assert.equal((await throughProxy(review.proxy, "http://blocked.invalid/")).denied, "egress-offline");
  assert.equal((await throughProxy(review.proxy, url)).status, 200);
  assert.equal((await throughProxy(normal.proxy, url)).denied, "local-port-restricted");
  for (const { id } of [normal, review]) await f.call("harness.closeSession", { sessionId: id });
});

test("secretary sandbox defaults allow loopback and honor a saved restriction with a mounted browser", async t => {
  const f = await setupSessions(t);
  setTestEnv(t, "HOME", f.root);
  const ownWorkspaceDir = join(f.home, "secretary", "items", "specialist", "workspace");
  await mkdir(ownWorkspaceDir, { recursive: true });
  const scope = { scope: "secretary" as const, ownWorkspaceDir, managedWorkspaceIds: [] };
  for (const [isChief, fileScope] of [[false, "workspace"], [true, "full-machine"]] as const) {
    const input = { caller: written, cwd: ownWorkspaceDir, ref: { harness: "local" }, extra: {}, hostMcp: false as const,
      sandbox: { ...scope, isChief } };
    const resolved = await resolveSessionSandbox(f.home, input, ownWorkspaceDir, []);
    assert.equal(resolved?.policy.fileScope, fileScope);
    assert.equal(resolved?.policy.localPortMode, "all-local");
  }

  await f.confirm();
  await confirmBrowser(f);
  const url = await listenLoopback(t, createServer((_req, res) => res.end("specialist fixture")));
  for (const [policy, status, denied] of [[undefined, 200, undefined],
    [{ localPortMode: "restricted" }, 403, "local-port-restricted"]] as const) {
    const { id } = await f.call<{ id: string }>("sessions.open", { harness: "local", cwd: ownWorkspaceDir,
      sandbox: { ...scope, policy }, extra: { tools: [browser] } }, written);
    const { environment } = f.adapter.opened.at(-1)!;
    const seen = await throughProxy(environment!.env!.HTTP_PROXY, url);
    assert.deepEqual([seen.status, seen.denied], [status, denied]);
    await f.call("harness.closeSession", { sessionId: id }, written);
  }
});
