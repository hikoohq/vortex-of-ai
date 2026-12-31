import { join } from "node:path";
import {
  DEFAULT_UI_PREFERENCES, failedPrecondition, forbidden, HOST_PREFERENCES_CHANGED_EVENT, invalidArgument, isVortexError, notFound,
  parseExternalHttpUrl, resolveSystemLocale, sanitizeUiPreferences, uiPreferencesEqual, unavailable, type RpcCallContext, type RpcHandler, type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { checkId, gatewayDestinationDigest, isExternalGateway, object, readCatalog, string as nonEmptyString,
  validateDefaultWorkspacesDirSetting, validateGateway, type ExternalGateway } from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue, writeJsonAtomic, type JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { CORE_BASE_POLICY, CORE_TERMINAL_POLICY, type CoreAuthority } from "./core-policy.js";
import type { ThroneRuntime } from "./runtime.js";

export const DELEGATE_CALLER = Object.freeze({ callerKind: "host", callerId: "secretary-delegate" } as const);
export const DELEGATE_PLUGIN_IDS: readonly string[] = Object.freeze([
  "hikoo.path-of-ai", "hikoo.gate-of-ai", "hikoo.hand-of-ai", "hikoo.library-of-ai", "hikoo.echoes-of-ai",
]);
export const DELEGATE_PLUGIN_DENYLIST: readonly string[] = Object.freeze([
  "gateways.secret.reveal", "gateway.network.nodes.revealSecret", "gateway.issueEndpoint",
  "gateway.revokeEndpoint", "ui.mcp.secrets.read", "channels.secret.reveal",
  "core.tool.get", "core.tool.save",
  "workspaces.files.write", "workspaces.files.trash", "workspaces.cleanup.execute", "workspaces.cleanup",
  "workspaces.artifacts.clean", "workspaces.files.reveal", "workspaces.files.open",
]);
export const DELEGATE_CORE_DENYLIST: readonly string[] = Object.freeze([
  "secretary.delegate", "secrets.readOwn", "mcp.secrets.read", "network.nodes.revealSecret",
  "externalMcp.status",
  "identities.tool.get", "identities.tool.save",
  "gateway.readAuthorized", "gateway.commit", "gateway.authorizeSubscription", "harness.confirm",
  "gateway.external.secrets.status", "gateway.external.secrets.set", "gateway.external.secrets.delete",
  "harnessAccounts.create", "harnessAccounts.update", "harnessAccounts.remove", "harnessAccounts.auth.status",
  "harnessAccounts.reorder", "harnessAccounts.setPrimary", "harnessAccounts.pool.refresh",
  "harnessAccounts.auth.start", "harnessAccounts.auth.cancel", "harnessAccounts.auth.logout",
  "locations.trashItem", "locations.revealInFileManager",
  "locations.openWorkspaceFile", "locations.openLocalFile", "locations.revealLocalFile",
  "media.issueWorkspaceStream", "media.issueLocalFileStream",
]);

const secretaryPluginId = "hikoo.as-ai-has-written";
const GATE_DRAFT_METHODS = new Set(["gateways.test", "gateways.listModels", "gateways.save"]);
const GATE_MUTATIONS = new Set([...GATE_DRAFT_METHODS, "gateways.delete"]);
const GATE_QUERIES = new Set(["gateways.list", "gateways.get"]);
const autostartUnavailable = Object.freeze({ supported: false, enabled: false });

interface DelegateServices {
  home: string;
  runtime: Pick<ThroneRuntime, "call">;
  authority: CoreAuthority;
  plugins: {
    inventory(): unknown;
    list(): unknown;
    installBundled(params: Record<string, unknown>): unknown;
    setEnabled(params: Record<string, unknown>): unknown;
    rollback(params: Record<string, unknown>): unknown;
  };
  trackPluginCall(id: string, call: Promise<unknown>): Promise<unknown>;
  shellPeers(): ReadonlyArray<Pick<JsonRpcPeer, "call">>;
  emit(topic: typeof HOST_PREFERENCES_CHANGED_EVENT, preferences: UiPreferences): void;
}

export function createSecretaryDelegate(services: DelegateServices) {
  const { runtime, authority, plugins } = services;
  const preferencesPath = join(services.home, "desktop", "ui-preferences.json");
  const queue = new SerialQueue();
  const readPreferences = async (defaultLocale: unknown) => {
    const saved = await readJsonFile<Partial<UiPreferences>>(preferencesPath);
    const systemLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG ||
      Intl.DateTimeFormat().resolvedOptions().locale;
    const locale = resolveSystemLocale(typeof defaultLocale === "string" ? defaultLocale : systemLocale);
    return { preferences: sanitizeUiPreferences(saved, { ...DEFAULT_UI_PREFERENCES, locale }), hasSavedFile: saved !== undefined };
  };

  async function callShell(method: string, params: Record<string, unknown> | undefined, timeout: number) {
    for (const shell of services.shellPeers()) {
      try {
        return await shell.call(method, params, timeout);
      } catch (error) {
        if (!isVortexError(error) || (error.code !== "NOT_SUPPORTED" && error.code !== "NOT_FOUND")) throw error;
      }
    }
  }

  const hostMethods: Readonly<Record<string, RpcHandler>> = Object.freeze({
    "plugins.inventory": () => plugins.inventory(),
    "plugins.list": () => plugins.list(),
    "plugins.installBundled": p => {
      if (p.id === secretaryPluginId) throw forbidden("The secretary plugin cannot install itself through delegation.");
      return plugins.installBundled({ id: p.id });
    },
    "plugins.setEnabled": p => {
      if (p.id === secretaryPluginId) throw forbidden("The secretary plugin cannot be enabled or disabled through delegation.");
      return plugins.setEnabled(p);
    },
    "plugins.rollback": p => plugins.rollback(p),
    "preferences.get": ({ defaultLocale, withSavedFile }) => queue.run(async () => {
      const snapshot = await readPreferences(defaultLocale);
      return withSavedFile === true ? snapshot : snapshot.preferences;
    }),
    "preferences.update": ({ defaultLocale, ...fields }) => queue.run(async () => {
      const { preferences: current, hasSavedFile } = await readPreferences(defaultLocale);
      const patch = Object.hasOwn(fields, "defaultWorkspacesDir")
        ? { ...fields, defaultWorkspacesDir: await validateDefaultWorkspacesDirSetting(fields.defaultWorkspacesDir, services.home) }
        : fields;
      const next = sanitizeUiPreferences(patch, current);
      if (!uiPreferencesEqual(next, current) || (!hasSavedFile && typeof fields.locale === "string" && fields.locale.trim())) {
        await writeJsonAtomic(preferencesPath, next);
        services.emit(HOST_PREFERENCES_CHANGED_EVENT, next);
      }
      return next;
    }),
    "autostart.get": async () => await callShell("shell.autostart.get", undefined, 10_000) ?? autostartUnavailable,
    "autostart.set": async ({ enabled }) => {
      if (typeof enabled !== "boolean") throw invalidArgument("Expected an enabled boolean.");
      return await callShell("shell.autostart.set", { enabled }, 10_000) ?? autostartUnavailable;
    },
    "shell.openExternal": async params => {
      if (Object.keys(params).some(key => key !== "url")) throw invalidArgument("Expected only a URL.");
      const url = parseExternalHttpUrl(params.url);
      const result = await callShell("shell.openExternal", { url }, 10_000);
      if (result === undefined) throw unavailable("桌面壳未连接，无法在默认浏览器中打开网页。");
      return result;
    },
    // Forward the approved request with the host's idempotency key intact for retries.
    "feedback.submit": async params => {
      const result = await callShell("shell.feedback.submit", params, 20_000);
      if (result === undefined) throw unavailable("主壳窗口未连接，无法提交反馈。");
      return result;
    },
  } satisfies Record<string, RpcHandler>);

  async function externalGateways() {
    const { resources } = await readCatalog(services.home, ["gateway"]);
    return resources.filter((gateway): gateway is ExternalGateway => gateway.kind === "gateway" && isExternalGateway(gateway));
  }

  const externalSummary = ({ id, name, description, protocol, endpoint, models, defaultModel, apiKey, tags }: ExternalGateway) => ({
    id, name, description, entryKind: "external", protocol, endpoint, models, defaultModel, tags,
    ...(apiKey && { apiKeySecretRef: apiKey.$secret }),
  });

  async function assertGateDestinationUnchanged(pluginId: string, params: Record<string, unknown>): Promise<void> {
    if (typeof params.id !== "string" || !params.id.trim() || params.document === undefined) return;
    const draft = validateGateway(params.id, params.document);
    let saved: { diskDigest?: unknown; entryKind?: unknown } | undefined;
    try {
      saved = await services.trackPluginCall(pluginId,
        runtime.call(pluginId, "gateways.get", { id: params.id }, DELEGATE_CALLER)) as typeof saved;
    } catch (error) {
      if (isVortexError(error) && error.code === "NOT_FOUND") return;
      throw error;
    }
    if (saved?.entryKind === "group" && draft.entryKind === "group") return;
    if (typeof saved?.diskDigest !== "string" || gatewayDestinationDigest(draft) !== saved.diskDigest) {
      throw failedPrecondition("Gateway destination or proxy changed; configure it in the Gateway UI.");
    }
  }

  return async (input: Record<string, unknown>, caller: RpcCallContext): Promise<unknown> => {
    if (caller.callerKind === "plugin" && caller.callerId !== secretaryPluginId)
      throw forbidden("Secretary delegation requires the official secretary plugin.");

    const method = nonEmptyString(input.method, "method");
    const params = input.params === undefined ? {} : object(input.params, "params");

    switch (input.target) {
      case "plugin": {
        const pluginId = nonEmptyString(input.pluginId, "pluginId");
        const gateway = authority.hasPrivilege(pluginId, "gateway");
        const gatewayMethod = GATE_QUERIES.has(method) || GATE_MUTATIONS.has(method);
        if (!authority.isOfficial(pluginId) || (!DELEGATE_PLUGIN_IDS.includes(pluginId) && !(gateway && gatewayMethod)) ||
          DELEGATE_PLUGIN_DENYLIST.includes(method) || method.startsWith("market.")) {
          throw forbidden("Plugin method unavailable for secretary delegation.");
        }
        if (gatewayMethod && !gateway) {
          if (GATE_MUTATIONS.has(method)) throw failedPrecondition("An official model gateway plugin is required for this action.");
          const rows = await externalGateways();
          if (method === "gateways.list") return { gateways: rows.map(externalSummary) };
          const id = checkId(params.id);
          const row = rows.find(gateway => gateway.id === id);
          if (!row) throw notFound("Gateway configuration was not found.");
          return externalSummary(row);
        }
        if (gateway && GATE_MUTATIONS.has(method)) {
          const doc = params.document;
          if ((doc && typeof doc === "object" && "entryKind" in doc && doc.entryKind === "external") ||
            (typeof params.id === "string" && (await externalGateways()).some(gateway => gateway.id === params.id))) {
            throw failedPrecondition("External gateways are maintained through the open format and desktop settings.");
          }
          if (GATE_DRAFT_METHODS.has(method)) await assertGateDestinationUnchanged(pluginId, params);
        }
        return services.trackPluginCall(pluginId, runtime.call(pluginId, method, params, DELEGATE_CALLER));
      }
      case "core":
        if (method.startsWith("terminal.") || Object.hasOwn(CORE_TERMINAL_POLICY, method) ||
            DELEGATE_CORE_DENYLIST.includes(method) || !Object.hasOwn(CORE_BASE_POLICY, method))
          throw forbidden("Core method unavailable for secretary delegation.");
        return runtime.call("vortex.core", method, params, DELEGATE_CALLER);
      case "host":
        if (!Object.hasOwn(hostMethods, method)) throw forbidden("Host method unavailable for secretary delegation.");
        if (method === "preferences.update" && Object.hasOwn(params, "externalMcpEnabled") &&
            (caller.callerKind !== "host" || caller.windowKind === "standalone")) {
          throw forbidden("外部客户端 MCP 接入只能在 Hikoo 主窗口中修改。");
        }
        return hostMethods[method](params);
      default:
        throw invalidArgument("Expected a plugin, core, or host target.");
    }
  };
}
