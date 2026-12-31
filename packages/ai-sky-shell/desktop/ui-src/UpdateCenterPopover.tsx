import type { RefObject } from "react";
import type { HostMcpStaleStatus } from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  HostMcpReloadBanner,
  Notice,
  isSafeHttpsUrl,
  useUiLocale,
  type HostMcpReloadBannerProps,
} from "@hikoo-core/ai-weaver-ui/react";
import { computeUpdateDownloadPercent } from "./skyChrome.js";
import {
  countSafeBatchMarketItems,
  formatHotUpdateFailureCopy,
  formatHotUpdatePhaseCopy,
  formatHotUpdateRollbackCopy,
  formatManualChannelCopy,
  formatMarketAdoptedTypeLabel,
  formatUnofficialBuildWarning,
  formatUpdateFailureReason,
  isHotUpdateSignatureError,
  isUnofficialBuildTrust,
  parseReleaseNotesBlocks,
  resolveHotUpdatePluginTitle,
  resolveManualUpgradeUrl,
  type BuildTrust,
  type DesktopUpdateCheckError,
  type PluginHotUpdateState,
  type ShellUpdateState,
  type UpdateCenterMarketBatchResult,
  type UpdateCenterMarketItem,
  type UpdateCenterMarketSnapshot,
} from "./update-ui-helpers.js";

export type UpdateCenterDesktopState = ShellUpdateState;

export interface UpdateCenterPopoverProps {
  containerRef: RefObject<HTMLDivElement | null>;
  checking: boolean;
  desktopUpdate: UpdateCenterDesktopState | null;
  buildTrust?: BuildTrust | null;
  desktopCheckError?: DesktopUpdateCheckError | null;
  pluginHotUpdate: PluginHotUpdateState | null;
  hostMcpStaleItems: readonly HostMcpStaleStatus[];
  marketUpdates: UpdateCenterMarketSnapshot | null;
  marketBusyLocalId: string | null;
  marketBatchBusy: boolean;
  marketBatchSummary: UpdateCenterMarketBatchResult | null;
  onClose: () => void;
  onCheckAll: () => void;
  onOpenSettingsUpdates: () => void;
  onOpenExternal: (url: string) => void;
  onDesktopDownload: () => void;
  onDesktopInstallAndRestart: () => void;
  onApplyHotUpdate: (pluginId?: string) => void;
  onDismissRollbackNotice: (noticeId: string) => void;
  onReloadHostMcp: NonNullable<HostMcpReloadBannerProps["onReload"]>;
  onMarketUpdateOne: (item: UpdateCenterMarketItem) => void;
  onMarketReviewItem: (item: UpdateCenterMarketItem) => void;
  onMarketUpdateAllSafe: () => void;
}

export function UpdateCenterPopover({
  containerRef,
  checking,
  desktopUpdate,
  buildTrust = null,
  desktopCheckError = null,
  pluginHotUpdate,
  hostMcpStaleItems,
  marketUpdates,
  marketBusyLocalId,
  marketBatchBusy,
  marketBatchSummary,
  onClose,
  onCheckAll,
  onOpenSettingsUpdates,
  onOpenExternal,
  onDesktopDownload,
  onDesktopInstallAndRestart,
  onApplyHotUpdate,
  onDismissRollbackNotice,
  onReloadHostMcp,
  onMarketUpdateOne,
  onMarketReviewItem,
  onMarketUpdateAllSafe,
}: UpdateCenterPopoverProps) {
  useUiLocale();

  const safeBatchCount = countSafeBatchMarketItems(marketUpdates);
  const marketItems = marketUpdates?.items ?? [];
  const staleHostMcpItems = hostMcpStaleItems.filter((item) => item.stale);
  const hotItems = pluginHotUpdate?.items ?? [];
  const hotRollbacks = pluginHotUpdate?.recentRollbacks ?? [];
  const readyHotCount = hotItems.filter((item) => item.phase === "ready").length;
  const hotApplying = pluginHotUpdate?.status === "applying";
  const hotChecking = checking || pluginHotUpdate?.status === "checking";
  const hotError = Boolean(pluginHotUpdate && (pluginHotUpdate.status === "error" || pluginHotUpdate.errorCode));
  const unofficialBuild = isUnofficialBuildTrust(buildTrust);

  const renderDesktopBlock = () => {
    if (unofficialBuild) {
      const releasesUrl = buildTrust.releasesUrl;
      const repoUrl = buildTrust.repositoryUrl;
      return (
        <div
          className="sky-uc-card sky-uc-card-desktop is-unofficial"
          data-update-center-desktop="unofficial"
          data-build-trust-reason={buildTrust.reason}
        >
          <div className="sky-uc-card-head">
            <div className="sky-uc-card-title-row">
              <span className="sky-uc-card-title">{tr("sky.updateCenter.desktopHeading", "Hikoo 桌面端")}</span>
              <span className="sky-uc-unofficial-badge">
                {tr("sky.update.unofficialBadge", "非官方版本")}
              </span>
            </div>
            <Button
              size="small"
              variant="quiet"
              data-action="update-open-settings"
              onClick={() => {
                onClose();
                onOpenSettingsUpdates();
              }}
            >
              {tr("sky.updateCenter.openSettingsBtn", "前往设置详情")}
            </Button>
          </div>
          <Notice tone="warn" text={formatUnofficialBuildWarning()} />
          {repoUrl && (
            <p className="sky-uc-repo-line">
              <span>{tr("sky.update.officialRepoLabel", "官方仓库：")}</span>
              <code data-unofficial-repo-url={repoUrl}>{repoUrl}</code>
            </p>
          )}
          <div className="sky-uc-actions">
            {releasesUrl && (
              <Button
                size="small"
                variant="primary"
                data-action="update-open-official-releases"
                onClick={() => onOpenExternal(releasesUrl)}
              >
                {tr("sky.update.openOfficialReleasesBtn", "前往官方仓库更新")}
              </Button>
            )}
          </div>
        </div>
      );
    }

    if (!desktopUpdate) {
      if (desktopCheckError) {
        return (
          <div className="sky-uc-card sky-uc-card-desktop is-error" data-update-center-desktop="error">
            <div className="sky-uc-card-head">
              <span className="sky-uc-card-title">{tr("sky.updateCenter.desktopHeading", "Hikoo 桌面端")}</span>
              <Button
                size="small"
                variant="quiet"
                data-action="update-open-settings"
                onClick={() => {
                  onClose();
                  onOpenSettingsUpdates();
                }}
              >
                {tr("sky.updateCenter.openSettingsBtn", "前往设置详情")}
              </Button>
            </div>
            <Notice tone="error" text={formatUpdateFailureReason("check", desktopCheckError.error)} />
            <div className="sky-uc-actions">
              <Button
                size="small"
                variant="primary"
                data-action="update-center-retry-check"
                busy={checking}
                disabled={checking}
                onClick={onCheckAll}
              >
                {checking
                  ? tr("sky.updateCenter.checkingBtn", "检查中…")
                  : tr("sky.updateCenter.retryCheckBtn", "重试检查")}
              </Button>
              {desktopCheckError.downloadPageUrl && isSafeHttpsUrl(desktopCheckError.downloadPageUrl) && (
                <Button
                  size="small"
                  variant="quiet"
                  data-action="update-open-download-page"
                  onClick={() => onOpenExternal(desktopCheckError.downloadPageUrl!)}
                >
                  {tr("sky.update.bannerDownloadPage", "下载页")}
                </Button>
              )}
            </div>
          </div>
        );
      }
      return (
        <div
          className="sky-uc-card sky-uc-card-quiet"
          data-update-center-desktop={checking ? "checking" : "up-to-date"}
        >
          <div className="sky-uc-card-head">
            <span className="sky-uc-card-title">{tr("sky.updateCenter.desktopHeading", "Hikoo 桌面端")}</span>
            <Button
              size="small"
              variant="quiet"
              data-action="update-open-settings"
              onClick={() => {
                onClose();
                onOpenSettingsUpdates();
              }}
            >
              {tr("sky.updateCenter.openSettingsBtn", "前往设置详情")}
            </Button>
          </div>
          <p className="sky-uc-muted">
            {checking
              ? tr("sky.updateCenter.desktopChecking", "正在检查桌面端更新…")
              : tr("sky.updateCenter.desktopUpToDate", "桌面端本体当前已是最新版本。")}
          </p>
        </div>
      );
    }

    const required = desktopUpdate.status === "update-required";
    const isManualChannel = Boolean(desktopUpdate.manualChannelUpgradeOnly);
    const manualUpgradeUrl = resolveManualUpgradeUrl(desktopUpdate.githubReleaseUrl, desktopUpdate.downloadPageUrl);
    const version = (desktopUpdate.version ?? desktopUpdate.minSupportedVersion ?? "").replace(/^v/i, "");
    const pct = computeUpdateDownloadPercent(desktopUpdate.downloadedBytes, desktopUpdate.totalBytes);
    const isDownloadError = !isManualChannel && desktopUpdate.downloadState === "error";
    const isInstallError = !isManualChannel && !isDownloadError && desktopUpdate.installState === "error";
    const isError = isDownloadError || isInstallError;
    const isInstalling = !isManualChannel && desktopUpdate.installState === "installing";
    const isReady = !isManualChannel && !isError && !isInstalling && desktopUpdate.downloadState === "verified";
    const isDownloading = !isManualChannel && !isError && !isInstalling && desktopUpdate.downloadState === "downloading";
    const errorReason = isError
      ? formatUpdateFailureReason(
          isInstallError ? "install" : "download",
          isInstallError ? desktopUpdate.installError : desktopUpdate.downloadError,
        )
      : "";
    const noteBlocks = desktopUpdate.notesMd ? parseReleaseNotesBlocks(desktopUpdate.notesMd) : [];
    const manualNoticeText = isManualChannel
      ? formatManualChannelCopy({
          required,
          version,
          minSupportedVersion: desktopUpdate.minSupportedVersion,
          installFormat: desktopUpdate.installFormat,
          detailed: true,
        })
      : "";

    return (
      <div
        className={`sky-uc-card sky-uc-card-desktop${required ? " is-required" : isError ? " is-error" : isReady ? " is-ready" : ""}`}
        data-update-center-desktop={desktopUpdate.status}
      >
        <div className="sky-uc-card-head">
          <div className="sky-uc-card-title-row">
            <span className="sky-uc-card-title">{tr("sky.updateCenter.desktopHeading", "Hikoo 桌面端")}</span>
            {version && <span className="sky-uc-version">v{version}</span>}
          </div>
          <Button
            size="small"
            variant="quiet"
            data-action="update-open-settings"
            onClick={() => {
              onClose();
              onOpenSettingsUpdates();
            }}
          >
            {tr("sky.updateCenter.openSettingsBtn", "前往设置详情")}
          </Button>
        </div>

        {isManualChannel ? (
          <Notice tone={required ? "error" : "warn"} text={manualNoticeText} />
        ) : isError ? (
          <Notice
            tone="error"
            text={
              required
                ? tr("sky.settings.updateRequiredDownloadFailed", "强制更新至 v{version} 失败：{reason}", {
                    version,
                    reason: errorReason,
                  })
                : tr("sky.settings.updateAvailableDownloadFailed", "更新至 v{version} 失败：{reason}", {
                    version,
                    reason: errorReason,
                  })
            }
          />
        ) : required ? (
          <Notice
            tone="error"
            text={tr(
              "sky.settings.updateRequiredNotice",
              "当前版本低于服务端最低兼容版本（v{min}），请尽快升级至 v{version}。",
              { min: (desktopUpdate.minSupportedVersion ?? version).replace(/^v/i, ""), version },
            )}
          />
        ) : (
          <p className="sky-uc-copy">
            {isReady
              ? desktopUpdate.canAutoInstall
                ? tr("sky.update.bannerReady", "Hikoo v{version} 已准备就绪，点击立即重启更新。", { version })
                : desktopUpdate.installFormat === "tar.gz"
                  ? tr(
                      "sky.update.bannerReadyTarGz",
                      "Hikoo v{version} 更新包已校验完成，点击打开压缩包并退出，请解压后运行 install.sh 原地升级。",
                      { version },
                    )
                  : tr(
                      "sky.update.bannerReadyManual",
                      "Hikoo v{version} 安装包已校验完成，点击打开安装包并退出完成升级。",
                      { version },
                    )
              : isDownloading
                ? tr("sky.update.bannerDownloading", "正在下载 Hikoo v{version}{progress}…", {
                    version,
                    progress: pct !== null ? ` (${pct}%)` : "",
                  })
                : tr("sky.update.bannerAvailableCompact", "发现新版本 v{version}，点击立即下载并自动校验更新。", {
                    version,
                  })}
          </p>
        )}

        {noteBlocks.length > 0 && (
          <div className="sky-update-notes">
            {noteBlocks.map((block, idx) =>
              block.kind === "heading" ? (
                <div className="sky-update-notes-heading" key={idx}>{block.text}</div>
              ) : block.kind === "list" ? (
                <ul className="sky-update-notes-list" key={idx}>
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="sky-update-notes-para" key={idx}>{block.text}</p>
              ),
            )}
          </div>
        )}

        <div className="sky-uc-actions">
          {isManualChannel ? (
            manualUpgradeUrl ? (
              <Button
                size="small"
                variant="primary"
                data-action="update-open-download-page"
                onClick={() => onOpenExternal(manualUpgradeUrl)}
              >
                {tr("sky.settings.updateOpenDownloadPageUpgrade", "前往下载页升级")}
              </Button>
            ) : null
          ) : isDownloadError ? (
            <Button
              size="small"
              variant="primary"
              data-action="update-retry-download"
              onClick={onDesktopDownload}
            >
              {tr("sky.settings.updateRetryDownload", "重新下载")}
            </Button>
          ) : isInstallError ? (
            <Button
              size="small"
              variant="primary"
              data-action="update-install-restart"
              onClick={onDesktopInstallAndRestart}
            >
              {tr("sky.settings.updateRetryInstall", "重试")}
            </Button>
          ) : isReady || isInstalling ? (
            <Button
              size="small"
              variant="primary"
              data-action="update-install-restart"
              busy={isInstalling}
              disabled={isInstalling}
              onClick={onDesktopInstallAndRestart}
            >
              {isInstalling
                ? desktopUpdate.canAutoInstall
                  ? tr("sky.update.pillInstalling", "正在安装…")
                  : tr("sky.update.pillOpening", "正在打开…")
                : desktopUpdate.canAutoInstall
                  ? tr("sky.update.bannerRestartNow", "重启更新")
                  : desktopUpdate.installFormat === "tar.gz"
                    ? tr("sky.update.bannerOpenArchiveNow", "打开压缩包并退出")
                    : tr("sky.update.bannerOpenInstallerNow", "打开安装包并退出")}
            </Button>
          ) : (
            <Button
              size="small"
              variant="primary"
              data-action="update-download-now"
              busy={isDownloading}
              disabled={isDownloading}
              onClick={onDesktopDownload}
            >
              {isDownloading
                ? pct !== null
                  ? tr("sky.update.pillDownloadingPct", "下载中 {percent}%", { percent: pct })
                  : tr("sky.update.pillDownloading", "下载中…")
                : tr("sky.update.bannerUpdateNow", "立即更新")}
            </Button>
          )}
          {!isManualChannel && required && desktopUpdate.downloadPageUrl && isSafeHttpsUrl(desktopUpdate.downloadPageUrl) && (
            <Button
              size="small"
              variant="quiet"
              onClick={() => onOpenExternal(desktopUpdate.downloadPageUrl!)}
            >
              {tr("sky.update.bannerDownloadPage", "下载页")}
            </Button>
          )}
        </div>
      </div>
    );
  };

  const renderBatchSummary = () => {
    if (!marketBatchSummary) return null;
    const updated = marketBatchSummary.updated.length;
    const skipped = marketBatchSummary.skippedModified.length + marketBatchSummary.skippedManual.length;
    const failed = marketBatchSummary.failed.length;
    if (failed > 0) {
      return (
        <Notice
          tone="warn"
          text={tr("sky.updateCenter.batchSummaryFailed", "已更新 {updated} 项，{failed} 项更新未完成，请稍后重试。", {
            updated,
            failed,
          })}
        />
      );
    }
    if (skipped > 0) {
      return (
        <Notice
          tone="ok"
          text={tr(
            "sky.updateCenter.batchSummarySkipped",
            "已更新 {updated} 项，已跳过 {skipped} 项本地已修改或需确认扩展。",
            { updated, skipped },
          )}
        />
      );
    }
    if (updated > 0) {
      return (
        <Notice
          tone="ok"
          text={tr("sky.updateCenter.batchSummaryDone", "已更新 {updated} 项市场扩展。", { updated })}
        />
      );
    }
    return null;
  };

  return (
    <div className="sky-uc-backdrop" data-update-center-backdrop="true">
      <button
        type="button"
        className="sky-uc-scrim"
        aria-label={tr("sky.updateCenter.closeAria", "关闭更新中心")}
        onClick={onClose}
      />
      <div
        ref={containerRef}
        tabIndex={-1}
        className="sky-uc-panel"
        role="dialog"
        aria-modal="true"
        aria-label={tr("sky.updateCenter.title", "更新中心")}
        data-update-center="true"
        data-dialog-stack-layer="true"
      >
        <header className="sky-uc-header">
          <h2 className="sky-uc-title">{tr("sky.updateCenter.title", "更新中心")}</h2>
          <div className="sky-uc-header-actions">
            <Button
              size="small"
              variant="default"
              data-action="update-center-check"
              busy={checking}
              disabled={checking}
              onClick={onCheckAll}
            >
              {checking
                ? tr("sky.updateCenter.checkingBtn", "检查中…")
                : tr("sky.updateCenter.checkAllBtn", "检查更新")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              data-action="update-center-close"
              aria-label={tr("sky.updateCenter.closeAria", "关闭更新中心")}
              onClick={onClose}
            >
              ×
            </Button>
          </div>
        </header>

        <div className="sky-uc-columns">
          {staleHostMcpItems.length > 0 && (
            <section
              className="sky-uc-host-mcp-section"
              data-update-center-section="host-mcp"
              aria-label={tr("sky.updateCenter.hostMcpSectionTitle", "桌面宿主 MCP 对齐")}
            >
              <div className="sky-uc-column-head">
                <h3 className="sky-uc-column-title">
                  {tr("sky.updateCenter.hostMcpSectionTitle", "桌面宿主 MCP 对齐")}
                </h3>
                <span className="sky-uc-host-mcp-badge">
                  {tr("sky.updateCenter.hostMcpCount", "{count} 项待刷新", { count: staleHostMcpItems.length })}
                </span>
              </div>
              <HostMcpReloadBanner
                items={staleHostMcpItems}
                onReload={onReloadHostMcp}
                className="sky-uc-host-mcp-banner"
              />
            </section>
          )}

          <section className="sky-uc-column" data-update-center-section="core">
            <div className="sky-uc-column-head">
              <h3 className="sky-uc-column-title">{tr("sky.updateCenter.coreSectionTitle", "软件本体与官方插件")}</h3>
            </div>

            {renderDesktopBlock()}

            <div className="sky-uc-card" data-update-center-hot-plugins="true">
              <div className="sky-uc-card-head">
                <span className="sky-uc-card-title">{tr("sky.updateCenter.hotPluginsHeading", "官方插件热更新")}</span>
                {!unofficialBuild && readyHotCount > 1 && (
                  <Button
                    size="small"
                    variant="primary"
                    data-action="plugin-hot-update-apply-all"
                    busy={hotApplying}
                    disabled={hotApplying}
                    onClick={() => onApplyHotUpdate()}
                  >
                    {tr("sky.hotUpdate.applyAllBtn", "应用全部就绪更新")}
                  </Button>
                )}
              </div>

              {unofficialBuild ? (
                <p className="sky-uc-muted" data-hot-update-unofficial="true">
                  {tr(
                    "sky.hotUpdate.unofficialBlocked",
                    "当前为非官方构建，不支持官方插件自动热更新。请前往官方仓库获取正式版本。",
                  )}
                </p>
              ) : hotItems.length === 0 && hotRollbacks.length === 0 ? (
                hotError ? (
                  <Notice
                    tone={isHotUpdateSignatureError(pluginHotUpdate?.errorCode) ? "error" : "warn"}
                    text={
                      pluginHotUpdate?.errorCode
                        ? formatHotUpdateFailureCopy(pluginHotUpdate.errorCode)
                        : tr("sky.updateCenter.hotPluginsUnavailable", "暂无法确认官方插件更新，请稍后点击「检查更新」重试。")
                    }
                  />
                ) : (
                  <p className="sky-uc-muted">
                    {hotChecking
                      ? tr("sky.updateCenter.hotPluginsChecking", "正在检查官方插件热更新…")
                      : !pluginHotUpdate
                        ? tr("sky.updateCenter.hotPluginsUnavailable", "暂无法确认官方插件更新，请稍后点击「检查更新」重试。")
                        : tr("sky.updateCenter.hotPluginsIdle", "官方插件已保持最新；新版本将在空闲时自动静默应用。")}
                  </p>
                )
              ) : null}

              {!unofficialBuild && hotItems.length > 0 && (
                <ul className="sky-hot-update-list">
                  {hotItems.map((item) => {
                    const title = resolveHotUpdatePluginTitle(item.pluginId, item.title);
                    const curVer = item.currentVersion?.replace(/^v/i, "");
                    const nextVer = item.targetVersion.replace(/^v/i, "");
                    const itemClass = [
                      "sky-hot-update-item",
                      item.phase === "ready" ? "is-ready" : "",
                      item.phase === "queued-apply" || item.phase === "applying" ? "is-queued" : "",
                      item.phase === "quarantined" ? "is-quarantined" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    return (
                      <li
                        key={`${item.pluginId}@${item.targetVersion}`}
                        className={itemClass}
                        data-plugin-id={item.pluginId}
                        data-phase={item.phase}
                      >
                        <div className="sky-hot-update-item-info">
                          <div className="sky-hot-update-item-head">
                            <span className="sky-hot-update-item-name">{title}</span>
                            <span className="sky-hot-update-item-ver">
                              {curVer ? `v${curVer} → v${nextVer}` : `v${nextVer}`}
                            </span>
                          </div>
                          <p className="sky-hot-update-item-phase">{formatHotUpdatePhaseCopy(item)}</p>
                        </div>
                        {item.phase === "ready" && (
                          <Button
                            size="small"
                            variant="primary"
                            data-action="plugin-hot-update-apply-one"
                            disabled={hotApplying}
                            onClick={() => onApplyHotUpdate(item.pluginId)}
                          >
                            {tr("sky.hotUpdate.applyOneBtn", "点击应用")}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {hotRollbacks.length > 0 && (
                <div className="sky-hot-update-rollbacks">
                  {hotRollbacks.map((notice) => (
                    <Notice
                      key={notice.id}
                      tone="warn"
                      text={formatHotUpdateRollbackCopy(notice)}
                      actions={
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="hot-update-dismiss-rollback"
                          onClick={() => onDismissRollbackNotice(notice.id)}
                        >
                          {tr("sky.hotUpdate.bannerDismissBtn", "知道了")}
                        </Button>
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="sky-uc-column" data-update-center-section="market">
            <div className="sky-uc-column-head">
              <h3 className="sky-uc-column-title">{tr("sky.updateCenter.marketSectionTitle", "市场已装扩展")}</h3>
              {marketItems.length > 0 && (
                <Button
                  size="small"
                  variant="primary"
                  data-action="update-center-market-batch"
                  busy={marketBatchBusy}
                  disabled={marketBatchBusy || marketBusyLocalId !== null || safeBatchCount === 0}
                  onClick={onMarketUpdateAllSafe}
                >
                  {marketBatchBusy
                    ? tr("sky.updateCenter.marketBatchBusy", "正在更新…")
                    : tr("sky.updateCenter.marketBatchBtn", "一键更新 ({count})", { count: safeBatchCount })}
                </Button>
              )}
            </div>

            {renderBatchSummary()}

            {marketItems.length === 0 ? (
              <div className="sky-uc-card sky-uc-card-quiet">
                <p className="sky-uc-muted">
                  {marketUpdates?.catalogUnavailable
                    ? tr("sky.updateCenter.marketUnavailable", "暂无法读取市场目录，请稍后点击「检查更新」重试。")
                    : tr("sky.updateCenter.marketEmpty", "已安装的市场扩展当前均为最新版本。")}
                </p>
              </div>
            ) : (
              <ul className="sky-uc-market-list" data-update-center-market-list="true">
                {marketItems.map((item) => {
                  const busy = marketBatchBusy || marketBusyLocalId === item.localId;
                  const canDirect = !item.modified && item.batchEligible;
                  const curVer = item.currentVersion.replace(/^v/i, "");
                  const nextVer = item.targetVersion.replace(/^v/i, "");
                  return (
                    <li
                      key={`${item.type}:${item.localId}`}
                      className={`sky-uc-market-item${item.modified ? " is-modified" : ""}`}
                      data-market-update-item={item.localId}
                      data-modified={String(item.modified)}
                      data-batch-eligible={String(item.batchEligible)}
                    >
                      <div className="sky-uc-market-item-info">
                        <div className="sky-uc-market-item-head">
                          <span className="sky-uc-type-badge">{formatMarketAdoptedTypeLabel(item.type)}</span>
                          <span className="sky-hot-update-item-name">{item.name || formatMarketAdoptedTypeLabel(item.type)}</span>
                          {item.modified && (
                            <span className="sky-uc-modified-badge" data-badge="modified-locally">
                              {tr("sky.updateCenter.modifiedBadge", "本地已修改")}
                            </span>
                          )}
                        </div>
                        <div className="sky-hot-update-item-ver">
                          {`v${curVer} → v${nextVer}`}
                        </div>
                        {item.modified ? (
                          <p className="sky-uc-market-hint">
                            {tr(
                              "sky.updateCenter.modifiedHint",
                              "已默认排除在一键更新外，点击「查看合并」安全核对改动。",
                            )}
                          </p>
                        ) : !canDirect ? (
                          <p className="sky-uc-market-hint">
                            {tr("sky.updateCenter.manualConfirmHint", "需在市场页确认依赖或权限后更新。")}
                          </p>
                        ) : null}
                      </div>
                      <div className="sky-uc-market-item-action">
                        {canDirect ? (
                          <>
                            <Button
                              size="small"
                              variant="quiet"
                              data-action="update-center-market-inspect"
                              disabled={marketBatchBusy}
                              onClick={() => onMarketReviewItem(item)}
                            >
                              {tr("sky.updateCenter.marketInspectBtn", "查看更新")}
                            </Button>
                            <Button
                              size="small"
                              variant="default"
                              data-action="update-center-market-one"
                              busy={marketBusyLocalId === item.localId}
                              disabled={busy}
                              onClick={() => onMarketUpdateOne(item)}
                            >
                              {tr("sky.updateCenter.marketUpdateOneBtn", "更新")}
                            </Button>
                          </>
                        ) : (
                          <Button
                            size="small"
                            variant="quiet"
                            data-action="update-center-market-review"
                            disabled={marketBatchBusy}
                            onClick={() => onMarketReviewItem(item)}
                          >
                            {item.modified
                              ? tr("sky.updateCenter.marketReviewBtn", "查看合并")
                              : tr("sky.updateCenter.marketInspectBtn", "查看更新")}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
