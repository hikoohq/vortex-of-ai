import { tr, type StatusTone } from "@hikoo-core/ai-weaver-ui";
import { Button, FactList, Notice, StatusBadge, formatVortexError, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { formatFingerprint, shortSha, type PluginVerifyResult } from "./types.js";

function actionText(report: PluginVerifyResult): string {
  switch (report.action) {
    case "install":
      return tr("sky.verify.actionInstall", "全新安装");
    case "upgrade":
      return tr("sky.verify.actionUpgrade", "升级（v{from} → v{to}）", {
        from: report.activeVersion ?? "?",
        to: report.signature?.version ?? "?",
      });
    case "reinstall":
      return tr("sky.verify.actionReinstall", "同版本重装");
    case "downgrade-blocked":
      return tr("sky.verify.actionDowngrade", "低于当前生效版本 v{from}（请改用主列表回滚）", {
        from: report.activeVersion ?? "?",
      });
    default:
      return "—";
  }
}

function trustText(report: PluginVerifyResult): string {
  const fp = report.publisherFingerprint ? ` (${formatFingerprint(report.publisherFingerprint)})` : "";
  switch (report.trustStatus) {
    case "official":
      return `${tr("sky.verify.trustOfficial", "官方内置公钥")}${fp}`;
    case "trusted":
      return `${tr("sky.verify.trustThirdParty", "已信任第三方公钥")}${fp}`;
    case "untrusted":
      return tr("sky.verify.trustUntrusted", "未信任该第三方发布者");
    case "official-key-missing":
      return tr("sky.verify.trustMissing", "当前构建未内置官方公钥");
    default:
      return "—";
  }
}

function digestText(report: PluginVerifyResult): string {
  switch (report.digestStatus) {
    case "matched":
      return `${tr("sky.verify.digestMatched", "一致")} (${shortSha(report.actualSha256)})`;
    case "mismatch":
      return `${tr("sky.verify.digestMismatch", "摘要不匹配")} (${shortSha(report.actualSha256)})`;
    case "pending-download":
      return tr("sky.verify.digestPending", "下载安装包时实时核验");
    case "unreadable":
      return tr("sky.verify.digestUnreadable", "无法读取安装包");
    default:
      return tr("sky.verify.digestSkipped", "已跳过");
  }
}

function formatVerifyReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return "";
  if (/^Release signature is missing\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonSigMissing", "缺少签名声明文件（.signature.json），请提供对应签名文件后再校验。");
  }
  if (/^Invalid release signature JSON\.?$/i.test(trimmed) || /^Invalid release statement\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonSigFormat", "签名声明文件格式无效，请检查 .signature.json 内容是否完整。");
  }
  if (/^Plugin release target is incompatible/i.test(trimmed)) {
    return tr("sky.verify.reasonTargetIncompatible", "该安装包不支持当前系统架构，请下载适配本机的发布包。");
  }
  if (/^Use explicit rollback for older versions\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonDowngrade", "安装包版本低于当前已安装版本，请关闭抽屉并在主列表中执行「回滚」。");
  }
  if (/^The official publisher key is not configured\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonOfficialKeyMissing", "当前应用未内置官方发布者公钥，无法校验官方插件签名。");
  }
  if (/^No approved publisher key for /i.test(trimmed)) {
    return tr("sky.verify.reasonPublisherUntrusted", "尚未信任该发布者的公钥，请先信任发布者公钥后再校验。");
  }
  if (/^Invalid release signature\.?$/i.test(trimmed) || /^Plugin archive digest mismatch\.?$/i.test(trimmed)) {
    return tr(
      "sky.verify.reasonIntegrityMismatch",
      "插件未安装，安装包文件可能损坏或与发布签名不匹配。请重新下载后再试；如仍失败，请联系插件作者。",
    );
  }
  if (/^The sealed community archive or signature is invalid\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonCommunityInvalid", "社区插件安装包或签名校验未通过，请重新下载后再试。");
  }
  if (/^The local platform or active release requires explicit rollback\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonCommunityPlatformOrRollback", "安装包与当前系统不兼容，或版本低于当前已安装版本。");
  }
  if (/^The community release was revoked\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonCommunityRevoked", "该社区插件版本已被撤销，无法安装。");
  }
  if (/^This historical publisher key is unavailable for new installation\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonHistoricalKey", "该历史发布者公钥已停用，无法用于新安装。");
  }
  if (/^The required community isolation policy is unsupported\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonIsolationUnsupported", "当前系统环境不支持该社区插件所需的隔离策略。");
  }
  if (/^Confirm the publisher of this pinned community release\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonConfirmPublisher", "请先确认并信任该社区发布者后再安装。");
  }
  if (/exceeds (?:the )?size limit/i.test(trimmed)) {
    return tr("sky.verify.reasonTooLarge", "文件体积超过上限，请确认选择了正确的安装包或签名文件。");
  }
  if (/must be a regular file|must use an absolute path/i.test(trimmed)) {
    return tr("sky.verify.reasonInvalidFile", "所选路径不是有效文件，请重新选择安装包或签名文件。");
  }
  if (/^Market of AI requires a local archive signed by the official host publisher\.?$/i.test(trimmed)) {
    return tr("sky.verify.reasonOfficialRequired", "该市场条目要求使用经官方签名的本地安装包。");
  }
  const formatted = formatVortexError({ message: trimmed });
  return formatted && formatted !== trimmed
    ? formatted
    : /[\u4e00-\u9fff]/.test(trimmed)
      ? trimmed
      : tr("sky.verify.reasonGeneric", "插件安装包校验未通过，请重新下载安装包与签名文件后再试。");
}

export function PluginVerifyReportCard({
  report,
  onRequestTrust,
}: {
  report: PluginVerifyResult;
  onRequestTrust: (pluginId: string) => void;
}) {
  useUiLocale();
  const tone: StatusTone = report.ok
    ? "ok"
    : report.trustStatus === "untrusted"
      ? "waiting"
      : "error";
  const badgeText = report.ok
    ? tr("sky.verify.badgeOk", "校验通过，可安装")
    : report.trustStatus === "untrusted"
      ? tr("sky.verify.badgeUntrusted", "需先信任发布者公钥")
      : tr("sky.verify.badgeFailed", "校验未通过");

  return (
    <div className="hikoo-target-card">
      <div className="hikoo-secret-row-head">
        <span className="sp-field-label">{tr("sky.verify.title", "签名预校验报告")}</span>
        <StatusBadge tone={tone}>{badgeText}</StatusBadge>
      </div>
      <FactList
        items={[
          report.signature
            ? {
                label: tr("sky.verify.targetPlugin", "目标插件"),
                value: `${report.signature.pluginId} (${report.isOfficial ? tr("sky.verify.official", "官方") : tr("sky.verify.thirdParty", "第三方")})`,
                mono: true,
              }
            : null,
          report.signature
            ? { label: tr("sky.verify.versionAction", "版本与动作"), value: `v${report.signature.version} · ${actionText(report)}` }
            : null,
          report.signature
            ? {
                label: tr("sky.verify.targetPlatform", "目标平台"),
                value: `${report.signature.target} · ${report.targetCompatible ? tr("sky.verify.compatible", "兼容") : tr("sky.verify.incompatible", "不兼容")}`,
                mono: true,
              }
            : null,
          report.signatureSource
            ? {
                label: tr("sky.verify.sigSource", "签名来源"),
                value:
                  report.signatureSource === "sibling"
                    ? tr("sky.verify.sigSibling", "同目录自动发现")
                    : report.signatureSource === "file"
                      ? tr("sky.verify.sigFile", "指定签名文件")
                      : tr("sky.verify.sigPasted", "手动粘贴"),
              }
            : null,
          report.trustStatus
            ? { label: tr("sky.verify.publisherTrust", "发布者信任"), value: trustText(report) }
            : null,
          report.signature
            ? {
                label: tr("sky.verify.ed25519", "Ed25519 签名"),
                value: report.signatureValid ? tr("sky.verify.valid", "验签通过") : tr("sky.verify.invalid", "未通过"),
              }
            : null,
          {
            label: tr("sky.verify.sha256", "安装包 SHA-256"),
            value: digestText(report),
            mono: report.digestStatus === "matched" || report.digestStatus === "mismatch",
          },
        ]}
      />

      {report.trustStatus === "untrusted" && report.signature && (
        <Notice
          tone="warn"
          title={tr("sky.verify.untrustedTitle", "尚未信任该第三方发布者")}
          text={tr("sky.verify.untrustedText", "")}
          actions={
            <Button size="small" variant="primary" onClick={() => onRequestTrust(report.signature!.pluginId)}>
              {tr("sky.verify.trustKeyBtn", "去信任公钥")}
            </Button>
          }
        />
      )}

      {report.action === "downgrade-blocked" && (
        <Notice tone="warn" text={tr("sky.verify.downgradeWarn", "")} />
      )}

      {report.reasons.length > 0 && report.trustStatus !== "untrusted" && (
        <Notice
          tone="error"
          text={[...new Set(report.reasons.map(formatVerifyReason).filter(Boolean))].join(" ")}
        />
      )}
    </div>
  );
}
