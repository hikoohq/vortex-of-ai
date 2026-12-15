export type MarketOrgRoleTone = "brand" | "working" | "ok" | "waiting" | "muted";
export type MarketOrgRelationKind = "flow" | "review" | "pair";
export type MarketOrgChartOrigin = "explicit" | "lanes" | "flat";

export interface MarketOrgTop {
  leadId?: string;
  staffIds: string[];
}

export interface MarketOrgRole {
  id: string;
  label: string;
  tone: MarketOrgRoleTone;
}

export interface MarketOrgSquad {
  id: string;
  name: string;
  focus?: string;
  memberIds: string[];
  standbyIds?: string[];
}

export interface MarketOrgNodeMeta {
  roleId?: string;
  duty: string;
}

export interface MarketOrgRelation {
  from: string;
  to: string;
  kind: MarketOrgRelationKind;
  label?: string;
}

export interface MarketOrgChartDocument {
  specVersion: "1";
  summary?: string;
  top: MarketOrgTop;
  roles: MarketOrgRole[];
  squads: MarketOrgSquad[];
  nodes: Record<string, MarketOrgNodeMeta>;
  relations: MarketOrgRelation[];
  source?: "auto" | "ai" | "manual";
}

export interface MarketOrgMember {
  id: string;
  name: string;
  role?: string;
  identity?: string;
  harness?: string;
  instructions?: string;
  disabled?: boolean;
}

export interface MarketOrgLane {
  id: string;
  name?: string;
  memberIds: string[];
}

export interface MarketOrgChartInput {
  name?: string;
  leadMemberId?: string;
  patrol?: { enabled?: boolean; memberId?: string; intervalMinutes?: number };
  idleWatch?: { mode?: string; lanes?: MarketOrgLane[] };
  orgChart?: unknown;
  members: readonly MarketOrgMember[];
}

export interface BuiltMarketOrgChart {
  chart: MarketOrgChartDocument;
  origin: MarketOrgChartOrigin;
  /** True when squads represent real semantic groups (explicit or lanes), false for flat single-tier fallback. */
  hasSemanticSquads: boolean;
}

const VALID_TONES = new Set<MarketOrgRoleTone>(["brand", "working", "ok", "waiting", "muted"]);
const VALID_REL_KINDS = new Set<MarketOrgRelationKind>(["flow", "review", "pair"]);
const OTHER_TONES: readonly MarketOrgRoleTone[] = ["working", "ok", "waiting", "muted"];
const PHRASE_SEP = /[\x00\r\n，、；。！？：,;!?:·]+/;
const MAX_SQUADS = 12;
const MAX_ROLES = 16;
const MAX_RELATIONS = 80;

const clip = (value: string, limit: number) => Array.from(value).slice(0, limit).join("");
const cleanLine = (value: string, limit: number) => clip(value.replace(/[\x00\r\n]+/g, " ").trim(), limit);
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isActive = (m: MarketOrgMember | undefined) => Boolean(m && m.disabled !== true);

function strLine(v: unknown, limit: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = cleanLine(v, limit);
  return s || undefined;
}

function strIdList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/**
 * Safely parse an optional explicit orgChart embedded in a template group.json.
 * Returns undefined if absent or structurally invalid.
 */
export function parseExplicitMarketOrgChart(raw: unknown): MarketOrgChartDocument | undefined {
  if (!isRecord(raw) || !isRecord(raw.top) || !Array.isArray(raw.squads) || !isRecord(raw.nodes)) return undefined;
  const top: MarketOrgTop = {
    ...(strLine(raw.top.leadId, 64) ? { leadId: strLine(raw.top.leadId, 64) } : {}),
    staffIds: strIdList(raw.top.staffIds),
  };

  const roles: MarketOrgRole[] = [];
  const seenRoleIds = new Set<string>();
  if (Array.isArray(raw.roles)) {
    for (const item of raw.roles) {
      if (roles.length >= MAX_ROLES || !isRecord(item)) continue;
      const id = strLine(item.id, 32);
      const label = strLine(item.label, 12);
      const tone = typeof item.tone === "string" && VALID_TONES.has(item.tone as MarketOrgRoleTone)
        ? (item.tone as MarketOrgRoleTone)
        : "working";
      if (!id || !label || seenRoleIds.has(id)) continue;
      seenRoleIds.add(id);
      roles.push({ id, label, tone });
    }
  }

  const squads: MarketOrgSquad[] = [];
  const seenSquadIds = new Set<string>();
  for (const item of raw.squads) {
    if (squads.length >= MAX_SQUADS || !isRecord(item)) continue;
    const id = strLine(item.id, 32);
    const name = strLine(item.name, 16);
    if (!id || !name || seenSquadIds.has(id)) continue;
    seenSquadIds.add(id);
    const focus = strLine(item.focus, 28);
    const memberIds = strIdList(item.memberIds);
    const standbyIds = strIdList(item.standbyIds);
    squads.push({
      id,
      name,
      ...(focus ? { focus } : {}),
      memberIds,
      ...(standbyIds.length ? { standbyIds } : {}),
    });
  }

  const nodes: Record<string, MarketOrgNodeMeta> = {};
  for (const [memberId, entry] of Object.entries(raw.nodes)) {
    if (!memberId.trim() || !isRecord(entry)) continue;
    const duty = strLine(entry.duty, 48);
    const roleId = strLine(entry.roleId, 32);
    if (!duty) continue;
    nodes[memberId] = {
      duty,
      ...(roleId && seenRoleIds.has(roleId) ? { roleId } : {}),
    };
  }

  const relations: MarketOrgRelation[] = [];
  if (Array.isArray(raw.relations)) {
    for (const item of raw.relations) {
      if (relations.length >= MAX_RELATIONS || !isRecord(item)) continue;
      const from = strLine(item.from, 64);
      const to = strLine(item.to, 64);
      const kind = typeof item.kind === "string" && VALID_REL_KINDS.has(item.kind as MarketOrgRelationKind)
        ? (item.kind as MarketOrgRelationKind)
        : undefined;
      if (!from || !to || !kind || from === to) continue;
      const label = strLine(item.label, 10);
      relations.push({ from, to, kind, ...(label ? { label } : {}) });
    }
  }

  const source = raw.source === "ai" || raw.source === "manual" || raw.source === "auto" ? raw.source : "manual";
  const summary = strLine(raw.summary, 48);

  return {
    specVersion: "1",
    ...(summary ? { summary } : {}),
    top,
    roles,
    squads,
    nodes,
    relations,
    source,
  };
}

const EXPLICIT_LABEL_SEP = /[：:·—]/;

/**
 * Market-safe role & duty extraction:
 * Only extracts a short role tag when the role text genuinely uses an explicit label delimiter
 * (e.g. "交付：优先级与资源" or "单轮独立 CR · 专抓遗漏问题") with a concise prefix (2-8 chars),
 * or a very short <= 4 char prefix before a comma. Never splits normal prose sentences or truncates
 * a full sentence into an awkward tag.
 */
function extractMarketRoleAndDuty(member: MarketOrgMember): { tag?: string; duty: string } {
  const roleText = cleanLine(member.role ?? "", 160);
  const firstInstr = member.instructions
    ? cleanLine(member.instructions.split(/[\r\n。！？!?]+/)[0] ?? "", 48)
    : "";
  if (!roleText) {
    return { duty: firstInstr || cleanLine(member.name, 40) || member.id };
  }
  const explicitMatch = EXPLICIT_LABEL_SEP.exec(roleText);
  if (explicitMatch && explicitMatch.index > 0) {
    const head = roleText.slice(0, explicitMatch.index).trim();
    const rest = cleanLine(roleText.slice(explicitMatch.index + 1).trim(), 48);
    const headLen = Array.from(head).length;
    if (headLen >= 2 && headLen <= 8 && rest && rest !== head) {
      return { tag: head, duty: rest };
    }
  }
  const parts = roleText.split(PHRASE_SEP).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const headLen = Array.from(parts[0]).length;
    const rest = cleanLine(parts.slice(1).join("，"), 48);
    if (headLen >= 2 && headLen <= 4 && rest && rest !== parts[0]) {
      return { tag: parts[0], duty: rest };
    }
  }
  return { duty: cleanLine(roleText, 48) };
}

function buildSummary(top: MarketOrgTop, members: readonly MarketOrgMember[], en = false): string {
  const standbyCount = members.filter((m) => m.disabled === true).length;
  const leadCount = top.leadId ? 1 : 0;
  const staffCount = top.staffIds.length;
  const squadCount = Math.max(0, members.length - standbyCount - leadCount - staffCount);
  if (en) {
    return [
      leadCount && "1 Lead",
      staffCount && `${staffCount} Advisor${staffCount > 1 ? "s" : ""}`,
      squadCount && `${squadCount} Member${squadCount > 1 ? "s" : ""}`,
      standbyCount && `${standbyCount} Standby`,
    ]
      .filter(Boolean)
      .join(" + ") || "No members";
  }
  return [
    leadCount && "1 统筹",
    staffCount && `${staffCount} 旁挂`,
    squadCount && `${squadCount} 成员`,
    standbyCount && `${standbyCount} 待命`,
  ]
    .filter(Boolean)
    .join(" + ") || "暂无成员";
}

function reconcileExplicitChart(
  doc: MarketOrgChartDocument,
  input: MarketOrgChartInput,
  en: boolean,
): MarketOrgChartDocument {
  const byId = new Map(input.members.map((m) => [m.id, m]));
  const assigned = new Set<string>();
  const top: MarketOrgTop = { staffIds: [] };

  const claim = (id: string) => {
    if (!byId.has(id) || assigned.has(id)) return false;
    assigned.add(id);
    return true;
  };

  if (doc.top.leadId && claim(doc.top.leadId) && isActive(byId.get(doc.top.leadId))) {
    top.leadId = doc.top.leadId;
  }
  for (const id of doc.top.staffIds) {
    if (claim(id) && isActive(byId.get(id))) top.staffIds.push(id);
  }

  const squads: MarketOrgSquad[] = [];
  for (const sq of doc.squads) {
    const memberIds: string[] = [];
    const standbyIds: string[] = [];
    for (const id of sq.memberIds) {
      if (!claim(id)) continue;
      if (isActive(byId.get(id))) memberIds.push(id);
      else standbyIds.push(id);
    }
    for (const id of sq.standbyIds ?? []) {
      if (!claim(id)) continue;
      if (!isActive(byId.get(id))) standbyIds.push(id);
      else memberIds.push(id);
    }
    if (memberIds.length || standbyIds.length) {
      squads.push({
        id: sq.id,
        name: sq.name,
        ...(sq.focus ? { focus: sq.focus } : {}),
        memberIds,
        ...(standbyIds.length ? { standbyIds } : {}),
      });
    }
  }

  // Place any members absent from the explicit chart so nobody disappears silently.
  const leftoverActive: string[] = [];
  const leftoverStandby: string[] = [];
  for (const m of input.members) {
    if (assigned.has(m.id)) continue;
    if (m.id === input.leadMemberId && !top.leadId && isActive(m)) {
      top.leadId = m.id;
    } else if (isActive(m)) {
      leftoverActive.push(m.id);
    } else {
      leftoverStandby.push(m.id);
    }
  }
  if (leftoverActive.length || leftoverStandby.length) {
    if (squads.length > 0) {
      squads[0].memberIds.push(...leftoverActive);
      if (leftoverStandby.length) {
        squads[0].standbyIds = [...(squads[0].standbyIds ?? []), ...leftoverStandby];
      }
    } else {
      squads.push({
        id: "squad-1",
        name: cleanLine(input.name ?? "", 16) || (en ? "Team" : "团队成员"),
        memberIds: leftoverActive,
        ...(leftoverStandby.length ? { standbyIds: leftoverStandby } : {}),
      });
    }
  }

  const roleIds = new Set(doc.roles.map((r) => r.id));
  const nodes: Record<string, MarketOrgNodeMeta> = {};
  for (const m of input.members) {
    const existing = doc.nodes[m.id];
    if (existing) {
      nodes[m.id] = {
        duty: existing.duty,
        ...(existing.roleId && roleIds.has(existing.roleId) ? { roleId: existing.roleId } : {}),
      };
    } else {
      const { duty } = extractMarketRoleAndDuty(m);
      nodes[m.id] = { duty };
    }
  }

  const seenRel = new Set<string>();
  const relations = doc.relations.filter((rel) => {
    const key = `${rel.from}/${rel.to}/${rel.kind}`;
    if (rel.from === rel.to || seenRel.has(key) || !isActive(byId.get(rel.from)) || !isActive(byId.get(rel.to))) {
      return false;
    }
    seenRel.add(key);
    return true;
  });

  return {
    specVersion: "1",
    summary: doc.summary || buildSummary(top, input.members, en),
    top,
    roles: doc.roles,
    squads,
    nodes,
    relations,
    source: doc.source ?? "manual",
  };
}

/**
 * Build a Market-optimized org chart with 3-tier fallback:
 * 1. Explicit `orgChart` embedded in `group.json` (highest fidelity: semantic squads + cross-seat relations).
 * 2. Explicit `idleWatch.lanes` (semantic delivery lanes + side-mounted staff with review link to lead).
 * 3. Clean flat hierarchy under lead (NEVER splits members into fake "xxx 1 / xxx 2" squads by array order,
 *    and NEVER truncates full role sentences into ugly duplicate tags).
 */
export function buildMarketOrgChart(input: MarketOrgChartInput, en = false): BuiltMarketOrgChart {
  const byId = new Map(input.members.map((m) => [m.id, m]));
  const explicit = parseExplicitMarketOrgChart(input.orgChart);
  if (explicit && input.members.some((m) => Object.hasOwn(explicit.nodes, m.id) || explicit.top.leadId === m.id)) {
    const chart = reconcileExplicitChart(explicit, input, en);
    return {
      chart,
      origin: "explicit",
      hasSemanticSquads: chart.squads.length > 1 || Boolean(chart.squads[0]?.focus),
    };
  }

  // Extract market-safe roles & duties (no awkward 12-char sentence truncation).
  const extracted = input.members.map((m) => ({ id: m.id, ...extractMarketRoleAndDuty(m) }));
  const leadId = input.leadMemberId && isActive(byId.get(input.leadMemberId)) ? input.leadMemberId : undefined;
  const leadTag = extracted.find((row) => row.id === leadId)?.tag;
  const uniqueTags = [
    ...new Set([
      ...(leadTag ? [leadTag] : []),
      ...extracted.map((row) => row.tag).filter((tag): tag is string => Boolean(tag)),
    ]),
  ].slice(0, MAX_ROLES);

  const roles: MarketOrgRole[] = uniqueTags.map((label, idx) => ({
    id: `role-${idx + 1}`,
    label,
    tone: label === leadTag ? "brand" : OTHER_TONES[(idx - Number(Boolean(leadTag))) % OTHER_TONES.length],
  }));
  const roleByLabel = new Map(roles.map((r) => [r.label, r.id]));
  const nodes: Record<string, MarketOrgNodeMeta> = Object.fromEntries(
    extracted.map(({ id, tag, duty }) => {
      const roleId = tag ? roleByLabel.get(tag) : undefined;
      return [id, { duty, ...(roleId ? { roleId } : {}) }];
    }),
  );

  const top: MarketOrgTop = { ...(leadId ? { leadId } : {}), staffIds: [] };
  const remaining = new Set(input.members.map((m) => m.id).filter((id) => id !== leadId));
  const rawLanes = input.idleWatch?.mode === "lanes" && Array.isArray(input.idleWatch.lanes)
    ? input.idleWatch.lanes
    : [];

  const squads: MarketOrgSquad[] = [];
  const usedSquadIds = new Set<string>();
  const makeSquadId = (preferred?: string) => {
    const clean = preferred ? cleanLine(preferred, 32) : "";
    if (clean && !usedSquadIds.has(clean)) {
      usedSquadIds.add(clean);
      return clean;
    }
    let idx = usedSquadIds.size + 1;
    while (usedSquadIds.has(`squad-${idx}`)) idx++;
    const next = `squad-${idx}`;
    usedSquadIds.add(next);
    return next;
  };

  for (const lane of rawLanes) {
    const ids = (lane.memberIds ?? []).filter((id) => remaining.delete(id));
    if (!ids.length) continue;
    const activeIds = ids.filter((id) => isActive(byId.get(id)));
    const standbyIds = ids.filter((id) => !isActive(byId.get(id)));
    squads.push({
      id: makeSquadId(lane.id),
      name: cleanLine(lane.name || lane.id, 16) || (en ? "Delivery lane" : "交付线"),
      memberIds: activeIds,
      ...(standbyIds.length ? { standbyIds } : {}),
    });
  }

  const hasLanes = squads.length > 0;
  const unplaced = [...remaining];
  const unplacedActive = unplaced.filter((id) => isActive(byId.get(id)));
  const unplacedStandby = unplaced.filter((id) => !isActive(byId.get(id)));

  if (hasLanes) {
    // Members outside named lanes: < 3 active mount beside Lead as advisory/review staff.
    if (unplacedActive.length > 0 && unplacedActive.length < 3) {
      top.staffIds.push(...unplacedActive);
    } else if (unplacedActive.length >= 3) {
      squads.push({
        id: makeSquadId("shared"),
        name: en ? "Core members" : "其他协同成员",
        memberIds: unplacedActive,
      });
    }
    if (unplacedStandby.length) {
      squads[0].standbyIds = [...(squads[0].standbyIds ?? []), ...unplacedStandby];
    }
  } else if (unplacedActive.length || unplacedStandby.length) {
    // Tier 3 (Market-safe flat tier): keep all non-lead members in a single clean flat tier —
    // never invent artificial "Role 1 / Role 2" split squads by array order.
    squads.push({
      id: makeSquadId("team"),
      name: cleanLine(input.name ?? "", 16) || (en ? "Team members" : "协同成员"),
      memberIds: unplacedActive,
      ...(unplacedStandby.length ? { standbyIds: unplacedStandby } : {}),
    });
  }

  const relations: MarketOrgRelation[] = top.leadId
    ? top.staffIds.map((from) => ({
        from,
        to: top.leadId!,
        kind: "review" as const,
        label: en ? "Review" : "把关",
      }))
    : [];

  return {
    chart: {
      specVersion: "1",
      summary: buildSummary(top, input.members, en),
      top,
      roles,
      squads,
      nodes,
      relations,
      source: "auto",
    },
    origin: hasLanes ? "lanes" : "flat",
    hasSemanticSquads: hasLanes,
  };
}

// ---------------------------------------------------------------------------
// Pure orthogonal tree layout & zero-overlap spotlight relation router
// ---------------------------------------------------------------------------

export interface MarketOrgRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MarketOrgLayoutNode {
  memberId: string;
  tier: "lead" | "staff" | "squad" | "standby";
  squadIndex: number;
  rect: MarketOrgRect;
}

export interface MarketOrgLayoutSquadBox {
  squadId: string;
  index: number;
  name: string;
  focus?: string;
  boxed: boolean;
  rect: MarketOrgRect;
  activeCount: number;
  standbyCount: number;
}

export interface MarketOrgSegment {
  id: string;
  d: string;
  dashed?: boolean;
}

export interface MarketOrgSpotlightEdge {
  id: string;
  relation: MarketOrgRelation;
  kind: MarketOrgRelationKind;
  d: string;
  label?: string;
  labelX: number;
  labelY: number;
  labelW: number;
}

export interface MarketOrgLayout {
  width: number;
  height: number;
  busY: number;
  bottomCorridorY: number;
  nodes: MarketOrgLayoutNode[];
  nodeMap: ReadonlyMap<string, MarketOrgLayoutNode>;
  squads: MarketOrgLayoutSquadBox[];
  baseSegments: MarketOrgSegment[];
}

const CARD_W = 228;
const CARD_H = 74;
const TOP_CARD_W = 248;
const TOP_CARD_H = 78;
const STANDBY_H = 42;
const CARD_GAP_Y = 12;
const FLAT_GAP_X = 20;
const SQUAD_PAD_X = 14;
const SQUAD_HEAD_H = 40;
const SQUAD_PAD_BOTTOM = 14;
const STANDBY_GAP_TOP = 14;
const SQUAD_GAP_X = 44;
const STAFF_GAP_X = 64;
const STAFF_GAP_Y = 12;
const BUS_GAP_TOP = 30;
const BUS_GAP_BOTTOM = 32;
const CANVAS_PAD_X = 48;
const CANVAS_PAD_TOP = 24;
const CANVAS_PAD_BOTTOM = 44;

export function computeMarketOrgLayout(
  chart: MarketOrgChartDocument,
  options?: { boxSingleSquad?: boolean; maxFlatCols?: number },
): MarketOrgLayout {
  const nodes: MarketOrgLayoutNode[] = [];
  const squads: MarketOrgLayoutSquadBox[] = [];
  const baseSegments: MarketOrgSegment[] = [];

  const hasLead = Boolean(chart.top.leadId);
  const staffIds = chart.top.staffIds;
  const hasTop = hasLead || staffIds.length > 0;
  const maxCols = options?.maxFlatCols ?? 4;

  const isSingleSquad = chart.squads.length === 1;
  const boxSingle = isSingleSquad && Boolean(options?.boxSingleSquad);
  const flatCols = isSingleSquad
    ? Math.max(1, Math.min(maxCols, chart.squads[0].memberIds.length || chart.squads[0].standbyIds?.length || 1))
    : 1;
  const flatRowGapY = isSingleSquad && chart.squads[0].memberIds.length > flatCols ? 22 : CARD_GAP_Y;

  const squadWidths: number[] = [];
  const squadHeights: number[] = [];

  if (isSingleSquad) {
    const sq = chart.squads[0];
    const activeRows = Math.ceil(sq.memberIds.length / flatCols);
    const standbyCount = sq.standbyIds?.length ?? 0;
    const standbyRows = standbyCount ? Math.ceil(standbyCount / flatCols) : 0;
    const innerW = flatCols * CARD_W + (flatCols - 1) * FLAT_GAP_X;
    let innerH = activeRows > 0 ? activeRows * CARD_H + (activeRows - 1) * flatRowGapY : 0;
    if (standbyRows > 0) {
      innerH += (innerH > 0 ? STANDBY_GAP_TOP + 10 : 0) + standbyRows * STANDBY_H + (standbyRows - 1) * 8;
    }
    const padX = boxSingle ? SQUAD_PAD_X * 2 : 0;
    const padTop = boxSingle ? SQUAD_HEAD_H : 0;
    const padBot = boxSingle ? SQUAD_PAD_BOTTOM : 0;
    squadWidths.push(innerW + padX);
    squadHeights.push(Math.max(CARD_H + padTop + padBot, innerH + padTop + padBot));
  } else {
    for (const sq of chart.squads) {
      const activeCount = sq.memberIds.length;
      const standbyCount = sq.standbyIds?.length ?? 0;
      const w = CARD_W + SQUAD_PAD_X * 2;
      let h = SQUAD_HEAD_H + SQUAD_PAD_BOTTOM;
      if (activeCount > 0) {
        h += activeCount * CARD_H + (activeCount - 1) * CARD_GAP_Y;
      }
      if (standbyCount > 0) {
        h += (activeCount > 0 ? STANDBY_GAP_TOP + 10 : 4) + standbyCount * STANDBY_H + (standbyCount - 1) * 8;
      }
      squadWidths.push(w);
      squadHeights.push(Math.max(SQUAD_HEAD_H + CARD_H + SQUAD_PAD_BOTTOM, h));
    }
  }

  const totalSquadsW = squadWidths.length
    ? squadWidths.reduce((sum, w) => sum + w, 0) + (squadWidths.length - 1) * SQUAD_GAP_X
    : 0;

  const staffCols = staffIds.length >= 4 ? 2 : staffIds.length > 0 ? 1 : 0;
  const staffRows = staffCols > 0 ? Math.ceil(staffIds.length / staffCols) : 0;
  const staffBlockW = staffCols > 0 ? staffCols * CARD_W + (staffCols - 1) * 14 : 0;
  const staffBlockH = staffRows > 0 ? staffRows * CARD_H + (staffRows - 1) * STAFF_GAP_Y : 0;

  const topSymWidth = hasLead
    ? staffCols > 0
      ? TOP_CARD_W + 2 * (STAFF_GAP_X + staffBlockW)
      : TOP_CARD_W
    : staffIds.length > 0
      ? staffIds.length * CARD_W + (staffIds.length - 1) * FLAT_GAP_X
      : 0;

  const contentW = Math.max(totalSquadsW, topSymWidth, TOP_CARD_W);
  const canvasW = contentW + CANVAS_PAD_X * 2;
  const centerX = Math.round(canvasW / 2);

  let topBottomY = CANVAS_PAD_TOP;
  let leadRect: MarketOrgRect | null = null;
  const topStaffCentersX: number[] = [];

  if (hasLead && chart.top.leadId) {
    const leadX = Math.round(centerX - TOP_CARD_W / 2);
    const leadY = CANVAS_PAD_TOP + Math.max(0, Math.round((staffBlockH - TOP_CARD_H) / 2));
    leadRect = { x: leadX, y: leadY, w: TOP_CARD_W, h: TOP_CARD_H };
    nodes.push({ memberId: chart.top.leadId, tier: "lead", squadIndex: -1, rect: leadRect });
    topBottomY = Math.max(topBottomY, leadRect.y + leadRect.h);

    if (staffIds.length > 0) {
      const staffStartX = leadRect.x + leadRect.w + STAFF_GAP_X;
      const staffStartY = CANVAS_PAD_TOP + Math.max(0, Math.round((TOP_CARD_H - staffBlockH) / 2));
      const leadMidY = Math.round(leadRect.y + leadRect.h / 2);
      const branchX = Math.round(leadRect.x + leadRect.w + STAFF_GAP_X / 2);
      const staffCentersY: number[] = [];

      staffIds.forEach((sid, idx) => {
        const col = Math.floor(idx / staffRows);
        const row = idx % staffRows;
        const x = staffStartX + col * (CARD_W + 14);
        const y = staffStartY + row * (CARD_H + STAFF_GAP_Y);
        nodes.push({ memberId: sid, tier: "staff", squadIndex: -1, rect: { x, y, w: CARD_W, h: CARD_H } });
        topBottomY = Math.max(topBottomY, y + CARD_H);
        const cy = Math.round(y + CARD_H / 2);
        if (col === 0) staffCentersY.push(cy);
        else baseSegments.push({ id: `staff-col-${idx}`, d: `M ${x - 14} ${cy} L ${x} ${cy}`, dashed: true });
      });

      if (staffIds.length === 1) {
        baseSegments.push({
          id: "staff-arm-0",
          d: `M ${leadRect.x + leadRect.w} ${leadMidY} L ${staffStartX} ${staffCentersY[0]}`,
          dashed: true,
        });
      } else {
        const minY = Math.min(leadMidY, ...staffCentersY);
        const maxY = Math.max(leadMidY, ...staffCentersY);
        baseSegments.push({
          id: "staff-trunk",
          d: `M ${leadRect.x + leadRect.w} ${leadMidY} L ${branchX} ${leadMidY} M ${branchX} ${minY} L ${branchX} ${maxY}`,
          dashed: true,
        });
        staffCentersY.forEach((cy, idx) => {
          baseSegments.push({
            id: `staff-branch-${idx}`,
            d: `M ${branchX} ${cy} L ${staffStartX} ${cy}`,
            dashed: true,
          });
        });
      }
    }
  } else if (staffIds.length > 0) {
    const startX = Math.round(centerX - (staffIds.length * CARD_W + (staffIds.length - 1) * FLAT_GAP_X) / 2);
    staffIds.forEach((sid, idx) => {
      const rect: MarketOrgRect = { x: startX + idx * (CARD_W + FLAT_GAP_X), y: CANVAS_PAD_TOP, w: CARD_W, h: CARD_H };
      nodes.push({ memberId: sid, tier: "staff", squadIndex: -1, rect });
      topBottomY = Math.max(topBottomY, rect.y + rect.h);
      topStaffCentersX.push(Math.round(rect.x + CARD_W / 2));
    });
  }

  const busY = hasTop ? topBottomY + BUS_GAP_TOP : CANVAS_PAD_TOP;
  const squadTopY = hasTop ? busY + BUS_GAP_BOTTOM : CANVAS_PAD_TOP;
  let maxBottomY = topBottomY;

  if (chart.squads.length > 0) {
    const rowStartX = Math.round(centerX - totalSquadsW / 2);
    const dropTargetsX: number[] = [];
    const extraFlatRows: Array<{ rowTop: number; centersX: number[] }> = [];

    if (isSingleSquad) {
      const sq = chart.squads[0];
      const boxRect: MarketOrgRect = { x: rowStartX, y: squadTopY, w: squadWidths[0], h: squadHeights[0] };
      const cardsStartY = boxSingle ? squadTopY + SQUAD_HEAD_H : squadTopY;
      const activeRows = Math.ceil(sq.memberIds.length / flatCols);
      if (boxSingle) {
        dropTargetsX.push(Math.round(boxRect.x + boxRect.w / 2));
      }
      sq.memberIds.forEach((mid, idx) => {
        const col = idx % flatCols;
        const row = Math.floor(idx / flatCols);
        const rowItems = Math.min(flatCols, sq.memberIds.length - row * flatCols);
        const rowW = rowItems * CARD_W + (rowItems - 1) * FLAT_GAP_X;
        const x = Math.round(centerX - rowW / 2) + col * (CARD_W + FLAT_GAP_X);
        const y = cardsStartY + row * (CARD_H + flatRowGapY);
        nodes.push({ memberId: mid, tier: "squad", squadIndex: 0, rect: { x, y, w: CARD_W, h: CARD_H } });
        if (!boxSingle) {
          const cx = Math.round(x + CARD_W / 2);
          if (row === 0) dropTargetsX.push(cx);
          else {
            let entry = extraFlatRows[row - 1];
            if (!entry) {
              entry = { rowTop: y, centersX: [] };
              extraFlatRows[row - 1] = entry;
            }
            entry.centersX.push(cx);
          }
        }
        maxBottomY = Math.max(maxBottomY, y + CARD_H);
      });

      const standbyIds = sq.standbyIds ?? [];
      if (standbyIds.length > 0) {
        const activeBottom = activeRows > 0 ? cardsStartY + activeRows * CARD_H + (activeRows - 1) * flatRowGapY : cardsStartY;
        const standbyTop = activeRows > 0 ? activeBottom + STANDBY_GAP_TOP + 10 : cardsStartY;
        standbyIds.forEach((mid, idx) => {
          const col = idx % flatCols;
          const row = Math.floor(idx / flatCols);
          const rowItems = Math.min(flatCols, standbyIds.length - row * flatCols);
          const rowW = rowItems * CARD_W + (rowItems - 1) * FLAT_GAP_X;
          const x = Math.round(centerX - rowW / 2) + col * (CARD_W + FLAT_GAP_X);
          const y = standbyTop + row * (STANDBY_H + 8);
          nodes.push({ memberId: mid, tier: "standby", squadIndex: 0, rect: { x, y, w: CARD_W, h: STANDBY_H } });
          maxBottomY = Math.max(maxBottomY, y + STANDBY_H);
        });
      }
      if (boxSingle) maxBottomY = Math.max(maxBottomY, boxRect.y + boxRect.h);
      squads.push({
        squadId: sq.id,
        index: 0,
        name: sq.name,
        focus: sq.focus,
        boxed: boxSingle,
        rect: boxRect,
        activeCount: sq.memberIds.length,
        standbyCount: standbyIds.length,
      });
    } else {
      let cursorX = rowStartX;
      chart.squads.forEach((sq, sqIdx) => {
        const w = squadWidths[sqIdx];
        const h = squadHeights[sqIdx];
        const boxRect: MarketOrgRect = { x: cursorX, y: squadTopY, w, h };
        dropTargetsX.push(Math.round(cursorX + w / 2));
        const cardY = squadTopY + SQUAD_HEAD_H;
        sq.memberIds.forEach((mid, idx) => {
          const y = cardY + idx * (CARD_H + CARD_GAP_Y);
          nodes.push({
            memberId: mid,
            tier: "squad",
            squadIndex: sqIdx,
            rect: { x: cursorX + SQUAD_PAD_X, y, w: CARD_W, h: CARD_H },
          });
        });
        const activeBottom = sq.memberIds.length
          ? cardY + sq.memberIds.length * CARD_H + (sq.memberIds.length - 1) * CARD_GAP_Y
          : cardY;
        const standbyIds = sq.standbyIds ?? [];
        if (standbyIds.length > 0) {
          const sTop = sq.memberIds.length ? activeBottom + STANDBY_GAP_TOP + 10 : activeBottom + 4;
          standbyIds.forEach((mid, idx) => {
            const y = sTop + idx * (STANDBY_H + 8);
            nodes.push({
              memberId: mid,
              tier: "standby",
              squadIndex: sqIdx,
              rect: { x: cursorX + SQUAD_PAD_X, y, w: CARD_W, h: STANDBY_H },
            });
          });
        }
        squads.push({
          squadId: sq.id,
          index: sqIdx,
          name: sq.name,
          focus: sq.focus,
          boxed: true,
          rect: boxRect,
          activeCount: sq.memberIds.length,
          standbyCount: standbyIds.length,
        });
        maxBottomY = Math.max(maxBottomY, squadTopY + h);
        cursorX += w + SQUAD_GAP_X;
      });
    }

    if (hasTop && dropTargetsX.length > 0) {
      const trunkX = leadRect ? Math.round(leadRect.x + leadRect.w / 2) : centerX;
      if (!leadRect && topStaffCentersX.length >= 2) {
        const joinY = topBottomY + Math.round(BUS_GAP_TOP / 2);
        topStaffCentersX.forEach((sx, idx) => {
          baseSegments.push({ id: `top-staff-drop-${idx}`, d: `M ${sx} ${topBottomY} L ${sx} ${joinY}` });
        });
        baseSegments.push({
          id: "top-staff-join",
          d: `M ${Math.min(...topStaffCentersX)} ${joinY} L ${Math.max(...topStaffCentersX)} ${joinY}`,
        });
        baseSegments.push({ id: "trunk-stem", d: `M ${trunkX} ${joinY} L ${trunkX} ${busY}` });
      } else {
        const trunkStartY = leadRect ? leadRect.y + leadRect.h : topBottomY;
        baseSegments.push({ id: "trunk-stem", d: `M ${trunkX} ${trunkStartY} L ${trunkX} ${busY}` });
      }

      const flatSpineX = extraFlatRows.length ? Math.max(16, rowStartX - 16) : null;
      const busPoints = flatSpineX !== null ? [trunkX, flatSpineX, ...dropTargetsX] : [trunkX, ...dropTargetsX];
      const minX = Math.min(...busPoints);
      const maxX = Math.max(...busPoints);
      if (maxX > minX) {
        baseSegments.push({ id: "trunk-bus", d: `M ${minX} ${busY} L ${maxX} ${busY}` });
      }
      dropTargetsX.forEach((tx, idx) => {
        baseSegments.push({ id: `trunk-drop-${idx}`, d: `M ${tx} ${busY} L ${tx} ${squadTopY}` });
      });
      if (flatSpineX !== null) {
        const lastSubY = extraFlatRows[extraFlatRows.length - 1].rowTop - Math.round(flatRowGapY / 2);
        baseSegments.push({ id: "flat-spine", d: `M ${flatSpineX} ${busY} L ${flatSpineX} ${lastSubY}` });
        extraFlatRows.forEach((entry, rIdx) => {
          const subY = entry.rowTop - Math.round(flatRowGapY / 2);
          const maxRowX = Math.max(...entry.centersX);
          baseSegments.push({ id: `flat-row-bus-${rIdx}`, d: `M ${flatSpineX} ${subY} L ${maxRowX} ${subY}` });
          entry.centersX.forEach((cx, cIdx) => {
            baseSegments.push({ id: `flat-row-drop-${rIdx}-${cIdx}`, d: `M ${cx} ${subY} L ${cx} ${entry.rowTop}` });
          });
        });
      }
    }
  }

  return {
    width: canvasW,
    height: maxBottomY + CANVAS_PAD_BOTTOM,
    busY,
    bottomCorridorY: maxBottomY + 18,
    nodes,
    nodeMap: new Map(nodes.map((node) => [node.memberId, node])),
    squads,
    baseSegments,
  };
}

function estimateLabelWidth(text: string): number {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) > 127 ? 11.5 : 6.8;
  return Math.max(40, Math.ceil(units + 14));
}

function rectsOverlap(a: MarketOrgRect, b: MarketOrgRect, pad = 4): boolean {
  return !(a.x + a.w + pad <= b.x || b.x + b.w + pad <= a.x || a.y + a.h + pad <= b.y || b.y + b.h + pad <= a.y);
}

export function computeMarketSpotlightPaths(
  layout: MarketOrgLayout,
  relations: readonly MarketOrgRelation[],
  focusMemberId: string | null,
): MarketOrgSpotlightEdge[] {
  const relevant = (focusMemberId
    ? relations.filter((rel) => rel.from === focusMemberId || rel.to === focusMemberId)
    : relations.slice(0, 8)
  ).filter((rel) => layout.nodeMap.has(rel.from) && layout.nodeMap.has(rel.to));
  if (relevant.length === 0) return [];

  const placedLabels: MarketOrgRect[] = [];
  const cardRects: MarketOrgRect[] = [
    ...layout.nodes.map((n) => n.rect),
    ...layout.squads.filter((s) => s.boxed).map((s) => ({ x: s.rect.x, y: s.rect.y, w: s.rect.w, h: SQUAD_HEAD_H })),
  ];
  const paths: MarketOrgSpotlightEdge[] = [];

  const gutterX = (node: MarketOrgLayoutNode, side: "left" | "right", track: number): number => {
    const sq = node.squadIndex >= 0 ? layout.squads[node.squadIndex] : undefined;
    const baseLeft = sq?.boxed ? sq.rect.x : node.rect.x;
    const baseRight = sq?.boxed ? sq.rect.x + sq.rect.w : node.rect.x + node.rect.w;
    const offset = 12 + (track % 3) * 9;
    const raw = side === "left" ? baseLeft - offset : baseRight + offset;
    return Math.max(10, Math.min(layout.width - 10, raw));
  };

  relevant.forEach((rel, idx) => {
    const src = layout.nodeMap.get(rel.from)!;
    const dst = layout.nodeMap.get(rel.to)!;
    const srcMidY = Math.round(src.rect.y + src.rect.h / 2);
    const dstMidY = Math.round(dst.rect.y + dst.rect.h / 2);
    const srcCx = Math.round(src.rect.x + src.rect.w / 2);
    const dstCx = Math.round(dst.rect.x + dst.rect.w / 2);

    let d = "";
    let candX = Math.round((srcCx + dstCx) / 2);
    let candY = layout.busY;

    if (src.squadIndex >= 0 && src.squadIndex === dst.squadIndex && src.rect.x === dst.rect.x) {
      const side: "left" | "right" = idx % 2 === 0 ? "left" : "right";
      const gx = gutterX(src, side, idx);
      const sx = side === "left" ? src.rect.x : src.rect.x + src.rect.w;
      const dx = side === "left" ? dst.rect.x : dst.rect.x + dst.rect.w;
      d = `M ${sx} ${srcMidY} L ${gx} ${srcMidY} L ${gx} ${dstMidY} L ${dx} ${dstMidY}`;
      candX = gx;
      candY = Math.round((srcMidY + dstMidY) / 2);
    } else if (src.squadIndex === -1 && dst.squadIndex === -1) {
      const topY = Math.max(8, Math.min(src.rect.y, dst.rect.y) - 12 - (idx % 2) * 12);
      d = `M ${srcCx} ${src.rect.y} L ${srcCx} ${topY} L ${dstCx} ${topY} L ${dstCx} ${dst.rect.y}`;
      candX = Math.round((srcCx + dstCx) / 2);
      candY = topY;
    } else {
      const bothSquad = src.squadIndex >= 0 && dst.squadIndex >= 0;
      const midCanvasY = Math.round((layout.busY + layout.bottomCorridorY) / 2);
      const useBottom = bothSquad && srcMidY > midCanvasY && dstMidY > midCanvasY;
      const corridorY = useBottom
        ? Math.min(layout.height - 14, layout.bottomCorridorY + (idx % 2) * 14)
        : layout.busY + ((idx % 3) - 1) * 12;

      const srcSide: "left" | "right" = dstCx >= srcCx ? "right" : "left";
      const dstSide: "left" | "right" = dstCx >= srcCx ? "left" : "right";
      const sx = src.squadIndex === -1 ? srcCx : srcSide === "left" ? src.rect.x : src.rect.x + src.rect.w;
      const sy = src.squadIndex === -1 ? src.rect.y + src.rect.h : srcMidY;
      const sGutterX = src.squadIndex === -1 ? srcCx : gutterX(src, srcSide, idx);
      const dx = dst.squadIndex === -1 ? dstCx : dstSide === "left" ? dst.rect.x : dst.rect.x + dst.rect.w;
      const dy = dst.squadIndex === -1 ? dst.rect.y + dst.rect.h : dstMidY;
      const dGutterX = dst.squadIndex === -1 ? dstCx : gutterX(dst, dstSide, idx);

      if (src.squadIndex === -1) {
        d = `M ${sx} ${sy} L ${sx} ${corridorY} L ${dGutterX} ${corridorY} L ${dGutterX} ${dy} L ${dx} ${dy}`;
        candX = Math.round((sx + dGutterX) / 2);
      } else if (dst.squadIndex === -1) {
        d = `M ${sx} ${sy} L ${sGutterX} ${sy} L ${sGutterX} ${corridorY} L ${dx} ${corridorY} L ${dx} ${dy}`;
        candX = Math.round((sGutterX + dx) / 2);
      } else {
        d = `M ${sx} ${sy} L ${sGutterX} ${sy} L ${sGutterX} ${corridorY} L ${dGutterX} ${corridorY} L ${dGutterX} ${dy} L ${dx} ${dy}`;
        candX = Math.round((sGutterX + dGutterX) / 2);
      }
      candY = corridorY;
    }

    const label = rel.label?.trim() || undefined;
    const labelW = label ? estimateLabelWidth(label) : 0;
    const labelH = 18;
    let finalX = candX;
    let finalY = candY;
    let labelPlaced = false;

    if (label) {
      const offsets: Array<[number, number]> = [
        [0, 0],
        [0, -20],
        [0, 20],
        [labelW * 0.6, 0],
        [-labelW * 0.6, 0],
        [0, -36],
        [0, 36],
      ];
      for (const [ox, oy] of offsets) {
        const tx = Math.max(labelW / 2 + 6, Math.min(layout.width - labelW / 2 - 6, Math.round(candX + ox)));
        const ty = Math.max(labelH / 2 + 4, Math.min(layout.height - labelH / 2 - 4, Math.round(candY + oy)));
        const box: MarketOrgRect = { x: tx - labelW / 2, y: ty - labelH / 2, w: labelW, h: labelH };
        if (!cardRects.some((cr) => rectsOverlap(box, cr, 3)) && !placedLabels.some((pr) => rectsOverlap(box, pr, 4))) {
          finalX = tx;
          finalY = ty;
          placedLabels.push(box);
          labelPlaced = true;
          break;
        }
      }
    }

    paths.push({
      id: `spot-${rel.from}-${rel.to}-${rel.kind}-${idx}`,
      relation: rel,
      kind: rel.kind,
      d,
      label: labelPlaced ? label : undefined,
      labelX: finalX,
      labelY: finalY,
      labelW,
    });
  });

  return paths;
}
