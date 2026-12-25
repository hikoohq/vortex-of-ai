import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hikooEnv, renameWithRetry, resolveElectronNodeExecPath, unpackedPath } from "@hikoo-core/ai-tide-core";

const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const batchEscape = (value: string) => value.replace(/%/g, "%%");

export function externalMcpLauncherPath(home: string, platform = process.platform): string {
  return join(home, "bin", platform === "win32" ? "hikoo-external-mcp.cmd" : "hikoo-external-mcp");
}

export function buildExternalMcpSnippets(launcherPath: string, platform = process.platform) {
  const windows = platform === "win32";
  const server = windows ? { command: "cmd.exe", args: ["/c", launcherPath] } : { command: launcherPath };
  const command = windows ? 'cmd /c "' + launcherPath + '"' : shellQuote(launcherPath);
  return {
    claudeDesktopJson: JSON.stringify({ mcpServers: { hikoo: server } }, null, 2),
    claudeCodeCommand: "claude mcp add --transport stdio --scope user hikoo -- " + command,
  };
}

export async function refreshExternalMcpLauncher(home: string, {
  platform = process.platform,
  execPath = resolveElectronNodeExecPath(),
  entryPath = unpackedPath(fileURLToPath(new URL("./external-mcp.mjs", import.meta.url))),
  privateHome = hikooEnv.privateHome,
  socketTempDir,
}: { platform?: NodeJS.Platform; execPath?: string; entryPath?: string; privateHome?: string; socketTempDir?: string } = {}): Promise<void> {
  await access(entryPath, constants.R_OK);
  const launcherPath = externalMcpLauncherPath(home, platform);
  const windows = platform === "win32";
  const script = windows
    ? [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      'set "ELECTRON_RUN_AS_NODE=1"',
      'set "HIKOO_HOME=' + batchEscape(home) + '"',
      ...(privateHome ? ['set "HIKOO_PRIVATE_HOME=' + batchEscape(privateHome) + '"'] : []),
      '"' + batchEscape(execPath) + '" "' + batchEscape(entryPath) + '" %*',
      "",
    ].join("\r\n")
    : [
      "#!/bin/sh",
      "export ELECTRON_RUN_AS_NODE=1",
      "export HIKOO_HOME=" + shellQuote(home),
      ...(privateHome ? ["export HIKOO_PRIVATE_HOME=" + shellQuote(privateHome)] : []),
      ...(socketTempDir ? ["export TMPDIR=" + shellQuote(socketTempDir)] : []),
      "exec " + shellQuote(execPath) + " " + shellQuote(entryPath) + ' "$@"',
      "",
    ].join("\n");

  const bin = dirname(launcherPath);
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const existing = await lstat(launcherPath).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing?.isFile() && (windows || (existing.mode & 0o7777) === 0o755) &&
      await readFile(launcherPath, "utf8").catch(() => undefined) === script) return;
  const temp = join(bin, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, script, { mode: 0o755, flag: "wx" });
    if (!windows) await chmod(temp, 0o755);
    await renameWithRetry(temp, launcherPath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
