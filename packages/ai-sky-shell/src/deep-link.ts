import { randomUUID } from "node:crypto";
import { invalidArgument, type MarketInstallIntent, type ShellFocusPayload } from "@hikoo-core/ai-law-contracts";

export const HIKOO_PROTOCOL_SCHEME = "hikoo";
export const MARKET_INSTALL_HOST = "install";

const PACKAGE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f-\x9f\u2028\u2029]/;
const ALLOWED_QUERY_KEYS = new Set(["id", "version", "commit"]);
const FLAG_WITH_VALUE = new Set(["--open", "--hikoo-home", "--hikoo-private-home"]);

export interface MarketInstallDeepLink {
  readonly id: string;
  readonly version: string;
  readonly commit: string;
}

export type MarketDeepLink = { tab: "market"; pin: MarketInstallDeepLink } | { tab: "installed"; itemId?: string };

export interface MarketInstallIntentPayload extends ShellFocusPayload, MarketInstallIntent {
  pageId: "market";
  tab: "market";
  itemId: string;
  intentId: string;
  intentVersion: string;
  intentCommit: string;
}

export function isHikooDeepLinkUri(raw: unknown): raw is string {
  return typeof raw === "string" && /^hikoo:/i.test(raw.trim());
}

/** Locate the first positional `hikoo:` URI in process argv, skipping flag values. */
export function findDeepLinkArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (FLAG_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (isHikooDeepLinkUri(arg)) return arg.trim();
  }
  return undefined;
}

function parseHikooUrl(rawUrl: string): URL {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed)) {
    throw invalidArgument("Invalid hikoo:// URL.", { field: "url" });
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalidArgument("Malformed hikoo:// URL.", { field: "url" });
  }
  if (url.protocol !== `${HIKOO_PROTOCOL_SCHEME}:`) {
    throw invalidArgument(`Unsupported deep-link protocol "${url.protocol}".`, { field: "protocol" });
  }
  if (url.username || url.password) {
    throw invalidArgument("Deep-link URL must not include credentials.", { field: "url" });
  }
  if (url.hash) {
    throw invalidArgument("Deep-link URL must not contain a fragment.", { field: "hash" });
  }
  return url;
}

/** Strictly parse and validate a pinned install link. */
export function parseMarketInstallUri(rawUrl: string): MarketInstallDeepLink {
  return parseMarketInstallUrl(parseHikooUrl(rawUrl));
}

function parseMarketInstallUrl(url: URL): MarketInstallDeepLink {
  if (url.hostname.toLowerCase() !== MARKET_INSTALL_HOST || url.port) {
    throw invalidArgument(`Unsupported deep-link host "${url.hostname || "(empty)"}". Expected "install".`, {
      field: "host",
    });
  }
  if (url.pathname && url.pathname !== "/") {
    throw invalidArgument(`Unexpected deep-link path "${url.pathname}".`, { field: "path" });
  }
  for (const key of new Set(url.searchParams.keys())) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw invalidArgument(`Unexpected query parameter "${key}" in hikoo://install URL.`, { field: key });
    }
    if (url.searchParams.getAll(key).length !== 1) {
      throw invalidArgument(`Duplicate query parameter "${key}" in hikoo://install URL.`, { field: key });
    }
  }

  const readRequired = (field: "id" | "version" | "commit"): string => {
    if (!url.searchParams.has(field)) {
      throw invalidArgument(`Missing required "${field}" parameter in hikoo://install URL.`, { field });
    }
    const value = url.searchParams.get(field) ?? "";
    if (!value || CONTROL_OR_SPACE_RE.test(value)) {
      throw invalidArgument(`Invalid "${field}" parameter in hikoo://install URL.`, { field });
    }
    return value;
  };

  const id = readRequired("id");
  if (id.length > 128 || !PACKAGE_ID_RE.test(id)) {
    throw invalidArgument(`Invalid package "id" parameter "${id}".`, { field: "id" });
  }

  const version = readRequired("version");
  if (version.length > 64 || !SEMVER_RE.test(version)) {
    throw invalidArgument(`Invalid package "version" parameter "${version}".`, { field: "version" });
  }

  const commit = readRequired("commit");
  if (!COMMIT_SHA_RE.test(commit)) {
    throw invalidArgument(`Invalid package "commit" parameter "${commit}". Expected 40-char hex SHA.`, {
      field: "commit",
    });
  }

  return {
    id,
    version,
    commit: commit.toLowerCase(),
  };
}

export function parseMarketDeepLink(rawUrl: string): MarketDeepLink {
  const url = parseHikooUrl(rawUrl);
  const host = url.hostname.toLowerCase();
  if (host === MARKET_INSTALL_HOST) return { tab: "market", pin: parseMarketInstallUrl(url) };
  if ((host !== "plugins" && host !== "market") || url.port || url.pathname !== "/installed") {
    throw invalidArgument("Unsupported Hikoo deep-link route.");
  }
  const ids = url.searchParams.getAll("id");
  if (url.searchParams.size !== ids.length || ids.length > 1) {
    throw invalidArgument("Expected at most one id parameter in the installed link.", { field: "id" });
  }
  const itemId = ids[0];
  if (itemId !== undefined && (!itemId || itemId.length > 128 || CONTROL_OR_SPACE_RE.test(itemId))) {
    throw invalidArgument("Invalid installed item ID.", { field: "id" });
  }
  return { tab: "installed", ...(itemId && { itemId }) };
}

export function createDeepLinkIntentId(seq: number): string {
  return `dl-${seq}-${randomUUID()}`;
}

export function buildMarketInstallNavigatePayload(
  link: MarketInstallDeepLink,
  intentId: string,
): MarketInstallIntentPayload {
  return {
    pageId: "market",
    tab: "market",
    itemId: link.id,
    intentId,
    intentVersion: link.version,
    intentCommit: link.commit,
  };
}
