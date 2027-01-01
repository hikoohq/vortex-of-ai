import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  normalizePoolThresholds,
  thresholdsEnabled,
  type HarnessAccountsChangedEvent,
  type HarnessAccountSummary,
  type HarnessSupplyPoolDocument,
  type SoftHardThresholds,
  type SupplyIdentityOverride,
  type SupplyPoolCandidate,
  type SupplyPoolEntry,
  type SupplyPoolResolveResult,
  type SupplyPoolStrategy,
  type SupplyPoolsGetResult,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { AdvancedSection, type AdvancedSummaryItem } from "../advanced-section.js";
import { useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import { ConfigSectionCard } from "../config-card.js";
import { Button, Notice, StatusBadge } from "../controls.js";
import { formatVortexError } from "../errors.js";
import type { HarnessEntry } from "../harness-manager.js";
import { HelpTip } from "../help-tip.js";
import { Field, Select, type SelectOptionItem } from "../inputs.js";
import { usePaperToast } from "../paper-toast.js";
import { PopoverPortal, useAnchoredPopover } from "../popover.js";
import { QuotaInlineBadge } from "../quota-components/index.js";
import type { EffectiveHarnessCapabilities, IdentityGatewaySummary } from "./model.js";
import {
  buildReverseOverridesSummary,
  buildSupplyPoolAccountsSyncKey,
  describeSupplyEntry,
  formatSupplyStrategyLabel,
  formatThresholdsSummaryChip,
  isNativeSupplyEntry,
  normalizePoolPolicyForSave,
  reorderSupplyEntries,
  resolveSupplyEntryQuotaSnapshot,
  thresholdsToDraft,
  validateThresholdDraft,
  type SupplyThresholdDraft,
} from "./supply-pool-model.js";
import { SupplySourceAddDialog, type AddSupplyEntryInput } from "./SupplySourceAddDialog.js";

export interface HarnessSupplyPoolPanelProps {
  harness: HarnessEntry;
  harnessQuota?: UnifiedQuotaSnapshot | null;
  capabilities?: EffectiveHarnessCapabilities;
  accounts: readonly HarnessAccountSummary[];
  gateways: readonly IdentityGatewaySummary[];
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot>;
  onSelectDerived: (identityId: string) => void;
  onRequestAddAccount?: () => void;
  onChanged?: () => void;
}

interface DragState {
  entryId: string;
  fromIndex: number;
  overIndex: number;
}

type EntryThresholdDraftMap = Record<string, SupplyThresholdDraft | null>;

function buildEntryThresholdDrafts(entries: readonly SupplyPoolEntry[]): EntryThresholdDraftMap {
  const out: EntryThresholdDraftMap = {};
  for (const entry of entries) {
    out[entry.id] = entry.thresholds ? thresholdsToDraft(entry.thresholds) : null;
  }
  return out;
}

export function HarnessSupplyPoolPanel({
  harness,
  harnessQuota,
  capabilities,
  accounts,
  gateways,
  gatewayQuotasById,
  onSelectDerived,
  onRequestAddAccount,
  onChanged,
}: HarnessSupplyPoolPanelProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();

  const [pool, setPool] = useState<HarnessSupplyPoolDocument | null>(null);
  const [overrides, setOverrides] = useState<SupplyIdentityOverride[]>([]);
  const [diagnostics, setDiagnostics] = useState<SupplyPoolsGetResult["diagnostics"]>([]);
  const [candidatesById, setCandidatesById] = useState<Map<string, SupplyPoolCandidate>>(new Map());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  // Advanced section policy + thresholds draft (blank by default — NEVER 20/5).
  const [strategyDraft, setStrategyDraft] = useState<SupplyPoolStrategy>("priority");
  const [poolThresholdDraft, setPoolThresholdDraft] = useState<SupplyThresholdDraft>({ soft: "", hard: "" });
  const [entryThresholdDrafts, setEntryThresholdDrafts] = useState<EntryThresholdDraftMap>({});

  // IDE reverse-override popover state (null = closed, "" = all identities, entryId = entry-scoped).
  const [overrideFilterEntryId, setOverrideFilterEntryId] = useState<string | null>(null);
  const overridePopoverOpen = overrideFilterEntryId !== null;
  const {
    anchorRef: overrideAnchorRef,
    popoverRef: overridePopoverRef,
    place: placeOverridePopover,
  } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    overridePopoverOpen,
    () => setOverrideFilterEntryId(null),
    { align: "end", matchWidth: false, minWidth: 320, maxWidth: 420 },
  );

  useLayoutEffect(() => {
    if (overridePopoverOpen) placeOverridePopover();
  }, [overrideFilterEntryId, overridePopoverOpen, placeOverridePopover]);

  // Pointer drag state isolated strictly to drag handles.
  const listRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);

  const loadSeqRef = useRef(0);

  const syncPolicyDraftFromPool = useCallback((doc: HarnessSupplyPoolDocument) => {
    const normalized = normalizePoolThresholds(doc.policy);
    setStrategyDraft(doc.policy.strategy ?? "priority");
    setPoolThresholdDraft(thresholdsToDraft(normalized));
    setEntryThresholdDrafts(buildEntryThresholdDrafts(doc.entries));
  }, []);

  const loadPool = useCallback(
    async (syncDraft = true) => {
      if (!bridge) return;
      const seq = ++loadSeqRef.current;
      try {
        const res = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.get", {
          targetId: harness.targetId,
        });
        if (seq !== loadSeqRef.current) return;
        if (!res || !res.pool || !Array.isArray(res.pool.entries)) {
          setPool(null);
          return;
        }
        setPool(res.pool);
        setOverrides(Array.isArray(res.overrides) ? res.overrides : []);
        setDiagnostics(Array.isArray(res.diagnostics) ? res.diagnostics : []);
        if (syncDraft) syncPolicyDraftFromPool(res.pool);
      } catch {
        if (seq !== loadSeqRef.current) return;
        setPool(null);
        return;
      }

      try {
        const resolved = await bridge.invoke<SupplyPoolResolveResult>("supplyPools.resolve", {
          ref: { harness: harness.id },
          callerScope: "human",
          advanceCursor: false,
        });
        if (seq !== loadSeqRef.current) return;
        if (resolved && Array.isArray(resolved.candidates)) {
          setCandidatesById(new Map(resolved.candidates.map((c) => [c.entry.id, c])));
        }
      } catch {
        // Preview resolution is best-effort; cached account/gateway quotas remain visible.
      }
    },
    [bridge, harness.id, harness.targetId, syncPolicyDraftFromPool],
  );

  const accountsKey = useMemo(
    () => buildSupplyPoolAccountsSyncKey(accounts),
    [accounts],
  );
  const prevAccountsKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setPool(null);
    setOverrides([]);
    setDiagnostics([]);
    setCandidatesById(new Map());
    prevAccountsKeyRef.current = accountsKey;
    void loadPool(true);
  }, [loadPool]);

  useEffect(() => {
    if (prevAccountsKeyRef.current === accountsKey) return;
    prevAccountsKeyRef.current = accountsKey;
    void loadPool(false);
  }, [accountsKey, loadPool]);

  useUiEvent<{ kind?: string; id?: string }>("opendata.changed", (payload) => {
    if (
      payload?.kind === "supply-pools" ||
      payload?.kind === "identity" ||
      payload?.kind === "gateway"
    ) {
      void loadPool(false);
    }
  });

  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, (payload) => {
    if (!payload?.targetId || payload.targetId === harness.targetId) {
      void loadPool(false);
    }
  });

  const accountsById = useMemo(
    () => new Map(accounts.map((acc) => [acc.id, acc])),
    [accounts],
  );
  const gatewaysById = useMemo(
    () => new Map(gateways.map((gw) => [gw.id, gw])),
    [gateways],
  );

  const reverseSummary = useMemo(() => {
    void locale;
    if (!pool) return null;
    return buildReverseOverridesSummary(pool, overrides, { accountsById, gatewaysById });
  }, [accountsById, gatewaysById, locale, overrides, pool]);

  const existingEntryIds = useMemo(
    () => new Set((pool?.entries ?? []).map((entry) => entry.id)),
    [pool?.entries],
  );

  const poolThresholdCheck = useMemo(
    () => validateThresholdDraft(poolThresholdDraft),
    [poolThresholdDraft],
  );

  const entryThresholdChecks = useMemo(() => {
    const out: Record<string, ReturnType<typeof validateThresholdDraft>> = {};
    for (const [entryId, draft] of Object.entries(entryThresholdDrafts)) {
      if (draft !== null) out[entryId] = validateThresholdDraft(draft);
    }
    return out;
  }, [entryThresholdDrafts]);

  const firstThresholdError = useMemo(() => {
    if (!poolThresholdCheck.valid) return poolThresholdCheck.message;
    for (const check of Object.values(entryThresholdChecks)) {
      if (!check.valid) return check.message;
    }
    return null;
  }, [entryThresholdChecks, poolThresholdCheck]);

  const savedNormalizedPolicy = useMemo(
    () => (pool ? normalizePoolThresholds(pool.policy) : { softThresholdPercent: 0, hardThresholdPercent: 0 }),
    [pool],
  );

  const policyDirty = useMemo(() => {
    if (!pool) return false;
    if (strategyDraft !== (pool.policy.strategy ?? "priority")) return true;
    const savedDraft = thresholdsToDraft(savedNormalizedPolicy);
    if (
      poolThresholdDraft.soft.trim() !== savedDraft.soft.trim() ||
      poolThresholdDraft.hard.trim() !== savedDraft.hard.trim()
    ) {
      return true;
    }
    for (const entry of pool.entries) {
      const current = entryThresholdDrafts[entry.id] ?? null;
      const saved = entry.thresholds ? thresholdsToDraft(entry.thresholds) : null;
      if ((current === null) !== (saved === null)) return true;
      if (
        current &&
        saved &&
        (current.soft.trim() !== saved.soft.trim() || current.hard.trim() !== saved.hard.trim())
      ) {
        return true;
      }
    }
    return false;
  }, [entryThresholdDrafts, pool, poolThresholdDraft, savedNormalizedPolicy, strategyDraft]);

  const advSummaryItems = useMemo<AdvancedSummaryItem[]>(() => {
    void locale;
    const items: AdvancedSummaryItem[] = [];
    if (strategyDraft !== "priority") {
      items.push({ key: "strategy", label: formatSupplyStrategyLabel(strategyDraft) });
    }
    if (poolThresholdCheck.valid && thresholdsEnabled(poolThresholdCheck.value)) {
      items.push({
        key: "thresholds",
        label: formatThresholdsSummaryChip(poolThresholdCheck.value),
      });
    }
    const customEntryCount = Object.values(entryThresholdDrafts).filter((item) => item !== null).length;
    if (customEntryCount > 0) {
      items.push({
        key: "entry-th",
        label: tr("shared.supplyPool.summaryEntryOverrides", "{count} 项独立阈值", {
          count: customEntryCount,
        }),
      });
    }
    return items;
  }, [entryThresholdDrafts, locale, poolThresholdCheck, strategyDraft]);

  const savePoolMutation = useCallback(
    async (
      nextEntries: SupplyPoolEntry[],
      nextPolicy: HarnessSupplyPoolDocument["policy"],
      mutationKey: string,
      successText: string,
      syncDraft = false,
    ) => {
      if (!bridge || !pool) return false;
      setBusyKey(mutationKey);
      try {
        const res = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.save", {
          targetId: harness.targetId,
          entries: nextEntries,
          policy: nextPolicy,
        });
        if (res?.pool) {
          setPool(res.pool);
          setOverrides(Array.isArray(res.overrides) ? res.overrides : []);
          setDiagnostics(Array.isArray(res.diagnostics) ? res.diagnostics : []);
          if (syncDraft) syncPolicyDraftFromPool(res.pool);
        }
        toast.push({ tone: "ok", text: successText });
        onChanged?.();
        void loadPool(false);
        return true;
      } catch (error) {
        toast.push({ tone: "error", text: formatVortexError(error) });
        return false;
      } finally {
        setBusyKey(null);
      }
    },
    [bridge, harness.targetId, loadPool, onChanged, pool, syncPolicyDraftFromPool, toast],
  );

  const handleToggleEnabled = (entry: SupplyPoolEntry, enabled: boolean) => {
    if (!pool || busyKey) return;
    const nextEntries = pool.entries.map((item) =>
      item.id === entry.id ? { ...item, enabled } : item,
    );
    void savePoolMutation(
      nextEntries,
      pool.policy,
      `toggle:${entry.id}`,
      tr("shared.supplyPool.saved", "基类供给池已保存。"),
    );
  };

  const handleReorder = (fromIndex: number, toIndex: number) => {
    if (!pool || busyKey || fromIndex === toIndex) return;
    const nextEntries = reorderSupplyEntries(pool.entries, fromIndex, toIndex);
    void savePoolMutation(
      nextEntries,
      pool.policy,
      "reorder",
      tr("shared.supplyPool.saved", "基类供给池已保存。"),
    );
  };

  const handleRemoveGatewayEntry = (entry: SupplyPoolEntry) => {
    if (!pool || busyKey || entry.kind !== "gateway") return;
    const meta = describeSupplyEntry(entry, {
      targetId: harness.targetId,
      accountsById,
      gatewaysById,
    });
    const nextEntries = pool.entries.filter((item) => item.id !== entry.id);
    void savePoolMutation(
      nextEntries,
      pool.policy,
      `remove:${entry.id}`,
      tr("shared.supplyPool.entryRemoved", "已从基类供给池移除「{name}」。", { name: meta.title }),
      true,
    );
  };

  const handleAddEntry = async (input: AddSupplyEntryInput) => {
    if (!pool || busyKey) return;
    const entry: SupplyPoolEntry =
      input.kind === "account"
        ? { id: `acct:${input.accountId}`, kind: "account", accountId: input.accountId, enabled: true }
        : {
            id: `gw:${input.gatewayId}:${input.lockedModelId}`,
            kind: "gateway",
            gatewayId: input.gatewayId,
            lockedModelId: input.lockedModelId,
            enabled: true,
          };
    const meta = describeSupplyEntry(entry, {
      targetId: harness.targetId,
      accountsById,
      gatewaysById,
    });
    const ok = await savePoolMutation(
      [...pool.entries, entry],
      pool.policy,
      "add",
      tr("shared.supplyPool.entryAdded", "已添加供给源「{name}」。", { name: meta.title }),
      true,
    );
    if (ok) setAddOpen(false);
  };

  const handleSavePolicyAndThresholds = () => {
    if (!pool || busyKey) return;
    if (!poolThresholdCheck.valid) {
      toast.push({ tone: "error", text: poolThresholdCheck.message });
      return;
    }
    const nextEntries: SupplyPoolEntry[] = [];
    for (const entry of pool.entries) {
      const draft = entryThresholdDrafts[entry.id];
      if (draft === undefined || draft === null) {
        const { thresholds: _drop, ...rest } = entry;
        nextEntries.push(rest as SupplyPoolEntry);
      } else {
        const check = validateThresholdDraft(draft);
        if (!check.valid) {
          toast.push({ tone: "error", text: check.message });
          return;
        }
        nextEntries.push({ ...entry, thresholds: check.value });
      }
    }
    const nextPolicy = normalizePoolPolicyForSave(strategyDraft, poolThresholdCheck.value);
    void savePoolMutation(
      nextEntries,
      nextPolicy,
      "policy",
      tr("shared.supplyPool.saved", "基类供给池已保存。"),
      true,
    );
  };

  const handleResetIdentityOverride = async (
    identityId: string,
    identityName: string,
    entryId?: string,
  ) => {
    if (!bridge || busyKey) return;
    setBusyKey(`reset:${identityId}:${entryId ?? "all"}`);
    try {
      const res = await bridge.invoke<SupplyPoolsGetResult>("supplyPools.resetIdentityOverrides", {
        identityId,
        ...(entryId ? { entryId } : {}),
      });
      if (res?.pool) {
        setPool(res.pool);
        setOverrides(Array.isArray(res.overrides) ? res.overrides : []);
        setDiagnostics(Array.isArray(res.diagnostics) ? res.diagnostics : []);
      }
      toast.push({
        tone: "ok",
        text: entryId
          ? tr("shared.supplyPool.resetEntryDone", "已还原「{name}」对该条目的覆写。", { name: identityName })
          : tr("shared.supplyPool.resetDone", "已将「{name}」还原为继承基类。", { name: identityName }),
      });
      onChanged?.();
    } catch (error) {
      toast.push({ tone: "error", text: formatVortexError(error) });
    } finally {
      setBusyKey(null);
    }
  };

  // Drag-and-drop handlers scoped strictly to drag handle buttons
  const computeDropIndex = (clientY: number): number => {
    const container = listRef.current;
    if (!container) return 0;
    const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-spool-row-index]"));
    for (let i = 0; i < nodes.length; i += 1) {
      const rect = nodes[i]!.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) return i;
    }
    return Math.max(0, nodes.length - 1);
  };

  const handleDragPointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    entryId: string,
    index: number,
  ) => {
    if (busyKey || !pool || pool.entries.length < 2) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.preventDefault();
    event.stopPropagation();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events in tests.
    }
    const next: DragState = { entryId, fromIndex: index, overIndex: index };
    dragRef.current = next;
    setDragState(next);
  };

  const handleDragPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = dragRef.current;
    if (!current) return;
    const overIndex = computeDropIndex(event.clientY);
    if (overIndex !== current.overIndex) {
      const updated = { ...current, overIndex };
      dragRef.current = updated;
      setDragState(updated);
    }
  };

  const handleDragPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = dragRef.current;
    if (!current) return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic events.
    }
    dragRef.current = null;
    setDragState(null);
    if (current.fromIndex !== current.overIndex) {
      handleReorder(current.fromIndex, current.overIndex);
    }
  };

  const handleDragKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!pool || busyKey) return;
    if (event.key === "ArrowUp" && index > 0) {
      event.preventDefault();
      handleReorder(index, index - 1);
    } else if (event.key === "ArrowDown" && index < pool.entries.length - 1) {
      event.preventDefault();
      handleReorder(index, index + 1);
    }
  };

  const strategyOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    return [
      { value: "priority", label: formatSupplyStrategyLabel("priority") },
      { value: "free-first", label: formatSupplyStrategyLabel("free-first") },
      { value: "session-round-robin", label: formatSupplyStrategyLabel("session-round-robin") },
    ];
  }, [locale]);

  if (!pool) return null;

  const filteredPopoverEntry =
    overrideFilterEntryId && overrideFilterEntryId !== ""
      ? pool.entries.find((e) => e.id === overrideFilterEntryId) ?? null
      : null;
  const filteredPopoverEntryMeta = filteredPopoverEntry
    ? describeSupplyEntry(filteredPopoverEntry, {
        targetId: harness.targetId,
        accountsById,
        gatewaysById,
      })
    : null;
  const filteredEntryOverrides =
    overrideFilterEntryId && overrideFilterEntryId !== ""
      ? reverseSummary?.byEntryId.get(overrideFilterEntryId) ?? []
      : [];

  return (
    <div className="sp-spool-panel" data-harness-supply-pool={harness.targetId}>
      <ConfigSectionCard
        title={
          <span className="sp-field-label-row">
            <span>{tr("shared.supplyPool.cardTitle", "基类供给池")}</span>
            <HelpTip
              fieldLabel={tr("shared.supplyPool.cardTitle", "基类供给池")}
              content={tr(
                "shared.supplyPool.cardTip",
                "按顺序混排本机原生、托管订阅号与锁定单模型的网关/模型组条目；未覆写的派生身份自动继承本池。",
              )}
            />
          </span>
        }
        count={pool.entries.length}
        actions={
          <div className="sp-spool-head-actions">
            {reverseSummary && reverseSummary.totalIdentities > 0 && (
              <button
                type="button"
                className="sp-spool-override-btn"
                data-supply-overrides-badge={reverseSummary.totalIdentities}
                aria-expanded={overridePopoverOpen && overrideFilterEntryId === ""}
                onClick={(event) => {
                  overrideAnchorRef.current = event.currentTarget;
                  setOverrideFilterEntryId((prev) => (prev === "" ? null : ""));
                }}
              >
                {tr("shared.supplyPool.overriddenBadge", "被 {count} 个身份覆写", {
                  count: reverseSummary.totalIdentities,
                })}
              </button>
            )}
            <Button
              size="small"
              variant="primary"
              data-action="supply-pool-add"
              disabled={Boolean(busyKey)}
              onClick={() => setAddOpen(true)}
            >
              {tr("shared.supplyPool.addSourceBtn", "+ 添加供给源")}
            </Button>
          </div>
        }
      >
        {diagnostics.length > 0 && (
          <Notice
            tone="warn"
            title={tr("shared.supplyPool.diagBannerTitle", "{count} 个旧网关身份待补选锁定模型", {
              count: diagnostics.length,
            })}
            text={
              <>
                <span>
                  {tr(
                    "shared.supplyPool.diagBannerText",
                    "以下旧身份绑定了多模型网关但未指定具体模型，为防止盲猜计费已保留原绑定，请点击补选：",
                  )}
                </span>
                <div className="sp-spool-diag-links">
                  {diagnostics.map((diag) => {
                    const identityLabel =
                      overrides.find((item) => item.identityId === diag.identityId)?.name?.trim() ||
                      harness.usedBy.find((item) => item.id === diag.identityId)?.name?.trim() ||
                      tr("shared.identity.unnamed", "未命名身份");
                    const gatewayLabel =
                      gatewaysById.get(diag.gatewayId)?.name?.trim() ||
                      tr("shared.supplyPool.typeGateway", "网关");
                    return (
                      <Button
                        key={`${diag.identityId}:${diag.gatewayId}`}
                        size="small"
                        variant="quiet"
                        onClick={() => onSelectDerived(diag.identityId)}
                      >
                        {identityLabel} ({gatewayLabel}) ↗
                      </Button>
                    );
                  })}
                </div>
              </>
            }
          />
        )}

        <div
          ref={listRef}
          className="sp-spool-list"
          role="list"
          data-supply-pool-list={harness.targetId}
        >
          {pool.entries.map((entry, index) => {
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
              candidate: candidatesById.get(entry.id) ?? null,
            });
            const rowOverrides = reverseSummary?.byEntryId.get(entry.id) ?? [];
            const isDragging = dragState?.entryId === entry.id;
            const dropPosition =
              dragState && dragState.entryId !== entry.id && dragState.overIndex === index
                ? dragState.fromIndex < index
                  ? "after"
                  : "before"
                : undefined;
            const switchId = `${idPrefix}-en-${index}`;

            return (
              <div
                key={entry.id}
                role="listitem"
                className={[
                  "sp-spool-row",
                  !entry.enabled ? "is-disabled" : "",
                  isDragging ? "is-dragging" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                data-supply-entry-id={entry.id}
                data-spool-row-index={index}
                data-drop-position={dropPosition}
              >
                <button
                  type="button"
                  className="sp-spool-drag-handle"
                  disabled={Boolean(busyKey) || pool.entries.length < 2}
                  aria-label={tr("shared.supplyPool.dragAria", "拖拽调整 {name} 顺序（方向键可上下微调）", {
                    name: meta.title,
                  })}
                  onPointerDown={(event) => handleDragPointerDown(event, entry.id, index)}
                  onPointerMove={handleDragPointerMove}
                  onPointerUp={handleDragPointerUp}
                  onKeyDown={(event) => handleDragKeyDown(event, index)}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="5.5" cy="4" r="1.15" />
                    <circle cx="10.5" cy="4" r="1.15" />
                    <circle cx="5.5" cy="8" r="1.15" />
                    <circle cx="10.5" cy="8" r="1.15" />
                    <circle cx="5.5" cy="12" r="1.15" />
                    <circle cx="10.5" cy="12" r="1.15" />
                  </svg>
                </button>

                <span className="sp-spool-rank sp-mono">#{index + 1}</span>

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
                    {entry.thresholds && (
                      <StatusBadge tone="info" plain>
                        {formatThresholdsSummaryChip(entry.thresholds)}
                      </StatusBadge>
                    )}
                  </div>
                  {(meta.subtitle || rowOverrides.length > 0) && (
                    <div className="sp-spool-sub-line">
                      {meta.subtitle && <span className="sp-idw-truncate">{meta.subtitle}</span>}
                      {rowOverrides.length > 0 && (
                        <button
                          type="button"
                          className="sp-spool-row-override-btn"
                          data-entry-override-count={rowOverrides.length}
                          onClick={(event) => {
                            overrideAnchorRef.current = event.currentTarget;
                            setOverrideFilterEntryId((prev) => (prev === entry.id ? null : entry.id));
                          }}
                        >
                          {tr("shared.supplyPool.overriddenRowBadge", "{count} 身份覆写", {
                            count: rowOverrides.length,
                          })}
                        </button>
                      )}
                    </div>
                  )}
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
                  <span className="sp-spool-row-controls">
                    <label
                      className="sp-switch"
                      htmlFor={switchId}
                      title={
                        entry.enabled
                          ? tr("shared.supplyPool.defaultOn", "默认开")
                          : tr("shared.supplyPool.defaultOff", "默认关")
                      }
                    >
                      <input
                        id={switchId}
                        type="checkbox"
                        role="switch"
                        checked={entry.enabled}
                        disabled={Boolean(busyKey)}
                        aria-label={`${meta.title} · ${
                          entry.enabled
                            ? tr("shared.supplyPool.defaultOn", "默认开")
                            : tr("shared.supplyPool.defaultOff", "默认关")
                        }`}
                        onChange={(event) => handleToggleEnabled(entry, event.target.checked)}
                      />
                    </label>
                    {entry.kind === "gateway" && !isNativeSupplyEntry(entry, harness.targetId) ? (
                      <Button
                        size="small"
                        variant="quiet"
                        iconOnly
                        disabled={Boolean(busyKey)}
                        title={tr("shared.supplyPool.removeEntry", "移出供给池")}
                        aria-label={`${tr("shared.supplyPool.removeEntry", "移出供给池")}: ${meta.title}`}
                        data-action={`supply-remove-${entry.id}`}
                        onClick={() => handleRemoveGatewayEntry(entry)}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                          <path d="M4 4l8 8M12 4l-8 8" />
                        </svg>
                      </Button>
                    ) : (
                      <span className="sp-spool-remove-spacer" aria-hidden="true" />
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        <AdvancedSection
          title={tr("shared.supplyPool.advTitle", "调度策略与软硬双阈值")}
          summaryItems={advSummaryItems}
          dirty={policyDirty}
          hasError={Boolean(firstThresholdError)}
        >
          <div className="sp-spool-adv-body" data-supply-pool-advanced="">
            <Field
              label={tr("shared.supplyPool.strategyLabel", "池调度策略")}
              htmlFor={`${idPrefix}-strategy`}
            >
              <Select
                id={`${idPrefix}-strategy`}
                ariaLabel={tr("shared.supplyPool.strategyLabel", "池调度策略")}
                options={strategyOptions}
                value={strategyDraft}
                disabled={Boolean(busyKey)}
                onChange={(next) => setStrategyDraft(next as SupplyPoolStrategy)}
              />
            </Field>

            <div className="sp-form">
              <div className="sp-spool-threshold-grid">
                <Field
                  label={tr("shared.supplyPool.softLabel", "切换开始阈值（软线 %）")}
                  htmlFor={`${idPrefix}-soft`}
                >
                  <input
                    id={`${idPrefix}-soft`}
                    className="sp-input sp-input--mono"
                    type="text"
                    inputMode="decimal"
                    data-supply-soft-threshold=""
                    value={poolThresholdDraft.soft}
                    placeholder={tr("shared.supplyPool.thresholdPlaceholder", "未启用，按需填写百分比")}
                    disabled={Boolean(busyKey)}
                    aria-invalid={!poolThresholdCheck.valid && poolThresholdCheck.invalidField !== "hard" ? true : undefined}
                    onChange={(event) =>
                      setPoolThresholdDraft((prev) => ({ ...prev, soft: event.target.value }))
                    }
                  />
                </Field>
                <Field
                  label={tr("shared.supplyPool.hardLabel", "切换完毕阈值（硬线 %）")}
                  htmlFor={`${idPrefix}-hard`}
                >
                  <input
                    id={`${idPrefix}-hard`}
                    className="sp-input sp-input--mono"
                    type="text"
                    inputMode="decimal"
                    data-supply-hard-threshold=""
                    value={poolThresholdDraft.hard}
                    placeholder={tr("shared.supplyPool.thresholdPlaceholder", "未启用，按需填写百分比")}
                    disabled={Boolean(busyKey)}
                    aria-invalid={!poolThresholdCheck.valid && poolThresholdCheck.invalidField !== "soft" ? true : undefined}
                    onChange={(event) =>
                      setPoolThresholdDraft((prev) => ({ ...prev, hard: event.target.value }))
                    }
                  />
                </Field>
              </div>
              {!poolThresholdCheck.valid ? (
                <p className="sp-field-error" role="alert" data-supply-threshold-error="">
                  {poolThresholdCheck.message}
                </p>
              ) : (
                <p className="sp-field-hint">
                  {tr(
                    "shared.supplyPool.thresholdsHint",
                    "默认留空未启用（0%）。开启后仅作用于周期免费窗口，与消耗付费 Credit 互斥；清空或填 0 保存即恢复关闭。",
                  )}
                </p>
              )}
            </div>

            {pool.entries.length > 0 && (
              <div className="sp-spool-entry-thresholds">
                <div className="sp-field-label-row">
                  <strong className="sp-field-label">
                    {tr("shared.supplyPool.entryThresholdsTitle", "单项软硬双阈值覆写")}
                  </strong>
                  <HelpTip
                    fieldLabel={tr("shared.supplyPool.entryThresholdsTitle", "单项软硬双阈值覆写")}
                    content={tr(
                      "shared.supplyPool.entryThresholdsHint",
                      "默认继承池级双阈值；切为自定义后可单独设定百分比，或留空（0 / 0）在单项上显式关闭双阈值。",
                    )}
                  />
                </div>
                {pool.entries.map((entry, idx) => {
                  const meta = describeSupplyEntry(entry, {
                    targetId: harness.targetId,
                    accountsById,
                    gatewaysById,
                  });
                  const customDraft = entryThresholdDrafts[entry.id] ?? null;
                  const check = entryThresholdChecks[entry.id];
                  return (
                    <div
                      key={entry.id}
                      className="sp-spool-entry-th-row"
                      data-entry-threshold-row={entry.id}
                    >
                      <div className="sp-spool-entry-th-head">
                        <span className="sp-idw-truncate">
                          <strong>{meta.title}</strong>
                        </span>
                        {customDraft === null ? (
                          <Button
                            size="small"
                            variant="quiet"
                            disabled={Boolean(busyKey)}
                            data-action={`entry-th-customize-${entry.id}`}
                            onClick={() =>
                              setEntryThresholdDrafts((prev) => ({
                                ...prev,
                                [entry.id]: { soft: "", hard: "" },
                              }))
                            }
                          >
                            {tr("shared.supplyPool.customThreshold", "单项覆写")}
                          </Button>
                        ) : (
                          <div className="sp-spool-head-actions">
                            {check?.valid && !thresholdsEnabled(check.value) && (
                              <StatusBadge tone="idle" plain>
                                {tr("shared.supplyPool.explicitDisabledTag", "已单独关闭（0/0）")}
                              </StatusBadge>
                            )}
                            <Button
                              size="small"
                              variant="quiet"
                              disabled={Boolean(busyKey)}
                              data-action={`entry-th-inherit-${entry.id}`}
                              onClick={() =>
                                setEntryThresholdDrafts((prev) => ({
                                  ...prev,
                                  [entry.id]: null,
                                }))
                              }
                            >
                              {tr("shared.supplyPool.restoreInherit", "恢复继承")}
                            </Button>
                          </div>
                        )}
                      </div>
                      {customDraft !== null && (
                        <>
                          <div className="sp-spool-entry-th-inputs">
                            <Field
                              label={tr("shared.supplyPool.softLabel", "切换开始阈值（软线 %）")}
                              htmlFor={`${idPrefix}-eth-soft-${idx}`}
                            >
                              <input
                                id={`${idPrefix}-eth-soft-${idx}`}
                                className="sp-input sp-input--mono"
                                type="text"
                                inputMode="decimal"
                                value={customDraft.soft}
                                placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                                disabled={Boolean(busyKey)}
                                aria-invalid={check && !check.valid && check.invalidField !== "hard" ? true : undefined}
                                onChange={(event) =>
                                  setEntryThresholdDrafts((prev) => ({
                                    ...prev,
                                    [entry.id]: { ...(prev[entry.id] ?? { soft: "", hard: "" }), soft: event.target.value },
                                  }))
                                }
                              />
                            </Field>
                            <Field
                              label={tr("shared.supplyPool.hardLabel", "切换完毕阈值（硬线 %）")}
                              htmlFor={`${idPrefix}-eth-hard-${idx}`}
                            >
                              <input
                                id={`${idPrefix}-eth-hard-${idx}`}
                                className="sp-input sp-input--mono"
                                type="text"
                                inputMode="decimal"
                                value={customDraft.hard}
                                placeholder={tr("shared.supplyPool.thresholdShortPh", "未启用")}
                                disabled={Boolean(busyKey)}
                                aria-invalid={check && !check.valid && check.invalidField !== "soft" ? true : undefined}
                                onChange={(event) =>
                                  setEntryThresholdDrafts((prev) => ({
                                    ...prev,
                                    [entry.id]: { ...(prev[entry.id] ?? { soft: "", hard: "" }), hard: event.target.value },
                                  }))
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

            <div className="sp-spool-adv-actions">
              <Button
                size="small"
                variant="quiet"
                disabled={!policyDirty || Boolean(busyKey)}
                onClick={() => syncPolicyDraftFromPool(pool)}
              >
                {tr("shared.supplyPool.resetPolicyBtn", "重置")}
              </Button>
              <Button
                size="small"
                variant="primary"
                busy={busyKey === "policy"}
                disabled={!policyDirty || Boolean(busyKey) || Boolean(firstThresholdError)}
                data-action="supply-pool-save-policy"
                onClick={handleSavePolicyAndThresholds}
              >
                {tr("shared.supplyPool.savePolicyBtn", "保存策略与阈值")}
              </Button>
            </div>
          </div>
        </AdvancedSection>
      </ConfigSectionCard>

      {overridePopoverOpen && reverseSummary && (
        <PopoverPortal>
          <div
            ref={overridePopoverRef}
            className="sp-spool-popover"
            role="dialog"
            aria-label={tr("shared.supplyPool.overridesTitle", "身份覆写明细")}
            data-supply-overrides-popover=""
          >
            <div className="sp-spool-popover-head">
              <h4 className="sp-spool-popover-title">
                {filteredPopoverEntryMeta
                  ? tr("shared.supplyPool.overridesEntryTitle", "「{name}」的身份覆写", {
                      name: filteredPopoverEntryMeta.title,
                    })
                  : tr("shared.supplyPool.overridesTitle", "身份覆写明细")}
              </h4>
              <Button
                size="small"
                variant="quiet"
                iconOnly
                title={tr("shared.dialog.close", "关闭弹窗")}
                aria-label={tr("shared.dialog.close", "关闭弹窗")}
                onClick={() => setOverrideFilterEntryId(null)}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </Button>
            </div>

            <ul className="sp-spool-popover-list">
              {filteredPopoverEntry
                ? filteredEntryOverrides.map((rec) => (
                    <li key={`${rec.identityId}:${rec.kind}`} className="sp-spool-popover-item">
                      <div className="sp-spool-popover-item-top">
                        <button
                          type="button"
                          className="sp-spool-popover-link"
                          onClick={() => {
                            setOverrideFilterEntryId(null);
                            onSelectDerived(rec.identityId);
                          }}
                        >
                          {rec.identityName}
                        </button>
                        <Button
                          size="small"
                          variant="quiet"
                          busy={busyKey === `reset:${rec.identityId}:${rec.canResetEntry ? filteredPopoverEntry.id : "all"}`}
                          disabled={Boolean(busyKey)}
                          data-action={`reset-override-${rec.identityId}`}
                          onClick={() =>
                            void handleResetIdentityOverride(
                              rec.identityId,
                              rec.identityName,
                              rec.canResetEntry ? filteredPopoverEntry.id : undefined,
                            )
                          }
                        >
                          {rec.canResetEntry
                            ? tr("shared.supplyPool.resetEntryBtn", "还原此项")
                            : tr("shared.supplyPool.resetIdentityBtn", "一键还原为跟随基类")}
                        </Button>
                      </div>
                      <div className="sp-spool-popover-tags">
                        <span className={`sp-spool-popover-tag is-${rec.kind}`}>{rec.detailLabel}</span>
                      </div>
                    </li>
                  ))
                : reverseSummary.identities.map((item) => (
                    <li key={item.identityId} className="sp-spool-popover-item">
                      <div className="sp-spool-popover-item-top">
                        <button
                          type="button"
                          className="sp-spool-popover-link"
                          onClick={() => {
                            setOverrideFilterEntryId(null);
                            onSelectDerived(item.identityId);
                          }}
                        >
                          {item.identityName}
                        </button>
                        <Button
                          size="small"
                          variant="quiet"
                          busy={busyKey === `reset:${item.identityId}:all`}
                          disabled={Boolean(busyKey)}
                          data-action={`reset-override-${item.identityId}`}
                          onClick={() => void handleResetIdentityOverride(item.identityId, item.identityName)}
                        >
                          {tr("shared.supplyPool.resetIdentityBtn", "一键还原为跟随基类")}
                        </Button>
                      </div>
                      <div className="sp-spool-popover-tags">
                        {item.tags.map((tag, idx) => (
                          <span key={`${tag.kind}-${idx}`} className={`sp-spool-popover-tag is-${tag.kind}`}>
                            <span>{tag.label}</span>
                            {tag.entryId && (
                              <button
                                type="button"
                                className="sp-spool-popover-tag-reset"
                                disabled={Boolean(busyKey)}
                                onClick={() =>
                                  void handleResetIdentityOverride(
                                    item.identityId,
                                    item.identityName,
                                    tag.entryId,
                                  )
                                }
                              >
                                {tr("shared.supplyPool.resetEntryBtn", "还原此项")}
                              </button>
                            )}
                          </span>
                        ))}
                      </div>
                    </li>
                  ))}
            </ul>
          </div>
        </PopoverPortal>
      )}

      <SupplySourceAddDialog
        open={addOpen}
        mode="base"
        targetId={harness.targetId}
        capabilities={capabilities}
        gateways={gateways}
        accounts={accounts}
        existingEntryIds={existingEntryIds}
        busy={busyKey === "add"}
        onClose={() => setAddOpen(false)}
        onAddEntry={handleAddEntry}
        onRequestAddAccount={onRequestAddAccount}
      />
    </div>
  );
}
