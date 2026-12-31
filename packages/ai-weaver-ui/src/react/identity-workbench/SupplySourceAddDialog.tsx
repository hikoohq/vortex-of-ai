import { useEffect, useId, useMemo, useState } from "react";
import {
  isLockedSupplyModelId,
  type HarnessAccountSummary,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { formatHarnessAccountDisplayLabel } from "../account-display.js";
import { useUiLocale } from "../bridge.js";
import { Button, Notice, StatusBadge } from "../controls.js";
import { Field, Select, type SelectOptionItem } from "../inputs.js";
import { PaperSegmented, type PaperSegmentedOption } from "../sliding-indicator.js";
import { LightDialog } from "../surfaces.js";
import type { EffectiveHarnessCapabilities, IdentityGatewaySummary } from "./model.js";
import {
  listCompatibleManagedGateways,
  listGatewayLockableModels,
} from "./supply-pool-model.js";

export type AddSupplyEntryInput =
  | { kind: "account"; accountId: string }
  | { kind: "gateway"; gatewayId: string; lockedModelId: string };

export interface SupplySourceAddDialogProps {
  open: boolean;
  mode: "base" | "identity";
  targetId: string;
  capabilities?: EffectiveHarnessCapabilities;
  gateways: readonly IdentityGatewaySummary[];
  accounts: readonly HarnessAccountSummary[];
  existingEntryIds: ReadonlySet<string>;
  busy?: boolean;
  onClose: () => void;
  onAddEntry: (entry: AddSupplyEntryInput) => Promise<void> | void;
  onRequestAddAccount?: () => void;
}

type AddSourceKind = "gateway" | "account";

export function SupplySourceAddDialog({
  open,
  mode,
  targetId,
  capabilities,
  gateways,
  accounts,
  existingEntryIds,
  busy = false,
  onClose,
  onAddEntry,
  onRequestAddAccount,
}: SupplySourceAddDialogProps) {
  const locale = useUiLocale();
  const idPrefix = useId();
  const supportsAccounts = Boolean(capabilities?.identityLogin);

  const compatibleGateways = useMemo(
    () => listCompatibleManagedGateways(gateways, capabilities),
    [capabilities, gateways],
  );
  const availableAccounts = useMemo(
    () =>
      accounts.filter(
        (acc) =>
          acc.targetId === targetId &&
          (mode === "identity" || !existingEntryIds.has(`acct:${acc.id}`)),
      ),
    [accounts, existingEntryIds, mode, targetId],
  );

  const [sourceKind, setSourceKind] = useState<AddSourceKind>("gateway");
  const [gatewayId, setGatewayId] = useState("");
  const [lockedModelId, setLockedModelId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const initialKind: AddSourceKind =
      compatibleGateways.length > 0 || !supportsAccounts ? "gateway" : "account";
    setSourceKind(initialKind);
    const firstGw = compatibleGateways[0];
    setGatewayId(firstGw?.id ?? "");
    const firstModels = listGatewayLockableModels(firstGw);
    setLockedModelId(firstModels.length === 1 ? firstModels[0]! : "");
    setAccountId(availableAccounts[0]?.id ?? "");
  }, [availableAccounts, compatibleGateways, open, supportsAccounts]);

  const selectedGateway = useMemo(
    () => compatibleGateways.find((gw) => gw.id === gatewayId),
    [compatibleGateways, gatewayId],
  );
  const lockableModels = useMemo(
    () => listGatewayLockableModels(selectedGateway),
    [selectedGateway],
  );
  const isSingleModel = lockableModels.length === 1;
  const isGroupWithoutModels = selectedGateway?.entryKind === "group" && lockableModels.length === 0;

  useEffect(() => {
    if (!open || sourceKind !== "gateway") return;
    if (lockableModels.length === 1) {
      setLockedModelId(lockableModels[0]!);
    } else if (lockableModels.length > 1 && !lockableModels.includes(lockedModelId)) {
      setLockedModelId("");
    }
  }, [lockableModels, lockedModelId, open, sourceKind]);

  const gatewayOptions = useMemo<SelectOptionItem[]>(() => {
    void locale;
    return compatibleGateways.map((gw) => {
      const models = listGatewayLockableModels(gw);
      return {
        value: gw.id,
        label: gw.name || gw.id,
        description:
          gw.entryKind === "group"
            ? `${tr("shared.supplyPool.typeGroup", "模型组")} · ${models.length}`
            : tr("shared.supplyPool.typeGateway", "网关"),
      };
    });
  }, [compatibleGateways, locale]);

  const modelOptions = useMemo<SelectOptionItem[]>(
    () =>
      lockableModels.map((modelId) => {
        const entryId = `gw:${gatewayId}:${modelId}`;
        const alreadyInBase = mode === "base" && existingEntryIds.has(entryId);
        return {
          value: modelId,
          label: modelId,
          ...(alreadyInBase ? { description: tr("shared.supplyPool.entryExists", "该供给源已在基类池中。"), disabled: true } : {}),
        };
      }),
    [existingEntryIds, gatewayId, lockableModels, mode],
  );

  const accountOptions = useMemo<SelectOptionItem[]>(
    () =>
      availableAccounts.map((acc) => ({
        value: acc.id,
        label: formatHarnessAccountDisplayLabel(acc),
        ...(acc.accountLabel ? { description: acc.accountLabel } : {}),
      })),
    [availableAccounts],
  );

  const kindOptions = useMemo<readonly PaperSegmentedOption<AddSourceKind>[]>(() => {
    void locale;
    return [
      { value: "gateway", label: tr("shared.supplyPool.sourceKindGateway", "托管网关 / 模型组") },
      { value: "account", label: tr("shared.supplyPool.sourceKindAccount", "官方订阅账号") },
    ];
  }, [locale]);

  const trimmedModel = lockedModelId.trim();
  const candidateGatewayEntryId = gatewayId && trimmedModel ? `gw:${gatewayId}:${trimmedModel}` : "";
  const duplicateInBase = mode === "base" && Boolean(candidateGatewayEntryId && existingEntryIds.has(candidateGatewayEntryId));

  const canSubmit =
    !busy &&
    (sourceKind === "gateway"
      ? Boolean(selectedGateway) &&
        !isGroupWithoutModels &&
        isLockedSupplyModelId(trimmedModel) &&
        !duplicateInBase
      : Boolean(accountId));

  const handleConfirm = async () => {
    if (busy) return;
    setError(null);
    if (sourceKind === "gateway") {
      if (!selectedGateway) return;
      if (!isLockedSupplyModelId(trimmedModel)) {
        setError(tr("shared.supplyPool.errLockedModelRequired", "请选择一个具体的锁定模型（禁止留空或使用 *）。"));
        return;
      }
      if (duplicateInBase) {
        setError(tr("shared.supplyPool.entryExists", "该供给源已在基类池中。"));
        return;
      }
      await onAddEntry({ kind: "gateway", gatewayId: selectedGateway.id, lockedModelId: trimmedModel });
      return;
    }
    if (!accountId) return;
    await onAddEntry({ kind: "account", accountId });
  };

  return (
    <LightDialog
      open={open}
      onClose={onClose}
      size="sm"
      busy={busy}
      title={
        mode === "identity"
          ? tr("shared.supplyPool.addFromIdentityTitle", "为当前身份新增供给源")
          : tr("shared.supplyPool.addDialogTitle", "添加供给源到基类池")
      }
      footer={
        <>
          <Button size="small" disabled={busy} onClick={onClose}>
            {tr("shared.feedback.cancel", "取消")}
          </Button>
          <Button
            size="small"
            variant="primary"
            busy={busy}
            disabled={!canSubmit}
            data-action="supply-add-confirm"
            onClick={() => void handleConfirm()}
          >
            {tr("shared.supplyPool.confirmAdd", "确认添加")}
          </Button>
        </>
      }
    >
      <div className="sp-form" data-supply-add-dialog={mode}>
        {mode === "identity" && (
          <Notice
            tone="info"
            quiet
            text={tr(
              "shared.supplyPool.addFromIdentityHint",
              "新增条目会归入基类池（默认关）并在当前身份开启，保存后生效，不影响其他身份。",
            )}
          />
        )}

        {supportsAccounts && (
          <Field label={tr("shared.supplyPool.sourceKindLabel", "供给源类型")}>
            <PaperSegmented<AddSourceKind>
              idPrefix={`${idPrefix}-kind`}
              fullWidth
              ariaLabel={tr("shared.supplyPool.sourceKindLabel", "供给源类型")}
              options={kindOptions}
              value={sourceKind}
              onChange={(next) => {
                setSourceKind(next);
                setError(null);
              }}
            />
          </Field>
        )}

        {sourceKind === "gateway" ? (
          compatibleGateways.length === 0 ? (
            <Notice
              tone="info"
              text={tr(
                "shared.supplyPool.noCompatibleGateways",
                "暂无与当前引擎协议兼容的托管网关或模型组（外部直连网关不纳入基类锁定池）。",
              )}
            />
          ) : (
            <>
              <Field
                label={tr("shared.supplyPool.pickGateway", "选择网关或模型组")}
                htmlFor={`${idPrefix}-gw`}
                required
              >
                <Select
                  id={`${idPrefix}-gw`}
                  ariaLabel={tr("shared.supplyPool.pickGateway", "选择网关或模型组")}
                  placeholder={tr("shared.supplyPool.pickGatewayPh", "选择兼容协议的托管网关或模型组…")}
                  options={gatewayOptions}
                  value={gatewayId}
                  onChange={(nextGw) => {
                    setGatewayId(nextGw);
                    const nextModels = listGatewayLockableModels(
                      compatibleGateways.find((gw) => gw.id === nextGw),
                    );
                    setLockedModelId(nextModels.length === 1 ? nextModels[0]! : "");
                    setError(null);
                  }}
                />
              </Field>

              {selectedGateway && (
                <Field
                  label={tr("shared.supplyPool.pickLockedModel", "锁定单一模型")}
                  htmlFor={`${idPrefix}-model`}
                  required
                  error={
                    duplicateInBase
                      ? tr("shared.supplyPool.entryExists", "该供给源已在基类池中。")
                      : error ?? undefined
                  }
                  hint={tr(
                    "shared.supplyPool.lockedModelHint",
                    "每条网关供给源严格锁定 1 个具体模型；如需同模型组的其他模型，可再次添加并选择另一个模型。",
                  )}
                >
                  {isSingleModel ? (
                    <div className="sp-spool-locked-model-box" data-auto-locked-model={lockableModels[0]}>
                      <span className="sp-mono">{lockableModels[0]}</span>
                      <StatusBadge tone="ok" plain>
                        {tr("shared.supplyPool.autoLockedModel", "仅暴露 1 个模型，已自动锁定：{model}", {
                          model: lockableModels[0]!,
                        })}
                      </StatusBadge>
                    </div>
                  ) : isGroupWithoutModels ? (
                    <Notice
                      tone="warn"
                      text={tr(
                        "shared.supplyPool.noExposedModels",
                        "该模型组暂无暴露的虚拟模型，请先前往「网关」配置虚拟模型。",
                      )}
                    />
                  ) : lockableModels.length > 1 ? (
                    <Select
                      id={`${idPrefix}-model`}
                      ariaLabel={tr("shared.supplyPool.pickLockedModel", "锁定单一模型")}
                      placeholder={tr("shared.supplyPool.pickLockedModelPh", "请选择要锁定的具体模型…")}
                      options={modelOptions}
                      value={lockedModelId}
                      onChange={(next) => {
                        setLockedModelId(next);
                        setError(null);
                      }}
                    />
                  ) : (
                    <input
                      id={`${idPrefix}-model`}
                      className="sp-input sp-input--mono"
                      value={lockedModelId}
                      placeholder={tr("shared.supplyPool.lockedModelManualPh", "输入要锁定的具体模型 ID（禁止 *）")}
                      onChange={(event) => {
                        setLockedModelId(event.target.value);
                        setError(null);
                      }}
                    />
                  )}
                </Field>
              )}
            </>
          )
        ) : (
          <>
            {availableAccounts.length > 0 ? (
              <Field
                label={tr("shared.supplyPool.pickAccount", "选择已有订阅账号")}
                htmlFor={`${idPrefix}-acc`}
                required
              >
                <Select
                  id={`${idPrefix}-acc`}
                  ariaLabel={tr("shared.supplyPool.pickAccount", "选择已有订阅账号")}
                  placeholder={tr("shared.supplyPool.pickAccountPh", "选择一个尚未加入池的账号…")}
                  options={accountOptions}
                  value={accountId}
                  onChange={setAccountId}
                />
              </Field>
            ) : (
              <Notice
                tone="info"
                quiet
                text={tr(
                  "shared.supplyPool.allAccountsInPool",
                  "该引擎已登录的订阅账号均已在池中，可点击下方登录新账号。",
                )}
              />
            )}
            {onRequestAddAccount && (
              <div>
                <Button
                  size="small"
                  variant="default"
                  data-action="supply-add-login-account"
                  onClick={() => {
                    onClose();
                    onRequestAddAccount();
                  }}
                >
                  {tr("shared.supplyPool.loginNewAccountBtn", "+ 登录新订阅账号")}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </LightDialog>
  );
}
