import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  failedPrecondition,
  type HarnessAuthEvent,
  type HarnessAuthStartResult,
} from "@hikoo-core/ai-law-contracts";
import { runProcess } from "./process.js";
import { isPathWithin } from "./storage.js";

export async function isolatedAuthDirectory(dir: string | undefined, nativeDir: string) {
  if (!dir || !isAbsolute(dir) || isPathWithin(nativeDir, dir))
    throw failedPrecondition("Isolated login requires a private profile.");
  const actual = await realpath(dir);
  const native = await realpath(nativeDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return nativeDir;
    throw error;
  });
  if (isPathWithin(native, actual) || !(await lstat(dir)).isDirectory())
    throw failedPrecondition("Isolated login requires a private profile.");
  return dir;
}

const AUTH_FLOW_TIMEOUT_MS = 30 * 60_000;
const AUTH_READY_TIMEOUT_MS = 45_900;

export class AuthProcesses {
  private readonly flows = new Map<string, { controller: AbortController; stopped: Promise<void> }>();
  private readonly listeners = new Set<(event: HarnessAuthEvent) => void>();

  onEvent(listener: (event: HarnessAuthEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async start(command: string, args: string[], env: Record<string, string>,
    deviceCode?: (output: string) => Omit<HarnessAuthStartResult, "flowId"> | undefined): Promise<HarnessAuthStartResult> {
    const flowId = randomUUID(), controller = new AbortController();
    let output = "";
    let ready: (result?: Omit<HarnessAuthStartResult, "flowId">) => void = () => {};
    const prompt = new Promise<Omit<HarnessAuthStartResult, "flowId"> | undefined>(resolve => { ready = resolve; });
    const stopped = runProcess(command, args, {
      env, signal: controller.signal, timeoutMs: AUTH_FLOW_TIMEOUT_MS, maxOutputBytes: 16_384,
      ...(deviceCode ? { onOutput: (chunk: Buffer) => {
        output += chunk.toString();
        const value = deviceCode(output);
        if (value) ready(value);
      } } : {}),
    }).then(result => {
      this.flows.delete(flowId);
      ready();
      const state = controller.signal.aborted ? "cancelled" : result.code === 0 ? "completed" : "failed";
      for (const listener of this.listeners) {
        listener({ flowId, state, ...(state === "failed" ? { reason: result.timedOut ? "LOGIN_EXPIRED" : "LOGIN_FAILED" } : {}) });
      }
    });
    this.flows.set(flowId, { controller, stopped });
    if (!deviceCode) return { flowId, kind: "browser" };
    const timer = setTimeout(() => ready(), AUTH_READY_TIMEOUT_MS).unref();
    const info = await prompt;
    clearTimeout(timer);
    if (info) return { ...info, flowId };
    await this.cancel(flowId);
    throw failedPrecondition("The CLI did not provide a device code.", { code: "LOGIN_FAILED" });
  }

  async cancel(flowId: string) {
    const flow = this.flows.get(flowId);
    if (!flow) return { cancelled: false };
    flow.controller.abort();
    await flow.stopped;
    return { cancelled: true };
  }
}
