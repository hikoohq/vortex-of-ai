import { randomUUID } from "node:crypto";
import {
  DETAIL_CODES, failedPrecondition, invalidArgument, type NetworkRoutingConfig, type ProxyImportCommitResult,
  type ProxyImportPreviewResult, type ProxyNode, type ProxyNodeSecret,
} from "@hikoo-core/ai-law-contracts";
import { validateNetworkRoutingConfig, writeNetworkRoutingConfig } from "@hikoo-core/ai-scroll-spec";
import { allocateProxyImportId, parseProxyImport, type ProxyImportItem } from "@hikoo-core/ai-tide-core/net";
import type { SecretVault } from "./vault.js";

const expiryMs = 10 * 60_000;
const maximum = 8;

type Preview = {
  expires: number;
  timer: ReturnType<typeof setTimeout>;
  items: Map<string, ProxyImportItem>;
};

export class NetworkImports {
  private readonly previews = new Map<string, Preview>();

  private remove(token: string) {
    clearTimeout(this.previews.get(token)?.timer);
    this.previews.delete(token);
  }

  dispose() {
    for (const token of this.previews.keys()) this.remove(token);
  }

  preview(params: Record<string, unknown>): ProxyImportPreviewResult {
    if (typeof params.raw !== "string") throw invalidArgument("Expected proxy import text.");
    const protocol = params.defaultFourPartProtocol;
    if (protocol !== undefined && protocol !== "http" && protocol !== "socks5")
      throw invalidArgument("Expected HTTP or SOCKS5 as the four-part proxy protocol.");
    const parsed = parseProxyImport(params.raw, { defaultFourPartProtocol: protocol });
    const token = randomUUID();
    const oldest = this.previews.keys().next().value;
    if (this.previews.size >= maximum && oldest) this.remove(oldest);
    this.previews.set(token, {
      expires: Date.now() + expiryMs,
      timer: setTimeout(() => this.remove(token), expiryMs).unref(),
      items: new Map(parsed.nodes.map(item => [item.node.id, item])),
    });
    return {
      importToken: token,
      nodes: parsed.nodes.map(({ node, auth, secret, fourPart }) => ({
        candidateId: node.id, node, hasSecret: Boolean(auth || secret), ...(fourPart ? { fourPart } : {}),
      })),
      skippedUnsupported: parsed.skippedUnsupported,
    };
  }

  async commit(params: Record<string, unknown>, config: NetworkRoutingConfig,
    vault: SecretVault, home: string): Promise<ProxyImportCommitResult> {
    const token = typeof params.importToken === "string" ? params.importToken : "";
    const preview = this.previews.get(token);
    if (!preview || preview.expires <= Date.now()) {
      this.remove(token);
      throw failedPrecondition("The proxy import preview expired.", { code: DETAIL_CODES.PROXY_IMPORT_TOKEN_EXPIRED });
    }
    if (!Array.isArray(params.items) || !params.items.length || params.items.length > preview.items.size)
      throw invalidArgument("Select proxy candidates to import.");
    const ids = new Set(config.nodes.map(node => node.id));
    const selected = new Set<string>();
    const credentials = new Map<string, ProxyNodeSecret>();
    const nodes: ProxyNode[] = [];
    for (const row of params.items) {
      if (!row || typeof row !== "object" || typeof row.candidateId !== "string" || selected.has(row.candidateId))
        throw invalidArgument("Expected unique proxy candidates.");
      const item = preview.items.get(row.candidateId);
      if (!item) throw invalidArgument("Proxy candidate is absent from the import preview.");
      selected.add(row.candidateId);
      const requested = row.protocol ?? item.node.protocol;
      if (row.protocol !== undefined && (!item.fourPart || (row.protocol !== "http" && row.protocol !== "socks5")))
        throw invalidArgument("Only four-part proxies allow a protocol override.");
      // Four-part SOCKS5 always uses remote DNS (`socks5h`), matching `parseProxyImport`.
      const protocol = item.fourPart && requested === "socks5" ? "socks5h" : requested;
      const name = row.name === undefined ? item.node.name : row.name;
      if (typeof name !== "string" || !name.trim() || name.length > 120 || /[\x00-\x1f\x7f]/.test(name))
        throw invalidArgument("Invalid proxy node name.");
      const node = { ...item.node, protocol, name: name.trim() };
      const id = allocateProxyImportId(node, ids);
      nodes.push({ ...node, id });
      const secret = item.secret ?? item.auth;
      if (secret) credentials.set(id, secret);
    }
    const next = validateNetworkRoutingConfig({ ...config, nodes: [...config.nodes, ...nodes] });
    const saved = await vault.commitProxyNodeSecrets(credentials, () => writeNetworkRoutingConfig(home, next));
    this.remove(token);
    return { config: saved, importedIds: nodes.map(node => node.id) };
  }
}
