import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { isVortexError } from "@hikoo-core/ai-law-contracts";
import { ThroneClient } from "./client.js";

const plugin = "hikoo.as-ai-has-written";
const server = new Server({ name: "hikoo-external-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
let connection: Promise<ThroneClient> | undefined;

function getClient(): Promise<ThroneClient> {
  return connection ??= ThroneClient.connect({
    role: "cli", clientId: "cli/external-mcp", autoSpawn: false, connectTimeoutMs: 3_000,
  }).then(client => {
    client.onEvent(topic => {
      if (topic !== "daemon.quitting") return;
      connection = undefined;
      client.close();
    });
    return client;
  }, error => {
    connection = undefined;
    throw error;
  });
}

function rpcErrorCode(error: unknown) {
  return isVortexError(error) ? error.details?.code ?? error.code : (error as NodeJS.ErrnoException | undefined)?.code;
}

function daemonUnavailable(code: string | undefined): boolean {
  return code === "DAEMON_STOPPED" || code === "ENOENT" || code === "ECONNREFUSED";
}

function readableError(error: unknown, code: string | undefined): McpError {
  let message = error instanceof Error ? error.message : "Hikoo 外部客户端 MCP 调用失败。";
  if (daemonUnavailable(code)) {
    message = "Hikoo 后台服务未运行。请先打开 Hikoo，并在「设置 → 常规与对话 → 外部客户端接入（MCP）」中开启后重试。";
  } else if (code === "NOT_FOUND" || code === "UNAVAILABLE" || code === "NOT_SUPPORTED") {
    message = "Hikoo「如AI所书」工作台未就绪，请打开 Hikoo 主界面确认插件正常加载后重试。";
  }
  return new McpError(ErrorCode.InternalError, message, isVortexError(error) ? { vortexCode: error.code, code } : undefined);
}

async function forward<T>(method: string, params: Record<string, unknown> & { requestId?: string }, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const pending = getClient();
  let client: ThroneClient | undefined;
  try {
    client = await pending;
    signal.throwIfAborted();
    const connected = client;
    const cancel = () => {
      void connected.call(plugin, "externalMcp.cancel", { requestId: params.requestId }).catch(() => {});
    };
    if (params.requestId) signal.addEventListener("abort", cancel, { once: true });
    try {
      return await client.call(plugin, method, params) as T;
    } finally {
      if (params.requestId) signal.removeEventListener("abort", cancel);
    }
  } catch (error) {
    const code = rpcErrorCode(error);
    if (connection === pending && client && (client.isClosed || daemonUnavailable(code))) {
      connection = undefined;
      client.close();
    }
    throw readableError(error, code);
  }
}

server.setRequestHandler(ListToolsRequestSchema, (_, { signal }) =>
  forward<ListToolsResult>("externalMcp.tools", {}, signal));
server.setRequestHandler(CallToolRequestSchema, (request, { signal }) =>
  forward<CallToolResult>("externalMcp.call", {
    tool: request.params.name, arguments: request.params.arguments ?? {}, requestId: randomUUID(),
  }, signal));

const stop = () => { void server.close(); };
server.onclose = () => {
  const pending = connection;
  connection = undefined;
  void pending?.then(client => client.close(), () => {});
};
process.stdin.once("end", stop);
process.stdin.once("close", stop);
process.stdout.once("error", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
await server.connect(new StdioServerTransport());
