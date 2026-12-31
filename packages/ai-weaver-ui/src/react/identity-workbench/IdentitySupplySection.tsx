import { useEffect, useId, useMemo, useState } from "react";
import {
  thresholdsEnabled,
  type HarnessAccountSummary,
  type HarnessSupplyPoolDocument,
  type IdentitySupplyConfig,
  type SupplyPoolCandidate,
  type SupplyPoolEntry,
  type SupplyPoolStrategy,
  type SupplyPoolsGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { AdvancedSection, type AdvancedSummaryItem } from "../advanced-section.js";
import { useUiBridge, useUiLocale } from "../bridge.js";
import { Button, Notice, StatusBadge } from "../controls.js";
import { formatVortexError } from "../errors.js";
import type { HarnessEntry } from "../harness-manager.js";
import { Field, Select, type SelectOptionItem } from "../inputs.js";
import { usePaperToast } from "../paper-toast.js";
import { QuotaInlineBadge } from "../quota-components/index.js";
import { PaperSegmented, type PaperSegmentedOption } from "../sliding-indicator.js";
import type { EffectiveHarnessCapabilities, IdentityGatewaySummary } from "./model.js";
import {
  cleanIdentitySupplyConfig,
  describeSupplyEntry,
  formatSupplyStrategyLabel,
  formatThresholdsSummaryChip,
  orderSupplyPoolEntries,
  resolveEffectiveIdentitySupplyEntries,
  resolveSupplyEntryQuotaSnapshot,
  thresholdsToDraft,
  validateThresholdDraft,
  type SupplyThresholdDraft,
} from "./supply-pool-model.js";
import { SupplySourceAddDialog, type AddSupplyEntryInput } from "./SupplySourceAddDialog.js";

export interface IdentitySupplySectionProps {
  creating: boolean;
  identityId?: string;
  expectedDocument?: Record<string, unknown>;
  harness: HarnessEntry;
  harnessQuota?: UnifiedQuotaSnapshot | null;
  capabilities?: EffectiveHarnessCapabilities;
  basePool: HarnessSupplyPoolDocument;
  supply: IdentitySupplyConfig;
  accounts: readonly HarnessAccountSummary[];
  accountsById: ReadonlyMap<string, HarnessAccountSummary>;
  gateways: readonly IdentityGatewaySummary[];
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>;
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  candidatesById?: ReadonlyMap<string, SupplyPoolCandidate>;
  saving?: boolean;
  onChangeSupply: (next: IdentitySupplyConfig) => void;
  onEntryAddedFromIdentity: (result: { pool: HarnessSupplyPoolDocument; supply: IdentitySupplyConfig }) => void;
  onRequestAddAccount?: () => void;
  onJumpBase?: () => void;
  onThresholdErrorChange?: (error: string | null) => void;
}

type TriState = "inherit" | "on" | "off";

export function IdentitySupplySection({
  creating,
  identityId,
  expectedDocument,
  harness,
  harnessQuota,
  capabilities,
  basePool,
  supply,
  accounts,
  accountsById,
  gateways,
  gatewaysById,
  gatewayQuotasById,
  candidatesById,
  saving = false,
  onChangeSupply,
  onEntryAddedFromIdentity,
  onRequestAddAccount,
  onJumpBase,
  onThresholdErrorChange,
}: IdentitySupplySectionProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();

  const [addOpen, setAddOpen] = useState(false);
  const [adding, setAdding] = useState(false);

  // Local text drafts for identity-level and per-entry threshold overrides (default blank — NEVER 20/5).
  const [idThresholdDraft, setIdThresholdDraft] = useState<SupplyThresholdDraft | null>(() =>
    supply.thresholdsOverride ? thresholdsToDraft(supply.thresholdsOverride) : null,
  );
  const [entryThresholdDrafts, setEntryThresholdDrafts] = useState<Record<string, SupplyThresholdDraft | null>>(() => {
    const out: Record<string, SupplyThresholdDraft | null> = {};
    for (const [key, val] of Object.entries(supply.entryThresholdsOverride ?? {})) {
      out[key] = thresholdsToDraft(val);
    }
    return out;
  });

  // Sync local text drafts when switching identity or when supply is reset externally.
  const supplyThresholdsKey = useMemo(
    () =>
      JSON.stringify({
        t: supply.thresholdsOverride ?? null,
        e: supply.entryThresholdsOverride ?? null,
      }),
    [supply.entryThresholdsOverride, supply.thresholdsOverride],
  );
  const [syncedKey, setSyncedKey] = useState(supplyThresholdsKey);
  useEffect(() => {
    if (syncedKey === supplyThresholdsKey) return;
    setSyncedKey(supplyThresholdsKey);
    setIdThresholdDraft(supply.thresholdsOverride ? thresholdsToDraft(supply.thresholdsOverride) : null);
    const nextEntryDrafts: Record<string, SupplyThresholdDraft | null> = {};
    for (const [key, val] of Object.entries(supply.entryThresholdsOverride ?? {})) {
      nextEntryDrafts[key] = thresholdsToDraft(val);
    }
    setEntryThresholdDrafts(nextEntryDrafts);
  }, [supply.entryThresholdsOverride, supply.thresholdsOverride, supplyThresholdsKey, syncedKey]);

  const idThresholdCheck = useMemo(
    () => (idThresholdDraft ? validateThresholdDraft(idThresholdDraft) : null),
    [idThresholdDraft],
  );

  const entryThresholdChecks = useMemo(() => {
    const out: Record<string, ReturnType<typeof validateThresholdDraft>> = {};
    for (const [entryId, draft] of Object.entries(entryThresholdDrafts)) {
      if (draft !== null) out[entryId] = validateThresholdDraft(draft);
    }
    return out;
  }, [entryThresholdDrafts]);

  const firstThresholdError = useMemo(() => {
    if (idThresholdCheck && !idThresholdCheck.valid) return idThresholdCheck.message;
    for (const check of Object.values(entryThresholdChecks)) {
      if (!check.valid) return check.message;
    }
    return null;
  }, [entryThresholdChecks, idThresholdCheck]);

  useEffect(() => {
    onThresholdErrorChange?.(firstThresholdError);
  }, [firstThresholdError, onThresholdErrorChange]);

  const orderedEntries = useMemo(
    () => orderSupplyPoolEntries(basePool.entries, supply.orderOverride),
    [basePool.entries, supply.orderOverride],
  );

  const existingEntryIds = useMemo(
    () => new Set(basePool.entries.map((entry) => entry.id)),
    [basePool.entries],
  );

  const modeOptions = useMemo<readonly PaperSegmentedOption<IdentitySupplyConfig["mode"]>[]>(() => {
    void locale;
    return [
      { value: "follow-base", label: tr("shared.supplyPool.modeFollowBase", "跟随基类") },
      { value: "locked-whitelist", label: tr("shared.supplyPool.modeLocked", "仅用已勾选（锁定）") },
    ];
  }, [locale]);

  const strategyOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    return [
      {
        value: "",
        label: tr("shared.supplyPool.strategyInherit", "继承基类（{strategy}）", {
          strategy: formatSupplyStrategyLabel(basePool.policy.strategy ?? "priority"),
        }),
      },
      { value: "priority", label: formatSupplyStrategyLabel("priority") },
      { value: "free-first", label: formatSupplyStrategyLabel("free-first") },
      { value: "session-round-robin", label: formatSupplyStrategyLabel("session-round-robin") },
    ];
  }, [basePool.policy.strategy, locale]);

  const commitSupply = (next: IdentitySupplyConfig) => {
    const cleaned = cleanIdentitySupplyConfig(next);
    setSyncedKey(
      JSON.stringify({
        t: cleaned.thresholdsOverride ?? null,
        e: cleaned.entryThresholdsOverride ?? null,
      }),
    );
    onChangeSupply(cleaned);
  };

  const handleModeChange = (nextMode: IdentitySupplyConfig["mode"]) => {
    if (nextMode === supply.mode) return;
    if (nextMode === "locked-whitelist") {
      const currentlyEnabled = resolveEffectiveIdentitySupplyEntries(basePool, supply).map((entry) => entry.id);
      const { overrides: _dropOverrides, ...rest } = supply;
      commitSupply({ ...rest, mode: "locked-whitelist", whitelist: currentlyEnabled });
    } else {
      const { whitelist: _dropWhitelist, ...rest } = supply;
      commitSupply({ ...rest, mode: "follow-base" });
    }
  };

  const handleTriStateChange = (entryId: string, state: TriState) => {
    const nextOverrides = { ...(supply.overrides ?? {}) };
    if (state === "inherit") delete nextOverrides[entryId];
    else nextOverrides[entryId] = state;
    commitSupply({
      ...supply,
      mode: "follow-base",
      ...(Object.keys(nextOverrides).length > 0 ? { overrides: nextOverrides } : { overrides: undefined }),
    });
  };

  const handleWhitelistToggle = (entryId: string, checked: boolean) => {
    const current = new Set(supply.whitelist ?? []);
    if (checked) current.add(entryId);
    else current.delete(entryId);
    commitSupply({
      ...supply,
      mode: "locked-whitelist",
      whitelist: [...current],
    });
  };

  const handleMoveOrder = (index: number, direction: "up" | "down") => {
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= orderedEntries.length) return;
    const ids = orderedEntries.map((entry) => entry.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved!);
    commitSupply({ ...supply, orderOverride: ids });
  };

  const handleIdentityThresholdInput = (next: SupplyThresholdDraft) => {
    setIdThresholdDraft(next);
    const check = validateThresholdDraft(next);
    if (check.valid) {
      commitSupply({ ...supply, thresholdsOverride: check.value });
    }
  };

  const handleEntryThresholdInput = (entryId: string, next: SupplyThresholdDraft) => {
    setEntryThresholdDrafts((prev) => ({ ...prev, [entryId]: next }));
    const check = validateThresholdDraft(next);
    if (check.valid) {
      commitSupply({
        ...supply,
        entryThresholdsOverride: {
          ...(supply.entryThresholdsOverride ?? {}),
          [entryId]: check.value,
        },
      });
    }
  };

  const handleResetAllOverrides = () => {
    setIdThresholdDraft(null);
    setEntryThresholdDrafts({});
    commitSupply({ mode: "follow-base" });
  };

  const handleAddEntry = async (input: AddSupplyEntryInput) => {
    if (!bridge || adding) return;
    const entryObj: SupplyPoolEntry =
      input.kind === "account"
        ? { id: `acct:${input.accountId}`, kind: "account", accountId: input.accountId, enabled: false }
        : {
            id: `gw:${input.gatewayId}:${input.lockedModelId}`,
            kind: "gateway",
            gatewayId: input.gatewayId,
            lockedModelId: input.lockedModelId,
            enabled: false,
          };
    const meta = describeSupplyEntry(entryObj, {
      targetId: harness.targetId,
      accountsById,
      gatewaysById,
    });
    setAdding(true);
    try {
      if (!creating && identityId) {
        const res = await bridge.invoke<SupplyPoolsGetResult & { supply: IdentitySupplyConfig }>(
          "supplyPools.addEntryFromIdentity",
          {
            identityId,
            entry: input,
            ...(expectedDocument ? { expectedDocument } : {}),
          },
        );
        if (res?.pool && res?.supply) {
          onEntryAddedFromIdentity({ pool: res.pool, supply: res.supply });
        }
      } else {
        // Unsaved create draft: ensure base pool gets disabled entry first, then enable in draft supply.
        let nextPool = basePool;
        if (!basePool.entries.some((row) => row.id === entryObj.id)) {
          const saved = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.save", {
            targetId: harness.targetId,
            entries: [...basePool.entries, entryObj],
            policy: basePool.policy,
          });
          if (saved?.pool) nextPool = saved.pool;
        }
        const nextSupply: IdentitySupplyConfig =
          supply.mode === "follow-base"
            ? { ...supply, overrides: { ...(supply.overrides ?? {}), [entryObj.id]: "on" } }
            : { ...supply, whitelist: [...new Set([...(supply.whitelist ?? []), entryObj.id])] };
        onEntryAddedFromIdentity({ pool: nextPool, supply: cleanIdentitySupplyConfig(nextSupply) });
      }
      toast.push({
        tone: "ok",
        text: tr("shared.supplyPool.entryAddedIdentity", "已新增「{name}」（基类默认关，仅当前身份开启）。", {
          name: meta.title,
        }),
      });
      setAddOpen(false);
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setAdding(false);
    }
  };

  const hasAnyOverride = Boolean(
    supply.mode === "locked-whitelist" ||
      (supply.overrides && Object.keys(supply.overrides).length > 0) ||
      (supply.orderOverride && supply.orderOverride.length > 0) ||
      supply.strategyOverride !== undefined ||
      supply.thresholdsOverride !== undefined ||
      (supply.entryThresholdsOverride && Object.keys(supply.entryThresholdsOverride).length > 0),
  );

  const advSummaryItems = useMemo<AdvancedSummaryItem[]>(() => {
    void locale;
    const out: AdvancedSummaryItem[] = [];
    if (supply.orderOverride && supply.orderOverride.length > 0) {
      out.push({ key: "order", label: tr("shared.supplyPool.summaryOrderOverride", "自定义顺序") });
    }
    if (supply.strategyOverride) {
      out.push({ key: "strategy", label: tr("shared.supplyPool.summaryStrategyOverride", "策略覆写") });
    }
    if (supply.thresholdsOverride) {
      out.push({ key: "th", label: formatThresholdsSummaryChip(supply.thresholdsOverride) });
    }
    const entryCount = Object.keys(supply.entryThresholdsOverride ?? {}).length;
    if (entryCount > 0) {
      out.push({
        key: "entry-th",
        label: tr("shared.supplyPool.summaryEntryOverrides", "{count} 项独立阈值", { count: entryCount }),
      });
    }
    return out;
  }, [locale, supply.entryThresholdsOverride, supply.orderOverride, supply.strategyOverride, supply.thresholdsOverride]);

  const whitelistedSet = useMemo(() => new Set(supply.whitelist ?? []), [supply.whitelist]);

  return (
    <div className="sp-spool-id-section" data-identity-supply-section={supply.mode}>
      <Field label={tr("shared.supplyPool.modeLabel", "供给池继承模式")}>
        <PaperSegmented<IdentitySupplyConfig["mode"]>
          idPrefix={`${idPrefix}-supply-mode`}
          fullWidth
          overflow="wrap"
          ariaLabel={tr("shared.supplyPool.modeLabel", "供给池继承模式")}
          options={modeOptions}
          value={supply.mode}
          onChange={handleModeChange}
        />
      </Field>

      {supply.mode === "locked-whitelist" && whitelistedSet.size === 0 && (
        <Notice
          tone="warn"
          text={tr(
            "shared.supplyPool.lockedEmptyWarn",
            "当前锁定白名单未勾选任何供给源，启动会话时将没有可用供给源。",
          )}
        />
      )}

      <div className="sp-spool-list" role="list" data-identity-supply-list="">
        {orderedEntries.map((entry, idx) => {
          const meta = describeSupplyEntry(entry, {
            targetId: harness.targetId,
            accountsById,
            gatewaysById,
          });
          const snapshot = resolveSupplyEntryQuotaSnapshot(entry, {
            targetId: harness.targetId,
            accountsById,
            harnessQuota,
            gatewayQuotasById,
            candidate: candidatesById?.get(entry.id) ?? null,
          });
          const triState: TriState = supply.overrides?.[entry.id] ?? "inherit";
          const isChecked = whitelistedSet.has(entry.id);
          const effectiveOn =
            supply.mode === "locked-whitelist"
              ? isChecked
              : triState === "on" || (triState === "inherit" && entry.enabled);
          const checkId = `${idPrefix}-wl-${idx}`;

          return (
            <div
              key={entry.id}
              role="listitem"
              className={`sp-spool-row${!effectiveOn ? " is-disabled" : ""}`}
              data-identity-supply-entry={entry.id}
            >
              {supply.mode === "locked-whitelist" && (
                <label className="sp-spool-check-label" htmlFor={checkId}>
                  <input
                    id={checkId}
                    type="checkbox"
                    checked={isChecked}
                    disabled={saving}
                    aria-label={meta.title}
                    onChange={(event) => handleWhitelistToggle(entry.id, event.target.checked)}
                  />
                </label>
              )}

              <div className="sp-spool-main">
                <div className="sp-spool-title-line">
                  <span className="sp-spool-title" title={meta.title}>
                    {meta.title}
                  </span>
                  <span
                    className={`sp-spool-type-pill${meta.isNative ? " is-native" : meta.kind === "gateway" ? " is-gateway" : ""}`}
                  >
                    {meta.typeLabel}
                  </span>
                </div>
                <div className="sp-spool-sub-line">
                  {supply.mode === "follow-base" && (
                    <span>
                      {entry.enabled
                        ? tr("shared.supplyPool.defaultOn", "默认开")
                        : tr("shared.supplyPool.defaultOff", "默认关")}
                    </span>
                  )}
                  {meta.subtitle && <span className="sp-idw-truncate">{meta.subtitle}</span>}
                </div>
              </div>

              <div className="sp-spool-row-end">
                <div className="sp-spool-quota-slot">
                  <QuotaInlineBadge
                    mode="single"
                    snapshot={snapshot}
                    omitBucketPrefix
                    hideWhenEmpty
                    focusable={false}
                    hoverSummaryTitle={meta.title}
                  />
                </div>

                {supply.mode === "follow-base" && (
                  <div
                    className="sp-spool-tri-group"
                    role="group"
                    aria-label={meta.title}
                    data-supply-tristate={entry.id}
                  >
                    {(
                      [
                        ["inherit", tr("shared.supplyPool.stateInherit", "继承")],
                        ["on", tr("shared.supplyPool.stateForceOn", "强开")],
                        ["off", tr("shared.supplyPool.stateForceOff", "强关")],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        disabled={saving}
                        aria-pressed={triState === value}
                        data-tristate-value={value}
                        className={[
                          "sp-spool-tri-btn",
                          triState === value ? "is-active" : "",
                          value === "on" ? "is-on" : value === "off" ? "is-off" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={() => handleTriStateChange(entry.id, value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="sp-spool-id-footer">
        <Button
          size="small"
          variant="default"
          disabled={saving || adding}
          data-action="identity-supply-add"
          onClick={() => setAddOpen(true)}
        >
          {tr("shared.supplyPool.addSourceBtn", "+ 添加供给源")}
        </Button>
        {onJumpBase && (
          <Button size="small" variant="quiet" onClick={onJumpBase}>
            {tr("shared.identity.manageAccountsBtn", "管理账号池")}
          </Button>
        )}
      </div>

      <AdvancedSection
        title={tr("shared.supplyPool.identityAdvTitle", "供给高级覆写（顺序、策略与双阈值）")}
        summaryItems={advSummaryItems}
        hasError={Boolean(firstThresholdError)}
      >
        <div className="sp-spool-adv-body" data-identity-supply-advanced="">
          {hasAnyOverride && (
            <div className="sp-spool-id-head">
              <span className="sp-meta">
                {tr(
                  "shared.supplyPool.identityAdvResetHint",
                  "当前存在身份级供给覆写，可随时一键恢复基类继承。",
                )}
              </span>
              <Button
                size="small"
                variant="quiet"
                disabled={saving}
                data-action="identity-supply-reset-all"
                onClick={handleResetAllOverrides}
              >
                {tr("shared.supplyPool.resetAllOverridesBtn", "一键恢复全部继承")}
              </Button>
            </div>
          )}

          <div className="sp-form">
            <div className="sp-spool-entry-th-head">
              <span className="sp-field-label">
                {tr("shared.supplyPool.orderOverrideLabel", "自定义优先级顺序")}
              </span>
              {supply.orderOverride?.length ? (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving}
                  onClick={() => commitSupply({ ...supply, orderOverride: undefined })}
                >
                  {tr("shared.supplyPool.orderOverrideClear", "恢复基类顺序")}
                </Button>
              ) : (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving || orderedEntries.length < 2}
                  onClick={() =>
                    commitSupply({ ...supply, orderOverride: orderedEntries.map((entry) => entry.id) })
                  }
                >
                  {tr("shared.supplyPool.orderOverrideEnable", "覆写顺序")}
                </Button>
              )}
            </div>
            {supply.orderOverride?.length ? (
              <div className="sp-spool-order-list">
                {orderedEntries.map((entry, idx) => {
                  const meta = describeSupplyEntry(entry, {
                    targetId: harness.targetId,
                    accountsById,
                    gatewaysById,
                  });
                  return (
                    <div key={entry.id} className="sp-spool-order-row">
                      <span className="sp-idw-truncate">
                        <span className="sp-mono">#{idx + 1}</span> {meta.title}
                      </span>
                      <div className="sp-spool-order-btns">
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={saving || idx === 0}
                          onClick={() => handleMoveOrder(idx, "up")}
                        >
                          {tr("shared.supplyPool.moveUp", "上移")}
                        </Button>
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={saving || idx === orderedEntries.length - 1}
                          onClick={() => handleMoveOrder(idx, "down")}
                        >
                          {tr("shared.supplyPool.moveDown", "下移")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="sp-field-hint">
                {tr("shared.supplyPool.orderOverrideInherit", "当前沿用基类顺序")}
              </p>
            )}
          </div>

          <Field
            label={tr("shared.supplyPool.strategyLabel", "池调度策略")}
            htmlFor={`${idPrefix}-id-strategy`}
          >
            <Select
              id={`${idPrefix}-id-strategy`}
              ariaLabel={tr("shared.supplyPool.strategyLabel", "池调度策略")}
              options={strategyOptions}
              value={supply.strategyOverride ?? ""}
              disabled={saving}
              onChange={(next) =>
                commitSupply({
                  ...supply,
                  strategyOverride: next ? (next as SupplyPoolStrategy) : undefined,
                })
              }
            />
          </Field>

          <div className="sp-spool-entry-th-row" data-identity-threshold-override="">
            <div className="sp-spool-entry-th-head">
              <strong className="sp-field-label">
                {tr("shared.supplyPool.identityThresholdsLabel", "身份级软硬双阈值覆写")}
              </strong>
              {idThresholdDraft === null ? (
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving}
                  data-action="identity-th-customize"
                  onClick={() => {
                    setIdThresholdDraft({ soft: "", hard: "" });
                    commitSupply({
                      ...supply,
                      thresholdsOverride: { softThresholdPercent: 0, hardThresholdPercent: 0 },
                    });
                  }}
                >
                  {tr("shared.supplyPool.identityThresholdsCustom", "本身份覆写")}
                </Button>
              ) : (
                <div className="sp-spool-head-actions">
                  {idThresholdCheck?.valid && !thresholdsEnabled(idThresholdCheck.value) && (
                    <StatusBadge tone="idle" plain>
                      {tr("shared.supplyPool.explicitDisabledTag", "已单独关闭（0/0）")}
                    </StatusBadge>
                  )}
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={saving}
                    data-action="identity-th-inherit"
                    onClick={() => {
                      setIdThresholdDraft(null);
                      commitSupply({ ...supply, thresholdsOverride: undefined });
                    }}
                  >
                    {tr("shared.supplyPool.restoreInherit", "恢复继承")}
                  </Button>
                </div>
              )}
            </div>
            {idThresholdDraft !== null && (
              <>
                <div className="sp-spool-entry-th-inputs">
                  <Field
                    label={tr("shared.supplyPool.softLabel", "切换开始阈值（软线 %）")}
                    htmlFor={`${idPrefix}-id-soft`}
                  >
                    <input
                      id={`${idPrefix}-id-soft`}
                      className="sp-input sp-input--mono"
                      type="text"
                      inputMode="decimal"
                      value={idThresholdDraft.soft}
                      placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                      disabled={saving}
                      aria-invalid={idThresholdCheck && !idThresholdCheck.valid && idThresholdCheck.invalidField !== "hard" ? true : undefined}
                      onChange={(event) =>
                        handleIdentityThresholdInput({ ...idThresholdDraft, soft: event.target.value })
                      }
                    />
                  </Field>
                  <Field
                    label={tr("shared.supplyPool.hardLabel", "切换完毕阈值（硬线 %）")}
                    htmlFor={`${idPrefix}-id-hard`}
                  >
                    <input
                      id={`${idPrefix}-id-hard`}
                      className="sp-input sp-input--mono"
                      type="text"
                      inputMode="decimal"
                      value={idThresholdDraft.hard}
                      placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                      disabled={saving}
                      aria-invalid={idThresholdCheck && !idThresholdCheck.valid && idThresholdCheck.invalidField !== "soft" ? true : undefined}
                      onChange={(event) =>
                        handleIdentityThresholdInput({ ...idThresholdDraft, hard: event.target.value })
                      }
                    />
                  </Field>
                </div>
                {idThresholdCheck && !idThresholdCheck.valid ? (
                  <p className="sp-field-error" role="alert">
                    {idThresholdCheck.message}
                  </p>
                ) : (
                  <p className="sp-field-hint">
                    {tr(
                      "shared.supplyPool.thresholdsHint",
                      "默认留空未启用（0%）。开启后仅作用于周期免费窗口，与消耗付费 Credit 互斥；清空或填 0 保存即恢复关闭。",
                    )}
                  </p>
                )}
              </>
            )}
          </div>

          {orderedEntries.length > 0 && (
            <div className="sp-spool-entry-thresholds">
              <strong className="sp-field-label">
                {tr("shared.supplyPool.entryThresholdsTitle", "单项软硬双阈值覆写")}
              </strong>
              {orderedEntries.map((entry, idx) => {
                const meta = describeSupplyEntry(entry, {
                  targetId: harness.targetId,
                  accountsById,
                  gatewaysById,
                });
                const customDraft = entryThresholdDrafts[entry.id] ?? null;
                const check = entryThresholdChecks[entry.id];
                return (
                  <div key={entry.id} className="sp-spool-entry-th-row">
                    <div className="sp-spool-entry-th-head">
                      <span className="sp-idw-truncate">
                        <strong>{meta.title}</strong>
                      </span>
                      {customDraft === null ? (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={saving}
                          onClick={() => {
                            const empty = { soft: "", hard: "" };
                            setEntryThresholdDrafts((prev) => ({ ...prev, [entry.id]: empty }));
                            commitSupply({
                              ...supply,
                              entryThresholdsOverride: {
                                ...(supply.entryThresholdsOverride ?? {}),
                                [entry.id]: { softThresholdPercent: 0, hardThresholdPercent: 0 },
                              },
                            });
                          }}
                        >
                          {tr("shared.supplyPool.customThreshold", "单项覆写")}
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={saving}
                          onClick={() => {
                            setEntryThresholdDrafts((prev) => ({ ...prev, [entry.id]: null }));
                            const rest = Object.fromEntries(
                              Object.entries(supply.entryThresholdsOverride ?? {}).filter(
                                ([key]) => key !== entry.id,
                              ),
                            );
                            commitSupply({
                              ...supply,
                              entryThresholdsOverride: Object.keys(rest).length > 0 ? rest : undefined,
                            });
                          }}
                        >
                          {tr("shared.supplyPool.restoreInherit", "恢复继承")}
                        </Button>
                      )}
                    </div>
                    {customDraft !== null && (
                      <>
                        <div className="sp-spool-entry-th-inputs">
                          <Field
                            label={tr("shared.supplyPool.softLabel", "切换开始阈值（软线 %）")}
                            htmlFor={`${idPrefix}-id-eth-soft-${idx}`}
                          >
                            <input
                              id={`${idPrefix}-id-eth-soft-${idx}`}
                              className="sp-input sp-input--mono"
                              type="text"
                              inputMode="decimal"
                              value={customDraft.soft}
                              placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                              disabled={saving}
                              aria-invalid={check && !check.valid && check.invalidField !== "hard" ? true : undefined}
                              onChange={(event) =>
                                handleEntryThresholdInput(entry.id, {
                                  ...customDraft,
                                  soft: event.target.value,
                                })
                              }
                            />
                          </Field>
                          <Field
                            label={tr("shared.supplyPool.hardLabel", "切换完毕阈值（硬线 %）")}
                            htmlFor={`${idPrefix}-id-eth-hard-${idx}`}
                          >
                            <input
                              id={`${idPrefix}-id-eth-hard-${idx}`}
                              className="sp-input sp-input--mono"
                              type="text"
                              inputMode="decimal"
                              value={customDraft.hard}
                              placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                              disabled={saving}
                              aria-invalid={check && !check.valid && check.invalidField !== "soft" ? true : undefined}
                              onChange={(event) =>
                                handleEntryThresholdInput(entry.id, {
                                  ...customDraft,
                                  hard: event.target.value,
                                })
                              }
                            />
                          </Field>
                        </div>
                        {check && !check.valid && (
                          <p className="sp-field-error" role="alert">
                            {check.message}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </AdvancedSection>

      <SupplySourceAddDialog
        open={addOpen}
        mode="identity"
        targetId={harness.targetId}
        capabilities={capabilities}
        gateways={gateways}
        accounts={accounts}
        existingEntryIds={existingEntryIds}
        busy={adding}
        onClose={() => setAddOpen(false)}
        onAddEntry={handleAddEntry}
        onRequestAddAccount={onRequestAddAccount}
      />
    </div>
  );
}
