import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DETAIL_CODES, forbidden, invalidArgument, isVortexError, notFound, notSupported, timeoutError, type RpcCallContext,
} from "@hikoo-core/ai-law-contracts";
import {
  canonicalSandboxPath, checkId, inspectWorkspacePath, isWorkspaceVolumeRoot, otherWorkspaceLocations, readWorkspaceFile, verifyWorkspacePath,
  workspaceRelativePath, workspaceSandboxProtectedPaths,
} from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, runProcess, type JsonRpcPeer } from "@hikoo-core/ai-tide-core";
import { registeredWorkspace } from "./session-records.js";

export interface WorkspaceDesktopServices {
  shellPeers?(): ReadonlyArray<Pick<JsonRpcPeer, "call">>;
  run?: typeof runProcess;
}

const overlap = (a: string, b: string) => isPathWithin(a, b) || isPathWithin(b, a);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export class WorkspaceLocations {
  constructor(private readonly home: string, private readonly desktop: WorkspaceDesktopServices = {}) {}

  private async target(params: Record<string, unknown>, reveal: boolean) {
    if (Object.keys(params).some(key => key !== "workspaceId" && key !== "relativePath"))
      throw invalidArgument("Unexpected workspace location parameter.");
    let id: string;
    try { id = checkId(params.workspaceId); } catch { throw invalidArgument("Invalid workspace ID."); }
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
    for (const other of await otherWorkspaceLocations(this.home, id, !reveal)) {
      if ([other.root, ...other.repositories].some(path => overlap(path, target.path)))
        throw forbidden("Path overlaps another registered workspace or repository.", { workspaceId: other.workspaceId });
    }
    const current = await registeredWorkspace(this.home, id);
    if (await realpath(current.rootPath) !== root) throw forbidden("Workspace registration changed.");
    await verifyWorkspacePath(root, manifest.relativePath, manifest.identity);
    return target;
  }

  async trash(params: Record<string, unknown>, caller: RpcCallContext) {
    if ((caller.callerKind !== "host" || caller.callerId === "secretary-delegate") &&
        (caller.callerKind !== "plugin" || caller.callerId !== "hikoo.library-of-ai")) {
      throw forbidden("Only the workspace plugin or host may move workspace files to Trash.");
    }
    const { path, root, relativePath, identity } = await this.target(params, false);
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
    const { path, root, relativePath, identity } = await this.target(params, true);
    await verifyWorkspacePath(root, relativePath, identity);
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
