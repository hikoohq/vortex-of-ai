import {
  JSON_RPC_ERRORS,
  fromJsonRpcError,
  timeoutError,
  toJsonRpcError,
  unavailable,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type RpcHandler,
  type RpcInvoker,
} from "@hikoo-core/ai-law-contracts";
import type { LineTransport } from "./transport.js";

type JsonRpcTransport = Pick<LineTransport, "isClosed" | "send" | "onMessage" | "onClose" | "close">;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface JsonRpcPeerOptions {
  defaultTimeoutMs?: number;
  /** Set false for servers (such as codex app-server) that omit the `"jsonrpc":"2.0"` envelope field. */
  includeJsonRpcHeader?: boolean;
}

export class JsonRpcPeer implements RpcInvoker {
  private readonly transport: JsonRpcTransport;
  private readonly defaultTimeoutMs: number;
  private readonly includeJsonRpcHeader: boolean;
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly requestHandlers = new Map<string, RpcHandler>();
  private readonly notificationHandlers = new Map<
    string,
    Set<(params: Record<string, unknown>) => void>
  >();
  private readonly anyNotificationHandlers = new Set<
    (method: string, params: Record<string, unknown>) => void
  >();

  constructor(transport: JsonRpcTransport, options: JsonRpcPeerOptions = {}) {
    this.transport = transport;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.includeJsonRpcHeader = options.includeJsonRpcHeader ?? true;

    this.transport.onMessage((message) => {
      void this.handleMessage(message).catch(() => this.close());
    });
    this.transport.onClose((error) => {
      this.rejectAll(
        unavailable(error?.message || "JSON-RPC transport closed."),
      );
    });
  }

  onClose(listener: (error?: Error) => void): () => void { return this.transport.onClose(listener); }

  get isClosed(): boolean {
    return this.transport.isClosed;
  }

  call<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<TResult> {
    if (this.transport.isClosed) {
      return Promise.reject(unavailable("JSON-RPC peer is closed."));
    }
    const id = this.nextId++;
    const key = String(id);
    return new Promise<TResult>((resolve, reject) => {
      const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
        this.pending.delete(key);
        reject(timeoutError(`JSON-RPC method timed out: ${method}`, { method }));
      }, timeoutMs);
      timer?.unref();

      this.pending.set(key, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        this.transport.send({
          ...(this.includeJsonRpcHeader ? { jsonrpc: "2.0" } : {}),
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.transport.isClosed) return;
    this.transport.send({
      ...(this.includeJsonRpcHeader ? { jsonrpc: "2.0" } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  onRequest(method: string, handler: RpcHandler): () => void {
    this.requestHandlers.set(method, handler);
    return () => {
      if (this.requestHandlers.get(method) === handler) {
        this.requestHandlers.delete(method);
      }
    };
  }

  onNotification(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): () => void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onAnyNotification(
    handler: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    this.anyNotificationHandlers.add(handler);
    return () => this.anyNotificationHandlers.delete(handler);
  }

  close(): void {
    this.transport.close();
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const msg = raw as Record<string, unknown>;

    const hasId = typeof msg.id === "string" || typeof msg.id === "number";
    const hasMethod = typeof msg.method === "string";

    // Response to an outbound request
    if (hasId && !hasMethod) {
      const key = String(msg.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);

      if (msg.error && typeof msg.error === "object") {
        pending.reject(fromJsonRpcError(msg.error as JsonRpcErrorObject));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (!hasMethod) return;

    const method = msg.method as string;
    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    // Notification — dispatch synchronously in wire order so subsequent requests observe prior updates.
    if (!hasId) {
      for (const handler of this.notificationHandlers.get(method) ?? []) {
        try { void Promise.resolve(handler(params)).catch(() => undefined); } catch {}
      }
      for (const handler of this.anyNotificationHandlers) {
        try { void Promise.resolve(handler(method, params)).catch(() => undefined); } catch {}
      }
      return;
    }

    // Inbound request
    const id = msg.id as JsonRpcId;
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.sendResponse(id, undefined, {
        code: JSON_RPC_ERRORS.METHOD_NOT_FOUND,
        message: `Method not found: ${method}`,
      });
      return;
    }
    try {
      const result = await handler(params);
      this.sendResponse(id, result ?? null);
    } catch (error) {
      this.sendResponse(id, undefined, toJsonRpcError(error));
    }
  }

  private sendResponse(
    id: JsonRpcId,
    result?: unknown,
    error?: JsonRpcErrorObject,
  ): void {
    if (this.transport.isClosed) return;
    try {
      if (error) {
        this.transport.send({ jsonrpc: "2.0", id, error });
      } else {
        this.transport.send({ jsonrpc: "2.0", id, result });
      }
    } catch {
      // ignore write failure on closing pipe
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
