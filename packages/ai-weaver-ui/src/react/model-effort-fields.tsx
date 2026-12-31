import { useEffect, useMemo, useRef, useState } from "react";
import { formatContextWindowTokens, type HarnessesListModelsResult } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Field, Select } from "./inputs.js";
import {
  CascadingModelSelect,
  toCascadingModelOptions,
  type CascadingModelGrouping,
} from "./cascading-model-select.js";
import { PaperCombobox, type PaperComboboxOption } from "./paper-combobox.js";
import {
  CONTEXT_WINDOW_PRESETS,
  parseContextWindowTokensInput,
  resolveContextWindowFieldState,
  resolveModelCandidates,
  resolveModelCatalogGrouping,
  resolveReasoningEffortOptions,
  shouldProbeHarnessModels,
  type GatewayModelSource,
  type InheritedContextWindowSource,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
  type ModelSupplyMode,
} from "./model-effort-model.js";

export type ModelDiscoveryInvoker = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

export interface UseHarnessModelDiscoveryOptions {
  supplyMode: ModelSupplyMode;
  harnessId?: string;
  accountId?: string;
  capabilities?: ModelEffortCapabilities | null;
  readOnly?: boolean;
  invoke?: ModelDiscoveryInvoker | null;
}

export interface HarnessModelDiscoveryState {
  result: HarnessesListModelsResult | null;
  loading: boolean;
}

interface ScopedModelDiscoveryState extends HarnessModelDiscoveryState {
  key: string;
}

const IDLE_DISCOVERY_STATE: ScopedModelDiscoveryState = {
  key: "",
  result: null,
  loading: false,
};

const MODEL_DISCOVERY_CACHE_TTL_MS = 5 * 60_000;

interface ModelDiscoveryCacheBucket {
  results: Map<string, { result: HarnessesListModelsResult; expiresAt: number }>;
  inFlight: Map<string, Promise<HarnessesListModelsResult>>;
}

const modelDiscoveryCaches = new WeakMap<object, ModelDiscoveryCacheBucket>();

function getModelDiscoveryBucket(owner: object): ModelDiscoveryCacheBucket {
  let bucket = modelDiscoveryCaches.get(owner);
  if (!bucket) {
    bucket = { results: new Map(), inFlight: new Map() };
    modelDiscoveryCaches.set(owner, bucket);
  }
  return bucket;
}

function readCachedModelDiscovery(owner: object | null, key: string): HarnessesListModelsResult | null {
  if (!owner || !key) return null;
  const bucket = modelDiscoveryCaches.get(owner);
  const entry = bucket?.results.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    bucket!.results.delete(key);
    return null;
  }
  return entry.result;
}

export function buildModelDiscoveryRequestKey(input: {
  canProbe: boolean;
  supplyMode: ModelSupplyMode;
  harnessId?: string;
  accountId?: string;
}): string {
  if (!input.canProbe) return "";
  const harness = input.harnessId?.trim() ?? "";
  if (!harness) return "";
  const account = input.supplyMode === "account" ? input.accountId?.trim() ?? "" : "";
  return `${input.supplyMode}:${harness}:${account}`;
}

export function useHarnessModelDiscovery({
  supplyMode,
  harnessId,
  accountId,
  capabilities,
  readOnly = false,
  invoke: invokeProp,
}: UseHarnessModelDiscoveryOptions): HarnessModelDiscoveryState {
  const bridge = useUiBridge();
  const cacheOwner: object | null = invokeProp ?? bridge;
  const invoke = useMemo<ModelDiscoveryInvoker | null>(
    () => invokeProp ?? (bridge ? bridge.invoke.bind(bridge) : null),
    [invokeProp, bridge],
  );
  const canProbe = shouldProbeHarnessModels({ supplyMode, harnessId, accountId, capabilities, readOnly });
  const requestKey = buildModelDiscoveryRequestKey({ canProbe, supplyMode, harnessId, accountId });
  const cachedHit = readCachedModelDiscovery(cacheOwner, requestKey);
  const [state, setState] = useState<ScopedModelDiscoveryState>(() =>
    cachedHit ? { key: requestKey, result: cachedHit, loading: false } : IDLE_DISCOVERY_STATE,
  );
  const seqRef = useRef(0);

  useEffect(() => {
    const seq = ++seqRef.current;
    if (!requestKey || !invoke || !cacheOwner) {
      setState((prev) => (prev.key === "" && prev.result === null && !prev.loading ? prev : IDLE_DISCOVERY_STATE));
      return;
    }
    const fresh = readCachedModelDiscovery(cacheOwner, requestKey);
    if (fresh) {
      setState((prev) =>
        prev.key === requestKey && prev.result === fresh && !prev.loading
          ? prev
          : { key: requestKey, result: fresh, loading: false },
      );
      return;
    }
    let alive = true;
    setState((prev) =>
      prev.key === requestKey && prev.result === null && prev.loading
        ? prev
        : { key: requestKey, result: null, loading: true },
    );
    const bucket = getModelDiscoveryBucket(cacheOwner);
    let pending = bucket.inFlight.get(requestKey);
    if (!pending) {
      const params: Record<string, unknown> = {
        harnessId: harnessId!.trim(),
        ...(supplyMode === "account" && accountId?.trim() ? { accountId: accountId.trim() } : {}),
      };
      pending = invoke<HarnessesListModelsResult>("harnesses.listModels", params)
        .then((res): HarnessesListModelsResult =>
          res && Array.isArray(res.models) ? res : { models: [], degraded: true },
        )
        .catch((): HarnessesListModelsResult => ({ models: [], degraded: true }))
        .then((normalized) => {
          if (!("degraded" in normalized) && normalized.models.length > 0) {
            bucket.results.set(requestKey, {
              result: normalized,
              expiresAt: Date.now() + MODEL_DISCOVERY_CACHE_TTL_MS,
            });
          }
          return normalized;
        })
        .finally(() => {
          if (bucket.inFlight.get(requestKey) === pending) bucket.inFlight.delete(requestKey);
        });
      bucket.inFlight.set(requestKey, pending);
    }
    void pending.then((normalized) => {
      if (!alive || seq !== seqRef.current) return;
      setState({ key: requestKey, result: normalized, loading: false });
    });
    return () => {
      alive = false;
    };
  }, [requestKey, invoke, cacheOwner, supplyMode, harnessId, accountId]);

  const matchesCurrent = Boolean(requestKey) && state.key === requestKey;
  const result = cachedHit ?? (matchesCurrent ? state.result : null);
  const loading = cachedHit ? false : matchesCurrent ? state.loading : Boolean(requestKey && invoke);
  return useMemo(() => ({ result, loading }), [result, loading]);
}

export interface ModelOverrideFieldProps {
  id?: string;
  name?: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  onCommit?: (value: string) => void;
  candidates: readonly ModelCandidateItem[];
  grouping?: CascadingModelGrouping;
  defaultModelHint?: string;
  placeholder?: string;
  loading?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  clearable?: boolean;
  modelOverride?: boolean;
}

export function ModelOverrideField({
  id,
  name = "model",
  label,
  value,
  onChange,
  onCommit,
  candidates,
  grouping = "none",
  defaultModelHint,
  placeholder,
  loading = false,
  disabled = false,
  readOnly = false,
  clearable = true,
  modelOverride,
}: ModelOverrideFieldProps) {
  const unsupported = modelOverride === false;
  const cascadingOptions = useMemo(
    () => (unsupported ? [] : toCascadingModelOptions(candidates, defaultModelHint)),
    [unsupported, candidates, defaultModelHint],
  );
  const resolvedPlaceholder = unsupported
    ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
    : placeholder || defaultModelHint || tr("shared.identity.inheritPlaceholder", "留空继承基类默认");
  const hint = unsupported
    ? tr("shared.identity.modelUnsupported", "当前适配器不支持模型覆写")
    : loading && cascadingOptions.length === 0
      ? tr("shared.identity.modelProbing", "正在探测模型候选…")
      : undefined;

  return (
    <Field label={label ?? tr("shared.identity.fieldModel", "模型覆写（可选）")} htmlFor={id} hint={hint}>
      <CascadingModelSelect
        id={id}
        name={name}
        value={value}
        options={cascadingOptions}
        grouping={grouping}
        onChange={onChange}
        onCommit={onCommit}
        placeholder={resolvedPlaceholder}
        ariaLabel={label ?? tr("shared.identity.fieldModel", "模型覆写（可选）")}
        disabled={disabled || unsupported}
        readOnly={readOnly}
        clearable={clearable && !unsupported}
        loading={loading}
        mono
      />
    </Field>
  );
}

export interface ReasoningEffortFieldProps {
  id?: string;
  name?: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  model: string;
  candidates: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  inheritLabel?: string;
  disabled?: boolean;
  readOnly?: boolean;
}

export function ReasoningEffortField({
  id,
  name = "reasoningEffort",
  label,
  value,
  onChange,
  model,
  candidates,
  discovered,
  capabilities,
  inheritLabel,
  disabled = false,
  readOnly = false,
}: ReasoningEffortFieldProps) {
  const resolved = useMemo(
    () =>
      resolveReasoningEffortOptions({
        model,
        candidates,
        discovered,
        capabilities,
        currentValue: value,
      }),
    [model, candidates, discovered, capabilities, value],
  );

  const fieldLabel = label ?? tr("shared.identity.fieldEffort", "思考强度覆写（可选）");
  const inheritPlaceholder = inheritLabel ?? tr("shared.identity.effortInherit", "留空继承默认");
  const effortOptions = useMemo(
    () =>
      inheritLabel
        ? resolved.options.map((opt) => (opt.value === "" ? { ...opt, label: inheritLabel } : opt))
        : resolved.options,
    [resolved.options, inheritLabel],
  );

  if (resolved.mode === "freeform") {
    return (
      <Field label={fieldLabel} htmlFor={id}>
        <input
          id={id}
          name={name}
          className="sp-input"
          value={value}
          placeholder={inheritPlaceholder}
          aria-label={fieldLabel}
          disabled={disabled}
          readOnly={readOnly}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
    );
  }

  const isDisabled = disabled || readOnly || resolved.disabled;
  const unsupportedText = tr("shared.identity.effortUnsupported", "当前适配器不支持思考强度覆写");
  const hint = resolved.unsupportedCurrent
    ? tr("shared.identity.effortOutOfRange", "当前值「{value}」不在支持档位内，可改选或留空继承。", {
        value: value.trim(),
      })
    : resolved.mode === "unsupported"
      ? unsupportedText
      : undefined;

  return (
    <Field label={fieldLabel} htmlFor={id} hint={hint}>
      <Select
        id={id}
        ariaLabel={fieldLabel}
        options={effortOptions}
        value={value}
        placeholder={resolved.mode === "unsupported" && !value.trim() ? unsupportedText : inheritPlaceholder}
        disabled={isDisabled}
        onChange={onChange}
      />
    </Field>
  );
}

const CONTEXT_WINDOW_OPTIONS: readonly PaperComboboxOption[] = CONTEXT_WINDOW_PRESETS.map((preset) => ({
  value: String(preset.tokens),
  label: preset.label,
}));

export interface ContextWindowOverrideFieldProps {
  id?: string;
  name?: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  capabilities?: ModelEffortCapabilities | null;
  supplyMode?: ModelSupplyMode;
  inheritedTokens?: number;
  inheritedSource?: InheritedContextWindowSource;
  disabled?: boolean;
  readOnly?: boolean;
}

export function ContextWindowOverrideField({
  id,
  name = "contextWindowTokens",
  label,
  value,
  onChange,
  capabilities,
  supplyMode = "native",
  inheritedTokens,
  inheritedSource,
  disabled = false,
  readOnly = false,
}: ContextWindowOverrideFieldProps) {
  useUiLocale();
  const state = useMemo(
    () => resolveContextWindowFieldState({ value, capabilities, inheritedTokens }),
    [value, capabilities, inheritedTokens],
  );
  const fieldLabel = label ?? tr("shared.identity.fieldContextWindow", "上下文窗口覆写（可选）");
  const inheritedLabel = formatContextWindowTokens(state.inheritedTokens);
  const unsupportedText = tr("shared.identity.contextWindowUnsupported", "当前引擎不支持客户端覆写上下文窗口");
  const unsupportedShortText = tr("shared.identity.contextWindowUnsupportedShort", "不支持覆写");

  const resolvedPlaceholder = !state.supported
    ? unsupportedShortText
    : inheritedLabel
      ? tr("shared.identity.contextWindowInheritValue", "留空继承默认（当前 {value}）", { value: inheritedLabel })
      : tr("shared.identity.contextWindowInherit", "留空继承网关模型/引擎默认");

  const error = state.invalid
    ? tr("shared.identity.contextWindowInvalid", "请输入 1,024–100,000,000 之间的整数 token 数，或留空。")
    : undefined;

  let hint: string | undefined;
  if (!error) {
    if (!state.supported) {
      if (supplyMode === "gateway" && inheritedLabel && inheritedSource === "gateway") {
        hint = tr(
          "shared.identity.contextWindowUnsupportedGatewayValue",
          "当前引擎不支持客户端覆写上下文；已自动沿用网关模型配置（{value}）。",
          { value: inheritedLabel },
        );
      } else if (supplyMode === "gateway" && inheritedLabel) {
        hint = tr(
          "shared.identity.contextWindowUnsupportedGatewayStatic",
          "当前引擎不支持客户端覆写上下文；当前按模型参考值显示 {value}（静态估算，非网关配置），可在网关模型行显式配置。",
          { value: inheritedLabel },
        );
      } else if (supplyMode === "gateway") {
        hint = tr(
          "shared.identity.contextWindowUnsupportedGatewayHint",
          "当前引擎不支持客户端覆写上下文；可在网关模型行配置上下文窗口供统计展示。",
        );
      } else {
        hint = unsupportedText;
      }
    } else if (state.parsed.kind === "valid") {
      hint = tr("shared.identity.contextWindowParsedHint", "生效覆写：{formatted}（{tokens} tokens）", {
        formatted: formatContextWindowTokens(state.parsed.tokens) ?? String(state.parsed.tokens),
        tokens: state.parsed.tokens.toLocaleString("en-US"),
      });
    }
  }

  const handleCommit = (committed: string) => {
    const parsed = parseContextWindowTokensInput(committed);
    if (parsed.kind === "valid" && String(parsed.tokens) !== committed) {
      onChange(String(parsed.tokens));
    }
  };

  return (
    <Field label={fieldLabel} htmlFor={id} hint={hint} error={error} reserveMessageSlot={2}>
      <PaperCombobox
        id={id}
        name={name}
        value={value}
        options={state.supported ? CONTEXT_WINDOW_OPTIONS : []}
        onChange={onChange}
        onCommit={handleCommit}
        placeholder={resolvedPlaceholder}
        ariaLabel={fieldLabel}
        ariaInvalid={state.invalid}
        disabled={disabled || !state.supported}
        readOnly={readOnly}
        mono
        showAllOnFocus
      />
    </Field>
  );
}

export function useModelAndEffortData(options: {
  supplyMode: ModelSupplyMode;
  harnessId?: string;
  accountId?: string;
  gateway?: GatewayModelSource | null;
  capabilities?: ModelEffortCapabilities | null;
  readOnly?: boolean;
  invoke?: ModelDiscoveryInvoker | null;
}) {
  const discovery = useHarnessModelDiscovery(options);
  const candidates = useMemo(
    () =>
      resolveModelCandidates({
        supplyMode: options.supplyMode,
        gateway: options.gateway,
        discovered: discovery.result,
        modelOverride: options.capabilities?.modelOverride,
        supportedProtocols: options.capabilities?.supportedModelProtocols,
      }),
    [
      options.supplyMode,
      options.gateway,
      discovery.result,
      options.capabilities?.modelOverride,
      options.capabilities?.supportedModelProtocols,
    ],
  );
  const grouping = useMemo(
    () =>
      resolveModelCatalogGrouping({
        supplyMode: options.supplyMode,
        gateway: options.gateway,
        discovered: discovery.result,
        candidates,
      }),
    [options.supplyMode, options.gateway, discovery.result, candidates],
  );
  return {
    candidates,
    discovered: discovery.result,
    grouping,
    loading: discovery.loading,
  };
}
