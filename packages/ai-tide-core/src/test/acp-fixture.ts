import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connectAcpStdio, type ConnectAcpOptions } from "../acp.js";

export const agent = { label: "MockACP", targetId: "mock-acp" };
export async function temporary(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "hikoo-acp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

export async function fakeAgent(t: TestContext) {
  const cwd = await temporary(t), script = join(cwd, "agent.mjs");
  await writeFile(script, `
import { JsonRpcPeer, LineTransport } from ${JSON.stringify(new URL("../index.js", import.meta.url).href)};
import { internalError, invalidArgument, notSupported } from ${JSON.stringify(import.meta.resolve("@hikoo-core/ai-law-contracts"))};
import { writeFileSync } from "node:fs";
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const on = (method, handler) => peer.onRequest("session/" + method, handler);
const scenario = process.argv[2], useModes = scenario.startsWith("modes"), calls = [];
const promptScenario = scenario.startsWith("prompt-");
const commandScenario = scenario === "commands" || scenario.endsWith("-commands");
const option = (id, currentValue, values) => ({ id, currentValue, options: values.map(value => ({ value })) });
const model = (value) => ({ configOptions: [option("model", value, ["vendor/model-a", "vendor/model-b"])] });
const mode = (value) => ({ configOptions: [{ ...option("approval_profile", value, ["default", "plan"]), category: "mode" }] });
const update = (sessionId, role, text) => peer.notify("session/update", { sessionId, update: { sessionUpdate: role + "_chunk", content: { type: "text", text } } });
const sessionCapabilities = { close: {}, list: {}, additionalDirectories: {}, ...(!promptScenario && { systemPrompt: {} }) };
peer.onRequest("initialize", () => ({
  protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities,
    ...(scenario.startsWith("prompt-append") && { _meta: { antigravity: { systemPrompt: { append: true } } } }) },
  ...(scenario === "auth" && { authMethods: [{ id: "login", name: "Sign in" }] }),
}));
if (scenario === "initialize-timeout") peer.onRequest("initialize", () => new Promise(() => {}));
let opened, cancel, turns = 0;
on("new", (params) => {
  if (scenario === "auth") throw internalError("Authentication required");
  if (scenario === "new-timeout") {
    writeFileSync("agent.pid", String(process.pid));
    process.stderr.write("waiting for fixture MCP");
    return new Promise(() => {});
  }
  opened = params;
  if (commandScenario) {
    for (const [sessionId, name] of [["other", "unrelated"], ["native", "/compact"]])
      peer.notify("session/update", { sessionId, update: { sessionUpdate: "available_commands_update", _meta: { huge: "x".repeat(100_000) },
        availableCommands: [{ name, description: "Reduce context", input: { hint: "[focus]" }, _meta: { hidden: true } }] } });
  }
  return { sessionId: "native", ...model("vendor/model-a") };
});
on("load", (params) => {
  if (scenario === "resume-fallback" || scenario === "resume-timeout") throw notSupported("Fixture loads by resuming");
  if (scenario === "moved-history" && params.cwd.endsWith("missing-workspace"))
    throw invalidArgument("Fixture workspace moved");
  const { sessionId } = params;
  opened = params;
  for (const [role, text] of [["user", "Q1"], ["agent", "A1"], ["user", "Q2"], ["agent", "A2"]])
    update(sessionId, role + "_message", text);
  if (commandScenario) return { availableCommands: [{ name: "compact" }] };
  return useModes ? { modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "yolo" }] } } : mode("default");
});
on("resume", () => scenario === "resume-timeout" ? new Promise(() => {}) : { sessionId: "native" });
for (const method of ["set_config_option", "set_mode"]) on(method, (params) => {
  calls.push({ method: "session/" + method, params });
  if (scenario.endsWith("error")) throw internalError("mode rejected");
  const value = scenario.endsWith("stale") ? "default" : params.value ?? params.modeId;
  if (useModes) return { currentModeId: value };
  return params.configId === "model" ? model(value) : mode(value);
});
on("prompt", async ({ sessionId, prompt }) => {
  if (scenario === "commands")
    peer.notify("session/update", { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } });
  if ((scenario === "prompt-rejected" || scenario === "prompt-error-after-output") && turns++ === 0) {
    if (scenario === "prompt-error-after-output") update(sessionId, "agent_message", "Partial reply");
    throw invalidArgument("Fixture prompt failed");
  }
  if (prompt[0].text === "wait") return new Promise(resolve => { cancel = resolve; });
  let answer = scenario === "history" ? "A" + ++turns : JSON.stringify(calls);
  if (promptScenario) answer = JSON.stringify({ opened, sent: prompt[0].text });
  if (scenario === "permissions") {
    const request = (kinds) => peer.call("session/request_permission", {
      sessionId, options: kinds.map(kind => ({ optionId: kind, kind })),
    });
    const always = ["reject_always", "allow_always"];
    answer = JSON.stringify({ opened, decisions: [await request([...always, "reject_once", "allow_once"]), await request(always)] });
  }
  update(sessionId, "agent_message", answer);
  return { stopReason: "end_turn" };
});
peer.onNotification("session/cancel", ({ sessionId }) => { if (sessionId === "native") cancel({ stopReason: "cancelled" }); });
on("list", ({ cursor, cwd }) => ({ sessions: (cursor ? ["s-3"] : ["s-1", "s-2"]).map(sessionId => ({ sessionId, cwd })),
  nextCursor: cursor ? undefined : "page-2" }));
on("close", () => ({}));
`);
  const plan = (scenario: string, workdir = cwd) => ({ command: process.execPath, cwd: workdir, args: [script, scenario], env: {} });
  const connect = async (scenario: string, workdir?: string, options?: Omit<ConnectAcpOptions, "label">) => {
    const conn = await connectAcpStdio(plan(scenario, workdir), { ...agent, timeoutMs: 5_000, ...options });
    t.after(() => conn.stop());
    return conn;
  };
  return { cwd, plan, connect, resume: { ...agent, cwd, resume: true, nativeSessionId: "native" } };
}
