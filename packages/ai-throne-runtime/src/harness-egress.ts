import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failedPrecondition, type HarnessEnvironmentSpec, type SandboxEgressMode, type SandboxLocalPortMode } from "@hikoo-core/ai-law-contracts";
import { isLiteralLoopbackHost, isNestedSeatbeltFailure, probeWorkspaceSandbox, probeWorkspaceSeatbelt, seatbeltExecutable } from "@hikoo-core/ai-scroll-spec";
import { linuxSandboxNetwork, prepareLinuxSandbox } from "./harness-linux-sandbox.js";
import { playwrightProxyEnvKey, type WorkspaceSandbox } from "./harness-workspace-sandbox.js";
import { privateDirectory } from "./local-security.js";
import type { HarnessProxyPolicy, NetworkService } from "./network-service.js";

const systemRules = "(deny lsopen)(deny user-preference-write)(deny appleevent-send)";
const loopback = "127.0.0.1,localhost,::1";

type Warning = { code: string; message: string };
export interface HarnessEgress {
  environment: HarnessEnvironmentSpec;
  entryPath: string;
  release(): Promise<void>;
  warning?: Warning;
  tuiLauncher?(endpoint: string): Promise<string | undefined>;
  wrapMcpCommand?(command: string, defaultEnv: Record<string, string>, existingEnv?: Readonly<Record<string, unknown>>): Promise<string>;
  fallback?(error: unknown): { entryPath: string; environment: HarnessEnvironmentSpec; warning: Warning } | undefined;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function writeLauncher(path: string, command: string[]) {
  await writeFile(path, "#!/bin/sh\nunset HIKOO_SANDBOX_EXEC HIKOO_SANDBOX_WRITE_BOUNDARY HIKOO_SANDBOX_TMP_ROOT\nexec " + command.map(quote).join(" ") +
    ' "$@"\n', { flag: "wx", mode: 0o700 });
  return path;
}

function softLockdown(message: string): Warning {
  return { code: "HARNESS_EGRESS_LOCKDOWN_SOFT", message };
}

export function seatbeltNetworkRules(localPortMode: SandboxLocalPortMode, egressMode: SandboxEgressMode, ports: readonly number[]) {
  if (localPortMode === "all-local" && egressMode === "proxy-routed") return "";
  const local = (port: number | "*") => '(remote ip "localhost:' + port + '")';
  const allowed = (localPortMode === "restricted" ? [...new Set(ports)].map(local) : [local("*")]).join(" ");
  if (egressMode === "proxy-routed") return "(deny network-outbound " + local("*") + ")" +
    (allowed ? "(allow network-outbound " + allowed + ")" : "");
  return "(deny network-outbound)(allow network-outbound (remote unix-socket) " + allowed + ")";
}

export function isolatedProxyEnvironment(url: string, localPortMode: SandboxLocalPortMode, egressMode: SandboxEgressMode,
  networkIsolated: boolean, linux: boolean) {
  const proxyLoopback = networkIsolated && (localPortMode === "restricted" || linux);
  return {
    ...(proxyLoopback && { NO_PROXY: "", no_proxy: "" }),
    ...((proxyLoopback || egressMode !== "proxy-routed") && { [playwrightProxyEnvKey]: url }),
  };
}

export async function prepareHarnessEgress(
  network: NetworkService, entryPath: string, kind: "cli" | "desktop",
  environment: HarnessEnvironmentSpec | undefined, privateRoot: string,
  { workspace, proxyPolicy, spawnPrefix, linuxHostLoopback }: { workspace?: WorkspaceSandbox; proxyPolicy?: HarnessProxyPolicy;
    spawnPrefix?: boolean; linuxHostLoopback?: boolean } = {},
): Promise<HarnessEgress> {
  const port = await network.openHarnessProxy(proxyPolicy).catch(async error => {
    await workspace?.release?.();
    throw error;
  });
  let directory: string | undefined;
  let releaseBridges: (() => Promise<void>) | undefined, released: Promise<void> | undefined;
  const release = () => released ??= (async () => {
    try { await releaseBridges?.(); }
    finally {
      try { await port.release(); }
      finally {
        try { if (directory) await rm(directory, { recursive: true, force: true }); }
        finally { await workspace?.release?.(); }
      }
    }
  })();
  const inherited = Object.entries(environment?.env ?? {}).filter(([key]) => !key.startsWith("HIKOO_SANDBOX_"));
  const env = { ...Object.fromEntries(inherited), NODE_USE_ENV_PROXY: "1",
    ...(workspace?.tempRoot && { HIKOO_SANDBOX_TMP_ROOT: workspace.tempRoot }),
    HTTP_PROXY: port.url, HTTPS_PROXY: port.url, ALL_PROXY: port.url, NO_PROXY: loopback,
    http_proxy: port.url, https_proxy: port.url, all_proxy: port.url, no_proxy: loopback };
  const unwrapped = { ...environment, env };
  const spec: HarnessEgress = { environment: unwrapped, entryPath, release };
  const requested = workspace?.requested === true;
  const { localPortMode, egressMode } = port;
  const restrictNetwork = localPortMode === "restricted" || egressMode !== "proxy-routed";
  const warning = (reason: string) => requested
    ? { code: "WORKSPACE_SANDBOX_UNAVAILABLE", message: reason }
    : softLockdown(reason);
  if (!requested && !restrictNetwork) return spec;
  if (kind === "desktop") {
    spec.warning = warning("外部桌面应用无法使用 Hikoo CLI 进程隔离。");
    return spec;
  }
  if (requested && !spawnPrefix) {
    spec.warning = warning("当前引擎适配器无法应用 Hikoo 文件写入边界。");
    if (!restrictNetwork) return spec;
  }

  try {
    const allowedPorts = restrictNetwork ? [Number(new URL(port.url).port), ...(proxyPolicy?.policy?.allowedLocalPorts ?? []),
      ...(await proxyPolicy?.listLocalPorts?.() ?? [])] : [];
    let command: string[], writeBoundary: boolean, networkIsolated: boolean;
    if (process.platform === "darwin") {
      const launches = await privateDirectory(join(privateRoot, "harness-launchers"));
      const writeRules = spawnPrefix ? workspace?.rules : undefined;
      const profile = (ports: readonly number[]) => "(version 1)(allow default)" + systemRules + (writeRules ?? "") +
        seatbeltNetworkRules(localPortMode, egressMode, ports) +
        "(deny file-write* (subpath " + JSON.stringify(launches) + "))";
      const profileText = profile(allowedPorts);
      const check = await probeWorkspaceSeatbelt(profileText);
      if (!check.supported) {
        if (writeRules && !check.nested)
          throw failedPrecondition("Could not apply the workspace write boundary.", { reason: check.reason });
        spec.warning = warning(check.reason ?? "当前系统无法启动 Seatbelt，网络由代理层约束。");
        return spec;
      }
      const sessionDirectory = directory = await mkdtemp(join(launches, "session-"));
      command = [seatbeltExecutable, "-p", profileText];
      writeBoundary = writeRules !== undefined;
      networkIsolated = restrictNetwork;
      if (spawnPrefix && localPortMode === "restricted") {
        let attach = 0;
        spec.tuiLauncher = async endpoint => {
          let url: URL;
          try { url = new URL(endpoint); } catch { return; }
          if (!["http:", "https:"].includes(url.protocol) || !isLiteralLoopbackHost(url.hostname)) return;
          const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
          if (!port || allowedPorts.includes(port)) return;
          return writeLauncher(join(sessionDirectory, "attach-" + ++attach), [seatbeltExecutable, "-p", profile([...allowedPorts, port])]);
        };
      }
      if (!writeBoundary) spec.fallback = (error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!isNestedSeatbeltFailure(message)) return;
        return { entryPath, environment: unwrapped, warning: softLockdown("引擎沙箱与 Seatbelt 冲突，当前仅由代理层约束。") };
      };
    } else {
      const probe = await probeWorkspaceSandbox();
      if (!("bwrap" in probe) || !probe.bwrap) {
        spec.warning = warning(probe.reason ?? "当前平台仅由引擎权限与代理层约束。");
        return spec;
      }
      const linuxNetwork = linuxSandboxNetwork(localPortMode, egressMode, Boolean(probe.socat), linuxHostLoopback);
      const boundary = spawnPrefix ? workspace?.fileBoundary : undefined;
      if (linuxNetwork.warning && !spec.warning) spec.warning = softLockdown(linuxNetwork.warning);
      if (!boundary && !linuxNetwork.isolated) return spec;
      const launches = await privateDirectory(join(privateRoot, "harness-launchers"));
      directory = await mkdtemp(join(launches, "session-"));
      const linux = await prepareLinuxSandbox({ bwrap: probe.bwrap, socat: probe.socat, directory, boundary,
        network: linuxNetwork, allowedPorts, quote });
      command = linux.args;
      releaseBridges = linux.release;
      writeBoundary = boundary !== undefined;
      networkIsolated = linuxNetwork.isolated;
    }
    const sessionDirectory = directory;
    const launcher = join(sessionDirectory, "launch");
    if (!spawnPrefix) command.push(entryPath);
    await writeLauncher(launcher, command);
    spec.environment = { ...unwrapped, env: { ...env,
      // Browser sandbox overrides require an outer file boundary.
      ...(writeBoundary && workspace?.sandboxEnv),
      ...isolatedProxyEnvironment(port.url, localPortMode, egressMode, networkIsolated, process.platform === "linux"),
      ...(spawnPrefix && { HIKOO_SANDBOX_EXEC: launcher }),
      ...(writeBoundary && { HIKOO_SANDBOX_WRITE_BOUNDARY: "1" }),
    } };
    if (!spawnPrefix) spec.entryPath = launcher;
    if (writeBoundary) {
      let nextMcp = 0;
      spec.wrapMcpCommand = async (command, defaultEnv, existingEnv = {}) => {
        const path = join(sessionDirectory, "mcp-" + ++nextMcp);
        const exports = Object.entries(defaultEnv)
          .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !Object.hasOwn(existingEnv, key))
          .map(([key, value]) => "export " + key + "=" + quote(value));
        await writeFile(path, ["#!/bin/sh", ...exports, "exec " + quote(command) + ' "$@"', ""].join("\n"), {
          flag: "wx", mode: 0o700,
        });
        return path;
      };
    }
    return spec;
  } catch (error) { await release(); throw error; }
}
