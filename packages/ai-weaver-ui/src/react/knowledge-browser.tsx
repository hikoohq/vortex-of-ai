import { useEffect, useId, useMemo, useRef, useState } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Button, EmptyState, Notice, StatusBadge } from "./controls.js";
import {
  formatKnowledgeTargetPath,
  type HistorianTierOption,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeTier,
  type KnowledgeWriteMode,
} from "./historian-distill-drawer.js";
import { Field, SearchInput, Select } from "./inputs.js";
import { PaperSelect } from "./paper-select.js";

export interface KnowledgeBrowserProps {
  entries: readonly KnowledgeEntrySummary[];
  tiers: readonly HistorianTierOption[];
  loading?: boolean;
  /** Optional relativePath to auto-select & highlight (e.g. after jumping from HistorianDistillDrawer). */
  highlightPath?: string;
  highlightTier?: KnowledgeTier;
  highlightWorkspaceId?: string;
  highlightRepoId?: string;
  /** Optional map of workspaceId -> friendly display name for badges & filters. */
  workspaceNames?: Readonly<Record<string, string>>;
  onRead: (entry: KnowledgeEntrySummary) => Promise<KnowledgeEntryDetail>;
  onSave: (params: {
    tier: KnowledgeTier;
    workspaceId?: string;
    repoId?: string;
    relativePath: string;
    mode: KnowledgeWriteMode;
    content: string;
  }) => Promise<KnowledgeEntryDetail>;
  onRefresh?: () => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  onTriggerDistill?: () => void;
  distillButtonLabel?: string;
  className?: string;
}

function tierLabel(tier: KnowledgeTier): string {
  if (tier === "global") return tr("shared.knowledge.tierGlobal", "全局知识库");
  if (tier === "workspace") return tr("shared.knowledge.tierWorkspace", "工作区纪要");
  return tr("shared.knowledge.tierRepo", "仓库文档");
}

export function knowledgeEntryKey(
  entry: Pick<KnowledgeEntrySummary, "tier" | "workspaceId" | "repoId" | "relativePath">,
): string {
  return `${entry.tier}:${entry.workspaceId ?? ""}:${entry.repoId ?? ""}:${entry.relativePath}`;
}

function tierOptionKey(option: Pick<HistorianTierOption, "tier" | "workspaceId" | "repoId">): string {
  return `${option.tier}:${option.workspaceId ?? ""}:${option.repoId ?? ""}`;
}

function formatDate(iso: string): string {
  if (!iso) return "";
  return iso.slice(0, 16).replace("T", " ");
}

/**
 * Unified three-tier open Markdown knowledge browser & inline editor
 * shared by `as-ai-has-written` (Historian bookmark), `library-of-ai`, and `echoes-of-ai`.
 */
export function KnowledgeBrowser({
  entries,
  tiers,
  loading = false,
  highlightPath,
  highlightTier,
  highlightWorkspaceId,
  highlightRepoId,
  workspaceNames,
  onRead,
  onSave,
  onRefresh,
  onDirtyChange,
  onTriggerDistill,
  distillButtonLabel,
  className = "",
}: KnowledgeBrowserProps) {
  const locale = useUiLocale();
  const newPathId = useId();
  const editorId = useId();

  const [query, setQuery] = useState("");
  const [tierFilter, setTierFilter] = useState<string>("");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("");
  const [repoFilter, setRepoFilter] = useState<string>("");
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [detail, setDetail] = useState<KnowledgeEntryDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTierKey, setNewTierKey] = useState(() =>
    tiers[0] ? tierOptionKey(tiers[0]) : "global::",
  );
  const [newPath, setNewPath] = useState("");
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const readGenRef = useRef(0);
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;

  const isDirty = creating
    ? draft.trim().length > 0
    : Boolean(editing && detail && draft !== detail.content);

  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty);
  }, [isDirty]);

  useEffect(() => () => {
    onDirtyChangeRef.current?.(false);
  }, []);

  const workspaceLabel = (id: string) => workspaceNames?.[id] || id;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter((entry) => {
      if (tierFilter && entry.tier !== tierFilter) return false;
      if (workspaceFilter && entry.workspaceId !== workspaceFilter) return false;
      if (repoFilter && entry.repoId !== repoFilter) return false;
      if (!needle) return true;
      const hay = [
        entry.title,
        entry.relativePath,
        entry.excerpt,
        entry.workspaceId ? workspaceNames?.[entry.workspaceId] ?? entry.workspaceId : undefined,
        entry.repoId,
        entry.frontmatter?.topic,
        entry.frontmatter?.provider,
        ...(entry.frontmatter?.tags ?? []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [entries, tierFilter, workspaceFilter, repoFilter, query, workspaceNames]);

  const openEntry = async (entry: KnowledgeEntrySummary) => {
    const gen = ++readGenRef.current;
    const key = knowledgeEntryKey(entry);
    setSelectedKey(key);
    setCreating(false);
    setEditing(false);
    setStatus(null);
    setLoadingDetail(true);
    try {
      const loaded = await onRead(entry);
      if (readGenRef.current !== gen) return;
      const resolved: KnowledgeEntryDetail = {
        ...loaded,
        ...(loaded.workspaceId || !entry.workspaceId ? {} : { workspaceId: entry.workspaceId }),
        ...(loaded.repoId || !entry.repoId ? {} : { repoId: entry.repoId }),
      };
      setDetail(resolved);
      setDraft(resolved.content);
    } catch (err) {
      if (readGenRef.current !== gen) return;
      setDetail(null);
      setDraft("");
      setStatus({
        tone: "error",
        text: err instanceof Error ? err.message : tr("shared.knowledge.readFailed", "读取笔记失败。"),
      });
    } finally {
      if (readGenRef.current === gen) setLoadingDetail(false);
    }
  };

  const lastHighlightRef = useRef<string>("");

  useEffect(() => {
    if (!highlightPath) {
      lastHighlightRef.current = "";
      return;
    }
    const match = entries.find(
      (entry) =>
        entry.relativePath === highlightPath &&
        (!highlightTier || entry.tier === highlightTier) &&
        (!highlightWorkspaceId || entry.workspaceId === highlightWorkspaceId) &&
        (!highlightRepoId || entry.repoId === highlightRepoId),
    );
    if (!match) return;
    const targetKey = `${highlightTier ?? ""}:${highlightWorkspaceId ?? ""}:${highlightRepoId ?? ""}:${highlightPath}`;
    if (lastHighlightRef.current === targetKey) return;
    lastHighlightRef.current = targetKey;
    if (tierFilter && match.tier !== tierFilter) setTierFilter("");
    if (workspaceFilter && (match.workspaceId ?? "") !== workspaceFilter) {
      setWorkspaceFilter(match.workspaceId ?? "");
    }
    if (repoFilter && (match.repoId ?? "") !== repoFilter) {
      setRepoFilter(match.repoId ?? "");
    }
    if (query.trim()) setQuery("");
    if (knowledgeEntryKey(match) !== selectedKey) {
      void openEntry(match);
    }
  }, [highlightPath, highlightTier, highlightWorkspaceId, highlightRepoId, entries]);

  const startCreate = () => {
    readGenRef.current += 1;
    setLoadingDetail(false);
    setCreating(true);
    setEditing(true);
    setSelectedKey("");
    setDetail(null);
    setStatus(null);
    setNewTierKey(tiers[0] ? tierOptionKey(tiers[0]) : "global::");
    const stamp = new Date().toISOString().slice(0, 10);
    setNewPath(`${stamp}-note.md`);
    setDraft(tr("shared.knowledge.defaultHeading", "# 新知识笔记\n\n"));
  };

  const handleSave = async () => {
    if (saving) return;
    const chosenTier = creating
      ? tiers.find((t) => tierOptionKey(t) === newTierKey) ?? tiers[0]
      : undefined;
    const tier = creating ? (chosenTier?.tier ?? "global") : detail?.tier;
    const workspaceId = creating ? chosenTier?.workspaceId : detail?.workspaceId;
    const repoId = creating ? chosenTier?.repoId : detail?.repoId;
    const rawPath = creating ? newPath.trim() : detail?.relativePath;
    if (!tier || !rawPath) return;
    const relativePath = creating
      ? (/\.md$/i.test(rawPath) ? rawPath : `${rawPath}.md`)
      : rawPath;
    const saveGen = readGenRef.current;
    setSaving(true);
    setStatus(null);
    try {
      const saved = await onSave({
        tier,
        ...(workspaceId ? { workspaceId } : {}),
        ...(repoId ? { repoId } : {}),
        relativePath,
        mode: creating ? "create" : "overwrite",
        content: draft,
      });
      if (readGenRef.current === saveGen) {
        const resolved: KnowledgeEntryDetail = {
          ...saved,
          ...(saved.workspaceId || !workspaceId ? {} : { workspaceId }),
          ...(saved.repoId || !repoId ? {} : { repoId }),
        };
        setDetail(resolved);
        setDraft(resolved.content);
        setSelectedKey(knowledgeEntryKey(resolved));
        setCreating(false);
        setEditing(false);
        setStatus({ tone: "ok", text: tr("shared.knowledge.saved", "笔记已保存。") });
      }
      await onRefresh?.();
    } catch (err) {
      if (readGenRef.current === saveGen) {
        setStatus({
          tone: "error",
          text: err instanceof Error ? err.message : tr("shared.knowledge.saveFailed", "保存失败，请重试。"),
        });
      }
    } finally {
      setSaving(false);
    }
  };

  const tierFilterOptions = useMemo(
    () =>
      (["global", "workspace", "repo"] as const)
        .filter((tier) => tiers.some((item) => item.tier === tier) || entries.some((e) => e.tier === tier))
        .map((tier) => ({
          value: tier,
          label: tierLabel(tier),
          count: entries.filter((e) => e.tier === tier).length,
        })),
    [tiers, entries, locale],
  );

  const workspaceFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      if (!entry.workspaceId) continue;
      counts.set(entry.workspaceId, (counts.get(entry.workspaceId) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([id, count]) => ({
      value: id,
      label: workspaceNames?.[id] || id,
      count,
    }));
  }, [entries, workspaceNames]);

  const repoFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      if (!entry.repoId) continue;
      if (workspaceFilter && entry.workspaceId !== workspaceFilter) continue;
      counts.set(entry.repoId, (counts.get(entry.repoId) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([id, count]) => ({
      value: id,
      label: id,
      count,
    }));
  }, [entries, workspaceFilter]);

  useEffect(() => {
    if (tierFilter && !tierFilterOptions.some((opt) => opt.value === tierFilter)) {
      setTierFilter("");
    }
  }, [tierFilter, tierFilterOptions]);

  useEffect(() => {
    if (workspaceFilter && !workspaceFilterOptions.some((opt) => opt.value === workspaceFilter)) {
      setWorkspaceFilter("");
      setRepoFilter("");
    }
  }, [workspaceFilter, workspaceFilterOptions]);

  useEffect(() => {
    if (repoFilter && !repoFilterOptions.some((opt) => opt.value === repoFilter)) {
      setRepoFilter("");
    }
  }, [repoFilter, repoFilterOptions]);

  const tierSelectOptions = useMemo(
    () =>
      tiers.map((item) => ({
        value: tierOptionKey(item),
        label: item.label,
        description: item.pathPrefix,
      })),
    [tiers],
  );

  const activeNewTier = tiers.find((t) => tierOptionKey(t) === newTierKey) ?? tiers[0];

  const effectiveDistillLabel = distillButtonLabel ?? tr("shared.knowledge.distillAction", "忆庭提炼…");

  return (
    <div className={`sp-knowledge-browser${className ? ` ${className}` : ""}`}>
      <div className="sp-knowledge-toolbar">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={tr("shared.knowledge.search", "检索笔记标题、路径、主题或内容摘要…")}
          className="sp-knowledge-search"
        />
        {tierFilterOptions.length > 1 && (
          <PaperSelect
            size="small"
            label={tr("shared.knowledge.tier", "层级")}
            options={tierFilterOptions}
            values={tierFilter ? [tierFilter] : []}
            onChange={(next) => setTierFilter(next[0] ?? "")}
          />
        )}
        {workspaceFilterOptions.length > 1 && (
          <PaperSelect
            size="small"
            label={tr("shared.knowledge.workspace", "工作区")}
            options={workspaceFilterOptions}
            values={workspaceFilter ? [workspaceFilter] : []}
            onChange={(next) => {
              setWorkspaceFilter(next[0] ?? "");
              setRepoFilter("");
            }}
          />
        )}
        {repoFilterOptions.length > 1 && (
          <PaperSelect
            size="small"
            label={tr("shared.knowledge.repo", "仓库")}
            options={repoFilterOptions}
            values={repoFilter ? [repoFilter] : []}
            onChange={(next) => setRepoFilter(next[0] ?? "")}
          />
        )}
        <div className="sp-knowledge-toolbar-actions">
          <Button size="small" onClick={startCreate}>
            {tr("shared.knowledge.newNote", "新建笔记")}
          </Button>
          {onTriggerDistill && (
            <Button size="small" variant="primary" onClick={onTriggerDistill}>
              {effectiveDistillLabel}
            </Button>
          )}
        </div>
      </div>

      <div className={`sp-knowledge-body${detail || creating || Boolean(status) ? " has-detail" : ""}`}>
        <div className="sp-knowledge-list">
          {filtered.length === 0 ? (
            <EmptyState
              title={
                loading
                  ? tr("shared.knowledge.loading", "正在加载知识库…")
                  : tr("shared.knowledge.emptyTitle", "还没有知识笔记")
              }
              text={tr(
                "shared.knowledge.emptyText",
                "点击「{action}」从群聊或历史对话沉淀经验，或点击「新建笔记」直接编写开放 Markdown。",
                { action: effectiveDistillLabel },
              )}
            />
          ) : (
            filtered.map((entry) => {
              const key = knowledgeEntryKey(entry);
              const active = key === selectedKey;
              return (
                <button
                  key={key}
                  type="button"
                  className={`sp-knowledge-row${active ? " is-selected" : ""}`}
                  onClick={() => void openEntry(entry)}
                >
                  <div className="sp-knowledge-row-head">
                    <span className="sp-knowledge-row-title">{entry.title || entry.relativePath}</span>
                    <span className="sp-tag sp-tag--category">{tierLabel(entry.tier)}</span>
                  </div>
                  <div className="sp-knowledge-row-meta">
                    <span className="sp-knowledge-row-path">
                      {entry.workspaceId ? `${workspaceLabel(entry.workspaceId)}${entry.repoId ? `/${entry.repoId}` : ""} · ` : ""}
                      {entry.relativePath}
                    </span>
                    <span>{formatDate(entry.updatedAt)}</span>
                  </div>
                  {entry.excerpt && <p className="sp-knowledge-row-excerpt">{entry.excerpt}</p>}
                </button>
              );
            })
          )}
        </div>

        <div className="sp-knowledge-detail">
          {creating ? (
            <div className="sp-form sp-knowledge-editor-pane">
              <div className="sp-knowledge-detail-head">
                <h3>{tr("shared.knowledge.newNoteTitle", "新建开放 Markdown 笔记")}</h3>
                <div className="sp-knowledge-detail-actions">
                  <Button size="small" disabled={saving} onClick={() => { setCreating(false); setEditing(false); }}>
                    {tr("shared.action.cancel", "取消")}
                  </Button>
                  <Button size="small" variant="primary" busy={saving} disabled={!newPath.trim()} onClick={() => void handleSave()}>
                    {tr("shared.action.save", "保存")}
                  </Button>
                </div>
              </div>
              {status && <Notice tone={status.tone} text={status.text} />}
              <div className="sp-form-row">
                <Field label={tr("shared.historian.tierLabel", "落盘层级")}>
                  <Select
                    ariaLabel={tr("shared.historian.tierLabel", "落盘层级")}
                    options={tierSelectOptions}
                    value={newTierKey}
                    onChange={setNewTierKey}
                  />
                </Field>
                <Field
                  label={tr("shared.historian.fileName", "相对路径（.md）")}
                  htmlFor={newPathId}
                  hint={formatKnowledgeTargetPath(activeNewTier, newPath)}
                >
                  <input
                    id={newPathId}
                    className="sp-input sp-input--mono"
                    value={newPath}
                    onChange={(event) => setNewPath(event.target.value)}
                  />
                </Field>
              </div>
              <textarea
                id={editorId}
                className="sp-textarea sp-input--mono sp-knowledge-textarea"
                rows={14}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
            </div>
          ) : loadingDetail ? (
            <div className="sp-knowledge-placeholder">{tr("shared.knowledge.reading", "正在读取笔记内容…")}</div>
          ) : detail ? (
            <div className="sp-knowledge-reader">
              <div className="sp-knowledge-detail-head">
                <div className="sp-knowledge-detail-title">
                  <Button
                    size="small"
                    variant="quiet"
                    className="sp-knowledge-back"
                    onClick={() => { setDetail(null); setSelectedKey(""); }}
                  >
                    ← {tr("shared.action.back", "返回")}
                  </Button>
                  <h3 className="sp-selectable">{detail.title || detail.relativePath}</h3>
                  <span className="sp-knowledge-detail-path sp-selectable">{detail.relativePath}</span>
                </div>
                <div className="sp-knowledge-detail-actions">
                  {editing ? (
                    <>
                      <Button size="small" disabled={saving} onClick={() => { setEditing(false); setDraft(detail.content); }}>
                        {tr("shared.action.cancel", "取消")}
                      </Button>
                      <Button size="small" variant="primary" busy={saving} onClick={() => void handleSave()}>
                        {tr("shared.action.save", "保存")}
                      </Button>
                    </>
                  ) : (
                    <Button size="small" onClick={() => { setDraft(detail.content); setEditing(true); setStatus(null); }}>
                      {tr("shared.action.edit", "编辑")}
                    </Button>
                  )}
                </div>
              </div>

              {(detail.frontmatter || detail.workspaceId || detail.repoId) && (
                <div className="sp-knowledge-provenance">
                  <StatusBadge tone="idle">{tierLabel(detail.tier)}</StatusBadge>
                  {detail.workspaceId && (
                    <span className="sp-tag sp-tag--category">
                      {tr("shared.knowledge.workspaceLabel", "工作区：{value}", { value: workspaceLabel(detail.workspaceId) })}
                    </span>
                  )}
                  {detail.repoId && (
                    <span className="sp-tag sp-tag--category">
                      {tr("shared.knowledge.repoLabel", "仓库：{value}", { value: detail.repoId })}
                    </span>
                  )}
                  {detail.frontmatter?.source && (
                    <span className="sp-tag sp-tag--category">
                      {tr("shared.knowledge.sourceLabel", "来源：{value}", { value: detail.frontmatter.source })}
                    </span>
                  )}
                  {detail.frontmatter?.provider && (
                    <span className="sp-tag sp-tag--category">
                      {tr("shared.knowledge.providerLabel", "引擎：{value}", { value: detail.frontmatter.provider })}
                    </span>
                  )}
                  {detail.frontmatter?.sessions && detail.frontmatter.sessions.length > 0 && (
                    <span className="sp-tag sp-tag--category">
                      {tr("shared.knowledge.sessionsLabel", "关联会话：{count} 条", { count: detail.frontmatter.sessions.length })}
                    </span>
                  )}
                  {detail.frontmatter?.topic && (
                    <span className="sp-tag sp-tag--user">{detail.frontmatter.topic}</span>
                  )}
                </div>
              )}

              {status && <Notice tone={status.tone} text={status.text} />}

              {editing ? (
                <textarea
                  id={editorId}
                  className="sp-textarea sp-input--mono sp-knowledge-textarea"
                  rows={16}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                />
              ) : (
                <pre className="sp-knowledge-content">{detail.content}</pre>
              )}
            </div>
          ) : (
            <div className="sp-knowledge-placeholder">
              {status && <Notice tone={status.tone} text={status.text} />}
              <span>{tr("shared.knowledge.selectHint", "从左侧选择一篇 Markdown 笔记查看或编辑。")}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
