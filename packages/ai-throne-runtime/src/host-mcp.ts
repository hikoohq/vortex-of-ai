import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";
import { hikooEnv } from "@hikoo-core/ai-tide-core";
import { ThroneClient } from "./client.js";

const client = await ThroneClient.connect({ role: "member", autoSpawn: false });
const owner = client.member!.ownerPluginId, name = hikooEnv.hostMcpName;
if (!name) throw new Error("HIKOO_HOST_MCP_NAME is required.");
const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () =>
  client.call(owner, "hostMcp.tools", { name }) as Promise<ListToolsResult>);
server.setRequestHandler(CallToolRequestSchema, (request) =>
  client.call(owner, "hostMcp.call", { name, tool: request.params.name, arguments: request.params.arguments ?? {} }) as Promise<CallToolResult>);
const stop = () => { client.close(); void server.close(); };
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
await server.connect(new StdioServerTransport());
server.onclose = () => client.close();
