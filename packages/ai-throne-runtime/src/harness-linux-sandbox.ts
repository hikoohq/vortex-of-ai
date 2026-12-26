import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxEgressMode, SandboxLocalPortMode } from "@hikoo-core/ai-law-contracts";
import { isPathWithin } from "@hikoo-core/ai-tide-core";
import type { WorkspaceFileBoundary } from "./harness-workspace-sandbox.js";
import { privateDirectory } from "./local-security.js";

const bridgeRoot = join(tmpdir(), `hikoo-bridges-${process.pid}`);

export function linuxSandboxNetwork(localPortMode: SandboxLocalPortMode, egressMode: SandboxEgressMode, socat: boolean, hostLoopback = false) {
  const requested = localPortMode === "restricted" || egressMode !== "proxy-routed";
  const isolated = requested && socat && !hostLoopback;
  const proxyLoopback = isolated && localPortMode === "all-local";
  const warning = requested && hostLoopback ? "OpenCode v1 需要宿主回连本机服务。Linux 文件隔离继续生效，网络与端口由代理层约束。升级到 OpenCode v2 后可启用网络命名空间隔离。"
    : !socat && requested ? "未检测到 socat，Linux 网络与本机端口由代理层约束。"
    : proxyLoopback ? "Linux 禁外网直连或离线时，本机 HTTP 可经代理访问全部端口，裸 TCP 需登记或批准端口后重新打开会话。"
    : undefined;
  return { isolated, proxyLoopback, warning };
}

async function present(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

async function fileMounts(boundary?: WorkspaceFileBoundary) {
  const args = [boundary?.restrictWrites ? "--ro-bind" : "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  if (!boundary) return args;
  const bind = (kind: string, path: string) => args.push(kind, path, path);
  const maskedTrees = boundary.privateTrees;
  const privateFiles = new Set(boundary.privateFiles);
  for (const root of boundary.privateTempRoots) {
    if (!(await present(root))?.isDirectory()) continue;
    for (const name of await readdir(root)) if (/^\.[^.].*\.tmp$/.test(name)) privateFiles.add(join(root, name));
  }
  for (const path of boundary.writeRoots) bind("--bind", path);
  const restrict = async (rules: WorkspaceFileBoundary["writeDenials"]) => {
    for (const { path, seatbeltOnly } of rules) {
      if (!seatbeltOnly && !privateFiles.has(path) && !maskedTrees.some(tree => isPathWithin(tree.path, path)) && await present(path))
        bind("--ro-bind-try", path);
    }
  };
  await restrict(boundary.hostWriteDenials);
  for (const path of boundary.accountWriteFiles) {
    // The canonical target gets the file bind when a credential path is a symlink.
    if (!path.startsWith("/dev/") && (await present(path))?.isFile()) bind("--bind-try", path);
  }
  for (const { path, visible } of maskedTrees) {
    if (!visible && !(await present(path))?.isDirectory()) continue;
    args.push("--tmpfs", path);
    if (visible) bind("--ro-bind-try", visible);
  }
  for (const path of boundary.reopenedRoots) bind("--bind", path);
  await restrict(boundary.writeDenials);
  for (const path of privateFiles) {
    if (await present(path)) args.push("--ro-bind", "/dev/null", path);
  }
  return args;
}

async function portBridges(ports: readonly number[]) {
  const root = await privateDirectory(bridgeRoot);
  const directory = await mkdtemp(join(root, "s-"));
  const servers: Server[] = [], sockets = new Set<Socket>();
  const paths: Array<{ port: number; path: string }> = [];
  let closing: Promise<void> | undefined;
  const release = () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(directory, { recursive: true, force: true });
  })();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  try {
    for (const port of new Set(ports)) {
      const path = join(directory, `p-${port}.sock`);
      const server = createServer(client => {
        if (closing) { client.destroy(); return; }
        const upstream = createConnection({ host: "127.0.0.1", port });
        track(client);
        track(upstream);
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        upstream.once("close", () => client.destroy());
        client.once("close", () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, resolve);
      });
      paths.push({ port, path });
    }
    return { root, directory, paths, release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function prepareLinuxSandbox({ bwrap, socat, directory, boundary, network, allowedPorts, quote }: {
  bwrap: string;
  socat?: string;
  directory: string;
  boundary?: WorkspaceFileBoundary;
  network: ReturnType<typeof linuxSandboxNetwork>;
  allowedPorts: readonly number[];
  quote(value: string): string;
}) {
  const args = [bwrap, "--die-with-parent", "--unshare-pid", ...await fileMounts(boundary)];
  if (!network.isolated || !socat) return { args: [...args, "--"] };

  const bridge = await portBridges(allowedPorts);
  try {
    const inner = join(directory, "inner-launch");
    // Bubblewrap brings loopback up with the new network namespace.
    const listeners = bridge.paths.map(({ port, path }) => [socat, `TCP-LISTEN:${port},bind=127.0.0.1,reuseaddr,fork`,
      `UNIX-CONNECT:${path}`].map(quote).join(" ") + " &");
    await writeFile(inner, ["#!/bin/sh", ...listeners, 'exec "$@"', ""].join("\n"), { flag: "wx", mode: 0o700 });
    return { args: [...args, "--unshare-net", "--tmpfs", bridge.root, "--ro-bind", bridge.directory, bridge.directory,
      "--", inner], release: bridge.release };
  } catch (error) {
    await bridge.release();
    throw error;
  }
}
