import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { buildIsolatedEnv } from "@hikoo-core/ai-tide-core";
import type { HarnessMcpServer } from "@hikoo-core/ai-law-contracts";

export async function checkMcp(server: HarnessMcpServer, sensitive: string[]) {
  const client = new Client({ name: "hikoo", version: "1" });
  const safe = (text: string) =>
    sensitive
      .filter(Boolean)
      .reduce((s, value) => s.replaceAll(value, "••••"), text)
      .slice(0, 400);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const stop = () => {
    void client.close().catch(() => {});
  };
  controller.signal.addEventListener("abort", stop);
  const fetchLocal: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([controller.signal, ...(init?.signal ? [init.signal] : [])]),
    });
  const transport =
    server.transport === "stdio"
      ? new StdioClientTransport({
          command: server.command,
          args: server.args,
          cwd: server.cwd,
          env: buildIsolatedEnv(process.env, server.env as Record<string, string>),
          stderr: "ignore",
        })
      : server.transport === "http"
        ? new StreamableHTTPClientTransport(new URL(server.url), {
            fetch: fetchLocal,
            requestInit: { headers: server.headers as Record<string, string> },
          })
        : new SSEClientTransport(new URL(server.url), {
            fetch: fetchLocal,
            requestInit: { headers: server.headers as Record<string, string> },
            eventSourceInit: {
              fetch: (input, init) =>
                fetchLocal(input, {
                  ...init,
                  headers: {
                    ...Object.fromEntries(new Headers(init?.headers)),
                    ...(server.headers as Record<string, string>),
                  },
                }),
            },
          });
  try {
    await client.connect(transport, { timeout: 10_000, signal: controller.signal });
    const supported = !!client.getServerCapabilities()?.tools;
    const tools = supported
      ? (await client.listTools({}, { timeout: 10_000, signal: controller.signal })).tools
          .slice(0, 200)
          .map((t) => ({ name: safe(t.name), description: safe(t.description ?? "") }))
      : [];
    return { status: "ok", checkedAt: new Date().toISOString(), toolsSupported: supported, tools };
  } catch {
    return {
      status: "failed",
      checkedAt: new Date().toISOString(),
      tools: [],
      diagnostic: "The confirmed MCP target did not complete its handshake.",
    };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", stop);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
