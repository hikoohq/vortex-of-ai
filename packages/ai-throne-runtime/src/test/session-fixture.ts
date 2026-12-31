import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { ChaseRuntime, createChasePlugin } from "@hikoo-core/ai-chase-runtime";
import { CORE_QUOTA_CHANGED_EVENT, HARNESS_ACCOUNTS_CHANGED_EVENT, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, readCatalog, writeGroup, writeResource } from "@hikoo-core/ai-scroll-spec";
import { adapterMethods, serveHarnessAdapter } from "@hikoo-core/ai-tide-core/adapter";
import { remoteAdapter } from "../adapter-client.js";
import type { CoreAuthority } from "../core-policy.js";
import { HostMcpState } from "../host-mcp-state.js";
import { MemberKeys } from "../member-keys.js";
import { PtyManager } from "../pty-manager.js";
import { OpenResources } from "../resources.js";
import { ThroneRuntime } from "../runtime.js";
import { SessionHistory } from "../session-history.js";
import { SessionRecords } from "../session-records.js";
import { SecretVault } from "../vault.js";
import { usageDirectories } from "../usage-dirs.js";
import { FakeAdapter } from "./fake-adapter.js";

export const host: RpcCallContext = { callerKind: "host", callerId: "host" };
export const owner: RpcCallContext = { callerKind: "plugin", callerId: "example.groups" };
export const written: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.as-ai-has-written" };
export const archive: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.echoes-of-ai" };
export const library: RpcCallContext = { callerKind: "ui", callerId: "hikoo.library-of-ai", windowKind: "standalone" };

type TrustFixture = {
  providerFor?: ConstructorParameters<typeof OpenResources>[2];
  options(root: string, home: string): Pick<ConstructorParameters<typeof OpenResources>[4],
    "isVerifiedOfficialAdapter" | "untrustedHarnessDirectories">;
};

export async function setupSessions(t: TestContext, gateway?: { pluginId: string;
  auth?: ConstructorParameters<typeof OpenResources>[4]["gatewayAuth"] }, appEntry?: readonly [string, string], terminalTarget?: string,
  trust?: TrustFixture) {
  const [bundle = "", cli = "cli"] = process.platform === "darwin" ? appEntry ?? [] : [];
  const root = await realpath(await mkdtemp(join(tmpdir(), "hikoo-sessions-"))), entryPath = join(root, bundle, cli);
  const paths = terminalTarget === "codex-cli" ? [".hikoo", ".hikoo-private", "workspace", ".codex"] : ["home", "private", "workspace", "native"];
  const [home, privateRoot, workspace, nativeDir] = paths.map(name => join(root, name));
  await Promise.all([privateRoot, workspace, nativeDir, dirname(entryPath)].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const adapter = new FakeAdapter(nativeDir, terminalTarget), keys = new MemberKeys(home, privateRoot);
  if (bundle) Object.assign(adapter.capabilities, { appBundleEntries: [cli] });
  if (terminalTarget) {
    Object.assign(adapter.capabilities, { openTui: true, tuiResume: true });
    adapter.prepareTuiLaunch = async ({ options }) =>
      ({ args: [], env: { ...options.environment?.env }, mode: "resume", nativeSessionId: options.nativeSessionId });
  }
  const vault = await SecretVault.open(privateRoot);
  const hostOrOwner = (c: RpcCallContext) => c.callerKind === "host" || (c.callerKind === "plugin" && c.callerId === owner.callerId);
  const records = new SessionRecords(home, privateRoot);
  const chase: ChaseRuntime = new ChaseRuntime({ adapters: [adapter], onTurnUsage: capture => resources.turnUsage.record(capture),
    usageExtraDirs: async candidate => usageDirectories(home, privateRoot, candidate.targetId, (await readCatalog(home, ["identity", "workspace"])).resources),
  });
  const runtime = new ThroneRuntime({ rootDir: home });
  const authority: CoreAuthority = {
    isOfficial: (id) => [owner.callerId, written.callerId, gateway?.pluginId, archive.callerId, library.callerId].includes(id),
    hasPrivilege: (id, p) => p === "groups" && id === written.callerId || id === (p === "groups" ? owner.callerId : p === "gateway" || p === "evaluation" ? gateway?.pluginId
      : p === "sessions-archive" ? archive.callerId : p === "harness" ? library.callerId : undefined),
  };
  const hostMcp = new HostMcpState(runtime, () => chase.adapters.list(), id => authority.hasPrivilege(id, "groups"), async () => {
    const { resources } = await readCatalog(home, ["harness"]);
    return new Set(resources.flatMap(resource => resource.kind === "harness" ? [resource.targetId] : []));
  }, () => resources.desktopRestartTargets());
  const nativeUsage = {
    targets: async () => adapter.readUsage ? [adapter.targetId] : [],
    read: async (target: string, options: Parameters<ChaseRuntime["readUsage"]>[0]) => (await chase.readUsage(options, target))[0],
    scopeUsage: records.scopeUsage.bind(records),
  };
  const resources: OpenResources = new OpenResources(home, vault, trust?.providerFor ?? (() => "example.adapter"), privateRoot, {
    authority, memberKeys: keys, chase,
    ...trust?.options(root, home),
    terminals: terminalTarget ? { pty: new PtyManager(), shellOnline: () => true, chase,
      publish: (topic, payload, owner) => runtime.emitEvent(topic, payload, owner) } : undefined,
    harnessAccounts: { adapterFor: async target => chase.adapters.get(target), emit: event => runtime.emitEvent(HARNESS_ACCOUNTS_CHANGED_EVENT, event) },
    quota: { emit: event => runtime.emitEvent(CORE_QUOTA_CHANGED_EVENT, event) },
    gatewayAuth: gateway?.auth, gatewayProvider: gateway ? () => gateway.pluginId : undefined,
    leasePlugin: (id) => runtime.lease(id), adapterFor: target => chase.adapters.require(target), memberOwner: () => owner.callerId,
    listBuiltinMcp: () => hostMcp.listBuiltin(),
    hostMcpStatus: () => hostMcp.status(),
    refreshHostMcp: () => hostMcp.refresh(),
    nativeUsage,
  });
  const history = new SessionHistory(home, privateRoot, vault, chase,
    (caller, privilege) => authority.hasPrivilege(caller.callerId, privilege),
    (harness) => resources.confirmHistoryHarness(harness), resources.harnessAccounts);
  runtime.registerModule(resources.plugin(history));
  runtime.registerModule(createChasePlugin(chase, (p, c, mode) => resources.plan(p, c, mode), undefined, history, hostOrOwner,
    (results, caller) => caller.callerKind === "host" ? records.enrichUsage(results) : Promise.resolve(results)));
  t.after(async () => {
    hostMcp.dispose();
    await resources.dispose();
    await runtime.stopAll();
    await keys.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await runtime.init();
  await writeFile(entryPath, "Fake adapter entry\n", { mode: 0o755 });
  await registerMember(home, workspace, adapter.targetId, bundle ? join(root, bundle) : entryPath);
  const core = <T>(m: string, p: Record<string, unknown>, c = host) => runtime.call<T>("vortex.core", m, p, c);
  const call = <T>(m: string, p: Record<string, unknown>, c = owner) => runtime.call<T>("vortex.chase", m, p, c);
  async function confirm() {
    const { digest } = await core<{ digest: string }>("harness.preview", { harnessId: "local" });
    await core("harness.confirm", { harnessId: "local", digest });
  }
  return { root, home, privateRoot, workspace, entryPath, adapter, keys, chase, resources, runtime, vault, call, core, confirm, records, nativeUsage, hostMcp };
}

export async function registerMember(home: string, workspace: string, targetId: string, entryPath: string) {
  await writeResource(home, "harness", "local", { specVersion: "1", id: "local", targetId, entryPath });
  await createWorkspace(home, { id: "project", name: "Project", rootPath: workspace, repos: [] });
  await writeGroup(workspace, { specVersion: "1", name: "Team", leadMemberId: "lead", rules: "",
    members: [{ id: "lead", name: "Lead", harness: "local", role: "Lead" }] });
}

export async function bridgeAdapter({ adapter, runtime }: Awaited<ReturnType<typeof setupSessions>>, id: string, methods = adapterMethods) {
  runtime.registerModule({
    manifest: { id, name: id, manifestVersion: 1, protocolMajor: 1, version: "1.0.0", kind: "harness-adapter",
      capabilities: [{ name: "harness.adapter", version: 1, methods }] },
    activate: ctx => serveHarnessAdapter(adapter, ctx),
  });
  return remoteAdapter(runtime, id);
}
