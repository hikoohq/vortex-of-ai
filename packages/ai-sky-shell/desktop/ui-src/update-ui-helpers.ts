import { tr } from "@hikoo-core/ai-weaver-ui";
import { isSafeHttpsUrl } from "@hikoo-core/ai-weaver-ui/react";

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
 * Classifies an update download/install failure into a sanitized, bilingual user-facing message.
 * Never exposes raw hex digests, expected/got hashes, stack traces, or unlocalized backend strings.
 */
export function formatUpdateFailureReason(
  kind: "download" | "install",
  rawMessage?: string,
): string {
  const msg = typeof rawMessage === "string" ? rawMessage : "";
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
