import {
  buildTrustForApp,
  type BuildTrust,
  type HostMcpStaleStatus,
  type PluginHotUpdateBlockReason,
  type PluginHotUpdateItemPhase,
  type PluginHotUpdateItemStatus,
  type PluginHotUpdateRollbackNotice,
  type PluginHotUpdateRollbackReason,
  type PluginHotUpdateState,
  type UpdateCenterMarketBatchResult,
  type UpdateCenterMarketItem,
  type UpdateCenterMarketManualReason,
  type UpdateCenterMarketSingleResult,
  type UpdateCenterMarketSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import { isSafeHttpsUrl } from "@hikoo-core/ai-weaver-ui/react";
import { SHELL_SLOTS, slotTitle } from "./types.js";

export type {
  BuildTrust,
  HostMcpStaleStatus,
  PluginHotUpdateBlockReason,
  PluginHotUpdateItemPhase,
  PluginHotUpdateItemStatus,
  PluginHotUpdateRollbackNotice,
  PluginHotUpdateRollbackReason,
  PluginHotUpdateState,
  UpdateCenterMarketBatchResult,
  UpdateCenterMarketItem,
  UpdateCenterMarketManualReason,
  UpdateCenterMarketSingleResult,
  UpdateCenterMarketSnapshot,
};

const VALID_BUILD_TRUST_REASONS: ReadonlySet<BuildTrust["reason"]> = new Set([
  "official",
  "unpackaged",
  "ephemeral-key",
  "missing-key",
  "third-party-key",
  "macos-signature-untrusted",
]);

export function normalizeBuildTrust(raw: unknown): BuildTrust | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.reason !== "string" || !VALID_BUILD_TRUST_REASONS.has(rec.reason as BuildTrust["reason"])) {
    return null;
  }
  const fallback = buildTrustForApp("hikoo", rec.reason as BuildTrust["reason"]);
  return {
    reason: fallback.reason,
    repositoryUrl:
      typeof rec.repositoryUrl === "string" && isSafeHttpsUrl(rec.repositoryUrl)
        ? rec.repositoryUrl.trim()
        : fallback.repositoryUrl,
    releasesUrl:
      typeof rec.releasesUrl === "string" && isSafeHttpsUrl(rec.releasesUrl)
        ? rec.releasesUrl.trim()
        : fallback.releasesUrl,
  };
}

export function isUnofficialBuildTrust(
  trust: BuildTrust | null | undefined,
): trust is BuildTrust {
  return Boolean(trust && trust.reason !== "official");
}

export function formatUnofficialBuildWarning(): string {
  return tr(
    "sky.update.unofficialWarning",
    "你当前的版本不是官方版本，无法自动更新。请确认你的来源是否保障，避免出现配置信息被窃取的情况。",
  );
}

export function isHotUpdateSignatureError(errorCode?: string): boolean {
  return (
    errorCode === "PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID" ||
    errorCode === "PLUGIN_SIGNATURE_INVALID"
  );
}

export function formatHotUpdateFailureCopy(errorCode?: string): string {
  if (errorCode === "PLUGIN_HOT_UPDATE_MANIFEST_SIGNATURE_INVALID") {
    return tr(
      "sky.hotUpdate.manifestSignatureError",
      "官方插件更新清单签名校验未通过，已中止热更新（非网络问题）。请确认客户端来源为官方版本后再试。",
    );
  }
  if (errorCode === "PLUGIN_SIGNATURE_INVALID") {
    return tr(
      "sky.hotUpdate.packageSignatureError",
      "官方插件安装包签名校验未通过，已拒绝安装（非网络问题）。请确认客户端与插件来源为官方版本。",
    );
  }
  if (errorCode === "UNOFFICIAL_BUILD") {
    return tr(
      "sky.hotUpdate.unofficialBlocked",
      "当前为非官方构建，不支持官方插件自动热更新。请前往官方仓库获取正式版本。",
    );
  }
  return tr(
    "sky.hotUpdate.checkError",
    "检查官方插件热更新失败，请检查网络连接或代理设置后重试。",
  );
}

export interface DesktopUpdateCheckError {
  error?: string;
  downloadPageUrl?: string;
}

export interface ShellUpdateState {
  status: "update-available" | "update-required";
  channel?: string;
  version?: string;
  sha256?: string;
  notesMd?: string;
  minSupportedVersion?: string;
  downloadPageUrl?: string;
  githubReleaseUrl?: string;
  downloadState: "idle" | "downloading" | "verified" | "error";
  downloadedBytes: number;
  totalBytes: number;
  downloadError?: string;
  installState: "idle" | "installing" | "error";
  installError?: string;
  canAutoInstall?: boolean;
  installFormat?: string;
  manualChannelUpgradeOnly?: boolean;
}

export interface PluginHotUpdateChromeModel {
  phase: "ready" | "queued" | "applying" | "rollback";
  count: number;
  summary: string;
}

export function normalizeHostMcpStaleItems(raw: unknown): HostMcpStaleStatus[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? (raw as { items: unknown[] }).items
      : null;
  if (!list) return [];
  const seen = new Set<string>();
  const stale: HostMcpStaleStatus[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Partial<HostMcpStaleStatus>;
    if (item.stale !== true || typeof item.targetId !== "string" || !item.targetId.trim()) continue;
    if (seen.has(item.targetId)) continue;
    seen.add(item.targetId);
    stale.push(item as HostMcpStaleStatus);
  }
  return stale;
}

export function normalizeUpdateCenterMarketSnapshot(raw: unknown): UpdateCenterMarketSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<UpdateCenterMarketSnapshot>;
  if (!Array.isArray(candidate.items)) return null;
  return {
    items: candidate.items.filter(
      (item): item is UpdateCenterMarketItem =>
        Boolean(item && typeof item === "object" && typeof item.localId === "string" && typeof item.marketId === "string"),
    ),
    ...(candidate.catalogUnavailable === true ? { catalogUnavailable: true } : {}),
    ...(typeof candidate.checkedAt === "string" ? { checkedAt: candidate.checkedAt } : {}),
  };
}

export function countSafeBatchMarketItems(snapshot: UpdateCenterMarketSnapshot | null): number {
  if (!snapshot) return 0;
  return snapshot.items.filter((item) => !item.modified && item.batchEligible).length;
}

export function formatMarketAdoptedTypeLabel(type: string): string {
  switch (type) {
    case "skill": return tr("sky.updateCenter.typeSkill", "技能");
    case "mcp": return tr("sky.updateCenter.typeMcp", "MCP");
    case "identity_template": return tr("sky.updateCenter.typeIdentity", "身份模板");
    case "group_template": return tr("sky.updateCenter.typeGroup", "项目组模板");
    case "secretary_template": return tr("sky.updateCenter.typeSecretary", "秘书模板");
    case "provider_preset": return tr("sky.updateCenter.typeProvider", "模型商预设");
    default: return tr("sky.updateCenter.typeOther", "扩展");
  }
}

export function resolveHotUpdatePluginTitle(pluginId: string, providedTitle?: string): string {
  const slot = SHELL_SLOTS.find(
    (entry) => entry.pluginId === pluginId && (!entry.section || entry.section === "chat"),
  );
  if (slot) return slotTitle(slot);
  if (pluginId === "hikoo.evaluation") return tr("sky.slot.evaluation.title", "评测");
  const trimmed = providedTitle?.trim();
  return trimmed || pluginId;
}

export function formatHotUpdateBlockReason(reason: PluginHotUpdateBlockReason): string {
  switch (reason) {
    case "active-turn": return tr("sky.hotUpdate.blockActiveTurn", "有进行中的对话回合");
    case "opening-session": return tr("sky.hotUpdate.blockOpeningSession", "会话正在启动");
    case "active-session": return tr("sky.hotUpdate.blockActiveSession", "存在活跃会话");
    case "in-flight-rpc": return tr("sky.hotUpdate.blockInFlightRpc", "有进行中的插件调用");
    case "gateway-busy": return tr("sky.hotUpdate.blockGatewayBusy", "网关有在途请求或活跃租约");
    case "active-terminal": return tr("sky.hotUpdate.blockActiveTerminal", "有运行中的终端任务");
    case "dirty-view": return tr("sky.hotUpdate.blockDirtyView", "页面存在未保存草稿");
    case "modal-open": return tr("sky.hotUpdate.blockModalOpen", "有打开的弹窗或抽屉");
    case "page-turn": return tr("sky.hotUpdate.blockPageTurn", "正在切换页面");
    case "switching": return tr("sky.hotUpdate.blockSwitching", "插件正在切换中");
  }
}

export function formatHotUpdateBlockReasons(reasons?: readonly PluginHotUpdateBlockReason[]): string {
  if (!reasons || reasons.length === 0) return "";
  const labels: string[] = [];
  for (const reason of reasons) {
    const label = formatHotUpdateBlockReason(reason);
    if (label && !labels.includes(label)) labels.push(label);
  }
  return labels.join(" / ");
}

export function formatHotUpdateRollbackCopy(notice: PluginHotUpdateRollbackNotice): string {
  const pluginTitle = resolveHotUpdatePluginTitle(notice.pluginId, notice.pluginTitle);
  const rollbackVersion = notice.rollbackVersion.replace(/^v/i, "");
  const failedVersion = notice.failedVersion.replace(/^v/i, "");
  if (notice.reason === "withdrawn-rollback") {
    return tr(
      "sky.hotUpdate.rollbackWithdrawn",
      "官方已撤回「{pluginTitle}」v{failedVersion}，已自动安全回退至 v{rollbackVersion}，当前工作不受影响。",
      { pluginTitle, failedVersion, rollbackVersion },
    );
  }
  return tr(
    "sky.hotUpdate.rollbackWatchdog",
    "「{pluginTitle}」新版本启动自检未通过，已自动回退至上一稳定版本（v{rollbackVersion}），当前工作不受影响。",
    { pluginTitle, rollbackVersion },
  );
}

export function summarizeHotUpdateItems(items: readonly PluginHotUpdateItemStatus[]): string {
  const labels = items.map((item) => {
    const title = resolveHotUpdatePluginTitle(item.pluginId, item.title);
    const ver = item.targetVersion.replace(/^v/i, "");
    return `${title} v${ver}`;
  });
  if (labels.length <= 2) return labels.join("、");
  return `${labels.slice(0, 2).join("、")} +${labels.length - 2}`;
}

export function normalizePluginHotUpdateState(raw: unknown): PluginHotUpdateState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<PluginHotUpdateState>;
  if (!Array.isArray(candidate.items) || !Array.isArray(candidate.recentRollbacks)) return null;
  if (candidate.channel !== "stable" && candidate.channel !== "beta") return null;
  return candidate as PluginHotUpdateState;
}

export function formatHotUpdatePhaseCopy(item: PluginHotUpdateItemStatus): string {
  const blockText = formatHotUpdateBlockReasons(item.blockedReasons);
  if (item.phase === "downloading") return tr("sky.hotUpdate.phaseDownloading", "正在静默下载并校验…");
  if (item.phase === "staged") return tr("sky.hotUpdate.phaseStaged", "已验签暂存，等待准入检查");
  if (item.phase === "ready") return tr("sky.hotUpdate.phaseReady", "已校验就绪 · 可免重启应用");
  if (item.phase === "queued-apply") {
    return blockText
      ? tr("sky.hotUpdate.phaseQueued", "已排队 · 等待空闲自动生效（{reasons}）", { reasons: blockText })
      : tr("sky.hotUpdate.phaseQueuedGeneric", "已排队 · 待当前任务或草稿完成后自动生效");
  }
  if (item.phase === "applying") return tr("sky.hotUpdate.phaseApplying", "正在免重启切换版本…");
  if (item.phase === "observing") return tr("sky.hotUpdate.phaseObserving", "新版本健康自检观察中（异常将自动回退）");
  if (item.phase === "quarantined") {
    return tr("sky.hotUpdate.phaseQuarantined", "该版本此前启动自检异常，已自动隔离跳过，等待官方修复版。");
  }
  if (isHotUpdateSignatureError(item.errorCode) || item.errorCode === "UNOFFICIAL_BUILD") {
    return formatHotUpdateFailureCopy(item.errorCode);
  }
  return tr("sky.hotUpdate.phaseError", "热更新校验或切换未完成，稍后将自动重试。");
}

export function derivePluginHotUpdateChrome(state: PluginHotUpdateState | null): PluginHotUpdateChromeModel | null {
  if (!state) return null;
  const items = Array.isArray(state.items) ? state.items : [];
  const applying = items.filter((item) => item.phase === "applying" && item.silentAutoApply !== true);
  if (applying.length > 0) {
    return { phase: "applying", count: applying.length, summary: summarizeHotUpdateItems(applying) };
  }
  const queued = items.filter((item) => item.phase === "queued-apply");
  if (queued.length > 0) {
    return { phase: "queued", count: queued.length, summary: summarizeHotUpdateItems(queued) };
  }
  const ready = items.filter((item) => item.phase === "ready");
  if (ready.length > 0) {
    return { phase: "ready", count: ready.length, summary: summarizeHotUpdateItems(ready) };
  }
  if (Array.isArray(state.recentRollbacks) && state.recentRollbacks.length > 0) {
    const first = state.recentRollbacks[0]!;
    return {
      phase: "rollback",
      count: state.recentRollbacks.length,
      summary: resolveHotUpdatePluginTitle(first.pluginId, first.pluginTitle),
    };
  }
  return null;
}

export function pluginHotUpdateSignature(items: readonly PluginHotUpdateItemStatus[]): string {
  return items
    .map((item) => `${item.pluginId}@${item.targetVersion}`)
    .sort()
    .join(",");
}

export type ReleaseNoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

/** Picks the first safe HTTPS manual upgrade URL, preferring the specific GitHub release page. */
export function resolveManualUpgradeUrl(
  githubReleaseUrl?: string,
  downloadPageUrl?: string,
): string | undefined {
  if (githubReleaseUrl && isSafeHttpsUrl(githubReleaseUrl)) return githubReleaseUrl.trim();
  if (downloadPageUrl && isSafeHttpsUrl(downloadPageUrl)) return downloadPageUrl.trim();
  return undefined;
}

/** Formats consistent bilingual manual-channel upgrade copy shared by Settings, Banner, and Notifications. */
export function formatManualChannelCopy({
  required,
  version,
  minSupportedVersion,
  installFormat,
  os,
  detailed = false,
}: {
  required: boolean;
  version: string;
  minSupportedVersion?: string;
  installFormat?: string;
  os?: string;
  detailed?: boolean;
}): string {
  const min = minSupportedVersion ?? version;
  const format = installFormat ?? os ?? "";
  if (detailed) {
    if (installFormat === "tar.gz") {
      return required
        ? tr(
            "sky.settings.updateManualChannelRequiredTarGz",
            "当前版本低于服务端最低兼容版本（v{min}）。当前应用通过 Linux tar.gz 脚本安装，暂未匹配到同格式直下包，请前往下载页获取 -installer.tar.gz 并运行 install.sh 原地升级至 v{version}。",
            { min, version },
          )
        : tr(
            "sky.settings.updateManualChannelNoticeTarGz",
            "发现新版本 v{version}。当前应用通过 Linux tar.gz 脚本安装，暂未匹配到同格式直下包，请前往下载页获取 -installer.tar.gz 并运行 install.sh 原地升级，避免安装 .deb 导致原快捷方式仍启动旧版。",
            { version },
          );
    }
    return required
      ? tr(
          "sky.settings.updateManualChannelRequiredGeneric",
          "当前版本低于服务端最低兼容版本（v{min}），且未匹配到本机安装格式（{format}）的直下包，请前往下载页按原安装渠道升级至 v{version}。",
          { min, format, version },
        )
      : tr(
          "sky.settings.updateManualChannelNoticeGeneric",
          "发现新版本 v{version}。当前发布未提供与本机安装格式（{format}）一致的直下包，请前往下载页按原安装渠道升级。",
          { version, format },
        );
  }
  if (required) {
    return tr(
      "sky.update.bannerManualChannelRequired",
      "当前客户端低于最低兼容版本（v{min}），请按原安装渠道前往下载页升级至 v{version}。",
      { min, version },
    );
  }
  if (installFormat === "tar.gz") {
    return tr(
      "sky.update.bannerManualChannelTarGz",
      "发现新版本 v{version}，当前为 Linux tar.gz 安装，请前往下载页获取 -installer.tar.gz 并运行 install.sh 原地升级。",
      { version },
    );
  }
  return tr(
    "sky.update.bannerManualChannelAvailable",
    "发现新版本 v{version}，请按原安装渠道（{format}）前往下载页原地升级。",
    { version, format },
  );
}

/**
 * Classifies an update check/download/install failure into a sanitized, bilingual user-facing message.
 * Never exposes raw hex digests, expected/got hashes, stack traces, or unlocalized backend strings.
 */
export function formatUpdateFailureReason(
  kind: "check" | "download" | "install",
  rawMessage?: string,
): string {
  const msg = typeof rawMessage === "string" ? rawMessage : "";
  if (/UNOFFICIAL_BUILD/i.test(msg)) {
    return formatUnofficialBuildWarning();
  }
  if (kind === "check") {
    const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(msg);
    if (httpMatch) {
      return tr(
        "sky.update.errCheckHttp",
        "检查桌面端更新失败：更新服务暂不可用（HTTP {status}），请稍后重试。",
        { status: httpMatch[1]! },
      );
    }
    if (/metadata|channel|version|digest/i.test(msg)) {
      return tr(
        "sky.update.errCheckMetadata",
        "检查桌面端更新失败：发布信息无效或与当前渠道不匹配，请稍后重试或前往下载页。",
      );
    }
    if (/timed?\s*out|network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|proxy|TLS|SSL|cert/i.test(msg)) {
      return tr(
        "sky.update.errCheckNetwork",
        "检查桌面端更新失败：网络连接异常，请检查网络或代理设置后重试。",
      );
    }
    return tr("sky.update.errCheckGeneric", "检查桌面端更新失败，请检查网络连接后重试。");
  }
  if (kind === "install") {
    if (/sha-?256|digest|校验/i.test(msg)) {
      return tr("sky.update.errVerifyFailed", "更新安装包校验未通过，请重新下载后重试。");
    }
    return tr("sky.update.errInstallFailed", "安装或重启更新失败，可重试或改用手动打开安装包。");
  }
  if (/ed25519|signature|代码签名|签名/i.test(msg)) {
    return tr("sky.update.errSignatureFailed", "更新包安全签名校验未通过，已中止安装，请稍后重试或前往下载页。");
  }
  if (/sha-?256|digest|校验/i.test(msg)) {
    return tr("sky.update.errVerifyFailed", "更新安装包校验未通过，请重新下载后重试。");
  }
  if (/timed?\s*out|HTTP\s+\d+|redirect|network|ECONN|ENOTFOUND|socket|proxy|exceeded|size/i.test(msg)) {
    return tr("sky.update.errNetworkFailed", "下载更新安装包时网络异常，请检查网络或代理设置后重试。");
  }
  return tr("sky.update.errDownloadGeneric", "更新安装包下载或校验未完成，请查看详情并重试。");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

/** Parses simple release-note Markdown into readable headings, bullet lists, and paragraphs. */
export function parseReleaseNotesBlocks(notesMd: string): ReleaseNoteBlock[] {
  const blocks: ReleaseNoteBlock[] = [];
  let pendingList: string[] = [];

  const flushList = () => {
    if (pendingList.length > 0) {
      blocks.push({ kind: "list", items: pendingList });
      pendingList = [];
    }
  };

  for (const rawLine of notesMd.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushList();
      const text = stripInlineMarkdown(headingMatch[1]!);
      if (text) blocks.push({ kind: "heading", text });
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (bulletMatch) {
      const text = stripInlineMarkdown(bulletMatch[1]!);
      if (text) pendingList.push(text);
      continue;
    }
    flushList();
    const text = stripInlineMarkdown(line);
    if (text) blocks.push({ kind: "paragraph", text });
  }
  flushList();
  return blocks;
}
