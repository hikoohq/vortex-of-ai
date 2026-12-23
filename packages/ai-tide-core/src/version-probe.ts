import { realpath, stat } from "node:fs/promises";
import type { HarnessInstallation } from "@hikoo-core/ai-law-contracts";
import { isExecutableFile, runProcess, type ProcessResult } from "./process.js";

const probes = new Map<string, Promise<ProcessResult>>();
const maxCachedProbes = 128;
type VersionProbe = Pick<HarnessInstallation, "available" | "version" | "reason">;

export async function probeCliVersion(
  entryPath: string,
  parseVersion: (output: string) => string | null | undefined,
  { timeoutMs = 8_000 }: { timeoutMs?: number } = {},
): Promise<VersionProbe> {
  const path = await realpath(entryPath).catch(() => undefined);
  if (!path || !await isExecutableFile(path)) return { available: false, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
  const info = await stat(path).catch(() => undefined);
  if (!info) return { available: false, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
  const key = JSON.stringify([path, info.mtimeMs, info.size]);
  let pending = probes.get(key);
  if (pending) probes.delete(key);
  else {
    pending = runProcess(path, ["--version"], { timeoutMs, maxOutputBytes: 16_384 }).then(result => {
      if ((result.timedOut || result.error || result.signal || result.code !== 0 || result.stdoutTruncated) &&
          probes.get(key) === pending) probes.delete(key);
      return result;
    });
  }
  probes.set(key, pending);
  if (probes.size > maxCachedProbes) probes.delete(probes.keys().next().value!);
  const result = await pending;
  if (result.timedOut) {
    return await isExecutableFile(path) ? { available: true, version: null }
      : { available: false, version: null, reason: "ENTRY_NOT_EXECUTABLE" };
  }
  const version = result.code === 0 && !result.stdoutTruncated
    ? parseVersion([result.stdout, result.stderr].filter(Boolean).join("\n").trim()) : null;
  return version ? { available: true, version } : { available: false, version: null, reason: "VERSION_NOT_RECOGNIZED" };
}
