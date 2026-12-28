import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { validateHikooIdInput } from "../../hikoo-id.js";
import { tr } from "../../i18n.js";
import { AvatarBadge, resolveAvatarSrc, type AvatarBadgeTone } from "../avatar-badge.js";
import { useUiBridge, useUiLocale } from "../bridge.js";
import { resolveReadableName } from "../readable-label.js";
import type { IdentityReferenceItem, IdentityReferencesResult } from "./IdentityReferencesSection.js";
import { Button, Notice } from "../controls.js";
import { prepareAvatarUpload } from "../image-upload.js";
import { Field, focusFormField } from "../inputs.js";
import { usePaperToast } from "../paper-toast.js";
import { ResourceIdField } from "../resource-id-field.js";
import { LightDialog } from "../surfaces.js";
import { formatIdentityError, type IdentityWorkbenchItem } from "./model.js";

export interface SharedAvatarFieldProps {
  id: string;
  value: string;
  displayName: string;
  tone: AvatarBadgeTone;
  readOnly?: boolean;
  onChange: (next: string) => void;
  onUploadingChange?: (busy: boolean) => void;
}

export function isInvalidAvatarUri(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && (trimmed.startsWith("vortex://") || resolveAvatarSrc(trimmed) === null);
}

export function SharedAvatarField({
  id,
  value,
  displayName,
  tone,
  readOnly = false,
  onChange,
  onUploadingChange,
}: SharedAvatarFieldProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const [uploading, setUploading] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trimmed = value.trim();
  const invalidUri = isInvalidAvatarUri(value);
  const msgId = `${id}-msg`;

  const handleFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!bridge) {
      toast.push({
        tone: "error",
        text: tr("shared.identity.avatarNoBridge", "当前环境未连接宿主桥接，无法上传本地图片。"),
      });
      return;
    }
    setUploading(true);
    onUploadingChange?.(true);
    try {
      const prepared = await prepareAvatarUpload(file);
      const res = await bridge.invoke<{ uri: string }>("avatars.import", {
        dataBase64: prepared.dataBase64,
        mimeType: prepared.mimeType,
      });
      if (!mountedRef.current) return;
      if (typeof res?.uri === "string" && res.uri.trim()) {
        onChange(res.uri.trim());
      } else {
        toast.push({
          tone: "error",
          text: tr("shared.identity.avatarEmptyUri", "头像上传未返回有效地址。"),
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      toast.push({ tone: "error", text: formatIdentityError(err) });
    } finally {
      if (mountedRef.current) {
        setUploading(false);
        onUploadingChange?.(false);
      }
    }
  };

  if (readOnly) {
    return (
      <Field label={tr("shared.identity.avatarLabel", "头像")}>
        <div className="sp-idw-avatar-row">
          <AvatarBadge src={trimmed || undefined} name={displayName} size="l" tone={tone} />
          <span className="sp-field-hint">{tr("shared.identity.avatarLockedHint", "基类默认头像为只读。")}</span>
        </div>
      </Field>
    );
  }

  return (
    <Field
      label={tr("shared.identity.avatarLabelOpt", "头像（可选）")}
      htmlFor={id}
      messageId={msgId}
      reserveMessageSlot={2}
      error={invalidUri ? tr("shared.identity.avatarInvalid", "头像地址格式无效。") : undefined}
      hint={tr("shared.identity.avatarHint", "支持上传本地 PNG/JPG/WebP（自动裁剪压缩）或填写图片 URL。")}
    >
      <div className="sp-idw-avatar-editor">
        <AvatarBadge src={trimmed || undefined} name={displayName} size="xl" tone={tone} />
        <div className="sp-idw-avatar-controls">
          <div className="sp-idw-avatar-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="sp-idw-sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => void handleFilePicked(event)}
            />
            <Button size="small" busy={uploading} onClick={() => fileInputRef.current?.click()}>
              {tr("shared.identity.avatarUpload", "上传图片…")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={!trimmed || uploading}
              onClick={() => {
                onChange("");
              }}
            >
              {tr("shared.identity.avatarClear", "清除")}
            </Button>
          </div>
          <input
            id={id}
            className="sp-input sp-input--mono"
            name="avatar"
            value={value}
            disabled={uploading}
            aria-invalid={invalidUri || undefined}
            aria-describedby={msgId}
            placeholder="https://... / data:image/..."
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
        </div>
      </div>
    </Field>
  );
}

export interface SharedCopyIdentityDrawerProps {
  target: IdentityWorkbenchItem | null;
  existingIds?: ReadonlySet<string>;
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (newId: string, name: string) => void;
}

export function SharedCopyIdentityDrawer({
  target,
  existingIds,
  busy,
  error: _error,
  onClose,
  onSubmit,
}: SharedCopyIdentityDrawerProps) {
  useUiLocale();
  const toast = usePaperToast();
  const idPrefix = useId();
  const [cached, setCached] = useState<IdentityWorkbenchItem | null>(target);
  const [newId, setNewId] = useState("");
  const [copyName, setCopyName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);

  useEffect(() => {
    if (!target) return;
    setCached(target);
    setNewId("");
    setCopyName(tr("shared.identity.copySuffix", "{name} 副本", { name: target.name }));
    setSubmitted(false);
    setOpenSeq((n) => n + 1);
  }, [target]);

  const shown = target ?? cached;
  const defaultCopyName = shown ? tr("shared.identity.copySuffix", "{name} 副本", { name: shown.name }) : "";
  const hasDraft = Boolean(newId.trim()) || (Boolean(shown) && copyName !== defaultCopyName);

  const handleCopySubmit = () => {
    setSubmitted(true);
    const check = validateHikooIdInput(newId, { required: true, existingIds });
    if (!check.valid) {
      toast.push({ tone: "error", text: check.message });
      focusFormField(`${idPrefix}-new-id`);
      return;
    }
    onSubmit(newId, copyName);
  };

  return (
    <LightDialog
      open={Boolean(target)}
      onClose={onClose}
      closeOnBackdrop={!hasDraft}
      onExited={() => {
        if (!target) setCached(null);
      }}
      size="sm"
      busy={busy}
      eyebrow={tr("shared.identity.copyEyebrow", "复制派生身份")}
      title={shown ? tr("shared.identity.copyTitle", "复制「{name}」", { name: shown.name }) : undefined}
      footer={
        shown ? (
          <>
            <Button size="small" disabled={busy} onClick={onClose}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button size="small" variant="primary" type="submit" form={`${idPrefix}-form`} busy={busy}>
              {tr("shared.identity.copySubmit", "复制并打开")}
            </Button>
          </>
        ) : undefined
      }
    >
      {shown && (
        <form
          className="sp-form"
          id={`${idPrefix}-form`}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            handleCopySubmit();
          }}
        >
          <Notice
            tone="info"
            text={tr("shared.identity.copyNotice", "将生成一份独立的派生身份配置，不修改原身份，也不复制原身份浏览器数据。")}
          />
          <div className="sp-form-row">
            <Field
              label={tr("shared.identity.copyName", "新显示名称")}
              htmlFor={`${idPrefix}-copy-name`}
            >
              <input
                id={`${idPrefix}-copy-name`}
                className="sp-input"
                name="copyName"
                data-drawer-autofocus=""
                value={copyName}
                onChange={(event) => setCopyName(event.target.value)}
              />
            </Field>
            <ResourceIdField
              id={`${idPrefix}-new-id`}
              name="newId"
              label={tr("shared.identity.copyNewId", "新身份 ID")}
              value={newId}
              onChange={setNewId}
              sourceName={copyName}
              fallbackPrefix={shown.ref.identity || "identity"}
              existingIds={existingIds}
              required
              showEmptyError={submitted}
              resetKey={`copy-${openSeq}-${shown.ref.identity ?? shown.name}`}
              placeholder="architect-copy"
            />
          </div>
        </form>
      )}
    </LightDialog>
  );
}

export type RemoveIdentityRefsStatus = "idle" | "loading" | "ok" | "unavailable" | "failed";

export function classifyIdentityReferencesOutcome(
  res: IdentityReferencesResult | null | undefined,
): { status: "ok"; items: IdentityReferenceItem[] } | { status: "unavailable" } | { status: "failed" } {
  if (res?.available === true && Array.isArray(res.items)) {
    return { status: "ok", items: res.items };
  }
  if (res?.available === false) {
    return { status: "unavailable" };
  }
  return { status: "failed" };
}

export function resolveRemoveIdentityDeleteGate(input: {
  hasIdentityId: boolean;
  surface: "embedded" | "standalone";
  refsStatus: RemoveIdentityRefsStatus;
  refsMatched: boolean;
  acknowledgedUnavailable: boolean;
}): { blocked: boolean; canAcknowledgeUnavailable: boolean } {
  if (!input.hasIdentityId) return { blocked: false, canAcknowledgeUnavailable: false };
  if (!input.refsMatched || input.refsStatus === "idle" || input.refsStatus === "loading") {
    return { blocked: true, canAcknowledgeUnavailable: false };
  }
  if (input.refsStatus === "ok") {
    return { blocked: false, canAcknowledgeUnavailable: false };
  }
  if (input.refsStatus === "unavailable" && input.surface === "standalone") {
    return { blocked: !input.acknowledgedUnavailable, canAcknowledgeUnavailable: true };
  }
  return { blocked: true, canAcknowledgeUnavailable: false };
}

export interface SharedRemoveIdentityDrawerProps {
  target: IdentityWorkbenchItem | null;
  surface?: "embedded" | "standalone";
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (removeBrowsers: boolean) => void;
}

export function SharedRemoveIdentityDrawer({
  target,
  surface = "embedded",
  busy,
  error: _error,
  onClose,
  onSubmit,
}: SharedRemoveIdentityDrawerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const idPrefix = useId();
  const [cached, setCached] = useState<IdentityWorkbenchItem | null>(target);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [acknowledgedUnavailable, setAcknowledgedUnavailable] = useState(false);
  const [refsRetrySeq, setRefsRetrySeq] = useState(0);
  const [refsState, setRefsState] = useState<{
    status: RemoveIdentityRefsStatus;
    identityId: string;
    items: IdentityReferenceItem[];
    error: string | null;
  }>({ status: "idle", identityId: "", items: [], error: null });

  const targetIdentityId = target?.ref.identity?.trim() || "";

  useEffect(() => {
    if (!target) return;
    setCached(target);
    setRemoveBrowsers(false);
    setAcknowledgedUnavailable(false);
  }, [target]);

  useEffect(() => {
    if (!targetIdentityId) {
      setRefsState({ status: "idle", identityId: "", items: [], error: null });
      return;
    }
    if (!bridge) {
      setRefsState({
        status: "failed",
        identityId: targetIdentityId,
        items: [],
        error: formatIdentityError(new Error("Host bridge unavailable")),
      });
      return;
    }
    let alive = true;
    setRefsState({ status: "loading", identityId: targetIdentityId, items: [], error: null });
    void bridge
      .invoke<IdentityReferencesResult>("shell.identityReferences", { identityId: targetIdentityId })
      .then((res) => {
        if (!alive) return;
        const outcome = classifyIdentityReferencesOutcome(res);
        if (outcome.status === "ok") {
          setRefsState({ status: "ok", identityId: targetIdentityId, items: outcome.items, error: null });
        } else if (outcome.status === "unavailable") {
          setRefsState({ status: "unavailable", identityId: targetIdentityId, items: [], error: null });
        } else {
          setRefsState({
            status: "failed",
            identityId: targetIdentityId,
            items: [],
            error: formatIdentityError(new Error("Identity references unavailable")),
          });
        }
      })
      .catch((err) => {
        if (!alive) return;
        setRefsState({
          status: "failed",
          identityId: targetIdentityId,
          items: [],
          error: formatIdentityError(err),
        });
      });
    return () => {
      alive = false;
    };
  }, [bridge, targetIdentityId, refsRetrySeq]);

  const handleRetryRefs = () => {
    setAcknowledgedUnavailable(false);
    setRefsRetrySeq((n) => n + 1);
  };

  const shown = target ?? cached;
  const refsMatched = refsState.identityId === targetIdentityId;
  const refsLoading = Boolean(targetIdentityId) && (!refsMatched || refsState.status === "loading");
  const refsUnavailable = Boolean(targetIdentityId) && refsMatched && refsState.status === "unavailable";
  const refsFailed = Boolean(targetIdentityId) && refsMatched && refsState.status === "failed";
  const deleteGate = resolveRemoveIdentityDeleteGate({
    hasIdentityId: Boolean(targetIdentityId),
    surface,
    refsStatus: refsState.status,
    refsMatched,
    acknowledgedUnavailable,
  });
  const deleteBlockedByRefs = deleteGate.blocked;
  const references = refsMatched && refsState.status === "ok" ? refsState.items : [];
  const activeRefs = references.filter((item) => !item.archived);
  const secretaries = activeRefs.filter((item) => item.kind === "secretary");
  const groups = activeRefs.filter((item) => item.kind === "group");
  const templates = activeRefs.filter((item) => item.kind === "template");
  const archivedCount = references.length - activeRefs.length;

  return (
    <LightDialog
      open={Boolean(target)}
      onClose={onClose}
      onExited={() => {
        if (!target) {
          setCached(null);
          setAcknowledgedUnavailable(false);
          setRefsState({ status: "idle", identityId: "", items: [], error: null });
        }
      }}
      size="sm"
      busy={busy}
      eyebrow={tr("shared.identity.removeEyebrow", "删除派生身份")}
      title={shown ? tr("shared.identity.removeTitle", "删除「{name}」", { name: shown.name }) : undefined}
      footer={
        shown ? (
          <>
            <Button size="small" disabled={busy} onClick={onClose}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="danger"
              type="submit"
              form={`${idPrefix}-form`}
              busy={busy}
              disabled={busy || deleteBlockedByRefs}
            >
              {tr("shared.identity.removeSubmit", "确认删除")}
            </Button>
          </>
        ) : undefined
      }
    >
      {shown && (
        <form
          className="sp-form"
          id={`${idPrefix}-form`}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || deleteBlockedByRefs) return;
            onSubmit(removeBrowsers);
          }}
        >
          {refsLoading ? (
            <p className="sp-meta">{tr("shared.identity.removeCheckingRefs", "正在检查秘书与项目组引用…")}</p>
          ) : refsUnavailable ? (
            <>
              <Notice
                tone={deleteGate.canAcknowledgeUnavailable ? "warn" : "error"}
                title={tr(
                  "shared.identity.removeRefsUnavailableTitle",
                  "未检测到秘书与项目组模块，无法核对引用关系",
                )}
                text={
                  deleteGate.canAcknowledgeUnavailable
                    ? tr(
                        "shared.identity.removeRefsUnavailableStandaloneText",
                        "当前为独立模式且未加载协作模块，无法检查是否有秘书或项目组正在使用此身份。如存在引用，删除后对应绑定将立即失效。",
                      )
                    : tr(
                        "shared.identity.removeRefsUnavailableEmbeddedText",
                        "引用查询服务当前不可用。为避免误删正在使用的身份，请确认协作模块已就绪后点击重试。",
                      )
                }
                actions={
                  <Button size="small" variant="quiet" onClick={handleRetryRefs}>
                    {tr("shared.error.action.retry", "重试")}
                  </Button>
                }
              />
              {deleteGate.canAcknowledgeUnavailable && (
                <label className="sp-check" data-acknowledge-unavailable-refs="">
                  <input
                    type="checkbox"
                    name="acknowledgeUnavailableRefs"
                    checked={acknowledgedUnavailable}
                    onChange={(event) => setAcknowledgedUnavailable(event.target.checked)}
                  />
                  <span>
                    {tr(
                      "shared.identity.removeAcknowledgeUnavailableRefs",
                      "我已知晓当前无法核对引用关系，确认继续删除此身份",
                    )}
                  </span>
                </label>
              )}
            </>
          ) : refsFailed ? (
            <Notice
              tone="error"
              title={tr("shared.identity.removeRefsErrorTitle", "检查身份引用失败，暂不可删除")}
              text={refsState.error ?? formatIdentityError(new Error("Identity references unavailable"))}
              actions={
                <Button size="small" variant="quiet" onClick={handleRetryRefs}>
                  {tr("shared.error.action.retry", "重试")}
                </Button>
              }
            />
          ) : activeRefs.length > 0 ? (
            <Notice
              tone="error"
              title={tr("shared.identity.removeActiveRefsTitle", "该身份正被 {count} 处活跃配置引用，删除后绑定将立即失效", {
                count: activeRefs.length,
              })}
            >
              <ul className="sp-idw-remove-refs-list" data-remove-identity-refs="">
                {secretaries.map((item) => (
                  <li key={`sec:${item.targetId}`}>
                    <strong>{tr("shared.identity.refs.kindSecretary", "秘书")}</strong>
                    {tr("shared.identity.refs.labelSep", "：")}
                    {resolveReadableName(item.name, tr("shared.identity.refs.unnamedSecretary", "未命名秘书"))}
                  </li>
                ))}
                {groups.map((item) => (
                  <li key={`grp:${item.targetId}`}>
                    <strong>{tr("shared.identity.refs.kindGroup", "项目组")}</strong>
                    {tr("shared.identity.refs.labelSep", "：")}
                    {resolveReadableName(item.name, tr("shared.identity.refs.unnamedGroup", "未命名项目组"))}
                  </li>
                ))}
                {templates.map((item) => (
                  <li key={`tpl:${item.targetId}`}>
                    <strong>{tr("shared.identity.refs.kindTemplate", "项目组模板")}</strong>
                    {tr("shared.identity.refs.labelSep", "：")}
                    {resolveReadableName(item.name, tr("shared.identity.refs.unnamedTemplate", "未命名模板"))}
                  </li>
                ))}
              </ul>
              {archivedCount > 0 && (
                <p className="sp-meta">
                  {tr("shared.identity.removeArchivedRefsNote", "另有 {count} 处已归档记录引用。", {
                    count: archivedCount,
                  })}
                </p>
              )}
            </Notice>
          ) : null}
          <Notice
            tone="warn"
            title={tr("shared.identity.removeConfirmTitle", "确定删除派生身份「{name}」？", { name: shown.name })}
            text={tr("shared.identity.removeConfirmText", "不会影响其父级基类引擎与原生配置。")}
          />
          <label className="sp-check">
            <input
              type="checkbox"
              name="removeBrowsers"
              checked={removeBrowsers}
              onChange={(event) => setRemoveBrowsers(event.target.checked)}
            />
            <span>{tr("shared.identity.removeBrowsers", "同时删除此身份的独立浏览器配置目录")}</span>
          </label>
        </form>
      )}
    </LightDialog>
  );
}
