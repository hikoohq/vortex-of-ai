import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  InlineToolCombinationDetail,
  InlineToolDetail,
  InlineToolGetInput,
  InlineToolMcpDetail,
  InlineToolSaveResult,
  InlineToolSkillDetail,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiBridge, useUiEvent, useUiLocale } from "../bridge.js";
import { AdvancedSection } from "../advanced-section.js";
import { Button, ConfirmDialog, EmptyState, Notice, StatusBadge } from "../controls.js";
import { UserTagEditor } from "../dual-tag-fields.js";
import { formatVortexError } from "../errors.js";
import { DirectoryPickerField, Field, Select, TagList, focusFormField } from "../inputs.js";
import { usePaperToast } from "../paper-toast.js";
import { formatTargetDisplayLabel } from "../readable-label.js";
import { Drawer } from "../surfaces.js";
import { IdentityToolPicker } from "./IdentityToolPicker.js";
import {
  adoptSkillConflictContent,
  buildCombinationSavePayload,
  buildMcpSavePayload,
  countMcpSecretMutations,
  createCombinationDrawerDraft,
  createMcpDrawerDraft,
  createSkillDrawerDraft,
  declaredMcpSecretKeys,
  deleteOwnEntry,
  emptyOwnMap,
  inlineMcpHttpUrlErrorMessage,
  isCombinationDrawerDirty,
  isMcpDrawerDirty,
  isSensitivePublicBindingKey,
  isSkillContentChanged,
  isSkillDrawerDirty,
  ownBool,
  ownString,
  parseSkillContentConflict,
  prepareSkillSave,
  resolveSkillExpectedContentRevision,
  resolveToolDisplayName,
  setOwnEntry,
  type CombinationDrawerDraft,
  type McpDrawerDraft,
  type SkillContentConflictDetails,
  type SkillDrawerDraft,
} from "./inline-tool-model.js";
import { identityToolKindLabel, type IdentityToolSummary } from "./model.js";
import { identityToolKey } from "./tool-picker-model.js";

const COMBO_ALLOWED_KINDS = ["skill", "mcp"] as const;

export interface IdentityToolConfigDrawerProps {
  target: InlineToolGetInput | null;
  surface: "embedded" | "standalone";
  tools: readonly IdentityToolSummary[];
  allToolTags: readonly string[];
  onClose: () => void;
  onRefreshCatalog: () => Promise<void> | void;
}

function isConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; details?: { code?: unknown } };
  return (
    err.code === "CONFLICT" ||
    err.details?.code === "COMBINATION_CONFLICT" ||
    err.details?.code === "SKILL_CONTENT_CONFLICT"
  );
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg className="sp-idw-ico" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 3l18 18" />
      <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
      <path d="M9.9 5.2A10.7 10.7 0 0 1 12 5c5.2 0 9.1 4.2 10 7-.4 1.2-1.4 3-3.1 4.5" />
      <path d="M6.4 6.5C4.2 8 2.7 10.2 2 12c.9 2.8 4.8 7 10 7 1.6 0 3.1-.4 4.5-1.1" />
    </svg>
  ) : (
    <svg className="sp-idw-ico" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 12s3.8-7 10-7 10 7 10 7-3.8 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

function tryFocusElement(el: HTMLElement | null | undefined): boolean {
  if (!el || !el.isConnected) return false;
  if (el.hasAttribute("disabled") || el.closest("[inert], [hidden]")) return false;
  if (typeof el.focus !== "function") return false;
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  return document.activeElement === el;
}

export function IdentityToolConfigDrawer({
  target,
  surface,
  tools,
  allToolTags,
  onClose,
  onRefreshCatalog,
}: IdentityToolConfigDrawerProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const idPrefix = useId();

  const [detail, setDetail] = useState<InlineToolDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [retryingRefresh, setRetryingRefresh] = useState(false);
  const [refreshFailedName, setRefreshFailedName] = useState<string | null>(null);
  const [navError, setNavError] = useState<string | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitConflict, setSubmitConflict] = useState(false);
  const [skillConflict, setSkillConflict] = useState<SkillContentConflictDetails | null>(null);
  const [pendingAction, setPendingAction] = useState<"close" | "openHand" | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [skillDraft, setSkillDraft] = useState<SkillDrawerDraft | null>(null);
  const [mcpDraft, setMcpDraft] = useState<McpDrawerDraft | null>(null);
  const [comboDraft, setComboDraft] = useState<CombinationDrawerDraft | null>(null);
  const [showLocalSecret, setShowLocalSecret] = useState<Record<string, boolean>>(() => emptyOwnMap<boolean>());

  const reqSeqRef = useRef(0);
  const draftEditSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const loadingRef = useRef(false);
  const skillConflictRef = useRef<SkillContentConflictDetails | null>(null);
  const refreshFailedRef = useRef(false);
  const conflictCardRef = useRef<HTMLElement | null>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);
  const triggerTargetRef = useRef<InlineToolGetInput | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resetFormState = useCallback(() => {
    setSkillDraft(null);
    setMcpDraft(null);
    setComboDraft(null);
    setShowLocalSecret(emptyOwnMap<boolean>());
    setSubmitAttempted(false);
    setSubmitError(null);
    setSubmitConflict(false);
    setSkillConflict(null);
    setRefreshFailedName(null);
    setRetryingRefresh(false);
    setNavError(null);
    setPendingAction(null);
    setAdvancedOpen(false);
  }, []);

  const loadDetail = useCallback(
    async (nextTarget: InlineToolGetInput) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setLoadError(null);
      setDetail(null);
      resetFormState();
      if (!bridge) {
        setLoading(false);
        setLoadError(tr("shared.identity.toolDrawer.noBridge", "当前环境未连接后台服务，无法读取或保存工具配置。"));
        return;
      }
      try {
        const res = await bridge.invoke<InlineToolDetail>("identities.tool.get", {
          kind: nextTarget.kind,
          id: nextTarget.id,
        });
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setDetail(res);
        setAdvancedOpen(res.readOnly);
        if (res.kind === "skill") setSkillDraft(createSkillDrawerDraft(res));
        else if (res.kind === "mcp") setMcpDraft(createMcpDrawerDraft(res));
        else setComboDraft(createCombinationDrawerDraft(res));
      } catch (error) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setLoadError(formatVortexError(error));
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [bridge, resetFormState],
  );

  useLayoutEffect(() => {
    if (!target) return;
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      const active = document.activeElement;
      if (active !== document.body && !active.closest("[data-dialog-stack-layer]")) {
        triggerElRef.current = active;
      }
    }
    triggerTargetRef.current = { kind: target.kind, id: target.id };
  }, [target?.kind, target?.id]);

  useEffect(() => {
    if (!target) {
      reqSeqRef.current += 1;
      setDetail(null);
      setLoading(false);
      setLoadError(null);
      resetFormState();
      return;
    }
    void loadDetail(target);
  }, [loadDetail, resetFormState, target?.kind, target?.id]);

  const restoreTriggerFocus = useCallback(() => {
    if (typeof document === "undefined") return;
    const triggerEl = triggerElRef.current;
    const savedTarget = triggerTargetRef.current;
    triggerElRef.current = null;
    triggerTargetRef.current = null;

    const run = (): boolean => {
      const cur = document.activeElement;
      if (
        cur instanceof HTMLElement &&
        cur !== document.body &&
        !cur.closest("[data-dialog-stack-layer]")
      ) {
        return true;
      }
      if (tryFocusElement(triggerEl)) return true;
      if (savedTarget) {
        const escapedId =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(savedTarget.id)
            : savedTarget.id.replace(/["\\]/g, "\\$&");
        const rowBtn = document.querySelector<HTMLElement>(
          `[data-mounted-tool-kind="${savedTarget.kind}"][data-mounted-tool-id="${escapedId}"] [data-action="configure-mounted-tool"], ` +
            `[data-mounted-tool-kind="${savedTarget.kind}"][data-mounted-tool-id="${escapedId}"] [data-action="view-mounted-tool"]`,
        );
        if (tryFocusElement(rowBtn)) return true;
      }
      const fallback = document.querySelector<HTMLElement>(
        '[data-mounted-tools-section] button:not(:disabled), [data-mounted-tools-section] [tabindex]:not([tabindex="-1"])',
      );
      return tryFocusElement(fallback);
    };

    if (!run()) {
      setTimeout(run, 0);
    }
  }, []);

  const dirty = useMemo(() => {
    if (!detail || detail.readOnly || refreshFailedName !== null) return false;
    if (detail.kind === "skill" && skillDraft) return isSkillDrawerDirty(skillDraft, detail);
    if (detail.kind === "mcp" && mcpDraft) return isMcpDrawerDirty(mcpDraft, detail);
    if (detail.kind === "combination" && comboDraft) return isCombinationDrawerDirty(comboDraft, detail);
    return false;
  }, [comboDraft, detail, mcpDraft, refreshFailedName, skillDraft]);

  dirtyRef.current = dirty;
  savingRef.current = saving || retryingRefresh;
  loadingRef.current = loading;
  skillConflictRef.current = skillConflict;
  refreshFailedRef.current = refreshFailedName !== null;

  useEffect(() => {
    if (skillConflict) {
      conflictCardRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [skillConflict]);

  useUiEvent<{ kind?: string; id?: string }>("opendata.changed", (payload) => {
    if (
      !bridge ||
      !target ||
      dirtyRef.current ||
      savingRef.current ||
      loadingRef.current ||
      skillConflictRef.current !== null ||
      refreshFailedRef.current
    ) {
      return;
    }
    if (payload?.kind && payload.kind !== target.kind) return;
    if (payload?.id && payload.id !== target.id) return;
    const seq = ++reqSeqRef.current;
    const editSeq = draftEditSeqRef.current;
    void bridge
      .invoke<InlineToolDetail>("identities.tool.get", { kind: target.kind, id: target.id })
      .then((res) => {
        if (
          !mountedRef.current ||
          seq !== reqSeqRef.current ||
          draftEditSeqRef.current !== editSeq ||
          dirtyRef.current ||
          savingRef.current ||
          skillConflictRef.current !== null ||
          refreshFailedRef.current
        ) {
          return;
        }
        setDetail(res);
        if (res.kind === "skill") setSkillDraft(createSkillDrawerDraft(res));
        else if (res.kind === "mcp") setMcpDraft(createMcpDrawerDraft(res));
        else setComboDraft(createCombinationDrawerDraft(res));
      })
      .catch(() => undefined);
  });

  const clientValidationError = useMemo((): string | null => {
    void locale;
    if (!detail || detail.readOnly) return null;
    if (detail.kind === "skill" && skillDraft) {
      if (!skillDraft.name.trim()) return tr("shared.identity.toolDrawer.valNameRequired", "请输入工具名称。");
      if (isSkillContentChanged(skillDraft, detail) && !skillDraft.content.trim()) {
        return tr("shared.identity.toolDrawer.valContentRequired", "请输入 SKILL.md 正文内容。");
      }
      return null;
    }
    if (detail.kind === "mcp" && mcpDraft) {
      if (!mcpDraft.name.trim()) return tr("shared.identity.toolDrawer.valNameRequired", "请输入工具名称。");
      if (mcpDraft.transport === "stdio") {
        if (!mcpDraft.command.trim()) {
          return tr("shared.identity.toolDrawer.valCommandRequired", "本地命令模式必须填写启动命令。");
        }
        return null;
      }
      return inlineMcpHttpUrlErrorMessage(mcpDraft.url) ?? null;
    }
    if (detail.kind === "combination" && comboDraft) {
      if (!comboDraft.name.trim()) return tr("shared.identity.toolDrawer.valNameRequired", "请输入工具名称。");
      if (comboDraft.items.length === 0) {
        return tr("shared.identity.toolDrawer.valComboMinItems", "工具组合至少保留 1 项 Skill 或 MCP。");
      }
      return null;
    }
    return null;
  }, [comboDraft, detail, locale, mcpDraft, skillDraft]);

  const catalogFallback = useMemo(
    () => (target ? tools.find((t) => t.kind === target.kind && t.id === target.id) : undefined),
    [target, tools],
  );

  const toolsByKey = useMemo(() => {
    const map = new Map<string, IdentityToolSummary>();
    for (const tool of tools) map.set(identityToolKey(tool), tool);
    return map;
  }, [tools]);

  const transportOptions = useMemo(() => {
    void locale;
    return [
      { value: "stdio", label: tr("shared.identity.toolDrawer.transportStdio", "本地命令 (stdio)") },
      { value: "http", label: tr("shared.identity.toolDrawer.transportHttp", "网络接口 (HTTP)") },
      { value: "sse", label: tr("shared.identity.toolDrawer.transportSse", "事件流接口 (SSE)") },
    ];
  }, [locale]);

  const performOpenInHand = useCallback(async () => {
    if (!bridge || !detail) return;
    setPendingAction(null);
    setNavError(null);
    try {
      await bridge.invoke("shell.navigate", {
        pageId: "plugin-hikoo-hand-of-ai",
        tab: detail.kind,
        itemId: detail.id,
      });
      if (!mountedRef.current) return;
      onClose();
    } catch {
      if (!mountedRef.current) return;
      setNavError(
        tr("shared.identity.toolDrawer.openInHandFailed", "暂时无法跳转到工具，请重试或从左侧栏手动打开。"),
      );
    }
  }, [bridge, detail, onClose]);

  const handleRequestClose = useCallback(() => {
    if (saving || retryingRefresh) return;
    if (dirty) {
      setPendingAction("close");
      return;
    }
    onClose();
  }, [dirty, onClose, retryingRefresh, saving]);

  const handleRequestOpenHand = useCallback(() => {
    if (saving || retryingRefresh || !detail) return;
    if (dirty) {
      setPendingAction("openHand");
      return;
    }
    void performOpenInHand();
  }, [detail, dirty, performOpenInHand, retryingRefresh, saving]);

  const handleConfirmDiscard = useCallback(() => {
    const action = pendingAction;
    setPendingAction(null);
    if (action === "openHand") {
      void performOpenInHand();
    } else {
      onClose();
    }
  }, [onClose, pendingAction, performOpenInHand]);

  const runRefreshAfterSave = useCallback(
    async (savedDisplayName: string) => {
      setRetryingRefresh(true);
      try {
        await onRefreshCatalog();
        if (!mountedRef.current) return;
        setRefreshFailedName(null);
        toast.push({
          id: "inline-tool-saved",
          tone: "ok",
          text: tr("shared.identity.toolDrawer.savedToast", "已保存「{name}」配置，挂载此工具的身份已同步刷新。", {
            name: savedDisplayName,
          }),
        });
        onClose();
      } catch {
        if (!mountedRef.current) return;
        setRefreshFailedName(savedDisplayName);
      } finally {
        if (mountedRef.current) setRetryingRefresh(false);
      }
    },
    [onClose, onRefreshCatalog, toast],
  );

  const handleAdoptLatestSkillContent = useCallback(() => {
    if (!detail || detail.kind !== "skill" || !skillDraft || !skillConflict) return;
    draftEditSeqRef.current += 1;
    const adopted = adoptSkillConflictContent(skillDraft, detail, skillConflict);
    setDetail(adopted.detail);
    setSkillDraft(adopted.draft);
    setSkillConflict(null);
    setSubmitError(null);
    setSubmitConflict(false);
    toast.push({
      id: "inline-skill-adopted-latest",
      tone: "info",
      text: tr(
        "shared.identity.toolDrawer.skillConflictAdoptedToast",
        "已采用最新 SKILL.md 正文，其余名称、说明与标签修改已保留。",
      ),
    });
  }, [detail, skillConflict, skillDraft, toast]);

  const handleSave = async (overrideContentRevision?: string) => {
    if (!bridge || !detail || detail.readOnly || saving || retryingRefresh) return;
    setSubmitAttempted(true);
    setSubmitError(null);
    setSubmitConflict(false);
    setNavError(null);

    let payload:
      | Extract<ReturnType<typeof prepareSkillSave>, { ok: true }>["payload"]
      | ReturnType<typeof buildMcpSavePayload>
      | ReturnType<typeof buildCombinationSavePayload>;
    let savedDisplayName = detail.name;
    let attemptedSecretMutations = 0;

    if (detail.kind === "skill") {
      if (!skillDraft) return;
      if (!skillDraft.name.trim()) {
        focusFormField(`${idPrefix}-name`);
        return;
      }
      if (isSkillContentChanged(skillDraft, detail) && !skillDraft.content.trim()) {
        focusFormField(`${idPrefix}-skill-content`);
        return;
      }
      const prepared = prepareSkillSave(skillDraft, detail, overrideContentRevision);
      if (!prepared.ok) {
        setSubmitError(
          tr(
            "shared.identity.toolDrawer.skillRevisionMissing",
            "当前工具插件未返回正文版本号，为避免覆盖外部修改，暂不支持在此修改 SKILL.md 正文（名称、说明与标签仍可保存）。请更新「工具」插件或前往「工具」编辑正文。",
          ),
        );
        return;
      }
      payload = prepared.payload;
      savedDisplayName = skillDraft.name.trim();
    } else if (detail.kind === "mcp") {
      if (!mcpDraft) return;
      if (!mcpDraft.name.trim()) {
        focusFormField(`${idPrefix}-name`);
        return;
      }
      if (mcpDraft.transport === "stdio" && !mcpDraft.command.trim()) {
        setAdvancedOpen(true);
        setTimeout(() => focusFormField(`${idPrefix}-mcp-cmd`), 0);
        return;
      }
      if (mcpDraft.transport !== "stdio" && inlineMcpHttpUrlErrorMessage(mcpDraft.url)) {
        focusFormField(`${idPrefix}-mcp-url`);
        return;
      }
      attemptedSecretMutations = countMcpSecretMutations(mcpDraft, detail);
      payload = buildMcpSavePayload(mcpDraft, detail);
      savedDisplayName = mcpDraft.name.trim();
    } else {
      if (!comboDraft) return;
      if (!comboDraft.name.trim()) {
        focusFormField(`${idPrefix}-name`);
        return;
      }
      if (comboDraft.items.length === 0) {
        return;
      }
      payload = buildCombinationSavePayload(comboDraft, detail);
      savedDisplayName = comboDraft.name.trim();
    }

    setSaving(true);
    let saveSucceeded = false;
    try {
      await bridge.invoke<InlineToolSaveResult>("identities.tool.save", payload);
      if (mountedRef.current) setSkillConflict(null);
      saveSucceeded = true;
    } catch (error) {
      if (!mountedRef.current) return;
      const conflict = detail.kind === "skill" ? parseSkillContentConflict(error) : null;
      if (conflict && conflict.id === detail.id) {
        setSkillConflict(conflict);
        setSubmitError(null);
        setSubmitConflict(false);
      } else {
        const baseMsg = formatVortexError(error);
        const partialNote =
          detail.kind === "mcp" && attemptedSecretMutations > 0
            ? ` ${tr("shared.identity.toolDrawer.partialSecretsWarning", "部分密钥变更可能已生效，请重新打开核对。")}`
            : "";
        setSubmitError(`${baseMsg}${partialNote}`);
        setSubmitConflict(isConflictError(error));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }

    if (saveSucceeded && mountedRef.current) {
      await runRefreshAfterSave(savedDisplayName);
    }
  };

  const renderEyebrow = (): string | undefined => {
    const kind = detail?.kind ?? target?.kind;
    if (!kind) return undefined;
    const base =
      kind === "skill"
        ? tr("shared.identity.toolDrawer.eyebrowSkill", "Skill 技能配置")
        : kind === "mcp"
          ? tr("shared.identity.toolDrawer.eyebrowMcp", "MCP 工具配置")
          : tr("shared.identity.toolDrawer.eyebrowCombo", "工具组合配置");
    return detail?.readOnly
      ? `${base} · ${tr("shared.identity.toolDrawer.eyebrowReadOnly", "只读查看")}`
      : base;
  };

  const drawerTitle = useMemo(() => {
    const kind = detail?.kind ?? target?.kind ?? "skill";
    const meta = detail
      ? { kind: detail.kind, name: detail.name }
      : catalogFallback
        ? { kind: catalogFallback.kind, name: catalogFallback.name }
        : { kind, name: "" };
    return resolveToolDisplayName(meta, kind);
  }, [catalogFallback, detail, target]);

  const readOnlySourceLabel = useMemo(() => {
    if (!detail || detail.kind === "combination" || !detail.harnessSource) return "";
    return formatTargetDisplayLabel(
      detail.harnessSource.targetId,
      detail.harnessSource.displayName,
      detail.harnessSource.displayName,
    );
  }, [detail]);

  const renderNameDescFields = (opts: {
    name: string;
    description: string;
    readOnly: boolean;
    disabled: boolean;
    onNameChange: (value: string) => void;
    onDescChange: (value: string) => void;
  }) => (
    <div className="sp-form-row">
      <Field
        label={tr("shared.identity.toolDrawer.fieldName", "名称")}
        htmlFor={`${idPrefix}-name`}
        required={!opts.readOnly}
        error={
          submitAttempted && !opts.readOnly && !opts.name.trim()
            ? tr("shared.identity.toolDrawer.valNameRequired", "请输入工具名称。")
            : undefined
        }
      >
        <input
          id={`${idPrefix}-name`}
          type="text"
          className="sp-input"
          value={opts.name}
          readOnly={opts.readOnly}
          disabled={opts.disabled}
          placeholder={tr("shared.identity.toolDrawer.fieldNamePh", "输入工具显示名称")}
          onChange={(e) => opts.onNameChange(e.target.value)}
        />
      </Field>
      <Field label={tr("shared.identity.toolDrawer.fieldDesc", "说明（可选）")} htmlFor={`${idPrefix}-desc`}>
        <input
          id={`${idPrefix}-desc`}
          type="text"
          className="sp-input"
          value={opts.description}
          readOnly={opts.readOnly}
          disabled={opts.disabled}
          placeholder={tr("shared.identity.toolDrawer.fieldDescPh", "简述该工具的用途与适用场景…")}
          onChange={(e) => opts.onDescChange(e.target.value)}
        />
      </Field>
    </div>
  );

  const renderMcpForm = (mcpDetail: InlineToolMcpDetail, draft: McpDrawerDraft) => {
    const readOnly = mcpDetail.readOnly;
    const controlsDisabled = readOnly || saving;
    const isStdio = draft.transport === "stdio";
    const transportChanged = draft.transport !== mcpDetail.transport;
    const scopeChanged = (draft.transport === "stdio") !== (mcpDetail.transport === "stdio");
    const originalBindings = isStdio ? mcpDetail.env : mcpDetail.headers;
    const originalByKey = new Map(originalBindings.map((b) => [b.key, b]));
    const publicBindings = scopeChanged ? [] : originalBindings.filter((b) => !b.secret);
    const secretKeys = declaredMcpSecretKeys(mcpDetail, draft.transport);
    const clearSet = new Set(draft.clearSecretKeys);

    const missingNowCount = secretKeys.filter((k) => {
      const hasNewVal = Boolean(ownString(draft.secretValues, k).trim());
      if (hasNewVal) return false;
      if (clearSet.has(k)) return true;
      return !originalByKey.get(k)?.configured;
    }).length;

    const setSecretValue = (key: string, value: string) => {
      setMcpDraft((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          secretValues: setOwnEntry(prev.secretValues, key, value),
          clearSecretKeys: value.trim()
            ? prev.clearSecretKeys.filter((k) => k !== key)
            : prev.clearSecretKeys,
        };
      });
    };

    const toggleClearSecret = (key: string) => {
      setMcpDraft((prev) => {
        if (!prev) return prev;
        const clearing = !prev.clearSecretKeys.includes(key);
        return {
          ...prev,
          secretValues: clearing ? deleteOwnEntry(prev.secretValues, key) : prev.secretValues,
          clearSecretKeys: clearing
            ? [...prev.clearSecretKeys, key]
            : prev.clearSecretKeys.filter((k) => k !== key),
        };
      });
      setShowLocalSecret((prev) => deleteOwnEntry(prev, key));
    };

    const handleTransportChange = (next: string) => {
      if (next !== "stdio" && next !== "http" && next !== "sse") return;
      if (next === draft.transport) return;
      setShowLocalSecret(emptyOwnMap<boolean>());
      setMcpDraft((prev) =>
        prev
          ? {
              ...prev,
              transport: next,
              secretValues: emptyOwnMap<string>(),
              clearSecretKeys: [],
            }
          : prev,
      );
    };

    return (
      <>
        {renderNameDescFields({
          name: draft.name,
          description: draft.description,
          readOnly,
          disabled: controlsDisabled,
          onNameChange: (name) => setMcpDraft((prev) => (prev ? { ...prev, name } : prev)),
          onDescChange: (description) => setMcpDraft((prev) => (prev ? { ...prev, description } : prev)),
        })}

        {/* P1 #1 & #2: First-screen simplified secrets section */}
        <section className="sp-idw-td-section" data-mcp-secrets-section="">
          <div className="sp-idw-td-section-head">
            <span className="sp-idw-td-section-title">
              {isStdio
                ? tr("shared.identity.toolDrawer.secretsTitleEnv", "服务密钥")
                : tr("shared.identity.toolDrawer.secretsTitleHeaders", "访问密钥")}
            </span>
            {secretKeys.length > 0 && (
              <StatusBadge tone={missingNowCount > 0 ? "error" : "ok"}>
                {missingNowCount > 0
                  ? tr("shared.identity.mounted.issueSecrets", "缺 {count} 项密钥", { count: missingNowCount })
                  : tr("shared.identity.toolDrawer.secretsAllSet", "密钥已齐备")}
              </StatusBadge>
            )}
          </div>
          <p className="sp-field-hint sp-idw-td-section-hint">
            {tr(
              "shared.identity.toolDrawer.secretsHint",
              "密钥仅加密保存在本机，不会明文显示。已配置项留空即保持原值不变。",
            )}
          </p>

          {scopeChanged ? (
            <Notice
              tone="warn"
              quiet
              text={tr(
                "shared.identity.toolDrawer.transportSwitchWarn",
                "已切换连接方式：保存后原连接方式下已保存的密钥会被清空，且需前往「工具」为相关引擎重新签认。",
              )}
            />
          ) : (
            <>
              {transportChanged && (
                <Notice
                  tone="warn"
                  quiet
                  text={tr(
                    "shared.identity.toolDrawer.transportNetworkSwitchWarn",
                    "已切换网络传输模式：原访问密钥配置将保留，保存后需前往「工具」为相关引擎重新签认。",
                  )}
                />
              )}
              {secretKeys.length === 0 ? (
                <p className="sp-idw-td-empty-note">
                  {tr(
                    "shared.identity.toolDrawer.secretsEmpty",
                    "当前工具未声明需要填写的密钥；如需新增或管理密钥项，请前往「工具」设置。",
                  )}
                </p>
              ) : (
                <div className="sp-idw-td-secret-list">
                  {secretKeys.map((key) => {
                    const orig = originalByKey.get(key);
                    const configured = Boolean(orig?.configured);
                    const pendingVal = ownString(draft.secretValues, key);
                    const willClear = clearSet.has(key);
                    const showPlain = ownBool(showLocalSecret, key);
                    const statusTone = willClear
                      ? "waiting"
                      : pendingVal.trim()
                        ? "working"
                        : configured
                          ? "ok"
                          : "error";
                    const statusLabel = willClear
                      ? tr("shared.identity.toolDrawer.secretStatusPendingClear", "保存后清除")
                      : pendingVal.trim()
                        ? tr("shared.identity.toolDrawer.secretStatusPendingSet", "待保存新值")
                        : configured
                          ? tr("shared.identity.toolDrawer.secretStatusConfigured", "已配置")
                          : tr("shared.identity.toolDrawer.secretStatusMissing", "缺少密钥");

                    return (
                      <div
                        key={key}
                        className={`sp-idw-td-secret-row${!configured && !pendingVal.trim() ? " is-missing" : ""}`}
                        data-secret-key={key}
                      >
                        <div className="sp-idw-td-secret-top">
                          <code className="sp-idw-td-secret-key">{key}</code>
                          <StatusBadge tone={statusTone}>{statusLabel}</StatusBadge>
                        </div>

                        {!readOnly && (
                          <div className="sp-idw-td-secret-controls">
                            <div className="sp-idw-td-secret-input-wrap">
                              <input
                                type={showPlain ? "text" : "password"}
                                className="sp-input sp-mono sp-idw-td-secret-input"
                                value={pendingVal}
                                disabled={willClear || saving}
                                autoComplete="new-password"
                                spellCheck={false}
                                aria-label={key}
                                placeholder={
                                  configured
                                    ? tr("shared.identity.toolDrawer.secretInputPhConfigured", "输入新密钥以更新（留空保持原值）")
                                    : tr("shared.identity.toolDrawer.secretInputPhMissing", "输入密钥值…")
                                }
                                onChange={(e) => setSecretValue(key, e.target.value)}
                              />
                              {pendingVal.length > 0 && !willClear && !saving && (
                                <button
                                  type="button"
                                  className="sp-idw-td-eye-btn"
                                  aria-label={
                                    showPlain
                                      ? tr("shared.identity.toolDrawer.secretHideLocal", "隐藏当前输入")
                                      : tr("shared.identity.toolDrawer.secretShowLocal", "显示当前输入")
                                  }
                                  onClick={() =>
                                    setShowLocalSecret((prev) => setOwnEntry(prev, key, !ownBool(prev, key)))
                                  }
                                >
                                  <EyeIcon visible={showPlain} />
                                </button>
                              )}
                            </div>
                            {configured && (
                              <Button
                                size="small"
                                variant="quiet"
                                disabled={saving}
                                data-action={willClear ? "undo-clear-secret" : "clear-secret"}
                                onClick={() => toggleClearSecret(key)}
                              >
                                {willClear
                                  ? tr("shared.identity.toolDrawer.secretUndoClear", "撤销清除")
                                  : tr("shared.identity.toolDrawer.secretClear", "清除密钥")}
                              </Button>
                            )}
                          </div>
                        )}

                        {!isStdio && key.toLowerCase() === "authorization" && !readOnly && (
                          <p className="sp-field-hint sp-idw-td-auth-hint">
                            {tr(
                              "shared.identity.toolDrawer.secretAuthHint",
                              "Authorization 会原样发送；若服务要求 Bearer，请填写完整值（如 Bearer <token>）。",
                            )}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>

        <div className="sp-form-row">
          <Field
            label={tr("shared.identity.toolDrawer.fieldTransport", "连接方式")}
            htmlFor={`${idPrefix}-transport`}
          >
            <Select
              id={`${idPrefix}-transport`}
              options={transportOptions}
              value={draft.transport}
              disabled={controlsDisabled}
              searchable={false}
              onChange={handleTransportChange}
            />
          </Field>

          {isStdio ? (
            <Field
              label={tr("shared.identity.toolDrawer.fieldCommand", "启动命令")}
              htmlFor={`${idPrefix}-mcp-cmd`}
              required={!readOnly}
              error={
                submitAttempted && !readOnly && !draft.command.trim()
                  ? tr("shared.identity.toolDrawer.valCommandRequired", "本地命令模式必须填写启动命令。")
                  : undefined
              }
            >
              <input
                id={`${idPrefix}-mcp-cmd`}
                type="text"
                className="sp-input sp-mono"
                value={draft.command}
                readOnly={readOnly}
                disabled={controlsDisabled}
                spellCheck={false}
                placeholder={tr("shared.identity.toolDrawer.fieldCommandPh", "例如 npx、uvx、node")}
                onChange={(e) => setMcpDraft((prev) => (prev ? { ...prev, command: e.target.value } : prev))}
              />
            </Field>
          ) : (
            <Field
              label={tr("shared.identity.toolDrawer.fieldUrl", "服务地址 (URL)")}
              htmlFor={`${idPrefix}-mcp-url`}
              required={!readOnly}
              error={
                submitAttempted && !readOnly
                  ? inlineMcpHttpUrlErrorMessage(draft.url)
                  : undefined
              }
            >
              <input
                id={`${idPrefix}-mcp-url`}
                type="url"
                className="sp-input sp-mono"
                value={draft.url}
                readOnly={readOnly}
                disabled={controlsDisabled}
                spellCheck={false}
                placeholder={tr("shared.identity.toolDrawer.fieldUrlPh", "https://example.com/mcp")}
                onChange={(e) => setMcpDraft((prev) => (prev ? { ...prev, url: e.target.value } : prev))}
              />
            </Field>
          )}
        </div>

        {(isStdio || publicBindings.length > 0 || !readOnly) && (
          <AdvancedSection
            title={tr("shared.identity.toolDrawer.advancedTitle", "连接设置（高级）")}
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            summaryItems={[
              ...(isStdio && draft.argsText.trim()
                ? [{ key: "args", label: tr("shared.identity.toolDrawer.advArgs", "含参数") }]
                : []),
              ...(isStdio && draft.cwd.trim()
                ? [{ key: "cwd", label: tr("shared.identity.toolDrawer.advCwd", "自定义目录") }]
                : []),
            ]}
          >
            <div className="sp-form sp-idw-td-advanced-body" data-mcp-advanced-settings="">
              {!readOnly && (
                <Notice
                  tone="info"
                  quiet
                  text={tr(
                    "shared.identity.toolDrawer.reapproveHint",
                    "修改连接信息后，需前往「工具」为相关 AI 引擎重新签认授权。",
                  )}
                />
              )}

            {isStdio && (
              <div className="sp-form-row">
                <Field
                  label={tr("shared.identity.toolDrawer.fieldArgs", "启动参数（每行一个）")}
                  htmlFor={`${idPrefix}-mcp-args`}
                >
                  <textarea
                    id={`${idPrefix}-mcp-args`}
                    rows={2}
                    className="sp-textarea sp-mono sp-idw-td-args"
                    value={draft.argsText}
                    readOnly={readOnly}
                    disabled={controlsDisabled}
                    spellCheck={false}
                    placeholder={tr(
                      "shared.identity.toolDrawer.fieldArgsPh",
                      "-y\n@modelcontextprotocol/server-filesystem",
                    )}
                    onChange={(e) => setMcpDraft((prev) => (prev ? { ...prev, argsText: e.target.value } : prev))}
                  />
                </Field>

                <Field
                  label={tr("shared.identity.toolDrawer.fieldCwd", "工作目录（可选）")}
                  htmlFor={`${idPrefix}-mcp-cwd`}
                >
                  <DirectoryPickerField
                    id={`${idPrefix}-mcp-cwd`}
                    ariaLabel={tr("shared.identity.toolDrawer.fieldCwd", "工作目录（可选）")}
                    title={tr("shared.identity.toolDrawer.fieldCwd", "工作目录（可选）")}
                    value={draft.cwd}
                    disabled={controlsDisabled}
                    chooseLabel={tr("shared.form.chooseFolder", "选择目录")}
                    placeholder={tr("shared.identity.toolDrawer.fieldCwdPh", "留空使用默认目录，或输入绝对路径")}
                    onChange={(cwd) => setMcpDraft((prev) => (prev ? { ...prev, cwd } : prev))}
                  />
                </Field>
              </div>
            )}

            {publicBindings.length > 0 && (
              <div className="sp-idw-td-public-box">
                <span className="sp-idw-td-public-title">
                  {tr("shared.identity.toolDrawer.publicBindingsTitle", "公开配置项（只读保留）")}
                </span>
                <p className="sp-field-hint sp-idw-td-section-hint">
                  {tr("shared.identity.toolDrawer.publicBindingsHint", "以下配置项在保存时会原样保留。")}
                </p>
                <div className="sp-idw-td-kv-list">
                  {publicBindings.map((b) => {
                    const sensitive = isSensitivePublicBindingKey(b.key);
                    return (
                      <div key={b.key} className="sp-idw-td-kv-row" data-public-binding-key={b.key}>
                        <code>{b.key}</code>
                        {sensitive ? (
                          <code className="sp-idw-td-masked-val" data-masked-binding="true">
                            ••••••••
                          </code>
                        ) : (
                          <code className="sp-idw-truncate" title={b.publicValue ?? ""}>
                            {b.publicValue ?? ""}
                          </code>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            </div>
          </AdvancedSection>
        )}
      </>
    );
  };

  const renderSkillForm = (skillDetail: InlineToolSkillDetail, draft: SkillDrawerDraft) => {
    const readOnly = skillDetail.readOnly;
    const controlsDisabled = readOnly || saving;
    const missingContentRevision =
      !readOnly && !resolveSkillExpectedContentRevision(draft, skillConflict?.contentRevision);
    const contentReadOnly = readOnly || missingContentRevision;
    const patchSkillDraft = (updater: (prev: SkillDrawerDraft) => SkillDrawerDraft) => {
      draftEditSeqRef.current += 1;
      setSkillDraft((prev) => (prev ? updater(prev) : prev));
    };
    return (
      <>
        {skillDetail.warnings.length > 0 && (
          <Notice
            tone="warn"
            title={tr("shared.identity.toolDrawer.skillWarningsTitle", "技能检查提示")}
            text={skillDetail.warnings.join(" · ")}
          />
        )}

        {renderNameDescFields({
          name: draft.name,
          description: draft.description,
          readOnly,
          disabled: controlsDisabled,
          onNameChange: (name) => patchSkillDraft((prev) => ({ ...prev, name })),
          onDescChange: (description) => patchSkillDraft((prev) => ({ ...prev, description })),
        })}

        {readOnly ? (
          draft.userTags.length > 0 && (
            <Field label={tr("shared.tags.userTags", "我的标签")}>
              <TagList tags={draft.userTags} />
            </Field>
          )
        ) : (
          <UserTagEditor
            itemKey={`inline-skill:${skillDetail.id}`}
            userTags={draft.userTags}
            suggestions={[...allToolTags]}
            presets={[]}
            hint={tr("shared.identity.toolDrawer.tagsHint", "仅本机生效，随「保存配置」一并落盘；导出不外泄。")}
            onChange={(userTags) => patchSkillDraft((prev) => ({ ...prev, userTags }))}
          />
        )}

        {skillDetail.harnessSource?.sourcePath && (
          <Field label={tr("shared.identity.toolDrawer.skillSourceDir", "来源目录")}>
            <div className="sp-idw-td-source-box">
              <code className="sp-idw-td-source-path">{skillDetail.harnessSource.sourcePath}</code>
            </div>
          </Field>
        )}

        {missingContentRevision && (
          <Notice
            tone="warn"
            quiet
            text={tr(
              "shared.identity.toolDrawer.skillRevisionMissing",
              "当前工具插件未返回正文版本号，为避免覆盖外部修改，暂不支持在此修改 SKILL.md 正文（名称、说明与标签仍可保存）。请更新「工具」插件或前往「工具」编辑正文。",
            )}
          />
        )}

        {skillConflict && !readOnly && (
          <section
            ref={conflictCardRef}
            className="sp-idw-td-conflict-card"
            role="alert"
            data-skill-content-conflict="true"
          >
            <div className="sp-idw-td-conflict-head">
              <span className="sp-idw-td-conflict-title">
                {tr("shared.identity.toolDrawer.skillConflictTitle", "SKILL.md 正文已在别处更新")}
              </span>
              <Button
                size="small"
                variant="quiet"
                disabled={saving}
                data-action="adopt-latest-skill-content"
                onClick={handleAdoptLatestSkillContent}
              >
                {tr("shared.identity.toolDrawer.adoptLatestContent", "采用最新正文")}
              </Button>
            </div>
            <p className="sp-idw-td-conflict-desc">
              {tr(
                "shared.identity.toolDrawer.skillConflictDesc",
                "你的本地编辑已完整保留。请核对下方最新正文并合并到编辑框后再点击「保存合并结果」，或直接采用最新正文。",
              )}
            </p>
            <span className="sp-idw-td-conflict-label">
              {tr("shared.identity.toolDrawer.skillConflictLatestLabel", "当前最新正文 (SKILL.md)")}
            </span>
            <pre className="sp-idw-td-conflict-pre sp-selectable">{skillConflict.content}</pre>
          </section>
        )}

        <Field
          label={tr("shared.identity.toolDrawer.fieldSkillContent", "技能正文 (SKILL.md)")}
          htmlFor={`${idPrefix}-skill-content`}
          required={!contentReadOnly}
          hint={
            !contentReadOnly
              ? tr(
                  "shared.identity.toolDrawer.skillFrontmatterHint",
                  "名称与说明以上方输入框为准，保存时不会自动改写正文开头的 frontmatter 区块。",
                )
              : undefined
          }
          error={
            submitAttempted && !contentReadOnly && isSkillContentChanged(draft, skillDetail) && !draft.content.trim()
              ? tr("shared.identity.toolDrawer.valContentRequired", "请输入 SKILL.md 正文内容。")
              : undefined
          }
        >
          <textarea
            id={`${idPrefix}-skill-content`}
            className="sp-textarea sp-mono sp-idw-td-skill-content"
            value={draft.content}
            readOnly={contentReadOnly}
            disabled={saving}
            spellCheck={false}
            placeholder={tr("shared.identity.toolDrawer.fieldSkillContentPh", "输入 SKILL.md 技能说明与指令…")}
            onChange={(e) => {
              if (contentReadOnly) return;
              const nextContent = e.target.value;
              patchSkillDraft((prev) => ({ ...prev, content: nextContent }));
            }}
          />
        </Field>
      </>
    );
  };

  const renderCombinationForm = (_comboDetail: InlineToolCombinationDetail, draft: CombinationDrawerDraft) => {
    const danglingItems = draft.items.filter((item) => !toolsByKey.has(identityToolKey(item)));
    const missingSecretMcpNames = [
      ...new Set(
        draft.items.flatMap((item) => {
          if (item.kind !== "mcp") return [];
          const meta = toolsByKey.get(identityToolKey(item));
          return meta && (meta.missingSecretCount ?? 0) > 0 ? [resolveToolDisplayName(meta, "mcp")] : [];
        }),
      ),
    ];

    const toggleItem = (kind: "combination" | "skill" | "mcp", id: string) => {
      if (kind === "combination" || saving) return;
      const key = `${kind}:${id}`;
      setComboDraft((prev) => {
        if (!prev) return prev;
        const exists = prev.items.some((item) => identityToolKey(item) === key);
        return {
          ...prev,
          items: exists
            ? prev.items.filter((item) => identityToolKey(item) !== key)
            : [...prev.items, { kind, id }],
        };
      });
    };

    return (
      <>
        {renderNameDescFields({
          name: draft.name,
          description: draft.description,
          readOnly: false,
          disabled: saving,
          onNameChange: (name) => setComboDraft((prev) => (prev ? { ...prev, name } : prev)),
          onDescChange: (description) => setComboDraft((prev) => (prev ? { ...prev, description } : prev)),
        })}

        {missingSecretMcpNames.length > 0 && (
          <Notice
            tone="warn"
            quiet
            text={tr(
              "shared.identity.toolDrawer.comboMissingSecretHint",
              "组合中的「{names}」尚未填写密钥，请在对应 MCP 的配置中补齐。",
              { names: missingSecretMcpNames.join("、") },
            )}
          />
        )}

        {danglingItems.length > 0 && (
          <div className="sp-idw-td-dangling-box">
            <span className="sp-idw-td-dangling-title">
              {tr("shared.identity.toolDrawer.comboMissingRefsTitle", "已失效引用（建议移除）")}
            </span>
            {danglingItems.map((item) => (
              <div key={identityToolKey(item)} className="sp-idw-td-dangling-row">
                <span className={`sp-idw-kind-badge is-${item.kind}`}>{identityToolKindLabel(item.kind)}</span>
                <span className="sp-idw-mounted-status-pill is-error" title={item.id}>
                  {tr("shared.identity.mounted.issueMissing", "工具已失效")}
                </span>
                <Button
                  size="small"
                  variant="quiet"
                  disabled={saving}
                  onClick={() => toggleItem(item.kind, item.id)}
                >
                  {tr("shared.action.remove", "移除")}
                </Button>
              </div>
            ))}
          </div>
        )}

        <div data-combo-items-section="">
          <IdentityToolPicker
            idPrefix={`${idPrefix}-combo-picker`}
            tools={tools}
            selectedTools={draft.items}
            allowedKinds={COMBO_ALLOWED_KINDS}
            label={tr("shared.identity.toolDrawer.comboItemsTitle", "组合包含项 ({count})", {
              count: draft.items.length,
            })}
            disabled={saving}
            onToggleTool={toggleItem}
          />
        </div>
      </>
    );
  };

  const busy = saving || retryingRefresh;
  const activeSubmitError = submitError ?? (submitAttempted ? clientValidationError : null);
  const resolvingSkillConflict = Boolean(
    detail?.kind === "skill" &&
      skillDraft &&
      skillConflict &&
      isSkillContentChanged(skillDraft, detail),
  );

  const footer = (
    <div className="sp-idw-td-footer">
      <div className="sp-idw-td-footer-start">
        {surface === "embedded" && detail && (
          <Button
            size="small"
            variant="quiet"
            data-action="open-tool-in-hand"
            disabled={busy}
            onClick={handleRequestOpenHand}
          >
            {tr("shared.identity.toolDrawer.openInHand", "前往工具 ↗")}
          </Button>
        )}
      </div>
      <div className="sp-idw-td-footer-end">
        {refreshFailedName !== null ? (
          <>
            <Button size="small" disabled={retryingRefresh} onClick={onClose}>
              {tr("shared.identity.toolDrawer.close", "关闭")}
            </Button>
            <Button
              size="small"
              variant="primary"
              data-action="retry-refresh-catalog"
              busy={retryingRefresh}
              onClick={() => void runRefreshAfterSave(refreshFailedName)}
            >
              {tr("shared.identity.toolDrawer.retryRefresh", "重试刷新")}
            </Button>
          </>
        ) : detail && !detail.readOnly ? (
          <>
            <Button size="small" disabled={busy} onClick={handleRequestClose}>
              {tr("shared.feedback.cancel", "取消")}
            </Button>
            <Button
              size="small"
              variant="primary"
              data-action="save-inline-tool"
              busy={saving}
              disabled={!dirty || busy}
              onClick={() => void handleSave(resolvingSkillConflict ? skillConflict!.contentRevision : undefined)}
            >
              {resolvingSkillConflict
                ? tr("shared.identity.toolDrawer.saveMerged", "保存合并结果")
                : tr("shared.identity.toolDrawer.save", "保存配置")}
            </Button>
          </>
        ) : (
          <Button size="small" onClick={handleRequestClose}>
            {tr("shared.identity.toolDrawer.close", "关闭")}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <>
      <Drawer
        open={Boolean(target)}
        onClose={handleRequestClose}
        onExited={restoreTriggerFocus}
        size="md"
        closeOnBackdrop={false}
        busy={busy}
        eyebrow={renderEyebrow()}
        title={drawerTitle}
        footer={footer}
        className="sp-idw-tool-drawer"
      >
        <div className="sp-form sp-idw-td-body" data-inline-tool-drawer={detail?.kind ?? target?.kind ?? ""}>
          {loading ? (
            <EmptyState
              loading
              skeletonLines={5}
              loadingText={tr("shared.identity.toolDrawer.loading", "正在载入工具配置…")}
            />
          ) : loadError ? (
            <Notice
              tone="error"
              text={loadError}
              actions={
                target ? (
                  <Button size="small" onClick={() => void loadDetail(target)}>
                    {tr("shared.identity.toolDrawer.retry", "重试")}
                  </Button>
                ) : undefined
              }
            />
          ) : detail ? (
            <>
              {detail.readOnly ? (
                <Notice
                  tone="warn"
                  title={tr("shared.identity.toolDrawer.readOnlyTitle", "外部同步工具（只读）")}
                  text={tr(
                    "shared.identity.toolDrawer.readOnlyText",
                    "该工具同步自「{source}」，在 Hikoo 中仅可查看；如需修改，请在来源引擎或「工具」中管理。",
                    { source: readOnlySourceLabel || tr("shared.identity.toolSourceNativeTag", "外部共享") },
                  )}
                />
              ) : (
                <Notice
                  tone="info"
                  text={tr(
                    "shared.identity.toolDrawer.globalNotice",
                    "保存后会直接更新此共享工具，所有挂载该工具的身份都会同步生效。",
                  )}
                />
              )}

              {refreshFailedName !== null && (
                <Notice
                  tone="warn"
                  text={tr(
                    "shared.identity.toolDrawer.refreshFailedNotice",
                    "工具配置已保存，但刷新身份目录失败。点击「重试刷新」同步列表，不会重复提交保存。",
                  )}
                />
              )}

              {navError && (
                <Notice
                  tone="error"
                  text={navError}
                  actions={
                    <Button size="small" onClick={() => void performOpenInHand()}>
                      {tr("shared.identity.toolDrawer.retry", "重试")}
                    </Button>
                  }
                />
              )}

              {activeSubmitError && (
                <Notice
                  tone="error"
                  text={activeSubmitError}
                  actions={
                    submitError && submitConflict && target ? (
                      <Button size="small" onClick={() => void loadDetail(target)}>
                        {tr("shared.identity.toolDrawer.reloadLatest", "重新加载最新内容")}
                      </Button>
                    ) : undefined
                  }
                />
              )}

              <fieldset className="sp-idw-td-fieldset" disabled={saving || refreshFailedName !== null}>
                {detail.kind === "mcp" && mcpDraft && renderMcpForm(detail, mcpDraft)}
                {detail.kind === "skill" && skillDraft && renderSkillForm(detail, skillDraft)}
                {detail.kind === "combination" && comboDraft && renderCombinationForm(detail, comboDraft)}
              </fieldset>
            </>
          ) : null}
        </div>
      </Drawer>

      <ConfirmDialog
        open={pendingAction !== null}
        title={tr("shared.identity.toolDrawer.discardTitle", "放弃未保存的工具修改？")}
        text={tr("shared.identity.toolDrawer.discardText", "当前抽屉内有尚未保存的改动，关闭后将丢失这些编辑。")}
        confirmLabel={tr("shared.identity.toolDrawer.discardConfirm", "放弃并关闭")}
        cancelLabel={tr("shared.identity.discardCancel", "继续编辑")}
        danger
        onCancel={() => setPendingAction(null)}
        onConfirm={handleConfirmDiscard}
      />
    </>
  );
}
