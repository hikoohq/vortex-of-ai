import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, type BigIntStats } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import semver from "semver";
import {
  failedPrecondition,
  forbidden,
  HOST_MCP_BY_SCOPE,
  isVortexError,
  unavailable,
  type CapabilityDeclaration,
  type PluginManifest,
  type OfficialPluginHotUpdateEntry,
  type OfficialPluginHotUpdateManifest,
  type PluginHotUpdateBlockReason,
  type PluginHotUpdateChannel,
  type PluginStatus,
  type PluginUiHealthReport,
  type ThinShellServerInfo,
  type RpcCallContext,
  type RpcHandler,
} from "@hikoo-core/ai-law-contracts";
import {
  JsonRpcPeer, LineTransport, hikooEnv, isProcessAlive, resolveElectronNodeExecPath, unpackedPath, type CommunityMaterial, type CommunityPin,
} from "@hikoo-core/ai-tide-core";
import { checkId, resolveHikooHome } from "@hikoo-core/ai-scroll-spec";
import { servicePaths, type ServicePaths } from "./local-security.js";
import { openDaemonStderrLog } from "./plugin-logger.js";
import { hostCallTimeoutMs, sessionOpenRpcTimeoutMs } from "./turn-rpc.js";
import type { InstalledRelease, PluginCommitRequest, PluginDiscardRequest, PluginHotUpdateDaemonState, PluginInventory,
  PluginSwitchRequest, PluginSwitchResult, PluginVerifyParams, PluginVerifyResult, PluginWithdrawnRollbackRequest,
  ReleaseSignature } from "./installer.js";

export type ClientRole = "shell" | "cli" | "control" | "member";

const incompatibleDaemon = () => failedPrecondition(
  "Hikoo 后台服务与当前版本不兼容。可以在启动提示中选择「一键重启后台服务并重试」。如有托盘图标，也可以选择「退出 Hikoo 与后台服务」，再重新打开 Hikoo。若没有托盘或恢复按钮，请先打开桌面版 Hikoo 进行恢复。",
  { code: "PROTOCOL_INCOMPATIBLE" },
);

async function readHostToken(file: string | undefined) {
  if (!file) throw forbidden("Host roles require the local service paths.");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const privateRoot = dirname(file);
      throw failedPrecondition(
        "Hikoo 后台服务凭据缺失。当前私有目录为 " + privateRoot +
        "。请检查客户端与后台服务的 HIKOO_PRIVATE_HOME、XDG_STATE_HOME 设置是否一致。",
        { code: "HOST_TOKEN_MISSING", privateRoot },
      );
    }
    throw error;
  }
  let token: unknown;
  try { token = (JSON.parse(raw) as { token?: unknown } | null)?.token; } catch { token = undefined; }
  if (typeof token === "string" && /^[a-f\d]{64}$/.test(token)) return token;
  throw forbidden("Invalid local daemon identity.");
}
export interface MarketPublisherReview {
  token: string;
  pluginId: string;
  version: string;
  archiveSha256: string;
  ownerGithub: string;
  ownerGithubId: string;
  build: CommunityMaterial["build"];
  egressHosts: string[];
  targetId?: string;
  kind: "channel" | "harness_adapter";
  previousSpki: string | null;
  nextSpki: string;
}
export const protocolMajor = 1;
export const DEFAULT_CONNECT_TIMEOUT_MS = 40_000;
export interface DaemonLock {
  close(): Promise<void>;
}
interface ClientIdentity {
  clientId?: string;
  memberKey?: string;
  member?: NonNullable<RpcCallContext["member"]>;
}
function resolveClientId(options: ConnectOptions): string {
  if (options.clientId) {
    const id = options.clientId.startsWith("cli/") ? options.clientId : "cli/" + options.clientId;
    if (!/^cli\/[a-zA-Z0-9._-]{1,64}$/.test(id)) throw forbidden("Invalid CLI client ID.");
    return id;
  }
  return "cli/" + randomUUID();
}
const validPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;
const validToken = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function parseDaemonLock(raw: string) {
  if (!raw.trim()) return {};
  try {
    const info: { pid?: unknown; token?: unknown; startedAt?: unknown } = JSON.parse(raw);
    if (!info || typeof info !== "object" || Array.isArray(info)) return undefined;
    return {
      pid: validPid(info.pid) ? info.pid : undefined,
      token: validToken(info.token) ? info.token : undefined,
      startedAt: typeof info.startedAt === "number" ? info.startedAt : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function waitForDaemonLockRelease(
  lockPath: string,
  { timeoutMs = 15_000, pollMs = 50, expectedToken, expectedPid, isProcessAlive: alive = isProcessAlive }:
    { timeoutMs?: number; pollMs?: number; expectedToken?: string; expectedPid?: number; isProcessAlive?: typeof isProcessAlive } = {},
): Promise<boolean> {
  const previousPid = validPid(expectedPid) ? expectedPid : undefined;
  const previousToken = validToken(expectedToken) ? expectedToken : undefined;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      if (!(await lstat(lockPath)).isFile()) throw forbidden("Unexpected daemon lock file.");
      const current = parseDaemonLock(await readFile(lockPath, "utf8"));
      const pid = current?.pid, token = current?.token;
      if (previousToken !== undefined && token !== undefined && token !== previousToken) return true;
      if (pid !== undefined && ((previousPid !== undefined && pid !== previousPid) || !alive(pid))) return true;
      if (previousPid !== undefined && !alive(previousPid)) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await delay(Math.min(pollMs, remaining));
  }
}

function endpointAlive(endpoint: string, requireDefiniteAbsence = false): Promise<boolean> {
  return new Promise((done, reject) => {
    const s = connect(endpoint);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      s.destroy();
      done(ok);
    };
    s.once("connect", () => finish(true));
    const uncertain = (error: Error) => {
      if (settled) return;
      settled = true;
      s.destroy();
      reject(error);
    };
    s.once("error", (error: NodeJS.ErrnoException) => {
      if (requireDefiniteAbsence && error.code !== "ENOENT" && error.code !== "ECONNREFUSED") uncertain(error);
      else finish(false);
    });
    s.setTimeout(300, () => {
      if (requireDefiniteAbsence) uncertain(unavailable("未能确认 Hikoo 后台服务是否已停止。", { code: "DAEMON_START_FAILED" }));
      else finish(false);
    });
  });
}
type LockIdentity = Pick<BigIntStats, "dev" | "ino"> & { token?: string };

async function removeMatchingLock(lockPath: string, expected: LockIdentity): Promise<boolean> {
  try {
    const st = await lstat(lockPath, { bigint: true });
    if (!st.isFile() || st.dev !== expected.dev || st.ino !== expected.ino) return false;
    const info = parseDaemonLock(await readFile(lockPath, "utf8"));
    if (info?.token !== expected.token) return false;
    const current = await lstat(lockPath, { bigint: true });
    if (current.dev !== st.dev || current.ino !== st.ino) return false;
    await rm(lockPath, { force: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function removeStaleLock(lockPath: string, expected: LockIdentity): Promise<boolean> {
  const guard = lockPath + ".cleanup";
  let acquired = false;
  for (let i = 0; i < 2 && !acquired; i++) {
    try {
      const f = await open(guard, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await f.close();
      acquired = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const st = await lstat(guard).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > 10_000) await rm(guard, { force: true }).catch(() => {});
      else return false;
    }
  }
  if (!acquired) return false;
  try {
    return await removeMatchingLock(lockPath, expected);
  } finally {
    await rm(guard, { force: true }).catch(() => {});
  }
}
export async function takeDaemonLock(paths: ServicePaths, { backoffMs = 1_000, signal }:
  { backoffMs?: number; signal?: AbortSignal } = {}): Promise<DaemonLock | undefined> {
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }) + "\n";
  const deadline = performance.now() + backoffMs;
  let interval = 25;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const f = await open(paths.lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      let lockStat: BigIntStats;
      try {
        await f.writeFile(payload, "utf8");
        lockStat = await f.stat({ bigint: true });
      } finally {
        await f.close();
      }
      if (lockStat.nlink <= 0n) return undefined;
      const current = await lstat(paths.lock, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!current?.isFile() || current.dev !== lockStat.dev || current.ino !== lockStat.ino) return undefined;
      let closed = false;
      return {
        async close() {
          if (closed) return;
          closed = true;
          await removeMatchingLock(paths.lock, { dev: lockStat.dev, ino: lockStat.ino, token }).catch(() => {});
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      const st = await lstat(paths.lock, { bigint: true });
      if (!st.isFile()) throw forbidden("Unexpected daemon lock file.");
      const info = parseDaemonLock(await readFile(paths.lock, "utf8"));
      const age = Date.now() - (info?.startedAt ?? Number(st.mtimeMs));
      const held = !info ? age <= 3_000 : info.pid !== undefined ? isProcessAlive(info.pid)
        : age <= 15_000 || await endpointAlive(paths.endpoint);
      if (held) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return undefined;
        await delay(Math.min(interval, remaining), undefined, { signal });
        interval = Math.min(interval * 2, 100);
      } else if (!(await removeStaleLock(paths.lock, { dev: st.dev, ino: st.ino, token: info?.token }))) {
        return undefined;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
export interface ConnectOptions {
  home?: string;
  role?: ClientRole;
  standalone?: boolean;
  expectedVersion?: string;
  /** Attempt to attach once, without creating directories, taking a lock or spawning a daemon. */
  existingOnly?: boolean;
  autoSpawn?: boolean;
  waitForService?: boolean;
  connectTimeoutMs?: number;
  restartGraceMs?: number;
  /** Optional stable `cli` client ID for reconnectable session ownership. */
  clientId?: string;
}
type ClientEvent = (topic: string, payload: unknown, owner?: string, terminalWebContentsId?: number) => void;
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const RESTART_GRACE_MS = 29_900;
const daemonStartMessage = "Hikoo 后台服务未能启动。请彻底退出后重新打开 Hikoo。";

function invalidDiscovery() {
  return failedPrecondition(
    "Hikoo 后台服务的本地运行文件已损坏（可能是上次异常退出导致）。请重新打开 Hikoo 尝试自动恢复；如仍失败，请彻底退出后重试。",
    { code: "DAEMON_DISCOVERY_INVALID" },
  );
}

const daemonStopped = () =>
  unavailable("Hikoo 后台服务未运行。请重新打开 Hikoo 后重试。", { code: "DAEMON_STOPPED" });

export class ThroneClient {
  private readonly listeners = new Set<ClientEvent>();
  private readonly requestHandlers = new Map<string, { handler: RpcHandler; off: () => void }>();
  private reconnecting?: Promise<JsonRpcPeer>;
  private reconnectLoop?: Promise<void>;
  private readonly closing = new AbortController();
  private closed = false;
  private awaitingRestart = false;
  private sawQuittingDuringRestart = false;
  private restartTimer?: ReturnType<typeof setTimeout>;
  readonly clientId?: string;
  readonly member?: RpcCallContext["member"];
  private constructor(
    private peer: JsonRpcPeer,
    readonly role: ClientRole,
    private readonly options: ConnectOptions,
    private readonly identity?: ClientIdentity,
  ) {
    this.clientId = role === "cli" ? identity?.clientId : undefined;
    this.member = identity?.member;
    this.listen(peer);
  }
  static async connect(options: ConnectOptions = {}) {
    const role = options.role ?? "cli";
    let identity: ClientIdentity | undefined =
      role === "cli" ? { clientId: resolveClientId(options) } : undefined;
    if (role === "member") {
      const memberKeyFile = hikooEnv.memberKeyFile;
      if (!memberKeyFile) throw forbidden("A member key file is required.");
      const value = JSON.parse(await readFile(memberKeyFile, "utf8"));
      const scope: unknown = value.scope === undefined ? "member" : value.scope;
      if (scope !== "member" && scope !== "secretary" && scope !== "relay") throw forbidden("Invalid member scope.");
      const hostMcpName = HOST_MCP_BY_SCOPE[scope];
      if (value.hostMcpName !== undefined && value.hostMcpName !== hostMcpName)
        throw forbidden("Host MCP does not match the session scope.");
      const member: NonNullable<RpcCallContext["member"]> = {
        scope, hostMcpName,
        workspaceId: scope === "member" ? checkId(value.workspaceId) : "",
        memberId: scope === "member" ? checkId(value.memberId) : "",
        recordId: checkId(value.recordId),
        ownerPluginId: value.ownerPluginId,
      };
      if (typeof member.ownerPluginId !== "string" || !member.ownerPluginId)
        throw forbidden("Invalid member owner.");
      if (typeof value.token !== "string" || !value.token) throw forbidden("Invalid member key.");
      identity = { memberKey: value.token, member };
    }
    const peer = await this.openPeer(options, identity);
    const { existingOnly, ...reconnectOptions } = options;
    return new ThroneClient(peer, role, reconnectOptions, identity);
  }
  private static async openPeer(options: ConnectOptions, identity?: ClientIdentity, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (options.role === "member") {
      const endpoint = hikooEnv.daemonEndpoint;
      if (!endpoint) throw forbidden("A daemon endpoint is required.");
      return this.authenticate(endpoint, {
        protocol: protocolMajor, role: "member", recordId: identity!.member!.recordId, memberKey: identity!.memberKey,
      });
    }
    const configuredHome = resolveHikooHome(options.home);
    const role = options.role ?? "cli";
    const requestedVersion = options.expectedVersion ?? (role === "shell" ? process.env.HIKOO_APP_VERSION : undefined);
    const expectedVersion = semver.valid(requestedVersion?.trim());
    if (options.existingOnly) {
      try {
        const paths = await servicePaths(configuredHome, { create: false });
        return await this.attach(paths, role, identity, options.standalone, expectedVersion, true);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "ENOENT" || code === "ECONNREFUSED") throw daemonStopped();
        throw error;
      }
    }
    const paths = await servicePaths(configuredHome);
    let launched = false;
    let spawnedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let replacingDiscovery = false;
    let lastSystemCode: "ENOENT" | "ECONNREFUSED" | undefined;
    const timeout = options.connectTimeoutMs;
    const deadline = Date.now() + (timeout !== undefined && Number.isFinite(timeout) && timeout > 0
      ? timeout
      : options.waitForService ? 75_000 : DEFAULT_CONNECT_TIMEOUT_MS);
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        return await this.attach(paths, role, identity, options.standalone, expectedVersion);
      } catch (error) {
        signal?.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        const detailCode = isVortexError(error) ? error.details?.code : undefined;
        const unusableDiscovery = detailCode === "PROTOCOL_INCOMPATIBLE" || detailCode === "DAEMON_DISCOVERY_INVALID" ||
          detailCode === "HOST_TOKEN_MISSING";
        if (code === "ENOENT" || code === "ECONNREFUSED") lastSystemCode = code;
        else if (!unusableDiscovery) throw error;
        // Let our child acquire the lock and replace any stale discovery before probing again.
        if (launched && !spawnedExit && (!unusableDiscovery || replacingDiscovery)) {
          await delay(80, undefined, { signal });
          continue;
        }
        if (options.autoSpawn === false && options.waitForService) {
          if (unusableDiscovery && await endpointAlive(paths.endpoint)) throw error;
          await delay(80, undefined, { signal });
          continue;
        }
        const free = await takeDaemonLock(paths, { backoffMs: Math.min(1_000, deadline - Date.now()), signal });
        try {
          if (unusableDiscovery && await endpointAlive(paths.endpoint)) throw error;
        } finally {
          await free?.close();
        }
        if (free) {
          signal?.throwIfAborted();
          if (launched && spawnedExit) {
            throw unavailable(daemonStartMessage, {
              code: "DAEMON_START_FAILED",
              stage: "exit",
              ...(spawnedExit.code !== null ? { exitCode: spawnedExit.code } : {}),
              ...(spawnedExit.signal !== null ? { signal: spawnedExit.signal } : {}),
              ...(lastSystemCode ? { sysCode: lastSystemCode } : {}),
            });
          }
          if (options.autoSpawn === false && !options.waitForService)
            throw daemonStopped();
          if (!launched && options.autoSpawn !== false) {
            replacingDiscovery = unusableDiscovery;
            const stderr = openDaemonStderrLog(paths.privateRoot);
            try {
              const child = spawn(
                resolveElectronNodeExecPath(),
                [unpackedPath(fileURLToPath(new URL("./daemon-entry.mjs", import.meta.url))), "--hikoo-home", paths.home],
                {
                  detached: true,
                  stdio: ["ignore", "ignore", stderr],
                  windowsHide: true,
                  env: { ...process.env, HIKOO_HOME: configuredHome, ELECTRON_RUN_AS_NODE: "1" },
                },
              );
              child.once("exit", (code, signal) => { spawnedExit = { code, signal }; });
              await once(child, "spawn");
              child.unref();
              launched = true;
            } catch {
              throw unavailable(daemonStartMessage, { code: "DAEMON_START_FAILED", stage: "spawn" });
            } finally {
              if (stderr !== "ignore") closeSync(stderr);
            }
          }
        }
        await delay(80, undefined, { signal });
      }
    }
    throw unavailable(daemonStartMessage, { code: "DAEMON_START_FAILED", stage: "wait", sysCode: lastSystemCode });
  }
  private static async attach(
    paths: ServicePaths,
    role: Exclude<ClientRole, "member">,
    identity?: ClientIdentity,
    standalone?: boolean,
    expectedVersion?: string | null,
    existingOnly = false,
  ) {
    const { endpoint, token } = await this.readDiscovery(paths, role, expectedVersion).catch(async error => {
      if (!existingOnly) throw error;
      // The discovery or credential check can fail before a connection was attempted.
      const detailCode = isVortexError(error) ? error.details?.code : undefined;
      const missingDiscovery = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (missingDiscovery || detailCode === "PROTOCOL_INCOMPATIBLE" || detailCode === "DAEMON_VERSION_NEWER" ||
        detailCode === "DAEMON_DISCOVERY_INVALID" || detailCode === "HOST_TOKEN_MISSING") {
        if (!await endpointAlive(paths.endpoint, true)) throw daemonStopped();
        if (missingDiscovery) throw invalidDiscovery();
      }
      throw error;
    });
    return this.authenticate(endpoint, {
      protocol: protocolMajor, token, role,
      ...(role === "shell" ? { standalone } : {}),
      ...(role === "cli" ? { clientId: identity!.clientId } : {}),
    });
  }
  private static async readDiscovery(
    paths: ServicePaths, role: Exclude<ClientRole, "member">, expectedVersion?: string | null,
  ) {
    const raw = await readFile(paths.discovery, "utf8");
    let discovery: { protocol?: unknown; token?: unknown; endpoint?: unknown; version?: unknown } | null;
    try {
      discovery = JSON.parse(raw);
    } catch {
      throw invalidDiscovery();
    }
    if (!discovery || typeof discovery.protocol !== "number") throw invalidDiscovery();
    if (expectedVersion) {
      if (discovery.version === undefined) throw incompatibleDaemon();
      const daemonVersion = typeof discovery.version === "string" && semver.valid(discovery.version);
      if (!daemonVersion) throw invalidDiscovery();
      const order = semver.compare(daemonVersion, expectedVersion);
      if (order > 0) throw failedPrecondition(
        "正在运行的 Hikoo 后台服务版本更高。请使用新版 Hikoo 打开。",
        { code: "DAEMON_VERSION_NEWER", daemonVersion, expectedVersion },
      );
      if (order < 0) throw incompatibleDaemon();
    }
    if (discovery.protocol !== protocolMajor) throw incompatibleDaemon();
    if (
      typeof discovery.token !== "string" ||
      !/^[a-f\d]{64}$/.test(discovery.token) ||
      typeof discovery.endpoint !== "string" ||
      discovery.endpoint !== paths.endpoint
    )
      throw forbidden("Invalid local daemon identity.");
    const token = role === "shell" || role === "control" ? await readHostToken(paths.hostToken) : discovery.token;
    return { endpoint: discovery.endpoint, token };
  }
  private static async authenticate(endpoint: string, params: Record<string, unknown>) {
    const socket = connect(endpoint);
    await new Promise<void>((ok, fail) => {
      socket.once("connect", ok);
      socket.once("error", fail);
    });
    const peer = new JsonRpcPeer(
      new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }),
    );
    try {
      await peer.call("auth", params, 4000);
      return peer;
    } catch (error) {
      socket.destroy();
      if (isVortexError(error) && error.details?.code === "PROTOCOL_INCOMPATIBLE") throw incompatibleDaemon();
      throw error;
    }
  }
  get isClosed(): boolean { return this.closed; }

  private armRestartGrace() {
    this.clearRestartGrace();
    this.awaitingRestart = true;
    this.restartTimer = setTimeout(() => {
      const restartFailed = this.peer.isClosed && this.sawQuittingDuringRestart;
      this.clearRestartGrace();
      if (restartFailed) {
        this.closed = true;
        this.emit("daemon.quitting", {});
      }
    }, this.options.restartGraceMs ?? RESTART_GRACE_MS).unref();
  }

  private clearRestartGrace() {
    this.awaitingRestart = false;
    this.sawQuittingDuringRestart = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  private listen(peer: JsonRpcPeer) {
    for (const [method, entry] of this.requestHandlers) entry.off = peer.onRequest(method, entry.handler);
    if (this.role === "shell")
      peer.onClose(() => {
        if (this.closed) return;
        this.emit("throne.disconnected", {});
        this.keepReconnecting();
      });
    peer.onNotification("event", (p) => {
      const { topic, owner } = p;
      if (typeof topic !== "string" || (owner !== undefined && typeof owner !== "string")) return;
      if (owner === undefined) {
        if (topic === "daemon.restarting" && this.role === "shell" && this.options.standalone === true) this.armRestartGrace();
        if (topic === "daemon.quitting") {
          if (this.awaitingRestart) this.sawQuittingDuringRestart = true;
          else this.closed = true;
        }
      }
      this.emit(topic, p.payload, owner, typeof p.terminalWebContentsId === "number" ? p.terminalWebContentsId : undefined);
    });
  }
  private emit(topic: string, payload: unknown, owner?: string, terminalWebContentsId?: number) {
    for (const listener of this.listeners) {
      try { listener(topic, payload, owner, terminalWebContentsId); } catch {}
    }
  }
  /** Retries with backoff until the daemon is back, so a shell never stays silently offline. */
  private keepReconnecting() {
    const { signal } = this.closing;
    this.reconnectLoop ??= (async () => {
      for (let attempt = 0; !this.closed && this.peer.isClosed; attempt++) {
        try {
          await this.reconnect();
          return;
        } catch {
          const wait = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)];
          if (!this.closed) await delay(wait, undefined, { ref: false, signal });
        }
      }
    })().catch(error => {
      if (!signal.aborted) throw error;
    }).finally(() => {
      this.reconnectLoop = undefined;
    });
  }
  private reconnect() {
    const options = this.awaitingRestart ? { ...this.options, autoSpawn: false, waitForService: false } : this.options;
    const { signal } = this.closing;
    return (this.reconnecting ??= ThroneClient.openPeer(options, this.identity, signal)
      .then((peer) => {
        if (this.closed) {
          peer.close();
          throw unavailable("Client closed.");
        }
        this.listen(peer);
        this.peer = peer;
        this.clearRestartGrace();
        this.emit("throne.reconnected", {});
        return peer;
      })
      .catch(error => { throw signal.aborted ? unavailable("Client closed.") : error; })
      .finally(() => {
        this.reconnecting = undefined;
      }));
  }
  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
    options?: { reconnect?: boolean },
  ): Promise<T> {
    if (this.closed) throw unavailable("Client closed.");
    if (this.peer.isClosed) {
      if (options?.reconnect === false) throw unavailable("Connection closed.");
      await this.reconnect();
    }
    // Reconnect before a new request. Never retry a submitted call with an unknown outcome.
    const delegated = method === "plugins.call" || method === "capabilities.call";
    const defaultTimeout = delegated ? hostCallTimeoutMs(params.method, params.params)
      : method === "hostMcp.call" ? hostCallTimeoutMs(method, params)
      : method === "plugins.install" ? 180_000 : sessionOpenRpcTimeoutMs(method, params) ?? 120_000;
    return this.peer.call<T>(method, params, timeoutMs ?? defaultTimeout);
  }
  listPlugins() {
    return this.request<PluginStatus[]>("plugins.list");
  }
  listCapabilities() {
    return this.request<CapabilityDeclaration[]>("capabilities.list");
  }
  getPluginManifest(id: string) {
    return this.request<PluginManifest | undefined>("plugins.manifest", { id });
  }
  getPluginDescriptor(id: string) {
    return this.request<{ manifest: PluginManifest; baseDir: string; releaseSha256?: string } | undefined>("plugins.describe", {
      id,
    });
  }
  getPluginBaseDir(id: string) {
    return this.request<string | undefined>("plugins.directory", { id });
  }
  getPluginInventory(locale?: string) { return this.request<PluginInventory>("plugins.inventory", locale === undefined ? undefined : { locale }); }
  syncPluginHotUpdateManifest(params: { channel: PluginHotUpdateChannel; manifest: OfficialPluginHotUpdateManifest }) {
    return this.request<{ revision: number; payloadSha256: string }>("plugins.hotUpdate.syncManifest", params);
  }
  stagePluginHotUpdate(params: { entry: OfficialPluginHotUpdateEntry; source: string }) {
    return this.request<InstalledRelease>("plugins.hotUpdate.stage", params);
  }
  discardStagedPluginHotUpdate(params: PluginDiscardRequest) {
    return this.request<boolean>("plugins.hotUpdate.discardStaged", params);
  }
  checkPluginSwitchAdmission(params: PluginSwitchRequest) {
    return this.request<{ idle: boolean; reasons: PluginHotUpdateBlockReason[] }>("plugins.hotUpdate.checkAdmission", params);
  }
  async updatePluginHotUpdateUiActivity(params: PluginSwitchRequest): Promise<void> {
    await this.request("plugins.hotUpdate.updateUiActivity", params);
  }
  commitPluginHotUpdate(params: PluginCommitRequest) {
    return this.request<PluginSwitchResult>("plugins.hotUpdate.commit", params);
  }
  applyWithdrawnPluginRollback(params: PluginWithdrawnRollbackRequest) {
    return this.request<PluginSwitchResult>("plugins.hotUpdate.applyWithdrawnRollback", params);
  }
  reportPluginUiHealth(params: PluginUiHealthReport) {
    return this.request<boolean>("plugins.reportUiHealth", { ...params });
  }
  getPluginHotUpdateDaemonState() {
    return this.request<PluginHotUpdateDaemonState>("plugins.hotUpdate.state");
  }
  getThinShellInfo() { return this.request<ThinShellServerInfo>("thinShell.info"); }
  verifyPluginRelease(params: PluginVerifyParams) { return this.request<PluginVerifyResult>("plugins.verify", params); }
  installPlugin(params: { source: string; signature: ReleaseSignature; allowAdapter?: boolean }) { return this.request<InstalledRelease>("plugins.install", params); }
  setPluginEnabled(params: { id: string; enabled: boolean }) { return this.request<{ id: string; enabled: boolean }>("plugins.setEnabled", params); }
  uninstallPlugin(params: { id: string }) { return this.request<{ id: string; removed: boolean }>("plugins.uninstall", params); }
  /** Installs an app-shipped plugin that is installed only on request, such as a channel. */
  installBundledPlugin(params: { id: string; allowRecoveryDowngrade?: true }) { return this.request<InstalledRelease | undefined>("plugins.installBundled", params); }
  rollbackPlugin(params: { id: string; version: string; target: string; uiIdle?: boolean; uiBlockReasons?: PluginHotUpdateBlockReason[] }) {
    return this.request<InstalledRelease>("plugins.rollback", params);
  }
  trustPublisher(params: { id: string; publicKey?: string; publicKeyPath?: string }) { return this.request<boolean>("plugins.trust", params); }
  untrustPublisher(params: { id: string }) { return this.request<boolean>("plugins.untrust", params); }
  reviewMarketPublisher(pin: CommunityPin) { return this.request<MarketPublisherReview>("plugins.marketTrustReview", pin); }
  confirmMarketPublisher(token: string, confirmed: boolean) { return this.request<boolean>("plugins.marketTrustCommit", { token, confirmed }); }
  uninstallCommunityPlugin(id: string) { return this.request<boolean>("plugins.uninstallCommunity", { id }); }
  call(id: string, method: string, params: Record<string, unknown>, context?: RpcCallContext) {
    return this.request("plugins.call", {
      id,
      method,
      params,
      ...(this.role === "shell" ? { window: context } : {}),
    });
  }
  callCapability(
    capability: string,
    method: string,
    params: Record<string, unknown>,
    id?: string,
    context?: RpcCallContext,
  ) {
    return this.request("capabilities.call", {
      capability,
      method,
      params,
      id,
      ...(this.role === "shell" ? { window: context } : {}),
    });
  }
  onEvent(listener: ClientEvent) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onRequest(method: string, handler: RpcHandler): () => void {
    const entry = { handler, off: this.peer.onRequest(method, handler) };
    this.requestHandlers.set(method, entry);
    return () => {
      if (this.requestHandlers.get(method) !== entry) return;
      this.requestHandlers.delete(method);
      entry.off();
    };
  }
  close() {
    this.closed = true;
    this.closing.abort();
    this.clearRestartGrace();
    this.listeners.clear();
    for (const { off } of this.requestHandlers.values()) off();
    this.requestHandlers.clear();
    this.peer.close();
  }
}
