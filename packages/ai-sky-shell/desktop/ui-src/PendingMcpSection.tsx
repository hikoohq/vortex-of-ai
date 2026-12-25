import { useEffect, useMemo, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  EmptyState,
  Notice,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  extractMcpConfigSecretRefs,
  formatMcpConfigExecutionSummary,
  type McpPreviewResponse,
  type McpSecretRefSpec,
  type ReferencedMcpBinding,
} from "./credentials-model.js";

export interface McpBindingPreviewState {
  preview?: McpPreviewResponse;
  error?: string;
}

export interface PendingMcpSectionProps {
  scopeKey?: string;
  bindings: readonly ReferencedMcpBinding[];
  previews: Readonly<Record<string, McpBindingPreviewState>>;
  mcpSecretConfigured: Readonly<Record<string, boolean>>;
  unreferencedMcpCount: number;
  loading: boolean;
  focusItemId?: string | null;
  onConfirm: (binding: ReferencedMcpBinding, digest: string, values: Record<string, string>) => Promise<void>;
}

export function PendingMcpSection({
  scopeKey,
  bindings,
  previews,
  mcpSecretConfigured,
  unreferencedMcpCount,
  loading,
  focusItemId,
  onConfirm,
}: PendingMcpSectionProps) {
  const locale = useUiLocale();
  const toast = usePaperToast();
  const listSep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [showGranted, setShowGranted] = useState(false);
  const prevDigestsRef = useRef<Record<string, string>>({});
  const prevScopeRef = useRef<{ scopeKey: string | undefined; onConfirm: typeof onConfirm }>({
    scopeKey,
    onConfirm,
  });

  // W3-B05: Reset secret drafts whenever the owning node scope or confirmation target changes.
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scopeKey === scopeKey && prev.onConfirm === onConfirm) return;
    prevScopeRef.current = { scopeKey, onConfirm };
    setSecretDrafts({});
    setBusyKey(null);
    prevDigestsRef.current = {};
  }, [scopeKey, onConfirm]);

  // D1-8: Automatically prune hidden/stale drafts when a secret becomes configured in Vault
  // or when a binding's preview digest changes.
  useEffect(() => {
    const changedBindings = new Set<string>();
    const nextDigests: Record<string, string> = {};
    for (const [bindingKey, state] of Object.entries(previews)) {
      const digest = state?.preview?.digest;
      if (digest) {
        nextDigests[bindingKey] = digest;
        const prevDigest = prevDigestsRef.current[bindingKey];
        if (prevDigest && prevDigest !== digest) changedBindings.add(bindingKey);
      }
    }
    prevDigestsRef.current = nextDigests;

    setSecretDrafts((prev) => {
      let mutated = false;
      const next: Record<string, string> = {};
      for (const [draftKey, val] of Object.entries(prev)) {
        const sepIdx = draftKey.indexOf("::");
        const bindingKey = sepIdx >= 0 ? draftKey.slice(0, sepIdx) : "";
        const secretRef = sepIdx >= 0 ? draftKey.slice(sepIdx + 2) : "";
        if (changedBindings.has(bindingKey) || mcpSecretConfigured[secretRef]) {
          mutated = true;
          continue;
        }
        next[draftKey] = val;
      }
      return mutated ? next : prev;
    });
  }, [mcpSecretConfigured, previews]);

  const { pendingList, grantedList } = useMemo(() => {
    const pending: ReferencedMcpBinding[] = [];
    const granted: ReferencedMcpBinding[] = [];
    for (const item of bindings) {
      const state = previews[item.bindingKey];
      if (!item.harnessMissing && state?.preview?.granted) {
        granted.push(item);
      } else {
        pending.push(item);
      }
    }
    const rank = (item: ReferencedMcpBinding) => {
      if (item.harnessMissing) return 0;
      const st = previews[item.bindingKey];
      if (st?.error) return 1;
      if (st?.preview?.approvalState === "changed") return 2;
      return 3;
    };
    pending.sort((a, b) => rank(a) - rank(b) || a.mcpName.localeCompare(b.mcpName));
    return { pendingList: pending, grantedList: granted };
  }, [bindings, previews]);

  const handleConfirmClick = async (
    binding: ReferencedMcpBinding,
    digest: string,
    visibleMissingRefs: readonly McpSecretRefSpec[],
  ) => {
    if (busyKey) return;
    setBusyKey(binding.bindingKey);
    // D1-8: Submit only currently visible, still-unconfigured refs from the reviewed preview config.
    const values: Record<string, string> = {};
    for (const ref of visibleMissingRefs) {
      if (mcpSecretConfigured[ref.secretRef]) continue;
      const draftKey = `${binding.bindingKey}::${ref.secretRef}`;
      const raw = secretDrafts[draftKey];
      if (typeof raw === "string" && raw.trim()) {
        values[ref.secretRef] = raw;
      }
    }
    try {
      await onConfirm(binding, digest, values);
      setSecretDrafts((prev) => {
        const next = { ...prev };
        for (const ref of visibleMissingRefs) {
          delete next[`${binding.bindingKey}::${ref.secretRef}`];
        }
        return next;
      });
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="paper-settings-row" data-setting-row="pendingMcp" data-cred-section="pending-mcp">
      <div className="sky-cred-section-head">
        <h2>{tr("sky.settings.credPendingMcpTitle", "待确认的 MCP")}</h2>
        {!(loading && bindings.length === 0) && (
          <StatusBadge tone={pendingList.length > 0 ? "waiting" : "ok"} className="sky-cred-count-badge">
            {pendingList.length > 0
              ? tr("sky.settings.credPendingCount", "{count} 项待确认", { count: pendingList.length })
              : tr("sky.settings.credAllConfirmed", "全部已确认")}
          </StatusBadge>
        )}
      </div>
      <fieldset>
        <p className="sky-cred-desc">
          {tr(
            "sky.settings.credPendingMcpDesc",
            "被身份或工具组合引用、但尚未签认或配置摘要已变更的 MCP 将在此列出。即使未安装「工具」，也可直接核对命令与摘要并签认生效。",
          )}
        </p>

        {loading && bindings.length === 0 ? (
          <EmptyState
            inline
            loading
            skeletonLines={2}
            loadingText={tr("sky.settings.credLoading", "正在读取目录与凭据状态…")}
          />
        ) : pendingList.length === 0 ? (
          <div className="sky-cred-empty" data-cred-empty="pending-mcp">
            <p className="sky-cred-empty-title">
              {bindings.length === 0
                ? tr("sky.settings.credNoReferencedMcp", "当前没有被身份引用的 MCP。")
                : tr("sky.settings.credNoPendingMcp", "所有被身份引用的 MCP 均已完成当前摘要签认。")}
            </p>
            {unreferencedMcpCount > 0 && (
              <p className="sky-cred-empty-sub">
                {tr(
                  "sky.settings.credUnreferencedMcpHint",
                  "另有 {count} 个 MCP 尚未关联到任何身份；关联后将自动出现在此列表，其密钥可直接在下方预先配置。",
                  { count: unreferencedMcpCount },
                )}
              </p>
            )}
          </div>
        ) : (
          <ul className="sky-cred-list" data-cred-list="pending-mcp">
            {pendingList.map((binding) => {
              const state = previews[binding.bindingKey];
              const preview = state?.preview;
              const previewConfig = preview?.target?.config;
              const isChanged = preview?.approvalState === "changed";
              const isFocused = focusItemId === binding.mcpId || focusItemId === binding.bindingKey;
              // D1-2: Display & sign exclusively from preview.target.config (same snapshot as preview.digest).
              const previewSecretRefs = previewConfig ? extractMcpConfigSecretRefs(previewConfig) : [];
              const missingSecrets = previewSecretRefs.filter(
                (ref) => !mcpSecretConfigured[ref.secretRef],
              );
              const unfilledMissingSecrets = missingSecrets.filter((ref) => {
                const raw = secretDrafts[`${binding.bindingKey}::${ref.secretRef}`];
                return typeof raw !== "string" || !raw.trim();
              });
              const execSummary = previewConfig
                ? formatMcpConfigExecutionSummary(previewConfig, preview?.target?.command)
                : "";
              const previewReady = !binding.harnessMissing && Boolean(preview?.digest && previewConfig) && !state?.error;
              const canConfirm = previewReady && unfilledMissingSecrets.length === 0;

              return (
                <li
                  key={binding.bindingKey}
                  className={`sky-cred-card ${isChanged ? "is-changed" : "is-attention"}${isFocused ? " is-focused" : ""}`}
                  data-cred-item={binding.mcpId}
                  data-mcp-binding={binding.bindingKey}
                >
                  <div className="sky-cred-card-head">
                    <div className="sky-cred-card-title-group">
                      <h3 className="sky-cred-card-title" title={binding.mcpId}>{binding.mcpName}</h3>
                      {previewConfig && <span className="sky-cred-mono-chip">{previewConfig.type}</span>}
                    </div>
                    <StatusBadge tone={binding.harnessMissing || state?.error ? "error" : "waiting"}>
                      {binding.harnessMissing
                        ? tr("sky.settings.credHarnessMissing", "引擎未登记")
                        : state?.error
                          ? tr("sky.settings.credPreviewError", "目标解析失败")
                          : isChanged
                            ? tr("sky.settings.credDigestChanged", "摘要已变更 · 需重新确认")
                            : tr("sky.settings.credPendingApproval", "待首次确认")}
                    </StatusBadge>
                  </div>

                  <dl className="sky-cred-facts">
                    <div className="sky-cred-fact-row">
                      <dt>{tr("sky.settings.credTargetHarness", "目标引擎")}</dt>
                      <dd title={binding.harnessId}>
                        <span>
                          {binding.harnessMissing && binding.harnessName === binding.harnessId
                            ? tr("sky.settings.credUnregisteredHarness", "未登记引擎")
                            : binding.harnessName}
                        </span>
                      </dd>
                    </div>
                    <div className="sky-cred-fact-row">
                      <dt>{tr("sky.settings.credReferencedBy", "引用身份")}</dt>
                      <dd>{binding.referencedBy.map((id) => id.name).join(listSep)}</dd>
                    </div>
                    {previewConfig && (
                      <div className="sky-cred-fact-row">
                        <dt>
                          {previewConfig.type === "stdio"
                            ? tr("sky.settings.credCommand", "执行命令")
                            : tr("sky.settings.credEndpoint", "服务地址")}
                        </dt>
                        <dd className="sky-cred-mono">{execSummary}</dd>
                      </div>
                    )}
                    {preview?.target?.cwd && (
                      <div className="sky-cred-fact-row">
                        <dt>{tr("sky.settings.credCwd", "工作目录")}</dt>
                        <dd className="sky-cred-mono">{preview.target.cwd}</dd>
                      </div>
                    )}
                    {preview?.digest && (
                      <div className="sky-cred-fact-row">
                        <dt>{tr("sky.settings.credDigest", "绑定摘要")}</dt>
                        <dd className="sky-cred-mono" title={preview.digest}>
                          {preview.digest.slice(0, 16)}…
                        </dd>
                      </div>
                    )}
                  </dl>

                  {binding.harnessMissing && (
                    <Notice
                      tone="error"
                      text={
                        binding.harnessName && binding.harnessName !== binding.harnessId
                          ? tr(
                              "sky.settings.credHarnessMissingDescNamed",
                              "未找到引擎「{harnessName}」，请先登记该本机引擎后再确认 MCP。",
                              { harnessName: binding.harnessName },
                            )
                          : tr(
                              "sky.settings.credHarnessMissingDesc",
                              "未找到对应的本机 AI 引擎，请先登记该引擎后再确认 MCP。",
                            )
                      }
                    />
                  )}
                  {state?.error && <Notice tone="error" text={state.error} />}
                  {!binding.harnessMissing && !state?.error && !previewConfig && !loading && (
                    <Notice
                      tone="warn"
                      text={tr(
                        "sky.settings.credPreviewUnavailable",
                        "暂未获取该绑定对应的实时预览快照，已暂停签认，请点击「刷新状态」后重试。",
                      )}
                    />
                  )}

                  {previewReady && missingSecrets.length > 0 && (
                    <div className="sky-cred-inline-secrets">
                      <p className="sky-cred-inline-secrets-hint">
                        {tr(
                          "sky.settings.credInlineSecretsHint",
                          "该 MCP 声明了以下尚未录入的必填密钥，请全部填写后再点击确认（或先在下方「MCP 密钥」录入后刷新）：",
                        )}
                      </p>
                      {missingSecrets.map((ref) => {
                        const draftKey = `${binding.bindingKey}::${ref.secretRef}`;
                        return (
                          <div key={ref.secretRef} className="sky-cred-inline-secret-field">
                            <label className="sky-cred-secret-label" htmlFor={`cred-inline-${draftKey}`}>
                              <span className="sky-cred-mono">{ref.key}</span>
                              <span className="sky-cred-scope-pill">{ref.scope}</span>
                            </label>
                            <input
                              id={`cred-inline-${draftKey}`}
                              type="password"
                              autoComplete="off"
                              className="sp-input sp-input--mono sky-cred-secret-input"
                              placeholder={tr("sky.settings.credSecretPlaceholder", "输入密钥值（写入核心保险库）")}
                              value={secretDrafts[draftKey] ?? ""}
                              onChange={(e) =>
                                setSecretDrafts((prev) => ({ ...prev, [draftKey]: e.target.value }))
                              }
                            />
                          </div>
                        );
                      })}
                      {unfilledMissingSecrets.length > 0 && (
                        <Notice
                          tone="warn"
                          text={tr(
                            "sky.settings.credMissingSecretsBlockHint",
                            "请先补齐必填密钥：{keys}，补齐后方可确认生效。",
                            { keys: unfilledMissingSecrets.map((ref) => ref.key).join(listSep) },
                          )}
                        />
                      )}
                    </div>
                  )}

                  <div className="sky-cred-card-actions">
                    <Button
                      size="small"
                      variant="primary"
                      busy={busyKey === binding.bindingKey}
                      disabled={!canConfirm || busyKey !== null}
                      data-action="confirm-mcp"
                      data-mcp-id={binding.mcpId}
                      data-harness-id={binding.harnessId}
                      onClick={() =>
                        preview?.digest && void handleConfirmClick(binding, preview.digest, missingSecrets)
                      }
                    >
                      {isChanged
                        ? tr("sky.settings.credReconfirmBtn", "重新确认当前摘要")
                        : tr("sky.settings.credConfirmBtn", "确认并生效")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {grantedList.length > 0 && (
          <div className="sky-cred-granted-wrap">
            <button
              type="button"
              className="sky-cred-disclosure-btn"
              aria-expanded={showGranted}
              onClick={() => setShowGranted((prev) => !prev)}
            >
              <span>
                {showGranted
                  ? tr("sky.settings.credHideGranted", "收起已确认的 MCP 绑定（{count}）", { count: grantedList.length })
                  : tr("sky.settings.credShowGranted", "查看已确认的 MCP 绑定（{count}）", { count: grantedList.length })}
              </span>
            </button>
            {showGranted && (
              <ul className="sky-cred-granted-list" data-cred-list="granted-mcp">
                {grantedList.map((binding) => {
                  const preview = previews[binding.bindingKey]?.preview;
                  return (
                    <li key={binding.bindingKey} className="sky-cred-granted-row">
                      <div className="sky-cred-granted-main">
                        <strong title={binding.mcpId}>{binding.mcpName}</strong>
                        <span
                          className="sky-cred-meta-muted"
                          title={`${binding.mcpId} → ${binding.harnessName}`}
                        >
                          → {binding.harnessName}
                        </span>
                      </div>
                      <div className="sky-cred-granted-tail">
                        {preview?.digest && (
                          <span className="sky-cred-mono-chip" title={preview.digest}>
                            {preview.digest.slice(0, 10)}…
                          </span>
                        )}
                        <StatusBadge tone="ok">{tr("sky.settings.credConfirmedBadge", "已签认")}</StatusBadge>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </fieldset>
    </div>
  );
}
