import { memo, useMemo } from "react";
import type { InlineToolGetInput } from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button } from "../controls.js";
import { Select } from "../inputs.js";
import {
  buildMountedToolRows,
  buildSiblingVariantOptions,
} from "./inline-tool-model.js";
import {
  identityToolKindLabel,
  type IdentityToolSelection,
  type IdentityToolSummary,
} from "./model.js";
import { identityToolKey } from "./tool-picker-model.js";

export interface IdentityMountedToolsListProps {
  idPrefix: string;
  mountedTools: readonly IdentityToolSelection[];
  tools: readonly IdentityToolSummary[];
  toolingConfigAvailable: boolean;
  onConfigureTool: (target: InlineToolGetInput) => void;
  onRemoveTool: (kind: IdentityToolSelection["kind"], id: string) => void;
  onClearAllTools: () => void;
  onReplaceVariant: (index: number, nextId: string) => void;
}

export const IdentityMountedToolsList = memo(function IdentityMountedToolsList({
  idPrefix,
  mountedTools,
  tools,
  toolingConfigAvailable,
  onConfigureTool,
  onRemoveTool,
  onClearAllTools,
  onReplaceVariant,
}: IdentityMountedToolsListProps) {
  const locale = useUiLocale();
  const hikooShortLabel = tr("shared.identity.toolSourceHikooShort", "Hikoo");

  const rows = useMemo(() => {
    void locale;
    return buildMountedToolRows({
      mountedTools,
      tools,
      toolingConfigAvailable,
      hikooShortLabel,
    });
  }, [hikooShortLabel, locale, mountedTools, toolingConfigAvailable, tools]);

  const mountedKeys = useMemo(
    () => new Set(mountedTools.map((tool) => identityToolKey(tool))),
    [mountedTools],
  );

  if (rows.length === 0) return null;

  return (
    <section
      className="sp-idw-mounted-section"
      aria-label={tr("shared.identity.mounted.heading", "已挂载工具 ({count})", { count: rows.length })}
      data-mounted-tools-section=""
    >
      <div className="sp-idw-mounted-head">
        <span className="sp-idw-mounted-title">
          {tr("shared.identity.mounted.heading", "已挂载工具 ({count})", { count: rows.length })}
        </span>
        <Button
          size="small"
          variant="quiet"
          className="sp-idw-mounted-clear-btn"
          data-action="clear-mounted-tools"
          onClick={onClearAllTools}
        >
          {tr("shared.identity.mounted.clearAll", "清空")}
        </Button>
      </div>

      <div className="sp-idw-mounted-list" role="list">
        {rows.map((row) => {
          const variantOptions =
            row.siblings.length > 1
              ? buildSiblingVariantOptions({
                  current: row.selection,
                  siblings: row.siblings,
                  mountedKeys,
                  hikooShortLabel,
                })
              : null;

          return (
            <div
              key={`${row.key}:${row.index}`}
              role="listitem"
              className={`sp-idw-mounted-row${row.primaryIssue ? " is-error" : ""}`}
              data-mounted-tool-kind={row.selection.kind}
              data-mounted-tool-id={row.selection.id}
              data-mounted-issue={row.primaryIssue?.kind ?? undefined}
            >
              <div className="sp-idw-mounted-main">
                <span className={`sp-idw-kind-badge is-${row.selection.kind}`}>
                  {identityToolKindLabel(row.selection.kind)}
                </span>

                {variantOptions ? (
                  <div className="sp-idw-mounted-variant" data-mounted-variant-picker="" title={row.nameTooltip}>
                    <Select
                      id={`${idPrefix}-variant-${row.index}`}
                      size="small"
                      searchable={false}
                      align="start"
                      options={variantOptions}
                      value={row.selection.id}
                      ariaLabel={tr("shared.identity.mounted.variantAria", "切换「{name}」版本或来源", {
                        name: row.displayName,
                      })}
                      onChange={(nextId) => {
                        if (nextId && nextId !== row.selection.id) {
                          onReplaceVariant(row.index, nextId);
                        }
                      }}
                    />
                  </div>
                ) : (
                  <strong
                    className={`sp-idw-mounted-name sp-idw-truncate${!row.meta ? " is-missing" : ""}`}
                    title={row.nameTooltip}
                  >
                    {row.displayName}
                  </strong>
                )}

                {!variantOptions && row.source?.isNative && (
                  <span
                    className="sp-idw-tool-source-badge is-native"
                    title={row.source.label}
                  >
                    {row.source.label}
                  </span>
                )}

                {row.selection.kind === "combination" && typeof row.itemCount === "number" && (
                  <span className="sp-idw-tool-count-badge">
                    {tr("shared.identity.toolComboItems", "{count} 项", { count: row.itemCount })}
                  </span>
                )}

                {row.primaryIssue && (
                  <span
                    className="sp-idw-mounted-status-pill is-error"
                    title={row.primaryIssue.tooltip}
                    data-mounted-status-pill={row.primaryIssue.kind}
                  >
                    {row.primaryIssue.label}
                  </span>
                )}
              </div>

              <div className="sp-idw-mounted-actions">
                {row.canConfigure && (
                  <Button
                    size="small"
                    variant="default"
                    data-action={row.readOnly ? "view-mounted-tool" : "configure-mounted-tool"}
                    onClick={() =>
                      onConfigureTool({ kind: row.selection.kind, id: row.selection.id })
                    }
                  >
                    {row.readOnly
                      ? tr("shared.identity.mounted.view", "查看")
                      : tr("shared.identity.mounted.configure", "配置")}
                  </Button>
                )}
                <Button
                  size="small"
                  variant="quiet"
                  data-action="remove-mounted-tool"
                  onClick={() => onRemoveTool(row.selection.kind, row.selection.id)}
                >
                  {tr("shared.action.remove", "移除")}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});
