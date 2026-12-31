import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  HOST_MCP_STALE_EVENT,
  type HarnessRecoveryAction,
  type HostMcpStaleStatus,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import { Button, ConfirmDialog, Notice } from "./controls.js";
import { formatVortexError } from "./errors.js";
import { usePaperToast } from "./paper-toast.js";

export interface HostMcpReloadBannerProps {
  /** Optional controlled list of host MCP statuses. When omitted, auto-loads via `hostMcp.status` & `hostMcp.stale.changed`. */
  items?: readonly HostMcpStaleStatus[];
  /** Optional targetId filter (e.g. "antigravity"). */
  targetId?: string;
  /** Optional custom reload handler; defaults to `bridge.invoke("hostMcp.reload", ...)`. */
  onReload?: (
    targetId: string,
    action: HarnessRecoveryAction,
    confirmed?: boolean,
  ) => Promise<{
    recovered?: boolean;
    suggestedAction?: HarnessRecoveryAction;
    reason?: string;
    items?: readonly HostMcpStaleStatus[];
  } | void> | void;
  onDismiss?: () => void;
  className?: string;
}

function summarizeCounts(status: HostMcpStaleStatus): string {
  const parts: string[] = [];
  const liveSec = status.liveCounts?.["hikoo-secretary"];
  const liveGrp = status.liveCounts?.["hikoo-group-chat"];
  const liveRelay = status.liveCounts?.["hikoo-relay"];
  if (typeof liveSec === "number") parts.push(tr("shared.hostMcp.secTools", "秘书 {count} 项", { count: liveSec }));
  if (typeof liveGrp === "number") parts.push(tr("shared.hostMcp.grpTools", "群聊 {count} 项", { count: liveGrp }));
  if (typeof liveRelay === "number") parts.push(tr("shared.hostMcp.relayTools", "接力 {count} 项", { count: liveRelay }));
  return parts.join(" / ");
}

function describeStatus(status: HostMcpStaleStatus): string {
  const versionPart = status.providerVersion ? ` v${status.providerVersion}` : "";
  const counts = summarizeCounts(status);
  if (status.reason === "BRIDGE_VERSION_MISMATCH") {
    const oldVer = status.connectedAdapterVersion ? `v${status.connectedAdapterVersion}` : tr("shared.hostMcp.oldBridge", "旧版");
    const newVer = status.adapterVersion ? `v${status.adapterVersion}` : tr("shared.hostMcp.newBridge", "新版");
    const countSuffix = counts ? tr("shared.hostMcp.mismatchCountsSuffix", "，含{counts}工具", { counts }) : "";
    return tr(
      "shared.hostMcp.bridgeMismatch",
      "当前宿主仍使用 {oldVer} MCP 连接（已升级至 {newVer}{countSuffix}）；刷新或重启宿主应用后将自动对齐并隐藏此提示。",
      { oldVer, newVer, countSuffix },
    );
  }
  const countText = counts ? tr("shared.hostMcp.countParen", "（{counts}工具）", { counts }) : "";
  return tr(
    "shared.hostMcp.toolsStale",
    "主应用{versionPart}{countText} MCP 工具清单已更新，当前宿主缓存尚未同步；点击刷新即可让新旧模型发现全部工具。",
    { versionPart, countText },
  );
}

/**
 * Compact paper-and-ink banner prompting the user to reload host MCP tools (or confirm desktop app reopen)
 * whenever a host-MCP provider plugin or harness adapter upgrades. Auto-dismisses once aligned.
 */
export function HostMcpReloadBanner({
  items: controlledItems,
  targetId,
  onReload,
  onDismiss,
  className = "",
}: HostMcpReloadBannerProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const controlled = controlledItems !== undefined;
  const controlledItemsRef = useRef(controlledItems);
  controlledItemsRef.current = controlledItems;

  const [fetchedItems, setFetchedItems] = useState<HostMcpStaleStatus[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const setError = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );
  const [confirmReopenTarget, setConfirmReopenTarget] = useState<HostMcpStaleStatus | null>(null);
  const [reopenSuggestedIds, setReopenSuggestedIds] = useState<Record<string, boolean>>({});

  const loadStatus = useCallback(async () => {
    if (controlled || !bridge) return;
    try {
      const res = await bridge.invoke<{ items?: HostMcpStaleStatus[] }>("hostMcp.status", {});
      if (Array.isArray(res?.items)) setFetchedItems(res.items);
      return res?.items;
    } catch {
      // Host environments without hostMcp.status stay quiet.
      return undefined;
    }
  }, [controlled, bridge]);

  useEffect(() => {
    if (!controlled) void loadStatus();
  }, [controlled, loadStatus]);

  useUiEvent(HOST_MCP_STALE_EVENT, (raw) => {
    if (controlled) return;
    const payload = raw as { items?: HostMcpStaleStatus[] } | undefined;
    if (Array.isArray(payload?.items)) {
      setFetchedItems(payload.items);
      setError("");
    } else {
      void loadStatus();
    }
  });

  useUiEvent("throne.reconnected", () => {
    if (!controlled) void loadStatus();
  });

  const activeItems = useMemo(() => {
    const list = controlled ? controlledItems : fetchedItems;
    return list.filter((item) => item.stale && (!targetId || item.targetId === targetId));
  }, [controlled, controlledItems, fetchedItems, targetId]);

  if (activeItems.length === 0) return null;

  const triggerReload = async (
    item: HostMcpStaleStatus,
    action: HarnessRecoveryAction,
    confirmed?: boolean,
  ) => {
    const key = `${item.targetId}:${action}`;
    if (busyKey) return;
    setBusyKey(key);
    setError("");
    try {
      const res:
        | {
            recovered?: boolean;
            suggestedAction?: HarnessRecoveryAction;
            reason?: string;
            items?: readonly HostMcpStaleStatus[];
          }
        | void = onReload
        ? await onReload(item.targetId, action, confirmed)
        : bridge
          ? await bridge.invoke<{ recovered?: boolean; suggestedAction?: HarnessRecoveryAction; reason?: string }>(
              "hostMcp.reload",
              { targetId: item.targetId, action, ...(confirmed === true ? { confirmed: true } : {}) },
            )
          : undefined;
      if (action === "reopen-desktop") setConfirmReopenTarget(null);
      const refreshed: readonly HostMcpStaleStatus[] | undefined = !controlled
        ? await loadStatus()
        : res?.items;
      const latestList = refreshed ?? (controlled ? controlledItemsRef.current : undefined);
      const latestEntry = latestList?.find((entry) => entry.targetId === item.targetId);
      const stillStale = latestList ? Boolean(latestEntry?.stale) : item.stale;
      if (!stillStale) {
        setReopenSuggestedIds((prev) => {
          if (!prev[item.targetId]) return prev;
          const next = { ...prev };
          delete next[item.targetId];
          return next;
        });
      } else if (res?.suggestedAction === "reopen-desktop") {
        setReopenSuggestedIds((prev) => ({ ...prev, [item.targetId]: true }));
      }
      const latestReason = latestEntry?.reason ?? item.reason;
      if (
        action === "reload-mcp" &&
        stillStale &&
        (latestReason === "BRIDGE_VERSION_MISMATCH" || res?.suggestedAction === "reopen-desktop" || res?.recovered === false)
      ) {
        toast.push({
          id: `host-mcp-reload-${item.targetId}`,
          tone: "info",
          text: tr(
            "shared.hostMcp.reloadedNeedReopen",
            "已刷新工具清单缓存；如需切换到新版 MCP 连接，请点击「重启宿主以刷新」。",
          ),
        });
      }
    } catch (err) {
      const details = (err as { details?: { code?: string } })?.details;
      if (details?.code === "RECOVERY_CONFIRM_REQUIRED") {
        setConfirmReopenTarget(item);
      } else {
        setError(formatVortexError(err));
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className={`sp-host-mcp-banner-stack${className ? ` ${className}` : ""}`}>
      {activeItems.map((item) => {
        const displayName = item.displayName || item.targetId;
        const showReopen =
          item.suggestedAction === "reopen-desktop" ||
          item.reason === "BRIDGE_VERSION_MISMATCH" ||
          reopenSuggestedIds[item.targetId];
        return (
          <Notice
            key={item.targetId}
            tone="warn"
            className="sp-host-mcp-banner"
            title={tr("shared.hostMcp.title", "宿主 MCP 工具清单待刷新（{name}）", { name: displayName })}
            text={describeStatus(item)}
            actions={
              <>
                <Button
                  size="small"
                  variant="primary"
                  busy={busyKey === `${item.targetId}:reload-mcp`}
                  disabled={Boolean(busyKey)}
                  onClick={() => void triggerReload(item, "reload-mcp")}
                >
                  {tr("shared.hostMcp.reloadButton", "刷新宿主 MCP")}
                </Button>
                {showReopen && (
                  <Button
                    size="small"
                    disabled={Boolean(busyKey)}
                    onClick={() => setConfirmReopenTarget(item)}
                  >
                    {tr("shared.hostMcp.reopenButton", "重启宿主以刷新")}
                  </Button>
                )}
                {onDismiss && (
                  <Button size="small" variant="quiet" disabled={Boolean(busyKey)} onClick={onDismiss}>
                    {tr("shared.hostMcp.dismiss", "稍后")}
                  </Button>
                )}
              </>
            }
          />
        );
      })}

      <ConfirmDialog
        open={Boolean(confirmReopenTarget)}
        title={tr("shared.hostMcp.reopenConfirmTitle", "重启宿主应用以刷新 MCP 连接？")}
        text={tr(
          "shared.hostMcp.reopenConfirmText",
          "将关闭并重新打开「{name}」，使其载入新版 MCP 连接与完整工具清单。重连对齐后本提示会自动消失。",
          { name: confirmReopenTarget?.displayName || confirmReopenTarget?.targetId || "" },
        )}
        confirmLabel={tr("shared.hostMcp.reopenConfirmAction", "确认重启宿主")}
        busy={Boolean(confirmReopenTarget && busyKey === `${confirmReopenTarget.targetId}:reopen-desktop`)}
        onCancel={() => setConfirmReopenTarget(null)}
        onConfirm={() => {
          if (confirmReopenTarget) void triggerReload(confirmReopenTarget, "reopen-desktop", true);
        }}
      />
    </div>
  );
}
