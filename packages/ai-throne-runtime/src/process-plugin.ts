import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import {
  invalidArgument,
  forbidden,
  unavailable,
  type PluginContext,
  type PluginInstance,
  type PluginManifest,
  type RpcHandler,
} from "@hikoo-core/ai-law-contracts";
import {
  buildIsolatedEnv, JsonRpcPeer, LineTransport, redactLogText, resolveElectronNodeExecPath, runProcess, spawnOwned, stopOwned, unpackedPath,
} from "@hikoo-core/ai-tide-core";
import { communityCli, communityWorker, needsCommunitySandbox, type CommunityScope } from "./community-sandbox.js";
import { fetchCommunity } from "./community-egress.js";
import { flushProcessLog, withRpcInternalLogging } from "./plugin-logger.js";
import type { DownloadProxy } from "./public-download.js";
import { isTurnRpc } from "./turn-rpc.js";

export interface ProcessPluginOptions {
  manifest: PluginManifest;
  baseDir: string;
  context: PluginContext;
  env?: Record<string, string>;
  timeoutMs?: number;
  onExit?: () => void;
  community?: CommunityScope;
  downloadProxy?: DownloadProxy;
}

interface ActivateResponse {
  methods?: string[];
  uiUrl?: string;
}

const nativeDirectoryKeys = new Map<string, string[]>([
  ["vortex.adapter.claude-code", ["CLAUDE_CONFIG_DIR"]],
  ["vortex.adapter.codex", ["CODEX_HOME"]],
  ["vortex.adapter.opencode", ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]],
  ["vortex.adapter.antigravity", ["ANTIGRAVITY_CONFIG_DIR", "ANTIGRAVITY_APP_DATA_DIR"]],
  ["vortex.adapter.gemini-cli", ["GEMINI_CLI_HOME"]],
  ["vortex.adapter.copilot-cli", ["COPILOT_HOME"]],
  ["vortex.adapter.kiro-cli", ["KIRO_HOME"]],
  ["vortex.adapter.amp-cli", ["XDG_CONFIG_HOME", "XDG_DATA_HOME"]],
  ["vortex.adapter.auggie-cli", ["AUGMENT_HOME"]],
  ["vortex.adapter.goose-cli", ["XDG_CONFIG_HOME", "XDG_DATA_HOME"]],
  ["vortex.adapter.cline-cli", ["CLINE_DIR"]],
  ["vortex.adapter.vibe-cli", ["VIBE_HOME"]],
  ["vortex.adapter.openhands-cli", ["OPENHANDS_PERSISTENCE_DIR"]],
  ["vortex.adapter.pi-cli", ["PI_CODING_AGENT_DIR"]],
  ["vortex.adapter.zed-desktop", ["XDG_CONFIG_HOME"]],
]);

export async function spawnProcessPlugin(
  options: ProcessPluginOptions,
): Promise<PluginInstance> {
  const spec = options.manifest.entry;
  if (!spec?.module) throw invalidArgument("Missing executable plugin module.");
  const worker = unpackedPath(fileURLToPath(new URL("./module-worker.mjs", import.meta.url)));
  const nativeKeys = options.manifest.kind === "harness-adapter" ? nativeDirectoryKeys.get(options.manifest.id) ?? [] : [];
  if (needsCommunitySandbox(options.manifest) && !options.community) throw forbidden("The community plugin has no approved isolation policy.");
  const isolated = options.community && await communityWorker(worker, options.community);
  const child: ChildProcess = await spawnOwned(isolated?.command ?? resolveElectronNodeExecPath(), isolated?.args ?? [worker], {
    cwd: options.baseDir,
    env: options.community ? { ELECTRON_RUN_AS_NODE: "1", OPENSSL_CONF: "/dev/null", HOME: options.context.dataDir, TMPDIR: options.context.cacheDir }
      : buildIsolatedEnv(process.env, {
      ELECTRON_RUN_AS_NODE: "1",
      HIKOO_HOME: options.context.homeDir,
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
      TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
      ...(process.env.DSH_PERMISSION_MODE ? { DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE } : {}),
      ...Object.fromEntries(nativeKeys.map(key => [key, process.env[key]])),
      ...options.env,
      ...(options.manifest.privileges?.includes("market") && process.env.HIKOO_MARKET_REPO
        ? { HIKOO_MARKET_REPO: process.env.HIKOO_MARKET_REPO }
        : {}),
      VORTEX_PLUGIN_ID: options.manifest.id,
      VORTEX_PLUGIN_DATA_DIR: options.context.dataDir,
      VORTEX_PLUGIN_CONFIG_DIR: options.context.configDir,
      VORTEX_PLUGIN_CACHE_DIR: options.context.cacheDir,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  if (!child.stdin || !child.stdout) {
    await stopOwned(child);
    throw unavailable(`Failed to open stdio pipes for plugin "${options.manifest.id}".`);
  }

  let stderrBuf = "";
  const emitStderr = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    const tag = /^\[(DEBUG|INFO|WARN|ERROR)\]\s+/.exec(line);
    const level = tag ? tag[1].toLowerCase() as keyof PluginContext["logger"] : "warn";
    options.context.logger[level](redactLogText(tag ? line.slice(tag[0].length) : line), { source: "stderr" });
    if (level === "error") flushProcessLog();
  };
  const flushStderr = () => {
    if (!stderrBuf) return;
    const rest = stderrBuf;
    stderrBuf = "";
    emitStderr(rest);
  };
  const drainStderr = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    flushStderr();
  };
  if (child.stderr) {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuf += chunk;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const line of lines) emitStderr(line);
    });
    child.stderr.on("end", flushStderr);
    child.stderr.on("close", flushStderr);
  }

  const transport = new LineTransport({
    input: child.stdout,
    output: child.stdin,
  });
  const peer = new JsonRpcPeer(transport, {
    defaultTimeoutMs: options.timeoutMs ?? 120_000,
  });
  const handle = (method: string, fn: RpcHandler) => peer.onRequest(method, withRpcInternalLogging(options.context.logger, p => ({
    method, targetPlugin: p.pluginId, targetCapability: p.capability, targetMethod: p.method,
  }), fn));

  const ownedCli = new Map<AbortController, ReturnType<typeof runProcess>>();
  const outgoing = new Set<AbortController>();
  let closing = false;
  handle("host.fetchCommunity", async params => {
    const scope = options.community;
    if (closing || !scope?.alive() || !scope.egressHosts.length) throw forbidden("Community HTTPS is unavailable for this worker.");
    const abort = new AbortController();
    outgoing.add(abort);
    try { return await fetchCommunity(params, scope.egressHosts, abort.signal, options.downloadProxy); }
    finally { outgoing.delete(abort); }
  });
  handle("host.execApprovedCli", async ({ file, args, cwd, timeoutMs }) => {
    const scope = options.community;
    if (closing || !scope?.alive() || !scope.cli || typeof file !== "string" ||
      !Array.isArray(args) || args.length > 128 || !args.every(arg => typeof arg === "string" && arg.length <= 65_536) ||
      await realpath(file) !== scope.cli || (cwd !== undefined && (typeof cwd !== "string" || await realpath(cwd) !== scope.workspace))) {
      throw forbidden("The community worker may launch only its host-approved executable and workspace.");
    }
    const launch = await communityCli(args, scope);
    if (closing || !scope.alive()) throw forbidden("The community session has ended.");
    const abort = new AbortController();
    const running = runProcess(launch.command, launch.args, { cwd: scope.workspace ?? options.context.dataDir,
      env: { HOME: options.context.dataDir, TMPDIR: options.context.cacheDir },
      signal: abort.signal, timeoutMs: typeof timeoutMs === "number" && timeoutMs > 0 ? Math.min(timeoutMs, 120_000) : 120_000 });
    ownedCli.set(abort, running);
    const result = await running.finally(() => ownedCli.delete(abort));
    if (result.error || result.timedOut || result.code !== 0 || result.stdoutTruncated) {
      throw unavailable("The approved community executable did not complete.", { exitCode: result.code, timedOut: result.timedOut });
    }
    return { stdout: result.stdout, stderr: result.stderr };
  });
  let stoppingCli: Promise<void> | undefined;
  function stopCli() { return stoppingCli ??= (async () => {
    closing = true;
    for (const pending of outgoing) pending.abort();
    const operations = [...ownedCli];
    for (const [abort] of operations) abort.abort();
    const results = await Promise.all(operations.map(([, result]) => result));
    if (results.some(result => result.terminationConfirmed === false)) throw unavailable("Community CLI process tree did not stop.");
  })(); }

  // Expose host bridge calls back to the child plugin process.
  const channel = options.community && options.manifest.kind === "capability";
  const permitted = (cap: string) => !options.community || channel && (cap === "channel.bridge" || cap === "hikoo.core");
  const available = () => options.context.host.listCapabilities().filter(cap => permitted(cap.name));
  handle("host.callCapability", (params) => {
    const capability = String(params.capability ?? "");
    const method = String(params.method ?? "");
    const innerParams =
      params.params && typeof params.params === "object" && !Array.isArray(params.params)
        ? (params.params as Record<string, unknown>)
        : {};
    let pluginId = typeof params.pluginId === "string" ? params.pluginId : undefined;
    if (options.community) {
      if (!options.community.alive()) throw forbidden("Community plugin is disabled.");
      if (channel && capability === "channel.bridge" && pluginId === "hikoo.as-ai-has-written" && method === "channelBridge.inbound") {
        // The resource owner validates the account and binding again.
      } else if (channel && capability === "hikoo.core" && ["secrets.set", "secrets.delete", "secrets.status", "secrets.readOwn"].includes(method)
        && (!pluginId || pluginId === "vortex.core") && typeof innerParams.key === "string" &&
        innerParams.key.startsWith("plugins/" + options.manifest.id + "/")) {
        pluginId = "vortex.core";
      } else throw forbidden("This host method is outside the approved community capability.");
    }
    return options.context.host.callCapability(
      capability,
      method,
      innerParams,
      pluginId ? { pluginId } : undefined,
    );
  });
  handle("host.listCapabilities", available);
  handle("host.listCapabilityProviders", (params) => {
    const capability = String(params.capability ?? "");
    return permitted(capability) ? options.context.host.listCapabilityProviders(capability) : [];
  });
  peer.onNotification("host.emitEvent", (params) => {
    if (typeof params.topic === "string" && (!options.community || options.community.alive() &&
      (channel ? params.topic.startsWith(options.manifest.id + ".") : params.topic === "adapter.session.event"))) {
      options.context.host.emitEvent(params.topic, params.payload);
    }
  });

  child.once("exit", () => {
    void stopCli().catch(error => options.context.logger.error(String(error)));
    options.onExit?.();
  });
  const subscriptions = new Map<string, () => void>();
  peer.onNotification("host.subscribe", ({ topic }) => {
    if (!options.community && typeof topic === "string" && !subscriptions.has(topic)) subscriptions.set(topic,
      options.context.host.onEvent(topic, payload => peer.notify("host.event", { topic, payload })));
  });
  peer.onNotification("host.unsubscribe", ({ topic }) => {
    if (typeof topic === "string") { subscriptions.get(topic)?.(); subscriptions.delete(topic); }
  });
  transport.onClose(() => { for (const off of subscriptions.values()) off(); subscriptions.clear(); });
  function registry() {
    const capabilities = available();
    return { capabilities, providers: Object.fromEntries(capabilities.map(c => [c.name, options.context.host.listCapabilityProviders(c.name)])) };
  }
  const offRegistry = options.context.host.onEvent("throne.registry.changed", () => peer.notify("host.registry", registry()));
  transport.onClose(offRegistry);
  const activation = await peer.call<ActivateResponse>("plugin.activate", {
    registry: registry(), pluginId: options.manifest.id, version: options.manifest.version, module: spec?.module, homeDir: options.context.homeDir,
    dataDir: options.context.dataDir,
    configDir: options.context.configDir,
    cacheDir: options.context.cacheDir,
    communityCli: options.community?.cli !== undefined,
    communityEgress: !!options.community?.egressHosts.length,
  }, options.timeoutMs ?? 30_000).catch(async (error) => {
    peer.close();
    await drainStderr();
    await Promise.all([stopOwned(child), stopCli()]);
    throw error;
  });

  const declaredMethods = new Set<string>(activation?.methods ?? []);
  for (const cap of options.manifest.capabilities ?? []) {
    for (const method of cap.methods ?? []) declaredMethods.add(method);
  }

  const methods: Record<string, RpcHandler> = Object.create(null);
  for (const method of declaredMethods) {
    if (options.community && !options.manifest.capabilities?.some(cap => cap.methods?.includes(method))) continue;
    methods[method] = (params, context) => {
      if (options.community && !options.community.alive()) throw forbidden("Community plugin is disabled.");
      return peer.call("plugin.call", { method, params, context }, isTurnRpc(method, params) ? 0 : 900_000);
    };
  }

  const dispose = async (): Promise<void> => {
    closing = true;
    const cliStopped = stopCli();
    void cliStopped.catch(() => undefined);
    if (!peer.isClosed) {
      if (!options.community || options.community.alive()) await peer.call("plugin.dispose", {}, 3_000).catch(() => undefined);
      peer.close();
    }
    await drainStderr();
    const [workerStopped] = await Promise.all([stopOwned(child), cliStopped]);
    if (!workerStopped && options.community) throw unavailable(`Community plugin process tree ${child.pid} did not stop.`);
  };

  return {
    methods,
    ...(typeof activation?.uiUrl === "string" ? { uiUrl: activation.uiUrl } : {}),
    dispose,
  };
}
