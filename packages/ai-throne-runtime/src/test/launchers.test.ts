import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import { lstat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { HarnessAuthStartOptions, HarnessAuthStartResult, HarnessSubscriptionProfile, RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { writeResource } from "@hikoo-core/ai-scroll-spec";
import { runProcess, type ProcessResult } from "@hikoo-core/ai-tide-core";
import { isExternalOpenDisabled, openExternalBrowser, writeBrowserLauncher } from "../launchers.js";
import { PlatformAccountGateway } from "../platform-auth.js";
import { listenLoopback, setTestEnv, temporaryDirectory } from "./daemon-fixture.js";
import { host, setupSessions } from "./session-fixture.js";

const ok: ProcessResult = { code: 0, signal: null, stdout: "", stderr: "", timedOut: false };

test("isExternalOpenDisabled and openExternalBrowser suppress external launches only when opted in", async t => {
  for (const value of [undefined, "", "0", "false", "no"]) {
    assert.equal(isExternalOpenDisabled({ HIKOO_DISABLE_EXTERNAL_OPEN: value }), false);
  }
  for (const value of ["1", "true", "YES", " 1 "]) {
    assert.equal(isExternalOpenDisabled({ HIKOO_DISABLE_EXTERNAL_OPEN: value }), true);
  }

  const run = t.mock.fn(async (_cmd: string, _args?: string[]) => ok);
  const isolatedArgs = ["-n", "-a", "/Applications/Google Chrome.app", "--args", "--user-data-dir=/tmp/profile"];
  const url = "https://example.invalid/login";

  assert.equal((await openExternalBrowser(url, { args: isolatedArgs, env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "darwin", run })).code, 0);
  assert.equal((await openExternalBrowser(url, { env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "darwin", run })).code, 0);
  assert.equal((await openExternalBrowser(url, { env: { HIKOO_DISABLE_EXTERNAL_OPEN: "1" }, platform: "win32", run })).code, 0);
  assert.equal(run.mock.callCount(), 0);

  await openExternalBrowser(url, { args: isolatedArgs, env: {}, platform: "darwin", run });
  await openExternalBrowser(url, { env: {}, platform: "darwin", run });
  await openExternalBrowser(url, { env: {}, platform: "win32", run });
  await openExternalBrowser(url, { env: {}, platform: "linux", run });
  assert.deepEqual(run.mock.calls.map(call => call.arguments), [
    ["open", [...isolatedArgs, url]],
    ["open", [url]],
    ["rundll32", ["url.dll,FileProtocolHandler", url]],
    ["xdg-open", [url]],
  ]);
});

test("HIKOO_DISABLE_EXTERNAL_OPEN makes writeBrowserLauncher an executable no-op and blocks runtime browser opens", {
  skip: process.platform === "win32",
}, async t => {
  const bin = await temporaryDirectory(t, "hikoo-noop-open-");
  const invoked = join(bin, "open-invoked");
  for (const tool of ["open", "xdg-open"]) {
    await writeFile(join(bin, tool), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(invoked)}\nexit 9\n`, { mode: 0o700 });
  }
  await writeFile(join(bin, "osascript"), '#!/bin/sh\nprintf \'[{"id":"com.google.Chrome","path":"/Applications/Google Chrome.app","preferred":true}]\'\n', { mode: 0o700 });
  setTestEnv(t, "PATH", bin + delimiter + (process.env.PATH ?? ""));
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");

  const privateRoot = await temporaryDirectory(t, "hikoo-launcher-noop-");
  const launcher = await writeBrowserLauncher(privateRoot, {
    isolated: true,
    browser: "Google Chrome",
    profilePath: join(privateRoot, "profile"),
    args: ["-n", "-a", "/Applications/Google Chrome.app", "--args", "--user-data-dir=" + join(privateRoot, "profile")],
  });
  assert.ok(launcher);
  assert.equal((await lstat(launcher)).mode & 0o777, 0o700);
  const launcherResult = await runProcess(launcher, ["https://example.invalid/auth"], { timeoutMs: 4_000 });
  assert.equal(launcherResult.code, 0, launcherResult.stderr);

  const official: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.gate-of-ai" };
  const oidc = createServer((req, res) => {
    if (req.url === "/.well-known/openid-configuration") {
      res.end(JSON.stringify({ authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token" }));
      return;
    }
    res.writeHead(404).end();
  });
  const issuer = await listenLoopback(t, oidc);
  const { home, vault, core, adapter, confirm } = await setupSessions(t, { pluginId: official.callerId });
  await confirm();

  // 1. Locations.openBrowser ("browsers.open")
  await writeResource(home, "identity", "saved", { harness: "local" });
  const browser = await core<{ isolated: boolean; warnings: unknown[] }>("browsers.open", { identity: "saved" });
  assert.equal(browser.isolated, true);
  assert.deepEqual(browser.warnings, []);

  // 2. HarnessAccountManager device-code login + browserLauncherPath
  let capturedLauncher: string | undefined;
  Object.assign(adapter, {
    authStart: async (options: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> => {
      capturedLauncher = options.browserLauncherPath;
      return { flowId: "device-flow", kind: "device-code", verificationUri: "https://example.invalid/device", userCode: "ABCD-1234" };
    },
  });
  await core("harnessAccounts.create", { id: "work", targetId: adapter.targetId, label: "Work" });
  const deviceFlow = await core<HarnessAuthStartResult>("harnessAccounts.auth.start", { accountId: "work", method: "device-code" });
  assert.equal(deviceFlow.flowId, "device-flow");
  assert.ok(capturedLauncher);
  assert.equal((await runProcess(capturedLauncher, ["https://example.invalid/device"], { timeoutMs: 4_000 })).code, 0);
  await core("harnessAccounts.auth.cancel", { accountId: "work" });

  // 3. GatewayAuthManager default openSubscriptionBrowser path
  const baseUrl = issuer + "/v1";
  const profile: HarnessSubscriptionProfile = {
    issuer, baseUrl: baseUrl + "/", protocols: ["openai-responses"],
    scopes: ["openid"], requiredScopes: ["openid"], resource: baseUrl,
    dynamicClientId: "dynamic_agent_client", clientName: "Hikoo", supportsQuota: false,
  };
  Object.assign(adapter, { capabilities: { ...adapter.capabilities, subscriptionOAuth: true }, subscriptionProfile: profile });
  await writeResource(home, "gateway", "sub", {
    upstreamUrl: profile.baseUrl, protocol: "openai-responses", authMode: "subscription", subscriptionTarget: adapter.targetId,
  });
  const gatewayFlow = await core<{ flowId: string }>("gateway.auth.start", { gatewayId: "sub", proxy: { mode: "direct" } }, official);
  assert.ok(gatewayFlow.flowId);
  await core("gateway.auth.cancel", { gatewayId: "sub" }, official);

  // 4. PlatformAccountGateway default openSystemBrowser path
  const platformAuth = new PlatformAccountGateway({ home, vault, origin: issuer });
  try {
    const platformFlow = await platformAuth.start(host);
    assert.ok(platformFlow.flowId);
    assert.deepEqual(platformAuth.cancel(host), { cancelled: true });
  } finally {
    platformAuth.dispose();
  }

  await assert.rejects(lstat(invoked), { code: "ENOENT" });
});
