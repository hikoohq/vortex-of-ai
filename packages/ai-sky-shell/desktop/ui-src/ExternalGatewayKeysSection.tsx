import { useEffect, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Notice,
  StatusBadge,
  formatVortexError,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { ExternalGatewayCredentialItem } from "./credentials-model.js";

const PROTOCOL_LABELS: Record<string, string> = {
  "openai-chat": "OpenAI Chat",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export interface ExternalGatewayKeyStatusState {
  configured: boolean;
  destinationChanged: boolean;
}

export interface ExternalGatewayKeysSectionProps {
  gateways: readonly ExternalGatewayCredentialItem[];
  statusByGatewayId: Readonly<Record<string, ExternalGatewayKeyStatusState>>;
  loading: boolean;
  focusItemId?: string | null;
  focusSeq: number;
  onSaveKey: (gatewayId: string, value: string) => Promise<void>;
  onDeleteKey: (gatewayId: string) => Promise<void>;
}

export function ExternalGatewayKeysSection({
  gateways,
  statusByGatewayId,
  loading,
  focusItemId,
  focusSeq,
  onSaveKey,
  onDeleteKey,
}: ExternalGatewayKeysSectionProps) {
  useUiLocale();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [showPlain, setShowPlain] = useState(false);
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const lastConsumedFocusSeqRef = useRef(0);

  // D1-14: Consume each deep-link focusSeq at most once so ordinary opendata.changed refreshes
  // never wipe an in-progress draft or reopen/reset editing state.
  useEffect(() => {
    if (!focusItemId || focusSeq <= 0 || lastConsumedFocusSeqRef.current === focusSeq) return;
    const matched = gateways.find((gw) => gw.id === focusItemId && gw.apiKeySecretRef);
    if (matched) {
      lastConsumedFocusSeqRef.current = focusSeq;
      setEditingId(matched.id);
      setDraftValue("");
      setShowPlain(false);
      setConfirmClearId(null);
    }
  }, [focusItemId, focusSeq, gateways]);

  // Reconcile if the gateway currently being edited was removed or no longer declares $secret.
  useEffect(() => {
    if (!editingId) return;
    const stillExists = gateways.some((gw) => gw.id === editingId && gw.apiKeySecretRef);
    if (!stillExists) {
      setEditingId(null);
      setDraftValue("");
      setShowPlain(false);
    }
  }, [editingId, gateways]);

  const beginEdit = (gatewayId: string) => {
    setEditingId(gatewayId);
    setDraftValue("");
    setShowPlain(false);
    setConfirmClearId(null);
    setErrorsById((prev) => {
      if (!prev[gatewayId]) return prev;
      const next = { ...prev };
      delete next[gatewayId];
      return next;
    });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraftValue("");
    setShowPlain(false);
  };

  const handleSave = async (gatewayId: string) => {
    if (busyId) return;
    if (!draftValue.trim()) {
      setErrorsById((prev) => ({
        ...prev,
        [gatewayId]: tr("sky.settings.credSecretEmptyErr", "请输入非空密钥值。"),
      }));
      return;
    }
    setBusyId(gatewayId);
    setErrorsById((prev) => {
      const next = { ...prev };
      delete next[gatewayId];
      return next;
    });
    try {
      await onSaveKey(gatewayId, draftValue);
      cancelEdit();
    } catch (err) {
      setErrorsById((prev) => ({ ...prev, [gatewayId]: formatVortexError(err) }));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (gatewayId: string) => {
    if (busyId) return;
    setBusyId(gatewayId);
    setErrorsById((prev) => {
      const next = { ...prev };
      delete next[gatewayId];
      return next;
    });
    try {
      await onDeleteKey(gatewayId);
      setConfirmClearId(null);
      if (editingId === gatewayId) cancelEdit();
    } catch (err) {
      setErrorsById((prev) => ({ ...prev, [gatewayId]: formatVortexError(err) }));
    } finally {
      setBusyId(null);
    }
  };

  const keyedGateways = gateways.filter((gw) => Boolean(gw.apiKeySecretRef));
  const missingKeyCount = keyedGateways.filter((gw) => {
    const st = statusByGatewayId[gw.id];
    return !st?.configured || Boolean(st?.destinationChanged);
  }).length;

  return (
    <div className="paper-settings-row" data-setting-row="externalGatewayKeys" data-cred-section="external-gateways">
      <div className="sky-cred-section-head">
        <h2>{tr("sky.settings.credExternalGwTitle", "外部网关密钥")}</h2>
        {gateways.length > 0 && (
          <StatusBadge
            tone={missingKeyCount > 0 ? "waiting" : "ok"}
            className="sky-cred-count-badge"
          >
            {missingKeyCount > 0
              ? tr("sky.settings.credMissingKeysCount", "{count} 个待填密钥", { count: missingKeyCount })
              : tr("sky.settings.credExternalCount", "共 {count} 个外部网关", { count: gateways.length })}
          </StatusBadge>
        )}
      </div>
      <fieldset>
        <p className="sky-cred-desc">
          {tr(
            "sky.settings.credExternalGwDesc",
            "管理开放格式 gateways/*.json 中 entryKind 为 external 的外部兼容网关（如 LiteLLM、magpie）。配置文件只声明 $secret 引用，密钥值由核心保险库物理隔离保存。",
          )}
        </p>

        {loading && gateways.length === 0 ? (
          <p className="paper-settings-status">{tr("sky.settings.credLoading", "正在读取目录与凭据状态…")}</p>
        ) : gateways.length === 0 ? (
          <div className="sky-cred-empty" data-cred-empty="external-gateways">
            <p className="sky-cred-empty-title">
              {tr("sky.settings.credNoExternalGw", "当前开放目录中没有外部网关条目（entryKind: \"external\"）。")}
            </p>
            <p className="sky-cred-empty-sub">
              {tr(
                "sky.settings.credNoExternalGwHint",
                "按开放格式在 gateways/<id>.json 写入外部网关后，即使未安装「万径通」，也可直接在此配置 API 密钥并供身份调用。",
              )}
            </p>
          </div>
        ) : (
          <ul className="sky-cred-list" data-cred-list="external-gateways">
            {gateways.map((gw) => {
              const needsKey = Boolean(gw.apiKeySecretRef);
              const keyStatus = statusByGatewayId[gw.id];
              const destinationChanged = Boolean(keyStatus?.destinationChanged);
              const configured = Boolean(keyStatus?.configured) && !destinationChanged;
              const hasStoredKey = configured || destinationChanged;
              const isEditing = editingId === gw.id;
              const isConfirmClear = confirmClearId === gw.id;
              const isBusy = busyId === gw.id;
              const isFocused = focusItemId === gw.id;
              const errText = errorsById[gw.id];

              return (
                <li
                  key={gw.id}
                  className={`sky-cred-card${needsKey && !configured ? " is-attention" : ""}${isFocused ? " is-focused" : ""}`}
                  data-cred-item={gw.id}
                  data-external-gateway={gw.id}
                >
                  <div className="sky-cred-card-head">
                    <div className="sky-cred-card-title-group">
                      <h3 className="sky-cred-card-title">{gw.name}</h3>
                      <span className="sky-cred-mono-chip">{gw.id}</span>
                      <span className="sky-cred-mono-chip">{PROTOCOL_LABELS[gw.protocol] ?? gw.protocol}</span>
                    </div>
                    <StatusBadge
                      tone={!needsKey ? "idle" : destinationChanged ? "error" : configured ? "ok" : "waiting"}
                    >
                      {!needsKey
                        ? tr("sky.settings.credNoKeyNeeded", "无需密钥")
                        : destinationChanged
                          ? tr("sky.settings.credDestChangedBadge", "目的地已变更")
                          : configured
                            ? tr("sky.settings.credConfigured", "已录入")
                            : tr("sky.settings.credNotConfigured", "未录入")}
                    </StatusBadge>
                  </div>

                  <dl className="sky-cred-facts">
                    <div className="sky-cred-fact-row">
                      <dt>{tr("sky.settings.credEndpoint", "服务地址")}</dt>
                      <dd className="sky-cred-mono">{gw.endpoint}</dd>
                    </div>
                    {(gw.defaultModel || gw.modelCount > 0) && (
                      <div className="sky-cred-fact-row">
                        <dt>{tr("sky.settings.credModels", "模型声明")}</dt>
                        <dd>
                          {gw.defaultModel && <span className="sky-cred-mono">{gw.defaultModel}</span>}
                          {gw.modelCount > 0 && (
                            <span className="sky-cred-meta-muted">
                              {gw.defaultModel ? " · " : ""}
                              {tr("sky.settings.credModelCount", "{count} 个模型", { count: gw.modelCount })}
                            </span>
                          )}
                        </dd>
                      </div>
                    )}
                    {gw.apiKeySecretRef && (
                      <div className="sky-cred-fact-row">
                        <dt>{tr("sky.settings.credSecretRef", "凭据引用")}</dt>
                        <dd className="sky-cred-mono">{gw.apiKeySecretRef}</dd>
                      </div>
                    )}
                  </dl>

                  {needsKey && destinationChanged && (
                    <Notice
                      tone="warn"
                      text={tr(
                        "sky.settings.credDestChangedNotice",
                        "该外部网关的服务地址、协议或密钥引用已变更，旧密钥已停用。请核对服务地址后重新录入 API 密钥，或清除旧密钥。",
                      )}
                    />
                  )}

                  {needsKey && !isEditing && !isConfirmClear && (
                    <div className="sky-cred-card-actions">
                      <Button
                        size="small"
                        variant={configured ? "quiet" : "primary"}
                        disabled={busyId !== null}
                        data-action="edit-external-gw-key"
                        data-gateway-id={gw.id}
                        onClick={() => beginEdit(gw.id)}
                      >
                        {destinationChanged
                          ? tr("sky.settings.credReenterKey", "重新录入密钥")
                          : configured
                            ? tr("sky.settings.credUpdateKey", "更新密钥")
                            : tr("sky.settings.credSetKey", "录入密钥")}
                      </Button>
                      {hasStoredKey && (
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={busyId !== null}
                          data-action="request-clear-external-gw-key"
                          onClick={() => {
                            setConfirmClearId(gw.id);
                            setEditingId(null);
                          }}
                        >
                          {tr("sky.settings.credClearKey", "清除")}
                        </Button>
                      )}
                    </div>
                  )}

                  {needsKey && isEditing && (
                    <div className="sky-cred-secret-editor">
                      <div className="sky-cred-secret-input-wrap">
                        <input
                          type={showPlain ? "text" : "password"}
                          autoComplete="off"
                          className="sp-input sp-input--mono sky-cred-secret-input"
                          aria-label={tr("sky.settings.credExternalGwKeyAria", "{name} API 密钥", { name: gw.name })}
                          placeholder={tr("sky.settings.credExternalGwPlaceholder", "输入外部网关 API Key（写入核心保险库）")}
                          value={draftValue}
                          onChange={(e) => setDraftValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void handleSave(gw.id);
                            if (e.key === "Escape") cancelEdit();
                          }}
                        />
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={isBusy}
                          onClick={() => setShowPlain((prev) => !prev)}
                        >
                          {showPlain
                            ? tr("sky.settings.credHidePlain", "隐藏")
                            : tr("sky.settings.credShowPlain", "显示")}
                        </Button>
                      </div>
                      <div className="sky-cred-secret-editor-actions">
                        <Button
                          size="small"
                          variant="primary"
                          busy={isBusy}
                          disabled={busyId !== null}
                          data-action="save-external-gw-key"
                          onClick={() => void handleSave(gw.id)}
                        >
                          {tr("sky.settings.credSaveBtn", "保存到保险库")}
                        </Button>
                        <Button size="small" variant="quiet" disabled={isBusy} onClick={cancelEdit}>
                          {tr("sky.settings.credCancelBtn", "取消")}
                        </Button>
                      </div>
                    </div>
                  )}

                  {needsKey && isConfirmClear && (
                    <div className="sky-cred-confirm-clear">
                      <span>
                        {tr(
                          "sky.settings.credConfirmClearGw",
                          "确认从核心保险库清除外部网关「{name}」的 API 密钥？",
                          { name: gw.name },
                        )}
                      </span>
                      <div className="sky-cred-secret-editor-actions">
                        <Button
                          size="small"
                          variant="danger"
                          busy={isBusy}
                          disabled={busyId !== null}
                          data-action="confirm-clear-external-gw-key"
                          onClick={() => void handleDelete(gw.id)}
                        >
                          {tr("sky.settings.credConfirmClearBtn", "确认清除")}
                        </Button>
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={isBusy}
                          onClick={() => setConfirmClearId(null)}
                        >
                          {tr("sky.settings.credCancelBtn", "取消")}
                        </Button>
                      </div>
                    </div>
                  )}

                  {errText && <Notice tone="error" text={errText} />}
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
    </div>
  );
}
