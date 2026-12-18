import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  DETAIL_CODES,
  failedPrecondition,
  type HarnessAuthEvent,
  type HarnessAuthStartResult,
} from "@hikoo-core/ai-law-contracts";
import { runProcess } from "./process.js";
import { isPathWithin } from "./storage.js";

const isSamePath = (a: string, b: string) => isPathWithin(a, b) && isPathWithin(b, a);

export async function isolatedAuthDirectory(dir: string | undefined, nativeDir: string) {
  const invalidProfile = () => failedPrecondition("Isolated login requires a private profile.",
    { code: DETAIL_CODES.ISOLATED_PROFILE_INVALID });
  if (!dir || !isAbsolute(dir)) throw invalidProfile();

  const actual = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw invalidProfile();
    throw error;
  });
  const canonicalPath = (path: string) => realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return path;
    throw error;
  });
  const [canonicalHome, native] = await Promise.all([canonicalPath(homedir()), canonicalPath(nativeDir)]);
  if (isSamePath(actual, canonicalHome) || (!isSamePath(native, canonicalHome) && isPathWithin(native, actual)) ||
      !(await lstat(dir)).isDirectory()) throw invalidProfile();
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

  protected emit(event: HarnessAuthEvent) {
    for (const listener of this.listeners) listener(event);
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
      this.emit({ flowId, state, ...(state === "failed" ? { reason: result.timedOut ? "LOGIN_EXPIRED" : DETAIL_CODES.LOGIN_FAILED } : {}) });
    });
    this.flows.set(flowId, { controller, stopped });
    if (!deviceCode) return { flowId, kind: "browser" };
    const timer = setTimeout(() => ready(), AUTH_READY_TIMEOUT_MS).unref();
    const info = await prompt;
    clearTimeout(timer);
    if (info) return { ...info, flowId };
    await this.cancel(flowId);
    throw failedPrecondition("The CLI did not provide a device code.", { code: DETAIL_CODES.LOGIN_FAILED });
  }

  async cancel(flowId: string) {
    const flow = this.flows.get(flowId);
    if (!flow) return { cancelled: false };
    flow.controller.abort();
    await flow.stopped;
    return { cancelled: true };
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.flows.keys()].map(flowId => this.cancel(flowId)));
  }
}
