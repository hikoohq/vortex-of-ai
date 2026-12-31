import {
  EXECUTION_PERMISSION_MODES,
  formatContextWindowTokens,
  isNativeHarnessAccountId,
  resolveModelContextWindow,
  supportsDesktopDirectory,
  supportsDesktopLaunch,
  supportsTuiLaunch,
  supportsTuiResume,
  type AdapterCapabilitySummary,
  type CoreIdentityIssue,
  type CoreIdentityItem,
  type CoreIdentityRef,
  type CoreIdentityToolSource,
  type DefaultTerminalApp,
  type ExecutionPermissionMode,
  type ExternalOpenTuiInput,
  type ExternalTerminalAppId,
  type GatewayProtocol,
  type HarnessAccountSummary,
  type HarnessCapabilities,
  type HarnessesListModelsResult,
  type HarnessNativeAssetsResult,
  type IdentitySupplyConfig,
  type MarketProvenance,
  type UnifiedQuotaSnapshot,
  type WorkbenchOpenTuiInput,
} from "@hikoo-core/ai-law-contracts";
import { normalizeHikooIdInput, slugifyHikooId } from "../../hikoo-id.js";
import { tr } from "../../i18n.js";
import {
  formatHarnessAccountDisplayLabel,
  formatHarnessAccountIdDisplay,
  nativeHarnessAccountSlotLabel,
} from "../account-display.js";
import { resolveDerivedInheritedBaseDefaults } from "../cascading-model-model.js";
import { extractMarketCategories } from "../asset-origin.js";
import { formatVortexError, type VortexErrorOverrides } from "../errors.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import type { NoticeTone } from "../controls.js";
import {
  cleanIdentitySupplyConfig,
  extractUniqueLockedWhitelistModel,
  isIdentitySupplyEqual,
} from "./supply-pool-model.js";
import {
  clampReasoningEffort,
  extractGatewayModelCandidates,
  getGatewayIngressProtocolsUi,
  getGatewayNativeProtocolsUi,
  intersectReasoningEfforts,
  isGatewayCompatibleWithProtocols,
  matchNormalizedModelKey,
  normalizeModelKey,
  parseContextWindowTokensInput,
  resolvePreferredGatewayDefaultModel,
  resolveReasoningEffortOptions,
  validPositiveInt,
  type GatewayCatalogModelSource,
  type GatewayEndpointSummary,
  type InheritedContextWindowSource,
  type ModelCandidateItem,
  type ModelEffortCapabilities,
} from "../model-effort-model.js";

export type IdentitySupplyMode = "native" | "account" | "gateway";
export type OfficialAccountMode = "pool" | "fixed";

export interface IdentityToolSelection {
  kind: "skill" | "mcp" | "combination";
  id: string;
  version?: string;
}

export interface IdentityToolSummary {
  kind: "skill" | "mcp" | "combination";
  id: string;
  name: string;
  targetId?: string;
  description?: string;
  tags?: string[];
  userTags?: string[];
  harnessSource?: CoreIdentityToolSource;
  itemCount?: number;
  items?: Array<{ kind: "skill" | "mcp"; id: string; version?: string }>;
  missingSecretCount?: number;
}

export interface IdentityGatewaySummary {
  id: string;
  name: string;
  entryKind?: "provider" | "group" | "external";
  protocol?: GatewayProtocol;
  protocols?: GatewayProtocol[];
  nativeProtocols?: GatewayProtocol[];
  endpoints?: Partial<Record<GatewayProtocol, GatewayEndpointSummary>>;
  defaultModel?: string;
  defaultModelsByProtocol?: Partial<Record<GatewayProtocol, string>>;
  models?: GatewayCatalogModelSource[];
  aggregatedModels?: GatewayCatalogModelSource[];
  virtualModels?: Array<{ id: string; displayName?: string; name?: string; exposed?: boolean }>;
  routes?: Array<{ model?: string; enabled?: boolean }>;
  routeCount?: number;
  virtualModelCount?: number;
  authMode?: "api-key" | "none" | "subscription";
}

export interface IdentityWorkbenchItem extends Omit<CoreIdentityItem, "document"> {
  document: Record<string, unknown>;
}

export interface IdentityCatalogHarnessSummary {
  id: string;
  name?: string;
  label?: string;
  targetId: string;
  entryPath?: string;
  defaultModel?: string;
  defaultReasoningEffort?: string;
  nativeExtensions?: boolean;
  shareNativeAssets?: boolean;
  userTags?: string[];
}

export interface IdentityCatalogResponse {
  identities: CoreIdentityItem[];
  harnesses?: IdentityCatalogHarnessSummary[];
  issues: Array<{ kind?: string; file: string; message: string }>;
  tools?: IdentityToolSummary[];
  gateways?: IdentityGatewaySummary[];
  adapterProtocols?: Record<string, GatewayProtocol[]>;
  adapterCapabilities?: Record<string, AdapterCapabilitySummary>;
  harnessCapabilities?: Record<string, AdapterCapabilitySummary>;
  toolingConfigAvailable?: boolean;
}

/**
 * Seeds a provisional base `HarnessEntry` from `core.identities.catalog` before `harnesses.list` settles
 * so derived identities remain grouped under their parent engine without flashing orphan states.
 */
export function seedHarnessEntryFromCatalog(
  raw: IdentityCatalogHarnessSummary,
  capabilities?: AdapterCapabilitySummary,
): HarnessEntry {
  return {
    id: raw.id,
    name: raw.name?.trim() || raw.label?.trim() || raw.id,
    ...(raw.label ? { label: raw.label } : {}),
    targetId: raw.targetId,
    entryPath: raw.entryPath ?? "",
    resolvedEntry: raw.entryPath ?? "",
    // Keep provisional catalog-derived rows unverified until `harnesses.list` resolves.
    available: false,
    granted: false,
    approvalState: "pending",
    usedBy: [],
    ...(raw.defaultModel ? { defaultModel: raw.defaultModel } : {}),
    ...(raw.defaultReasoningEffort ? { defaultReasoningEffort: raw.defaultReasoningEffort } : {}),
    ...(raw.nativeExtensions !== undefined ? { nativeExtensions: raw.nativeExtensions } : {}),
    ...(raw.shareNativeAssets !== undefined ? { shareNativeAssets: raw.shareNativeAssets } : {}),
    ...(Array.isArray(raw.userTags) ? { userTags: raw.userTags } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

export type EffectiveHarnessCapabilities = Partial<HarnessCapabilities>;

export interface ResolveEffectiveHarnessCapabilitiesInput {
  harnessId?: string | null;
  targetId?: string | null;
  harness?: Pick<HarnessEntry, "id" | "targetId" | "capabilities"> | null;
  harnessCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  adapterCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  adaptersByTarget?: ReadonlyMap<string, Pick<HarnessAdapterSummary, "capabilities"> & { displayName?: string }> | null;
}

function mergeDefinedCapabilities(
  base: Partial<HarnessCapabilities> | undefined,
  override: Partial<HarnessCapabilities> | undefined,
): Partial<HarnessCapabilities> | undefined {
  if (!base) {
    if (!override) return undefined;
    const copy: Partial<HarnessCapabilities> = { ...override };
    if (copy.openTui === false) copy.tuiResume = false;
    if (copy.openDesktop === false) copy.openDesktopDirectory = false;
    return copy;
  }
  if (!override) return { ...base };
  const merged: Partial<HarnessCapabilities> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  if (override.openTui === false) merged.tuiResume = false;
  if (override.openDesktop === false) merged.openDesktopDirectory = false;
  return merged;
}

export function resolveEffectiveHarnessCapabilities(
  input: ResolveEffectiveHarnessCapabilitiesInput,
): EffectiveHarnessCapabilities | undefined {
  const effectiveHarnessId = input.harnessId?.trim() || input.harness?.id?.trim() || "";
  const effectiveTargetId = input.targetId?.trim() || input.harness?.targetId?.trim() || "";
  const adapterCap = effectiveTargetId ? input.adaptersByTarget?.get(effectiveTargetId)?.capabilities : undefined;
  const catalogAdapterCap = effectiveTargetId ? input.adapterCapabilities?.[effectiveTargetId] : undefined;
  const catalogHarnessCap = effectiveHarnessId ? input.harnessCapabilities?.[effectiveHarnessId] : undefined;
  const entryCap = input.harness?.capabilities;

  let resolved = mergeDefinedCapabilities(adapterCap, catalogAdapterCap);
  resolved = mergeDefinedCapabilities(resolved, catalogHarnessCap);
  resolved = mergeDefinedCapabilities(resolved, entryCap);
  return resolved;
}

export interface IdentityLaunchRequest {
  ref: CoreIdentityRef;
  identityName?: string;
  harnessId?: string;
  defaultCwd?: string;
}

export interface TerminalAppInfo {
  id: string;
  name: string;
  launchable: boolean;
}

export interface TerminalAppsResponse {
  apps: TerminalAppInfo[];
  defaultApp: string | null;
}

export interface IdentityDraft {
  id: string;
  name: string;
  avatar: string;
  harness: string;
  model: string;
  reasoningEffort: string;
  contextWindowTokens: string;
  supplyMode: IdentitySupplyMode;
  accountPool: boolean;
  accountId: string;
  gateway: string;
  supply?: IdentitySupplyConfig;
  systemPrompt: string;
  draftUserTags: string[];
  tools: IdentityToolSelection[];
}

export interface IdentityNoticeMessage {
  tone: NoticeTone;
  title?: string;
  text: string;
}

export interface IdentityOverrideChip {
  key: "supply" | "model" | "effort" | "context" | "tools" | "prompt";
  label: string;
  title?: string;
  tone: "default" | "accent" | "warn";
}

export interface DescribeIdentityOverridesOptions {
  /** Parent base harness used for inherited defaultModel and capability awareness. */
  harness?: Pick<HarnessEntry, "id" | "targetId" | "defaultModel" | "capabilities"> | null;
  /** Effective capabilities of the parent harness (falls back to `harness?.capabilities`). */
  capabilities?: Pick<HarnessCapabilities, "contextWindowOverride" | "supportedModelProtocols"> | null;
  /** Single locked gateway model resolved from the effective supply pool when applicable. */
  lockedModelId?: string | null;
}

export const CORE_OVERRIDE_CHIP_KEYS: ReadonlySet<IdentityOverrideChip["key"]> = new Set([
  "supply",
  "model",
  "effort",
  "context",
]);

export const SIDEBAR_INLINE_CHIP_LIMIT = 3;

export interface PartitionedOverrideChips {
  visible: IdentityOverrideChip[];
  folded: IdentityOverrideChip[];
  foldedTitle: string;
}

/**
 * Partitions override chips for the tree sidebar:
 * core chips (`supply`, `model`, `effort`, `context`) are never folded;
 * only secondary overrides (`tools`, `prompt`) fold into `+N` when total chips exceed the compact inline budget.
 */
export function partitionSidebarOverrideChips(
  chips: readonly IdentityOverrideChip[],
): PartitionedOverrideChips {
  if (chips.length <= SIDEBAR_INLINE_CHIP_LIMIT) {
    return { visible: [...chips], folded: [], foldedTitle: "" };
  }
  const visible: IdentityOverrideChip[] = [];
  const folded: IdentityOverrideChip[] = [];
  for (const chip of chips) {
    if (CORE_OVERRIDE_CHIP_KEYS.has(chip.key)) {
      visible.push(chip);
    } else {
      folded.push(chip);
    }
  }
  return {
    visible,
    folded,
    foldedTitle: folded.map((chip) => chip.title ?? chip.label).join(" · "),
  };
}

export interface ExecutionPermissionSupport {
  known: boolean;
  supported: boolean;
  supportedModes: readonly Exclude<ExecutionPermissionMode, "inherit">[];
}

export interface IdentityWorkbenchTreeGroup {
  harnessId: string;
  harness: HarnessEntry | null;
  defaultIdentity: IdentityWorkbenchItem | null;
  children: IdentityWorkbenchItem[];
  isOrphan: boolean;
  isPendingSetup?: boolean;
}

export interface IdentityTreeFilter {
  query: string;
  supply?: readonly string[];
  origin?: readonly string[];
  tags?: readonly string[];
  onlyIssues?: boolean;
}

export const IDENTITY_PROTOCOL_LABELS: Record<GatewayProtocol, string> = {
  "openai-chat": "OpenAI Chat",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};

export function identityRefKey(ref: CoreIdentityRef): string {
  return ref.identity ? `identity:${ref.identity}` : `harness:${ref.harness}`;
}

export function normalizeWorkbenchItem(item: CoreIdentityItem): IdentityWorkbenchItem {
  const doc =
    item.document && typeof item.document === "object" && !Array.isArray(item.document)
      ? item.document
      : {
          specVersion: "1",
          harness: item.harnessId ?? item.ref.harness ?? "",
          ...(item.name && !item.default ? { name: item.name } : {}),
          ...(item.avatar ? { avatar: item.avatar } : {}),
          ...(item.model ? { model: item.model } : {}),
          ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
          ...(validPositiveInt(item.contextWindowTokens) !== undefined
            ? { contextWindowTokens: item.contextWindowTokens }
            : {}),
          ...(item.gateway ? { gateway: item.gateway } : {}),
          ...(item.accountPool ? { accountPool: true } : {}),
          ...(item.accountId ? { accountId: item.accountId } : {}),
          ...(item.supply ? { supply: item.supply } : {}),
          ...(item.systemPrompt ? { systemPrompt: item.systemPrompt } : {}),
          ...(item.tools ? { tools: item.tools } : {}),
        };
  return { ...item, document: doc };
}

export function readIdentityAvatar(doc?: Record<string, unknown>): string {
  return typeof doc?.avatar === "string" ? doc.avatar.trim() : "";
}

export function readIdentityAccountId(doc?: Record<string, unknown>): string {
  return typeof doc?.accountId === "string" ? doc.accountId.trim() : "";
}

export function readIdentityAccountPool(doc?: Record<string, unknown>, fallback?: unknown): boolean {
  if (doc?.accountPool === true) return true;
  if (doc?.accountPool === false) return false;
  if (readIdentityAccountId(doc)) return false;
  return fallback === true;
}

export function readIdentityContextWindowTokens(
  doc?: Record<string, unknown>,
  fallback?: unknown,
): number | undefined {
  return validPositiveInt(doc?.contextWindowTokens) ?? validPositiveInt(fallback);
}

export function permissionModeLabel(mode: ExecutionPermissionMode): string {
  switch (mode) {
    case "read-only":
      return tr("shared.identity.perm.readOnly", "只读分析");
    case "edits":
      return tr("shared.identity.perm.edits", "允许改文件");
    case "full-access":
      return tr("shared.identity.perm.fullAccess", "完全自主执行");
    default:
      return tr("shared.identity.perm.inherit", "跟随引擎默认");
  }
}

export function permissionModeBadgeLabel(mode: Exclude<ExecutionPermissionMode, "inherit">): string {
  switch (mode) {
    case "read-only":
      return tr("shared.perm.badgeReadOnly", "只读");
    case "edits":
      return tr("shared.perm.badgeEdits", "改文件");
    case "full-access":
      return tr("shared.perm.badgeFullAccess", "完全自主");
  }
}

export function getSelectablePermissionModes(allowInherit = true): readonly ExecutionPermissionMode[] {
  return allowInherit
    ? EXECUTION_PERMISSION_MODES
    : EXECUTION_PERMISSION_MODES.filter((mode) => mode !== "inherit");
}

export function resolvePermissionModeKeyNavigation(
  modes: readonly ExecutionPermissionMode[],
  currentIndex: number,
  key: string,
): { nextIndex: number; mode: ExecutionPermissionMode } | null {
  if (modes.length === 0) return null;
  let nextIndex = -1;
  if (key === "ArrowRight" || key === "ArrowDown") {
    nextIndex = (currentIndex + 1) % modes.length;
  } else if (key === "ArrowLeft" || key === "ArrowUp") {
    nextIndex = (currentIndex - 1 + modes.length) % modes.length;
  } else if (key === "Home") {
    nextIndex = 0;
  } else if (key === "End") {
    nextIndex = modes.length - 1;
  }
  if (nextIndex < 0) return null;
  const mode = modes[nextIndex];
  return mode ? { nextIndex, mode } : null;
}

export function evaluatePermissionModeSupport(
  mode: ExecutionPermissionMode,
  capability?: Pick<AdapterCapabilitySummary, "permissionModes">,
): ExecutionPermissionSupport {
  if (!capability) {
    return { known: false, supported: true, supportedModes: [] };
  }
  const supportedModes = capability.permissionModes ?? [];
  if (mode === "inherit") {
    return { known: true, supported: true, supportedModes };
  }
  return {
    known: true,
    supported: supportedModes.includes(mode),
    supportedModes,
  };
}

export function readIdentityUserTags(item: Pick<IdentityWorkbenchItem, "userTags" | "tags">): string[] {
  if (Array.isArray(item.userTags)) return item.userTags;
  if (Array.isArray(item.tags)) return item.tags;
  return [];
}

export function readIdentityMarketCategories(
  item: Pick<IdentityWorkbenchItem, "fromMarket" | "marketCategories" | "marketProvenance">,
): string[] {
  return extractMarketCategories(item);
}

export { formatMarketSourceLabel } from "../asset-origin.js";

export function resolveIdentitySupplyMode(
  gatewayId: string,
  accountId: string,
  accountPool = false,
): IdentitySupplyMode {
  if (gatewayId.trim()) return "gateway";
  if (accountPool || accountId.trim()) return "account";
  return "native";
}

export function getIdentitySupplyMode(item: IdentityWorkbenchItem): IdentitySupplyMode {
  if (item.default) return "native";
  const gw = typeof item.document.gateway === "string" ? item.document.gateway : item.gateway ?? "";
  const acc = readIdentityAccountId(item.document) || item.accountId || "";
  const pool = readIdentityAccountPool(item.document, item.accountPool);
  if (gw.trim() || pool || acc.trim()) return resolveIdentitySupplyMode(gw, acc, pool);
  const supply =
    item.supply ??
    (item.document.supply && typeof item.document.supply === "object" && !Array.isArray(item.document.supply)
      ? (item.document.supply as IdentitySupplyConfig)
      : undefined);
  if (supply?.mode === "locked-whitelist") {
    const list = supply.whitelist ?? [];
    if (list.some((id) => id.startsWith("gw:"))) return "gateway";
    if (list.some((id) => id.startsWith("acct:") && !isNativeHarnessAccountId(id.slice(5)))) return "account";
    return "native";
  }
  if (supply?.mode === "follow-base" && supply.overrides) {
    const forcedOn = Object.entries(supply.overrides)
      .filter(([, state]) => state === "on")
      .map(([id]) => id);
    if (forcedOn.some((id) => id.startsWith("gw:"))) return "gateway";
    if (forcedOn.some((id) => id.startsWith("acct:") && !isNativeHarnessAccountId(id.slice(5)))) return "account";
  }
  return "native";
}

/**
 * True when the identity pins the built-in native slot as a fixed account
 * (`supplyMode: "account"`, no pool, `accountId: native-<targetId>`). Such
 * identities run directly against the local native directory, so desktop
 * launch follows native-route rules.
 */
export function isNativeFixedAccountIdentity(item: IdentityWorkbenchItem): boolean {
  if (item.default || getIdentitySupplyMode(item) !== "account") return false;
  if (readIdentityAccountPool(item.document, item.accountPool)) return false;
  const accId = readIdentityAccountId(item.document) || item.accountId || "";
  return isNativeHarnessAccountId(accId);
}

/** Route mode used for launch/desktop gating; native-pinned fixed accounts behave like native routes. */
export function getIdentityLaunchRouteMode(item: IdentityWorkbenchItem): IdentitySupplyMode {
  return isNativeFixedAccountIdentity(item) ? "native" : getIdentitySupplyMode(item);
}

export function getIdentityParentHarnessId(item: IdentityWorkbenchItem): string {
  if (item.ref.harness) return item.ref.harness;
  if (typeof item.document.harness === "string" && item.document.harness.trim()) {
    return item.document.harness.trim();
  }
  return item.harnessId ?? "";
}

export function identityErrorOverrides(): VortexErrorOverrides {
  return {
    IDENTITY_LOGIN_UNSUPPORTED: tr("shared.identity.err.loginUnsupported", "该适配引擎暂不支持独立官方账号池登录。"),
    ACCOUNT_POOL_EXHAUSTED: tr(
      "shared.identity.err.poolExhausted",
      "当前引擎账号顺序池中所有已启用账号额度均已耗尽，请等待窗口重置或新增账号。",
    ),
    LOGIN_REQUIRED: tr("shared.identity.err.loginRequired", "请先完成该账号的登录授权后再启动。"),
    GATEWAY_LOGIN_NOT_APPLICABLE: tr("shared.identity.err.gatewayLoginNa", "网关路由身份无需本地订阅登录，请直接启动 CLI 工作台或在网关配置凭据。"),
    IDENTITY_DESKTOP_UNSUPPORTED: tr("shared.identity.err.desktopUnsupported", "独立账号身份请在 CLI 工作台或终端中打开。"),
    GATEWAY_DESKTOP_UNSUPPORTED: tr(
      "shared.launch.desktopGatewayBoundary",
      "原生桌面端无法注入网关隔离配置，请改用终端 CLI 启动或切回原生路由。",
    ),
    TUI_RESUME_UNSUPPORTED: tr("shared.tui.resumeUnsupportedHint", "当前引擎暂不支持在终端中续接历史会话。"),
    IDENTITY_TAGS_LIMIT: tr("shared.identity.err.tagsLimit", "源身份标签数量超出上限，请先整理后再复制。"),
    SUPPLY_POOL_BLOCKED: tr("shared.supplyPool.errSupplyPoolBlocked", "当前身份有效供给池中暂无可用供给源，请检查额度或切换其他接入方。"),
    GATEWAY_LOCKED_MODEL_REQUIRED: tr("shared.supplyPool.errLockedModelRequired", "请选择一个具体的锁定模型（禁止留空或使用 *）。"),
    GATEWAY_LEASE_MODEL_LOCKED: tr("shared.supplyPool.errLeaseModelLocked", "当前网关端点已锁定单一模型，不允许调用其他模型。"),
  };
}

export function formatIdentityError(error: unknown): string {
  return formatVortexError(error, identityErrorOverrides());
}

export function isIdentityPendingSetup(
  item: Pick<IdentityWorkbenchItem, "default" | "pendingSetup" | "harnessId" | "ref" | "document" | "issues"> | null | undefined,
): boolean {
  if (!item || item.default) return false;
  if (item.pendingSetup === true) return true;
  if (item.issues?.some((issue) => issue.code === "HARNESS_UNCONFIGURED")) return true;
  const docHarness = typeof item.document?.harness === "string" ? item.document.harness.trim() : "";
  const harnessId = typeof item.harnessId === "string" ? item.harnessId.trim() : "";
  return !docHarness && !harnessId;
}

export function identityIssueTone(issues: readonly CoreIdentityIssue[]): "ok" | "waiting" | "error" {
  if (!issues.length) return "ok";
  return issues.some((issue) => issue.severity === "error" && issue.code !== "HARNESS_UNCONFIGURED")
    ? "error"
    : "waiting";
}

export function identityToolKindLabel(kind: IdentityToolSelection["kind"]): string {
  if (kind === "skill") return "Skill";
  if (kind === "mcp") return "MCP";
  return tr("shared.identity.toolKindCombo", "组合");
}

export function describeIdentityIssue(issue: CoreIdentityIssue): { title: string; text: string } {
  const d = issue.details ?? {};
  switch (issue.code) {
    case "HARNESS_UNCONFIGURED": {
      const recTarget = typeof d.recommendedTargetId === "string" ? d.recommendedTargetId.trim() : "";
      return {
        title: tr("shared.identity.issue.harnessUnconfiguredTitle", "待配置本机 AI 引擎"),
        text: recTarget
          ? tr(
              "shared.identity.issue.harnessUnconfiguredRecText",
              "该身份已从市场下载落盘，请选择本机 AI 引擎（模板推荐：{target}）并保存后即可使用。",
              { target: recTarget },
            )
          : tr(
              "shared.identity.issue.harnessUnconfiguredText",
              "该身份已从市场下载落盘，请选择本机 AI 引擎并保存后即可使用。",
            ),
      };
    }
    case "HARNESS_NOT_FOUND":
      return {
        title: tr("shared.identity.issue.harnessMissingTitle", "基类引擎未登记"),
        text: tr("shared.identity.issue.harnessMissingText", "未找到对应的本机基类引擎，请重新登记或更换基类。"),
      };
    case "TOOL_NOT_FOUND":
      return {
        title: tr("shared.identity.issue.toolMissingTitle", "引用的工具未安装"),
        text: tr("shared.identity.issue.toolMissingText", "找不到 {kind}「{id}」，请前往工具安装或移除该引用。", {
          kind: String(d.kind ?? "tool"),
          id: String(d.id ?? ""),
        }),
      };
    case "TOOL_CONFLICT":
      return {
        title: tr("shared.identity.issue.toolConflictTitle", "挂载工具名称冲突"),
        text: tr("shared.identity.issue.toolConflictText", "工具「{key}」存在同名冲突，请检查所选组合。", {
          key: String(d.targetKey ?? d.target ?? d.id ?? ""),
        }),
      };
    case "TOOL_VERSION_UNSUPPORTED":
      return {
        title: tr("shared.identity.issue.toolVersionTitle", "工具版本固定暂不支持"),
        text: tr("shared.identity.issue.toolVersionText", "当前规格暂不支持为挂载工具固定版本号，请先移除再重新挂载该工具并保存。"),
      };
    case "GATEWAY_NOT_FOUND":
      return {
        title: tr("shared.identity.issue.gatewayMissingTitle", "模型网关不存在"),
        text: tr("shared.identity.issue.gatewayMissingText", "未找到网关「{id}」，请在网关确认或切换模型来源。", {
          id: String(d.id ?? ""),
        }),
      };
    case "GATEWAY_PROTOCOL_INCOMPATIBLE": {
      const supported = Array.isArray(d.supportedProtocols) ? (d.supportedProtocols as string[]) : [];
      return {
        title: tr("shared.identity.issue.gatewayProtoTitle", "网关协议与基类引擎不兼容"),
        text: tr(
          "shared.identity.issue.gatewayProtoText",
          "引擎 {targetId} 仅支持 {supported}，当前网关为 {protocol}。",
          {
            targetId: String(d.targetId ?? ""),
            supported: supported.length ? supported.join(" / ") : tr("shared.identity.none", "无"),
            protocol: String(d.protocol ?? ""),
          },
        ),
      };
    }
    case "ACCOUNT_NOT_FOUND": {
      const missingId = String(d.id ?? d.accountId ?? "");
      return {
        title: tr("shared.identity.issue.accountMissingTitle", "官方账号不存在"),
        text: tr("shared.identity.issue.accountMissingText", "未找到账号「{id}」，请重新绑定官方账号。", {
          id: isNativeHarnessAccountId(missingId) ? nativeHarnessAccountSlotLabel() : missingId,
        }),
      };
    }
    case "ACCOUNT_TARGET_MISMATCH": {
      const mismatchId = String(d.accountId ?? "");
      return {
        title: tr("shared.identity.issue.accountMismatchTitle", "账号与基类引擎不匹配"),
        text: tr(
          "shared.identity.issue.accountMismatchText",
          "账号「{accountId}」属于 {accountTargetId}，与当前引擎 {harnessTargetId} 不匹配。",
          {
            accountId: isNativeHarnessAccountId(mismatchId) ? nativeHarnessAccountSlotLabel() : mismatchId,
            accountTargetId: String(d.accountTargetId ?? ""),
            harnessTargetId: String(d.harnessTargetId ?? ""),
          },
        ),
      };
    }
    case "IDENTITY_LOGIN_UNSUPPORTED":
      return {
        title: tr("shared.identity.issue.loginUnsupportedTitle", "基类不支持独立账号登录"),
        text: tr("shared.identity.issue.loginUnsupportedText", "引擎 {targetId} 暂不支持独立官方账号池。", {
          targetId: String(d.targetId ?? ""),
        }),
      };
    case "ACCOUNT_POOL_EXHAUSTED":
      return {
        title: tr("shared.identity.issue.poolExhaustedTitle", "账号顺序池已耗尽"),
        text: tr(
          "shared.identity.issue.poolExhaustedText",
          "该引擎账号顺序池暂无剩余额度，请检查账号池或等待周期重置。",
        ),
      };
    case "GATEWAY_LOCKED_MODEL_REQUIRED":
      return {
        title: tr("shared.supplyPool.missingModelTitle", "旧网关身份需要补选锁定模型"),
        text: tr(
          "shared.supplyPool.missingModelText",
          "网关「{gateway}」包含多个模型，为防止盲猜模型计费已保留原绑定。请在下方补选 1 个具体模型并保存。",
          { gateway: String(d.gatewayId ?? "") },
        ),
      };
    case "ACCOUNT_POOL_EMPTY":
      return {
        title: tr("shared.identity.issue.poolEmptyTitle", "账号顺序池为空"),
        text: tr(
          "shared.identity.issue.poolEmptyText",
          "当前身份已设为跟随账号顺序池，但该引擎尚未登录任何可用官方账号。",
        ),
      };
    default:
      return {
        title: issue.code,
        text: tr("shared.identity.issue.defaultText", "请核对身份配置并重新保存。"),
      };
  }
}

export function normalizeToolsList(raw: unknown): IdentityToolSelection[] {
  if (!Array.isArray(raw)) return [];
  const out: IdentityToolSelection[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const kind = obj.kind;
    const id = typeof obj.id === "string" ? obj.id.trim() : "";
    if ((kind === "skill" || kind === "mcp" || kind === "combination") && id) {
      out.push(
        typeof obj.version === "string" && obj.version.trim()
          ? { kind, id, version: obj.version.trim() }
          : { kind, id },
      );
    }
  }
  return out;
}

export function createDraftFromIdentity(
  defaultHarnessId: string,
  item?: IdentityWorkbenchItem,
): IdentityDraft {
  const doc = item?.document ?? { specVersion: "1", harness: defaultHarnessId };
  const gateway = typeof doc.gateway === "string" ? doc.gateway.trim() : "";
  const accountId = item?.default ? "" : readIdentityAccountId(doc);
  const accountPool = item?.default ? false : readIdentityAccountPool(doc, item?.accountPool);
  const supplyMode: IdentitySupplyMode = item?.default
    ? "native"
    : resolveIdentitySupplyMode(gateway, accountId, accountPool);
  const savedContextTokens = item?.default
    ? undefined
    : readIdentityContextWindowTokens(doc, item?.contextWindowTokens);
  const savedSupply = item?.default
    ? undefined
    : item?.supply
      ? cleanIdentitySupplyConfig(item.supply)
      : doc.supply && typeof doc.supply === "object" && !Array.isArray(doc.supply)
        ? cleanIdentitySupplyConfig(doc.supply as IdentitySupplyConfig)
        : undefined;
  return {
    id: item?.ref.identity ?? "",
    name: typeof doc.name === "string" ? doc.name : "",
    avatar: readIdentityAvatar(doc),
    harness: item
      ? (typeof doc.harness === "string" ? doc.harness : "")
      : defaultHarnessId,
    model: typeof doc.model === "string" ? doc.model : "",
    reasoningEffort: typeof doc.reasoningEffort === "string" ? doc.reasoningEffort : "",
    contextWindowTokens: savedContextTokens !== undefined ? String(savedContextTokens) : "",
    supplyMode,
    accountPool: supplyMode === "account" ? accountPool : false,
    accountId: supplyMode === "account" && !accountPool ? accountId : "",
    gateway: supplyMode === "gateway" ? gateway : "",
    ...(savedSupply ? { supply: savedSupply } : {}),
    systemPrompt: typeof doc.systemPrompt === "string" ? doc.systemPrompt : "",
    draftUserTags: item ? readIdentityUserTags(item) : [],
    tools: normalizeToolsList(doc.tools),
  };
}

export function isIdentityBasicDirty(draft: IdentityDraft, selected?: IdentityWorkbenchItem): boolean {
  if (!selected || selected.default) return false;
  const doc = selected.document;
  const savedGateway = typeof doc.gateway === "string" ? doc.gateway.trim() : "";
  const savedAccountId = readIdentityAccountId(doc);
  const savedAccountPool = readIdentityAccountPool(doc, selected.accountPool);
  const savedMode = resolveIdentitySupplyMode(savedGateway, savedAccountId, savedAccountPool);
  const savedSupply = selected.supply
    ? cleanIdentitySupplyConfig(selected.supply)
    : doc.supply && typeof doc.supply === "object" && !Array.isArray(doc.supply)
      ? cleanIdentitySupplyConfig(doc.supply as IdentitySupplyConfig)
      : undefined;
  const draftGateway = draft.supplyMode === "gateway" ? draft.gateway.trim() : "";
  const draftAccountPool = draft.supplyMode === "account" ? draft.accountPool : false;
  const draftAccountId = draft.supplyMode === "account" && !draftAccountPool ? draft.accountId.trim() : "";
  const savedContextTokens = readIdentityContextWindowTokens(doc, selected.contextWindowTokens);
  const savedContextStr = savedContextTokens !== undefined ? String(savedContextTokens) : "";
  const supplyDirty =
    draft.supply !== undefined || savedSupply !== undefined
      ? !isIdentitySupplyEqual(draft.supply, savedSupply)
      : draft.supplyMode !== savedMode ||
        draftGateway !== savedGateway ||
        draftAccountPool !== savedAccountPool ||
        draftAccountId !== (savedAccountPool ? "" : savedAccountId);
  return (
    draft.name !== String(doc.name ?? "") ||
    draft.avatar.trim() !== readIdentityAvatar(doc).trim() ||
    draft.harness !== String(doc.harness ?? "") ||
    draft.model !== String(doc.model ?? "") ||
    draft.reasoningEffort !== String(doc.reasoningEffort ?? "") ||
    draft.contextWindowTokens.trim() !== savedContextStr ||
    supplyDirty
  );
}

export function isIdentityToolsPromptDirty(draft: IdentityDraft, selected?: IdentityWorkbenchItem): boolean {
  if (!selected || selected.default) return false;
  const savedTools = normalizeToolsList(selected.document.tools);
  const draftTools = normalizeToolsList(draft.tools);
  return (
    JSON.stringify(draftTools) !== JSON.stringify(savedTools) ||
    draft.systemPrompt !== String(selected.document.systemPrompt ?? "")
  );
}

export function isIdentityUserTagsDirty(draft: IdentityDraft, selected?: IdentityWorkbenchItem): boolean {
  if (!selected || selected.default) return false;
  return JSON.stringify(draft.draftUserTags) !== JSON.stringify(readIdentityUserTags(selected));
}

export function isIdentityEntranceDirty(draft: IdentityDraft, selected?: IdentityWorkbenchItem): boolean {
  if (!selected || selected.default) return false;
  const savedGateway = typeof selected.document.gateway === "string" ? selected.document.gateway.trim() : "";
  const savedAccountId = readIdentityAccountId(selected.document);
  const savedAccountPool = readIdentityAccountPool(selected.document, selected.accountPool);
  const savedMode = resolveIdentitySupplyMode(savedGateway, savedAccountId, savedAccountPool);
  const savedSupply = selected.supply
    ? cleanIdentitySupplyConfig(selected.supply)
    : selected.document.supply && typeof selected.document.supply === "object" && !Array.isArray(selected.document.supply)
      ? cleanIdentitySupplyConfig(selected.document.supply as IdentitySupplyConfig)
      : undefined;
  const savedHarness = String(selected.document.harness ?? "");
  const draftGateway = draft.supplyMode === "gateway" ? draft.gateway.trim() : "";
  const draftAccountPool = draft.supplyMode === "account" ? draft.accountPool : false;
  const draftAccountId = draft.supplyMode === "account" && !draftAccountPool ? draft.accountId.trim() : "";
  const supplyDirty =
    draft.supply !== undefined || savedSupply !== undefined
      ? !isIdentitySupplyEqual(draft.supply, savedSupply)
      : draft.supplyMode !== savedMode ||
        draftGateway !== savedGateway ||
        draftAccountPool !== savedAccountPool ||
        draftAccountId !== (savedAccountPool ? "" : savedAccountId);
  return draft.harness !== savedHarness || supplyDirty;
}

function applySupplyToDocument(doc: Record<string, unknown>, draft: IdentityDraft): void {
  delete doc.login;
  if (draft.supply) {
    doc.supply = cleanIdentitySupplyConfig(draft.supply);
    delete doc.gateway;
    delete doc.accountId;
    delete doc.accountPool;
    return;
  }
  delete doc.supply;
  if (draft.supplyMode === "gateway") {
    const gw = draft.gateway.trim();
    if (gw) doc.gateway = gw;
    else delete doc.gateway;
    delete doc.accountId;
    delete doc.accountPool;
  } else if (draft.supplyMode === "account") {
    delete doc.gateway;
    if (draft.accountPool) {
      doc.accountPool = true;
      delete doc.accountId;
    } else {
      delete doc.accountPool;
      const acc = draft.accountId.trim();
      if (acc) doc.accountId = acc;
      else delete doc.accountId;
    }
  } else {
    delete doc.gateway;
    delete doc.accountId;
    delete doc.accountPool;
  }
}

/** Returns `nativeAssets` only when its `id` matches `harnessId`, preventing stale cross-harness leakage. */
export function matchHarnessNativeAssets(
  nativeAssets: HarnessNativeAssetsResult | null | undefined,
  harnessId: string | null | undefined,
): HarnessNativeAssetsResult | null {
  if (!nativeAssets || !harnessId) return null;
  return nativeAssets.id === harnessId ? nativeAssets : null;
}

/**
 * Resolves a `(model, reasoningEffort)` pair selection on a derived identity draft:
 * - Explicit effort choices (including choosing "Follow default" / clearing effort -> `""`)
 *   are always respected verbatim with zero silent clamping from the previous effort.
 * - Automatic model-only switches preserve the existing nearest-supported effort migration rule.
 */
export function resolveDerivedModelEffortPair(params: {
  prevModel: string;
  prevEffort: string;
  nextModel: string;
  nextEffort: string;
  effortSource?: "explicit" | "auto";
  supportedEfforts?: readonly string[];
  clampEffort: (requested: string, model: string) => string;
}): { model: string; reasoningEffort: string } {
  const trimmedNext = params.nextEffort.trim();
  if (trimmedNext) {
    return {
      model: params.nextModel,
      reasoningEffort: params.clampEffort(trimmedNext, params.nextModel),
    };
  }
  if (params.effortSource === "explicit") {
    return { model: params.nextModel, reasoningEffort: "" };
  }
  if (params.nextModel === params.prevModel || !params.prevEffort.trim()) {
    return { model: params.nextModel, reasoningEffort: "" };
  }
  const prevClamp = clampReasoningEffort(params.prevEffort, params.supportedEfforts);
  if (prevClamp.reason === "unsupported-empty") {
    return { model: params.nextModel, reasoningEffort: "" };
  }
  return {
    model: params.nextModel,
    reasoningEffort: prevClamp.value ?? "",
  };
}

/** Builds the complete identity document combining basic + tools/prompt fields for single-RPC `identities.save`. */
export function buildIdentityFullDocument(
  draft: IdentityDraft,
  selected: IdentityWorkbenchItem,
  options?: { supportsContextWindowOverride?: boolean },
): Record<string, unknown> {
  const doc: Record<string, unknown> = { ...selected.document };
  delete doc.localCategories;
  delete doc.userTags;
  delete doc.login;
  const trimmedHarness = draft.harness.trim();
  if (trimmedHarness) doc.harness = trimmedHarness;
  else delete doc.harness;
  for (const field of ["name", "model", "reasoningEffort"] as const) {
    const value = draft[field];
    if (value) doc[field] = value;
    else delete doc[field];
  }
  const parsedContext =
    options?.supportsContextWindowOverride === false
      ? { kind: "empty" as const }
      : parseContextWindowTokensInput(draft.contextWindowTokens);
  if (parsedContext.kind === "valid") doc.contextWindowTokens = parsedContext.tokens;
  else delete doc.contextWindowTokens;
  const avatarVal = draft.avatar.trim();
  if (avatarVal) doc.avatar = avatarVal;
  else delete doc.avatar;
  // Execution permission moved to project group seats & secretary security settings; strip legacy field on save.
  delete doc.permissionMode;
  applySupplyToDocument(doc, draft);
  doc.tools = normalizeToolsList(draft.tools);
  if (draft.systemPrompt) doc.systemPrompt = draft.systemPrompt;
  else delete doc.systemPrompt;
  return doc;
}

export interface DerivedIdentitySaveRequest {
  id: string;
  document: Record<string, unknown>;
  create: false;
  userTags?: string[];
}

/**
 * Builds the `core.identities.save` request for an existing derived identity.
 * Only attaches `userTags` when the user actually modified tags (preserving legacy
 * tags > 40 chars during unrelated edits while still sending `[]` when cleared).
 */
export function buildDerivedIdentitySaveRequest(
  draft: IdentityDraft,
  selected: IdentityWorkbenchItem,
  options?: { supportsContextWindowOverride?: boolean },
): DerivedIdentitySaveRequest {
  return {
    id: selected.ref.identity ?? "",
    document: buildIdentityFullDocument(draft, selected, options),
    create: false,
    ...(isIdentityUserTagsDirty(draft, selected) ? { userTags: draft.draftUserTags } : {}),
  };
}

/**
 * Determines whether a late-resolving `core.identities.save` response may reset
 * the active workbench draft without clobbering another entity or newer edits.
 */
export function shouldApplyIdentitySaveToDraft(input: {
  currentSelection: { kind: string; identityId?: string } | null;
  currentDraft: IdentityDraft;
  submittedIdentityId: string;
  submittedDraft: IdentityDraft;
}): boolean {
  if (input.currentSelection?.kind !== "derived") return false;
  if (input.currentSelection.identityId !== input.submittedIdentityId) return false;
  return JSON.stringify(input.currentDraft) === JSON.stringify(input.submittedDraft);
}

/**
 * Reconciles edits typed while a derived-identity creation RPC and its follow-up catalog refresh
 * were in flight, carrying post-submit edits onto the newly created derived identity draft while
 * keeping the persisted identity ID immutable.
 */
export function reconcileIdentityDraftAfterCreate(
  currentDraft: IdentityDraft,
  submittedDraft: IdentityDraft,
  savedBaseDraft: IdentityDraft,
): IdentityDraft {
  const supplyEdited =
    currentDraft.supplyMode !== submittedDraft.supplyMode ||
    currentDraft.accountPool !== submittedDraft.accountPool ||
    currentDraft.accountId !== submittedDraft.accountId ||
    currentDraft.gateway !== submittedDraft.gateway ||
    !isIdentitySupplyEqual(currentDraft.supply, submittedDraft.supply);
  const tagsEdited = JSON.stringify(currentDraft.draftUserTags) !== JSON.stringify(submittedDraft.draftUserTags);
  const toolsEdited =
    JSON.stringify(normalizeToolsList(currentDraft.tools)) !==
    JSON.stringify(normalizeToolsList(submittedDraft.tools));
  return {
    id: savedBaseDraft.id,
    name: currentDraft.name !== submittedDraft.name ? currentDraft.name : savedBaseDraft.name,
    avatar: currentDraft.avatar !== submittedDraft.avatar ? currentDraft.avatar : savedBaseDraft.avatar,
    harness: currentDraft.harness !== submittedDraft.harness ? currentDraft.harness : savedBaseDraft.harness,
    model: currentDraft.model !== submittedDraft.model ? currentDraft.model : savedBaseDraft.model,
    reasoningEffort:
      currentDraft.reasoningEffort !== submittedDraft.reasoningEffort
        ? currentDraft.reasoningEffort
        : savedBaseDraft.reasoningEffort,
    contextWindowTokens:
      currentDraft.contextWindowTokens !== submittedDraft.contextWindowTokens
        ? currentDraft.contextWindowTokens
        : savedBaseDraft.contextWindowTokens,
    supplyMode: supplyEdited ? currentDraft.supplyMode : savedBaseDraft.supplyMode,
    accountPool: supplyEdited ? currentDraft.accountPool : savedBaseDraft.accountPool,
    accountId: supplyEdited ? currentDraft.accountId : savedBaseDraft.accountId,
    gateway: supplyEdited ? currentDraft.gateway : savedBaseDraft.gateway,
    ...(supplyEdited
      ? currentDraft.supply
        ? { supply: currentDraft.supply }
        : {}
      : savedBaseDraft.supply
        ? { supply: savedBaseDraft.supply }
        : {}),
    systemPrompt:
      currentDraft.systemPrompt !== submittedDraft.systemPrompt
        ? currentDraft.systemPrompt
        : savedBaseDraft.systemPrompt,
    draftUserTags: tagsEdited ? [...currentDraft.draftUserTags] : [...savedBaseDraft.draftUserTags],
    tools: toolsEdited ? [...currentDraft.tools] : [...savedBaseDraft.tools],
  };
}

export function buildIdentityCreateDocument(
  draft: IdentityDraft,
  options?: { supportsContextWindowOverride?: boolean },
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    specVersion: "1",
    harness: draft.harness,
  };
  for (const field of ["name", "model", "reasoningEffort", "systemPrompt"] as const) {
    if (draft[field]) doc[field] = draft[field];
  }
  const parsedContext =
    options?.supportsContextWindowOverride === false
      ? { kind: "empty" as const }
      : parseContextWindowTokensInput(draft.contextWindowTokens);
  if (parsedContext.kind === "valid") doc.contextWindowTokens = parsedContext.tokens;
  const avatarVal = draft.avatar.trim();
  if (avatarVal) doc.avatar = avatarVal;
  const tools = normalizeToolsList(draft.tools);
  if (tools.length > 0) doc.tools = tools;
  applySupplyToDocument(doc, draft);
  return doc;
}

export function describeIdentityOverrides(
  item: IdentityWorkbenchItem,
  accountsById: ReadonlyMap<string, HarnessAccountSummary>,
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>,
  options?: DescribeIdentityOverridesOptions,
): IdentityOverrideChip[] {
  if (item.default) return [];
  const chips: IdentityOverrideChip[] = [];
  if (isIdentityPendingSetup(item)) {
    chips.push({
      key: "supply",
      label: tr("shared.identity.override.pendingSetup", "待配置引擎"),
      tone: "warn",
    });
  }
  const mode = getIdentitySupplyMode(item);
  const hasMissingLockedModel = item.issues?.some((issue) => issue.code === "GATEWAY_LOCKED_MODEL_REQUIRED");
  const itemSupply = item.supply;
  let gw: IdentityGatewaySummary | undefined;
  if (hasMissingLockedModel) {
    chips.push({
      key: "supply",
      label: tr("shared.supplyPool.overrideChipMissingModel", "待选锁定模型"),
      tone: "warn",
    });
  } else if (itemSupply && !item.gateway && !item.accountId && !item.accountPool) {
    if (itemSupply.mode === "locked-whitelist") {
      const list = itemSupply.whitelist ?? [];
      if (list.length === 1) {
        const single = list[0]!;
        if (single.startsWith("gw:")) {
          const rest = single.slice(3);
          const sep = rest.indexOf(":");
          const gwId = sep >= 0 ? rest.slice(0, sep) : rest;
          const lockedModel = sep >= 0 ? rest.slice(sep + 1) : "";
          gw = gatewaysById.get(gwId);
          chips.push({
            key: "supply",
            label: tr("shared.identity.override.gateway", "网关 · {name}", {
              name: lockedModel ? `${gw?.name ?? gwId} · ${lockedModel}` : (gw?.name ?? gwId),
            }),
            tone: gw ? "accent" : "warn",
          });
        } else if (single.startsWith("acct:")) {
          const accId = single.slice(5);
          if (!isNativeHarnessAccountId(accId)) {
            const acc = accountsById.get(accId);
            const accDisplay = acc
              ? formatHarnessAccountDisplayLabel(acc)
              : formatHarnessAccountIdDisplay(accId, accountsById);
            chips.push({
              key: "supply",
              label: tr("shared.identity.override.account", "账号 · {name}", { name: accDisplay }),
              tone: acc ? "accent" : "warn",
            });
          } else {
            chips.push({
              key: "supply",
              label: tr("shared.supplyPool.overrideLegacyNative", "锁定白名单（旧原生）"),
              tone: "default",
            });
          }
        }
      } else {
        chips.push({
          key: "supply",
          label: tr("shared.supplyPool.overrideChipLockedCount", "锁定 {count} 源", { count: list.length }),
          tone: list.length > 0 ? "accent" : "warn",
        });
      }
    } else {
      const hasSupplyOverrides = Boolean(
        (itemSupply.overrides && Object.keys(itemSupply.overrides).length > 0) ||
          itemSupply.orderOverride?.length ||
          itemSupply.strategyOverride ||
          itemSupply.thresholdsOverride ||
          (itemSupply.entryThresholdsOverride && Object.keys(itemSupply.entryThresholdsOverride).length > 0),
      );
      if (hasSupplyOverrides) {
        chips.push({
          key: "supply",
          label: tr("shared.supplyPool.overrideChipSupply", "供给覆写"),
          tone: "accent",
        });
      }
    }
  } else if (mode === "gateway") {
    const gwId = (typeof item.document.gateway === "string" ? item.document.gateway : item.gateway) ?? "";
    gw = gatewaysById.get(gwId);
    chips.push({
      key: "supply",
      label: tr("shared.identity.override.gateway", "网关 · {name}", { name: gw?.name ?? item.gatewayName ?? gwId }),
      tone: gw ? "accent" : "warn",
    });
  } else if (mode === "account") {
    if (readIdentityAccountPool(item.document, item.accountPool)) {
      chips.push({
        key: "supply",
        label: tr("shared.identity.override.accountPool", "账号 · 顺序池"),
        tone: "accent",
      });
    } else {
      const accId = readIdentityAccountId(item.document) || item.accountId || "";
      const acc = accountsById.get(accId);
      const accDisplay = acc
        ? formatHarnessAccountDisplayLabel(acc)
        : formatHarnessAccountIdDisplay(accId, accountsById);
      chips.push({
        key: "supply",
        label: tr("shared.identity.override.account", "账号 · {name}", { name: accDisplay }),
        tone: acc ? "accent" : "warn",
      });
    }
  }
  const lockedSupplyModel = options?.lockedModelId?.trim() || extractUniqueLockedWhitelistModel(itemSupply) || "";
  const model =
    lockedSupplyModel ||
    (typeof item.document.model === "string" ? item.document.model.trim() : item.model?.trim() ?? "");
  if (model) {
    chips.push({
      key: "model",
      label: model,
      tone: "default",
    });
  }
  const effort =
    typeof item.document.reasoningEffort === "string"
      ? item.document.reasoningEffort.trim()
      : item.reasoningEffort?.trim() ?? "";
  if (effort) {
    chips.push({
      key: "effort",
      label: effort,
      title: tr("shared.identity.override.effortTitle", "思考档位 · {value}", { value: effort }),
      tone: "default",
    });
  }
  const effectiveCap = options?.capabilities ?? options?.harness?.capabilities;
  const supportedProtocols = effectiveCap?.supportedModelProtocols;
  const explicitContextTokens =
    effectiveCap?.contextWindowOverride === false
      ? undefined
      : readIdentityContextWindowTokens(item.document, item.contextWindowTokens);
  const gatewayDefaultModel =
    mode === "gateway" ? resolvePreferredGatewayDefaultModel(gw, supportedProtocols) : undefined;
  const { inheritedBaseModel } = resolveDerivedInheritedBaseDefaults({
    supplyMode: mode,
    harnessDefaultModel: options?.harness?.defaultModel,
  });
  const effectiveModel = model || gatewayDefaultModel || inheritedBaseModel || undefined;
  const inheritedContextTokens =
    explicitContextTokens === undefined
      ? resolveInheritedContextWindow({
          effectiveModel,
          supplyMode: mode,
          gateway: mode === "gateway" ? gw : undefined,
          supportedProtocols,
        })?.tokens
      : undefined;
  const contextTokens = explicitContextTokens ?? inheritedContextTokens;
  const contextLabel = formatContextWindowTokens(contextTokens);
  if (contextTokens !== undefined && contextLabel) {
    const tokenCount = contextTokens.toLocaleString("en-US");
    chips.push({
      key: "context",
      label: contextLabel,
      title:
        explicitContextTokens !== undefined
          ? tr("shared.identity.override.contextOverrideTitle", "上下文窗口 · {value}（覆写，{tokens} tokens）", {
              value: contextLabel,
              tokens: tokenCount,
            })
          : tr("shared.identity.override.contextTitle", "上下文窗口 · {value}（{tokens} tokens）", {
              value: contextLabel,
              tokens: tokenCount,
            }),
      tone: "default",
    });
  }
  const tools = normalizeToolsList(item.document.tools ?? item.tools);
  if (tools.length > 0) {
    chips.push({
      key: "tools",
      label: tr("shared.identity.override.tools", "{count} 项工具", { count: tools.length }),
      tone: "default",
    });
  }
  const prompt =
    typeof item.document.systemPrompt === "string"
      ? item.document.systemPrompt.trim()
      : item.systemPrompt?.trim() ?? "";
  if (prompt) {
    chips.push({
      key: "prompt",
      label: tr("shared.identity.override.prompt", "系统提示词"),
      tone: "default",
    });
  }
  return chips;
}

export function evaluateIdentitySupplyDiagnostics(
  draft: IdentityDraft,
  harnesses: readonly HarnessEntry[],
  adaptersByTarget: ReadonlyMap<string, HarnessAdapterSummary>,
  gatewaysById: ReadonlyMap<string, IdentityGatewaySummary>,
  accountsById: ReadonlyMap<string, HarnessAccountSummary>,
  allAccounts?: readonly HarnessAccountSummary[],
  harnessCapabilities?: Readonly<Record<string, AdapterCapabilitySummary>>,
): IdentityNoticeMessage | null {
  const harness = harnesses.find((h) => h.id === draft.harness);
  const effectiveCap = harness
    ? resolveEffectiveHarnessCapabilities({
        harnessId: harness.id,
        targetId: harness.targetId,
        harness,
        harnessCapabilities,
        adaptersByTarget,
      })
    : undefined;
  if (draft.supplyMode === "gateway" && draft.gateway.trim()) {
    const gw = gatewaysById.get(draft.gateway.trim());
    if (!gw) {
      return {
        tone: "error",
        title: tr("shared.identity.issue.gatewayMissingTitle", "模型网关不存在"),
        text: tr("shared.identity.issue.gatewayMissingText", "未找到网关「{id}」，请在网关确认或切换模型来源。", {
          id: draft.gateway.trim(),
        }),
      };
    }
    const supported = effectiveCap?.supportedModelProtocols;
    if (supported !== undefined && !isGatewayCompatibleWithProtocols(gw, supported)) {
      const gwProtocols = getGatewayIngressProtocolsUi(gw);
      return {
        tone: "error",
        title: tr("shared.identity.issue.gatewayProtoTitle", "网关协议与基类引擎不兼容"),
        text: tr(
          "shared.identity.issue.gatewayProtoText",
          "引擎 {targetId} 仅支持 {supported}，当前网关为 {protocol}。",
          {
            targetId: harness?.targetId ?? draft.harness,
            supported: supported.length ? supported.join(" / ") : tr("shared.identity.issue.gatewayProtoNone", "无自定义模型协议"),
            protocol: gwProtocols.join(" / ") || gw.protocol || "",
          },
        ),
      };
    }
  }
  if (draft.supplyMode === "account" && draft.accountPool) {
    if (harness && effectiveCap && !effectiveCap.identityLogin) {
      return {
        tone: "error",
        title: tr("shared.identity.issue.loginUnsupportedTitle", "基类不支持独立账号登录"),
        text: tr("shared.identity.issue.loginUnsupportedText", "引擎 {targetId} 暂不支持独立官方账号池。", {
          targetId: harness.targetId,
        }),
      };
    }
    if (harness && allAccounts) {
      const usable = allAccounts.filter(
        (acc) => acc.targetId === harness.targetId && acc.enabled !== false && acc.lastAuthState !== "logged-out",
      );
      if (usable.length === 0) {
        return {
          tone: "warn",
          title: tr("shared.identity.accountPoolEmptyWarnTitle", "该引擎账号顺序池暂无可用账号"),
          text: tr(
            "shared.identity.accountPoolEmptyWarnText",
            "请前往基类「账号池与额度」添加并登录至少 1 个官方账号，保存后即可按序自动调度。",
          ),
        };
      }
    }
    return null;
  }
  if (draft.supplyMode === "account" && draft.accountId.trim()) {
    const acc = accountsById.get(draft.accountId.trim());
    if (!acc) {
      return {
        tone: "error",
        title: tr("shared.identity.issue.accountMissingTitle", "官方账号不存在"),
        text: tr("shared.identity.issue.accountMissingText", "未找到账号「{id}」，请重新绑定官方账号。", {
          id: formatHarnessAccountIdDisplay(draft.accountId.trim(), accountsById),
        }),
      };
    }
    if (harness && acc.targetId !== harness.targetId) {
      return {
        tone: "error",
        title: tr("shared.identity.issue.accountMismatchTitle", "账号与基类引擎不匹配"),
        text: tr(
          "shared.identity.issue.accountMismatchText",
          "账号「{accountId}」属于 {accountTargetId}，与当前引擎 {harnessTargetId} 不匹配。",
          {
            accountId: formatHarnessAccountDisplayLabel(acc),
            accountTargetId: acc.targetId,
            harnessTargetId: harness.targetId,
          },
        ),
      };
    }
  }
  return null;
}

export function buildIdentityInheritanceTree(
  harnesses: readonly HarnessEntry[],
  identities: readonly IdentityWorkbenchItem[],
  filter: IdentityTreeFilter,
  resolveSupplyMode: (item: IdentityWorkbenchItem) => IdentitySupplyMode = getIdentitySupplyMode,
): IdentityWorkbenchTreeGroup[] {
  const q = filter.query.trim().toLocaleLowerCase();
  const supplyFilter = filter.supply && filter.supply.length > 0 ? new Set(filter.supply) : null;
  const originFilter = filter.origin && filter.origin.length > 0 ? new Set(filter.origin) : null;
  const tagFilter = filter.tags && filter.tags.length > 0 ? new Set(filter.tags) : null;
  const hasChildOnlyFilter = Boolean(supplyFilter || originFilter || tagFilter || filter.onlyIssues);

  const defaultByHarness = new Map<string, IdentityWorkbenchItem>();
  const childrenByHarness = new Map<string, IdentityWorkbenchItem[]>();
  const knownHarnessIds = new Set(harnesses.map((h) => h.id));
  const pendingSetupChildren: IdentityWorkbenchItem[] = [];
  const orphanChildren: IdentityWorkbenchItem[] = [];

  for (const item of identities) {
    if (item.default) {
      const hId = getIdentityParentHarnessId(item);
      if (hId) defaultByHarness.set(hId, item);
      continue;
    }
    if (isIdentityPendingSetup(item)) {
      pendingSetupChildren.push(item);
      continue;
    }
    const parentId = getIdentityParentHarnessId(item);
    if (parentId && knownHarnessIds.has(parentId)) {
      const bucket = childrenByHarness.get(parentId) ?? [];
      bucket.push(item);
      childrenByHarness.set(parentId, bucket);
    } else {
      orphanChildren.push(item);
    }
  }

  const matchesIdentity = (item: IdentityWorkbenchItem): boolean => {
    if (supplyFilter && !supplyFilter.has(resolveSupplyMode(item))) return false;
    if (originFilter && !originFilter.has(item.fromMarket ? "market" : "local")) return false;
    if (tagFilter) {
      const itemTags = new Set(readIdentityUserTags(item));
      let matched = false;
      for (const wanted of tagFilter) {
        if (itemTags.has(wanted)) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
    if (filter.onlyIssues && item.issues.length === 0) return false;
    if (!q) return true;
    const haystack = [
      item.name,
      item.id,
      item.ref.identity ?? "",
      item.harnessId ?? "",
      item.targetId ?? "",
      item.model ?? "",
      item.gatewayName ?? "",
      item.gateway ?? "",
      ...readIdentityUserTags(item),
    ]
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(q);
  };

  const matchesHarness = (h: HarnessEntry): boolean => {
    if (hasChildOnlyFilter) {
      if (originFilter) return false;
      if (filter.onlyIssues && h.available && h.granted && h.approvalState !== "changed") return false;
      if (supplyFilter && !supplyFilter.has("native")) return false;
      if (tagFilter) {
        const def = defaultByHarness.get(h.id);
        if (!def) return false;
        const defTags = new Set(readIdentityUserTags(def));
        let ok = false;
        for (const wanted of tagFilter) {
          if (defTags.has(wanted)) {
            ok = true;
            break;
          }
        }
        if (!ok) return false;
      }
    }
    if (!q) return true;
    const haystack = [h.name, h.label ?? "", h.id, h.targetId, h.entryPath].join(" ").toLocaleLowerCase();
    return haystack.includes(q);
  };

  const groups: IdentityWorkbenchTreeGroup[] = [];
  const filteredPendingSetup = pendingSetupChildren
    .filter(matchesIdentity)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  if (filteredPendingSetup.length > 0) {
    groups.push({
      harnessId: "__pending_setup__",
      harness: null,
      defaultIdentity: null,
      children: filteredPendingSetup,
      isOrphan: false,
      isPendingSetup: true,
    });
  }

  for (const harness of harnesses) {
    const rawChildren = (childrenByHarness.get(harness.id) ?? []).slice().sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    const harnessDirectMatch = matchesHarness(harness);
    const filteredChildren = q
      ? harnessDirectMatch && !hasChildOnlyFilter
        ? rawChildren
        : rawChildren.filter(matchesIdentity)
      : rawChildren.filter(matchesIdentity);

    if (harnessDirectMatch || filteredChildren.length > 0) {
      groups.push({
        harnessId: harness.id,
        harness,
        defaultIdentity: defaultByHarness.get(harness.id) ?? null,
        children: filteredChildren,
        isOrphan: false,
      });
    }
  }

  const filteredOrphans = orphanChildren
    .filter(matchesIdentity)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  if (filteredOrphans.length > 0) {
    groups.push({
      harnessId: "__orphan__",
      harness: null,
      defaultIdentity: null,
      children: filteredOrphans,
      isOrphan: true,
    });
  }

  return groups;
}

export function identityHasCombination(item: Pick<IdentityWorkbenchItem, "document" | "tools">, combinationId: string): boolean {
  if (!combinationId) return false;
  const tools = normalizeToolsList(item.document?.tools ?? item.tools);
  return tools.some((tool) => tool.kind === "combination" && tool.id === combinationId);
}

export function partitionIdentitiesForCombination(
  identities: readonly IdentityWorkbenchItem[],
  combinationId: string,
): { mounted: IdentityWorkbenchItem[]; others: IdentityWorkbenchItem[] } {
  const mounted: IdentityWorkbenchItem[] = [];
  const others: IdentityWorkbenchItem[] = [];
  for (const item of identities) {
    if (!item.default && identityHasCombination(item, combinationId)) {
      mounted.push(item);
    } else {
      others.push(item);
    }
  }
  return { mounted, others };
}

export function prioritizePreferredIdentities(
  identities: readonly IdentityWorkbenchItem[],
  preferredRefs?: readonly CoreIdentityRef[],
): { ordered: IdentityWorkbenchItem[]; preferredKeys: Set<string> } {
  const rank = new Map<string, number>();
  let nextRank = 0;
  for (const ref of preferredRefs ?? []) {
    const key = identityRefKey(ref).trim();
    if (!key || rank.has(key)) continue;
    rank.set(key, nextRank++);
  }
  if (rank.size === 0) {
    return { ordered: [...identities], preferredKeys: new Set<string>() };
  }
  const preferred: { item: IdentityWorkbenchItem; order: number }[] = [];
  const rest: IdentityWorkbenchItem[] = [];
  const preferredKeys = new Set<string>();
  for (const item of identities) {
    const key = identityRefKey(item.ref);
    const order = rank.get(key);
    if (order !== undefined) {
      preferred.push({ item, order });
      preferredKeys.add(key);
    } else {
      rest.push(item);
    }
  }
  preferred.sort((a, b) => a.order - b.order);
  return {
    ordered: [...preferred.map((entry) => entry.item), ...rest],
    preferredKeys,
  };
}

export function suggestForkedIdentityId(
  sourceId: string,
  suffix: string,
  existingIds: ReadonlySet<string>,
): string {
  const cleanPart = (raw: string, fallback: string) =>
    normalizeHikooIdInput(raw.replace(/[^a-zA-Z0-9-]+/g, "-")).slice(0, 24) || fallback;
  return slugifyHikooId(`${cleanPart(sourceId, "identity")}-${cleanPart(suffix, "combo")}`, {
    existingIds,
    maxLength: 48,
  });
}

export function formatShortDirectoryName(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return cwd.trim();
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

export function middleTruncatePath(path: string, maxLen = 44): string {
  if (!path || path.length <= maxLen) return path;
  const keepStart = Math.max(8, Math.floor((maxLen - 1) * 0.42));
  const keepEnd = Math.max(10, maxLen - 1 - keepStart);
  return `${path.slice(0, keepStart)}…${path.slice(-keepEnd)}`;
}

export type QuickLaunchTarget = DefaultTerminalApp | "native-desktop";
export type QuickLaunchPrimaryMode = "cli" | "desktop";

export type QuickLaunchCapabilities = Pick<
  HarnessCapabilities,
  "openTui" | "tuiResume" | "openDesktop" | "openDesktopDirectory"
>;

export type QuickLaunchBlockReason =
  | "handoff-resume-unsupported"
  | "pure-desktop-gateway"
  | "pure-desktop-account"
  | "terminal-platform-unsupported"
  | "engine-unsupported";

export interface QuickLaunchStateInput {
  hasTarget: boolean;
  capabilities?: QuickLaunchCapabilities | null;
  routeMode: IdentitySupplyMode;
  isHandoffResume: boolean;
  /** True only when resuming by recordId (which carries saved identity & cwd on the backend). */
  isRecordResume?: boolean;
  isCombination: boolean;
  preferredTerminal: DefaultTerminalApp;
  selectedTarget: QuickLaunchTarget;
  /** Whether the host platform supports built-in PTY terminals (false on Windows). Defaults to true. */
  embeddedTerminalSupported?: boolean;
  /** Whether at least one launchable external terminal app was detected. Defaults to true. */
  hasLaunchableExternalTerminal?: boolean;
  /** Launchable external terminal app IDs detected on this machine. When provided, uninstalled external IDs fall back to "auto". */
  availableExternalTerminalIds?: readonly ExternalTerminalAppId[];
}

export interface QuickLaunchState {
  canTui: boolean;
  canDesktop: boolean;
  primaryMode: QuickLaunchPrimaryMode | null;
  showPrimaryModeSwitch: boolean;
  desktopSelectable: boolean;
  desktopDisabledReason: "gateway" | "account" | null;
  desktopDirectorySupported: boolean;
  resolvedTarget: QuickLaunchTarget | null;
  effectiveIsDesktop: boolean;
  requiresCwd: boolean;
  showCwdField: boolean;
  canLaunch: boolean;
  blockReason: QuickLaunchBlockReason | null;
  showCombinationDesktopWarning: boolean;
  showDesktopNoDirNotice: boolean;
}

export function evaluateQuickLaunchState(input: QuickLaunchStateInput): QuickLaunchState {
  const { hasTarget, capabilities, routeMode, isHandoffResume, isCombination, preferredTerminal, selectedTarget } = input;
  const isRecordResume = input.isRecordResume ?? isHandoffResume;
  const embeddedTerminalSupported = input.embeddedTerminalSupported ?? true;
  const hasLaunchableExternalTerminal = input.hasLaunchableExternalTerminal ?? true;
  const availableExternalTerminalIds = input.availableExternalTerminalIds;
  const canUseAnyTerminal = embeddedTerminalSupported || hasLaunchableExternalTerminal;
  const isTerminalChoiceAvailable = (choice: DefaultTerminalApp): boolean => {
    if (choice === "cli-workbench") return embeddedTerminalSupported;
    if (choice === "auto") return hasLaunchableExternalTerminal;
    return !availableExternalTerminalIds || availableExternalTerminalIds.includes(choice);
  };
  const effectivePreferredTerminal: DefaultTerminalApp = isTerminalChoiceAvailable(preferredTerminal)
    ? preferredTerminal
    : hasLaunchableExternalTerminal
      ? "auto"
      : "cli-workbench";

  if (!hasTarget) {
    if (!isRecordResume) {
      return {
        canTui: false,
        canDesktop: false,
        primaryMode: null,
        showPrimaryModeSwitch: false,
        desktopSelectable: false,
        desktopDisabledReason: null,
        desktopDirectorySupported: false,
        resolvedTarget: null,
        effectiveIsDesktop: false,
        requiresCwd: false,
        showCwdField: false,
        canLaunch: false,
        blockReason: null,
        showCombinationDesktopWarning: false,
        showDesktopNoDirNotice: false,
      };
    }
    const resolvedTarget: QuickLaunchTarget | null = !canUseAnyTerminal
      ? null
      : selectedTarget !== "native-desktop" && isTerminalChoiceAvailable(selectedTarget)
        ? selectedTarget
        : effectivePreferredTerminal;
    return {
      canTui: canUseAnyTerminal,
      canDesktop: false,
      primaryMode: resolvedTarget !== null ? "cli" : null,
      showPrimaryModeSwitch: false,
      desktopSelectable: false,
      desktopDisabledReason: null,
      desktopDirectorySupported: false,
      resolvedTarget,
      effectiveIsDesktop: false,
      requiresCwd: false,
      showCwdField: false,
      canLaunch: resolvedTarget !== null,
      blockReason: resolvedTarget === null ? "terminal-platform-unsupported" : null,
      showCombinationDesktopWarning: false,
      showDesktopNoDirNotice: false,
    };
  }

  const rawCanTui = isHandoffResume ? supportsTuiResume(capabilities) : supportsTuiLaunch(capabilities);
  const canTui = rawCanTui && canUseAnyTerminal;
  const canDesktop = !isHandoffResume && supportsDesktopLaunch(capabilities);
  const showPrimaryModeSwitch = !isHandoffResume && canTui && canDesktop;
  const desktopDirectorySupported = canDesktop && supportsDesktopDirectory(capabilities);
  const desktopDisabledReason: "gateway" | "account" | null =
    canDesktop && routeMode !== "native" ? routeMode : null;
  const desktopSelectable = canDesktop && desktopDisabledReason === null;

  const defaultTarget: QuickLaunchTarget | null = canTui
    ? effectivePreferredTerminal
    : desktopSelectable
      ? "native-desktop"
      : null;

  let resolvedTarget: QuickLaunchTarget | null;
  if (selectedTarget === "native-desktop" && desktopSelectable) {
    resolvedTarget = "native-desktop";
  } else if (
    selectedTarget !== "native-desktop" &&
    canTui &&
    isTerminalChoiceAvailable(selectedTarget)
  ) {
    resolvedTarget = selectedTarget;
  } else {
    resolvedTarget = defaultTarget;
  }

  const effectiveIsDesktop = resolvedTarget === "native-desktop";
  const primaryMode: QuickLaunchPrimaryMode | null =
    resolvedTarget === null ? null : effectiveIsDesktop ? "desktop" : "cli";
  const canLaunch = resolvedTarget !== null;

  let blockReason: QuickLaunchBlockReason | null = null;
  if (!canLaunch) {
    if (rawCanTui && !canUseAnyTerminal) blockReason = "terminal-platform-unsupported";
    else if (isHandoffResume) blockReason = "handoff-resume-unsupported";
    else if (desktopDisabledReason === "gateway") blockReason = "pure-desktop-gateway";
    else if (desktopDisabledReason === "account") blockReason = "pure-desktop-account";
    else blockReason = "engine-unsupported";
  }

  const showCwdField = !isRecordResume && canLaunch && (!effectiveIsDesktop || desktopDirectorySupported);
  const requiresCwd = !isRecordResume && canLaunch && !effectiveIsDesktop;
  const showDesktopNoDirNotice = canLaunch && effectiveIsDesktop && !desktopDirectorySupported;
  const showCombinationDesktopWarning = isCombination && canLaunch && effectiveIsDesktop;

  return {
    canTui,
    canDesktop,
    primaryMode,
    showPrimaryModeSwitch,
    desktopSelectable,
    desktopDisabledReason,
    desktopDirectorySupported,
    resolvedTarget,
    effectiveIsDesktop,
    requiresCwd,
    showCwdField,
    canLaunch,
    blockReason,
    showCombinationDesktopWarning,
    showDesktopNoDirNotice,
  };
}

export function formatDesktopLaunchNotice(result: {
  cwd?: string;
  directoryApplied?: boolean;
}): { tone: "ok" | "info"; text: string } {
  if (result.directoryApplied === false) {
    return {
      tone: "info",
      text: tr(
        "shared.launch.desktopOpenedNoDirNotice",
        "已在原生桌面端唤起主窗口（该桌面端不支持直接按目录打开）。",
      ),
    };
  }
  if (result.cwd && result.directoryApplied === true) {
    return {
      tone: "ok",
      text: tr("shared.launch.desktopOpenedWithDirNotice", "已在原生桌面端打开目录：{cwd}", {
        cwd: result.cwd,
      }),
    };
  }
  return {
    tone: "ok",
    text: tr("shared.identity.desktopOpened", "已在原生桌面端打开。"),
  };
}

export type QuickLaunchRpcRequest =
  | { method: "sessions.openTui"; params: WorkbenchOpenTuiInput }
  | { method: "sessions.openTuiExternal"; params: ExternalOpenTuiInput }
  | { method: "locations.openDesktop"; params: CoreIdentityRef & { cwd?: string } };

export interface BuildQuickLaunchRequestInput {
  terminalApp: QuickLaunchTarget;
  targetRef: CoreIdentityRef;
  cwd?: string;
  recordId?: string | null;
  nativeSessionId?: string | null;
  pinnedSupplyId?: string | null;
  supportsDesktopDirectory?: boolean;
  workspaceIsolation?: boolean;
}

export function resolveHandoffResumeIds(input: {
  mode: "identity" | "combination" | "workspace" | "handoff";
  lockedIdentity?: CoreIdentityRef | null;
  targetRef: CoreIdentityRef;
  recordId?: string | null;
  nativeSessionId?: string | null;
}): { recordId?: string; nativeSessionId?: string } {
  if (input.mode !== "handoff") return {};
  if (input.lockedIdentity && identityRefKey(input.lockedIdentity) !== identityRefKey(input.targetRef)) return {};
  const trimmedRecordId = input.recordId?.trim();
  if (trimmedRecordId) return { recordId: trimmedRecordId };
  const trimmedNativeId = input.nativeSessionId?.trim();
  return trimmedNativeId ? { nativeSessionId: trimmedNativeId } : {};
}

export function buildQuickLaunchRequest(input: BuildQuickLaunchRequestInput): QuickLaunchRpcRequest {
  if (input.terminalApp === "native-desktop") {
    const trimmedCwd = input.cwd?.trim();
    const includeCwd = Boolean(trimmedCwd) && input.supportsDesktopDirectory !== false;
    return {
      method: "locations.openDesktop",
      params: {
        ...input.targetRef,
        ...(includeCwd && trimmedCwd ? { cwd: trimmedCwd } : {}),
      },
    };
  }
  const trimmedRecordId = input.recordId?.trim();
  if (trimmedRecordId) {
    return input.terminalApp === "cli-workbench"
      ? { method: "sessions.openTui", params: { surface: "workbench", recordId: trimmedRecordId } }
      : { method: "sessions.openTuiExternal", params: { terminalApp: input.terminalApp, recordId: trimmedRecordId } };
  }
  const trimmedCwd = (input.cwd ?? "").trim();
  const trimmedNativeId = input.nativeSessionId?.trim();
  const trimmedPinnedSupplyId = input.pinnedSupplyId?.trim();
  const launchTarget = {
    ...input.targetRef,
    cwd: trimmedCwd,
    ...(trimmedNativeId ? { nativeSessionId: trimmedNativeId } : {}),
    ...(trimmedPinnedSupplyId ? { pinnedSupplyId: trimmedPinnedSupplyId } : {}),
    ...(input.workspaceIsolation === true ? { workspaceIsolation: true } : {}),
  };
  return input.terminalApp === "cli-workbench"
    ? { method: "sessions.openTui", params: { surface: "workbench", ...launchTarget } }
    : { method: "sessions.openTuiExternal", params: { terminalApp: input.terminalApp, ...launchTarget } };
}

export interface IdentityCoreSpecItem {
  key: "provider" | "model" | "effort" | "context";
  label: string;
  value: string;
  subtext?: string;
  badge?: string;
  mono?: boolean;
  muted?: boolean;
  tooltip?: string;
}

export interface InheritedContextWindowResolution {
  tokens: number;
  source: InheritedContextWindowSource;
}

function findGatewayModelMapping(
  gateway: IdentityGatewaySummary,
  modelId: string,
  supportedProtocols?: readonly GatewayProtocol[],
): { contextLength?: number; requestModel?: string } | undefined {
  const matchInList = (
    list?: ReadonlyArray<{ id: string; requestModel?: string; contextLength?: number }>,
  ): { contextLength?: number; requestModel?: string } | undefined => {
    if (!list?.length) return undefined;
    const hit =
      list.find((m) => m.id === modelId) ??
      list.find((m) => m.requestModel === modelId);
    if (!hit) return undefined;
    return {
      contextLength: validPositiveInt(hit.contextLength),
      requestModel: hit.requestModel?.trim() || undefined,
    };
  };

  if (gateway.entryKind === "group") {
    return matchInList(gateway.aggregatedModels) ?? matchInList(gateway.models);
  }

  if (gateway.endpoints && gateway.entryKind !== "external") {
    const enabled = getGatewayNativeProtocolsUi(gateway);
    const supportedSet = supportedProtocols?.length ? new Set(supportedProtocols) : null;
    const ordered = supportedSet
      ? [...enabled.filter((p) => supportedSet.has(p)), ...enabled.filter((p) => !supportedSet.has(p))]
      : enabled;
    for (const protocol of ordered) {
      const ep = gateway.endpoints[protocol];
      const list = ep?.models ?? (protocol === gateway.protocol ? gateway.models : undefined);
      const hit = matchInList(list);
      if (hit) return hit;
      if (ep?.defaultModel === modelId) return {};
    }
    return undefined;
  }

  return matchInList(gateway.models);
}

export function resolveInheritedContextWindow(input: {
  effectiveModel?: string;
  supplyMode: IdentitySupplyMode;
  gateway?: IdentityGatewaySummary | null;
  supportedProtocols?: readonly GatewayProtocol[];
  candidates?: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
}): InheritedContextWindowResolution | undefined {
  const model = input.effectiveModel?.trim() || undefined;
  let mappedRequestModel: string | undefined;

  if (model) {
    if (input.supplyMode === "gateway" && input.gateway) {
      const mapping = findGatewayModelMapping(input.gateway, model, input.supportedProtocols);
      let gatewayTokens = mapping?.contextLength;
      mappedRequestModel = mapping?.requestModel;
      if (mapping === undefined && input.candidates?.length) {
        const candidate =
          input.candidates.find((c) => c.id === model) ??
          input.candidates.find((c) => c.requestModel === model);
        gatewayTokens = validPositiveInt(candidate?.contextLength);
        if (candidate?.requestModel) mappedRequestModel = candidate.requestModel;
      }
      if (gatewayTokens !== undefined) {
        return { tokens: gatewayTokens, source: "gateway" };
      }
    } else {
      const discoveredList =
        input.discovered && !("degraded" in input.discovered) ? input.discovered.models : undefined;
      const fromDiscovered = validPositiveInt(discoveredList?.find((m) => m.id === model)?.contextWindowTokens);
      const fromCandidate = validPositiveInt(input.candidates?.find((c) => c.id === model)?.contextWindowTokens);
      const nativeTokens = fromDiscovered ?? fromCandidate;
      if (nativeTokens !== undefined) {
        return { tokens: nativeTokens, source: "native" };
      }
    }
  }

  const staticTokens =
    (mappedRequestModel ? resolveModelContextWindow(mappedRequestModel) : undefined) ??
    (model && model !== mappedRequestModel ? resolveModelContextWindow(model) : undefined);
  return staticTokens !== undefined ? { tokens: staticTokens, source: "static" } : undefined;
}

export function resolveEffectiveContextSpec(input: {
  effectiveModel?: string;
  supplyMode: IdentitySupplyMode;
  gateway?: IdentityGatewaySummary | null;
  supportedProtocols?: readonly GatewayProtocol[];
  candidates?: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  explicitContextWindowTokens?: number;
  supportsContextWindowOverride?: boolean;
}): IdentityCoreSpecItem {
  const label = tr("shared.identity.specs.context", "上下文大小");
  const explicitOverride =
    input.supportsContextWindowOverride === true
      ? validPositiveInt(input.explicitContextWindowTokens)
      : undefined;

  if (explicitOverride !== undefined) {
    const formatted = formatContextWindowTokens(explicitOverride);
    if (formatted) {
      return {
        key: "context",
        label,
        value: formatted,
        badge: tr("shared.identity.specs.overrideTag", "覆写"),
        mono: true,
        tooltip: `${formatted} (${explicitOverride.toLocaleString("en-US")} tokens)`,
      };
    }
  }

  const resolvedTokens = resolveInheritedContextWindow(input)?.tokens;
  const formatted = formatContextWindowTokens(resolvedTokens);
  if (formatted && resolvedTokens !== undefined) {
    return {
      key: "context",
      label,
      value: formatted,
      mono: true,
      tooltip: `${formatted} (${resolvedTokens.toLocaleString("en-US")} tokens)`,
    };
  }

  const undeclared = tr("shared.identity.specs.contextUndeclared", "未声明");
  const followDefault = tr("shared.identity.specs.contextFollowDefault", "跟随模型默认");
  return {
    key: "context",
    label,
    value: undeclared,
    subtext: followDefault,
    muted: true,
    tooltip: tr("shared.identity.specs.contextUndeclaredFull", "未声明 / 跟随模型默认"),
  };
}

export function resolveDerivedCoreSpecs(input: {
  draft: Pick<IdentityDraft, "supplyMode" | "gateway" | "accountId" | "model" | "reasoningEffort" | "harness"> & {
    accountPool?: boolean;
    contextWindowTokens?: string;
  };
  engineName: string;
  gateway?: IdentityGatewaySummary | null;
  account?: HarnessAccountSummary | null;
  poolActiveAccount?: HarnessAccountSummary | null;
  poolExhausted?: boolean;
  poolUnavailable?: boolean;
  candidates: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  harnessDefaultModel?: string;
  harnessDefaultEffort?: string;
  supplyProviderOverride?: { value: string; sub?: string; muted?: boolean } | null;
  lockedModelId?: string | null;
}): readonly IdentityCoreSpecItem[] {
  const {
    draft,
    engineName,
    gateway,
    account,
    poolActiveAccount,
    poolExhausted,
    poolUnavailable,
    candidates,
    discovered,
    capabilities,
    harnessDefaultModel,
    harnessDefaultEffort,
    supplyProviderOverride,
    lockedModelId,
  } = input;

  // 1. Provider
  let providerSpec: IdentityCoreSpecItem;
  if (supplyProviderOverride) {
    providerSpec = {
      key: "provider",
      label: tr("shared.identity.specs.provider", "供应商"),
      value: supplyProviderOverride.value,
      ...(supplyProviderOverride.sub ? { sub: supplyProviderOverride.sub } : {}),
      ...(supplyProviderOverride.muted ? { muted: true } : {}),
    };
  } else if (draft.supplyMode === "gateway") {
    const gwName = gateway?.name?.trim() || draft.gateway.trim();
    providerSpec = gwName
      ? {
          key: "provider",
          label: tr("shared.identity.specs.provider", "供应商"),
          value: tr("shared.identity.specs.providerGateway", "网关 · {name}", { name: gwName }),
        }
      : {
          key: "provider",
          label: tr("shared.identity.specs.provider", "供应商"),
          value: tr("shared.identity.specs.providerGatewayUnset", "网关 · 未选择"),
          muted: true,
        };
  } else if (draft.supplyMode === "account") {
    if (draft.accountPool) {
      providerSpec = poolActiveAccount
        ? {
            key: "provider",
            label: tr("shared.identity.specs.provider", "供应商"),
            value: tr("shared.identity.specs.providerAccountPoolActive", "顺序池 · #{rank} {name}", {
              rank: poolActiveAccount.rank ?? 1,
              name: formatHarnessAccountDisplayLabel(poolActiveAccount),
            }),
          }
        : poolExhausted
          ? {
              key: "provider",
              label: tr("shared.identity.specs.provider", "供应商"),
              value: tr("shared.identity.specs.providerAccountPoolExhausted", "顺序池 · 已耗尽"),
              muted: true,
            }
          : poolUnavailable
            ? {
                key: "provider",
                label: tr("shared.identity.specs.provider", "供应商"),
                value: tr("shared.identity.specs.providerAccountPoolUnavailable", "顺序池 · 暂无可用"),
                muted: true,
              }
            : {
                key: "provider",
                label: tr("shared.identity.specs.provider", "供应商"),
                value: tr("shared.identity.specs.providerAccountPool", "官方账号顺序池"),
              };
    } else {
      const accName = account
        ? formatHarnessAccountDisplayLabel(account)
        : formatHarnessAccountIdDisplay(draft.accountId.trim(), new Map());
      providerSpec = accName
        ? {
            key: "provider",
            label: tr("shared.identity.specs.provider", "供应商"),
            value: tr("shared.identity.specs.providerAccount", "官方账号 · {name}", { name: accName }),
          }
        : {
            key: "provider",
            label: tr("shared.identity.specs.provider", "供应商"),
            value: tr("shared.identity.specs.providerAccountUnset", "官方账号 · 未绑定"),
            muted: true,
          };
    }
  } else {
    providerSpec = {
      key: "provider",
      label: tr("shared.identity.specs.provider", "供应商"),
      value: tr("shared.identity.specs.providerNative", "引擎原生 · {name}", { name: engineName }),
    };
  }

  // 2. Model
  const lockedModel = lockedModelId?.trim() ?? "";
  const explicitModel = draft.model.trim();
  const gatewayDefaultModel =
    draft.supplyMode === "gateway"
      ? resolvePreferredGatewayDefaultModel(gateway, capabilities?.supportedModelProtocols)
      : undefined;
  const { inheritedBaseModel, inheritedBaseEffort } = resolveDerivedInheritedBaseDefaults({
    supplyMode: draft.supplyMode,
    harnessDefaultModel,
    harnessDefaultEffort,
  });
  const uniqueDiscoveredModel =
    draft.supplyMode !== "gateway" && candidates.length === 1 ? candidates[0]?.id.trim() : undefined;
  const effectiveModel =
    lockedModel || explicitModel || gatewayDefaultModel || inheritedBaseModel || uniqueDiscoveredModel || undefined;
  const inheritedTag = tr("shared.identity.specs.inheritedTag", "继承");

  const modelSpec: IdentityCoreSpecItem = lockedModel
    ? {
        key: "model",
        label: tr("shared.identity.specs.model", "模型"),
        value: lockedModel,
        badge: tr("shared.supplyPool.lockedTag", "锁模"),
        mono: true,
      }
    : explicitModel
      ? {
          key: "model",
          label: tr("shared.identity.specs.model", "模型"),
          value: explicitModel,
          mono: true,
        }
      : effectiveModel
        ? {
            key: "model",
            label: tr("shared.identity.specs.model", "模型"),
            value: effectiveModel,
            badge: inheritedTag,
            mono: true,
          }
        : {
            key: "model",
            label: tr("shared.identity.specs.model", "模型"),
            value: tr("shared.identity.specs.engineDefault", "引擎默认"),
            badge: inheritedTag,
            muted: true,
          };

  // 3. Reasoning effort
  const explicitEffort = draft.reasoningEffort.trim();
  const effortState = resolveReasoningEffortOptions({
    model: effectiveModel ?? "",
    candidates,
    discovered,
    capabilities,
    currentValue: explicitEffort,
  });
  const effortSpec: IdentityCoreSpecItem =
    effortState.mode === "unsupported"
      ? {
          key: "effort",
          label: tr("shared.identity.specs.effort", "思考程度"),
          value: tr("shared.identity.specs.unsupported", "不支持"),
          muted: true,
        }
      : explicitEffort
        ? {
            key: "effort",
            label: tr("shared.identity.specs.effort", "思考程度"),
            value: explicitEffort,
            mono: true,
          }
        : inheritedBaseEffort &&
            (effortState.mode === "freeform" || effortState.supported.includes(inheritedBaseEffort))
          ? {
              key: "effort",
              label: tr("shared.identity.specs.effort", "思考程度"),
              value: inheritedBaseEffort,
              badge: inheritedTag,
              mono: true,
            }
          : {
              key: "effort",
              label: tr("shared.identity.specs.effort", "思考程度"),
              value: tr("shared.identity.specs.engineDefault", "引擎默认"),
              muted: true,
            };

  // 4. Context window (explicit override > gateway/discovered > static table)
  const parsedContext = parseContextWindowTokensInput(draft.contextWindowTokens ?? "");
  const contextSpec = resolveEffectiveContextSpec({
    effectiveModel,
    supplyMode: draft.supplyMode,
    gateway,
    supportedProtocols: capabilities?.supportedModelProtocols,
    candidates,
    discovered,
    explicitContextWindowTokens: parsedContext.kind === "valid" ? parsedContext.tokens : undefined,
    supportsContextWindowOverride: capabilities?.contextWindowOverride === true,
  });

  return [providerSpec, modelSpec, effortSpec, contextSpec];
}

export function resolveBaseCoreSpecs(input: {
  engineName: string;
  candidates?: readonly ModelCandidateItem[];
  discovered?: HarnessesListModelsResult | null;
  capabilities?: ModelEffortCapabilities | null;
  defaultModel?: string;
  defaultReasoningEffort?: string;
}): readonly IdentityCoreSpecItem[] {
  const { engineName, candidates = [], discovered, capabilities, defaultModel, defaultReasoningEffort } = input;

  const providerSpec: IdentityCoreSpecItem = {
    key: "provider",
    label: tr("shared.identity.specs.provider", "供应商"),
    value: tr("shared.identity.specs.providerNative", "引擎原生 · {name}", { name: engineName }),
  };

  const explicitDefaultModel = defaultModel?.trim() || undefined;
  const uniqueModel = candidates.length === 1 ? candidates[0]?.id.trim() : undefined;
  const effectiveModel = explicitDefaultModel || uniqueModel;
  const modelSpec: IdentityCoreSpecItem = effectiveModel
    ? {
        key: "model",
        label: tr("shared.identity.specs.model", "模型"),
        value: effectiveModel,
        mono: true,
      }
    : {
        key: "model",
        label: tr("shared.identity.specs.model", "模型"),
        value: tr("shared.identity.specs.engineDefault", "引擎默认"),
        muted: true,
      };

  const explicitDefaultEffort = defaultReasoningEffort?.trim() || "";
  const effortState = resolveReasoningEffortOptions({
    model: effectiveModel ?? "",
    candidates,
    discovered,
    capabilities,
    currentValue: explicitDefaultEffort,
  });
  const effortSpec: IdentityCoreSpecItem =
    effortState.mode === "unsupported"
      ? {
          key: "effort",
          label: tr("shared.identity.specs.effort", "思考程度"),
          value: tr("shared.identity.specs.unsupported", "不支持"),
          muted: true,
        }
      : explicitDefaultEffort
        ? {
            key: "effort",
            label: tr("shared.identity.specs.effort", "思考程度"),
            value: explicitDefaultEffort,
            mono: true,
          }
        : {
            key: "effort",
            label: tr("shared.identity.specs.effort", "思考程度"),
            value: tr("shared.identity.specs.engineDefault", "引擎默认"),
            muted: true,
          };

  const contextSpec = resolveEffectiveContextSpec({
    effectiveModel,
    supplyMode: "native",
    candidates,
    discovered,
  });

  return [providerSpec, modelSpec, effortSpec, contextSpec];
}

export interface CrossGatewayFillSuggestion {
  gatewayId: string;
  gatewayName: string;
  harnessId: string;
  harnessName: string;
  model: string;
  recommendedEffort?: string;
  reasoningEffort?: string;
  effortClamped: boolean;
  effortUnsupported?: boolean;
}

export interface FindCrossGatewayFillInput {
  recommendedModel?: string | null;
  recommendedHarness?: string | null;
  recommendedEffort?: string | null;
  gateways: readonly IdentityGatewaySummary[];
  harnesses: readonly HarnessEntry[];
  adaptersByTarget?: ReadonlyMap<string, Pick<HarnessAdapterSummary, "capabilities"> & { displayName?: string }> | null;
  adapterCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  harnessCapabilities?: Readonly<Record<string, Partial<HarnessCapabilities>>> | null;
  gatewayQuotasById?: ReadonlyMap<string, UnifiedQuotaSnapshot> | null;
  discoveredModelsByHarness?: ReadonlyMap<string, HarnessesListModelsResult> | null;
}

function gatewayKindRank(kind: "provider" | "group" | "external"): number {
  if (kind === "group") return 2;
  if (kind === "provider") return 1;
  return 0;
}

function resolveGatewayDeclaredProtocols(gw: IdentityGatewaySummary): GatewayProtocol[] {
  const seen = new Set<GatewayProtocol>();
  const out: GatewayProtocol[] = [];
  const add = (p?: GatewayProtocol) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  for (const p of gw.protocols ?? []) add(p);
  for (const p of gw.nativeProtocols ?? []) add(p);
  add(gw.protocol);
  for (const [proto, ep] of Object.entries(gw.endpoints ?? {})) {
    if (ep && ep.enabled !== false) add(proto as GatewayProtocol);
  }
  return out;
}

function findBestDiscoveredModel(
  discovered: HarnessesListModelsResult | undefined,
  expected: ReturnType<typeof normalizeModelKey>,
): { reasoningEfforts?: readonly string[] } | undefined {
  if (!discovered || "degraded" in discovered || !expected) return undefined;
  let bareMatch: { reasoningEfforts?: readonly string[] } | undefined;
  for (const m of discovered.models) {
    const score = matchNormalizedModelKey(expected, m.id);
    if (score === 2) return m;
    if (score === 1 && !bareMatch) bareMatch = m;
  }
  return bareMatch;
}

/**
 * Scans locally available gateways and authorized compatible harnesses to return the top-ranked
 * same-model cross-gateway fill suggestion (Contract A + Contract B) for a pending-setup identity.
 * Relies strictly on observable catalog signals without restricting manual selection of any
 * gateway, engine, or substitute model in the form.
 */
export function findCrossGatewayFillSuggestion(
  input: FindCrossGatewayFillInput,
): CrossGatewayFillSuggestion | null {
  const expected = normalizeModelKey(input.recommendedModel);
  if (!expected) return null;

  const availableHarnesses = input.harnesses.filter(
    (h) => h.available === true && h.granted !== false,
  );
  if (availableHarnesses.length === 0) return null;

  const recHarnessTarget = input.recommendedHarness?.trim() || "";
  const recEffort = input.recommendedEffort?.trim() || undefined;
  const rows: Array<{
    suggestion: CrossGatewayFillSuggestion;
    authError: boolean;
    modelScore: 1 | 2;
    sameEngine: boolean;
    nativeProtocolMatch: boolean;
    kindRank: number;
  }> = [];

  for (const gw of input.gateways) {
    const gwEntryKind: "provider" | "group" | "external" = gw.entryKind ?? "provider";
    if (gwEntryKind === "group" && gw.routeCount !== undefined && gw.routeCount <= 0) continue;

    const gwProtocols = resolveGatewayDeclaredProtocols(gw);
    if (gwProtocols.length === 0) continue;

    const candidates = extractGatewayModelCandidates(gw);
    let bestModel: { item: ModelCandidateItem; score: 1 | 2 } | undefined;
    for (const item of candidates) {
      const score = matchNormalizedModelKey(expected, item.id);
      if (score === 0) continue;
      if (
        !bestModel ||
        score > bestModel.score ||
        (score === bestModel.score && item.id.localeCompare(bestModel.item.id) < 0)
      ) {
        bestModel = { item, score };
      }
    }
    if (!bestModel) continue;

    const modelProtocols = bestModel.item.protocols?.length
      ? bestModel.item.protocols
      : bestModel.item.protocol
        ? [bestModel.item.protocol]
        : getGatewayNativeProtocolsUi(gw);
    const authError = input.gatewayQuotasById?.get(gw.id)?.errorKind === "auth";
    const modelKey = normalizeModelKey(bestModel.item.id) ?? expected;

    for (const harness of availableHarnesses) {
      const caps = resolveEffectiveHarnessCapabilities({
        harnessId: harness.id,
        targetId: harness.targetId,
        harness,
        harnessCapabilities: input.harnessCapabilities,
        adapterCapabilities: input.adapterCapabilities,
        adaptersByTarget: input.adaptersByTarget,
      });
      if (caps?.modelOverride === false) continue;
      const supportedProtocols = caps?.supportedModelProtocols;
      if (!supportedProtocols?.length) continue;
      if (!gwProtocols.some((proto) => supportedProtocols.includes(proto))) continue;

      const nativeProtocolMatch = modelProtocols.some((proto) => supportedProtocols.includes(proto));
      const discovered = input.discoveredModelsByHarness?.get(harness.id);
      const discoveredModel =
        findBestDiscoveredModel(discovered, modelKey) ??
        findBestDiscoveredModel(discovered, expected);
      const modelEfforts =
        bestModel.item.reasoningEfforts !== undefined
          ? bestModel.item.reasoningEfforts
          : discoveredModel?.reasoningEfforts !== undefined
            ? discoveredModel.reasoningEfforts
            : discovered && !("degraded" in discovered)
              ? discovered.reasoningEfforts
              : undefined;
      const effectiveEfforts = intersectReasoningEfforts(modelEfforts, caps?.reasoningEfforts);
      const clamped = clampReasoningEffort(recEffort, effectiveEfforts);

      const adapterDisplayName = input.adaptersByTarget?.get(harness.targetId)?.displayName?.trim();
      const rawHarnessName = harness.name?.trim();
      const harnessName =
        rawHarnessName && rawHarnessName !== harness.id && rawHarnessName !== harness.targetId
          ? rawHarnessName
          : adapterDisplayName || rawHarnessName || harness.id;

      rows.push({
        authError,
        modelScore: bestModel.score,
        sameEngine: Boolean(recHarnessTarget && harness.targetId === recHarnessTarget),
        nativeProtocolMatch,
        kindRank: gatewayKindRank(gwEntryKind),
        suggestion: {
          gatewayId: gw.id,
          gatewayName: gw.name || gw.id,
          harnessId: harness.id,
          harnessName,
          model: bestModel.item.id,
          ...(recEffort ? { recommendedEffort: recEffort } : {}),
          ...(clamped.value ? { reasoningEffort: clamped.value } : {}),
          effortClamped: clamped.clamped,
          ...(clamped.reason === "unsupported-empty" ? { effortUnsupported: true } : {}),
        },
      });
    }
  }

  rows.sort((a, b) => {
    if (a.authError !== b.authError) return a.authError ? 1 : -1;
    if (a.modelScore !== b.modelScore) return b.modelScore - a.modelScore;
    if (a.sameEngine !== b.sameEngine) return a.sameEngine ? -1 : 1;
    if (a.nativeProtocolMatch !== b.nativeProtocolMatch) return a.nativeProtocolMatch ? -1 : 1;
    const aExactEffort = Boolean(a.suggestion.reasoningEffort && !a.suggestion.effortClamped);
    const bExactEffort = Boolean(b.suggestion.reasoningEffort && !b.suggestion.effortClamped);
    if (aExactEffort !== bExactEffort) return aExactEffort ? -1 : 1;
    if (a.kindRank !== b.kindRank) return b.kindRank - a.kindRank;
    return (
      a.suggestion.gatewayId.localeCompare(b.suggestion.gatewayId) ||
      a.suggestion.harnessId.localeCompare(b.suggestion.harnessId)
    );
  });

  return rows[0]?.suggestion ?? null;
}
