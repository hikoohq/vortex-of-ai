import { createHash } from "node:crypto";
import { DETAIL_CODES, failedPrecondition, invalidArgument, isValidHikooId } from "@hikoo-core/ai-law-contracts";

export type Kind = "skill" | "mcp" | "combination" | "harness" | "identity" | "workspace" | "gateway";
export const directories: Record<Kind, string> = {
  skill: "skills", mcp: "mcp", combination: "combinations", harness: "harnesses",
  identity: "identities", workspace: "workspaces", gateway: "gateways",
};
export type Document = Record<string, unknown>;
export interface Entry<K extends Kind> {
  kind: K; id: string; name: string; description?: string; categories?: string[]; tags: string[]; document: Document;
}

export function checkId(value: unknown): string {
  if (!isValidHikooId(value)) throw invalidArgument("Invalid resource ID: " + String(value));
  return value;
}

export function object(value: unknown, field: string): Document {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidArgument(field + " must be an object");
  return value as Document;
}

export function string(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalidArgument(field + " must be a non-empty string");
  return value;
}

export function shortLine(value: unknown, field: string, maxLength: number): string {
  const raw = string(value, field), text = raw.trim();
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(raw) || text.length > maxLength)
    throw invalidArgument(field + " must be a single line of at most " + maxLength + " characters");
  return text;
}

export const FORBIDDEN_SECRET_FIELDS: ReadonlySet<string> = new Set([
  "apikey", "api_key", "api-key", "secret", "secretkey", "secret_key",
  "token", "password", "accesstoken", "access_token", "bearertoken", "bearer_token",
  "authtoken", "auth_token", "privatekey", "private_key", "credentials",
  "proxypassword", "proxy_password", "proxy-password", "proxyauth", "proxy_auth", "proxy-auth",
  "refreshtoken", "refresh_token", "refresh-token", "oauthtoken", "oauth_token", "oauth-token",
]);

export function rejectSecretFields(value: unknown, label: string, options?: { skipKeys?: ReadonlySet<string> }): void {
  if (Array.isArray(value)) {
    for (const item of value) rejectSecretFields(item, label);
    return;
  }
  if (!value || typeof value !== "object") return;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  for (const [key, item] of Object.entries(value)) {
    if (options?.skipKeys?.has(key)) continue;
    if (FORBIDDEN_SECRET_FIELDS.has(key.toLowerCase()))
      throw invalidArgument("Private credential field is not allowed in " + label + ": " + key);
    rejectSecretFields(item, label);
  }
}

const LOCAL_AVATAR = /^avatar:\/\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.(?:png|jpg|jpeg|webp)$/;
const DATA_AVATAR_PREFIX = /^data:image\/(?:png|jpeg|webp);base64,/;
const DATA_AVATAR_LIMIT = 64 * 1024;

export function validateAvatarUri(uri: unknown, field = "avatar"): string {
  const details = { code: DETAIL_CODES.INVALID_AVATAR_URI };
  if (typeof uri !== "string" || !uri.trim()) throw invalidArgument(field + " must be a non-empty string", details);
  if (LOCAL_AVATAR.test(uri) && !uri.includes("..")) return uri;
  if (/^https:\/\//i.test(uri) && uri.length <= 2048) {
    try {
      const { protocol, username, password } = new URL(uri);
      if (protocol === "https:" && !username && !password) return uri;
    } catch { /* Report an invalid URI without including its contents. */ }
  }
  const prefix = DATA_AVATAR_PREFIX.exec(uri)?.[0];
  if (prefix && uri.length - prefix.length <= Math.ceil(DATA_AVATAR_LIMIT / 3) * 4) {
    const encoded = uri.slice(prefix.length);
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length && bytes.length <= DATA_AVATAR_LIMIT && bytes.toString("base64") === encoded) return uri;
  }
  throw invalidArgument(field + " must be an avatar:// URI, an HTTPS URL, or a raster data URI of at most 64 KB", details);
}

function isV1SpecVersion(value: unknown): boolean {
  return typeof value === "string" && /^1(?:\.\d+){0,2}$/.test(value);
}

export function assertWritableSpecVersion(value: unknown, path: string): void {
  if (value && typeof value === "object" && "specVersion" in value && !isV1SpecVersion(value.specVersion)) {
    throw failedPrecondition("Unsupported specVersion. Upgrade Hikoo or edit the file manually.", { path });
  }
}

export function versioned(value: unknown): Document {
  const doc = object(value, "document");
  if (!isV1SpecVersion(doc.specVersion)) {
    throw invalidArgument("Unsupported specVersion: " + String(doc.specVersion));
  }
  return doc;
}

export function strings(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string")) throw invalidArgument(field + " must contain strings");
  return [...value];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item)).join(",") + "}";
}

export function configDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function common(id: string, doc: Document) {
  const categories = doc.categories === undefined ? undefined : strings(doc.categories, "categories");
  if (categories && categories.length > 16) throw invalidArgument("categories must have at most 16 entries");
  return {
    id: checkId(id),
    name: doc.name === undefined ? id : string(doc.name, "name"),
    description: doc.description === undefined ? undefined : string(doc.description, "description"),
    ...(categories !== undefined ? { categories: [...new Set(categories.map((value) => shortLine(value, "category", 40)))] } : {}),
    tags: strings(doc.tags, "tags"),
    document: doc,
  };
}
