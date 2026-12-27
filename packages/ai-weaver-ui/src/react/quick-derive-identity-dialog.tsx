import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AdapterCapabilitySummary, GatewayProtocol } from "@hikoo-core/ai-law-contracts";
import { validateHikooIdInput } from "../hikoo-id.js";
import { formatHarnessAccountDisplayLabel } from "./account-display.js";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, Notice } from "./controls.js";
import { formatVortexError, type VortexErrorOverrides } from "./errors.js";
import { HelpTip } from "./help-tip.js";
import { Field, Select, focusFormField, type SelectOptionItem } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { ResourceIdField } from "./resource-id-field.js";
import { cmodelTr } from "./cascading-model-messages.js";
import { ContextWindowOverrideField, ModelOverrideField, useModelAndEffortData } from "./model-effort-fields.js";
import {
  buildGroupedGatewayOptions,
  isGatewayCompatibleWithProtocols,
  resolveContextWindowFieldState,
  resolvePreferredGatewayDefaultModel,
  validPositiveInt,
} from "./model-effort-model.js";
import { PaperSegmented } from "./sliding-indicator.js";
import { LightDialog } from "./surfaces.js";
import {
  resolveEffectiveHarnessCapabilities,
  resolveInheritedContextWindow,
  suggestForkedIdentityId,
} from "./identity-workbench/model.js";

export interface DeriveCatalogResponse {
  harnesses: Array<{
    id: string;
    name: string;
    targetId: string;
    defaultModel?: string;
    defaultReasoningEffort?: string;
  }>;
  gateways: Array<{
    id: string;
    name: string;
    entryKind?: "provider" | "group" | "external";
    protocol?: GatewayProtocol;
    protocols?: GatewayProtocol[];
    nativeProtocols?: GatewayProtocol[];
    routeCount?: number;
    virtualModelCount?: number;
    defaultModel?: string;
    defaultModelsByProtocol?: Partial<Record<GatewayProtocol, string>>;
    models?: Array<{
      id: string;
      displayName?: string;
      contextLength?: number;
      maxOutputTokens?: number;
      protocol?: GatewayProtocol;
      protocols?: GatewayProtocol[];
    }>;
  }>;
  accounts: Array<{ id: string; label: string; harnessId: string; isNative?: true }>;
  sources: DerivedIdentityResult[];
  adapterProtocols: Record<string, GatewayProtocol[]>;
  adapterCapabilities?: Record<string, AdapterCapabilitySummary>;
  harnessCapabilities?: Record<string, AdapterCapabilitySummary>;
}

export interface DerivedIdentityResult {
  id: string;
  ref: { identity: string };
  name: string;
  harnessId?: string;
  targetId?: string;
  avatar?: string;
  description?: string;
  model?: string;
  reasoningEffort?: string;
  contextWindowTokens?: number;
  gateway?: string;
  gatewayName?: string;
  accountId?: string;
  accountPool?: true;
}

export interface QuickDeriveIdentityDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (created: DerivedIdentityResult) => void;
  onRefreshCatalog?: () => Promise<void> | void;
  onScanHarness?: () => void;
  catalogRefreshSeq?: number;
  preferredHarnessId?: string | null;
  invoke?: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  title?: string;
}

export function isDeriveIdExistsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  const details = err.details as Record<string, unknown> | undefined;
  const data = err.data as Record<string, unknown> | undefined;
  return details?.code === "ID_EXISTS" || data?.code === "ID_EXISTS";
}

const REJECT_CODES = new Set(["INVALID_ARGUMENT", "NOT_FOUND", "FAILED_PRECONDITION", "FORBIDDEN", "ALREADY_EXISTS"]);

function formatQuickDeriveSubmitError(error: unknown): string {
  if (isDeriveIdExistsError(error)) {
    return tr("shared.launch.idExistsWarn", "该 ID 已存在，请换一个。");
  }
  const overrides: VortexErrorOverrides = {
    IDENTITY_LOGIN_UNSUPPORTED: () =>
      tr(
        "shared.qderive.errLoginUnsupported",
        "当前引擎未启用或不支持独立官方账号登录，无法创建账号顺序池身份。请改选「继承基类登录」或「网关模型组」，或先检查该引擎适配状态。",
      ),
    GATEWAY_PROTOCOL_INCOMPATIBLE: () =>
      tr(
        "shared.qderive.errGatewayIncompatible",
        "所选模型组与当前引擎协议不兼容，请改选兼容的模型组或切换供给方式。",
      ),
  };
  return formatVortexError(error, overrides);
}

function isSameQuickDeriveRoute(input: {
  mode: "harness" | "identity";
  supply: "native" | "account" | "gateway";
  accountPool?: boolean;
  gatewayId: string;
  accountId: string;
  selectedSource?: Pick<DerivedIdentityResult, "gateway" | "accountId" | "accountPool"> | null;
}): boolean {
  if (input.mode !== "identity" || !input.selectedSource) return false;
  if (input.selectedSource.gateway) {
    return input.supply === "gateway" && input.gatewayId === input.selectedSource.gateway;
  }
  if (input.selectedSource.accountPool === true) {
    return input.supply === "account" && input.accountPool === true;
  }
  if (input.selectedSource.accountId) {
    return input.supply === "account" && !input.accountPool && input.accountId === input.selectedSource.accountId;
  }
  return input.supply === "native";
}

export function resolveQuickDerivePreviewModel(input: {
  mode: "harness" | "identity";
  model: string;
  supply: "native" | "account" | "gateway";
  accountPool?: boolean;
  gatewayId: string;
  accountId: string;
  preferredGatewayDefault?: string;
  harnessDefaultModel?: string;
  candidates: readonly { id: string }[];
  selectedSource?: Pick<DerivedIdentityResult, "model" | "gateway" | "accountId" | "accountPool"> | null;
  allowModelOverride?: boolean;
}): { effectiveModel?: string; inheritedPlaceholderModel?: string } {
  const explicit = input.allowModelOverride !== false ? input.model.trim() : "";
  const sourceModel = input.mode === "identity" ? (input.selectedSource?.model?.trim() || undefined) : undefined;
  const sameRoute = isSameQuickDeriveRoute(input);
  const gwDefault = input.supply === "gateway" ? (input.preferredGatewayDefault?.trim() || undefined) : undefined;
  const baseDefault = input.supply !== "gateway" ? (input.harnessDefaultModel?.trim() || undefined) : undefined;
  const inheritedFromDerive = sameRoute ? (sourceModel ?? gwDefault ?? baseDefault) : (gwDefault ?? baseDefault);
  const uniqueDiscovered =
    input.supply !== "gateway" && input.candidates.length === 1
      ? (input.candidates[0]?.id.trim() || undefined)
      : undefined;
  return {
    effectiveModel: explicit || inheritedFromDerive || uniqueDiscovered || undefined,
    inheritedPlaceholderModel: inheritedFromDerive,
  };
}

export function QuickDeriveIdentityDialog({
  open,
  onClose,
  onCreated,
  onRefreshCatalog,
  onScanHarness,
  catalogRefreshSeq = 0,
  preferredHarnessId,
  invoke: invokeProp,
  title,
}: QuickDeriveIdentityDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();
  const invoke = useMemo(() => invokeProp ?? (bridge ? bridge.invoke.bind(bridge) : null), [invokeProp, bridge]);
  const [catalog, setCatalog] = useState<DeriveCatalogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<"harness" | "identity">("harness");
  const [harnessId, setHarnessId] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [idTouched, setIdTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);
  const [supply, setSupply] = useState<"native" | "account" | "gateway">("native");
  const [accountPool, setAccountPool] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [gatewayId, setGatewayId] = useState("");
  const [model, setModel] = useState("");
  const [contextWindowTokens, setContextWindowTokens] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const uncertainIdRef = useRef<string | null>(null);
  const lastRefreshSeqRef = useRef(catalogRefreshSeq);

  useEffect(() => {
    if (!open) {
      setCatalog(null);
      setHarnessId("");
      setSourceId("");
      setSubmitted(false);
      setSubmitError("");
      lastRefreshSeqRef.current = catalogRefreshSeq;
      return;
    }
    setName(""); setId(""); setIdTouched(false); setSubmitted(false); setSubmitError(""); setOpenSeq((n) => n + 1); setModel(""); setContextWindowTokens(""); setSupply("native"); setAccountPool(false); setAccountId(""); setGatewayId("");
    uncertainIdRef.current = null;
    lastRefreshSeqRef.current = catalogRefreshSeq;
    if (!invoke) return;
    let alive = true;
    setLoading(true);
    invoke<DeriveCatalogResponse>("core.identities.deriveCatalog", {})
      .then((res) => { if (!alive) return; setCatalog(res); setMode("harness"); setHarnessId(res.harnesses[0]?.id ?? ""); setSourceId(res.sources[0]?.id ?? ""); })
      .catch((err) => alive && toast.push({ tone: "error", text: formatVortexError(err) }))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [open, invoke, toast]);

  useEffect(() => {
    if (!open || !invoke || !catalogRefreshSeq || catalogRefreshSeq === lastRefreshSeqRef.current) return;
    lastRefreshSeqRef.current = catalogRefreshSeq;
    let alive = true;
    invoke<DeriveCatalogResponse>("core.identities.deriveCatalog", {})
      .then((res) => {
        if (!alive) return;
        setCatalog(res);
        if (preferredHarnessId && res.harnesses.some((h) => h.id === preferredHarnessId)) {
          setMode("harness");
          setHarnessId(preferredHarnessId);
          setContextWindowTokens("");
        } else {
          setHarnessId((prev) => (prev && res.harnesses.some((h) => h.id === prev) ? prev : (res.harnesses[0]?.id ?? "")));
        }
        setSourceId((prev) => (prev && res.sources.some((s) => s.id === prev) ? prev : (res.sources[0]?.id ?? "")));
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [open, invoke, catalogRefreshSeq, preferredHarnessId]);

  const selectedSource = useMemo(() => catalog?.sources.find((s) => s.id === sourceId) ?? null, [catalog, sourceId]);
  const activeHarnessId = mode === "harness" ? harnessId : (selectedSource?.harnessId ?? "");
  const activeTargetId = useMemo(
    () => (mode === "identity" && selectedSource?.targetId) || catalog?.harnesses.find((h) => h.id === activeHarnessId)?.targetId || "",
    [catalog, mode, selectedSource, activeHarnessId],
  );
  const activeCapabilities = useMemo(
    () =>
      resolveEffectiveHarnessCapabilities({
        harnessId: activeHarnessId || undefined,
        targetId: activeTargetId || undefined,
        harnessCapabilities: catalog?.harnessCapabilities,
        adapterCapabilities: catalog?.adapterCapabilities,
      }),
    [activeHarnessId, activeTargetId, catalog?.adapterCapabilities, catalog?.harnessCapabilities],
  );
  const allowedProtocols =
    activeCapabilities?.supportedModelProtocols ??
    (activeTargetId ? catalog?.adapterProtocols?.[activeTargetId] : undefined);
  const supportsAccounts = activeCapabilities ? activeCapabilities.identityLogin === true : true;
  const supportsGateway = allowedProtocols === undefined || allowedProtocols.length > 0;
  const compatibleGateways = useMemo(() => {
    if (!catalog) return [];
    return allowedProtocols !== undefined
      ? catalog.gateways.filter((g) => isGatewayCompatibleWithProtocols(g, allowedProtocols))
      : catalog.gateways;
  }, [allowedProtocols, catalog]);
  const matchingAccounts = useMemo(
    () => (supportsAccounts ? (catalog?.accounts ?? []).filter((a) => !activeHarnessId || a.harnessId === activeHarnessId) : []),
    [catalog, activeHarnessId, supportsAccounts],
  );
  const accountDisabledReason = !supportsAccounts
    ? tr("shared.identity.accountUnsupportedHint", "当前引擎不支持托管官方账号。")
    : matchingAccounts.length === 0
      ? tr("shared.identity.noAccountsHint", "当前引擎尚未添加官方账号，可先在「身份」新增。")
      : undefined;
  const gatewayDisabledReason = !supportsGateway
    ? tr("shared.identity.gatewayUnsupportedHint", "当前父级引擎暂不支持直挂模型网关。")
    : compatibleGateways.length === 0
      ? tr("shared.identity.noCompatibleGatewaysHint", "暂无兼容当前引擎协议的网关模型组。")
      : undefined;
  const supplyDisabledHelp = [
    !supportsAccounts && supply !== "account" ? accountDisabledReason : undefined,
    !supportsGateway ? gatewayDisabledReason : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const existingIds = useMemo(() => new Set((catalog?.sources ?? []).map((s) => s.id)), [catalog]);

  useEffect(() => {
    if (!open || idTouched) return;
    const base = mode === "harness" ? (activeHarnessId || "identity") : (sourceId || "identity");
    if (base) setId(suggestForkedIdentityId(base, name.trim() || "custom", existingIds));
  }, [open, idTouched, mode, activeHarnessId, sourceId, name, existingIds]);

  const gatewayOptions = useMemo<SelectOptionItem[]>(() => {
    return buildGroupedGatewayOptions(compatibleGateways, { supportedProtocols: allowedProtocols });
  }, [allowedProtocols, compatibleGateways]);

  const applySource = (nextId: string, nextMode: "harness" | "identity") => {
    setSubmitError("");
    if (nextMode === "harness") { setHarnessId(nextId); setSupply("native"); setAccountPool(false); setAccountId(""); setGatewayId(""); setContextWindowTokens(""); return; }
    setSourceId(nextId);
    const src = catalog?.sources.find((s) => s.id === nextId);
    const srcTargetId = src?.targetId || catalog?.harnesses.find((h) => h.id === src?.harnessId)?.targetId || "";
    const srcCaps = resolveEffectiveHarnessCapabilities({
      harnessId: src?.harnessId,
      targetId: srcTargetId || undefined,
      harnessCapabilities: catalog?.harnessCapabilities,
      adapterCapabilities: catalog?.adapterCapabilities,
    });
    const srcSupportsCtx = srcCaps?.contextWindowOverride === true;
    const srcCtxTokens = srcSupportsCtx ? validPositiveInt(src?.contextWindowTokens) : undefined;
    setContextWindowTokens(srcCtxTokens !== undefined ? String(srcCtxTokens) : "");
    const srcProtocols = srcCaps?.supportedModelProtocols ?? (srcTargetId ? catalog?.adapterProtocols?.[srcTargetId] : undefined);
    const srcGw = src?.gateway ? catalog?.gateways.find((g) => g.id === src.gateway) : undefined;
    const srcGatewayAllowed =
      Boolean(src?.gateway) &&
      (srcProtocols === undefined || (Boolean(srcGw) && isGatewayCompatibleWithProtocols(srcGw!, srcProtocols)));
    if (src?.gateway && srcGatewayAllowed) {
      setSupply("gateway"); setGatewayId(src.gateway); setAccountPool(false); setAccountId("");
    } else if (src?.accountPool === true) {
      setSupply("account"); setAccountPool(true); setAccountId(""); setGatewayId("");
    } else if (src?.accountId) {
      setSupply("account"); setAccountPool(false); setAccountId(src.accountId); setGatewayId("");
    } else {
      setSupply("native"); setAccountPool(false); setAccountId(""); setGatewayId("");
    }
  };

  const handleSubmit = async () => {
    if (!invoke || submitting) return;
    setSubmitted(true);
    setSubmitError("");
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.push({ tone: "error", text: tr("shared.qderive.errName", "请填写新身份名称。") });
      focusFormField(`${idPrefix}-name`);
      return;
    }
    const idCheck = validateHikooIdInput(id, { required: true, existingIds });
    if (!idCheck.valid) {
      toast.push({ tone: "error", text: idCheck.message });
      focusFormField(`${idPrefix}-id`);
      return;
    }
    const trimmedId = id.trim();
    if (mode === "harness" && !harnessId) {
      toast.push({ tone: "error", text: tr("shared.launch.errPickBase", "请选择父级基类引擎。") });
      focusFormField(`${idPrefix}-source`);
      return;
    }
    if (mode === "identity" && !sourceId) {
      toast.push({ tone: "error", text: tr("shared.launch.errPickSource", "请选择要复制的源身份。") });
      focusFormField(`${idPrefix}-source`);
      return;
    }
    if (supply === "account" && !supportsAccounts) {
      setSubmitError(
        tr(
          "shared.qderive.errLoginUnsupported",
          "当前引擎未启用或不支持独立官方账号登录，无法创建账号顺序池身份。请改选「继承基类登录」或「网关模型组」，或先检查该引擎适配状态。",
        ),
      );
      return;
    }
    if (supply === "account" && !accountPool && !accountId) {
      toast.push({ tone: "error", text: tr("shared.qderive.errAccount", "请选择官方账号。") });
      focusFormField(`${idPrefix}-account`);
      return;
    }
    if (supply === "gateway" && !gatewayId) {
      toast.push({ tone: "error", text: tr("shared.qderive.errGateway", "请选择模型网关。") });
      focusFormField(`${idPrefix}-gateway`);
      return;
    }
    if (contextWindowState.invalid) {
      toast.push({
        tone: "error",
        text: tr("shared.identity.contextWindowInvalid", "请输入正整数 token 数（如 200000 或 1M），或留空继承默认。"),
      });
      focusFormField(`${idPrefix}-ctx`);
      return;
    }
    setSubmitting(true);
    const route =
      supply === "gateway"
        ? { mode: "gateway" as const, gatewayId }
        : supply === "account"
          ? accountPool
            ? { mode: "account-pool" as const }
            : { mode: "account" as const, accountId }
          : { mode: "native" as const };
    const allowModelOverride = activeCapabilities?.modelOverride !== false;
    const payload = {
      source: mode === "harness" ? { kind: "harness" as const, harnessId } : { kind: "identity" as const, identityId: sourceId },
      id: trimmedId,
      name: trimmedName,
      ...(allowModelOverride && model.trim() ? { model: model.trim() } : {}),
      ...(contextWindowState.effectiveOverrideTokens !== undefined
        ? { contextWindowTokens: contextWindowState.effectiveOverrideTokens }
        : {}),
      route,
    };
    try {
      const created = await invoke<DerivedIdentityResult>("core.identities.derive", payload);
      uncertainIdRef.current = null;
      onCreated(created);
      onClose();
    } catch (err) {
      if (isDeriveIdExistsError(err) && uncertainIdRef.current === trimmedId) {
        uncertainIdRef.current = null;
        try {
          const refreshed = await invoke<DeriveCatalogResponse>("core.identities.deriveCatalog", {});
          const found = refreshed?.sources.find((s) => s.id === trimmedId);
          if (found) {
            setCatalog(refreshed);
            await onRefreshCatalog?.();
            onCreated(found);
            onClose();
            return;
          }
        } catch { /* fall through to show ID_EXISTS warning */ }
      }
      if (!REJECT_CODES.has(String((err as Record<string, unknown> | null)?.code ?? ""))) uncertainIdRef.current = trimmedId;
      setSubmitError(formatQuickDeriveSubmitError(err));
    } finally { setSubmitting(false); }
  };

  const selectedGw = compatibleGateways.find((g) => g.id === gatewayId);
  const preferredGwDefault = resolvePreferredGatewayDefaultModel(
    selectedGw,
    activeCapabilities?.supportedModelProtocols,
  );
  const modelOverrideUnsupported = activeCapabilities?.modelOverride === false;
  const probeAccountId =
    supply === "account"
      ? accountPool
        ? (matchingAccounts[0]?.id ?? "")
        : supportsAccounts
          ? accountId
          : ""
      : "";
  const probeSupplyMode: "native" | "account" | "gateway" =
    supply === "account" && accountPool && !probeAccountId ? "native" : supply;
  const modelData = useModelAndEffortData({
    supplyMode: probeSupplyMode,
    harnessId: open ? activeHarnessId : "",
    accountId: open ? probeAccountId : "",
    gateway: selectedGw,
    capabilities: activeCapabilities,
    readOnly: !open || loading || submitting,
    invoke: invokeProp,
  });
  const activeHarnessRecord = (catalog?.harnesses ?? []).find((h) => h.id === activeHarnessId);
  const { effectiveModel, inheritedPlaceholderModel } = resolveQuickDerivePreviewModel({
    mode,
    model,
    supply,
    accountPool,
    gatewayId,
    accountId,
    preferredGatewayDefault: preferredGwDefault,
    harnessDefaultModel: activeHarnessRecord?.defaultModel,
    candidates: modelData.candidates,
    selectedSource,
    allowModelOverride: !modelOverrideUnsupported,
  });
  const inheritedFromSource = Boolean(
    selectedSource?.model?.trim() &&
      isSameQuickDeriveRoute({ mode, supply, accountPool, gatewayId, accountId, selectedSource }),
  );
  const inheritedContext = useMemo(
    () =>
      resolveInheritedContextWindow({
        effectiveModel,
        supplyMode: supply,
        gateway: selectedGw,
        supportedProtocols: activeCapabilities?.supportedModelProtocols,
        candidates: modelData.candidates,
        discovered: modelData.discovered,
      }),
    [
      activeCapabilities?.supportedModelProtocols,
      effectiveModel,
      modelData.candidates,
      modelData.discovered,
      selectedGw,
      supply,
    ],
  );
  const contextWindowState = useMemo(
    () =>
      resolveContextWindowFieldState({
        value: contextWindowTokens,
        capabilities: activeCapabilities,
        inheritedTokens: inheritedContext?.tokens,
      }),
    [activeCapabilities, contextWindowTokens, inheritedContext?.tokens],
  );
  return (
    <LightDialog open={open} onClose={onClose} size="md" busy={submitting} title={title ?? tr("shared.identity.newDerivedTitle", "快速派生新身份")} footer={
      <div className="sp-qderive-footer">
        {submitError && (
          <div className="sp-qderive-submit-error" role="alert">
            {submitError}
          </div>
        )}
        <div className="sp-qderive-actions">
          <Button size="small" disabled={submitting} onClick={onClose}>{tr("shared.action.cancel", "取消")}</Button>
          <Button size="small" variant="primary" busy={submitting} disabled={loading || !catalog} onClick={() => void handleSubmit()}>{tr("shared.identity.createSubmit", "创建并使用")}</Button>
        </div>
      </div>
    }>
      <div className="sp-qderive-form">
        <PaperSegmented size="small" ariaLabel={tr("shared.qderive.modeAria", "派生方式")} value={mode} onChange={(next) => { setMode(next); applySource(next === "harness" ? harnessId : sourceId, next); }} options={[{ value: "harness", label: tr("shared.launch.comboTabCreate", "基于引擎新建") }, { value: "identity", label: tr("shared.launch.comboTabFork", "复制已有身份"), disabled: !(catalog?.sources.length) }]} />
        <Field
          label={mode === "harness" ? tr("shared.identity.fieldParentBase", "基类引擎") : tr("shared.launch.forkSource", "源身份")}
          htmlFor={`${idPrefix}-source`}
          messageId={`${idPrefix}-source-msg`}
          reserveMessageSlot={1}
          error={
            submitted && mode === "harness" && !harnessId
              ? tr("shared.launch.errPickBase", "请选择父级基类引擎。")
              : submitted && mode === "identity" && !sourceId
                ? tr("shared.launch.errPickSource", "请选择要复制的源身份。")
                : undefined
          }
          required
        >
          <Select
            id={`${idPrefix}-source`}
            searchable
            disabled={loading || submitting}
            invalid={Boolean(submitted && ((mode === "harness" && !harnessId) || (mode === "identity" && !sourceId)))}
            ariaDescribedBy={submitted && ((mode === "harness" && !harnessId) || (mode === "identity" && !sourceId)) ? `${idPrefix}-source-msg` : undefined}
            value={mode === "harness" ? harnessId : sourceId}
            onChange={(val) => applySource(val, mode)}
            options={mode === "harness" ? (catalog?.harnesses ?? []).map((h) => ({ value: h.id, label: h.name, description: h.targetId })) : (catalog?.sources ?? []).map((s) => ({ value: s.id, label: s.name, description: [s.targetId ?? s.harnessId, s.accountPool ? tr("shared.identity.override.accountPool", "账号 · 顺序池") : undefined, s.model].filter(Boolean).join(" · ") }))}
          />
          {!loading && catalog && mode === "harness" && catalog.harnesses.length === 0 && onScanHarness && (
            <div className="sp-empty-scan-bar" role="status">
              <span className="sp-empty-scan-bar-text" title={tr("shared.identity.emptyScanHint", "扫描并一键启用电脑上已装的 AI 工具，完成后会自动回到这份草稿并帮你选中。")}>
                {tr("shared.identity.emptyScanBtn", "尚未登记本机 AI 工具 · 一键扫描登记")}
              </span>
              <button
                type="button"
                className="sp-empty-scan-bar-btn"
                title={tr("shared.identity.emptyScanHint", "扫描并一键启用电脑上已装的 AI 工具，完成后会自动回到这份草稿并帮你选中。")}
                onClick={onScanHarness}
              >
                {tr("shared.identity.scanNow", "扫描本机引擎")}
              </button>
            </div>
          )}
        </Field>
        <div className="sp-qderive-row">
          <Field
            label={tr("shared.identity.fieldName", "显示名称")}
            htmlFor={`${idPrefix}-name`}
            required
            reserveMessageSlot={2}
            error={submitted && !name.trim() ? tr("shared.qderive.errName", "请填写新身份名称。") : undefined}
          >
            <input
              id={`${idPrefix}-name`}
              className="sp-input"
              data-drawer-autofocus=""
              value={name}
              disabled={submitting}
              aria-invalid={(submitted && !name.trim()) || undefined}
              placeholder={tr("shared.identity.fieldNamePh", "例如 架构评审员")}
              onChange={(e) => { setSubmitError(""); setName(e.target.value); }}
            />
          </Field>
          <ResourceIdField
            id={`${idPrefix}-id`}
            label={tr("shared.identity.fieldId", "身份 ID")}
            value={id}
            onChange={(next) => { uncertainIdRef.current = null; setSubmitError(""); setId(next); }}
            existingIds={existingIds}
            required
            disabled={submitting}
            showEmptyError={submitted}
            manual={idTouched}
            onManualChange={setIdTouched}
            resetKey={`qderive-${openSeq}`}
          />
        </div>
        <Field
          label={tr("shared.identity.fieldSupply", "账号与模型供给")}
          hint={supplyDisabledHelp || undefined}
        >
          <PaperSegmented
            size="small"
            overflow="wrap"
            ariaLabel={tr("shared.identity.fieldSupply", "账号与模型供给")}
            value={supply}
            onChange={(next) => {
              setSubmitError("");
              setSupply(next);
              if (next === "account" && !accountPool && !accountId) {
                setAccountPool(true);
              }
            }}
            options={[
              { value: "native", label: tr("shared.identity.supplyNative", "本机原生") },
              {
                value: "account",
                label: tr("shared.identity.supplyAccount", "官方账号"),
                disabled: !supportsAccounts,
                title: !supportsAccounts ? accountDisabledReason : undefined,
              },
              {
                value: "gateway",
                label: tr("shared.identity.supplyGateway", "网关模型组"),
                disabled: compatibleGateways.length === 0,
                title: compatibleGateways.length === 0 ? gatewayDisabledReason : undefined,
              },
            ]}
          />
        </Field>
        {supply === "account" && !supportsAccounts && (
          <Notice
            tone="error"
            text={accountDisabledReason ?? tr("shared.identity.accountUnsupportedHint", "当前引擎不支持托管官方账号。")}
          />
        )}
        {supply === "account" && supportsAccounts && (
          <Field
            label={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
            htmlFor={`${idPrefix}-account-mode-pool`}
            helpTip={
              <HelpTip
                fieldLabel={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
                content={tr(
                  "shared.tip.identity.accountPool",
                  "顺序池按优先级自动选取首个有免费额度的账号（活跃对话不中断）；官方账号归属父级引擎，同引擎下所有身份共用。",
                )}
              />
            }
            hint={
              accountPool && matchingAccounts.length === 0
                ? tr("shared.identity.noAccountsHint", "当前引擎尚未添加官方账号，可先在「身份」新增。")
                : undefined
            }
          >
            <PaperSegmented<"pool" | "fixed">
              idPrefix={`${idPrefix}-account-mode`}
              size="small"
              overflow="wrap"
              ariaLabel={tr("shared.identity.accountModeLabel", "官方账号调度方式")}
              value={accountPool ? "pool" : "fixed"}
              onChange={(nextAccountMode) => {
                setSubmitError("");
                if (nextAccountMode === "pool") {
                  setAccountPool(true);
                  setAccountId("");
                } else {
                  setAccountPool(false);
                }
              }}
              options={[
                {
                  value: "pool",
                  label: tr("shared.identity.accountModePool", "跟随引擎账号顺序池"),
                },
                {
                  value: "fixed",
                  label: tr("shared.identity.accountModeFixed", "指定固定官方账号"),
                  disabled: matchingAccounts.length === 0 && !accountId,
                  title: matchingAccounts.length === 0 && !accountId ? accountDisabledReason : undefined,
                },
              ]}
            />
          </Field>
        )}
        {supply === "account" && supportsAccounts && !accountPool && (
          <Field
            label={tr("shared.identity.fieldAccount", "官方账号")}
            htmlFor={`${idPrefix}-account`}
            messageId={`${idPrefix}-account-msg`}
            reserveMessageSlot={1}
            error={submitted && !accountId ? tr("shared.qderive.errAccount", "请选择官方账号。") : undefined}
            required
          >
            <Select
              id={`${idPrefix}-account`}
              disabled={submitting}
              invalid={Boolean(submitted && !accountId)}
              ariaDescribedBy={submitted && !accountId ? `${idPrefix}-account-msg` : undefined}
              value={accountId}
              onChange={(val) => { setSubmitError(""); setAccountId(val); }}
              options={matchingAccounts.map((a) => ({
                value: a.id,
                label: formatHarnessAccountDisplayLabel(a),
              }))}
              placeholder={tr("shared.identity.selectAccountPh", "选择官方账号…")}
            />
          </Field>
        )}
        {supply === "gateway" && (
          <Field
            label={tr("shared.identity.fieldGateway", "选择模型组")}
            htmlFor={`${idPrefix}-gateway`}
            messageId={`${idPrefix}-gateway-msg`}
            reserveMessageSlot={1}
            error={submitted && !gatewayId ? tr("shared.qderive.errGateway", "请选择模型网关。") : undefined}
            required
          >
            <Select
              id={`${idPrefix}-gateway`}
              searchable
              disabled={submitting}
              invalid={Boolean(submitted && !gatewayId)}
              ariaDescribedBy={submitted && !gatewayId ? `${idPrefix}-gateway-msg` : undefined}
              value={gatewayId}
              onChange={(val) => { setSubmitError(""); setGatewayId(val); }}
              options={gatewayOptions}
              placeholder={tr("shared.identity.selectGatewayPh", "选择一个网关模型组…")}
            />
          </Field>
        )}
        <div className="sp-qderive-row">
          <ModelOverrideField
            value={modelOverrideUnsupported ? "" : model}
            onChange={(val) => { setSubmitError(""); setModel(val); }}
            candidates={modelData.candidates}
            grouping={modelData.grouping}
            defaultModelHint={supply === "gateway" ? preferredGwDefault : activeHarnessRecord?.defaultModel}
            placeholder={
              inheritedPlaceholderModel
                ? inheritedFromSource
                  ? cmodelTr("shared.cmodel.inheritSourceModel", "留空继承来源模型（{value}）", {
                      value: inheritedPlaceholderModel,
                    })
                  : supply === "gateway"
                    ? cmodelTr("shared.cmodel.inheritGatewayCreate", "留空使用创建时的网关默认（{value}）", {
                        value: inheritedPlaceholderModel,
                      })
                    : cmodelTr("shared.cmodel.inheritBaseModel", "留空继承基类默认（{value}）", {
                        value: inheritedPlaceholderModel,
                      })
                : tr("shared.identity.inheritPlaceholder", "留空沿用默认")
            }
            loading={modelData.loading}
            disabled={submitting}
            modelOverride={activeCapabilities?.modelOverride}
          />
          <ContextWindowOverrideField
            id={`${idPrefix}-ctx`}
            value={contextWindowTokens}
            onChange={(val) => { setSubmitError(""); setContextWindowTokens(val); }}
            capabilities={activeCapabilities}
            supplyMode={supply}
            inheritedTokens={inheritedContext?.tokens}
            inheritedSource={inheritedContext?.source}
            disabled={submitting}
          />
        </div>
      </div>
    </LightDialog>
  );
}
