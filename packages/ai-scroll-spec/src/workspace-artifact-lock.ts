import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { busy, failedPrecondition } from "@hikoo-core/ai-law-contracts";
import { workspacePaths } from "./workspace.js";

export const workspaceArtifactLockName = ".workspace-artifacts.lock";
export const workspaceQuarantineName = ".artifact-quarantine";
const missing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };

function ownerAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

async function unlinkSame(path: string, identity: { dev: number; ino: number }) {
  const entry = await lstat(path).catch(missing);
  if (entry?.dev === identity.dev && entry.ino === identity.ino) await unlink(path).catch(missing);
}

export async function acquireWorkspaceArtifactLock(workspaceRoot: string): Promise<() => Promise<void>> {
  const root = await realpath(workspaceRoot), { hikoo } = workspacePaths(root);
  await mkdir(hikoo, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  if (!(await lstat(hikoo)).isDirectory() || await realpath(hikoo) !== hikoo)
    throw failedPrecondition("Workspace lock requires a local .hikoo directory.");
  const path = join(hikoo, workspaceArtifactLockName);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const file = await open(path, "wx", 0o600);
      const identity = await file.stat();
      try { await file.writeFile(String(process.pid)); }
      catch (error) { await unlinkSame(path, identity); throw error; }
      finally { await file.close(); }
      return () => unlinkSame(path, identity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const existing = await lstat(path).catch(missing);
    if (!existing) continue;
    if (!existing.isFile() || (process.getuid && existing.uid !== process.getuid()) || existing.size > 32)
      throw failedPrecondition("Workspace artifact lock has an invalid owner or file type.");
    // Give the lock owner time to publish its PID after exclusive creation.
    if (Date.now() - existing.mtimeMs > 1000) {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missing);
      if (file) {
        try {
          const current = await file.stat();
          if (current.dev === existing.dev && current.ino === existing.ino && !ownerAlive(Number(await file.readFile("utf8"))))
            await unlinkSame(path, current);
        } finally { await file.close(); }
      }
    }
    await setTimeout(40);
  }
  throw busy("Workspace session startup or artifact cleanup is in progress.");
}
