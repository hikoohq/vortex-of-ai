const privateSendMethods = new Set(["secretary.chat.send", "members.directSend", "relay.send"]);
const qoderWizardTargets = new Set(["qoder-cli", "qoder-cn-cli"]);

/** Bounded RPC timeout for Qoder interactive login (10 min) + probe/navigation/cleanup. */
export const QODER_WIZARD_PROBE_TIMEOUT_MS = 720_000;
/** Bounded RPC timeout for full Qoder runWizard (Phase 1 login+probe + Phase 2 commit+readback). */
export const QODER_WIZARD_CLIENT_TIMEOUT_MS = 780_000;

export function isTurnRpc(method: unknown, params?: unknown): boolean {
  if (method === "secretary.session.rotate" || method === "harness.send" || method === "harness.command" ||
      method === "adapter.session.send" || method === "adapter.session.command") return true;
  if (typeof params !== "object" || params === null) return false;
  const input = params as Record<string, unknown>;
  if (method === "hostMcp.call") return input.tool === "ask_user";
  if (method === "sessions.open" || method === "sessions.openMember") return input.handoff !== undefined;
  return typeof method === "string" && privateSendMethods.has(method) && input.commandMode !== "text" &&
    typeof input.text === "string" && /^\/[^\s/]+(?=\s|$)/.test(input.text.trimStart());
}

export function gatewayWizardTimeoutMs(method: unknown, params?: unknown): number | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const input = params as Record<string, unknown>;
  if (typeof input.targetId !== "string" || !qoderWizardTargets.has(input.targetId)) return undefined;
  if (method === "gateways.externalConfig.runWizard") return QODER_WIZARD_CLIENT_TIMEOUT_MS;
  if (method === "harnesses.configureGateway" && input.phase !== "commit") return QODER_WIZARD_PROBE_TIMEOUT_MS;
  return undefined;
}
