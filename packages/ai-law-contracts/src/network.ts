import type { SandboxEgressMode } from "./sandbox.js";

export const PROXY_NODE_DIRECT = "direct" as const;
export const PROXY_NODE_SYSTEM = "system" as const;

export const STANDARD_PROXY_PROTOCOLS = ["http", "https", "socks5", "socks5h"] as const;
export const ENCRYPTED_PROXY_PROTOCOLS = ["vless", "vmess", "trojan", "ss"] as const;
export const PROXY_NODE_PROTOCOLS = [...STANDARD_PROXY_PROTOCOLS, ...ENCRYPTED_PROXY_PROTOCOLS] as const;
export type StandardProxyProtocol = typeof STANDARD_PROXY_PROTOCOLS[number];
export type EncryptedProxyProtocol = typeof ENCRYPTED_PROXY_PROTOCOLS[number];
export type ProxyNodeProtocol = typeof PROXY_NODE_PROTOCOLS[number];

export function isEncryptedProxyProtocol(protocol: string): protocol is EncryptedProxyProtocol {
  return (ENCRYPTED_PROXY_PROTOCOLS as readonly string[]).includes(protocol);
}

export type XrayTransportNetwork = "tcp" | "ws" | "grpc" | "xhttp";
export type XraySecurityMode = "none" | "tls" | "reality";

export interface ProxyNodeXrayOptions {
  flow?: string;
  encryption?: string;
  cipher?: string;
  alterId?: number;
  network?: XrayTransportNetwork;
  security?: XraySecurityMode;
  sni?: string;
  fingerprint?: string;
  alpn?: string[];
  allowInsecure?: boolean;
  realityPublicKey?: string;
  realityShortId?: string;
  realitySpiderX?: string;
  path?: string;
  hostHeader?: string;
  serviceName?: string;
  xhttpMode?: string;
}

export interface ProxyNode {
  id: string;
  name: string;
  protocol: ProxyNodeProtocol;
  host: string;
  port: number;
  hasAuth?: boolean;
  enabled?: boolean;
  xray?: ProxyNodeXrayOptions;
}

export interface ProxyNodeSecret {
  username?: string;
  password?: string;
  uuid?: string;
}

export interface EgressPreset {
  categoryId: string;
  label: string;
  domains: string[];
  defaultRoute?: typeof PROXY_NODE_DIRECT | typeof PROXY_NODE_SYSTEM;
}

export interface VendorRouteRule {
  id: string;
  kind: "provider" | "channel" | "custom";
  label: string;
  domains: string[];
  nodeId: string;
  enabled?: boolean;
}

export type MarketMirrorUrlErrorReason = "invalid_url" | "credentials" | "query_or_fragment" | "private_host";

export interface NetworkRoutingConfig {
  specVersion: "1";
  nodes: ProxyNode[];
  rules: VendorRouteRule[];
  defaultNodeId: string;
  harnessLockdown?: boolean;
  defaultEgressMode?: SandboxEgressMode;
  allowedDomains?: string[];
  blockedDomains?: string[];
  marketMirrorUrl?: string;
}

export type ProxyImportSkipReasonCode = "DOCUMENT_TOO_LARGE" | "INVALID_DOCUMENT" | "NODE_LIMIT_EXCEEDED" |
  "KERNEL_PROTOCOL_UNSUPPORTED" | "PROTOCOL_UNSUPPORTED" | "SHADOWSOCKS_PLUGIN_UNSUPPORTED" |
  "INVALID_NODE_OPTIONS" | "INVALID_ENDPOINT_OR_CREDENTIALS";

export interface ProxyImportSkipped {
  name: string;
  type: string;
  reason: string;
  reasonCode?: ProxyImportSkipReasonCode;
}

export interface ProxyImportPreviewItem {
  candidateId: string;
  node: ProxyNode;
  hasSecret: boolean;
  fourPart?: boolean;
}

export interface ProxyImportPreviewResult {
  importToken: string;
  nodes: ProxyImportPreviewItem[];
  skippedUnsupported: ProxyImportSkipped[];
}

export interface ProxyImportCommitParams {
  importToken: string;
  items: Array<{ candidateId: string; protocol?: "http" | "socks5"; name?: string }>;
}

export interface ProxyImportCommitResult {
  config: NetworkRoutingConfig;
  importedIds: string[];
}

export const XRAY_VERSION = "v26.11.9";
export type ProxyKernelState = "missing" | "installing" | "stopped" | "running" | "error";
export type ProxyKernelSource = "none" | "managed" | "custom" | "system";

export interface ProxyKernelStatus {
  kernel: "xray-core";
  license: "MPL-2.0";
  repositoryUrl: "https://github.com/XTLS/Xray-core";
  pinnedVersion: string;
  installed: boolean;
  state: ProxyKernelState;
  source: ProxyKernelSource;
  version: string | null;
  binaryPath: string | null;
  managedBinaryPath: string;
  customBinaryPath: string | null;
  activeNodeIds: string[];
  pid: number | null;
  lastError: string | null;
}

export type ProxyKernelInstallParams =
  | { mode?: "download" }
  | { mode: "local"; binaryPath: string };

export interface ProxyNodeProbeResult {
  ok: boolean;
  latencyMs?: number;
  statusCode?: number;
  error?: string;
}

export interface NetworkEgressEndpoint {
  url: string;
  mode: "proxy" | "direct";
  nodeId: string | null;
}
