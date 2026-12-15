import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  HistorianDistillDraft,
  HistorianDistillProgress,
  HistorianJobSnapshot,
  HistorianJobStarted,
  HistorianJobState,
  KnowledgeEntryDetail,
  KnowledgeEntrySummary,
  KnowledgeFrontmatter,
  KnowledgeTier,
  KnowledgeWriteMode,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { AvatarBadge } from "./avatar-badge.js";
import { useUiLocale } from "./bridge.js";
import { Button, Notice, StatusBadge } from "./controls.js";
import { formatIdentitySummary, IdentitySelect, type IdentityOption } from "./identity-select.js";
import { Field, Select } from "./inputs.js";
import { Drawer } from "./surfaces.js";

export type {
  HistorianDistillDraft,
  HistorianDistillProgress,
  HistorianJobSnapshot,
  HistorianJobStarted,
  HistorianJobState,
  KnowledgeEntryDetail,
  KnowledgeEntrySummary,
  KnowledgeFrontmatter,
  KnowledgeTier,
  KnowledgeWriteMode,
};
export type HistorianDistillDraftResult = HistorianDistillDraft;

export interface HistorianSourceItem {
  id: string;
  kind: "session" | "group" | "doc";
  title: string;
  provider?: string;
  workspaceId?: string;
  createdAt?: string;
  charCount?: number;
}

export interface HistorianTierOption {
  tier: KnowledgeTier;
  label: string;
  pathPrefix: string;
  workspaceId?: string;
  repoId?: string;
}

export interface HistorianInstructionPreset {
  id: string;
  label: string;
  instruction: string;
}

export const HISTORIAN_INSTRUCTION_PRESETS: readonly HistorianInstructionPreset[] = [
  {
    id: "anti-patterns",
    label: "反面例子与踩坑复盘",
    instruction: "提炼本次素材中的典型反面例子、误判根因、踩坑经过与可复用避坑清单，每条注明来源证据。",
  },
  {
    id: "decisions",
    label: "关键决策提取",
    instruction: "提取本次素材中拍板的关键架构与产品决策、放弃的备选方案、约束前提与待办事项。",
  },
  {
    id: "playbook",
    label: "流程规范沉淀",
    instruction: "沉淀可复用的标准操作流程（SOP）、检查清单与命名/边界规范，去重合并为清晰条目。",
  },
] as const;

export interface HistorianDistillRunParams {
  identityId: string;
  instruction: string;
  targetTier: KnowledgeTier;
  repoId?: string;
  topic?: string;
}

export interface HistorianDistillSaveParams {
  tier: KnowledgeTier;
  repoId?: string;
  relativePath: string;
  mode: KnowledgeWriteMode;
  content: string;
}

export interface HistorianDistillDrawerProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  eyebrow?: string;
  identities: readonly IdentityOption[];
  defaultIdentityId?: string;
  sources: readonly HistorianSourceItem[];
  /** Optional custom source picker slot (e.g. `<HistorianSessionPicker />`) rendered inside the drawer (#7). */
  sourcePicker?: ReactNode;
  /** Optional custom summary replacing fixed `已选 N 条素材` when sources are resolved dynamically at runtime. */
  sourceSummary?: string;
  tiers: readonly HistorianTierOption[];
  defaultTier?: KnowledgeTier;
  existingEntries?: readonly KnowledgeEntrySummary[];
  presets?: readonly HistorianInstructionPreset[];
  /** Threshold above which UI informs the user that automatic two-phase batching will run. Default 24000. */
  batchThresholdChars?: number;
  /** Async dispatch-and-return job mode (P1-1 recommended for RPCs so turns >120s never time out). */
  activeJob?: HistorianJobSnapshot | null;
  onStartJob?: (params: HistorianDistillRunParams) => Promise<HistorianJobStarted>;
  onCancelJob?: (jobId: string) => Promise<void> | void;
  /** Optional direct Promise mode (used for local/mock previews). */
  onDistill?: (
    params: HistorianDistillRunParams,
    controls: {
      signal: AbortSignal;
      onProgress: (progress: HistorianDistillProgress) => void;
    },
  ) => Promise<HistorianDistillDraftResult>;
  onSave: (
    params: HistorianDistillSaveParams,
  ) => Promise<{ relativePath: string; tier: KnowledgeTier; repoId?: string } | void>;
  /** Optional post-save jump button (e.g. "去知识沉淀查看 →"). */
  onOpenSaved?: (saved: { tier: KnowledgeTier; repoId?: string; relativePath: string }) => void;
  savedActionLabel?: string;
}

export function formatKnowledgeTargetPath(
  tierOption: HistorianTierOption | undefined,
  relativePath: string,
): string {
  const prefix = (tierOption?.pathPrefix ?? "~/.hikoo/knowledge").replace(/\/+$/, "");
  const clean = relativePath.trim().replace(/^\/+/, "");
  return clean ? `${prefix}/${clean}` : `${prefix}/`;
}

function defaultFileName(): string {
  const iso = new Date().toISOString().slice(0, 16).replace("T", "-").replace(":", "");
  return `${iso}-notes.md`;
}

/**
 * Shared Hikoo 2.2 Historian distillation drawer (`library-of-ai` & `echoes-of-ai`).
 * Identity-first inheritance → preset/custom instruction → target tier & create/append →
 * staged two-phase progress with cancel → editable Markdown draft preview → confirmed save.
 */
export function HistorianDistillDrawer({
  open,
  onClose,
  title,
  eyebrow,
  identities,
  defaultIdentityId = "",
  sources,
  sourcePicker,
  sourceSummary,
  tiers,
  defaultTier,
  existingEntries = [],
  presets = HISTORIAN_INSTRUCTION_PRESETS,
  batchThresholdChars = 24_000,
  activeJob = null,
  onStartJob,
  onCancelJob,
  onDistill,
  onSave,
  onOpenSaved,
  savedActionLabel,
}: HistorianDistillDrawerProps) {
  useUiLocale();
  const instructionId = useId();
  const fileInputId = useId();
  const draftId = useId();

  const initialTierKey = useMemo(() => {
    const chosen = tiers.find((t) => t.tier === defaultTier) ?? tiers[0];
    return chosen ? `${chosen.tier}:${chosen.repoId ?? ""}` : "global:";
  }, [tiers, defaultTier]);

  const [identityId, setIdentityId] = useState(defaultIdentityId);
  const [activePresetId, setActivePresetId] = useState<string>(presets[0]?.id ?? "");
  const [instruction, setInstruction] = useState(presets[0]?.instruction ?? "");
  const [tierKey, setTierKey] = useState(initialTierKey);
  const [writeMode, setWriteMode] = useState<"create" | "append">("create");
  const [relativePath, setRelativePath] = useState(defaultFileName);
  const [appendTargetPath, setAppendTargetPath] = useState("");
  const [distilling, setDistilling] = useState(false);
  const [progress, setProgress] = useState<HistorianDistillProgress | null>(null);
  const [draft, setDraft] = useState<HistorianDistillDraftResult | null>(null);
  const [draftText, setDraftText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedResult, setSavedResult] = useState<{
    tier: KnowledgeTier;
    repoId?: string;
    relativePath: string;
  } | null>(null);
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);
  const appliedJobIdRef = useRef<string | null>(null);
  const writeModeRef = useRef(writeMode);
  writeModeRef.current = writeMode;
  const abortRef = useRef<AbortController | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setIdentityId(defaultIdentityId || identities[0]?.id || "");
    setTierKey(initialTierKey);
    setError("");
    setSavedResult(null);
    if (activeJob?.state === "running") {
      setTrackedJobId(activeJob.jobId);
      setDistilling(true);
      if (activeJob.progress) setProgress(activeJob.progress);
      return;
    }
    if (activeJob?.state === "ready" && activeJob.draft) {
      setTrackedJobId(activeJob.jobId);
      setDistilling(false);
      setProgress(null);
      if (appliedJobIdRef.current !== activeJob.jobId) {
        appliedJobIdRef.current = activeJob.jobId;
        setDraft(activeJob.draft);
        setDraftText(activeJob.draft.markdown);
        if (activeJob.draft.suggestedFileName && writeModeRef.current === "create") {
          setRelativePath(activeJob.draft.suggestedFileName);
        }
      }
      return;
    }
    setDraft(null);
    setDraftText("");
    setTrackedJobId(null);
    appliedJobIdRef.current = null;
    setDistilling(false);
    setProgress(null);
    setRelativePath(defaultFileName());
  }, [open, activeJob, defaultIdentityId, identities, initialTierKey]);

  useEffect(() => {
    if (!activeJob) return;
    if (trackedJobId ? activeJob.jobId !== trackedJobId : activeJob.state !== "running") return;
    if (activeJob.state === "running") {
      if (!trackedJobId) setTrackedJobId(activeJob.jobId);
      setDistilling(true);
      if (activeJob.progress) setProgress(activeJob.progress);
      return;
    }
    if (appliedJobIdRef.current === activeJob.jobId) return;
    appliedJobIdRef.current = activeJob.jobId;
    setDistilling(false);
    setProgress(null);
    if (activeJob.state === "ready" && activeJob.draft) {
      setDraft(activeJob.draft);
      setDraftText(activeJob.draft.markdown);
      if (activeJob.draft.suggestedFileName && writeModeRef.current === "create") {
        setRelativePath(activeJob.draft.suggestedFileName);
      }
      setError("");
    } else if (activeJob.state === "failed") {
      setError(activeJob.error || tr("shared.historian.failed", "忆庭提炼失败，请重试。"));
    } else if (activeJob.state === "cancelled") {
      setError(tr("shared.historian.cancelled", "已取消本次提炼。"));
    }
  }, [activeJob, trackedJobId]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const selectedIdentity = useMemo(
    () => identities.find((item) => item.id === identityId) ?? null,
    [identities, identityId],
  );

  const selectedTierOption = useMemo(
    () => tiers.find((t) => `${t.tier}:${t.repoId ?? ""}` === tierKey) ?? tiers[0],
    [tiers, tierKey],
  );

  const tierEntries = useMemo(() => {
    if (!selectedTierOption) return [];
    return existingEntries.filter(
      (entry) =>
        entry.tier === selectedTierOption.tier &&
        (!selectedTierOption.repoId || entry.repoId === selectedTierOption.repoId),
    );
  }, [existingEntries, selectedTierOption]);

  useEffect(() => {
    if (writeMode === "append" && tierEntries.length > 0 && !tierEntries.some((e) => e.relativePath === appendTargetPath)) {
      setAppendTargetPath(tierEntries[0].relativePath);
    }
  }, [writeMode, tierEntries, appendTargetPath]);

  const totalChars = useMemo(
    () => sources.reduce((sum, src) => sum + (src.charCount ?? 0), 0),
    [sources],
  );
  const willBatch = totalChars > batchThresholdChars;

  const effectivePath = writeMode === "append" ? appendTargetPath : relativePath.trim();
  const targetPreview = formatKnowledgeTargetPath(selectedTierOption, effectivePath);

  const handleSelectPreset = (preset: HistorianInstructionPreset) => {
    setActivePresetId(preset.id);
    setInstruction(preset.instruction);
  };

  const handleDistill = async () => {
    if (!identityId || !instruction.trim() || !selectedTierOption || sources.length === 0 || distilling) return;
    const runParams: HistorianDistillRunParams = {
      identityId,
      instruction: instruction.trim(),
      targetTier: selectedTierOption.tier,
      ...(selectedTierOption.repoId ? { repoId: selectedTierOption.repoId } : {}),
    };
    const initialProgress: HistorianDistillProgress = {
      phase: willBatch ? "extracting" : "synthesizing",
      batchIndex: 1,
      batchCount: 1,
      message: willBatch
        ? tr("shared.historian.batchStart", "素材较长，正在分段抽取关键证据…")
        : tr("shared.historian.running", "忆庭正在整理提炼草稿…"),
    };
    setError("");
    setSavedResult(null);
    if (onStartJob) {
      setDistilling(true);
      setProgress(initialProgress);
      try {
        const started = await onStartJob(runParams);
        setTrackedJobId(started.jobId);
      } catch (err) {
        setDistilling(false);
        setProgress(null);
        setError(err instanceof Error ? err.message : tr("shared.historian.failed", "忆庭提炼失败，请重试。"));
      }
      return;
    }
    if (!onDistill) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setDistilling(true);
    setProgress(initialProgress);
    try {
      const result = await onDistill(runParams, {
        signal: controller.signal,
        onProgress: (next) => {
          if (!controller.signal.aborted) setProgress(next);
        },
      });
      if (controller.signal.aborted) return;
      setDraft(result);
      setDraftText(result.markdown);
      if (result.suggestedFileName && writeMode === "create") {
        setRelativePath(result.suggestedFileName);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setError(tr("shared.historian.cancelled", "已取消本次提炼。"));
      } else {
        setError(err instanceof Error ? err.message : tr("shared.historian.failed", "忆庭提炼失败，请重试。"));
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setDistilling(false);
      setProgress(null);
    }
  };

  const handleCancelDistill = () => {
    const jobId = trackedJobId ?? activeJob?.jobId;
    if (onCancelJob && jobId) {
      void onCancelJob(jobId);
      return;
    }
    abortRef.current?.abort();
  };

  const handleSave = async () => {
    if (!selectedTierOption || !effectivePath || !draftText.trim() || saving) return;
    const normalizedPath =
      writeMode === "append"
        ? effectivePath
        : (/\.md$/i.test(effectivePath) ? effectivePath : `${effectivePath}.md`);
    setSaving(true);
    setError("");
    try {
      const saved = await onSave({
        tier: selectedTierOption.tier,
        ...(selectedTierOption.repoId ? { repoId: selectedTierOption.repoId } : {}),
        relativePath: normalizedPath,
        mode: writeMode === "append" ? "append" : "create",
        content: draftText,
      });
      const resolvedRepoId = saved?.repoId ?? selectedTierOption.repoId;
      setSavedResult({
        tier: saved?.tier ?? selectedTierOption.tier,
        ...(resolvedRepoId ? { repoId: resolvedRepoId } : {}),
        relativePath: saved?.relativePath ?? normalizedPath,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("shared.historian.saveFailed", "保存笔记失败，请检查文件名后重试。"));
    } finally {
      setSaving(false);
    }
  };

  const tierSelectOptions = useMemo(
    () =>
      tiers.map((item) => ({
        value: `${item.tier}:${item.repoId ?? ""}`,
        label: item.label,
        description: item.pathPrefix,
      })),
    [tiers],
  );

  const appendOptions = useMemo(
    () =>
      tierEntries.map((entry) => ({
        value: entry.relativePath,
        label: entry.title || entry.relativePath,
        description: entry.relativePath,
      })),
    [tierEntries],
  );

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={title ?? tr("shared.historian.drawerTitle", "忆庭提炼")}
      eyebrow={eyebrow ?? tr("shared.historian.drawerEyebrow", "开放 Markdown 知识沉淀")}
      fixed
      form
      className="sp-historian-drawer"
    >
      <div className="sp-form sp-historian-form">
        <Field label={tr("shared.historian.identityLabel", "忆庭身份（沿用该身份的 AI 引擎、模型与默认形象）")} required>
          <IdentitySelect
            label={tr("shared.historian.identityLabel", "忆庭身份")}
            options={identities}
            value={identityId}
            preferredTags={["忆庭", "秘书"]}
            placeholder={tr("shared.historian.identityPlaceholder", "选择执行提炼的底层身份…")}
            disabled={distilling || saving}
            onChange={setIdentityId}
          />
          {selectedIdentity && (
            <div className="sp-historian-identity-strip">
              <AvatarBadge src={selectedIdentity.avatar} name={selectedIdentity.name} size="s" />
              <span className="sp-historian-identity-name">{selectedIdentity.name}</span>
              <span className="sp-historian-identity-meta">{formatIdentitySummary(selectedIdentity)}</span>
              <span className="sp-historian-identity-badge">{tr("shared.historian.inherited", "沿用身份")}</span>
            </div>
          )}
        </Field>

        {!draft && sourcePicker ? sourcePicker : null}

        <div className="sp-historian-source-bar">
          <span>
            {sourceSummary ?? tr("shared.historian.sourceCount", "已选 {count} 条素材", { count: sources.length })}
            {totalChars > 0
              ? ` · 约 ${totalChars >= 1000 ? `${(totalChars / 1000).toFixed(1)}k` : totalChars} 字`
              : ""}
          </span>
          {willBatch && (
            <StatusBadge tone="working">
              {tr("shared.historian.twoPhaseHint", "超长素材将自动两段式分批提炼")}
            </StatusBadge>
          )}
        </div>

        <Field
          label={tr("shared.historian.instructionLabel", "提炼指令")}
          htmlFor={instructionId}
          required
        >
          {presets.length > 0 && (
            <div className="paper-chips sp-historian-presets">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="paper-chip"
                  aria-pressed={activePresetId === preset.id}
                  disabled={distilling || saving}
                  onClick={() => handleSelectPreset(preset)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
          <textarea
            id={instructionId}
            className="sp-textarea sp-historian-instruction"
            rows={3}
            value={instruction}
            disabled={distilling || saving}
            placeholder={tr("shared.historian.instructionPlaceholder", "描述需要提炼的重点、角度或输出结构…")}
            onChange={(event) => {
              setActivePresetId("");
              setInstruction(event.target.value);
            }}
          />
        </Field>

        <div className="sp-form-row">
          <Field label={tr("shared.historian.tierLabel", "落盘层级")}>
            <Select
              ariaLabel={tr("shared.historian.tierLabel", "落盘层级")}
              options={tierSelectOptions}
              value={tierKey}
              disabled={distilling || saving}
              onChange={setTierKey}
            />
          </Field>
          <Field label={tr("shared.historian.modeLabel", "写入方式")}>
            <div className="sp-segmented" role="radiogroup" aria-label={tr("shared.historian.modeLabel", "写入方式")}>
              <button
                type="button"
                role="radio"
                className="sp-segmented-item"
                aria-checked={writeMode === "create"}
                disabled={distilling || saving}
                onClick={() => setWriteMode("create")}
              >
                {tr("shared.historian.modeCreate", "新建笔记")}
              </button>
              <button
                type="button"
                role="radio"
                className="sp-segmented-item"
                aria-checked={writeMode === "append"}
                disabled={distilling || saving || tierEntries.length === 0}
                onClick={() => setWriteMode("append")}
              >
                {tr("shared.historian.modeAppend", "追加到已有")}
              </button>
            </div>
          </Field>
        </div>

        {writeMode === "create" ? (
          <Field
            label={tr("shared.historian.fileName", "目标文件名（.md）")}
            htmlFor={fileInputId}
            hint={`${tr("shared.historian.targetPath", "落盘路径")}：${targetPreview}`}
          >
            <input
              id={fileInputId}
              className="sp-input sp-input--mono"
              value={relativePath}
              disabled={distilling || saving}
              placeholder="2026-11-30-lessons.md"
              onChange={(event) => setRelativePath(event.target.value)}
            />
          </Field>
        ) : (
          <Field
            label={tr("shared.historian.appendTarget", "选择追加目标笔记")}
            hint={`${tr("shared.historian.targetPath", "落盘路径")}：${targetPreview}`}
          >
            <Select
              ariaLabel={tr("shared.historian.appendTarget", "选择追加目标笔记")}
              options={appendOptions}
              value={appendTargetPath}
              searchable={appendOptions.length >= 6}
              disabled={distilling || saving}
              onChange={setAppendTargetPath}
            />
          </Field>
        )}

        {distilling && progress && (
          <div className="sp-historian-progress" role="status">
            <div className="sp-historian-progress-text">
              <StatusBadge tone="working">
                {progress.phase === "extracting"
                  ? tr("shared.historian.phaseExtract", "阶段 1/2 · 抽取证据 ({cur}/{total})", {
                      cur: progress.batchIndex,
                      total: progress.batchCount,
                    })
                  : tr("shared.historian.phaseSynth", "阶段 2/2 · 汇总成稿")}
              </StatusBadge>
              <span>{progress.message}</span>
            </div>
            <Button
              size="small"
              variant="quiet"
              disabled={Boolean(onStartJob && !trackedJobId && !activeJob?.jobId)}
              onClick={handleCancelDistill}
            >
              {tr("shared.historian.cancelDistill", "取消提炼")}
            </Button>
          </div>
        )}

        {error && <Notice tone="error" text={error} />}

        {savedResult && (
          <div className="sp-historian-saved">
            <Notice
              tone="ok"
              text={tr("shared.historian.savedOk", "已写入开放知识库：{path}", {
                path: formatKnowledgeTargetPath(selectedTierOption, savedResult.relativePath),
              })}
            />
            {onOpenSaved && (
              <div className="sp-historian-saved-actions">
                <Button
                  size="small"
                  variant="primary"
                  onClick={() => onOpenSaved(savedResult)}
                >
                  {savedActionLabel ?? tr("shared.historian.openSaved", "去知识沉淀查看 →")}
                </Button>
              </div>
            )}
          </div>
        )}

        {!draft ? (
          <div className="sp-form-actions">
            <Button disabled={distilling} onClick={onClose}>
              {tr("shared.action.cancel", "取消")}
            </Button>
            <Button
              variant="primary"
              busy={distilling}
              disabled={!identityId || !instruction.trim() || sources.length === 0 || distilling}
              onClick={() => void handleDistill()}
            >
              {tr("shared.historian.generateDraft", "生成草稿预览")}
            </Button>
          </div>
        ) : (
          <div className="sp-historian-draft">
            <div className="sp-historian-draft-head">
              <label htmlFor={draftId} className="sp-field-label">
                {tr("shared.historian.draftPreview", "草稿预览（可就地编辑后再保存）")}
              </label>
              <span className="sp-historian-draft-meta">
                {tr("shared.historian.draftStats", "基于 {count} 条素材{batch}", {
                  count: draft.sourceCount,
                  batch: draft.batched ? ` · 分 ${draft.batchCount} 批汇总` : "",
                })}
              </span>
            </div>
            <textarea
              id={draftId}
              className="sp-textarea sp-input--mono sp-historian-draft-editor"
              rows={12}
              value={draftText}
              disabled={saving || distilling}
              onChange={(event) => setDraftText(event.target.value)}
            />
            <div className="sp-form-actions">
              <Button size="small" disabled={saving || distilling} onClick={() => void handleDistill()}>
                {tr("shared.historian.regenerate", "重新提炼")}
              </Button>
              <Button
                variant="primary"
                busy={saving}
                disabled={saving || distilling || !effectivePath || !draftText.trim()}
                onClick={() => void handleSave()}
              >
                {writeMode === "append"
                  ? tr("shared.historian.confirmAppend", "确认追加到笔记")
                  : tr("shared.historian.confirmSave", "确认保存到知识库")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
