import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  buildMarketOrgChart,
  computeMarketOrgLayout,
  computeMarketSpotlightPaths,
  type MarketOrgChartInput,
  type MarketOrgMember,
  type MarketOrgRelationKind,
} from "./market-org-chart.js";
import { AvatarBadge } from "./avatar-badge.js";
import { Button } from "./controls.js";

export interface MarketOrgMemberIdentityMeta {
  label: string;
  href?: string;
  chainLabel?: string;
  fallbackCount?: number;
  missingLabel?: string;
  missingTone?: "working" | "warn";
}

export interface MarketOrgChartViewProps {
  group: MarketOrgChartInput;
  en?: boolean;
  /** Optional resolver for each member's linked identity label / status badge. */
  resolveIdentity?: (member: MarketOrgMember) => MarketOrgMemberIdentityMeta | undefined;
  /** Optional click callback when a member's identity link is clicked. */
  onIdentityClick?: (member: MarketOrgMember, href: string) => void;
  /** Max columns when rendering a single flat squad (default 3 for narrow side panels, 4 for wide pages). */
  maxFlatCols?: number;
  className?: string;
}

const REL_LABELS: Record<MarketOrgRelationKind, { zh: string; en: string }> = {
  flow: { zh: "上下游", en: "Handoff" },
  review: { zh: "审查把关", en: "Review" },
  pair: { zh: "结对协同", en: "Pair" },
};

const ORIGIN_LABELS = {
  explicit: { zh: "精修架构", en: "Curated org chart" },
  lanes: { zh: "分线结构", en: "Lane topology" },
  flat: { zh: "层级视图", en: "Team hierarchy" },
} as const;

export function MarketOrgChartView({
  group,
  en = false,
  resolveIdentity,
  onIdentityClick,
  maxFlatCols = 3,
  className = "",
}: MarketOrgChartViewProps) {
  const rawId = useId();
  const markerPrefix = useMemo(() => `moc-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawId]);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const built = useMemo(() => buildMarketOrgChart(group, en), [group, en]);
  const { chart, origin, hasSemanticSquads } = built;

  const layout = useMemo(
    () =>
      computeMarketOrgLayout(chart, {
        boxSingleSquad: hasSemanticSquads && chart.squads.length === 1,
        maxFlatCols: expanded ? 4 : maxFlatCols,
      }),
    [chart, hasSemanticSquads, maxFlatCols, expanded],
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!expanded || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const memberById = useMemo(() => new Map(group.members.map((m) => [m.id, m])), [group.members]);
  const roleById = useMemo(() => new Map(chart.roles.map((r) => [r.id, r])), [chart.roles]);

  const activePinnedId = pinnedId && memberById.has(pinnedId) ? pinnedId : null;
  const activeHoverId = hoverId && memberById.has(hoverId) ? hoverId : null;
  const focusId = activePinnedId ?? activeHoverId;

  const spotlightPaths = useMemo(
    () => computeMarketSpotlightPaths(layout, chart.relations, focusId),
    [layout, chart.relations, focusId],
  );

  const relatedSet = useMemo(() => {
    const set = new Set<string>();
    if (!focusId) return set;
    set.add(focusId);
    for (const p of spotlightPaths) {
      set.add(p.relation.from);
      set.add(p.relation.to);
    }
    return set;
  }, [focusId, spotlightPaths]);

  const focusMember = focusId
    ? memberById.get(focusId)
    : (chart.top.leadId ? memberById.get(chart.top.leadId) : group.members[0]);
  const focusDetailId = focusMember?.id ?? null;
  const focusIdentity = focusMember ? resolveIdentity?.(focusMember) : undefined;
  const focusPeers = useMemo(() => {
    if (!focusDetailId) return [];
    const rows: Array<{ key: string; peerId: string; dir: "in" | "out"; kind: MarketOrgRelationKind; label: string }> = [];
    chart.relations.forEach((rel, idx) => {
      if (rel.from === focusDetailId && memberById.has(rel.to)) {
        rows.push({
          key: `${idx}-out`,
          peerId: rel.to,
          dir: "out",
          kind: rel.kind,
          label: rel.label || (en ? REL_LABELS[rel.kind].en : REL_LABELS[rel.kind].zh),
        });
      } else if (rel.to === focusDetailId && memberById.has(rel.from)) {
        rows.push({
          key: `${idx}-in`,
          peerId: rel.from,
          dir: "in",
          kind: rel.kind,
          label: rel.label || (en ? REL_LABELS[rel.kind].en : REL_LABELS[rel.kind].zh),
        });
      }
    });
    return rows;
  }, [focusDetailId, chart.relations, memberById, en]);

  if (group.members.length === 0) return null;

  const renderCanvas = (targetWidth: number) => {
    const availW = targetWidth > 0 ? Math.max(240, targetWidth - 8) : layout.width;
    const scale = Math.min(1, Math.max(0.32, availW / layout.width));
    const scaledW = Math.round(layout.width * scale);
    const scaledH = Math.round(layout.height * scale);
    const offsetX = Math.max(0, Math.round((availW - scaledW) / 2));

    return (
      <div
        className="moc-viewport"
        style={{ height: scaledH + 8 }}
        onClick={() => setPinnedId(null)}
      >
        <div
          className="moc-stage"
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate(${offsetX}px, 4px) scale(${scale})`,
            transformOrigin: "top left",
          }}
        >
          {/* Boxed semantic squad containers */}
          {layout.squads.map((sq) =>
            sq.boxed ? (
              <div
                key={sq.squadId}
                className="moc-squad-box"
                style={{ left: sq.rect.x, top: sq.rect.y, width: sq.rect.w, height: sq.rect.h }}
              >
                <div className="moc-squad-head">
                  <span className="moc-squad-name" title={sq.name}>{sq.name}</span>
                  <span className="moc-squad-count">{sq.activeCount}</span>
                </div>
                {sq.focus && <div className="moc-squad-focus" title={sq.focus}>{sq.focus}</div>}
              </div>
            ) : null,
          )}

          {/* Base tree lines & spotlight relation edges */}
          <svg
            className="moc-svg"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden="true"
          >
            <defs>
              {(["flow", "review", "pair"] as const).map((kind) => (
                <marker
                  key={kind}
                  id={`${markerPrefix}-${kind}`}
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" className={`moc-arrow is-${kind}`} />
                </marker>
              ))}
            </defs>
            {layout.baseSegments.map((seg) => (
              <path
                key={seg.id}
                d={seg.d}
                className={`moc-base-line${seg.dashed ? " is-dashed" : ""}`}
                fill="none"
              />
            ))}
            {spotlightPaths.map((edge) => (
              <g key={edge.id} className={`moc-rel-group is-${edge.kind}${focusId ? " is-active" : ""}`}>
                <path
                  d={edge.d}
                  fill="none"
                  className={`moc-rel-path is-${edge.kind}`}
                  markerEnd={`url(#${markerPrefix}-${edge.kind})`}
                  markerStart={edge.kind === "pair" ? `url(#${markerPrefix}-${edge.kind})` : undefined}
                />
                {edge.label && (
                  <g transform={`translate(${edge.labelX}, ${edge.labelY})`}>
                    <rect
                      x={-edge.labelW / 2}
                      y={-9}
                      width={edge.labelW}
                      height={18}
                      rx={9}
                      className={`moc-rel-pill-bg is-${edge.kind}`}
                    />
                    <text textAnchor="middle" dominantBaseline="central" className={`moc-rel-pill-text is-${edge.kind}`}>
                      {edge.label}
                    </text>
                  </g>
                )}
              </g>
            ))}
          </svg>

          {/* Read-only member cards */}
          {layout.nodes.map((node) => {
            const member = memberById.get(node.memberId);
            if (!member) return null;
            const meta = chart.nodes[member.id];
            const role = meta?.roleId ? roleById.get(meta.roleId) : undefined;
            const duty = meta?.duty || member.role || (en ? "Team member" : "协同成员");
            const isPatrol = Boolean(group.patrol?.enabled && group.patrol.memberId === member.id);
            const identMeta = resolveIdentity?.(member);
            const selected = activePinnedId === member.id;
            const related = Boolean(focusId && relatedSet.has(member.id));
            const dimmed = Boolean(activePinnedId && !relatedSet.has(member.id));
            const cls = [
              "moc-card",
              `is-tier-${node.tier}`,
              selected && "is-selected",
              related && !selected && "is-related",
              dimmed && "is-dimmed",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <div
                key={member.id}
                role="button"
                tabIndex={0}
                className={cls}
                data-moc-member={member.id}
                data-moc-tier={node.tier}
                aria-pressed={selected}
                style={{ left: node.rect.x, top: node.rect.y, width: node.rect.w, height: node.rect.h }}
                onMouseEnter={() => setHoverId(member.id)}
                onMouseLeave={() => setHoverId(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  setPinnedId((prev) => (prev === member.id ? null : member.id));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setPinnedId((prev) => (prev === member.id ? null : member.id));
                  }
                }}
              >
                <div className="moc-card-head">
                  <AvatarBadge name={member.name} size="s" />
                  <span className="moc-card-name" title={member.name}>{member.name}</span>
                  {node.tier === "lead" && (
                    <span className="moc-tier-chip is-lead">{en ? "Lead" : "统筹"}</span>
                  )}
                  {node.tier === "staff" && (
                    <span className="moc-tier-chip is-staff">{en ? "Advisor" : "旁挂"}</span>
                  )}
                  {isPatrol && (
                    <span className="moc-tier-chip is-patrol">{en ? "Patrol" : "巡检"}</span>
                  )}
                  {identMeta?.fallbackCount ? (
                    <span className="moc-tier-chip is-backup" title={identMeta.chainLabel ?? identMeta.label}>
                      {en ? `+${identMeta.fallbackCount}` : `+${identMeta.fallbackCount} 替补`}
                    </span>
                  ) : null}
                </div>
                <div className="moc-card-body">
                  {role && (
                    <span className="moc-role-tag" data-tone={role.tone} title={role.label}>
                      {role.label}
                    </span>
                  )}
                  <span className="moc-card-duty" title={member.role || duty}>
                    {duty}
                  </span>
                </div>
                {identMeta?.missingLabel && (
                  <span className="moc-missing-dot" data-tone={identMeta.missingTone ?? "warn"} title={identMeta.missingLabel}>
                    {identMeta.missingLabel}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderFocusBar = () => {
    if (!focusMember) {
      return (
        <div className="moc-focus-bar is-hint">
          <span>
            {chart.relations.length > 0
              ? en
                ? "Click or hover any role to inspect full duties and collaboration paths."
                : "悬停或点击任意岗位卡片，查看完整职责、关联身份与协作脉络。"
              : en
                ? "Click any role card to inspect full duties and bound identity."
                : "点击任意岗位卡片，查看完整职责与绑定身份。"}
          </span>
        </div>
      );
    }

    const isLead = focusMember.id === chart.top.leadId;
    const isStaff = chart.top.staffIds.includes(focusMember.id);
    const isPatrol = Boolean(group.patrol?.enabled && group.patrol.memberId === focusMember.id);

    return (
      <div className="moc-focus-bar">
        <div className="moc-focus-head">
          <strong>{focusMember.name}</strong>
          {isLead && <span className="moc-tier-chip is-lead">{en ? "Lead" : "统筹"}</span>}
          {isStaff && <span className="moc-tier-chip is-staff">{en ? "Advisor" : "旁挂"}</span>}
          {isPatrol && (
            <span className="moc-tier-chip is-patrol">
              {en
                ? `Patrol ${group.patrol?.intervalMinutes ?? 10}m`
                : `每 ${group.patrol?.intervalMinutes ?? 10} 分钟巡检`}
            </span>
          )}
          {focusIdentity && (
            focusIdentity.href && onIdentityClick ? (
              <button
                type="button"
                className="moc-focus-identity is-link"
                onClick={() => onIdentityClick(focusMember, focusIdentity.href!)}
              >
                {focusIdentity.label} ↗
              </button>
            ) : (
              <span className="moc-focus-identity">{focusIdentity.label}</span>
            )
          )}
          {focusIdentity?.chainLabel && (
            <span className="moc-focus-chain" title={focusIdentity.chainLabel}>
              {en ? "Chain: " : "替补链："}{focusIdentity.chainLabel}
            </span>
          )}
          {focusIdentity?.missingLabel && (
            <span className="moc-missing-inline" data-tone={focusIdentity.missingTone ?? "warn"}>
              {focusIdentity.missingLabel}
            </span>
          )}
        </div>
        {focusMember.role && <p className="moc-focus-role">{focusMember.role}</p>}
        {focusPeers.length > 0 && (
          <div className="moc-focus-peers">
            {focusPeers.map((peer) => {
              const peerMember = memberById.get(peer.peerId);
              if (!peerMember) return null;
              return (
                <button
                  key={peer.key}
                  type="button"
                  className={`moc-peer-chip is-${peer.kind}`}
                  onClick={() => {
                    setPinnedId(peer.peerId);
                    setHoverId(null);
                  }}
                >
                  <span>{peer.dir === "out" ? "→" : "←"} {peerMember.name}</span>
                  <em>{peer.label}</em>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={`moc-root ${className}`.trim()} ref={containerRef}>
      <div className="moc-toolbar">
        <div className="moc-toolbar-left">
          {chart.summary && <span className="moc-summary-pill">{chart.summary}</span>}
          <span className="moc-origin-pill">
            {en ? ORIGIN_LABELS[origin].en : ORIGIN_LABELS[origin].zh}
          </span>
          {chart.relations.length > 0 && (
            <span className="moc-rel-count">
              {en ? `${chart.relations.length} link(s)` : `${chart.relations.length} 条协作脉络`}
            </span>
          )}
        </div>
        {layout.width > 560 && (
          <Button size="small" variant="quiet" onClick={() => setExpanded(true)}>
            {en ? "Expand" : "放大查看"}
          </Button>
        )}
      </div>

      {renderCanvas(containerWidth)}
      {renderFocusBar()}

      {expanded && (
        <div
          className="moc-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={en ? "Expanded organization chart" : "项目组架构大图"}
          onClick={() => setExpanded(false)}
        >
          <div className="moc-modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="moc-modal-head">
              <div className="moc-toolbar-left">
                <strong>{group.name || (en ? "Team Architecture" : "项目组架构")}</strong>
                {chart.summary && <span className="moc-summary-pill">{chart.summary}</span>}
                <span className="moc-origin-pill">
                  {en ? ORIGIN_LABELS[origin].en : ORIGIN_LABELS[origin].zh}
                </span>
              </div>
              <Button size="small" variant="quiet" onClick={() => setExpanded(false)}>
                {en ? "Close" : "关闭"}
              </Button>
            </div>
            <div className="moc-modal-body">
              {renderCanvas(Math.min(1120, typeof window !== "undefined" ? window.innerWidth - 96 : layout.width))}
            </div>
            {renderFocusBar()}
          </div>
        </div>
      )}
    </div>
  );
}
