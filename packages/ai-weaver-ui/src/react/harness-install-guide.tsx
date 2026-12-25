import { useEffect, useRef, useState } from "react";
import {
  resolveHarnessInstallGuide,
  type HarnessInstallGuide,
  type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { isSafeHttpsUrl } from "./quota-display.js";

export interface HarnessInstallGuideAdapterLike {
  targetId: string;
  displayName: string;
  kind?: string;
  installGuide?: HarnessInstallGuide;
}

export interface HarnessInstallGuideCardProps {
  adapterName: string;
  targetId?: string;
  kind?: string;
  guide: HarnessInstallGuide;
  compact?: boolean;
  onRescan?: () => void;
  rescanning?: boolean;
}

function openGuideUrl(bridge: UiBridge | null, url: string | null): void {
  if (!url || !isSafeHttpsUrl(url)) return;
  const trimmed = url.trim();
  if (bridge?.openExternal) {
    void bridge.openExternal(trimmed).catch(() => undefined);
  } else if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer");
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy.
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  area.style.pointerEvents = "none";
  document.body.append(area);
  try {
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
  }
}

export function selectUninstalledGuideAdapters<T extends HarnessInstallGuideAdapterLike>(
  adapters: readonly T[],
  registeredTargetIds: ReadonlySet<string>,
  discoveredTargetIds: ReadonlySet<string>,
): T[] {
  return adapters
    .filter(
      (adapter) =>
        Boolean(adapter.installGuide?.summary?.trim()) &&
        !registeredTargetIds.has(adapter.targetId) &&
        !discoveredTargetIds.has(adapter.targetId),
    )
    .sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }));
}

const NODE_INSTALL_COMMAND = /^(?:npm|npx|pnpm|yarn)\s/;

/** Tells first-time users where to paste an install command and what it needs. */
function InstallCommandHint({ command }: { command: string }) {
  const bridge = useUiBridge();
  const terminal =
    bridge?.platform === "win32" ? "PowerShell" : tr("shared.installGuide.terminalName", "终端");
  return (
    <p className="sp-install-cmd-hint">
      {NODE_INSTALL_COMMAND.test(command)
        ? tr(
            "shared.installGuide.runHintNode",
            "复制后粘贴到「{terminal}」里按回车运行。这条命令需要电脑上先装好 Node.js（可从 nodejs.org 下载）。",
            { terminal },
          )
        : tr("shared.installGuide.runHint", "复制后粘贴到「{terminal}」里按回车运行。", { terminal })}
    </p>
  );
}

export function HarnessInstallGuideCard({
  adapterName,
  targetId,
  kind,
  guide,
  compact = false,
  onRescan,
  rescanning = false,
}: HarnessInstallGuideCardProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const localizedGuide = resolveHarnessInstallGuide(guide, locale);
  const safeUrl = isSafeHttpsUrl(localizedGuide.downloadUrl) ? localizedGuide.downloadUrl.trim() : null;
  const command = localizedGuide.installCommand?.trim() || "";
  const steps = localizedGuide.steps.map((s) => s.trim()).filter(Boolean);

  const handleCopy = async () => {
    if (!command) return;
    const ok = await copyTextToClipboard(command);
    if (!ok) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopied(true);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  return (
    <div
      className={`sp-install-card${compact ? " is-compact" : ""}`}
      data-install-guide-target={targetId}
    >
      <div className="sp-install-card-head">
        <div className="sp-install-card-title-row">
          <strong className="sp-install-card-title">
            {tr("shared.installGuide.cardTitle", "下载与安装「{name}」", { name: adapterName })}
          </strong>
          {kind && (
            <span className="sp-harness-badge">
              {kind === "desktop"
                ? tr("shared.installGuide.kindDesktop", "桌面端")
                : tr("shared.installGuide.kindCli", "命令行")}
            </span>
          )}
        </div>
        <p className="sp-install-card-summary">{localizedGuide.summary}</p>
      </div>

      {command && (
        <div className="sp-install-cmd-row">
          <code className="sp-install-cmd" title={command}>
            {command}
          </code>
          <Button
            size="small"
            variant={copied ? "primary" : "default"}
            className="sp-install-copy-btn"
            aria-live="polite"
            onClick={() => void handleCopy()}
          >
            {copied
              ? tr("shared.installGuide.copied", "已复制")
              : tr("shared.installGuide.copyCommand", "复制命令")}
          </Button>
        </div>
      )}
      {command && <InstallCommandHint command={command} />}

      {steps.length > 0 && (
        <ol className="sp-install-steps">
          {steps.map((step, index) => (
            <li key={`${index}:${step}`}>{step}</li>
          ))}
        </ol>
      )}

      <div className="sp-install-card-actions">
        {safeUrl && (
          <Button
            size="small"
            variant="primary"
            data-action="open-install-download"
            onClick={() => openGuideUrl(bridge, safeUrl)}
          >
            {tr("shared.installGuide.openOfficial", "打开官方下载页 ↗")}
          </Button>
        )}
        {onRescan && (
          <Button size="small" busy={rescanning} onClick={onRescan}>
            {tr("shared.installGuide.rescanAfter", "安装后重新扫描")}
          </Button>
        )}
      </div>
    </div>
  );
}

export interface HarnessUninstalledGuideListProps {
  items: readonly HarnessInstallGuideAdapterLike[];
  focusTargetId?: string | null;
  discovering?: boolean;
  onRescan?: () => void;
}

export function HarnessUninstalledGuideList({
  items,
  focusTargetId,
  discovering = false,
  onRescan,
}: HarnessUninstalledGuideListProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() =>
    focusTargetId ? new Set([focusTargetId]) : new Set(),
  );
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!focusTargetId) return;
    setExpandedIds((prev) => {
      if (prev.has(focusTargetId)) return prev;
      const next = new Set(prev);
      next.add(focusTargetId);
      return next;
    });
  }, [focusTargetId]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  if (items.length === 0) return null;

  const toggleExpand = (targetId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      return next;
    });
  };

  const handleQuickCopy = async (targetId: string, command: string) => {
    const ok = await copyTextToClipboard(command);
    if (!ok) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopiedId(targetId);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId(null);
    }, 1500);
  };

  return (
    <div className="sp-install-guide-list" data-uninstalled-guides="">
      {items.map((adapter) => {
        const guide = resolveHarnessInstallGuide(adapter.installGuide!, locale);
        const expanded = expandedIds.has(adapter.targetId);
        const safeUrl = isSafeHttpsUrl(guide.downloadUrl) ? guide.downloadUrl.trim() : null;
        const command = guide.installCommand?.trim() || "";
        const steps = guide.steps.map((s) => s.trim()).filter(Boolean);
        const isFocused = Boolean(focusTargetId && focusTargetId === adapter.targetId);
        return (
          <div
            key={adapter.targetId}
            className={`sp-install-row${expanded ? " is-expanded" : ""}${isFocused ? " is-focused" : ""}`}
            data-install-guide-row={adapter.targetId}
          >
            <div className="sp-install-row-top">
              <div className="sp-install-row-main">
                <div className="sp-install-card-title-row">
                  <strong className="sp-install-row-name" title={adapter.targetId}>{adapter.displayName}</strong>
                  {adapter.kind && (
                    <span className="sp-install-kind-pill">
                      {adapter.kind === "desktop"
                        ? tr("shared.installGuide.kindDesktop", "桌面端")
                        : tr("shared.installGuide.kindCli", "命令行")}
                    </span>
                  )}
                </div>
                <p className="sp-install-card-summary">{guide.summary}</p>
              </div>
              <div className="sp-install-row-actions">
                {command && (
                  <Button
                    size="small"
                    variant={copiedId === adapter.targetId ? "primary" : "default"}
                    onClick={() => void handleQuickCopy(adapter.targetId, command)}
                  >
                    {copiedId === adapter.targetId
                      ? tr("shared.installGuide.copied", "已复制")
                      : tr("shared.installGuide.copyCommand", "复制命令")}
                  </Button>
                )}
                {safeUrl && (
                  <Button size="small" variant="quiet" onClick={() => openGuideUrl(bridge, safeUrl)}>
                    {tr("shared.installGuide.downloadShort", "官网下载 ↗")}
                  </Button>
                )}
                <button
                  type="button"
                  className="sp-harness-fold-toggle sp-install-expand-btn"
                  aria-expanded={expanded}
                  onClick={() => toggleExpand(adapter.targetId)}
                >
                  {expanded
                    ? tr("shared.installGuide.hideSteps", "收起步骤")
                    : tr("shared.installGuide.showSteps", "安装步骤")}
                </button>
              </div>
            </div>

            {expanded && (
              <div className="sp-install-row-detail">
                {command && (
                  <div className="sp-install-cmd-row">
                    <code className="sp-install-cmd" title={command}>
                      {command}
                    </code>
                  </div>
                )}
                {command && <InstallCommandHint command={command} />}
                {steps.length > 0 && (
                  <ol className="sp-install-steps">
                    {steps.map((step, index) => (
                      <li key={`${index}:${step}`}>{step}</li>
                    ))}
                  </ol>
                )}
                {onRescan && (
                  <div className="sp-install-row-foot">
                    <span className="sp-meta">
                      {tr("shared.installGuide.rescanHint", "装好并登录后，点「重新扫描」，就能在这里信任并使用它。")}
                    </span>
                    <Button size="small" busy={discovering} onClick={onRescan}>
                      {tr("shared.harness.rescan", "重新扫描")}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
