import { HIKOO_ID_PATTERN, isValidHikooId } from "@hikoo-core/ai-law-contracts";
import { i18n, type TranslationValues } from "./i18n.js";

type HikooIdCollection = ReadonlySet<string> | readonly string[];

export type HikooIdValidationCode =
  | "ok"
  | "empty"
  | "invalid_chars"
  | "starts_with_hyphen"
  | "ends_with_hyphen"
  | "too_short"
  | "too_long"
  | "reserved"
  | "duplicate";

export interface ValidateHikooIdOptions {
  /** A literal empty string is accepted only when this is false. Default: true. */
  required?: boolean;
  existingIds?: HikooIdCollection;
  reservedIds?: HikooIdCollection;
  /** Default: 1. */
  minLength?: number;
  /** Default: true, as in the backend contract. */
  allowTrailingHyphen?: boolean;
}

export interface HikooIdValidationResult {
  readonly valid: boolean;
  readonly code: HikooIdValidationCode;
  readonly message: string;
  readonly suggestion?: string;
}

export interface SlugifyHikooIdOptions extends Omit<ValidateHikooIdOptions, "required"> {
  /** Prefix for names with no ASCII slug. Default: "item". */
  fallbackPrefix?: string;
  /** Default and upper bound: 64. */
  maxLength?: number;
}

const MAX_ID_LENGTH = 64;

function idLength(value: number | undefined, fallback: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(MAX_ID_LENGTH, Math.max(1, value));
}

function hasId(ids: HikooIdCollection | undefined, id: string): boolean {
  return ids !== undefined && ("has" in ids ? ids.has(id) : ids.includes(id));
}

function isReservedId(id: string, reservedIds: HikooIdCollection | undefined): boolean {
  return (HIKOO_ID_PATTERN.test(id) && !isValidHikooId(id)) || hasId(reservedIds, id);
}

function truncateId(stem: string, maxLength: number): string {
  return stem.slice(0, maxLength).replace(/-+$/, "");
}

/** Normalize ASCII case and separators while keeping other characters available for validation. */
export function normalizeHikooIdInput(raw: string): string {
  const normalized = raw
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    .replace(/[-_\s]+/g, "-")
    .replace(/^-/, "");
  return truncateId(normalized, MAX_ID_LENGTH);
}

function toAsciiSlug(input: string): string {
  return input.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function findAvailableId(
  base: string,
  { existingIds, reservedIds }: Pick<ValidateHikooIdOptions, "existingIds" | "reservedIds">,
  minLength: number,
  maxLength: number,
  firstSuffix?: 1 | 2,
): string | undefined {
  const stem = truncateId(base, maxLength);
  const reserved = isReservedId(stem, reservedIds);
  const tooShort = stem.length < minLength;
  if (firstSuffix === undefined && !tooShort && !reserved && !hasId(existingIds, stem)) return stem;

  const unavailableIds = new Set(existingIds);
  for (const id of reservedIds ?? []) unavailableIds.add(id);
  const start = firstSuffix ?? (tooShort || reserved ? 1 : 2);
  for (let suffix = start; suffix <= 9999; suffix += 1) {
    const digits = String(suffix);
    const head = truncateId(stem, Math.max(0, maxLength - digits.length - 1));
    // A very short limit can fit a compact serial even when it cannot fit a stem and "-N".
    const candidate = head
      ? `${head}-${digits.padStart(minLength - head.length - 1, "0")}`
      : suffix.toString(36).padStart(minLength, "0");
    if (candidate.length > maxLength) break;
    if (isValidHikooId(candidate) && !unavailableIds.has(candidate)) return candidate;
  }
  return undefined;
}

export function validateHikooIdInput(
  raw: string,
  opts: ValidateHikooIdOptions = {},
): HikooIdValidationResult {
  const minLength = Math.ceil(idLength(opts.minLength, 1));
  const invalid = (
    code: Exclude<HikooIdValidationCode, "ok">,
    key: string = code,
    values?: TranslationValues,
  ): HikooIdValidationResult => {
    const firstSuffix = code === "reserved" ? 1 : code === "duplicate" ? 2 : undefined;
    const base = firstSuffix === undefined ? toAsciiSlug(raw) : raw;
    const suggestion = base ? findAvailableId(base, opts, minLength, MAX_ID_LENGTH, firstSuffix) : undefined;
    const message = i18n.translate(`shared.resourceId.error.${key}`, values);
    return suggestion ? { valid: false, code, message, suggestion } : { valid: false, code, message };
  };

  if (!raw.trim()) {
    if (opts.required !== false) return invalid("empty");
    if (raw.length > 0) return invalid("invalid_chars", "whitespace");
    return { valid: true, code: "ok", message: "" };
  }

  const invalidChar = raw.match(/[^a-z0-9-]/)?.[0];
  if (invalidChar !== undefined) {
    if (/[A-Z]/.test(invalidChar)) return invalid("invalid_chars", "uppercase");
    if (invalidChar === "_") return invalid("invalid_chars", "underscore");
    if (/\s/.test(invalidChar)) return invalid("invalid_chars", "whitespace");
    return invalid("invalid_chars");
  }
  if (raw.startsWith("-")) return invalid("starts_with_hyphen");
  if (opts.allowTrailingHyphen === false && raw.endsWith("-")) return invalid("ends_with_hyphen");
  if (raw.length < minLength) return invalid("too_short", "too_short", { min: minLength });
  if (raw.length > MAX_ID_LENGTH) return invalid("too_long", "too_long", { length: raw.length });
  if (isReservedId(raw, opts.reservedIds)) return invalid("reserved");
  if (hasId(opts.existingIds, raw)) return invalid("duplicate");
  return { valid: true, code: "ok", message: "" };
}

function nameHash(name: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(name)) hash = Math.imul(hash ^ byte, 0x01000193);
  return (hash >>> 0).toString(36).slice(-4).padStart(4, "0");
}

/**
 * Derive an ID from a display name, including a deterministic fallback for non-ASCII names.
 * Throws if the length limits conflict or the candidate sequence has no available ID.
 */
export function slugifyHikooId(
  name: string,
  fallbackPrefixOrOpts?: string | SlugifyHikooIdOptions,
  existingIds?: HikooIdCollection,
): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  const opts: SlugifyHikooIdOptions = typeof fallbackPrefixOrOpts === "string"
    ? { fallbackPrefix: fallbackPrefixOrOpts, existingIds }
    : { ...fallbackPrefixOrOpts, existingIds: fallbackPrefixOrOpts?.existingIds ?? existingIds };
  const minLength = Math.ceil(idLength(opts.minLength, 1));
  const maxLength = Math.floor(idLength(opts.maxLength, MAX_ID_LENGTH));
  if (minLength > maxLength) throw new RangeError("The minimum ID length exceeds the maximum.");

  let base = toAsciiSlug(trimmed);
  if (!base) {
    const hash = nameHash(trimmed);
    const cleanPrefix = toAsciiSlug(opts.fallbackPrefix ?? "item") || "item";
    const prefix = truncateId(cleanPrefix, Math.max(0, maxLength - hash.length - 1));
    base = prefix ? `${prefix}-${hash}` : hash;
  }

  const id = findAvailableId(base, opts, minLength, maxLength);
  if (id === undefined) throw new RangeError("No available resource ID for this name.");
  return id;
}
