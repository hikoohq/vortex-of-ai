import { memo, useMemo } from "react";
import {
  normalizeQuotaBuckets,
  type HarnessAccountSummary,
  type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { originBadgeLabel } from "../asset-origin.js";
import { AvatarBadge } from "../avatar-badge.js";
import { useUiLocale } from "../bridge.js";
import type { HarnessEntry } from "../harness-manager.js";
import { QuotaInlineBadge, type QuotaDisplaySnapshot } from "../quota-components/index.js";
import {
  accountQuotaToDisplaySnapshot,
  quotaToDisplaySnapshot,
  type buildAccountPoolView,
} from "./account-pool-view.js";
import {
  describeIdentityOverrides,
  getIdentitySupplyMode,
  identityIssueTone,
  isIdentityPendingSetup,
  partitionSidebarOverrideChips,
  readIdentityAccountId,
  readIdentityAccountPool,
  type EffectiveHarnessCapabilities,
  type IdentityGatewaySummary,
  type IdentityLaunchRequest,
  type IdentityWorkbenchItem,
} from "./model.js";

export interface IdentityTreeRowProps {
  item: IdentityWorkbenchItem;
  /** The engine this identity derives from; null while it is missing or not chosen. */
  harness: HarnessEntry | null;
  capabilities?: EffectiveHarnessCapabilities;
  /** The fixed account, gateway or account pool that supplies this identity. */
  account?: HarnessAccountSummary;
  gateway?: IdentityGatewaySummary;
  pool?: ReturnType<typeof buildAccountPoolView>;
  /** Quota of the gateway or of the engine itself; a fixed account brings its own. */
  quota?: UnifiedQuotaSnapshot | null;
  /** Resolved active or previewed supply pool binding (source label + live quota snapshot for `5H 80%`). */
  resolvedSupply?: {
    sourceLabel: string;
    sourceKind: "harness" | "account" | "gateway" | "pool";
    snapshot: QuotaDisplaySnapshot | null;
    fullSnapshot?: QuotaDisplaySnapshot | null;
    lockedModelId?: string | null;
  } | null;
  accountsLoaded: boolean;
  nowMs: number;
  selected: boolean;
  launchBlocked: boolean;
  onSelect: (identityId: string) => void;
  onQuickLaunch: (request: IdentityLaunchRequest) => void;
}

/** One derived identity. It gets only its own data, so a change elsewhere in the tree does not redraw it. */
export const IdentityTreeRow = memo(function IdentityTreeRow({
  item,
  harness,
  capabilities,
  account,
  gateway,
  pool,
  quota = null,
  resolvedSupply = null,
  accountsLoaded,
  nowMs,
  selected,
  launchBlocked,
  onSelect,
  onQuickLaunch,
}: IdentityTreeRowProps) {
  const locale = useUiLocale();
  const id = item.ref.identity ?? item.id;
  const { visible, folded, foldedTitle } = useMemo(() => {
    void locale;
    return partitionSidebarOverrideChips(
      describeIdentityOverrides(
        item,
        new Map(account ? [[account.id, account]] : []),
        new Map(gateway ? [[gateway.id, gateway]] : []),
        { harness, capabilities, lockedModelId: resolvedSupply?.lockedModelId },
      ),
    );
  }, [account, capabilities, gateway, harness, item, locale, resolvedSupply?.lockedModelId]);
  const pendingSetup = isIdentityPendingSetup(item);
  const launchDisabled = pendingSetup || launchBlocked;

  return (
    <div
      className={`sp-idw-derived-row${selected ? " is-selected" : ""}`}
      role="treeitem"
      aria-selected={selected}
      data-tree-node={`identity:${id}`}
    >
      <button type="button" className="sp-idw-derived-select" onClick={() => onSelect(id)}>
        <AvatarBadge
          src={item.avatar || undefined}
          name={item.name}
          size="s"
          tone="seal"
          status={item.issues.length > 0 ? identityIssueTone(item.issues) : undefined}
        />
        <span className="sp-idw-node-copy">
          <span className="sp-idw-node-title-row">
            <span className="sp-idw-node-title" title={item.name}>
              {item.name}
            </span>
            <span
              className={`sp-idw-origin-pill ${item.fromMarket ? "is-market" : "is-local"}`}
              title={originBadgeLabel({ fromMarket: item.fromMarket })}
            >
              {originBadgeLabel({ fromMarket: item.fromMarket })}
            </span>
          </span>
          <span className="sp-idw-override-row">
            {visible.length > 0 ? (
              <>
                {visible.map((chip, idx) => (
                  <span
                    key={`${chip.key}-${idx}`}
                    className={`sp-idw-chip is-${chip.tone} is-${chip.key}`}
                    data-override-chip={chip.key}
                    title={chip.title ?? chip.label}
                  >
                    {chip.label}
                  </span>
                ))}
                {folded.length > 0 && (
                  <span
                    className="sp-idw-chip is-default is-overflow"
                    data-override-overflow={folded.length}
                    title={foldedTitle}
                    aria-label={foldedTitle}
                  >
                    +{folded.length}
                  </span>
                )}
              </>
            ) : (
              <span className="sp-idw-inherit-hint">{tr("shared.identity.inheritsAll", "继承基类默认")}</span>
            )}
          </span>
          <SupplyQuotaBadge
            item={item}
            account={account}
            pool={pool}
            quota={quota}
            resolvedSupply={resolvedSupply}
            accountsLoaded={accountsLoaded}
            nowMs={nowMs}
          />
        </span>
      </button>

      <div className="sp-idw-row-end">
        <button
          type="button"
          className="sp-idw-mini-btn"
          disabled={launchDisabled}
          title={
            pendingSetup
              ? tr("shared.identity.pendingLaunchHint", "该身份尚未绑定本机 AI 引擎，请先选择基类引擎并保存。")
              : launchBlocked
                ? tr("shared.identity.entranceDirtyHint", "基类、供给方式或执行权限存在未保存改动，请先保存后再启动。")
                : tr("shared.identity.quickLaunch", "快捷启动")
          }
          aria-label={tr("shared.identity.quickLaunchAria", "启动 {name}", { name: item.name })}
          onClick={(event) => {
            event.stopPropagation();
            if (launchDisabled) return;
            onQuickLaunch({
              ref: { identity: id },
              identityName: item.name,
              harnessId: harness?.id ?? item.harnessId,
            });
          }}
        >
          <svg className="sp-idw-ico" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5 3.5l7 4.5-7 4.5V3.5z" fill="currentColor" stroke="none" />
          </svg>
        </button>
      </div>
    </div>
  );
});

function SupplyQuotaBadge({
  item,
  account,
  pool,
  quota,
  resolvedSupply,
  accountsLoaded,
  nowMs,
}: Pick<IdentityTreeRowProps, "item" | "account" | "pool" | "quota" | "resolvedSupply" | "accountsLoaded" | "nowMs">) {
  if (resolvedSupply) {
    return (
      <QuotaInlineBadge
        mode="single"
        snapshot={resolvedSupply.snapshot}
        fullSnapshot={resolvedSupply.fullSnapshot ?? null}
        omitBucketPrefix
        showSourceBadge
        sourceKind={resolvedSupply.sourceKind}
        sourceLabel={resolvedSupply.sourceLabel}
        emptyLabel={resolvedSupply.sourceLabel}
        hideWhenEmpty={!resolvedSupply.snapshot && !resolvedSupply.sourceLabel}
        focusable={false}
        hoverSummaryTitle={`${item.name} · ${resolvedSupply.sourceLabel}`}
        className="sp-idw-quota-badge is-resolved-supply"
      />
    );
  }
  const mode = getIdentitySupplyMode(item);
  if (mode === "account" && readIdentityAccountPool(item.document, item.accountPool)) {
    if (pool && pool.inlineItems.length > 0) {
      return (
        <QuotaInlineBadge
          mode="pool"
          items={pool.inlineItems}
          omitBucketPrefix
          showSourceBadge
          sourceKind="pool"
          focusable={false}
          hoverSummaryTitle={`${item.name} · ${tr("shared.quota.inline.poolTitle", "顺序池状态")}`}
          className="sp-idw-quota-badge"
        />
      );
    }
    return (
      <QuotaInlineBadge
        mode="single"
        snapshot={null}
        emptyLabel={
          accountsLoaded
            ? tr("shared.identity.override.accountPool", "账号 · 顺序池")
            : tr("shared.quota.loadingShort", "额度载入中…")
        }
        showSourceBadge
        sourceKind="pool"
        focusable={false}
        className="sp-idw-quota-badge"
      />
    );
  }
  const buckets = mode === "gateway" ? undefined : normalizeQuotaBuckets(item.quotaBuckets);
  const fixed = mode === "account" && readIdentityAccountId(item.document) ? account : undefined;
  const ownQuota = fixed ? fixed.quota : quota;
  return (
    <QuotaInlineBadge
      mode="single"
      snapshot={
        fixed
          ? accountQuotaToDisplaySnapshot(fixed, undefined, nowMs, buckets)
          : quotaToDisplaySnapshot(ownQuota, nowMs, buckets)
      }
      fullSnapshot={ownQuota ? quotaToDisplaySnapshot(ownQuota, nowMs) : null}
      omitBucketPrefix
      showSourceBadge
      sourceKind={
        mode === "gateway" ? "gateway" : mode === "account" && fixed?.isNative !== true ? "account" : "harness"
      }
      hideWhenEmpty
      focusable={false}
      hoverSummaryTitle={item.name}
      className="sp-idw-quota-badge"
    />
  );
}
