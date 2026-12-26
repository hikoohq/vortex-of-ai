import { useEffect, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  EmptyState,
  StatusBadge,
  formatVortexError,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type { McpSecretGroup } from "./credentials-model.js";

export interface McpSecretsSectionProps {
  scopeKey?: string;
  groups: readonly McpSecretGroup[];
  configuredByRef: Readonly<Record<string, boolean>>;
  loading: boolean;
  focusItemId?: string | null;
  onSaveSecret: (mcpId: string, key: string, value: string) => Promise<void>;
  onDeleteSecret: (mcpId: string, key: string) => Promise<void>;
}

export function McpSecretsSection({
  scopeKey,
  groups,
  configuredByRef,
  loading,
  focusItemId,
  onSaveSecret,
  onDeleteSecret,
}: McpSecretsSectionProps) {
  const locale = useUiLocale();
  const toast = usePaperToast();
  const listSep = locale.toLowerCase().startsWith("zh") ? "、" : ", ";
  const [editingRef, setEditingRef] = useState<string | null>(null);
  const [draftValue, setDraftValue] = useState("");
  const [showPlain, setShowPlain] = useState(false);
  const [confirmClearRef, setConfirmClearRef] = useState<string | null>(null);
  const [busyRef, setBusyRef] = useState<string | null>(null);
  const prevScopeRef = useRef<{ scopeKey: string | undefined; onSaveSecret: typeof onSaveSecret }>({
    scopeKey,
    onSaveSecret,
  });

  // W3-B05: Reset secret drafts and confirmations whenever the owning node scope or write target changes.
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scopeKey === scopeKey && prev.onSaveSecret === onSaveSecret) return;
    prevScopeRef.current = { scopeKey, onSaveSecret };
    setEditingRef(null);
    setDraftValue("");
    setShowPlain(false);
    setConfirmClearRef(null);
    setBusyRef(null);
  }, [scopeKey, onSaveSecret]);

  const beginEdit = (secretRef: string) => {
    setEditingRef(secretRef);
    setDraftValue("");
    setShowPlain(false);
    setConfirmClearRef(null);
  };

  const cancelEdit = () => {
    setEditingRef(null);
    setDraftValue("");
    setShowPlain(false);
  };

  const handleSave = async (mcpId: string, key: string, secretRef: string) => {
    if (busyRef) return;
    if (!draftValue.trim()) {
      toast.push({ tone: "error", text: tr("sky.settings.credSecretEmptyErr", "请输入非空密钥值。") });
      return;
    }
    setBusyRef(secretRef);
    try {
      await onSaveSecret(mcpId, key, draftValue);
      cancelEdit();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setBusyRef(null);
    }
  };

  const handleDelete = async (mcpId: string, key: string, secretRef: string) => {
    if (busyRef) return;
    setBusyRef(secretRef);
    try {
      await onDeleteSecret(mcpId, key);
      setConfirmClearRef(null);
      if (editingRef === secretRef) cancelEdit();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setBusyRef(null);
    }
  };

  const missingCount = groups.reduce(
    (sum, g) => sum + g.secretRefs.filter((r) => !configuredByRef[r.secretRef]).length,
    0,
  );

  return (
    <div className="paper-settings-row" data-setting-row="mcpSecrets" data-cred-section="mcp-secrets">
      <div className="sky-cred-section-head">
        <h2>{tr("sky.settings.credMcpSecretsTitle", "MCP 密钥")}</h2>
        {groups.length > 0 && (
          <StatusBadge tone={missingCount > 0 ? "waiting" : "ok"} className="sky-cred-count-badge">
            {missingCount > 0
              ? tr("sky.settings.credMissingSecretsCount", "{count} 项未录入", { count: missingCount })
              : tr("sky.settings.credAllSecretsSaved", "全部已录入")}
          </StatusBadge>
        )}
      </div>
      <fieldset>
        <p className="sky-cred-desc">
          {tr(
            "sky.settings.credMcpSecretsDesc",
            "管理 MCP 工具所需的环境变量与请求头密钥。明文仅加密保存在核心保险库，不写回开放配置文件；与「工具」中的密钥入口保持互通。",
          )}
        </p>

        {loading && groups.length === 0 ? (
          <EmptyState
            inline
            loading
            skeletonLines={2}
            loadingText={tr("sky.settings.credLoading", "正在读取目录与凭据状态…")}
          />
        ) : groups.length === 0 ? (
          <div className="sky-cred-empty" data-cred-empty="mcp-secrets">
            <p className="sky-cred-empty-title">
              {tr("sky.settings.credNoMcpSecrets", "当前没有需要配置密钥的 MCP 工具。")}
            </p>
          </div>
        ) : (
          <ul className="sky-cred-list" data-cred-list="mcp-secrets">
            {groups.map((group) => {
              const isFocused = focusItemId === group.mcpId;
              return (
                <li
                  key={group.mcpId}
                  className={`sky-cred-card${isFocused ? " is-focused" : ""}`}
                  data-cred-item={group.mcpId}
                  data-mcp-secret-group={group.mcpId}
                >
                  <div className="sky-cred-card-head">
                    <div className="sky-cred-card-title-group">
                      <h3 className="sky-cred-card-title" title={group.mcpId}>{group.mcpName}</h3>
                      <span className="sky-cred-mono-chip">{group.transport}</span>
                    </div>
                    {group.referencedBy.length > 0 && (
                      <span className="sky-cred-meta-muted">
                        {tr("sky.settings.credUsedByShort", "引用：{names}", {
                          names: group.referencedBy.map((item) => item.name).join(listSep),
                        })}
                      </span>
                    )}
                  </div>

                  <div className="sky-cred-secret-rows">
                    {group.secretRefs.map((ref) => {
                      const configured = Boolean(configuredByRef[ref.secretRef]);
                      const isEditing = editingRef === ref.secretRef;
                      const isConfirmClear = confirmClearRef === ref.secretRef;
                      const isBusy = busyRef === ref.secretRef;

                      return (
                        <div key={ref.secretRef} className="sky-cred-secret-row" data-mcp-secret-ref={ref.secretRef}>
                          <div className="sky-cred-secret-row-top">
                            <div className="sky-cred-secret-ident">
                              <span className="sky-cred-mono sky-cred-secret-key">{ref.key}</span>
                              <span className="sky-cred-scope-pill">{ref.scope}</span>
                              <span className="sky-cred-mono sky-cred-secret-ref">{ref.secretRef}</span>
                            </div>
                            <div className="sky-cred-secret-status-actions">
                              <StatusBadge tone={configured ? "ok" : "waiting"}>
                                {configured
                                  ? tr("sky.settings.credConfigured", "已录入")
                                  : tr("sky.settings.credNotConfigured", "未录入")}
                              </StatusBadge>
                              {!isEditing && !isConfirmClear && (
                                <>
                                  <Button
                                    size="small"
                                    variant={configured ? "quiet" : "primary"}
                                    disabled={busyRef !== null}
                                    data-action="edit-mcp-secret"
                                    data-secret-ref={ref.secretRef}
                                    onClick={() => beginEdit(ref.secretRef)}
                                  >
                                    {configured
                                      ? tr("sky.settings.credUpdateKey", "更新密钥")
                                      : tr("sky.settings.credSetKey", "录入密钥")}
                                  </Button>
                                  {configured && (
                                    <Button
                                      size="small"
                                      variant="quiet"
                                      disabled={busyRef !== null}
                                      data-action="request-clear-mcp-secret"
                                      onClick={() => {
                                        setConfirmClearRef(ref.secretRef);
                                        setEditingRef(null);
                                      }}
                                    >
                                      {tr("sky.settings.credClearKey", "清除")}
                                    </Button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>

                          {isEditing && (
                            <div className="sky-cred-secret-editor">
                              <div className="sky-cred-secret-input-wrap">
                                <input
                                  type={showPlain ? "text" : "password"}
                                  autoComplete="off"
                                  className="sp-input sp-input--mono sky-cred-secret-input"
                                  aria-label={ref.key}
                                  placeholder={tr("sky.settings.credSecretPlaceholder", "输入密钥值（写入核心保险库）")}
                                  value={draftValue}
                                  onChange={(e) => setDraftValue(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") void handleSave(group.mcpId, ref.key, ref.secretRef);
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
                                  disabled={busyRef !== null}
                                  data-action="save-mcp-secret"
                                  onClick={() => void handleSave(group.mcpId, ref.key, ref.secretRef)}
                                >
                                  {tr("sky.settings.credSaveBtn", "保存到保险库")}
                                </Button>
                                <Button size="small" variant="quiet" disabled={isBusy} onClick={cancelEdit}>
                                  {tr("sky.settings.credCancelBtn", "取消")}
                                </Button>
                              </div>
                            </div>
                          )}

                          {isConfirmClear && (
                            <div className="sky-cred-confirm-clear">
                              <span>
                                {tr(
                                  "sky.settings.credConfirmClearMcp",
                                  "确认从核心保险库清除「{key}」？下次使用该 MCP 前需重新录入。",
                                  { key: ref.key },
                                )}
                              </span>
                              <div className="sky-cred-secret-editor-actions">
                                <Button
                                  size="small"
                                  variant="danger"
                                  busy={isBusy}
                                  disabled={busyRef !== null}
                                  data-action="confirm-clear-mcp-secret"
                                  onClick={() => void handleDelete(group.mcpId, ref.key, ref.secretRef)}
                                >
                                  {tr("sky.settings.credConfirmClearBtn", "确认清除")}
                                </Button>
                                <Button
                                  size="small"
                                  variant="quiet"
                                  disabled={isBusy}
                                  onClick={() => setConfirmClearRef(null)}
                                >
                                  {tr("sky.settings.credCancelBtn", "取消")}
                                </Button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
    </div>
  );
}
