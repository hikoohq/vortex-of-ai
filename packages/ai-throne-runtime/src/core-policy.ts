import { forbidden, isLocalRemotePairingMethod, isLocalRemotePoolMethod, isRemoteRpcCaller, type OfficialPrivilege, type RpcCallContext } from "@hikoo-core/ai-law-contracts";

export interface CoreAuthority {
  isOfficial(pluginId: string): boolean;
  hasPrivilege(pluginId: string, privilege: OfficialPrivilege): boolean;
}

export interface CoreMethodPolicy {
  any?: true;
  host?: true | "main";
  plugin?: "any" | "official" | OfficialPrivilege | readonly OfficialPrivilege[];
  ui?: "any" | OfficialPrivilege | readonly OfficialPrivilege[] |
    { readonly privilege: OfficialPrivilege; readonly window: "standalone" | "embedded" };
}

const harnessManagement = { host: true, plugin: "harness", ui: "harness" } as const;
const identityPrivileges = ["identity-auth", "harness"] as const;
const identityManagement = { host: true, plugin: identityPrivileges, ui: identityPrivileges } as const;
const inlineToolConfig = { host: true, ui: ["identity-auth", "tooling"] } as const;
// Keep the Shell route available. The Written-specific routes are checked below.
const identityDerive = { host: true, ui: [] } as const;
const identityLocations = { host: true, plugin: "official", ui: identityPrivileges } as const;
const hostOrOfficial = { host: true, plugin: "official" } as const;
const hostOrPlugin = { host: true, plugin: "any" } as const;
const hostOrGateway = { host: true, plugin: "gateway" } as const;
const hostOrTooling = { host: true, plugin: "tooling" } as const;
const observabilityPolicy = { host: true, plugin: "official", ui: ["identity-auth", "harness", "groups", "gateway"] } as const;
const hostOrGroups = { host: true, plugin: "groups" } as const;
const hostMcp = { ...hostOrGroups, ui: "groups" } as const;
const workspaceServicesPolicy = { host: true, plugin: ["groups", "harness"], ui: ["groups", "harness"] } as const;

export const CORE_BASE_POLICY = {
  "remote.config.get": { host: true },
  "remote.config.update": { host: true },
  "remote.targets.list": { host: true, ui: [] },
  "remote.leases.forceRelease": { host: true, ui: [] },
  "remote.env.listActive": { host: true, ui: [] },
  "remote.env.interrupt": { host: true, ui: [] },
  "remote.env.run": hostOrGroups,
  "remote.leases.manage": hostOrGroups,
  "remote.pairing.create": { host: true },
  "remote.pairing.cancel": { host: true },
  "remote.pairing.prepareMutual": { host: true },
  "remote.pairing.commitMutual": { host: true },
  "remote.client.ensureKey": { host: true },
  "remote.client.drainMutualNodes": { host: true },
  "remote.devices.list": { host: true },
  "remote.devices.revoke": { host: true },
  "remote.nodes.list": hostOrGroups,
  "remote.nodes.pair": hostOrGroups,
  "remote.nodes.upsert": { host: true },
  "remote.nodes.remove": hostOrGroups,
  "remote.nodes.refresh": hostOrGroups,
  "remote.nodes.importLegacy": { host: true },
  "remote.node.capabilities": hostOrGroups,
  "remote.workspace.prepareContext": hostOrGroups,
  "remote.workspace.sync": hostOrGroups,
  "remote.workspace.collect": hostOrGroups,
  "remote.workspace.prepareLocal": hostOrGroups,
  "remote.workspace.laneTargets": hostOrGroups,
  "remote.workspace.cleanup": hostOrGroups,
  "remote.member.call": hostOrGroups,
  "activity.status": { host: true },
  "resources.list": { any: true },
  "materials.list": { any: true, ui: "any" },
  "materials.prepare": { any: true, ui: "any" },
  "materials.release": { any: true, ui: "any" },
  "workspace.services.list": workspaceServicesPolicy,
  "workspace.services.save": workspaceServicesPolicy,
  "workspace.services.start": workspaceServicesPolicy,
  "workspace.services.stop": workspaceServicesPolicy,
  "workspace.services.restart": workspaceServicesPolicy,
  "workspace.services.logs": workspaceServicesPolicy,
  "workspace.ports.list": workspaceServicesPolicy,
  "workspace.ports.allocate": workspaceServicesPolicy,
  "workspace.ports.register": workspaceServicesPolicy,
  "workspace.ports.release": workspaceServicesPolicy,
  "avatars.import": { host: true, plugin: "avatar", ui: "avatar" },
  "harnesses.list": harnessManagement,
  "harnesses.listModels": identityManagement,
  "harnesses.resolveModelQuotaBuckets": observabilityPolicy,
  "harnesses.configureGateway": { plugin: "gateway" },
  "harnesses.discover": harnessManagement,
  "harnesses.save": harnessManagement,
  "harnesses.remove": harnessManagement,
  "harness.preview": harnessManagement,
  "harness.confirm": { host: true, ui: "harness" },
  "harnesses.nativeAssets": harnessManagement,
  "harnesses.syncNativeAssets": harnessManagement,
  "harnesses.setNativeOptions": harnessManagement,
  "harnesses.nativeLinks": harnessManagement,
  "harnesses.unlinkNativeAsset": harnessManagement,
  "mcp.preview": { any: true },
  "mcp.confirm": hostOrTooling,
  "mcp.remove": hostOrTooling,
  "mcp.check": hostOrTooling,
  "mcp.secrets.status": hostOrTooling,
  "mcp.secrets.set": hostOrTooling,
  "mcp.secrets.delete": hostOrTooling,
  "mcp.secrets.read": hostOrTooling,
  "secrets.set": hostOrPlugin,
  "secrets.delete": hostOrPlugin,
  "secrets.status": hostOrPlugin,
  "secrets.readOwn": { plugin: "any" },
  "locations.openTerminal": identityLocations,
  "locations.openDesktop": identityLocations,
  "browsers.open": identityLocations,
  "locations.recover": hostOrOfficial,
  "locations.trashItem": { host: true, plugin: "harness" },
  "locations.revealInFileManager": hostOrOfficial,
  "locations.openWorkspaceFile": hostOrOfficial,
  "locations.openLocalFile": hostOrGroups,
  "locations.revealLocalFile": hostOrGroups,
  "media.issueWorkspaceStream": hostOrOfficial,
  "media.issueLocalFileStream": hostOrGroups,
  "identities.list": hostOrOfficial,
  "identities.derive": identityDerive,
  "identities.deriveCatalog": identityDerive,
  "identities.catalog": identityManagement,
  "identities.get": identityManagement,
  "identities.tool.get": inlineToolConfig,
  "identities.tool.save": inlineToolConfig,
  "identities.save": identityManagement,
  "identities.copy": identityManagement,
  "identities.attachCombination": identityManagement,
  "identities.remove": { ...identityManagement, plugin: [...identityPrivileges, "market"] },
  "identities.userTags.set": identityManagement,
  "supplyPools.get": { host: true, plugin: [...identityPrivileges, "groups"], ui: [...identityPrivileges, "groups"] },
  "supplyPools.save": identityManagement,
  "supplyPools.addEntryFromIdentity": identityManagement,
  "supplyPools.resetIdentityOverrides": identityManagement,
  "supplyPools.resolve": { host: true, plugin: [...identityPrivileges, "groups"], ui: [...identityPrivileges, "groups"] },
  "harnessAccounts.list": { ...hostOrOfficial, ui: identityPrivileges },
  "harnessAccounts.create": identityManagement,
  "harnessAccounts.update": identityManagement,
  "harnessAccounts.reorder": identityManagement,
  "harnessAccounts.setPrimary": identityManagement,
  "harnessAccounts.pool.resolve": { ...hostOrOfficial, ui: identityPrivileges },
  "harnessAccounts.pool.refresh": identityManagement,
  "harnessAccounts.remove": identityManagement,
  "harnessAccounts.auth.status": identityManagement,
  "harnessAccounts.auth.start": identityManagement,
  "harnessAccounts.auth.cancel": identityManagement,
  "harnessAccounts.auth.logout": identityManagement,
  "notifications.list": hostOrOfficial,
  "notifications.markRead": hostOrOfficial,
  "notifications.dismiss": hostOrOfficial,
  "notifications.upsert": hostOrOfficial,
  "notifications.resolve": hostOrOfficial,
  "quota.list": observabilityPolicy,
  "quota.get": observabilityPolicy,
  "quota.refresh": observabilityPolicy,
  "quota.subscription.list": { plugin: "gateway" },
  "quota.subscription.set": { host: true, ui: observabilityPolicy.ui },
  "usage.runtime.summary": { host: true, plugin: "groups" },
  "usage.runtime.entries": hostOrGateway,
  "usage.unified.summary": observabilityPolicy,
  "usage.unified.ledger": observabilityPolicy,
  "usage.unified.refresh": observabilityPolicy,
  "gateway.status": hostOrGateway,
  "gateway.external.secrets.status": { host: true },
  "gateway.external.secrets.set": { host: true },
  "gateway.external.secrets.delete": { host: true },
  "gateway.commit": { plugin: "gateway" },
  "gateway.revokeConfirmation": hostOrGateway,
  "gateway.forget": hostOrGateway,
  "gateway.readAuthorized": { plugin: "gateway" },
  "gateway.auth.status": hostOrGateway,
  "gateway.auth.start": hostOrGateway,
  "gateway.auth.cancel": hostOrGateway,
  "gateway.auth.logout": hostOrGateway,
  "gateway.authorizeSubscription": hostOrGateway,
  "network.routing.get": hostOrPlugin,
  "network.routing.save": hostOrGateway,
  "network.nodes.setAuth": hostOrGateway,
  "network.nodes.clearAuth": hostOrGateway,
  "network.nodes.revealSecret": hostOrGateway,
  "network.nodes.test": hostOrGateway,
  "network.nodes.importParse": hostOrGateway,
  "network.nodes.importCommit": hostOrGateway,
  "network.kernel.status": hostOrGateway,
  "network.kernel.install": hostOrGateway,
  "network.kernel.uninstall": hostOrGateway,
  "network.egress.endpoint": hostOrPlugin,
  "tags.list": hostOrPlugin,
  "tags.get": hostOrPlugin,
  "tags.set": hostOrOfficial,
  "tags.remove": hostOrOfficial,
  // PlatformAccountGateway and HostTextService further enforce market vs evaluation privilege scoping.
  "platform.account.status": hostOrOfficial,
  "platform.account.start": hostOrOfficial,
  "platform.account.cancel": hostOrOfficial,
  "platform.account.logout": hostOrOfficial,
  "platform.account.request": hostOrOfficial,
  "platform.contribution.authorize": hostOrOfficial,
  "platform.contribution.cancel": hostOrOfficial,
  "host.text.status": hostOrOfficial,
  "host.text.complete": hostOrOfficial,
  "host.text.cancel": hostOrOfficial,
  "hostMcp.status": hostMcp,
  "hostMcp.reload": hostMcp,
  "hostMcp.builtin.list": hostOrOfficial,
  "externalMcp.status": { host: true, plugin: "groups", ui: "groups" },
  "sessions.archive": hostOrGroups,
  "sessions.rebindSupply": { ...hostOrGroups, ui: [...identityPrivileges, "groups"] },
  "secretary.delegate": hostOrGroups,
  "app.restart": hostOrGroups,
} as const satisfies Record<string, CoreMethodPolicy>;

const terminalWorkbench = { host: true, ui: [...identityPrivileges, "groups"] } as const;
export const CORE_TERMINAL_POLICY = {
  "terminal.list": terminalWorkbench,
  "terminal.attach": terminalWorkbench,
  "locations.terminalApps": terminalWorkbench,
  "sessions.openTuiExternal": terminalWorkbench,
  "terminal.write": terminalWorkbench,
  "sessions.canAttachTui": hostOrGroups,
  "sessions.openTui": { ...terminalWorkbench, plugin: "groups" },
  "terminal.ack": terminalWorkbench,
  "terminal.openExternal": terminalWorkbench,
  "terminal.kill": { ...terminalWorkbench, plugin: "groups" },
  "terminal.resize": terminalWorkbench,
  "terminal.open": terminalWorkbench,
} as const satisfies Record<string, CoreMethodPolicy>;

export const CORE_METHOD_POLICY = { ...CORE_BASE_POLICY, ...CORE_TERMINAL_POLICY } as const satisfies Record<string, CoreMethodPolicy>;
export type CoreMethod = keyof typeof CORE_METHOD_POLICY;

export function isCoreMethod(method: unknown): method is CoreMethod {
  return typeof method === "string" && Object.hasOwn(CORE_METHOD_POLICY, method);
}

export function isUiCoreMethod(method: unknown): method is CoreMethod {
  return isCoreMethod(method) && (CORE_METHOD_POLICY[method] as CoreMethodPolicy).ui !== undefined;
}

export function canConfirmHarness(caller: RpcCallContext | undefined, authority: CoreAuthority): boolean {
  if (caller?.callerKind === "host") return caller.callerId === "host" || caller.callerId === "cli-control";
  return caller?.callerKind === "ui" && authority.hasPrivilege(caller.callerId, "harness");
}

export function assertCorePolicy(method: CoreMethod, caller: RpcCallContext | undefined, authority: CoreAuthority): void {
  if (!canCallCore(method, caller, authority)) throw forbidden("Insufficient authority for " + method + ".");
}

export function canCallCore(method: CoreMethod, caller: RpcCallContext | undefined, authority: CoreAuthority): boolean {
  if (isLocalRemotePairingMethod(method) || isLocalRemotePoolMethod(method)) {
    return caller?.callerKind === "host" && (caller.callerId === "host" || caller.callerId === "cli-control") &&
      caller.windowKind !== "standalone" && caller.terminalPeer?.webContentsId === undefined && !isRemoteRpcCaller(caller);
  }
  if (method === "harness.confirm") return canConfirmHarness(caller, authority);
  const { any, host, plugin, ui }: CoreMethodPolicy = CORE_METHOD_POLICY[method];
  if (caller) {
    const { callerKind, callerId, windowKind } = caller;
    if (any) return true;
    if ((method === "identities.derive" || method === "identities.deriveCatalog" || method === "harnesses.listModels" ||
        method === "identities.catalog" || method === "locations.openTerminal") &&
        callerKind === "ui" && callerId === "hikoo.as-ai-has-written" &&
        (windowKind === "embedded" || windowKind === "standalone") && authority.hasPrivilege(callerId, "groups")) return true;
    if ((method === "identities.derive" || method === "identities.deriveCatalog" ||
        method === "harnesses.list" || method === "harnesses.listModels") &&
        callerKind === "plugin" && callerId === "hikoo.as-ai-has-written" && authority.hasPrivilege(callerId, "groups")) return true;
    if (callerKind === "host" && (host === true || (host === "main" && windowKind !== "standalone"))) return true;
    const has = (privilege: OfficialPrivilege) => authority.hasPrivilege(callerId, privilege);
    if (callerKind === "plugin" && plugin && (plugin === "any" ||
        (typeof plugin === "string" ? plugin === "official" ? authority.isOfficial(callerId) : has(plugin) : plugin.some(has)))) return true;
    if (callerKind === "ui" && ui && (ui === "any" || (typeof ui === "string"
      ? has(ui) : "window" in ui ? windowKind === ui.window && has(ui.privilege) : ui.some(has)))) return true;
  }
  return false;
}
