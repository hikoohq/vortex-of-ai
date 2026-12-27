import { invalidArgument, isVortexError, unavailable, type RpcCallContext } from "@hikoo-core/ai-law-contracts";

export const WRITTEN_PLUGIN_ID = "hikoo.as-ai-has-written" as const;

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
  available: boolean;
  items: IdentityReferenceItem[];
}

export interface IdentityReferencesTarget {
  identityId?: string;
  harnessId?: string;
}

export interface IdentityReferencesThrone {
  getPluginManifest?(pluginId: string): unknown;
  call(
    pluginId: string,
    method: string,
    params?: Record<string, unknown>,
    context?: RpcCallContext,
  ): Promise<unknown>;
}

interface RawMemberBinding {
  identity?: unknown;
  harness?: unknown;
  fallbackIdentities?: unknown;
  fallbackOrigin?: { identity?: unknown; harness?: unknown } | null;
}

interface RawTemplateRow {
  id?: unknown;
  name?: unknown;
  members?: unknown;
}

interface RawSecretaryRow {
  id?: unknown;
  name?: unknown;
  identity?: unknown;
  harness?: unknown;
  fallbackIdentities?: unknown;
  fallbackOrigin?: { identity?: unknown; harness?: unknown } | null;
}

interface RawGroupRow {
  workspaceId?: unknown;
  name?: unknown;
  workspaceArchived?: unknown;
}

interface RawWorkspaceRow {
  id?: unknown;
  archived?: unknown;
}

interface RawGroupDetail {
  group?: {
    name?: unknown;
    members?: unknown;
  } | null;
}

const HOST_CALLER: RpcCallContext = { callerId: "host", callerKind: "host" };
const KIND_ORDER: Readonly<Record<IdentityReferenceKind, number>> = {
  template: 0,
  secretary: 1,
  group: 2,
};
const GROUP_DETAIL_CONCURRENCY = 8;

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const clean = nonEmptyString(item);
    if (clean) out.push(clean);
  }
  return out;
}

function combineMatch(primary: boolean, fallback: boolean): IdentityReferenceMatch | null {
  if (primary && fallback) return "both";
  if (primary) return "primary";
  if (fallback) return "fallback";
  return null;
}

function matchBinding(binding: RawMemberBinding, target: IdentityReferencesTarget): { primary: boolean; fallback: boolean } {
  const identity = nonEmptyString(binding.identity);
  const harness = nonEmptyString(binding.harness);
  const originIdentity = nonEmptyString(binding.fallbackOrigin?.identity);
  const originHarness = nonEmptyString(binding.fallbackOrigin?.harness);
  const fallbacks = stringList(binding.fallbackIdentities);

  if (target.identityId) {
    const primary = identity === target.identityId || originIdentity === target.identityId;
    const fallback = fallbacks.includes(target.identityId);
    return { primary, fallback };
  }
  if (target.harnessId) {
    const primary =
      (!identity && harness === target.harnessId) ||
      (!originIdentity && originHarness === target.harnessId);
    return { primary, fallback: false };
  }
  return { primary: false, fallback: false };
}

const MATCH_ORDER: Readonly<Record<IdentityReferenceMatch, number>> = {
  both: 0,
  primary: 1,
  fallback: 2,
};

function sortReferenceItems(items: IdentityReferenceItem[]): IdentityReferenceItem[] {
  return items.sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    const archivedDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
    if (archivedDiff !== 0) return archivedDiff;
    const matchDiff = MATCH_ORDER[a.match] - MATCH_ORDER[b.match];
    if (matchDiff !== 0) return matchDiff;
    return a.name.localeCompare(b.name, "zh-Hans-CN", { sensitivity: "base" });
  });
}

export function projectIdentityReferences(input: {
  target: IdentityReferencesTarget;
  templates: readonly RawTemplateRow[];
  secretaries: readonly RawSecretaryRow[];
  groups: ReadonlyArray<{
    workspaceId: string;
    name: string;
    archived?: boolean;
    members: readonly RawMemberBinding[];
  }>;
}): IdentityReferenceItem[] {
  const { target, templates, secretaries, groups } = input;
  if (!target.identityId && !target.harnessId) return [];

  const items: IdentityReferenceItem[] = [];

  for (const tpl of templates) {
    const targetId = nonEmptyString(tpl.id);
    if (!targetId) continue;
    const members = Array.isArray(tpl.members) ? (tpl.members as RawMemberBinding[]) : [];
    let hasPrimary = false;
    let hasFallback = false;
    for (const member of members) {
      if (!member || typeof member !== "object") continue;
      const hit = matchBinding(member, target);
      if (hit.primary) hasPrimary = true;
      if (hit.fallback) hasFallback = true;
    }
    const match = combineMatch(hasPrimary, hasFallback);
    if (!match) continue;
    items.push({
      kind: "template",
      targetId,
      name: nonEmptyString(tpl.name) || targetId,
      match,
    });
  }

  for (const sec of secretaries) {
    const targetId = nonEmptyString(sec.id);
    if (!targetId) continue;
    const hit = matchBinding(sec, target);
    const match = combineMatch(hit.primary, hit.fallback);
    if (!match) continue;
    items.push({
      kind: "secretary",
      targetId,
      name: nonEmptyString(sec.name) || targetId,
      match,
    });
  }

  for (const group of groups) {
    const targetId = nonEmptyString(group.workspaceId);
    if (!targetId) continue;
    let hasPrimary = false;
    let hasFallback = false;
    for (const member of group.members) {
      if (!member || typeof member !== "object") continue;
      const hit = matchBinding(member, target);
      if (hit.primary) hasPrimary = true;
      if (hit.fallback) hasFallback = true;
    }
    const match = combineMatch(hasPrimary, hasFallback);
    if (!match) continue;
    items.push({
      kind: "group",
      targetId,
      name: nonEmptyString(group.name) || targetId,
      match,
      ...(group.archived ? { archived: true } : {}),
    });
  }

  return sortReferenceItems(items);
}

export async function loadIdentityReferences(
  throne: IdentityReferencesThrone | undefined,
  rawTarget: IdentityReferencesTarget,
): Promise<IdentityReferencesResult> {
  const identityId = nonEmptyString(rawTarget.identityId) || undefined;
  const harnessId = !identityId ? (nonEmptyString(rawTarget.harnessId) || undefined) : undefined;
  if (!identityId && !harnessId) throw invalidArgument("Expected an identityId or harnessId.");
  if (!throne) throw unavailable("The plugin runtime is unavailable.");
  try {
    return await queryIdentityReferences(throne, { identityId, harnessId });
  } catch (error) {
    // NOT_FOUND can also mean that an individual workspace disappeared during the query.
    if (error instanceof Error && error.message === "PLUGIN_NOT_FOUND") return { available: false, items: [] };
    if (isVortexError(error) && error.code === "NOT_FOUND" && throne.getPluginManifest &&
        !await throne.getPluginManifest(WRITTEN_PLUGIN_ID)) return { available: false, items: [] };
    throw error;
  }
}

async function queryIdentityReferences(throne: IdentityReferencesThrone, target: IdentityReferencesTarget): Promise<IdentityReferencesResult> {
  const [templatesRes, groupsRes] = await Promise.all([
    throne.call(WRITTEN_PLUGIN_ID, "templates.list", {}, HOST_CALLER),
    throne.call(WRITTEN_PLUGIN_ID, "groups.list", {}, HOST_CALLER),
  ]);

  const templatesPayload =
    templatesRes && typeof templatesRes === "object"
      ? (templatesRes as { templates?: unknown })
      : undefined;
  const templates = Array.isArray(templatesPayload?.templates)
    ? (templatesPayload.templates as RawTemplateRow[])
    : [];

  const groupsPayload =
    groupsRes && typeof groupsRes === "object"
      ? (groupsRes as { groups?: unknown; workspaces?: unknown; secretaries?: unknown })
      : undefined;

  let secretaries: RawSecretaryRow[] = Array.isArray(groupsPayload?.secretaries)
    ? (groupsPayload.secretaries as RawSecretaryRow[])
    : [];

  if (!Array.isArray(groupsPayload?.secretaries)) {
    const secRes = await throne.call(WRITTEN_PLUGIN_ID, "secretary.list", {}, HOST_CALLER);
    if (secRes && typeof secRes === "object" && Array.isArray((secRes as { secretaries?: unknown }).secretaries)) {
      secretaries = (secRes as { secretaries: RawSecretaryRow[] }).secretaries;
    }
  }

  const archivedByWorkspace = new Map<string, boolean>();
  if (Array.isArray(groupsPayload?.workspaces)) {
    for (const ws of groupsPayload.workspaces as RawWorkspaceRow[]) {
      const wsId = nonEmptyString(ws?.id);
      if (wsId && ws?.archived === true) archivedByWorkspace.set(wsId, true);
    }
  }

  const rawGroups = Array.isArray(groupsPayload?.groups)
    ? (groupsPayload.groups as RawGroupRow[])
    : [];

  const resolvedGroups: Array<{
    workspaceId: string;
    name: string;
    archived?: boolean;
    members: readonly RawMemberBinding[];
  }> = [];

  for (let i = 0; i < rawGroups.length; i += GROUP_DETAIL_CONCURRENCY) {
    const batch = rawGroups.slice(i, i + GROUP_DETAIL_CONCURRENCY);
    const details = await Promise.all(
      batch.map(async (row) => {
        const workspaceId = nonEmptyString(row?.workspaceId);
        if (!workspaceId) return null;
        const detail = (await throne.call(
          WRITTEN_PLUGIN_ID,
          "groups.get",
          { workspaceId, includeWorktrees: false },
          HOST_CALLER,
        )) as RawGroupDetail | undefined;
        const members = Array.isArray(detail?.group?.members)
          ? (detail.group.members as RawMemberBinding[])
          : [];
        const name = nonEmptyString(detail?.group?.name) || nonEmptyString(row.name) || workspaceId;
        const archived = Boolean(row.workspaceArchived === true || archivedByWorkspace.get(workspaceId));
        return { workspaceId, name, archived, members };
      }),
    );
    for (const detail of details) if (detail) resolvedGroups.push(detail);
  }

  return {
    available: true,
    items: projectIdentityReferences({
      target,
      templates,
      secretaries,
      groups: resolvedGroups,
    }),
  };
}
