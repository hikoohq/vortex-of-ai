import type {
  InlineToolCombinationDetail,
  InlineToolCombinationItem,
  InlineToolGetInput,
  InlineToolKind,
  InlineToolMcpDetail,
  InlineToolSaveInput,
  InlineToolSkillDetail,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import type { SelectOptionItem } from "../inputs.js";
import { formatOptionLabel, resolveReadableName } from "../readable-label.js";
import type { IdentityToolSelection, IdentityToolSummary } from "./model.js";
import { identityToolKey, resolveToolSource, type ResolvedToolSource } from "./tool-picker-model.js";

export type MountedToolIssueKind = "missing" | "version" | "secrets";

export interface MountedToolPrimaryIssue {
  kind: MountedToolIssueKind;
  tone: "error";
  label: string;
  tooltip: string;
}

export interface MountedToolRowModel {
  index: number;
  selection: IdentityToolSelection;
  key: string;
  meta: IdentityToolSummary | undefined;
  displayName: string;
  source: ResolvedToolSource | null;
  itemCount?: number;
  readOnly: boolean;
  canConfigure: boolean;
  hasLegacyVersion: boolean;
  missingSecrets: number;
  missingSecretMcpNames: string[];
  siblings: readonly IdentityToolSummary[];
  primaryIssue: MountedToolPrimaryIssue | null;
  nameTooltip: string;
}

const SENSITIVE_PUBLIC_KEY_RE =
  /(?:^|[_-])(?:secret|token|password|passwd|pwd|auth|authorization|cookie|credential|apikey|api[_-]?key|access[_-]?key|private[_-]?key)(?:$|[_-])|authorization|api[_-]?key|secret|token|password/i;

export function isSensitivePublicBindingKey(key: string): boolean {
  return SENSITIVE_PUBLIC_KEY_RE.test(key.trim());
}

export function ownString(record: Readonly<Record<string, string>>, key: string): string {
  return Object.hasOwn(record, key) ? record[key]! : "";
}

export function ownBool(record: Readonly<Record<string, boolean>>, key: string): boolean {
  return Object.hasOwn(record, key) ? Boolean(record[key]) : false;
}

export function setOwnEntry<T>(record: Readonly<Record<string, T>>, key: string, value: T): Record<string, T> {
  const next: Record<string, T> = Object.assign(Object.create(null) as Record<string, T>, record);
  next[key] = value;
  return next;
}

export function deleteOwnEntry<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record as Record<string, T>;
  const next: Record<string, T> = Object.assign(Object.create(null) as Record<string, T>, record);
  delete next[key];
  return next;
}

export function emptyOwnMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function unnamedToolPlaceholder(kind: InlineToolKind): string {
  if (kind === "skill") return tr("shared.identity.mounted.unnamedSkill", "未命名 Skill");
  if (kind === "mcp") return tr("shared.identity.mounted.unnamedMcp", "未命名 MCP");
  return tr("shared.identity.mounted.unnamedCombo", "未命名组合");
}

export function resolveToolDisplayName(
  meta: Pick<IdentityToolSummary, "kind" | "name"> | undefined,
  kind: InlineToolKind,
): string {
  if (!meta) return tr("shared.identity.mounted.missingName", "已失效工具");
  return resolveReadableName(meta.name, unnamedToolPlaceholder(kind));
}

export function toolTargetGroupKey(kind: "skill" | "mcp", targetId: string): string {
  return `${kind}:${targetId}`;
}

export function groupToolsByTarget(
  tools: readonly IdentityToolSummary[],
): Map<string, IdentityToolSummary[]> {
  const map = new Map<string, IdentityToolSummary[]>();
  for (const tool of tools) {
    if (tool.kind === "combination") continue;
    const targetId = tool.targetId?.trim();
    if (!targetId) continue;
    const groupKey = toolTargetGroupKey(tool.kind, targetId);
    const list = map.get(groupKey);
    if (list) list.push(tool);
    else map.set(groupKey, [tool]);
  }
  return map;
}

export function summarizeCombinationMissingSecrets(
  combo: Pick<IdentityToolSummary, "items"> | undefined,
  toolsByKey: ReadonlyMap<string, IdentityToolSummary>,
): { count: number; mcpNames: string[] } {
  const items = combo?.items;
  if (!Array.isArray(items) || items.length === 0) {
    return { count: 0, mcpNames: [] };
  }
  let count = 0;
  const mcpNames: string[] = [];
  const countedMcps = new Set<string>();
  for (const item of items) {
    if (item.kind !== "mcp") continue;
    const childKey = identityToolKey(item);
    if (countedMcps.has(childKey)) continue;
    countedMcps.add(childKey);
    const childMeta = toolsByKey.get(childKey);
    if (childMeta && typeof childMeta.missingSecretCount === "number" && childMeta.missingSecretCount > 0) {
      count += childMeta.missingSecretCount;
      mcpNames.push(resolveToolDisplayName(childMeta, "mcp"));
    }
  }
  return { count, mcpNames };
}

export function buildMountedToolRows(params: {
  mountedTools: readonly IdentityToolSelection[];
  tools: readonly IdentityToolSummary[];
  toolingConfigAvailable: boolean;
  hikooShortLabel: string;
}): MountedToolRowModel[] {
  const { mountedTools, tools, toolingConfigAvailable, hikooShortLabel } = params;
  const toolsByKey = new Map<string, IdentityToolSummary>();
  for (const tool of tools) toolsByKey.set(identityToolKey(tool), tool);
  const byTarget = groupToolsByTarget(tools);

  return mountedTools.map((selection, index) => {
    const key = identityToolKey(selection);
    const meta = toolsByKey.get(key);
    const missing = !meta;
    const hasLegacyVersion = Boolean(selection.version?.trim());
    const source = meta && meta.kind !== "combination" ? resolveToolSource(meta, hikooShortLabel) : null;
    const readOnly = Boolean(source?.isNative);
    const canConfigure = toolingConfigAvailable && !missing;
    const comboMissing =
      meta?.kind === "combination"
        ? summarizeCombinationMissingSecrets(meta, toolsByKey)
        : { count: 0, mcpNames: [] as string[] };
    const missingSecrets =
      meta?.kind === "mcp"
        ? Math.max(0, meta.missingSecretCount ?? 0)
        : comboMissing.count;
    const missingSecretMcpNames =
      meta?.kind === "mcp" && missingSecrets > 0
        ? [resolveToolDisplayName(meta, "mcp")]
        : comboMissing.mcpNames;
    const siblings =
      meta && meta.kind !== "combination" && meta.targetId?.trim()
        ? (byTarget.get(toolTargetGroupKey(meta.kind, meta.targetId.trim())) ?? [])
        : [];
    const displayName = resolveToolDisplayName(meta, selection.kind);

    let primaryIssue: MountedToolPrimaryIssue | null = null;
    if (missing) {
      primaryIssue = {
        kind: "missing",
        tone: "error",
        label: tr("shared.identity.mounted.issueMissing", "工具已失效"),
        tooltip: tr("shared.identity.mounted.issueMissingTip", "本地工具库中已找不到该项，请移除或重新安装。"),
      };
    } else if (hasLegacyVersion) {
      primaryIssue = {
        kind: "version",
        tone: "error",
        label: tr("shared.identity.mounted.issueVersion", "版本固定暂不支持"),
        tooltip: tr(
          "shared.identity.mounted.issueVersionTip",
          "当前规格暂不支持固定版本，请先移除再重新挂载该工具。",
        ),
      };
    } else if (missingSecrets > 0) {
      const mcpList = missingSecretMcpNames.join("、");
      primaryIssue = {
        kind: "secrets",
        tone: "error",
        label: tr("shared.identity.mounted.issueSecrets", "缺 {count} 项密钥", { count: missingSecrets }),
        tooltip:
          selection.kind === "combination" && mcpList
            ? tr(
                "shared.identity.mounted.issueComboSecretsNamedTip",
                "组合中的「{names}」缺少密钥，请挂载或前往对应 MCP 补齐密钥。",
                { names: mcpList },
              )
            : tr("shared.identity.mounted.issueSecretsTip", "有 {count} 项密钥尚未填写，点击「配置」即可就地补充。", {
                count: missingSecrets,
              }),
      };
    }

    const nameTooltip = meta?.description
      ? `${displayName} — ${meta.description} (${selection.id})`
      : `${displayName} (${selection.id})`;

    return {
      index,
      selection,
      key,
      meta,
      displayName,
      source,
      itemCount: meta?.kind === "combination" ? (meta.itemCount ?? meta.items?.length) : undefined,
      readOnly,
      canConfigure,
      hasLegacyVersion,
      missingSecrets,
      missingSecretMcpNames,
      siblings,
      primaryIssue,
      nameTooltip,
    };
  });
}

export function buildSiblingVariantOptions(params: {
  current: IdentityToolSelection;
  siblings: readonly IdentityToolSummary[];
  mountedKeys: ReadonlySet<string>;
  hikooShortLabel: string;
}): SelectOptionItem[] {
  const { current, siblings, mountedKeys, hikooShortLabel } = params;
  const sources = siblings.map((sib) => resolveToolSource(sib, hikooShortLabel));
  const keyCounts = new Map<string, number>();
  const resolvedBase = siblings.map((sib, idx) => {
    const baseName = resolveToolDisplayName(sib, sib.kind);
    const src = sources[idx]!;
    const pairKey = `${baseName}\0${src.label}`;
    keyCounts.set(pairKey, (keyCounts.get(pairKey) ?? 0) + 1);
    return { sib, baseName, src, pairKey };
  });
  const seenPairs = new Map<string, number>();

  return resolvedBase.map(({ sib, baseName, src, pairKey }) => {
    const dupPair = (keyCounts.get(pairKey) ?? 0) > 1;
    const ordinal = (seenPairs.get(pairKey) ?? 0) + 1;
    seenPairs.set(pairKey, ordinal);
    const disambiguator = dupPair ? `${src.label} #${ordinal}` : src.label;
    const isCurrent = sib.id === current.id;
    const alreadyMountedElsewhere = !isCurrent && mountedKeys.has(identityToolKey(sib));
    const descParts: string[] = [];
    if (alreadyMountedElsewhere) {
      descParts.push(tr("shared.identity.mounted.variantAlreadyMounted", "已挂载"));
    } else if (src.isNative) {
      descParts.push(tr("shared.identity.mounted.variantNativeDesc", "{source} 只读", { source: src.label }));
    } else if (sib.kind === "mcp" && (sib.missingSecretCount ?? 0) > 0) {
      descParts.push(
        tr("shared.identity.mounted.issueSecrets", "缺 {count} 项密钥", { count: sib.missingSecretCount ?? 0 }),
      );
    }
    return {
      value: sib.id,
      label: formatOptionLabel(baseName, unnamedToolPlaceholder(sib.kind), disambiguator),
      ...(descParts.length > 0 ? { description: descParts.join(" · ") } : {}),
      disabled: alreadyMountedElsewhere,
    };
  });
}

export function replaceMountedToolVariant(
  mountedTools: readonly IdentityToolSelection[],
  index: number,
  nextId: string,
): IdentityToolSelection[] {
  const target = mountedTools[index];
  const trimmed = nextId.trim();
  if (!target || !trimmed) return [...mountedTools];
  if (target.id === trimmed && !target.version) return [...mountedTools];
  const duplicateIndex = mountedTools.findIndex(
    (item, idx) => idx !== index && item.kind === target.kind && item.id === trimmed,
  );
  if (duplicateIndex !== -1) return [...mountedTools];
  return mountedTools.map((item, idx) =>
    idx === index ? { kind: target.kind, id: trimmed } : item,
  );
}

/* ── Inline Tool Drawer Pure Drafts & Builders ── */

/** D5: Strip trailing `\r` and skip empty lines without trimming leading/trailing spaces inside arguments. */
export function parseArgsLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.length > 0);
}

export function formatArgsLines(args?: readonly string[]): string {
  return Array.isArray(args) ? args.join("\n") : "";
}

export type InlineMcpHttpUrlError =
  | "required"
  | "whitespace"
  | "protocol"
  | "invalid"
  | "credentials";

export function validateInlineMcpHttpUrl(raw: string): InlineMcpHttpUrlError | null {
  const trimmed = raw.trim();
  if (!trimmed) return "required";
  if (/\s/.test(trimmed)) return "whitespace";
  if (/\p{Cc}/u.test(trimmed)) return "invalid";
  if (!/^https?:\/\//i.test(trimmed)) return "protocol";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "invalid";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "protocol";
  if (!parsed.hostname) return "invalid";
  if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/i.test(trimmed)) {
    return "credentials";
  }
  return null;
}

export function inlineMcpHttpUrlErrorMessage(raw: string): string | undefined {
  const code = validateInlineMcpHttpUrl(raw);
  switch (code) {
    case null:
      return undefined;
    case "required":
      return tr("shared.identity.toolDrawer.valUrlRequired", "请输入服务地址 URL。");
    case "whitespace":
      return tr("shared.identity.toolDrawer.valUrlWhitespace", "服务地址不能包含空格或换行。");
    case "protocol":
      return tr("shared.identity.toolDrawer.valUrlProtocol", "服务地址必须以 http:// 或 https:// 开头。");
    case "credentials":
      return tr(
        "shared.identity.toolDrawer.valUrlCredentials",
        "请勿在 URL 中嵌入用户名或密码，请改用加密的「访问密钥」（未声明密钥项时请前往「工具」新增）。",
      );
    case "invalid":
      return tr(
        "shared.identity.toolDrawer.valUrlInvalid",
        "请输入合法的服务地址 URL（例如 https://example.com/mcp）。",
      );
  }
}

export function isValidHttpUrl(raw: string): boolean {
  return validateInlineMcpHttpUrl(raw) === null;
}

export type InlineToolSkillDetailWithRevision = InlineToolSkillDetail & {
  contentRevision?: string;
};

export interface SkillContentConflictDetails {
  readonly id: string;
  readonly content: string;
  readonly contentRevision: string;
}

export interface SkillDrawerDraft {
  name: string;
  description: string;
  content: string;
  userTags: string[];
  /** Content revision captured when this draft's content was loaded or explicitly adopted; null if absent. */
  baseContentRevision?: string | null;
}

function readSkillContentRevision(
  detail: Pick<InlineToolSkillDetailWithRevision, "contentRevision">,
): string | undefined {
  return typeof detail.contentRevision === "string" && detail.contentRevision.trim()
    ? detail.contentRevision.trim()
    : undefined;
}

export function createSkillDrawerDraft(detail: InlineToolSkillDetailWithRevision): SkillDrawerDraft {
  return {
    name: detail.name ?? "",
    description: detail.description ?? "",
    content: detail.content ?? "",
    userTags: [...(detail.userTags ?? [])],
    baseContentRevision: readSkillContentRevision(detail) ?? null,
  };
}

export function resolveSkillExpectedContentRevision(
  draft: Pick<SkillDrawerDraft, "baseContentRevision">,
  overrideContentRevision?: string,
): string | undefined {
  if (typeof overrideContentRevision === "string" && overrideContentRevision.trim()) {
    return overrideContentRevision.trim();
  }
  if (typeof draft.baseContentRevision === "string" && draft.baseContentRevision.trim()) {
    return draft.baseContentRevision.trim();
  }
  return undefined;
}

export function areSkillTagsChanged(draft: Pick<SkillDrawerDraft, "userTags">, detail: Pick<InlineToolSkillDetail, "userTags">): boolean {
  return JSON.stringify(draft.userTags) !== JSON.stringify(detail.userTags ?? []);
}

export function isSkillContentChanged(
  draft: Pick<SkillDrawerDraft, "content">,
  detail: Pick<InlineToolSkillDetail, "content">,
): boolean {
  return draft.content !== (detail.content ?? "");
}

export function isSkillDrawerDirty(draft: SkillDrawerDraft, detail: InlineToolSkillDetail): boolean {
  return (
    draft.name !== (detail.name ?? "") ||
    draft.description !== (detail.description ?? "") ||
    isSkillContentChanged(draft, detail) ||
    areSkillTagsChanged(draft, detail)
  );
}

export function buildSkillSavePayload(
  draft: SkillDrawerDraft,
  detail: InlineToolSkillDetailWithRevision,
  overrideContentRevision?: string,
): Extract<InlineToolSaveInput, { kind: "skill" }> {
  const contentChanged = isSkillContentChanged(draft, detail);
  const expectedContentRevision = contentChanged
    ? resolveSkillExpectedContentRevision(draft, overrideContentRevision)
    : undefined;
  return {
    kind: "skill",
    id: detail.id,
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(contentChanged ? { content: draft.content } : {}),
    ...(expectedContentRevision ? { expectedContentRevision } : {}),
    ...(areSkillTagsChanged(draft, detail) ? { userTags: [...draft.userTags] } : {}),
  };
}

export type SkillSavePreparation =
  | { ok: true; payload: Extract<InlineToolSaveInput, { kind: "skill" }> }
  | { ok: false; reason: "missing_content_revision" };

/**
 * Prepares a Skill save payload while refusing to unconditionally overwrite SKILL.md
 * when content was edited without a known base or conflict-confirmed revision.
 */
export function prepareSkillSave(
  draft: SkillDrawerDraft,
  detail: InlineToolSkillDetailWithRevision,
  overrideContentRevision?: string,
): SkillSavePreparation {
  const contentChanged = isSkillContentChanged(draft, detail);
  const expectedContentRevision = contentChanged
    ? resolveSkillExpectedContentRevision(draft, overrideContentRevision)
    : undefined;
  if (contentChanged && !expectedContentRevision) {
    return { ok: false, reason: "missing_content_revision" };
  }
  return {
    ok: true,
    payload: buildSkillSavePayload(draft, detail, expectedContentRevision),
  };
}

export function parseSkillContentConflict(error: unknown): SkillContentConflictDetails | null {
  let cur: unknown = error;
  for (let depth = 0; depth <= 2 && cur && typeof cur === "object"; depth += 1) {
    const rec = cur as {
      details?: Record<string, unknown>;
      data?: { details?: Record<string, unknown> };
      cause?: unknown;
    };
    const details = rec.details ?? rec.data?.details;
    if (
      details &&
      details.code === "SKILL_CONTENT_CONFLICT" &&
      typeof details.id === "string" &&
      typeof details.content === "string" &&
      typeof details.contentRevision === "string" &&
      details.contentRevision.trim().length > 0
    ) {
      return {
        id: details.id,
        content: details.content,
        contentRevision: details.contentRevision.trim(),
      };
    }
    cur = rec.cause;
  }
  return null;
}

export function adoptSkillConflictContent(
  draft: SkillDrawerDraft,
  detail: InlineToolSkillDetailWithRevision,
  conflict: SkillContentConflictDetails,
): { draft: SkillDrawerDraft; detail: InlineToolSkillDetailWithRevision } {
  return {
    draft: {
      ...draft,
      content: conflict.content,
      baseContentRevision: conflict.contentRevision,
    },
    detail: {
      ...detail,
      content: conflict.content,
      contentRevision: conflict.contentRevision,
    },
  };
}

export interface McpDrawerDraft {
  name: string;
  description: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  argsText: string;
  cwd: string;
  url: string;
  secretValues: Record<string, string>;
  clearSecretKeys: string[];
}

export function createMcpDrawerDraft(detail: InlineToolMcpDetail): McpDrawerDraft {
  return {
    name: detail.name ?? "",
    description: detail.description ?? "",
    transport: detail.transport,
    command: detail.command ?? "",
    argsText: formatArgsLines(detail.args),
    cwd: detail.cwd ?? "",
    url: detail.url ?? "",
    secretValues: emptyOwnMap<string>(),
    clearSecretKeys: [],
  };
}

export function declaredMcpSecretKeys(
  detail: Pick<InlineToolMcpDetail, "transport" | "env" | "headers">,
  transport: "stdio" | "http" | "sse",
): string[] {
  if ((transport === "stdio") !== (detail.transport === "stdio")) return [];
  const bindings = transport === "stdio" ? detail.env : detail.headers;
  return (bindings ?? []).filter((b) => b.secret).map((b) => b.key);
}

export function countMcpSecretMutations(
  draft: Pick<McpDrawerDraft, "transport" | "secretValues" | "clearSecretKeys">,
  detail: Pick<InlineToolMcpDetail, "transport" | "env" | "headers">,
): number {
  const activeKeySet = new Set(declaredMcpSecretKeys(detail, draft.transport));
  const clearSet = new Set(draft.clearSecretKeys.filter((k) => activeKeySet.has(k)));
  let setCount = 0;
  for (const key of Object.keys(draft.secretValues)) {
    if (!activeKeySet.has(key) || clearSet.has(key)) continue;
    const raw = ownString(draft.secretValues, key);
    if (raw.length > 0 && raw.trim().length > 0) setCount += 1;
  }
  return clearSet.size + setCount;
}

export function isMcpConnectionChanged(draft: McpDrawerDraft, detail: InlineToolMcpDetail): boolean {
  if (draft.transport !== detail.transport || countMcpSecretMutations(draft, detail) > 0) {
    return true;
  }
  if (draft.transport === "stdio") {
    return (
      draft.command !== (detail.command ?? "") ||
      draft.argsText !== formatArgsLines(detail.args) ||
      draft.cwd !== (detail.cwd ?? "")
    );
  }
  return draft.url !== (detail.url ?? "");
}

export function isMcpDrawerDirty(draft: McpDrawerDraft, detail: InlineToolMcpDetail): boolean {
  return (
    draft.name !== (detail.name ?? "") ||
    draft.description !== (detail.description ?? "") ||
    isMcpConnectionChanged(draft, detail)
  );
}

export type McpMetadataOnlySavePayload = {
  kind: "mcp";
  id: string;
  name: string;
  description?: string;
  userTags?: string[];
  metadataOnly: true;
  transport?: never;
  command?: never;
  args?: never;
  cwd?: never;
  url?: never;
  secretValues?: never;
  clearSecretKeys?: never;
};

export type McpSavePayload =
  | McpMetadataOnlySavePayload
  | Extract<InlineToolSaveInput, { kind: "mcp"; transport: "stdio" | "http" | "sse" }>;

export function buildMcpSavePayload(
  draft: McpDrawerDraft,
  detail: InlineToolMcpDetail,
): McpSavePayload {
  if (!isMcpConnectionChanged(draft, detail)) {
    return {
      kind: "mcp",
      id: detail.id,
      name: draft.name.trim(),
      description: draft.description.trim(),
      metadataOnly: true,
    };
  }

  const activeKeySet = new Set(declaredMcpSecretKeys(detail, draft.transport));
  const clearSet = new Set(draft.clearSecretKeys.filter((k) => activeKeySet.has(k)));
  const secretValues = emptyOwnMap<string>();
  for (const key of Object.keys(draft.secretValues)) {
    if (!activeKeySet.has(key) || clearSet.has(key)) continue;
    const raw = ownString(draft.secretValues, key);
    if (raw.length > 0 && raw.trim().length > 0) {
      secretValues[key] = raw;
    }
  }
  const clearSecretKeys = [...clearSet];
  const base = {
    kind: "mcp" as const,
    id: detail.id,
    name: draft.name.trim(),
    description: draft.description.trim(),
    transport: draft.transport,
    ...(Object.keys(secretValues).length > 0 ? { secretValues } : {}),
    ...(clearSecretKeys.length > 0 ? { clearSecretKeys } : {}),
  };

  if (draft.transport === "stdio") {
    const argsUnchanged = detail.transport === "stdio" && draft.argsText === formatArgsLines(detail.args);
    const args = argsUnchanged ? [...(detail.args ?? [])] : parseArgsLines(draft.argsText);
    return {
      ...base,
      command: draft.command.trim(),
      args,
      cwd: draft.cwd.trim() || undefined,
    };
  }
  return {
    ...base,
    url: draft.url.trim(),
  };
}

export interface CombinationDrawerDraft {
  name: string;
  description: string;
  items: InlineToolCombinationItem[];
}

export function createCombinationDrawerDraft(detail: InlineToolCombinationDetail): CombinationDrawerDraft {
  return {
    name: detail.name ?? "",
    description: detail.description ?? "",
    items: (detail.items ?? []).map((item) =>
      item.version ? { kind: item.kind, id: item.id, version: item.version } : { kind: item.kind, id: item.id },
    ),
  };
}

export function isCombinationDrawerDirty(
  draft: CombinationDrawerDraft,
  detail: InlineToolCombinationDetail,
): boolean {
  return (
    draft.name !== (detail.name ?? "") ||
    draft.description !== (detail.description ?? "") ||
    JSON.stringify(draft.items) !==
      JSON.stringify(
        (detail.items ?? []).map((item) =>
          item.version ? { kind: item.kind, id: item.id, version: item.version } : { kind: item.kind, id: item.id },
        ),
      )
  );
}

export function buildCombinationSavePayload(
  draft: CombinationDrawerDraft,
  detail: InlineToolCombinationDetail,
): Extract<InlineToolSaveInput, { kind: "combination" }> {
  return {
    kind: "combination",
    id: detail.id,
    expectedRevision: detail.revision,
    name: draft.name.trim(),
    description: draft.description.trim(),
    items: draft.items.map((item) =>
      item.version ? { kind: item.kind, id: item.id, version: item.version } : { kind: item.kind, id: item.id },
    ),
  };
}

export type InlineToolRef = InlineToolGetInput;
