import type { BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, posix, relative, sep, win32 } from "node:path";
import {
  DETAIL_CODES, LOCAL_MEDIA_HEADER_BYTES, detectLocalMediaFormat, forbidden, invalidArgument, isUnsafeSystemOpenTarget,
  isValidHikooId, isVortexError, notFound, notSupported, timeoutError, type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import {
  canonicalSandboxPath, checkId, inspectWorkspacePath, isWorkspaceVolumeRoot, otherWorkspaceLocations, readWorkspaceFile, verifyWorkspacePath,
  workspaceLocationPaths, workspaceRelativePath, workspaceSandboxProtectedPaths,
} from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, runProcess, type JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { registeredWorkspace } from "./session-records.js";
import { isExternalOpenDisabled } from "./launchers.js";
import { LOCAL_FILE_OPEN_FLAGS } from "./local-media-server.js";

export interface WorkspaceDesktopServices {
  shellPeers?(): ReadonlyArray<Pick<JsonRpcPeer, "call">>;
  run?: typeof runProcess;
}

const overlap = (a: string, b: string) => isPathWithin(a, b) || isPathWithin(b, a);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function localFileError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") throw notFound("File not found.");
  if (code === "ELOOP" || code === "EMLINK" || code === "EACCES" || code === "EPERM")
    throw forbidden("The local file cannot be accessed.");
  throw error;
}

export function resolveLocalFilePath(input: unknown, platform = process.platform): string {
  const path = platform === "win32" ? win32 : posix;
  if (typeof input !== "string" || !path.isAbsolute(input) || /[\x00-\x1f\x7f-\x9f]/u.test(input) ||
      input.split(platform === "win32" ? /[\\/]/u : "/").includes("..")) {
    throw invalidArgument("Expected an absolute local file path without traversal segments.");
  }
  return path.resolve(input);
}

async function inspectFile(path: string, expected: BigIntStats, headerBytes: number) {
  if (!expected.isFile()) throw forbidden("Only regular local files are supported.");
  const file = await open(path, LOCAL_FILE_OPEN_FLAGS).catch(localFileError);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino ||
        await realpath(path).catch(localFileError) !== path) throw forbidden("The local file changed.");
    const header = Buffer.alloc(headerBytes);
    let length = 0;
    while (length < headerBytes) {
      const { bytesRead } = await file.read(header, length, headerBytes - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return { info, header: header.subarray(0, length) };
  } finally {
    await file.close();
  }
}

function assertSafeSystemOpen(path: string, header: Uint8Array) {
  if (isUnsafeSystemOpenTarget(path, header))
    throw forbidden("出于安全保护，禁止直接打开可执行程序或脚本文件，请在文件管理器中查看。",
      { code: DETAIL_CODES.UNSAFE_OPEN_BLOCKED });
}

const sensitiveLocalNames = new Set([
  "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "id_ecdsa_sk", "id_ed25519_sk",
  ".npmrc", ".pypirc", ".netrc", ".git-credentials",
]);

function isSensitiveLocalFilename(name: string) {
  const lower = name.trim().toLowerCase();
  if (/^\.env(?:\..+)?$/.test(lower)) return !/^\.env\.(?:example|sample|template|defaults|dist)$/.test(lower);
  return sensitiveLocalNames.has(lower) || /\.(?:pem|key|p12|pfx|p8|ppk|jks|keystore)$/.test(lower);
}

function isSecretaryLocalFile(homeRoot: string, path: string) {
  const parts = relative(homeRoot, path).split(sep);
  const [scope, items, id, folder] = parts;
  return parts.length > 4 && scope === "secretary" && items === "items" && isValidHikooId(id) &&
    (folder === "workspace" || folder === "attachments") && !isSensitiveLocalFilename(parts[parts.length - 1]);
}

function mediaTarget(canonicalPath: string, info: BigIntStats, header: Uint8Array) {
  const media = detectLocalMediaFormat(canonicalPath, header);
  if (!media || info.size > BigInt(Number.MAX_SAFE_INTEGER)) throw notSupported("Unsupported local media file.");
  return { mimeType: media.mimeType, canonicalPath, dev: info.dev, ino: info.ino, size: Number(info.size) };
}

export class WorkspaceLocations {
  constructor(private readonly home: string, private readonly desktop: WorkspaceDesktopServices = {},
    private readonly privateRoot = join(home, "private")) {}

  private async target(params: Record<string, unknown>, action: "file" | "trash" | "reveal") {
    if (Object.keys(params).some(key => key !== "workspaceId" && key !== "relativePath"))
      throw invalidArgument("Unexpected workspace location parameter.");
    let id: string;
    try { id = checkId(params.workspaceId); } catch { throw invalidArgument("Invalid workspace ID."); }
    const reveal = action === "reveal";
    const relativePath = workspaceRelativePath(params.relativePath, reveal);
    const registration = await registeredWorkspace(this.home, id);
    const root = await realpath(registration.rootPath).catch(error => {
      if (!missing(error)) throw error;
      throw notFound("Workspace root not found.", { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId: id });
    });
    const protectedPaths = await Promise.all(workspaceSandboxProtectedPaths(this.home).map(canonicalSandboxPath));
    if (isWorkspaceVolumeRoot(root) || protectedPaths.some(path => overlap(path, root)))
      throw forbidden("Workspace overlaps a protected location.");
    const manifest = await inspectWorkspacePath(root, ".hikoo/workspace.json");
    const workspace = await readWorkspaceFile(root);
    await verifyWorkspacePath(root, manifest.relativePath, manifest.identity);
    if (workspace?.id !== id) throw notFound("Workspace registration does not match its root.",
      { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId: id });

    const target = await inspectWorkspacePath(root, relativePath, reveal);
    if (action === "file") {
      const mounts = await Promise.all((workspace.mountedPaths ?? []).map(canonicalSandboxPath));
      if (mounts.some(path => isPathWithin(path, target.path)))
        throw forbidden("Path belongs to a mounted workspace location.", { workspaceId: id });
    }
    for (const other of await otherWorkspaceLocations(this.home, id, !reveal)) {
      const paths = action === "file" ? workspaceLocationPaths(other) : [other.root, ...other.repositories];
      if (paths.some(path => overlap(path, target.path)))
        throw forbidden("Path overlaps another registered workspace or repository.", { workspaceId: other.workspaceId });
    }
    const current = await registeredWorkspace(this.home, id);
    if (await realpath(current.rootPath) !== root) throw forbidden("Workspace registration changed.");
    await verifyWorkspacePath(root, manifest.relativePath, manifest.identity);
    return target;
  }

  private async workspaceFile(params: Record<string, unknown>, headerBytes: number) {
    const target = await this.target(params, "file");
    if (target.relativePath.split("/").some(part => [".hikoo", ".git"].includes(part.toLowerCase())))
      throw forbidden("Workspace or Git internal paths are protected.");
    const expected = await lstat(target.path, { bigint: true }).catch(localFileError);
    const file = await inspectFile(target.path, expected, headerBytes);
    await verifyWorkspacePath(target.root, target.relativePath, target.identity);
    return { ...target, ...file };
  }

  private async localFile(params: Record<string, unknown>, headerBytes: number) {
    if (Object.keys(params).some(key => key !== "path")) throw invalidArgument("Unexpected local file location parameter.");
    const input = resolveLocalFilePath(params.path);
    const original = await lstat(input, { bigint: true }).catch(localFileError);
    if (original.isSymbolicLink()) throw forbidden("Local file links are protected.", { code: DETAIL_CODES.LOCAL_FILE_PROTECTED });
    const path = await realpath(input).catch(localFileError);
    // Only the configured home and its duplicate default entry can admit secretary files.
    const [homeRoot, defaultHome, ...strictRoots] = await Promise.all(
      [...workspaceSandboxProtectedPaths(this.home), this.privateRoot].map(canonicalSandboxPath));
    if (defaultHome !== homeRoot) strictRoots.push(defaultHome);
    if (strictRoots.some(root => isPathWithin(root, path)) || (isPathWithin(homeRoot, path) && !isSecretaryLocalFile(homeRoot, path)))
      throw forbidden("The local file is in a protected location.", { code: DETAIL_CODES.LOCAL_FILE_PROTECTED });
    return { path, ...await inspectFile(path, original, headerBytes) };
  }

  async workspaceMedia(params: Record<string, unknown>) {
    const target = await this.workspaceFile(params, LOCAL_MEDIA_HEADER_BYTES);
    return mediaTarget(target.path, target.info, target.header);
  }

  async localMedia(params: Record<string, unknown>) {
    const { path, info, header } = await this.localFile(params, LOCAL_MEDIA_HEADER_BYTES);
    return mediaTarget(path, info, header);
  }

  private async desktopFileAction<K extends "opened" | "revealed">(method: string, params: Record<string, unknown>, key: K, chooseApp: unknown = false) {
    if (typeof chooseApp !== "boolean") throw invalidArgument("Expected a chooseApp boolean.");
    const shell = this.desktop.shellPeers?.()[0];
    const suppressOpen = isExternalOpenDisabled();
    if (!shell && suppressOpen && !chooseApp) return { [key]: true } as Record<K, true>;
    const result = await shell?.call<Record<K, boolean> & { canceled?: boolean }>(method,
      { ...params, ...(chooseApp && { chooseApp }), ...(suppressOpen && { suppressOpen }) }, chooseApp ? 120_000 : 10_000);
    if (result?.[key] === true || (chooseApp && result?.[key] === false && result.canceled === true)) return result;
    throw key === "opened"
      ? notSupported("Opening files in the desktop is unavailable.", { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE })
      : notSupported("Revealing files in the desktop is unavailable.", { code: DETAIL_CODES.REVEAL_UNAVAILABLE });
  }

  async openWorkspace({ chooseApp, ...params }: Record<string, unknown>) {
    const { path, root, relativePath, identity, info, header } = await this.workspaceFile(params, 16);
    assertSafeSystemOpen(path, header);
    return this.desktopFileAction("shell.openWorkspaceFile",
      { path, root, relativePath, identity, dev: String(info.dev), ino: String(info.ino) }, "opened", chooseApp);
  }

  async openLocal({ chooseApp, ...params }: Record<string, unknown>) {
    const { path, info, header } = await this.localFile(params, 16);
    assertSafeSystemOpen(path, header);
    return this.desktopFileAction("shell.openLocalFile", { path, dev: String(info.dev), ino: String(info.ino) }, "opened", chooseApp);
  }

  async revealLocal(params: Record<string, unknown>) {
    // The secretary file browser also reveals its workspace root and subdirectories.
    const input = resolveLocalFilePath(params.path);
    const home = await realpath(this.home);
    const [scope, items, id, folder, ...parts] = relative(home, input).split(sep);
    if (scope === "secretary" && items === "items" && isValidHikooId(id) && folder === "workspace" &&
        Object.keys(params).length === 1 && (await lstat(input).catch(localFileError)).isDirectory()) {
      const root = join(home, scope, items, id, folder);
      const { path, relativePath, identity } = await inspectWorkspacePath(root, parts.join("/"), true);
      return this.desktopFileAction("shell.revealInFileManager", { path, root, relativePath, identity }, "revealed");
    }
    const { path, info } = await this.localFile(params, 0);
    return this.desktopFileAction("shell.revealLocalFile", { path, dev: String(info.dev), ino: String(info.ino) }, "revealed");
  }

  async trash(params: Record<string, unknown>, caller: RpcCallContext) {
    if ((caller.callerKind !== "host" || caller.callerId === "secretary-delegate") &&
        (caller.callerKind !== "plugin" || caller.callerId !== "hikoo.library-of-ai")) {
      throw forbidden("Only the workspace plugin or host may move workspace files to Trash.");
    }
    const { path, root, relativePath, identity } = await this.target(params, "trash");
    await verifyWorkspacePath(root, relativePath, identity);
    const shell = this.desktop.shellPeers?.()[0];
    try {
      if (shell) {
        const result = await shell.call<{ trashed: true }>("shell.trashItem", { path, root, relativePath, identity }, 25_000);
        if (result?.trashed === true) return result;
        throw notSupported("The desktop did not acknowledge Trash.", { code: DETAIL_CODES.TRASH_UNAVAILABLE });
      }
      const command = process.platform === "darwin" ? "/usr/bin/trash" : process.platform === "linux" ? "/usr/bin/gio" : undefined;
      if (command) {
        const args = process.platform === "linux" ? ["trash", "--", path] : [path];
        const result = await (this.desktop.run ?? runProcess)(command, args, { timeoutMs: 25_000 });
        if (result.code === 0) return { trashed: true as const };
        if (result.timedOut) throw timeoutError("The system Trash request timed out.");
      }
    } catch (error) {
      if (isVortexError(error) && error.code === "TIMEOUT") {
        // The shell may complete a request after its RPC deadline. Never send it again here.
        const parent = dirname(path);
        const parentRelative = relativePath.split("/").slice(0, -1).join("/");
        await verifyWorkspacePath(root, parentRelative, identity.split("/").slice(0, -1).join("/"));
        if (await lstat(path).then(() => false, missing) && await realpath(parent) === parent)
          return { trashed: true as const };
        throw error;
      }
      if (!isVortexError(error) || error.code !== "NOT_SUPPORTED") throw error;
    }
    throw notSupported("System Trash is unavailable.", { code: DETAIL_CODES.TRASH_UNAVAILABLE });
  }

  async reveal(params: Record<string, unknown>) {
    const { path, root, relativePath, identity } = await this.target(params, "reveal");
    await verifyWorkspacePath(root, relativePath, identity);
    if (isExternalOpenDisabled()) return this.desktopFileAction("shell.revealInFileManager",
      { path, root, relativePath, identity }, "revealed");
    const shell = this.desktop.shellPeers?.()[0];
    try {
      if (shell) {
        const result = await shell.call<{ revealed: true }>("shell.revealInFileManager", { path, root, relativePath, identity }, 10_000);
        if (result?.revealed === true) return result;
      } else {
        const run = this.desktop.run ?? runProcess;
        const result = process.platform === "darwin" ? await run("/usr/bin/open", relativePath ? ["-R", path] : [path])
          : process.platform === "linux" ? await run("/usr/bin/xdg-open", [relativePath ? dirname(path) : path])
          : process.platform === "win32" && process.env.SystemRoot
            ? await run(join(process.env.SystemRoot, "explorer.exe"), relativePath ? ["/select,", path] : [path],
              { independentLifecycle: true })
            : undefined;
        if (result?.code === 0) return { revealed: true as const };
      }
    } catch (error) {
      if (!isVortexError(error) || error.code !== "NOT_SUPPORTED") throw error;
    }
    throw notSupported("System file manager is unavailable.", { code: DETAIL_CODES.REVEAL_UNAVAILABLE });
  }
}
