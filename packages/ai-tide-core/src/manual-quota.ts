import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import type { HarnessQuotaUpdate, HarnessReadQuotaOptions } from "@hikoo-core/ai-law-contracts";
import { runProcess } from "./process.js";

const RATE_LIMIT_STATUS = /^[ \t]*429(?=[ \t]*(?:$|[:{]|too many requests\b))|\b(?:HTTP(?:\/[\d.]+)?|status(?:[ _-]?code)?|code|(?:API )?error)["']?[\s:=]+["']?429\b|\brequest rejected\s*\(429\)/im;
const RATE_LIMIT_TEXT = /^\s*rate limit\s*$|\b(?:rate[ _-]limit(?:ed|[ _-](?:exceeded|reached|error))|too many requests)\b(?!["']\s*:)/im;

export function manualQuotaReader(
  args: string[],
  parse: (stdout: string, checkedAt: string) => HarnessQuotaUpdate | null,
  run = runProcess,
  now = Date.now,
) {
  const flights = new Map<string, Promise<HarnessQuotaUpdate>>();
  return async (options: HarnessReadQuotaOptions, profile: string,
    env: NodeJS.ProcessEnv, cached: HarnessQuotaUpdate | null, profileArgs: string[] = []): Promise<HarnessQuotaUpdate | null> => {
    const { entryPath } = options;
    if ((options.manual !== true && options.allowOnline !== true) || !entryPath || !isAbsolute(entryPath)) return cached;
    const canonical = await realpath(profile).catch(() => profile);
    const key = JSON.stringify([canonical, options.generation ?? 0]);
    const active = flights.get(key);
    const result = active ?? Promise.resolve().then(async (): Promise<HarnessQuotaUpdate> => {
      const output = await run(entryPath, [...profileArgs, ...args], { env, cwd: tmpdir(), timeoutMs: 29_000, maxOutputBytes: 256 * 1024 });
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
      if (quota) return quota;
      const diagnostics = `${output.stderr}\n${output.stdout}`;
      const auth = !output.timedOut && /(?:not logged in|(?:please|must) (?:log\s?in|sign\s?in)|login required|authentication required)/i.test(diagnostics);
      if (!output.timedOut && (RATE_LIMIT_STATUS.test(diagnostics) || (!auth && RATE_LIMIT_TEXT.test(diagnostics)))) {
        return { state: "exhausted", source: "runtime-error", checkedAt, message: "Rate limited" };
      }
      const errorKind = auth ? "auth" : success ? "parse" : "transient";
      return { state: "unknown", source: "adapter-query", checkedAt, errorKind };
    }).finally(() => { flights.delete(key); });
    if (!active) flights.set(key, result);
    const quota = await result;
    return options.manual === true && cached && quota.errorKind === "transient"
      ? { ...cached, stale: true, errorKind: quota.errorKind } : quota;
  };
}
