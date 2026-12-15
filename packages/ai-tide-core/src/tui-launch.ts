import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  failedPrecondition, type HarnessTuiPreparedLaunch, type HarnessTuiPrepareOptions,
  type SecretValue, type TuiTakeoverMode,
} from "@hikoo-core/ai-law-contracts";
import { mountHarnessSkills } from "./native-assets.js";
import { buildIsolatedEnv } from "./process.js";
import { ensureDir } from "./storage.js";

export function resolveMcpPairs(values?: Record<string, SecretValue>): Record<string, string> {
  return Object.fromEntries(Object.entries(values ?? {}).map(([key, value]) => {
    if (typeof value !== "string") throw failedPrecondition("TUI MCP credentials have not been resolved.");
    return [key, value];
  }));
}

export async function createTuiTempDir(rootDir = tmpdir()): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(rootDir, "hikoo-tui-"));
  let removed: Promise<void> | undefined;
  return { dir, cleanup: () => removed ??= rm(dir, { recursive: true, force: true }) };
}

export function composeTuiCleanups(tasks: readonly (() => Promise<void>)[]): (() => Promise<void>) | undefined {
  if (!tasks.length) return;
  const cleanups = [...tasks];
  let done: Promise<void> | undefined;
  return () => done ??= (async () => {
    const results = await Promise.allSettled(cleanups.map(cleanup => Promise.resolve().then(cleanup)));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  })();
}

export async function prepareStandardCliTuiLaunch(input: {
  prepareOptions: HarnessTuiPrepareOptions;
  args?: string[];
  env?: Record<string, string>;
  extraEnv?: Record<string, string | undefined>;
  ensureDirs?: readonly (string | undefined)[];
  skillMountDir?: string;
  mode?: TuiTakeoverMode;
  nativeSessionId?: string;
  cleanups?: (() => Promise<void>)[];
}): Promise<HarnessTuiPreparedLaunch> {
  const { options } = input.prepareOptions;
  const spec = options.environment;
  const cleanups = [...(input.cleanups ?? [])];
  try {
    for (const dir of new Set([spec?.accountDir, spec?.homeDir, spec?.configDir, spec?.dataDir,
      spec?.stateDir, spec?.cacheDir, spec?.tempDir, ...(input.ensureDirs ?? [])])) {
      if (dir) await ensureDir(dir);
    }
    const env = input.env ? { ...input.env } : buildIsolatedEnv(process.env, {
      HOME: spec?.homeDir ?? homedir(), ...spec?.env, ...input.extraEnv,
    });
    if (env.TMPDIR === undefined && spec?.tempDir) env.TMPDIR = resolve(spec.tempDir);
    if (input.skillMountDir && options.skills?.length)
      cleanups.push(await mountHarnessSkills(input.skillMountDir, options.skills));
    return {
      args: input.args ?? [], env, mode: input.mode ?? "resume",
      nativeSessionId: input.nativeSessionId ?? options.nativeSessionId,
      cleanup: composeTuiCleanups(cleanups),
    };
  } catch (error) {
    await composeTuiCleanups(cleanups)?.().catch(() => {});
    throw error;
  }
}
