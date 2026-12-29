import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  resolveSubscriptionExpiry,
  type QuotaGetResult,
  type QuotaScopeKind,
  type SubscriptionExpiry,
  type SubscriptionOverride,
  type SubscriptionRenewalMode,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiBridge, useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { formatVortexError } from "../errors.js";
import { usePaperToast } from "../paper-toast.js";
import { PopoverPortal, useAnchoredPopover } from "../popover.js";
import { useQuotaLocalClock } from "./hooks.js";
import {
  formatSubscriptionExpiryDateText,
  formatSubscriptionExpiryLabel,
  formatSubscriptionExpiryTooltip,
  isValidCalendarDateInput,
  resolveSubscriptionEditorDefaults,
} from "../quota-subscription-model.js";

const CALENDAR_ICON = (
  <svg className="sp-sub-exp-icon" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.25" y="3.25" width="11.5" height="10.5" rx="1.75" />
    <path d="M2.25 6.5h11.5M5.25 1.75v2.5M10.75 1.75v2.5" />
  </svg>
);

export interface SubscriptionExpiryBadgeProps {
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
  expiry?: SubscriptionExpiry | null;
  nowMs?: number;
  variant?: "pill" | "compact";
  showShortDate?: boolean;
  className?: string;
}

/**
 * Compact read-only subscription expiry pill for list cards and hover cards.
 * Renders nothing when no valid expiry is present.
 */
export function SubscriptionExpiryBadge({
  subscriptionExpiresAt,
  subscriptionOverride,
  expiry: explicitExpiry,
  nowMs,
  variant = "compact",
  showShortDate = false,
  className = "",
}: SubscriptionExpiryBadgeProps) {
  useUiLocale();
  const expiry =
    explicitExpiry !== undefined
      ? explicitExpiry
      : resolveSubscriptionExpiry(
          { subscriptionExpiresAt, subscriptionOverride },
          nowMs ?? Date.now(),
        );
  if (!expiry) return null;

  const label = formatSubscriptionExpiryLabel(expiry, {
    variant: variant === "compact" ? "compact" : "full",
    showShortDate,
  });
  const tooltip = formatSubscriptionExpiryTooltip(expiry);

  return (
    <span
      className={`sp-sub-exp-badge is-${expiry.status}${variant === "compact" ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
      data-subscription-expiry-badge=""
      data-subscription-status={expiry.status}
      data-subscription-source={expiry.source}
      data-subscription-renewal={expiry.renewalMode}
      title={tooltip}
    >
      {CALENDAR_ICON}
      <span className="sp-sub-exp-text">{label}</span>
      {expiry.renewalMode === "monthly" ? (
        <span className="sp-sub-exp-renew" aria-hidden="true">↻</span>
      ) : null}
    </span>
  );
}

export interface SubscriptionExpiryControlProps {
  scope: QuotaScopeKind;
  scopeId: string;
  subjectName?: string;
  subscriptionExpiresAt?: string;
  subscriptionOverride?: SubscriptionOverride;
  nowMs?: number;
  variant?: "pill" | "compact";
  showShortDate?: boolean;
  hideWhenUnset?: boolean;
  readOnly?: boolean;
  onSaved?: (snapshot: UnifiedQuotaSnapshot | null) => void;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/**
 * Unified inline subscription-expiry status pill + anchored lightweight editor popover.
 * Supports setting a date, toggling monthly auto-renewal, clearing, and restoring
 * auto-detected expiry dates via `quota.subscription.set`.
 */
export function SubscriptionExpiryControl({
  scope,
  scopeId,
  subjectName,
  subscriptionExpiresAt,
  subscriptionOverride,
  nowMs,
  variant = "pill",
  showShortDate = true,
  hideWhenUnset = false,
  readOnly = false,
  onSaved,
  onOpenChange,
  className = "",
}: SubscriptionExpiryControlProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const provisionalExpiry = resolveSubscriptionExpiry(
    { subscriptionExpiresAt, subscriptionOverride },
    nowMs ?? Date.now(),
  );
  const needsLiveClock =
    nowMs === undefined &&
    provisionalExpiry?.source === "auto" &&
    provisionalExpiry.remainingMs !== undefined &&
    Math.abs(provisionalExpiry.remainingMs) <= 86_400_000;
  const localNowMs = useQuotaLocalClock(needsLiveClock);
  const effectiveNowMs = nowMs ?? localNowMs;

  const expiry = resolveSubscriptionExpiry(
    { subscriptionExpiresAt, subscriptionOverride },
    effectiveNowMs,
  );

  const [open, setOpen] = useState(false);
  const [dateDraft, setDateDraft] = useState("");
  const [renewalDraft, setRenewalDraft] = useState<SubscriptionRenewalMode>("once");
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState("");

  const closePopover = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false);
      setErrorText("");
      onOpenChange?.(false);
      if (restoreFocus) anchorRef.current?.focus();
    },
    [onOpenChange],
  );

  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    open,
    closePopover,
    {
      align: "end",
      placement: "bottom",
      offset: 6,
      matchWidth: false,
      minWidth: 268,
      maxWidth: 320,
    },
  );

  const latestMetaRef = useRef({ subscriptionExpiresAt, subscriptionOverride });
  latestMetaRef.current = { subscriptionExpiresAt, subscriptionOverride };

  useEffect(() => {
    if (!open) return;
    const defaults = resolveSubscriptionEditorDefaults(latestMetaRef.current, Date.now());
    setDateDraft(defaults.date);
    setRenewalDraft(defaults.renewalMode);
    setErrorText("");
  }, [open, scope, scopeId]);

  if (!expiry && hideWhenUnset) return null;

  if (readOnly) {
    if (!expiry) return null;
    return (
      <SubscriptionExpiryBadge
        expiry={expiry}
        variant={variant}
        showShortDate={showShortDate}
        className={className}
      />
    );
  }

  const defaults = resolveSubscriptionEditorDefaults(
    { subscriptionExpiresAt, subscriptionOverride },
    effectiveNowMs,
  );
  const canEdit = Boolean(bridge);
  const label = expiry
    ? formatSubscriptionExpiryLabel(expiry, {
        variant: variant === "compact" ? "compact" : "full",
        showShortDate,
      })
    : tr("shared.quotaSub.setEntry", "设置到期日");

  const tooltip = expiry ? formatSubscriptionExpiryTooltip(expiry) : undefined;
  const triggerAria = expiry
    ? subjectName
      ? tr("shared.quotaSub.editAria", "编辑「{name}」订阅到期日：{status}（{date}）", {
          name: subjectName,
          status: formatSubscriptionExpiryLabel(expiry, { variant: "full" }),
          date: formatSubscriptionExpiryDateText(expiry),
        })
      : tr("shared.quotaSub.editAriaGeneric", "编辑订阅到期日：{status}（{date}）", {
          status: formatSubscriptionExpiryLabel(expiry, { variant: "full" }),
          date: formatSubscriptionExpiryDateText(expiry),
        })
    : subjectName
      ? tr("shared.quotaSub.setEntryAria", "设置「{name}」订阅到期日", { name: subjectName })
      : tr("shared.quotaSub.setEntryAriaGeneric", "设置订阅到期日");

  const handleToggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!canEdit) return;
    setOpen((prev) => {
      const next = !prev;
      onOpenChange?.(next);
      return next;
    });
  };

  const commitValue = async (
    value: SubscriptionOverride | null,
    kind: "save" | "clear" | "restore",
  ) => {
    if (!bridge || saving) return;
    setSaving(true);
    setErrorText("");
    try {
      const res = await bridge.invoke<QuotaGetResult>("quota.subscription.set", {
        scope,
        scopeId,
        value,
      });
      setOpen(false);
      onOpenChange?.(false);
      onSaved?.(res?.snapshot ?? null);
      toast.push({
        tone: "ok",
        text:
          kind === "restore"
            ? tr("shared.quotaSub.restoredAutoToast", "已恢复自动探测的到期日。")
            : kind === "clear"
              ? tr("shared.quotaSub.clearedToast", "已清除手动到期日。")
              : tr("shared.quotaSub.savedToast", "已更新订阅到期日。"),
      });
    } catch (error) {
      setErrorText(formatVortexError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = dateDraft.trim();
    if (!isValidCalendarDateInput(trimmed)) {
      setErrorText(tr("shared.quotaSub.invalidDate", "请选择有效的到期日期。"));
      return;
    }
    void commitValue({ date: trimmed, renewalMode: renewalDraft }, "save");
  };

  const statusClass = expiry ? `is-${expiry.status}` : "is-unset";

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`sp-sub-exp-trigger ${statusClass}${variant === "compact" ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
        data-action="subscription-expiry-edit"
        data-subscription-scope={scope}
        data-subscription-scope-id={scopeId}
        data-subscription-status={expiry?.status ?? "unset"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAria}
        title={tooltip}
        disabled={!canEdit}
        onClick={handleToggle}
      >
        {CALENDAR_ICON}
        <span className="sp-sub-exp-text">{label}</span>
        {expiry?.renewalMode === "monthly" ? (
          <span className="sp-sub-exp-renew" aria-hidden="true">↻</span>
        ) : null}
      </button>

      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className="sp-sub-exp-popover"
            role="dialog"
            aria-modal="false"
            aria-label={tr("shared.quotaSub.popoverAria", "订阅到期设置浮层")}
            data-subscription-expiry-popover=""
            data-dialog-stack-layer="true"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sp-sub-exp-pop-head">
              <div className="sp-sub-exp-pop-titles">
                <strong className="sp-sub-exp-pop-title">
                  {tr("shared.quotaSub.popoverTitle", "订阅到期设置")}
                </strong>
                {subjectName ? (
                  <span className="sp-sub-exp-pop-sub" title={subjectName}>
                    {subjectName}
                  </span>
                ) : null}
              </div>
              {expiry ? (
                <span className="sp-sub-exp-pop-src">
                  {expiry.source === "manual"
                    ? tr("shared.quotaSub.sourceManual", "手动设置")
                    : tr("shared.quotaSub.sourceAuto", "自动读取")}
                </span>
              ) : null}
            </div>

            {defaults.autoDate ? (
              <div className="sp-sub-exp-auto-note">
                {defaults.autoDateTime
                  ? tr("shared.quotaSub.autoDetectedHintPrecise", "自动探测到期时间：{date}", {
                      date: defaults.autoDateTime,
                    })
                  : tr("shared.quotaSub.autoDetectedHint", "自动探测到期日：{date}", {
                      date: defaults.autoDate,
                    })}
              </div>
            ) : null}

            <form className="sp-sub-exp-form" onSubmit={handleSubmit}>
              <label className="sp-sub-exp-field" htmlFor={`${idPrefix}-date`}>
                <span className="sp-sub-exp-field-label">
                  {tr("shared.quotaSub.dateLabel", "到期日期")}
                </span>
                <input
                  id={`${idPrefix}-date`}
                  type="date"
                  className="sp-input sp-sub-exp-date-input"
                  data-subscription-date-input=""
                  value={dateDraft}
                  disabled={saving}
                  onChange={(event) => {
                    setDateDraft(event.target.value);
                    if (errorText) setErrorText("");
                  }}
                />
              </label>

              <label className="sp-sub-exp-check" htmlFor={`${idPrefix}-monthly`}>
                <input
                  id={`${idPrefix}-monthly`}
                  type="checkbox"
                  data-subscription-monthly-input=""
                  checked={renewalDraft === "monthly"}
                  disabled={saving}
                  onChange={(event) =>
                    setRenewalDraft(event.target.checked ? "monthly" : "once")
                  }
                />
                <span className="sp-sub-exp-check-copy">
                  <span className="sp-sub-exp-check-title">
                    {tr("shared.quotaSub.monthlyLabel", "每月自动续期")}
                  </span>
                  <span className="sp-sub-exp-check-hint">
                    {tr(
                      "shared.quotaSub.monthlyHint",
                      "当前周期过后自动顺延至下月同日（月末自动对齐当月最后一天）。",
                    )}
                  </span>
                </span>
              </label>

              {defaults.hasManualOverride &&
              renewalDraft === "monthly" &&
              defaults.resolvedDate &&
              defaults.resolvedDate !== dateDraft ? (
                <div className="sp-sub-exp-cycle-note">
                  {tr("shared.quotaSub.nextCycleHint", "当前周期到期：{date}", {
                    date: defaults.resolvedDate,
                  })}
                </div>
              ) : null}

              {errorText ? (
                <p className="sp-sub-exp-error" role="alert">
                  {errorText}
                </p>
              ) : null}

              <div className="sp-sub-exp-actions">
                <div className="sp-sub-exp-actions-start">
                  {defaults.hasManualOverride ? (
                    <Button
                      size="small"
                      variant="quiet"
                      data-action={defaults.autoDate ? "subscription-restore-auto" : "subscription-clear"}
                      disabled={saving}
                      onClick={() =>
                        void commitValue(null, defaults.autoDate ? "restore" : "clear")
                      }
                    >
                      {defaults.autoDate
                        ? tr("shared.quotaSub.restoreAuto", "恢复自动")
                        : tr("shared.quotaSub.clear", "清除")}
                    </Button>
                  ) : null}
                </div>
                <div className="sp-sub-exp-actions-end">
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={saving}
                    onClick={() => closePopover(true)}
                  >
                    {tr("shared.quotaSub.cancel", "取消")}
                  </Button>
                  <Button
                    size="small"
                    variant="primary"
                    type="submit"
                    data-action="subscription-save"
                    busy={saving}
                    disabled={saving || !isValidCalendarDateInput(dateDraft.trim())}
                  >
                    {saving
                      ? tr("shared.quotaSub.saving", "保存中…")
                      : tr("shared.quotaSub.save", "保存")}
                  </Button>
                </div>
              </div>
            </form>
          </div>
        </PopoverPortal>
      )}
    </>
  );
}
