import * as assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveEgressRoute, resolveEgressNode, isLiteralLoopbackHost, matchesDomainPattern, parsePattern, readNetworkRoutingConfig, writeNetworkRoutingConfig } from "./network.js";
import { resolveSandboxPolicy } from "./workspace-sandbox.js";
import { validateWorkspaceSandboxPolicy } from "./workspace.js";

test("workspaces default to loopback access without widening file scope", () => {
  const { fileScope, localPortMode } = resolveSandboxPolicy();
  assert.deepEqual([fileScope, localPortMode], ["workspace", "all-local"]);
  assert.equal(resolveSandboxPolicy({ localPortMode: "restricted" }).localPortMode, "restricted");
});

test("legacy sandbox settings retain full-machine and extra paths with explicit scope taking precedence", () => {
  const dir = join(tmpdir(), "extra");
  const legacy = validateWorkspaceSandboxPolicy({ enabled: false, extraWritePaths: [dir] });
  assert.equal(resolveSandboxPolicy(legacy).fileScope, "full-machine");
  assert.deepEqual(resolveSandboxPolicy(legacy).extraWritePaths, []);
  assert.deepEqual(resolveSandboxPolicy({ extraWritePaths: [dir] }).extraWritePaths, [dir]);
  assert.equal(resolveSandboxPolicy({ extraWritePaths: [dir] }).fileScope, "workspace-plus");
  const policy = validateWorkspaceSandboxPolicy({ ...legacy, fileScope: "workspace", egressMode: null,
    localPortMode: "all-local", allowedLocalPorts: [5555, 5555], allowedDomains: [" *.Example.invalid "] });
  assert.deepEqual(resolveSandboxPolicy(policy), { fileScope: "workspace", extraWritePaths: [], localPortMode: "all-local",
    allowedLocalPorts: [5555], egressMode: undefined, allowedDomains: ["*.example.invalid"] });
  assert.equal(policy.egressMode, null);
  assert.throws(() => validateWorkspaceSandboxPolicy({ allowedLocalPorts: [65536] }), { code: "INVALID_ARGUMENT" });
});

test("network routing round trips legacy lockdown, new overrides and clearing lists", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-routing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { specVersion: "1", nodes: [], rules: [], defaultNodeId: "direct" };
  await writeNetworkRoutingConfig(dir, { ...base, harnessLockdown: true });
  assert.equal((await readNetworkRoutingConfig(dir))?.defaultEgressMode, "proxy-only");
  await writeNetworkRoutingConfig(dir, { ...base, harnessLockdown: true, defaultEgressMode: "offline",
    allowedDomains: [" *.Example.invalid "], blockedDomains: ["192.0.2.0/24"], xPrevious: true });
  assert.deepEqual(await readNetworkRoutingConfig(dir), { ...base, harnessLockdown: true, defaultEgressMode: "offline",
    allowedDomains: ["*.example.invalid"], blockedDomains: ["192.0.2.0/24"], xPrevious: true });
  assert.deepEqual(await writeNetworkRoutingConfig(dir, base), { ...base, xPrevious: true });
  assert.ok(matchesDomainPattern("sub.example.invalid.", parsePattern("*.EXAMPLE.invalid")));
  assert.ok(matchesDomainPattern("192.0.2.4", parsePattern("192.0.2.0/24")));
  for (const literal of ["locale.localhost", "127.3.2.1", "[::1]", "[::ffff:7f00:1]", "0.0.0.0", "[::]"])
    assert.ok(isLiteralLoopbackHost(literal), literal);
  assert.equal(isLiteralLoopbackHost("name.example.invalid"), false);
});

test("egress route preview and actual node agree for wildcards and IPv4 CIDR", () => {
  const rule = { kind: "custom" as const, id: "r", label: "Proxy", nodeId: "proxy", domains: ["*.example.org", "192.0.2.0/24"] };
  const config = { specVersion: "1" as const, defaultNodeId: "direct", rules: [rule], nodes: [] };
  for (const host of ["example.org", "sub.example.org", "192.0.2.4"]) {
    const preview = resolveEgressRoute("https://" + host + ":8443/v1", config);
    assert.deepEqual(preview, host === "example.org" ? { nodeId: "direct", reason: "default" }
      : { nodeId: "proxy", reason: "rule", ruleId: "r", ruleLabel: "Proxy" });
    assert.equal(preview.nodeId, resolveEgressNode(host, config));
  }
});
