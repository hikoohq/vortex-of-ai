import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ShellNavigatePayload } from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiBridge, useUiLocale } from "../bridge.js";
import { resolveReadableName } from "../readable-label.js";

export type IdentityReferenceKind = "template" | "secretary" | "group";
export type IdentityReferenceMatch = "primary" | "fallback" | "both";

export interface IdentityReferenceItem {
  kind: IdentityReferenceKind;
  targetId: string;
  name: string;
  match: IdentityReferenceMatch;
  archived?: boolean;
}

export interface IdentityReferencesResult {
  available?: boolean;
  items?: IdentityReferenceItem[];
}

export interface IdentityReferencesSectionProps {
  identityId?: string;
  harnessId?: string;
  surface?: "embedded" | "standalone";
  active?: boolean;
  refreshKey?: number;
}

const DEFAULT_VISIBLE_LIMIT = 8;

export function isIdentityReferencesNavigable(surface: "embedded" | "standalone" = "embedded"): boolean {
  return surface !== "standalone";
}

export function buildIdentityReferenceNavigatePayload(item: IdentityReferenceItem): ShellNavigatePayload {
  if (item.kind === "template") {
    return {
      pageId: "written-templates",
      section: "templates",
      tab: "mine",
      itemId: item.targetId,
      returnPageId: "plugin-hikoo-path-of-ai",
    };
  }
  if (item.kind === "secretary") {
    return {
      pageId: "written-secretary",
      section: "secretary",
      tab: "mine",
      secretaryId: item.targetId,
      returnPageId: "plugin-hikoo-path-of-ai",
    };
  }
  return {
    pageId: "written-groups",
    section: "groups",
    workspaceId: item.targetId,
    returnPageId: "plugin-hikoo-path-of-ai",
  };
}

function kindLabel(kind: IdentityReferenceKind): string {
  if (kind === "template") return tr("shared.identity.refs.kindTemplate", "项目组模板");
  if (kind === "secretary") return tr("shared.identity.refs.kindSecretary", "秘书");
  return tr("shared.identity.refs.kindGroup", "项目组");
}

function fallbackNameForKind(kind: IdentityReferenceKind): string {
  if (kind === "template") return tr("shared.identity.refs.unnamedTemplate", "未命名模板");
  if (kind === "secretary") return tr("shared.identity.refs.unnamedSecretary", "未命名秘书");
  return tr("shared.identity.refs.unnamedGroup", "未命名项目组");
}

function matchBadgeLabel(match: IdentityReferenceMatch): string | null {
  if (match === "fallback") return tr("shared.identity.refs.matchFallback", "替补");
  if (match === "both") return tr("shared.identity.refs.matchBoth", "主/替补");
  return null;
}

export const IdentityReferencesSection = memo(function IdentityReferencesSection({
  identityId,
  harnessId,
  surface = "embedded",
  active = true,
  refreshKey = 0,
}: IdentityReferencesSectionProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const cleanIdentityId = identityId?.trim() || "";
  const cleanHarnessId = !cleanIdentityId ? (harnessId?.trim() || "") : "";
  const targetKey = cleanIdentityId ? `identity:${cleanIdentityId}` : cleanHarnessId ? `harness:${cleanHarnessId}` : "";
  const enabled = Boolean(bridge) && Boolean(targetKey);

  const [state, setState] = useState<{
    key: string;
    available: boolean;
    items: IdentityReferenceItem[];
  } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const seqRef = useRef(0);

  useEffect(() => {
    setExpanded(false);
  }, [targetKey]);

  useEffect(() => {
    if (!enabled || !active || !bridge) return;
    const seq = ++seqRef.current;
    const params = cleanIdentityId ? { identityId: cleanIdentityId } : { harnessId: cleanHarnessId };
    let alive = true;
    void bridge
      .invoke<IdentityReferencesResult>("shell.identityReferences", params)
      .then((res) => {
        if (!alive || seq !== seqRef.current) return;
        const available = res?.available === true;
        const items = available && Array.isArray(res.items) ? res.items : [];
        setState({ key: targetKey, available, items });
      })
      .catch(() => {
        if (!alive || seq !== seqRef.current) return;
        setState({ key: targetKey, available: false, items: [] });
      });
    return () => {
      alive = false;
    };
  }, [active, bridge, cleanHarnessId, cleanIdentityId, enabled, refreshKey, targetKey]);

  const handleJump = useCallback(
    (item: IdentityReferenceItem) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", { ...buildIdentityReferenceNavigatePayload(item) })
        .catch(() => undefined);
    },
    [bridge],
  );

  // Silent in standalone / unavailable / while loading / when 0 references (no empty-state flash or vertical clutter).
  if (!enabled || !state || state.key !== targetKey || !state.available || state.items.length === 0) {
    return null;
  }

  const total = state.items.length;
  const canNavigate = isIdentityReferencesNavigable(surface);
  const hasOverflow = total > DEFAULT_VISIBLE_LIMIT;
  const visibleItems = expanded || !hasOverflow ? state.items : state.items.slice(0, DEFAULT_VISIBLE_LIMIT);
  const hiddenCount = total - visibleItems.length;

  return (
    <section
      className="sp-idw-refs-bar"
      data-identity-references={targetKey}
      aria-label={tr("shared.identity.refs.aria", "关联使用")}
    >
      <div className="sp-idw-refs-head">
        <span className="sp-idw-refs-title">{tr("shared.identity.refs.title", "关联使用")}</span>
        <span className="sp-idw-refs-count">{total}</span>
      </div>
      <div className="sp-idw-refs-list">
        {visibleItems.map((item) => {
          const kLabel = kindLabel(item.kind);
          const readableName = resolveReadableName(item.name, fallbackNameForKind(item.kind));
          const roleTag = matchBadgeLabel(item.match);
          const content = (
            <>
              <span className={`sp-idw-ref-kind is-${item.kind}`}>{kLabel}</span>
              <span className="sp-idw-ref-name">{readableName}</span>
              {roleTag && <span className="sp-idw-ref-role">{roleTag}</span>}
              {item.archived && (
                <span className="sp-idw-ref-role">{tr("shared.identity.refs.archived", "已归档")}</span>
              )}
              {canNavigate && <span className="sp-idw-ref-arrow" aria-hidden="true">↗</span>}
            </>
          );
          if (!canNavigate) {
            const readonlyLabel = tr("shared.identity.refs.readonlyTitle", "{kind}「{name}」", {
              kind: kLabel,
              name: readableName,
            });
            return (
              <span
                key={`${item.kind}:${item.targetId}`}
                className={`sp-idw-ref-chip is-readonly is-${item.kind}${item.archived ? " is-archived" : ""}`}
                data-ref-kind={item.kind}
                data-ref-target={item.targetId}
                title={readonlyLabel}
              >
                {content}
              </span>
            );
          }
          const aria = tr("shared.identity.refs.jumpAria", "前往{kind}「{name}」", {
            kind: kLabel,
            name: readableName,
          });
          return (
            <button
              key={`${item.kind}:${item.targetId}`}
              type="button"
              className={`sp-idw-ref-chip is-${item.kind}${item.archived ? " is-archived" : ""}`}
              data-ref-kind={item.kind}
              data-ref-target={item.targetId}
              aria-label={aria}
              title={aria}
              onClick={() => handleJump(item)}
            >
              {content}
            </button>
          );
        })}
        {hasOverflow && (
          <button
            type="button"
            className="sp-idw-ref-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? tr("shared.identity.refs.collapse", "收起")
              : tr("shared.identity.refs.more", "+{count} 更多", { count: hiddenCount })}
          </button>
        )}
      </div>
    </section>
  );
});
