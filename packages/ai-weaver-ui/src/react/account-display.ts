import {
  isNativeHarnessAccountId,
  type HarnessAccountRecord,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";

export type DisplayableHarnessAccount = Pick<HarnessAccountRecord, "id" | "isNative"> & {
  label?: string;
  accountLabel?: string;
};

/** Localized label for the built-in read-only native login slot (never a raw ID). */
export function nativeHarnessAccountSlotLabel(): string {
  return tr("shared.harnessAccounts.nativeSlotLabel", "本机原生");
}

/** Lightweight badge text for the native slot (short form; sits beside the full slot title). */
export function nativeHarnessAccountBadgeLabel(): string {
  return tr("shared.harnessAccounts.nativeBadge", "内置");
}

/** Subtitle for the native slot: detected account label or localized fallback, never `acc.id`. */
export function nativeHarnessAccountSubtitle(
  acc?: (Pick<DisplayableHarnessAccount, "accountLabel"> & { id?: string }) | null,
): string {
  const detail = acc?.accountLabel?.trim();
  if (!detail || isNativeHarnessAccountId(detail) || (acc?.id && detail === acc.id)) {
    return tr("shared.harnessAccounts.nativeSubtitle", "本机 CLI 原生登录态");
  }
  return detail;
}

/**
 * Shared display label for any official account row. Native slots always
 * resolve to the localized "本机原生 / Local Native" label and never fall back
 * to the raw `native-<targetId>` machine ID.
 */
export function formatHarnessAccountDisplayLabel(acc?: DisplayableHarnessAccount | null): string {
  if (!acc) return "";
  // Full records are authoritative: legacy managed rows that happen to use a `native-*` ID (N1 scheme B) are NOT built-in slots.
  if (acc.isNative === true) return nativeHarnessAccountSlotLabel();
  const label = acc.label?.trim();
  if (label) return label;
  const detail = acc.accountLabel?.trim();
  if (detail) return detail;
  return tr("shared.harnessAccounts.accountFallbackLabel", "官方账号");
}

/** Resolves a backend-provided usage account label; native slots are always localized. */
export function formatUsageAccountLabel(
  accountId: string | null | undefined,
  accountLabel?: string | null,
): string {
  if (isNativeHarnessAccountId(accountId)) return nativeHarnessAccountSlotLabel();
  return accountLabel?.trim() || accountId?.trim() || "";
}

/**
 * Resolves a stored `accountId` to a localized display label. Native IDs are
 * localized even when the account record is unavailable; managed IDs keep the
 * legacy fallback (raw ID) only when the record is missing.
 */
export function formatHarnessAccountIdDisplay(
  accountId: string | null | undefined,
  accountsById?: ReadonlyMap<string, DisplayableHarnessAccount>,
): string {
  const id = accountId?.trim() ?? "";
  if (!id) return "";
  const acc = accountsById?.get(id);
  if (acc) return formatHarnessAccountDisplayLabel(acc);
  return isNativeHarnessAccountId(id) ? nativeHarnessAccountSlotLabel() : id;
}
