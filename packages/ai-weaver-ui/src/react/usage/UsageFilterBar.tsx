import { useMemo } from "react";
import { tr } from "../../i18n.js";
import { isNativeHarnessAccountId } from "@hikoo-core/ai-law-contracts";
import { formatUsageAccountLabel } from "../account-display.js";
import { useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { Select, type SelectOptionItem } from "../inputs.js";
import type {
  UnifiedUsageFacets,
  UsageActiveFilterChip,
  UsageFilterField,
  UsagePerspective,
} from "./types.js";
import { targetLabel } from "./usage-format.js";
import {
  decodeWorkspaceFilterValue,
  encodeWorkspaceFilterValue,
  getUsagePerspectiveConfig,
  UNATTRIBUTED_SENTINEL,
} from "./usage-options.js";

export interface UsageFilterBarValues {
  workspace: string;
  secretary?: string;
  member: string;
  identity: string;
  account: string;
  target: string;
  model: string;
}

export interface UsageFilterBarProps {
  perspective: UsagePerspective;
  facets: UnifiedUsageFacets | null;
  values: UsageFilterBarValues;
  onChange: (patch: Partial<UsageFilterBarValues>) => void;
  onClearAll: () => void;
  chips: readonly UsageActiveFilterChip[];
  fields?: readonly UsageFilterField[];
}

export function buildUsageFilterOptions(
  facets: UnifiedUsageFacets | null,
  values: UsageFilterBarValues,
) {
  const unattrLabel = tr("shared.usage.unattributed", "未归因");

  const buildWorkspaces = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allWorkspaces", "全部项目组 / 工作区") }];
    let hasUnattributed = false;
    for (const item of facets?.workspaces ?? []) {
      const value = encodeWorkspaceFilterValue(item);
      if (value === UNATTRIBUTED_SENTINEL) {
        hasUnattributed = true;
        continue;
      }
      if (seen.has(value)) continue;
      seen.add(value);
      const label = item.workspaceName || item.workspaceId || item.workspacePath || value;
      const description =
        item.workspacePath && item.workspacePath !== label
          ? item.workspacePath
          : item.workspaceId && item.workspaceId !== label
            ? item.workspaceId
            : undefined;
      opts.push({ value, label, ...(description ? { description } : {}) });
    }
    if (values.workspace && values.workspace !== UNATTRIBUTED_SENTINEL && !seen.has(values.workspace)) {
      const decoded = decodeWorkspaceFilterValue(values.workspace);
      opts.push({ value: values.workspace, label: decoded.workspaceId ?? decoded.workspacePath ?? values.workspace });
    }
    if (hasUnattributed || values.workspace === UNATTRIBUTED_SENTINEL) {
      opts.push({ value: UNATTRIBUTED_SENTINEL, label: unattrLabel });
    }
    return opts;
  };

  const buildSecretaries = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allSecretaries", "全部秘书") }];
    const currentSec = values.secretary ?? "";
    let hasUnattributed = false;
    for (const item of facets?.secretaries ?? []) {
      if (!item.secretaryId || item.secretaryId === UNATTRIBUTED_SENTINEL) {
        hasUnattributed = true;
        continue;
      }
      if (seen.has(item.secretaryId)) continue;
      seen.add(item.secretaryId);
      const label = item.secretaryName || item.secretaryId;
      const description = item.secretaryId !== label ? item.secretaryId : undefined;
      opts.push({ value: item.secretaryId, label, ...(description ? { description } : {}) });
    }
    if (currentSec && currentSec !== UNATTRIBUTED_SENTINEL && !seen.has(currentSec)) {
      opts.push({ value: currentSec, label: currentSec });
    }
    if (hasUnattributed || currentSec === UNATTRIBUTED_SENTINEL) {
      opts.push({ value: UNATTRIBUTED_SENTINEL, label: unattrLabel });
    }
    return opts;
  };

  const buildMembers = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allMembers", "全部成员") }];
    const wsScope = decodeWorkspaceFilterValue(values.workspace);
    const hasWsScope =
      Boolean(wsScope.workspaceId && wsScope.workspaceId !== UNATTRIBUTED_SENTINEL) ||
      Boolean(wsScope.workspacePath && wsScope.workspacePath !== UNATTRIBUTED_SENTINEL);
    let hasUnattributed = false;
    for (const item of facets?.members ?? []) {
      if (hasWsScope) {
        const wsMatch =
          (wsScope.workspaceId !== undefined && item.workspaceId === wsScope.workspaceId) ||
          (wsScope.workspacePath !== undefined && item.workspacePath === wsScope.workspacePath);
        if (!wsMatch) continue;
      }
      if (!item.memberId || item.memberId === UNATTRIBUTED_SENTINEL) {
        hasUnattributed = true;
        continue;
      }
      if (seen.has(item.memberId)) continue;
      seen.add(item.memberId);
      const label = item.memberName || item.memberId;
      const description = item.memberId !== label ? item.memberId : undefined;
      opts.push({ value: item.memberId, label, ...(description ? { description } : {}) });
    }
    if (values.member && values.member !== UNATTRIBUTED_SENTINEL && !seen.has(values.member)) {
      opts.push({ value: values.member, label: values.member });
    }
    if (hasUnattributed || values.member === UNATTRIBUTED_SENTINEL) {
      opts.push({ value: UNATTRIBUTED_SENTINEL, label: unattrLabel });
    }
    return opts;
  };

  const buildIdentities = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allIdentities", "全部身份") }];
    let hasUnattributed = false;
    for (const item of facets?.identities ?? []) {
      if (!item.identityId || item.identityId === UNATTRIBUTED_SENTINEL) {
        hasUnattributed = true;
        continue;
      }
      if (seen.has(item.identityId)) continue;
      seen.add(item.identityId);
      const label = item.identityName || item.identityId;
      opts.push({ value: item.identityId, label });
    }
    if (values.identity && values.identity !== UNATTRIBUTED_SENTINEL && !seen.has(values.identity)) {
      opts.push({ value: values.identity, label: values.identity });
    }
    if (hasUnattributed || values.identity === UNATTRIBUTED_SENTINEL) {
      opts.push({ value: UNATTRIBUTED_SENTINEL, label: unattrLabel });
    }
    return opts;
  };

  const buildAccounts = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allAccounts", "全部账号") }];
    let hasUnattributed = false;
    for (const item of facets?.accounts ?? []) {
      if (!item.accountId || item.accountId === UNATTRIBUTED_SENTINEL) {
        hasUnattributed = true;
        continue;
      }
      if (seen.has(item.accountId)) continue;
      seen.add(item.accountId);
      const label = formatUsageAccountLabel(item.accountId, item.accountLabel);
      const description = item.accountId !== label && !isNativeHarnessAccountId(item.accountId) ? item.accountId : undefined;
      opts.push({ value: item.accountId, label, ...(description ? { description } : {}) });
    }
    if (values.account && values.account !== UNATTRIBUTED_SENTINEL && !seen.has(values.account)) {
      opts.push({ value: values.account, label: formatUsageAccountLabel(values.account) });
    }
    if (hasUnattributed || values.account === UNATTRIBUTED_SENTINEL) {
      opts.push({ value: UNATTRIBUTED_SENTINEL, label: unattrLabel });
    }
    return opts;
  };

  const buildTargets = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allTargets", "全部引擎") }];
    for (const targetId of facets?.targets ?? []) {
      if (!targetId || seen.has(targetId)) continue;
      seen.add(targetId);
      const label = targetLabel(targetId);
      opts.push({ value: targetId, label });
    }
    if (values.target && !seen.has(values.target)) {
      opts.push({ value: values.target, label: targetLabel(values.target) });
    }
    return opts;
  };

  const buildModels = (): SelectOptionItem[] => {
    const seen = new Set<string>();
    const opts: SelectOptionItem[] = [{ value: "", label: tr("shared.usage.filter.allModels", "全部模型") }];
    for (const m of facets?.models ?? []) {
      if (!m || seen.has(m)) continue;
      seen.add(m);
      opts.push({ value: m, label: m });
    }
    if (values.model && !seen.has(values.model)) {
      opts.push({ value: values.model, label: values.model });
    }
    return opts;
  };

  return {
    workspaces: buildWorkspaces(),
    secretaries: buildSecretaries(),
    members: buildMembers(),
    identities: buildIdentities(),
    accounts: buildAccounts(),
    targets: buildTargets(),
    models: buildModels(),
  };
}

export function buildActiveFilterChips(
  facets: UnifiedUsageFacets | null,
  values: UsageFilterBarValues,
  onClearField: (field: keyof UsageFilterBarValues) => void,
): UsageActiveFilterChip[] {
  const options = buildUsageFilterOptions(facets, values);
  const chips: UsageActiveFilterChip[] = [];
  if (values.workspace) {
    const opt = options.workspaces.find((o) => o.value === values.workspace);
    chips.push({
      key: "workspace",
      label: tr("shared.usage.filter.chipWorkspace", "项目组 / 工作区：{name}", { name: opt?.label ?? values.workspace }),
      onClear: () => onClearField("workspace"),
    });
  }
  if (values.secretary) {
    const opt = options.secretaries.find((o) => o.value === values.secretary);
    chips.push({
      key: "secretary",
      label: tr("shared.usage.filter.chipSecretary", "秘书：{name}", { name: opt?.label ?? values.secretary }),
      onClear: () => onClearField("secretary"),
    });
  }
  if (values.member) {
    const opt = options.members.find((o) => o.value === values.member);
    chips.push({
      key: "member",
      label: tr("shared.usage.filter.chipMember", "成员：{name}", { name: opt?.label ?? values.member }),
      onClear: () => onClearField("member"),
    });
  }
  if (values.identity) {
    const opt = options.identities.find((o) => o.value === values.identity);
    chips.push({
      key: "identity",
      label: tr("shared.usage.filter.chipIdentity", "身份：{name}", { name: opt?.label ?? values.identity }),
      onClear: () => onClearField("identity"),
    });
  }
  if (values.account) {
    const opt = options.accounts.find((o) => o.value === values.account);
    chips.push({
      key: "account",
      label: tr("shared.usage.filter.chipAccount", "账号：{name}", { name: opt?.label ?? values.account }),
      onClear: () => onClearField("account"),
    });
  }
  if (values.target) {
    chips.push({
      key: "target",
      label: tr("shared.usage.filter.chipTarget", "引擎：{name}", { name: targetLabel(values.target) }),
      onClear: () => onClearField("target"),
    });
  }
  if (values.model) {
    chips.push({
      key: "model",
      label: tr("shared.usage.filter.chipModel", "模型：{name}", { name: values.model }),
      onClear: () => onClearField("model"),
    });
  }
  return chips;
}

export function UsageFilterBar({
  perspective,
  facets,
  values,
  onChange,
  onClearAll,
  chips,
  fields,
}: UsageFilterBarProps) {
  const locale = useUiLocale();
  const visibleFields = fields ?? getUsagePerspectiveConfig(perspective).filterFields;
  const options = useMemo(
    () => buildUsageFilterOptions(facets, values),
    [facets, locale, values],
  );

  const fieldMeta: Record<
    UsageFilterField,
    { label: string; value: string; options: SelectOptionItem[]; onSelect: (next: string) => void }
  > = {
    workspace: {
      label: tr("shared.usage.filter.workspaceLabel", "项目组 / 工作区"),
      value: values.workspace,
      options: options.workspaces,
      onSelect: (workspace) => onChange({ workspace }),
    },
    secretary: {
      label: tr("shared.usage.filter.secretaryLabel", "秘书"),
      value: values.secretary ?? "",
      options: options.secretaries,
      onSelect: (secretary) => onChange({ secretary }),
    },
    member: {
      label: tr("shared.usage.filter.memberLabel", "成员"),
      value: values.member,
      options: options.members,
      onSelect: (member) => onChange({ member }),
    },
    identity: {
      label: tr("shared.usage.filter.identityLabel", "身份"),
      value: values.identity,
      options: options.identities,
      onSelect: (identity) => onChange({ identity }),
    },
    account: {
      label: tr("shared.usage.filter.accountLabel", "官方账号"),
      value: values.account,
      options: options.accounts,
      onSelect: (account) => onChange({ account }),
    },
    target: {
      label: tr("shared.usage.filter.targetLabel", "引擎"),
      value: values.target,
      options: options.targets,
      onSelect: (target) => onChange({ target }),
    },
    model: {
      label: tr("shared.usage.filter.modelLabel", "模型"),
      value: values.model,
      options: options.models,
      onSelect: (model) => onChange({ model }),
    },
  };

  const hasActiveFilters = chips.length > 0;

  return (
    <div
      className="sp-usage-filter-bar"
      role="region"
      aria-label={tr("shared.usage.filter.aria", "多维筛选")}
      data-testid="usage-filter-bar"
    >
      <div className="sp-usage-filter-selects">
        {visibleFields.map((field) => {
          const item = fieldMeta[field];
          const isEmptyFilter = item.options.length <= 1 && !item.value;
          return (
            <div className="sp-usage-filter-item" key={field}>
              <span className="sp-usage-filter-label">{item.label}</span>
              <Select
                size="small"
                ariaLabel={item.label}
                value={item.value}
                options={item.options}
                disabled={isEmptyFilter}
                searchable={item.options.length > 8}
                onChange={item.onSelect}
              />
            </div>
          );
        })}
        {hasActiveFilters && (
          <Button
            size="small"
            variant="quiet"
            className="sp-usage-filter-clear"
            data-action="clear-usage-filters"
            onClick={onClearAll}
          >
            {tr("shared.usage.filter.clear", "清空筛选")}
          </Button>
        )}
      </div>

      {hasActiveFilters && (
        <div className="sp-usage-filter-chips">
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="sp-usage-filter-chip"
              title={tr("shared.usage.filter.removeChip", "移除筛选：{label}", { label: chip.label })}
              aria-label={tr("shared.usage.filter.removeChip", "移除筛选：{label}", { label: chip.label })}
              onClick={chip.onClear}
            >
              <span className="sp-usage-filter-chip-text">{chip.label}</span>
              <span className="sp-usage-filter-chip-x" aria-hidden="true">×</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
