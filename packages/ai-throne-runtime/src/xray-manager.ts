import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chmod, mkdir, rm, rmdir, writeFile } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  busy, DETAIL_CODES, failedPrecondition, isEncryptedProxyProtocol, isVortexError, unavailable, XRAY_VERSION,
  type NetworkRoutingConfig, type ProxyKernelInstallParams, type ProxyKernelStatus, type ProxyNode, type ProxyNodeSecret,
} from "@hikoo-core/ai-law-contracts";
import { configDigest } from "@hikoo-core/ai-scroll-spec";
import { redactSecrets, SerialQueue, spawnOwned } from "@hikoo-core/ai-tide-core";
import type { ProxyAuthCredentials, ResolvedProxyConfig } from "@hikoo-core/ai-tide-core/net";
import { XRAY_REPOSITORY, XrayKernel, type XrayBinary } from "./xray-kernel.js";
import type { DownloadProxy } from "./public-download.js";

const loopback = "127.0.0.1";

type ActiveNode = {
  node: ProxyNode;
  secret: ProxyNodeSecret;
  digest: string;
  port: number;
  auth: ProxyAuthCredentials;
};
type NodeProcess = { child: ChildProcess; binary: XrayBinary };
type Holder = {
  nodeId: string;
  sockets: number;
  timer?: ReturnType<typeof setTimeout>;
};
export interface XrayNodeLease {
  readonly nodeId: string;
  readonly proxy: ResolvedProxyConfig;
  release(): Promise<void>;
  finish(): void;
}

function outbound({ node, secret }: ActiveNode) {
  const { protocol, host: address, port, xray = {} } = node;
  const security = xray.security ?? (protocol === "trojan" ? "tls" : "none");
  const { network = "tcp", sni, fingerprint, alpn } = xray;
  const servers = [{ address, port, password: secret.password }];
  const settings = protocol === "vless" ? {
    vnext: [{ address, port, users: [{ id: secret.uuid, encryption: xray.encryption ?? "none", flow: xray.flow }] }],
  } : protocol === "vmess" ? {
    vnext: [{ address, port, users: [{ id: secret.uuid, security: xray.cipher ?? "auto", alterId: xray.alterId ?? 0 }] }],
  } : protocol === "ss" ? {
    servers: [{ ...servers[0], method: xray.cipher }],
  } : { servers };
  return {
    protocol: protocol === "ss" ? "shadowsocks" : protocol, tag: "out-" + node.id, settings,
    streamSettings: {
      network: network === "tcp" ? "raw" : network, security,
      ...(security === "tls" && { tlsSettings: { serverName: sni, fingerprint, alpn, allowInsecure: xray.allowInsecure } }),
      ...(security === "reality" && { realitySettings: {
        serverName: sni, fingerprint: fingerprint ?? "chrome", password: xray.realityPublicKey,
        shortId: xray.realityShortId, spiderX: xray.realitySpiderX,
      } }),
      ...(network === "ws" && { wsSettings: { path: xray.path, host: xray.hostHeader } }),
      ...(network === "grpc" && { grpcSettings: { serviceName: xray.serviceName } }),
      ...(network === "xhttp" && { xhttpSettings: { host: xray.hostHeader, path: xray.path, mode: xray.xhttpMode } }),
    },
  };
}

function buildConfig(entry: ActiveNode) {
  const { node, port, auth } = entry;
  return {
    log: { loglevel: "warning" },
    inbounds: [{
      tag: "in-" + node.id, listen: loopback, port, protocol: "socks",
      settings: { auth: "password", accounts: [{ user: auth.username, pass: auth.password }], udp: false },
    }],
    outbounds: [{ tag: "blocked", protocol: "blackhole" }, outbound(entry)],
    routing: {
      rules: [{ type: "field", inboundTag: ["in-" + node.id], outboundTag: "out-" + node.id }],
    },
  };
}

async function pickPort(taken: ReadonlySet<number>): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const reservation = createServer();
      reservation.once("error", reject).listen(0, loopback, () => {
        const number = (reservation.address() as AddressInfo).port;
        reservation.close(error => error ? reject(error) : resolve(number));
      });
    });
    if (!taken.has(port)) return port;
  }
}

function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect(port, loopback);
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(200, () => finish(false));
    socket.once("error", () => finish(false)).once("connect", () => finish(true));
  });
}

function hasExited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
}

function waitForExit(child: ChildProcess, timeout: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.off("exit", exitedListener);
      resolve(exited);
    };
    const exitedListener = () => finish(true);
    const timer = setTimeout(() => finish(false), timeout);
    child.once("exit", exitedListener);
  });
}

export class XrayManager {
  private readonly kernel: XrayKernel;
  private readonly queue = new SerialQueue();
  private readonly holders = new Map<string, Holder>();
  private nodes = new Map<string, ActiveNode>();
  private readonly processes = new Map<string, NodeProcess>();
  private installing?: AbortController;
  private disposed = false;
  private lastError: string | null = null;

  constructor(home: string, private readonly runtimeDir: string, private readonly secretFor: (id: string) => ProxyNodeSecret | undefined,
    proxy: DownloadProxy, private readonly idleMs = 60_000, discover?: () => Promise<string[]>) {
    this.kernel = new XrayKernel(home, proxy, discover);
  }

  async status(): Promise<ProxyKernelStatus> {
    const custom = await this.kernel.customPath();
    const active = [...this.processes].filter(([, process]) => !hasExited(process.child));
    const running = active[0]?.[1];
    const binary = running?.binary ?? await this.kernel.find(custom);
    return {
      kernel: "xray-core", license: "MPL-2.0", repositoryUrl: XRAY_REPOSITORY, pinnedVersion: XRAY_VERSION,
      installed: Boolean(binary), source: binary?.source ?? "none", version: binary?.version ?? null,
      binaryPath: binary?.path ?? null, managedBinaryPath: this.kernel.managedBinaryPath, customBinaryPath: custom,
      state: this.installing ? "installing" : running ? "running" : this.lastError ? "error" : binary ? "stopped" : "missing",
      activeNodeIds: active.map(([id]) => id), pid: running?.child.pid ?? null, lastError: this.lastError,
    };
  }

  async install(params?: ProxyKernelInstallParams): Promise<ProxyKernelStatus> {
    if (this.installing) throw busy("Xray installation is already in progress.", { code: DETAIL_CODES.PROXY_KERNEL_INSTALLING });
    this.checkOpen();
    const controller = new AbortController();
    this.installing = controller;
    try {
      if (params?.mode === "local") {
        const binary = await this.kernel.validateLocal(params.binaryPath);
        await this.queue.run(async () => {
          this.checkOpen();
          await this.stopAll();
          await this.kernel.bind(binary);
        });
      } else {
        await this.kernel.install(publish => this.queue.run(async () => {
          this.checkOpen();
          await this.stopAll();
          await publish();
        }), controller.signal);
      }
      this.lastError = null;
    } catch (error) {
      this.lastError = isVortexError(error) ? error.message : "Could not install Xray.";
      throw error;
    } finally {
      this.installing = undefined;
    }
    return this.status();
  }

  uninstall(): Promise<ProxyKernelStatus> {
    return this.queue.run(async () => {
      this.checkOpen();
      if (this.installing) throw busy("Xray installation is already in progress.", { code: DETAIL_CODES.PROXY_KERNEL_INSTALLING });
      await this.stopAll();
      for (const id of this.holders.keys()) this.removeHolder(id);
      this.nodes.clear();
      await this.kernel.uninstall();
      this.lastError = null;
      return this.status();
    });
  }

  private checkOpen() {
    if (this.disposed) throw unavailable("Xray manager is stopping.");
  }

  private refreshHolder(id: string, holder: Holder) {
    clearTimeout(holder.timer);
    if (!holder.sockets && (id.startsWith("endpoint:") || id.startsWith("route:"))) {
      const timer = setTimeout(() => {
        void this.queue.run(async () => {
          if (this.holders.get(id) === holder && !holder.sockets && holder.timer === timer) await this.dropHolder(id);
        }).catch(() => { this.lastError = "Could not stop the Xray proxy kernel."; });
      }, this.idleMs).unref();
      holder.timer = timer;
    }
  }

  private removeHolder(id: string) {
    clearTimeout(this.holders.get(id)?.timer);
    this.holders.delete(id);
  }

  private readSecret(node: ProxyNode) {
    const secret = this.secretFor(node.id);
    return (node.protocol === "vless" || node.protocol === "vmess" ? secret?.uuid : secret?.password) ? secret : undefined;
  }

  private digest(node: ProxyNode, secret: ProxyNodeSecret) {
    return configDigest([node.protocol, node.host, node.port, node.xray ?? {}, secret]);
  }

  acquireNode(node: ProxyNode, holderId: string, socketUse = false): Promise<XrayNodeLease> {
    return this.queue.run(async () => {
      this.checkOpen();
      const current = this.processes.get(node.id);
      const running = current && !hasExited(current.child) ? current : undefined;
      const binary = running?.binary ?? [...this.processes.values()].find(process => !hasExited(process.child))?.binary ??
        await this.kernel.find();
      if (!binary) throw unavailable("The Xray proxy kernel is not installed.", { code: DETAIL_CODES.PROXY_KERNEL_MISSING });
      const secret = this.readSecret(node);
      if (!secret) throw failedPrecondition("The proxy node needs a credential in the Vault.", { code: DETAIL_CODES.PROXY_NODE_SECRET_MISSING });

      const previous = this.nodes.get(node.id), digest = this.digest(node, secret);
      const changed = previous?.digest !== digest;
      const entry = changed ? {
        node, secret, digest,
        port: previous?.port ?? await pickPort(new Set([...this.nodes.values()].map(value => value.port))),
        auth: previous?.auth ?? { username: randomBytes(16).toString("hex"), password: randomBytes(24).toString("hex") },
      } : previous;
      const holder = this.holders.get(holderId) ?? { nodeId: node.id, sockets: 0 };
      if (holder.nodeId !== node.id) throw failedPrecondition("The Xray holder is already bound to a different node.");
      try {
        if (changed || !running) await this.restart(binary, entry);
      } catch (error) {
        if (running && previous) await this.restore([{ entry: previous, binary: running.binary }], this.lastError);
        throw error;
      }
      this.nodes.set(node.id, entry);
      this.lastError = null;

      this.holders.set(holderId, holder);
      if (socketUse) holder.sockets++;
      this.refreshHolder(holderId, holder);
      let finished = false;
      return {
        nodeId: node.id, proxy: { mode: "custom", url: "socks5h://" + loopback + ":" + entry.port, auth: entry.auth },
        release: () => this.queue.run(async () => {
          if (this.holders.get(holderId) === holder) await this.dropHolder(holderId);
        }),
        finish: () => {
          if (!socketUse || finished) return;
          finished = true;
          if (this.holders.get(holderId) === holder) {
            holder.sockets--;
            this.refreshHolder(holderId, holder);
          }
        },
      };
    });
  }

  releaseHolder(id: string) {
    return this.queue.run(() => this.dropHolder(id));
  }

  private async dropHolder(id: string) {
    const holder = this.holders.get(id);
    if (!holder) return;
    this.removeHolder(id);
    if (![...this.holders.values()].some(other => other.nodeId === holder.nodeId)) {
      await this.stop(holder.nodeId);
      this.nodes.delete(holder.nodeId);
    }
  }

  syncConfig<T>(config: NetworkRoutingConfig, publish: () => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      if (this.disposed) return publish();
      const enabled = new Map(config.nodes.filter(n => n.enabled !== false && isEncryptedProxyProtocol(n.protocol)).map(n => [n.id, n]));
      const routes = new Set([config.defaultNodeId, ...config.rules.filter(r => r.enabled !== false).map(r => r.nodeId)]);
      const expired: string[] = [];
      const retained = new Set<string>();
      for (const [id, holder] of this.holders) {
        const node = enabled.get(holder.nodeId);
        if (!node || !this.readSecret(node) || (id.startsWith("route:") && !routes.has(node.id))) expired.push(id);
        else retained.add(holder.nodeId);
      }
      const nodes = new Map<string, ActiveNode>();
      for (const [id, entry] of this.nodes) {
        if (!retained.has(id)) continue;
        const node = enabled.get(id)!;
        const secret = this.readSecret(node)!;
        const digest = this.digest(node, secret);
        nodes.set(id, entry.digest === digest ? entry : { ...entry, node, secret, digest });
      }
      const lastError = this.lastError;
      const touched: Array<{ entry: ActiveNode; binary: XrayBinary }> = [];
      try {
        for (const [id, entry] of this.nodes) {
          const next = nodes.get(id), process = this.processes.get(id);
          if (next === entry || !process || hasExited(process.child)) continue;
          touched.push({ entry, binary: process.binary });
          if (next) await this.restart(process.binary, next);
          else await this.stop(id);
        }
        const result = await publish();
        this.nodes = nodes;
        for (const id of expired) this.removeHolder(id);
        return result;
      } catch (error) {
        if (touched.length) await this.restore(touched, lastError);
        throw error;
      }
    });
  }

  private async restore(touched: readonly { entry: ActiveNode; binary: XrayBinary }[], lastError: string | null) {
    let restored = true;
    const restoredNodes = new Set<string>();
    for (const { entry, binary } of touched) {
      try {
        await this.restart(binary, entry);
        restoredNodes.add(entry.node.id);
      } catch { restored = false; }
    }
    // An expiry queued during the restart must not reclaim a restored node.
    for (const [id, holder] of this.holders) {
      if (restoredNodes.has(holder.nodeId)) this.refreshHolder(id, holder);
    }
    if (!restored)
      throw unavailable("The previous Xray configuration could not be restored.", { code: DETAIL_CODES.PROXY_KERNEL_START_FAILED });
    this.lastError = lastError;
  }

  private killOnExit = () => {
    for (const { child } of this.processes.values()) if (!hasExited(child)) child.kill("SIGKILL");
    try { rmSync(this.runtimeDir, { recursive: true, force: true }); } catch { /* recover on restart */ }
  };

  recover() {
    return this.queue.run(async () => {
      if (!this.processes.size) await rm(this.runtimeDir, { recursive: true, force: true });
    });
  }

  private configPath(id: string) { return join(this.runtimeDir, "node-" + id + ".json"); }

  private async stop(id: string) {
    const child = this.processes.get(id)?.child;
    if (child && !hasExited(child)) {
      child.kill("SIGTERM");
      if (!await waitForExit(child, 2000)) {
        child.kill("SIGKILL");
        if (!await waitForExit(child, 1000)) throw unavailable("Could not stop the Xray proxy kernel.", { code: DETAIL_CODES.PROXY_KERNEL_START_FAILED });
      }
    }
    await rm(this.configPath(id), { force: true });
    this.processes.delete(id);
    if (!this.processes.size) {
      process.off("exit", this.killOnExit);
      await rmdir(this.runtimeDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error;
      });
    }
  }

  private async stopAll() {
    const results = await Promise.allSettled([...this.processes.keys()].map(id => this.stop(id)));
    const error = results.find(result => result.status === "rejected");
    if (error) throw error.reason;
  }

  private async restart(binary: XrayBinary, entry: ActiveNode) {
    const { node: { id }, secret, auth } = entry;
    if (this.processes.has(id)) await this.stop(id);
    try {
      await mkdir(this.runtimeDir, { recursive: true, mode: 0o700 });
      await chmod(this.runtimeDir, 0o700);
      const config = this.configPath(id);
      await writeFile(config, JSON.stringify(buildConfig(entry)), { flag: "wx", mode: 0o600 });
      const args = ["run", "-config", config];
      const options: SpawnOptions = {
        stdio: ["ignore", "pipe", "pipe"], detached: false, windowsHide: true, shell: false,
      };
      const child = process.platform === "win32"
        ? await spawnOwned(binary.path, args, options)
        : spawn(binary.path, args, options);
      if (!this.processes.size) process.once("exit", this.killOnExit);
      this.processes.set(id, { child, binary });
      child.stdout!.resume();
      const secrets = [secret.uuid, secret.password, auth.username, auth.password];
      let tail = "";
      child.stderr!.setEncoding("utf8").on("data", (data: string) => {
        tail = redactSecrets(tail + data, secrets).slice(-8192);
      });
      let failed = false;
      child.once("error", () => { failed = true; });
      child.once("exit", () => {
        void this.queue.run(async () => {
          if (this.processes.get(id)?.child === child) {
            await this.stop(id);
            this.lastError = "The Xray proxy kernel stopped unexpectedly.";
          }
        }).catch(() => { this.lastError = "Could not clean up the Xray proxy kernel."; });
      });
      const deadline = Date.now() + 5000;
      do {
        await delay(40);
        if (failed || hasExited(child) || this.disposed) break;
        const ready = await listening(entry.port);
        if (ready && !failed && !hasExited(child)) return;
      } while (Date.now() < deadline);
      throw new Error(tail);
    } catch {
      await this.stop(id);
      this.lastError = "The Xray proxy kernel could not be started.";
      throw unavailable(this.lastError, { code: DETAIL_CODES.PROXY_KERNEL_START_FAILED });
    }
  }

  dispose() {
    this.disposed = true;
    this.installing?.abort();
    return this.queue.run(async () => {
      for (const id of this.holders.keys()) this.removeHolder(id);
      this.nodes.clear();
      await this.stopAll();
    });
  }
}
