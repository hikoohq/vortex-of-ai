import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type ListToolsResult,
} from "@modelcontextprotocol/sdk/types.js";
import { isValidHikooId, isVortexError } from "@hikoo-core/ai-law-contracts";
import { ThroneClient } from "./client.js";

const plugin = "hikoo.as-ai-has-written";
const { values: { secretary: secretaryId } } = parseArgs({ options: { secretary: { type: "string" } } });
if (secretaryId !== undefined && !isValidHikooId(secretaryId)) {
  throw new Error("--secretary 需要有效的 Hikoo 秘书 ID。");
}
const server = new Server({ name: "hikoo-external-mcp", version: "1.0.0" }, {
  capabilities: { tools: {} },
  instructions: [
    "你是 Hikoo 中登记的外部秘书。使用 --secretary <id> 绑定指定秘书，通过通用入口接入时由用户在「秘书」页确认。",
    "每轮处理 Hikoo 事务前先调用 read_inbox 领取消息。需要等回音时调用 wait_inbox 挂起等待，避免轮询。",
    "完成秘书长交办后按交办的回执额度调用 reply_to_chief。",
  ].join("\n"),
});
let connection: Promise<ThroneClient> | undefined;

function binding() {
  const clientInfo = server.getClientVersion();
  return { ...(secretaryId && { secretaryId }), ...(clientInfo && { clientInfo }) };
}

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

function readableError(error: unknown, code: string | undefined, daemonUnavailable: boolean): McpError {
  let message = error instanceof Error ? error.message : "Hikoo 外部客户端 MCP 调用失败。";
  if (daemonUnavailable) {
    message = "Hikoo 后台服务未运行。请先打开 Hikoo，确认「秘书」页中的外部秘书已启用后重试。";
  } else if (isVortexError(error) && error.details?.unavailablePluginId === plugin) {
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
    const daemonUnavailable = code === "DAEMON_STOPPED" || (!client && (code === "ENOENT" || code === "ECONNREFUSED"));
    if (connection === pending && client && (client.isClosed || daemonUnavailable)) {
      connection = undefined;
      client.close();
    }
    throw readableError(error, code, daemonUnavailable);
  }
}

server.oninitialized = () => {
  void forward("externalMcp.connect", binding(), AbortSignal.timeout(5_000)).catch(() => {});
};
server.setRequestHandler(ListToolsRequestSchema, (_, { signal }) =>
  forward<ListToolsResult>("externalMcp.tools", binding(), signal));
server.setRequestHandler(CallToolRequestSchema, (request, { signal }) =>
  forward<CallToolResult>("externalMcp.call", {
    ...binding(), tool: request.params.name, arguments: request.params.arguments ?? {}, requestId: randomUUID(),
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
