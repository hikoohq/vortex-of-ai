import { Console } from "node:console";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import {
  invalidArgument,
  notSupported,
  type CapabilityDeclaration,
  type CapabilityProviderInfo,
  type PluginContext,
  type PluginInstance,
  type PluginLogger,
  type PluginModule,
  type RpcCallContext,
  type RpcHandler,
} from "@hikoo-core/ai-law-contracts";
import { string as nonEmptyString } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { formatPluginLogText, withRpcInternalLogging } from "./plugin-logger.js";
import { gatewayWizardTimeoutMs, isTurnRpc } from "./turn-rpc.js";

const peer = new JsonRpcPeer(
  new LineTransport({
    input: process.stdin,
    output: process.stdout,
    onClose: () => {
      void Promise.resolve(instance?.dispose?.()).finally(() => process.exit());
    },
  }),
);
// stdout is the protocol channel, including while the module is being imported.
globalThis.console = new Console(process.stderr, process.stderr);
function writeLog(level: string, message: string, meta?: Record<string, unknown>) {
  process.stderr.write("[" + level + "] " + formatPluginLogText(message, meta) + "\n");
}
const logger: PluginLogger = {
  debug: (message, meta) => writeLog("DEBUG", message, meta),
  info: (message, meta) => writeLog("INFO", message, meta),
  warn: (message, meta) => writeLog("WARN", message, meta),
  error: (message, meta) => writeLog("ERROR", message, meta),
};
let instance: PluginInstance | undefined;
let activePluginId: string | undefined;
function handle(method: string, fn: RpcHandler) {
  peer.onRequest(method, withRpcInternalLogging(logger, p => ({
    method, targetPlugin: method === "plugin.activate" ? p.pluginId : activePluginId, targetMethod: p.method,
  }), fn));
}
type Registry = {
  capabilities: CapabilityDeclaration[];
  providers: Record<string, CapabilityProviderInfo[]>;
};
let registry: Registry = { capabilities: [], providers: {} };
peer.onNotification("host.registry", (data) => {
  registry = data as Registry;
});
const listeners = new Map<string, Set<(payload: unknown) => void>>();
peer.onNotification("host.event", ({ topic, payload }) => {
  if (typeof topic === "string") for (const fn of listeners.get(topic) ?? []) fn(payload);
});
handle("plugin.activate", async (p) => {
  if (instance) throw invalidArgument("Plugin already active.");
  const module = nonEmptyString(p.module, "module"), pluginId = nonEmptyString(p.pluginId, "pluginId");
  const homeDir = nonEmptyString(p.homeDir, "homeDir"), dataDir = nonEmptyString(p.dataDir, "dataDir");
  const cacheDir = nonEmptyString(p.cacheDir, "cacheDir"), configDir = nonEmptyString(p.configDir, "configDir");
  const root = await realpath(process.cwd());
  const entry = await realpath(resolve(root, module));
  if (!isPathWithin(root, entry)) throw invalidArgument("Plugin module outside bundle.");
  if (p.communityCli === true) {
    // Compatibility for promise-based adapter calls. The OS profile prevents
    // direct spawning and the host owns the executable and its process group.
    const childProcess = createRequire(import.meta.url)("node:child_process") as { execFile: unknown };
    childProcess.execFile = Object.assign(() => {
      throw invalidArgument("Use promisified execFile for the approved community CLI.");
    }, { [promisify.custom]: (file: string, args: string[] = [], options: { cwd?: string; timeout?: number } = {}) =>
      peer.call("host.execApprovedCli", { file, args, cwd: options.cwd, timeoutMs: options.timeout }, 125_000),
    });
    syncBuiltinESMExports();
  }
  if (p.communityEgress === true) {
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = request.body ? Buffer.from(await request.arrayBuffer()).toString("base64") : undefined;
      const reply = await peer.call<{ status: number; headers: [string, string][]; body: string }>("host.fetchCommunity",
        { url: request.url, method: request.method, headers: Object.fromEntries(request.headers.entries()), body }, 25_000);
      const bytes = request.method === "HEAD" || [204, 205, 304].includes(reply.status) ? null : Buffer.from(reply.body, "base64");
      return new Response(bytes, { status: reply.status, headers: reply.headers });
    };
  }
  const imported = await import(pathToFileURL(entry).href);
  const mod: PluginModule = imported.default ?? imported.plugin;
  if (
    mod?.manifest?.id !== pluginId ||
    mod.manifest.version !== p.version ||
    typeof mod.activate !== "function"
  )
    throw invalidArgument("Module identity does not match its installed manifest.");
  registry = p.registry as Registry;
  const context: PluginContext = {
    pluginId,
    homeDir,
    dataDir,
    cacheDir,
    configDir,
    logger,
    host: {
      callCapability: (capability, method, params, options) =>
        peer.call(
          "host.callCapability",
          { capability, method, params, pluginId: options?.pluginId },
          isTurnRpc(method, params) ? 0 : gatewayWizardTimeoutMs(method, params) ?? 120_000,
        ),
      listCapabilities: () => registry.capabilities,
      listCapabilityProviders: (capability) => registry.providers[capability] ?? [],
      emitEvent: (topic, payload) => peer.notify("host.emitEvent", { topic, payload }),
      onEvent(topic, fn) {
        let set = listeners.get(topic);
        if (!set) {
          listeners.set(topic, (set = new Set()));
          peer.notify("host.subscribe", { topic });
        }
        set.add(fn);
        return () => {
          if (set.delete(fn) && !set.size) {
            listeners.delete(topic);
            peer.notify("host.unsubscribe", { topic });
          }
        };
      },
    },
  };
  activePluginId = pluginId;
  instance = await mod.activate(context);
  return { methods: Object.keys(instance.methods ?? {}), uiUrl: instance.uiUrl };
});
handle("plugin.call", ({ method, params, context }) => {
  if (!instance?.methods || typeof method !== "string" || !Object.hasOwn(instance.methods, method))
    throw notSupported("Unknown plugin method.");
  return instance.methods[method](params as Record<string, unknown>, context as RpcCallContext);
});
handle("plugin.dispose", async () => {
  const current = instance;
  instance = undefined;
  await current?.dispose?.();
  return true;
});
