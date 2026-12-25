import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  invalidArgument, isEncryptedProxyProtocol, notFound, PROXY_NODE_DIRECT, PROXY_NODE_SYSTEM, unavailable,
  type NetworkEgressEndpoint, type NetworkRoutingConfig, type ProxyKernelInstallParams, type ProxyNode,
  type ResolvedSandboxPolicy, type RpcHandler, type SandboxEgressMode,
} from "@hikoo-core/ai-law-contracts";
import {
  assertWritableSpecVersion, checkId, isLiteralLoopbackHost, matchesDomainPattern, networkRoutingPath, normalizeGatewayProxyUrl,
  readNetworkRoutingConfig, resolveEgressNode,
  validateNetworkRoutingSave, validateProxyNodeSecret, validateStandardProxyAuth, writeNetworkRoutingConfig,
} from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue } from "@hikoo-core/ai-tide-core";
import {
  EgressProxyServer, parseProxyImport, probeProxyEndpoint, probeProxyNode, resolveEgressProxy, type EgressProxyOptions,
} from "@hikoo-core/ai-tide-core/net";
import { NetworkImports } from "./network-imports.js";
import { RequiredDownloadProxyError, type DownloadProxy } from "./public-download.js";
import type { UserTagsService } from "./user-tags-service.js";
import type { SecretVault } from "./vault.js";
import { XrayManager } from "./xray-manager.js";

interface ProxyLease { url: string; release(): Promise<void> }
export interface HarnessProxyPolicy {
  policy?: Pick<ResolvedSandboxPolicy, "localPortMode" | "allowedLocalPorts" | "egressMode" | "allowedDomains">;
  readPolicy?(): Promise<HarnessProxyPolicy["policy"]>;
  listLocalPorts?(): Promise<readonly number[]>;
}

function effectiveEgressMode(config: NetworkRoutingConfig, policy: HarnessProxyPolicy["policy"]): SandboxEgressMode {
  return policy?.egressMode ?? config.defaultEgressMode ?? (config.harnessLockdown ? "proxy-only" : "proxy-routed");
}
type Changed = (event: { kind: string; id?: string }) => void;

function installParams(params: Record<string, unknown>): ProxyKernelInstallParams {
  if (params.mode === "local" && typeof params.binaryPath === "string" && Object.keys(params).every(k => k === "mode" || k === "binaryPath"))
    return { mode: "local", binaryPath: params.binaryPath };
  if ((params.mode === undefined || params.mode === "download") && Object.keys(params).every(k => k === "mode"))
    return { mode: "download" };
  throw invalidArgument("Expected an official download or a local Xray binary path.");
}

export class NetworkService {
  private readonly writes = new SerialQueue();
  /** Testing all nodes starts one kernel per node. Only one of them waits in `writes`, so a real connection is next in line. */
  private readonly probeStarts = new SerialQueue();
  private readonly servers = new Set<EgressProxyServer>();
  private readonly endpoints = new Map<string | null, Promise<ProxyLease>>();
  private readonly imports = new NetworkImports();
  private readonly xray: XrayManager;
  private disposed = false;

  constructor(private readonly home: string, private readonly vault: SecretVault, private readonly tags: Pick<UserTagsService, "updateMany">,
    private readonly changed: Changed,
    options: { privateRoot?: string; idleMs?: number; discoverXray?: () => Promise<string[]> } = {}) {
    this.xray = new XrayManager(home, options.privateRoot ? join(options.privateRoot, "xray-runtime") : join(home, "runtime", "xray"),
      id => vault.proxyNodeSecret(id), target => this.kernelDownloadProxy(target), options.idleMs, options.discoverXray);
  }

  private async migrate(): Promise<NetworkRoutingConfig> {
    const legacy = await readJsonFile<{ defaultProxy?: { enabled: boolean; url?: string } }>(join(this.home, "gateway-settings.json"));
    const proxy = legacy?.defaultProxy;
    const config: NetworkRoutingConfig = { specVersion: "1", nodes: [], rules: [],
      defaultNodeId: proxy && !proxy.enabled ? PROXY_NODE_DIRECT : PROXY_NODE_SYSTEM };
    if (proxy?.url) {
      const imported = parseProxyImport(normalizeGatewayProxyUrl(proxy.url)).nodes[0]?.node;
      if (!imported) throw invalidArgument("Cannot import the existing gateway default proxy.");
      const id = "legacy-default";
      const raw = this.vault.legacyDefaultProxyRecord();
      if (raw && !this.vault.hasProxyNodeAuth(id)) {
        const { username = "", password = "" } = JSON.parse(raw);
        if (username || password) await this.vault.setProxyNodeAuth(id, validateStandardProxyAuth(username, password));
      }
      config.nodes.push({ ...imported, id, name: "原默认代理", enabled: proxy.enabled, hasAuth: this.vault.hasProxyNodeAuth(id) });
      if (proxy.enabled) config.defaultNodeId = id;
    }
    return writeNetworkRoutingConfig(this.home, config);
  }

  private async loadConfig(): Promise<NetworkRoutingConfig> {
    return await readNetworkRoutingConfig(this.home) ?? this.migrate();
  }

  config(): Promise<NetworkRoutingConfig> { return this.writes.run(() => this.loadConfig()); }

  async recover() {
    await this.xray.recover();
    // Remove encrypted records for nodes absent from the last published routing config.
    await this.writes.run(async () => {
      const config = await readNetworkRoutingConfig(this.home).catch(() => undefined);
      if (config) await this.vault.pruneProxyNodeSecrets(new Set(config.nodes.map(n => n.id)));
    });
    await this.endpoint();
  }

  downloadProxy: DownloadProxy = async target => {
    try {
      const config = await this.config();
      const id = resolveEgressNode(target.hostname, config);
      const node = config.nodes.find(entry => entry.id === id);
      if (node && isEncryptedProxyProtocol(node.protocol)) {
        const lease = await this.acquire(node.id, "download:" + randomUUID());
        return { ...lease.proxy, release: lease.release };
      }
      return await resolveEgressProxy(config, target, id, id => this.vault.proxyNodeAuth(id));
    } catch (error) { throw new RequiredDownloadProxyError(error); }
  };

  private async kernelDownloadProxy(target: URL) {
    const config = await this.config();
    const route = resolveEgressNode(target.hostname, config);
    const selected = config.nodes.find(node => node.id === route);
    const id = selected && isEncryptedProxyProtocol(selected.protocol) ? PROXY_NODE_SYSTEM : route;
    return resolveEgressProxy(config, target, id, id => this.vault.proxyNodeAuth(id));
  }

  private hasSecret(node: ProxyNode): boolean {
    const secret = this.vault.proxyNodeSecret(node.id);
    if (node.protocol === "vless" || node.protocol === "vmess") return Boolean(secret?.uuid);
    if (node.protocol === "trojan" || node.protocol === "ss") return Boolean(secret?.password);
    return typeof secret?.username === "string" && typeof secret.password === "string" && Boolean(secret.username || secret.password);
  }

  private withAuth(config: NetworkRoutingConfig): NetworkRoutingConfig {
    return { ...config, nodes: config.nodes.map(node => ({ ...node, hasAuth: this.hasSecret(node) })) };
  }

  private node(id: string, config: NetworkRoutingConfig) {
    const node = config.nodes.find(entry => entry.id === id);
    if (!node) throw notFound("Proxy node not found: " + id);
    return node;
  }

  private acquire(id: string, holderId: string, socketUse = false, probe = false) {
    return this.writes.run(async () => {
      if (this.disposed) throw unavailable("Network service is stopping.");
      const node = this.node(id, await this.loadConfig());
      if (!isEncryptedProxyProtocol(node.protocol) || (!probe && node.enabled === false))
        throw unavailable("The selected encrypted proxy is unavailable.");
      return this.xray.acquireNode(node, holderId, socketUse);
    });
  }

  private async open(pinned?: string, harnessId?: string, checkAccess?: EgressProxyOptions["checkAccess"]): Promise<ProxyLease> {
    if (this.disposed) throw unavailable("Network service is stopping.");
    const holders = new Set<string>(pinned ? ["endpoint:" + pinned] : []);
    const server = new EgressProxyServer({
      getConfig: () => this.config(),
      checkAccess,
      resolveNode: resolveEgressNode,
      resolveAuth: id => this.vault.proxyNodeAuth(id),
      pinnedNodeId: pinned,
      resolveEncryptedNode: async node => {
        const holder = (harnessId ? "harness:" + harnessId : pinned ? "endpoint" : "route") + ":" + node.id;
        const lease = await this.acquire(node.id, holder, !harnessId);
        if (harnessId) holders.add(holder);
        if (!this.servers.has(server)) {
          await lease.release();
          throw unavailable("Egress proxy is stopping.");
        }
        return { ...lease.proxy, finish: lease.finish };
      },
    });
    this.servers.add(server);
    const release = async () => {
      this.servers.delete(server);
      try { await server.dispose(); }
      finally { await Promise.all([...holders].map(id => this.xray.releaseHolder(id))); }
    };
    try { return { url: await server.start(), release }; }
    catch (error) { await release(); throw error; }
  }

  async endpoint(rawId?: unknown): Promise<NetworkEgressEndpoint> {
    const nodeId = rawId == null || rawId === "" ? null : checkId(rawId);
    if (nodeId && nodeId !== PROXY_NODE_DIRECT && nodeId !== PROXY_NODE_SYSTEM) {
      const node = this.node(nodeId, await this.config());
      if (isEncryptedProxyProtocol(node.protocol)) await this.acquire(nodeId, "endpoint:" + nodeId);
    }
    let opening = this.endpoints.get(nodeId);
    if (!opening) {
      opening = this.open(nodeId ?? undefined);
      this.endpoints.set(nodeId, opening);
      void opening.catch(() => { if (this.endpoints.get(nodeId) === opening) this.endpoints.delete(nodeId); });
    }
    return { url: (await opening).url, mode: nodeId === PROXY_NODE_DIRECT ? "direct" : "proxy", nodeId };
  }

  async openHarnessProxy({ policy, readPolicy, listLocalPorts }: HarnessProxyPolicy = {}) {
    const egressMode = effectiveEgressMode(await this.config(), policy);
    let proxyPort: number;
    const lease = await this.open(undefined, randomUUID(), async (target, config) => {
      const current = readPolicy ? await readPolicy() : policy;
      const host = target.hostname;
      if (isLiteralLoopbackHost(host)) {
        if (current?.localPortMode !== "restricted") return;
        const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
        if (port === proxyPort || current.allowedLocalPorts.includes(port) || (await listLocalPorts?.())?.includes(port)) return;
        return "local-port-restricted";
      }
      if (effectiveEgressMode(config, current) === "offline") return "egress-offline";
      if (config.blockedDomains?.some(pattern => matchesDomainPattern(host, pattern))) return "domain-blocked";
      const allowed = current?.allowedDomains.length ? current.allowedDomains : config.allowedDomains;
      if (allowed?.length && !allowed.some(pattern => matchesDomainPattern(host, pattern))) return "domain-not-allowed";
    });
    proxyPort = Number(new URL(lease.url).port);
    return { ...lease, egressMode, localPortMode: policy?.localPortMode ?? "all-local" as const };
  }

  async test(rawId: unknown) {
    const id = checkId(rawId);
    const node = this.node(id, await this.config());
    if (!isEncryptedProxyProtocol(node.protocol)) return probeProxyNode(node, this.vault.proxyNodeAuth(id));
    const lease = await this.probeStarts.run(() => this.acquire(id, "probe:" + randomUUID(), false, true));
    try { return await probeProxyEndpoint(lease.proxy); }
    finally { await lease.release(); }
  }

  private async invalidate(id: string) {
    const opening = this.endpoints.get(id);
    this.endpoints.delete(id);
    const lease = await opening?.catch(() => undefined);
    await lease?.release();
  }

  private async saveRouting(params: Record<string, unknown>) {
    const { config: candidate, nodeAuth, nodeUserTags } = validateNetworkRoutingSave(params);
    const file = networkRoutingPath(this.home);
    const previous = await readJsonFile<unknown>(file).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
    });
    assertWritableSpecVersion(previous, file);

    const publish = () => this.vault.commitProxyNodeSecrets(nodeAuth, () => {
      const next = this.withAuth(candidate);
      return this.xray.syncConfig(next, () => writeNetworkRoutingConfig(this.home, next));
    }, new Set(candidate.nodes.map(node => node.id)));
    const saved = await (nodeUserTags === undefined ? publish() : this.tags.updateMany("proxy-node", nodeUserTags, publish));
    const enabled = new Set(saved.nodes.filter(node => node.enabled !== false &&
      !(nodeAuth.get(node.id) === null && isEncryptedProxyProtocol(node.protocol))).map(node => node.id));
    for (const id of this.endpoints.keys()) {
      if (id && id !== PROXY_NODE_DIRECT && id !== PROXY_NODE_SYSTEM && !enabled.has(id)) await this.invalidate(id).catch(() => undefined);
    }
    this.changed({ kind: "network-routing" });
    return { ...saved, ...(nodeUserTags && { nodeUserTags: Object.fromEntries(nodeUserTags) }) };
  }

  private async saveNodeAuth(params: Record<string, unknown>, clear: boolean) {
    const id = checkId(params.nodeId), config = await this.loadConfig();
    const secret = clear ? null : validateProxyNodeSecret(this.node(id, config), params);
    const result = await this.vault.commitProxyNodeSecrets(new Map([[id, secret]]), () =>
      this.xray.syncConfig(config, async () => ({ nodeId: id, hasAuth: !clear })));
    if (clear && config.nodes.some(node => node.id === id && isEncryptedProxyProtocol(node.protocol)))
      await this.invalidate(id).catch(() => undefined);
    this.changed({ kind: "network-routing", id });
    return result;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.writes.run(async () => {
      this.imports.dispose();
      this.endpoints.clear();
      await Promise.all([...this.servers].map(server => server.dispose()));
      this.servers.clear();
      await this.xray.dispose();
    });
  }

  methods() {
    return {
      "network.routing.get": () => this.writes.run(async () => this.withAuth(await this.loadConfig())),
      "network.routing.save": p => this.writes.run(() => this.saveRouting(p)),
      "network.nodes.setAuth": p => this.writes.run(() => this.saveNodeAuth(p, false)),
      "network.nodes.clearAuth": p => this.writes.run(() => this.saveNodeAuth(p, true)),
      "network.nodes.revealSecret": p => this.writes.run(async () => {
        const node = this.node(checkId(p.nodeId), await this.loadConfig());
        const auth = this.vault.proxyNodeSecret(node.id);
        return { nodeId: node.id, hasAuth: this.hasSecret(node), username: auth?.username ?? null,
          password: auth?.password ?? null, uuid: auth?.uuid ?? null };
      }),
      "network.nodes.test": p => this.test(p.nodeId),
      "network.nodes.importParse": p => this.imports.preview(p),
      "network.nodes.importCommit": p => this.writes.run(async () => {
        const result = await this.imports.commit(p, this.withAuth(await this.loadConfig()), this.vault, this.home);
        this.changed({ kind: "network-routing" });
        return result;
      }),
      "network.egress.endpoint": p => this.endpoint(p.nodeId),
      "network.kernel.status": () => this.xray.status(),
      "network.kernel.install": p => this.xray.install(installParams(p)),
      "network.kernel.uninstall": () => this.xray.uninstall(),
    } satisfies Record<string, RpcHandler>;
  }
}
