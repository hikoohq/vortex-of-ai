const privateSendMethods = new Set(["secretary.chat.send", "members.directSend", "relay.send"]);
const sessionOpenMethods = new Set([
  "sessions.open", "sessions.openMember", "sessions.resume", "members.start", "members.restart", "relay.start", "secretary.session.start",
]);
const sessionOpenTools = new Set(["start_member", "restart_member", "add_member", "configure_member", "fallback_member"]);
const qoderWizardTargets = new Set(["qoder-cli", "qoder-cn-cli"]);
const KERNEL_DOWNLOAD_RPC_TIMEOUT_MS = 360_000;
const REMOTE_TRANSFER_TIMEOUT_MS = 3_615_000;
const remoteTransferMethods = new Set([
  "remote.env.prepare", "remote.env.applyBaseline", "remote.env.bundle.finish", "remote.env.bundle.collect", "remote.env.asset.finish",
  "remote.env.output.manifest", "remote.env.job.submit", "remote.env.job.collect", "remote.env.job.bundle.collect", "remote.env.job.ack",
  "remote.workspace.prepareLocal", "remote.workspace.applyBaseline", "remote.workspace.bundle.finish",
  "remote.workspace.bundle.snapshot", "remote.workspace.bundle.collect", "remote.workspace.sync", "remote.workspace.collect",
  "remote.workspace.snapshot", "remote.asset.sync", "remote.asset.manifest", "remote.asset.finish", "remote.asset.output.manifest",
]);

/** Covers two ACP launch attempts and their cleanup and backoff. */
export const SESSION_OPEN_RPC_TIMEOUT_MS = 240_000;
/** Covers the worktree plugin's ten-minute Git deadline and its rollback. */
export const WORKTREE_CREATE_RPC_TIMEOUT_MS = 660_000;

/** Bounded RPC timeout for Qoder interactive login (10 min) + probe/navigation/cleanup. */
export const QODER_WIZARD_PROBE_TIMEOUT_MS = 720_000;
/** Bounded RPC timeout for full Qoder runWizard (Phase 1 login+probe + Phase 2 commit+readback). */
export const QODER_WIZARD_CLIENT_TIMEOUT_MS = 780_000;

export function holdRemotePreparation(heartbeat: () => Promise<unknown>) {
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    void heartbeat().catch(() => {}).finally(() => { pending = false; });
  }, 30_000).unref();
  return () => clearInterval(timer);
}

export function isTurnRpc(method: unknown, params?: unknown): boolean {
  if (method === "secretary.session.rotate" || method === "harness.send" || method === "harness.command" ||
      method === "adapter.session.send" || method === "adapter.session.command") return true;
  if (typeof params !== "object" || params === null) return false;
  const input = params as Record<string, unknown>;
  if (method === "remote.hostMcp.invoke")
    return input.action === "mcp" && input.method === "hostMcp.call" && (input.params as { tool?: unknown } | undefined)?.tool === "run_remote_command";
  if (method === "hostMcp.call") return input.tool === "ask_user" || input.tool === "run_remote_command";
  if (method === "sessions.open" || method === "sessions.openMember") return input.handoff !== undefined;
  return typeof method === "string" && privateSendMethods.has(method) && input.commandMode !== "text" &&
    typeof input.text === "string" && /^\/[^\s/]+(?=\s|$)/.test(input.text.trimStart());
}

export function sessionOpenRpcTimeoutMs(method: unknown, params?: unknown): number | undefined {
  if (method === "worktrees.create") return WORKTREE_CREATE_RPC_TIMEOUT_MS;
  if (method === "cliGroups.createPaneWorktree") return WORKTREE_CREATE_RPC_TIMEOUT_MS + 60_000;
  if (typeof method === "string" && sessionOpenMethods.has(method)) return SESSION_OPEN_RPC_TIMEOUT_MS;
  if (method !== "hostMcp.call" || typeof params !== "object" || params === null) return;
  const { tool, arguments: args } = params as Record<string, unknown>;
  if (typeof tool === "string" && sessionOpenTools.has(tool)) return SESSION_OPEN_RPC_TIMEOUT_MS;
  if (typeof args === "object" && args !== null) {
    const { action } = args as Record<string, unknown>;
    if (tool === "manage_worktree" && action === "create") return WORKTREE_CREATE_RPC_TIMEOUT_MS;
    if (tool === "manage_group_member" && typeof action === "string" && action !== "stop") return SESSION_OPEN_RPC_TIMEOUT_MS;
  }
}

export function gatewayWizardTimeoutMs(method: unknown, params?: unknown): number | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const input = params as Record<string, unknown>;
  if (typeof input.targetId !== "string" || !qoderWizardTargets.has(input.targetId)) return undefined;
  if (method === "gateways.externalConfig.runWizard") return QODER_WIZARD_CLIENT_TIMEOUT_MS;
  if (method === "harnesses.configureGateway" && input.phase !== "commit") return QODER_WIZARD_PROBE_TIMEOUT_MS;
  return undefined;
}

export function hostCallTimeoutMs(method: unknown, params: unknown): number {
  if (method === "remote.env.run")
    return typeof (params as { command?: unknown } | undefined)?.command === "string" ? REMOTE_TRANSFER_TIMEOUT_MS + 900_000 : 915_000;
  if (method === "remote.hostMcp.invoke" && isTurnRpc(method, params)) return REMOTE_TRANSFER_TIMEOUT_MS + 900_000;
  if (typeof method === "string" && remoteTransferMethods.has(method)) return REMOTE_TRANSFER_TIMEOUT_MS;
  if (method === "remote.member.call" && typeof params === "object" && params !== null) {
    const inner = params as Record<string, unknown>;
    method = inner.method;
    params = inner.params;
  }
  if (method === "gateway.network.kernel.install" || method === "network.kernel.install") {
    const mode = (params as { mode?: unknown } | undefined)?.mode;
    if (mode === undefined || mode === "download") return KERNEL_DOWNLOAD_RPC_TIMEOUT_MS;
  }
  if (method === "externalMcp.call") return 330_000; // Covers the external MCP tool's 300s wait.
  return isTurnRpc(method, params) ? 0 : sessionOpenRpcTimeoutMs(method, params) ?? gatewayWizardTimeoutMs(method, params) ?? 120_000;
}
