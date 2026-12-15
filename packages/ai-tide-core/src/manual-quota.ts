import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import type { HarnessQuotaUpdate, HarnessReadQuotaOptions } from "@hikoo-core/ai-law-contracts";
import { runProcess } from "./process.js";

const cooldownMs = 10 * 60_000;

export function manualQuotaReader(
  args: string[],
  parse: (stdout: string, checkedAt: string) => HarnessQuotaUpdate | null,
  run = runProcess,
  now = Date.now,
) {
  const slots = new Map<string, { until: number; result: Promise<HarnessQuotaUpdate> }>();
  return async (options: HarnessReadQuotaOptions, profile: string,
    env: NodeJS.ProcessEnv, cached: HarnessQuotaUpdate | null, profileArgs: string[] = []): Promise<HarnessQuotaUpdate | null> => {
    if (options.manual !== true || !options.entryPath || !isAbsolute(options.entryPath)) return cached;
    const canonical = await realpath(profile).catch(() => profile);
    const key = JSON.stringify([canonical, options.generation ?? 0]);
    const start = now();
    for (const [id, slot] of slots) if (slot.until <= start) slots.delete(id);
    const active = slots.get(key);
    if (active) return active.result;
    const until = start + cooldownMs;
    const cooldownUntil = new Date(until).toISOString();
    const result = Promise.resolve().then(async (): Promise<HarnessQuotaUpdate> => {
      const output = await run(options.entryPath!, [...profileArgs, ...args], { env, cwd: tmpdir(), timeoutMs: 29_000, maxOutputBytes: 256 * 1024 });
      const checkedAt = new Date(now()).toISOString();
      const success = output.code === 0 && !output.timedOut && !output.stdoutTruncated;
      let quota: HarnessQuotaUpdate | null = null;
      if (success) {
        try {
          quota = parse(output.stdout, checkedAt);
        } catch {
          quota = null;
        }
      }
      if (quota) return { ...quota, cooldownUntil };
      const auth = !output.timedOut && /(?:not logged in|(?:please|must) (?:log\s?in|sign\s?in)|login required|authentication required)/i.test(`${output.stderr}\n${output.stdout}`);
      const errorKind = auth ? "auth" : success ? "parse" : "transient";
      if (cached && errorKind === "transient") return { ...cached, stale: true, errorKind, cooldownUntil };
      return { state: "unknown", source: "adapter-query", checkedAt, errorKind, cooldownUntil };
    });
    slots.set(key, { until, result });
    return result;
  };
}
