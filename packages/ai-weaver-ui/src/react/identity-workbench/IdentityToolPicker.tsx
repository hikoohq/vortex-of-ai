import { memo, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { SearchInput } from "../inputs.js";
import { PaperSegmented, type PaperSegmentedOption } from "../sliding-indicator.js";
import {
  identityToolKindLabel,
  type IdentityToolSelection,
  type IdentityToolSummary,
} from "./model.js";
import { resolveToolDisplayName } from "./inline-tool-model.js";
import {
  TOOL_TAG_COLLAPSE_LIMIT,
  collectToolSourceFacets,
  collectToolTagFacets,
  filterAndGroupTools,
  identityToolKey,
  resolveDefaultToolCategory,
  resolveToolSource,
  summarizeToolCounts,
  type ToolPickerCategory,
} from "./tool-picker-model.js";

export interface IdentityToolPickerProps {
  idPrefix: string;
  tools: readonly IdentityToolSummary[];
  selectedTools: readonly IdentityToolSelection[];
  onToggleTool: (kind: IdentityToolSelection["kind"], id: string) => void;
  /** Restrict visible tool kinds (defaults to combinations + skills + MCPs). */
  allowedKinds?: readonly ("combination" | "skill" | "mcp")[];
  /** Optional custom picker heading label. */
  label?: string;
  /** Disable toggling while a parent save request is in flight. */
  disabled?: boolean;
}

export const IdentityToolPicker = memo(function IdentityToolPicker({
  idPrefix,
  tools,
  selectedTools,
  onToggleTool,
  allowedKinds,
  label,
  disabled = false,
}: IdentityToolPickerProps) {
  const locale = useUiLocale();
  const allowCombo = !allowedKinds || allowedKinds.includes("combination");
  const allowSkill = !allowedKinds || allowedKinds.includes("skill");
  const allowMcp = !allowedKinds || allowedKinds.includes("mcp");
  const scopedTools = useMemo(
    () => (allowedKinds ? tools.filter((t) => allowedKinds.includes(t.kind)) : tools),
    [allowedKinds, tools],
  );
  const pickDefaultCategory = (list: readonly IdentityToolSummary[]): ToolPickerCategory => {
    if (allowCombo) return resolveDefaultToolCategory(list);
    return "all";
  };

  const [category, setCategory] = useState<ToolPickerCategory>(() => pickDefaultCategory(scopedTools));
  const [query, setQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const userPickedCategoryRef = useRef(false);

  // Snap default category once when tools arrive asynchronously (e.g. empty on mount -> loaded catalog).
  useEffect(() => {
    if (userPickedCategoryRef.current || scopedTools.length === 0) return;
    setCategory(pickDefaultCategory(scopedTools));
  }, [scopedTools, allowCombo]);

  const hikooLabel = tr("shared.identity.toolSourceHikoo", "Hikoo 托管");
  const hikooShortLabel = tr("shared.identity.toolSourceHikooShort", "Hikoo");

  const counts = useMemo(() => summarizeToolCounts(scopedTools), [scopedTools]);
  const selectedToolKeys = useMemo(
    () => new Set(selectedTools.map((tool) => identityToolKey(tool))),
    [selectedTools],
  );

  const tagFacets = useMemo(() => collectToolTagFacets(scopedTools), [scopedTools]);
  const sourceFacets = useMemo(
    () => collectToolSourceFacets(scopedTools, category, hikooLabel),
    [category, hikooLabel, scopedTools],
  );

  // Keep selectedSources pruned to valid options for the active category.
  const activeSources = useMemo(() => {
    if (category === "combination" || selectedSources.length === 0) return [];
    const valid = new Set(sourceFacets.map((facet) => facet.key));
    return selectedSources.filter((key) => valid.has(key));
  }, [category, selectedSources, sourceFacets]);

  const filtered = useMemo(
    () =>
      filterAndGroupTools({
        tools: scopedTools,
        category,
        query,
        selectedTags,
        selectedSources: activeSources,
        selectedToolKeys,
        hikooLabel,
      }),
    [activeSources, category, query, selectedTags, selectedToolKeys, hikooLabel, scopedTools],
  );

  const categoryOptions = useMemo<readonly PaperSegmentedOption<ToolPickerCategory>[]>(() => {
    void locale;
    const out: PaperSegmentedOption<ToolPickerCategory>[] = [];
    if (allowCombo) {
      out.push({
        value: "combination",
        label: tr("shared.identity.toolsTabCombos", "工具组合 ({count})", { count: counts.combination }),
      });
    }
    if (allowSkill) {
      out.push({
        value: "skill",
        label: tr("shared.identity.toolsTabSkills", "Skill ({count})", { count: counts.skill }),
      });
    }
    if (allowMcp) {
      out.push({
        value: "mcp",
        label: tr("shared.identity.toolsTabMcps", "MCP ({count})", { count: counts.mcp }),
      });
    }
    out.push({
      value: "all",
      label: tr("shared.identity.toolsTabAll", "全部 ({count})", { count: counts.all }),
    });
    return out;
  }, [allowCombo, allowMcp, allowSkill, counts.all, counts.combination, counts.mcp, counts.skill, locale]);

  const visibleTagFacets = useMemo(() => {
    if (tagsExpanded || tagFacets.length <= TOOL_TAG_COLLAPSE_LIMIT) return tagFacets;
    const activeLower = new Set(selectedTags.map((t) => t.toLocaleLowerCase()));
    const head = tagFacets.slice(0, TOOL_TAG_COLLAPSE_LIMIT);
    const headLower = new Set(head.map((f) => f.tag.toLocaleLowerCase()));
    const extraActive = tagFacets.filter(
      (f) => activeLower.has(f.tag.toLocaleLowerCase()) && !headLower.has(f.tag.toLocaleLowerCase()),
    );
    return [...head, ...extraActive];
  }, [selectedTags, tagFacets, tagsExpanded]);

  const hasActiveFilter = Boolean(query.trim() || selectedTags.length > 0 || activeSources.length > 0);
  const selectedTagLowerSet = useMemo(
    () => new Set(selectedTags.map((t) => t.toLocaleLowerCase())),
    [selectedTags],
  );
  const selectedSourceSet = useMemo(() => new Set(activeSources), [activeSources]);

  const handleCategoryChange = (next: ToolPickerCategory) => {
    userPickedCategoryRef.current = true;
    setCategory(next);
    if (next === "combination") {
      setSelectedSources([]);
    }
  };

  const toggleTag = (tag: string) => {
    const norm = tag.toLocaleLowerCase();
    setSelectedTags((prev) =>
      prev.some((item) => item.toLocaleLowerCase() === norm)
        ? prev.filter((item) => item.toLocaleLowerCase() !== norm)
        : [...prev, tag],
    );
  };

  const toggleSource = (sourceKey: string) => {
    setSelectedSources((prev) =>
      prev.includes(sourceKey) ? prev.filter((item) => item !== sourceKey) : [...prev, sourceKey],
    );
  };

  const clearFilters = () => {
    setQuery("");
    setSelectedTags([]);
    setSelectedSources([]);
  };

  const toggleGroupCollapsed = (groupId: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  };

  const sectionLabel = (kind: "combination" | "skill" | "mcp"): string => {
    if (kind === "combination") return tr("shared.identity.toolsSecCombos", "工具组合（优先推荐）");
    if (kind === "skill") return tr("shared.identity.toolsSecSkills", "Skill 能力");
    return tr("shared.identity.toolsSecMcps", "MCP 服务");
  };

  const renderToolChip = (tool: IdentityToolSummary) => {
    const key = identityToolKey(tool);
    const picked = selectedToolKeys.has(key);
    const source = resolveToolSource(tool, hikooShortLabel);
    const displayName = resolveToolDisplayName(tool, tool.kind);
    const missingSec = tool.kind === "mcp" ? Math.max(0, tool.missingSecretCount ?? 0) : 0;
    const tooltip = tool.description ? `${displayName} — ${tool.description}` : displayName;

    return (
      <button
        key={key}
        type="button"
        disabled={disabled}
        className={`sp-idw-tool-chip${picked ? " is-picked" : ""}${tool.kind === "combination" ? " is-combo" : ""}`}
        aria-pressed={picked}
        data-tool-kind={tool.kind}
        data-tool-id={tool.id}
        data-tool-source={source.key}
        onClick={() => onToggleTool(tool.kind, tool.id)}
      >
        {picked && (
          <svg className="sp-idw-tool-check" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.2 6.3 4.8 8.9 9.8 3.4" />
          </svg>
        )}
        <span className="sp-idw-truncate" title={tooltip}>
          {displayName}
        </span>
        {missingSec > 0 && (
          <span className="sp-idw-mounted-status-pill is-error">
            {tr("shared.identity.mounted.issueSecrets", "缺 {count} 项密钥", { count: missingSec })}
          </span>
        )}
        {tool.kind === "combination" && typeof tool.itemCount === "number" && (
          <span className="sp-idw-tool-count-badge">
            {tr("shared.identity.toolComboItems", "{count} 项", { count: tool.itemCount })}
          </span>
        )}
        {tool.kind !== "combination" && (
          <span
            className={`sp-idw-tool-source-badge${source.isNative ? " is-native" : " is-hikoo"}`}
            title={source.label}
          >
            {source.label}
          </span>
        )}
        <span className={`sp-idw-kind-badge is-${tool.kind}`}>{identityToolKindLabel(tool.kind)}</span>
      </button>
    );
  };

  const resolvedLabel = label ?? tr("shared.identity.toolsPickerLabel", "挂载工具与组合");

  return (
    <div className="sp-field sp-idw-tool-picker" data-tool-picker="">
      <div className="sp-idw-tool-picker-head">
        <span className="sp-field-label">{resolvedLabel}</span>
        <div className="sp-idw-tool-picker-meta">
          <span className="sp-idw-tool-selected-pill">
            {allowCombo
              ? tr("shared.identity.toolsSelectedCount", "已挂载 {count}", { count: selectedTools.length })
              : tr("shared.identity.toolDrawer.comboSelectedCount", "已选 {count} 项", { count: selectedTools.length })}
          </span>
          {hasActiveFilter && (
            <button type="button" className="sp-idw-inline-link" onClick={clearFilters}>
              {tr("shared.identity.toolsClearFilters", "清除筛选")}
            </button>
          )}
        </div>
      </div>

      {scopedTools.length === 0 ? (
        <span className="sp-field-hint">
          {allowCombo
            ? tr("shared.identity.toolsEmpty", "尚未安装 Skill / MCP / 工具组合。")
            : tr("shared.identity.toolDrawer.comboEmptyCatalog", "暂无可勾选的 Skill 或 MCP。")}
        </span>
      ) : (
        <>
          <PaperSegmented<ToolPickerCategory>
            idPrefix={`${idPrefix}-tool-cat`}
            fullWidth
            overflow="wrap"
            ariaLabel={tr("shared.identity.toolsCategoryAria", "按工具类型筛选")}
            options={categoryOptions}
            value={category}
            onChange={handleCategoryChange}
          />

          <SearchInput
            value={query}
            onChange={setQuery}
            placeholder={tr("shared.identity.toolsSearchPh", "按名称、ID、来源引擎或标签筛选…")}
            label={tr("shared.identity.toolsSearchPh", "按名称、ID、来源引擎或标签筛选…")}
          />

          {tagFacets.length > 0 && (
            <div
              className="sp-idw-tool-filter-strip"
              role="group"
              aria-label={tr("shared.identity.toolsTagFilterAria", "按标签筛选工具")}
            >
              <span className="sp-idw-tool-filter-label">{tr("shared.identity.toolsTagFilterLabel", "标签")}</span>
              <div className="sp-idw-tool-pill-row">
                {visibleTagFacets.map((facet) => {
                  const active = selectedTagLowerSet.has(facet.tag.toLocaleLowerCase());
                  return (
                    <button
                      key={facet.tag}
                      type="button"
                      className={`sp-idw-tool-filter-pill${active ? " is-active" : ""}`}
                      aria-pressed={active}
                      onClick={() => toggleTag(facet.tag)}
                    >
                      <span className="sp-idw-truncate" title={`#${facet.tag}`}>
                        #{facet.tag}
                      </span>
                      <span className="sp-idw-tool-pill-count">{facet.count}</span>
                    </button>
                  );
                })}
                {tagFacets.length > TOOL_TAG_COLLAPSE_LIMIT && (
                  <button
                    type="button"
                    className="sp-idw-inline-link"
                    onClick={() => setTagsExpanded((prev) => !prev)}
                  >
                    {tagsExpanded
                      ? tr("shared.identity.toolsTagsCollapse", "收起标签")
                      : tr("shared.identity.toolsTagsExpand", "展开全部 {count} 个", { count: tagFacets.length })}
                  </button>
                )}
              </div>
            </div>
          )}

          {category !== "combination" && sourceFacets.length > 1 && (
            <div
              className="sp-idw-tool-filter-strip"
              role="group"
              aria-label={tr("shared.identity.toolsSourceFilterAria", "按来源引擎筛选工具")}
            >
              <span className="sp-idw-tool-filter-label">
                {tr("shared.identity.toolsSourceFilterLabel", "来源")}
              </span>
              <div className="sp-idw-tool-pill-row">
                <button
                  type="button"
                  className={`sp-idw-tool-filter-pill${activeSources.length === 0 ? " is-active" : ""}`}
                  aria-pressed={activeSources.length === 0}
                  onClick={() => setSelectedSources([])}
                >
                  <span>{tr("shared.identity.toolsSourceAll", "全部来源")}</span>
                </button>
                {sourceFacets.map((facet) => {
                  const active = selectedSourceSet.has(facet.key);
                  return (
                    <button
                      key={facet.key}
                      type="button"
                      className={`sp-idw-tool-filter-pill${active ? " is-active" : ""}${facet.isNative ? " is-native" : ""}`}
                      aria-pressed={active}
                      onClick={() => toggleSource(facet.key)}
                    >
                      <span className="sp-idw-truncate" title={facet.label}>
                        {facet.label}
                      </span>
                      <span className="sp-idw-tool-pill-count">{facet.count}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {filtered.totalMatched > 0 ? (
            <div
              className="sp-idw-tool-viewport"
              role="region"
              aria-label={resolvedLabel}
            >
              {filtered.sections.map((section) => (
                <div key={section.kind} className="sp-idw-tool-section" data-tool-section={section.kind}>
                  {category === "all" && (
                    <div className="sp-idw-tool-section-head">
                      <strong className="sp-idw-tool-section-title">{sectionLabel(section.kind)}</strong>
                      <span className="sp-idw-tool-section-count">
                        {section.selectedCount > 0
                          ? tr("shared.identity.toolsGroupPickedCount", "已选 {picked} / {total}", {
                              picked: section.selectedCount,
                              total: section.totalCount,
                            })
                          : section.totalCount}
                      </span>
                    </div>
                  )}

                  {section.kind === "combination" ? (
                    <div className="sp-idw-tool-chip-grid">{section.items.map(renderToolChip)}</div>
                  ) : (
                    <div className="sp-idw-tool-group-list">
                      {section.sourceGroups.map((group) => {
                        const groupKey = `${section.kind}:${group.sourceKey}`;
                        const collapsed = Boolean(collapsedGroups[groupKey]);
                        return (
                          <div
                            key={groupKey}
                            className={`sp-idw-tool-group${collapsed ? " is-collapsed" : ""}`}
                            data-tool-source-group={group.sourceKey}
                          >
                            <button
                              type="button"
                              className="sp-idw-tool-group-head"
                              aria-expanded={!collapsed}
                              onClick={() => toggleGroupCollapsed(groupKey)}
                            >
                              <svg
                                className={`sp-idw-caret${collapsed ? " is-collapsed" : ""}`}
                                viewBox="0 0 16 16"
                                aria-hidden="true"
                              >
                                <path d="M4.5 6.2 8 9.7l3.5-3.5" />
                              </svg>
                              <span className="sp-idw-tool-group-title sp-idw-truncate" title={group.sourceLabel}>
                                {group.sourceLabel}
                              </span>
                              {group.isNative && (
                                <span className="sp-idw-tool-native-pill">
                                  {tr("shared.identity.toolSourceNativeTag", "原生共享")}
                                </span>
                              )}
                              <span className="sp-idw-tool-group-count">
                                {group.selectedCount > 0
                                  ? tr("shared.identity.toolsGroupPickedCount", "已选 {picked} / {total}", {
                                      picked: group.selectedCount,
                                      total: group.items.length,
                                    })
                                  : group.items.length}
                              </span>
                            </button>
                            {!collapsed && (
                              <div className="sp-idw-tool-group-body">
                                <div className="sp-idw-tool-chip-grid">{group.items.map(renderToolChip)}</div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="sp-idw-tool-empty">
              <p className="sp-meta">
                {category !== "all" && filtered.totalMatchedAllCategories > 0
                  ? tr(
                      "shared.identity.toolsNoMatchInCategory",
                      "当前分类下没有匹配项，全部分类中共有 {count} 个匹配工具。",
                      { count: filtered.totalMatchedAllCategories },
                    )
                  : category === "combination" && !hasActiveFilter && counts.combination === 0
                    ? tr("shared.identity.toolsNoCombosYet", "暂无已创建的工具组合，可切换到 Skill 或 MCP 单独挂载。")
                    : tr("shared.identity.toolsNoMatch", "没有匹配的工具。")}
              </p>
              <div className="sp-idw-tool-empty-actions">
                {category !== "all" && filtered.totalMatchedAllCategories > 0 && (
                  <Button size="small" variant="primary" onClick={() => handleCategoryChange("all")}>
                    {tr("shared.identity.toolsShowAllMatches", "查看全部匹配 ({count})", {
                      count: filtered.totalMatchedAllCategories,
                    })}
                  </Button>
                )}
                {hasActiveFilter && (
                  <Button size="small" variant="quiet" onClick={clearFilters}>
                    {tr("shared.identity.toolsClearFilters", "清除筛选")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
});
