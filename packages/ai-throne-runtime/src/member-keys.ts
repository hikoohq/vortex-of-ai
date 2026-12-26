import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { forbidden, HOST_MCP_BY_SCOPE, isVortexError, unavailable, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { checkId } from "@hikoo-core/ai-scroll-spec";
import { workspaceMember } from "./session-records.js";

export type MemberBinding = NonNullable<RpcCallContext["member"]> & { remoteBridge?: true };
interface Entry { binding: MemberBinding; token: string; file: string; root?: string }
/** One random token per host-MCP session record, handed to its bridge in a private file. */
export class MemberKeys {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly home: string, private readonly privateRoot: string) {}
  async issue(binding: MemberBinding, root?: string) {
    checkId(binding.recordId);
    if (this.entries.has(binding.recordId)) throw forbidden("Member record already has a key.");
    const scope = binding.scope ?? "member";
    if (scope === "member" && !root) throw forbidden("Member root is required.");
    const hostMcpName = HOST_MCP_BY_SCOPE[scope];
    if (binding.hostMcpName !== undefined && binding.hostMcpName !== hostMcpName)
      throw forbidden("Host MCP does not match the session scope.");
    const normalized: MemberBinding = { ...binding, scope, hostMcpName,
      ...(scope === "member" && binding.ownerPluginId === "vortex.core" && { remoteBridge: true }) };
    const directory = join(this.privateRoot, "members"), file = join(directory, binding.recordId + ".key");
    const token = randomBytes(32).toString("hex");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await rm(file, { force: true });
    await writeFile(file, JSON.stringify({ ...normalized, token }) + "\n", { mode: 0o600, flag: "wx" });
    this.entries.set(binding.recordId, { binding: normalized, token, file, root });
    return { file };
  }
  async require(recordId: string, token?: string): Promise<MemberBinding> {
    const entry = this.entries.get(recordId);
    if (!entry || (token !== undefined && token !== entry.token)) throw forbidden("Invalid member session key.");
    if ((entry.binding.scope ?? "member") === "member") {
      let root = "";
      try { root = (await workspaceMember(this.home, entry.binding.workspaceId, entry.binding.memberId)).root; }
      catch (error) {
        // Only a definite answer ends the authority; a group file caught mid-edit just fails this call.
        if (!isVortexError(error) || error.code !== "NOT_FOUND") throw unavailable("The project group could not be read. Try again.");
      }
      if (root !== entry.root) {
        await this.revoke(recordId);
        throw forbidden("Member session authority was revoked.");
      }
    }
    if (this.entries.get(recordId) !== entry) throw forbidden("Member session authority was revoked.");
    return { ...entry.binding };
  }
  async revoke(recordId: string) {
    const entry = this.entries.get(recordId);
    if (!entry) return;
    this.entries.delete(recordId);
    await rm(entry.file, { force: true });
  }
  async authorize(recordId: string, token: string | undefined, method: string, params: Record<string, unknown>): Promise<RpcCallContext> {
    const member = await this.require(recordId, token);
    if (method !== "plugins.call" || params.id !== member.ownerPluginId || typeof params.method !== "string" || !params.method.startsWith("hostMcp."))
      throw forbidden("Member connections may only call their owner's host MCP methods.");
    const expectedHostMcp = HOST_MCP_BY_SCOPE[member.scope ?? "member"];
    const callParams = params.params;
    if (!callParams || typeof callParams !== "object" || Array.isArray(callParams) || (callParams as Record<string, unknown>).name !== expectedHostMcp)
      throw forbidden("Session connection is not authorized for this host MCP.");
    return { callerId: "member:" + recordId, callerKind: "member", member };
  }
  async close() { await Promise.all([...this.entries.keys()].map((id) => this.revoke(id))); }
  async revokeWorkspace(workspaceId: string) {
    await Promise.all([...this.entries].filter(([, entry]) => entry.binding.workspaceId === workspaceId).map(([id]) => this.revoke(id)));
  }
}
