import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { forbidden } from "@hikoo-core/ai-law-contracts";
import { SKY_IPC } from "./channels.js";

export type WindowHandlers = Array<[string, (...args: never[]) => unknown]>;
interface Route {
  contents: WebContents;
  url: URL;
  handlers: Map<string, (...args: never[]) => unknown>;
}
const routes = new WeakMap<IpcMain, { table: Map<number, Route>; channels: Set<string> }>();

const IPC_TRACE_CAPACITY = 20;
const IPC_LABEL_LIMIT = 96;
const IPC_RESPONSE_NODE_LIMIT = 128;
type ResponseBytes = number | `>=${number}`;
type IpcTrace = { ts: number; label: string; durationMs: number; responseBytes: ResponseBytes; ok: boolean };
const recentIpc: IpcTrace[] = [];
let nextIpcTrace = 0;

const traceLabelPart = (value: unknown) => typeof value === "string" ? value.slice(0, IPC_LABEL_LIMIT).trim() : "";

function invokeLabel(args: unknown[]): string {
  const method = traceLabelPart(args[0]) || SKY_IPC.INVOKE;
  if (method !== "throne.call" && method !== "throne.callCapability") return method;
  const details = args[1] as { pluginId?: unknown; capability?: unknown; method?: unknown } | undefined;
  const target = method === "throne.call" ? details?.pluginId : details?.capability;
  return `${method} ${traceLabelPart(target)}/${traceLabelPart(details?.method)}`.slice(0, IPC_LABEL_LIMIT);
}

function estimateResponseBytes(result: unknown): ResponseBytes {
  let bytes = 0, remaining = IPC_RESPONSE_NODE_LIMIT;
  const visit = (value: unknown): void => {
    remaining--;
    if (typeof value === "string") bytes += value.length;
    else if (value instanceof Uint8Array) bytes += value.byteLength;
    else if (typeof value === "number" || typeof value === "bigint") bytes += 8;
    else if (typeof value === "boolean") bytes += 1;
    else if (value === null) bytes += 4;
    else if (typeof value === "object") {
      bytes += 2;
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length && remaining > 0; i++) {
          visit(Object.getOwnPropertyDescriptor(value, i)?.value);
        }
      } else {
        for (const key in value) {
          if (remaining === 0) break;
          const property = Object.getOwnPropertyDescriptor(value, key);
          if (property) bytes += key.length;
          visit(property?.value);
        }
      }
    }
  };
  visit(result);
  return remaining === 0 ? `>=${bytes}` : bytes;
}

function recordIpcTrace(label: string, start: number, channel: string, result?: unknown, failed = false): void {
  const durationMs = performance.now() - start;
  let ok = !failed, responseBytes: ResponseBytes = 0;
  if (!failed) {
    try {
      if (channel === SKY_IPC.INVOKE) ok = (result as { ok?: boolean } | undefined)?.ok !== false;
      responseBytes = estimateResponseBytes(result);
    } catch { /* Diagnostics must not change the IPC result. */ }
  }
  recentIpc[nextIpcTrace] = { ts: Date.now(), label, durationMs, responseBytes, ok };
  nextIpcTrace = (nextIpcTrace + 1) % IPC_TRACE_CAPACITY;
}

export function snapshotRecentIpc(): IpcTrace[] {
  return recentIpc.slice(nextIpcTrace).concat(recentIpc.slice(0, nextIpcTrace));
}

export function sameDocument(expected: URL, target: string): boolean {
  try {
    const url = new URL(target);
    return url.protocol === expected.protocol && url.host === expected.host &&
      url.pathname === expected.pathname && url.search === expected.search && !url.username && !url.password;
  } catch { return false; }
}

export function guardNavigation(contents: WebContents, expected: URL | (() => URL)): void {
  const resolveExpected = typeof expected === "function" ? expected : () => expected;
  contents.on("will-navigate", (event, url) => {
    if (!sameDocument(resolveExpected(), url)) event.preventDefault();
  });
  contents.on("will-redirect", (event, url, _inPlace, mainFrame) => {
    if (mainFrame && !sameDocument(resolveExpected(), url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
}

export function updateWindowIpcDocumentUrl(ipc: IpcMain, webContentsId: number, url: URL): void {
  const route = routes.get(ipc)?.table.get(webContentsId);
  if (route) route.url = url;
}

export function bindWindowIpc(ipc: IpcMain, contents: WebContents, url: URL, handlers: WindowHandlers): void {
  let registry = routes.get(ipc);
  if (!registry) {
    registry = { table: new Map(), channels: new Set() };
    routes.set(ipc, registry);
  }
  const { table, channels } = registry;
  for (const [channel] of handlers) {
    if (channels.has(channel)) continue;
    ipc.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const start = performance.now();
      let label = channel.slice(0, IPC_LABEL_LIMIT);
      try {
        const route = table.get(event.sender.id);
        const frame = event.senderFrame;
        if (!route || route.contents !== event.sender || !frame || frame !== route.contents.mainFrame ||
            !sameDocument(route.url, frame.url)) throw forbidden("Unrecognized shell document.");
        const handler = route.handlers.get(channel);
        if (!handler) throw forbidden("Unknown IPC channel.");
        if (channel === SKY_IPC.INVOKE) label = invokeLabel(args);
        const result = handler(...([event, ...args] as never[]));
        if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") {
          return Promise.resolve(result).then(value => {
            recordIpcTrace(label, start, channel, value);
            return value;
          }, (error: unknown) => {
            recordIpcTrace(label, start, channel, undefined, true);
            throw error;
          });
        }
        recordIpcTrace(label, start, channel, result);
        return result;
      } catch (error) {
        recordIpcTrace(label, start, channel, undefined, true);
        throw error;
      }
    });
    channels.add(channel);
  }
  const id = contents.id;
  table.set(id, { contents, url, handlers: new Map(handlers) });
  contents.once("destroyed", () => table.delete(id));
}
