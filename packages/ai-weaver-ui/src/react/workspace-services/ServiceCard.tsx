import type {
  WorkspaceServiceLogLine,
  WorkspaceServiceSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button, StatusBadge } from "../controls.js";
import { AnimatedCollapse } from "../motion-primitives.js";
import {
  formatCommandDisplay,
  formatLogTime,
  formatServiceRuntimeError,
  formatServiceSystemLog,
  isOpenableHttpUrl,
  serviceStatusLabel,
  serviceStatusTone,
} from "./types.js";

export interface ServiceLogsState {
  loading: boolean;
  lines: readonly WorkspaceServiceLogLine[];
  truncated: boolean;
  totalLines: number;
  error?: string;
}

export interface ServiceCardProps {
  snapshot: WorkspaceServiceSnapshot;
  readOnly: boolean;
  busyAction: "start" | "stop" | "restart" | "delete" | null;
  logsOpen: boolean;
  logsState?: ServiceLogsState;
  copiedKey: string | null;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onToggleLogs: () => void;
  onRefreshLogs: () => void;
  onCopyLogs: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onCopyUrl: (url: string, key: string) => void;
  onOpenUrl: (url: string) => void;
}

export function ServiceCard({
  snapshot,
  readOnly,
  busyAction,
  logsOpen,
  logsState,
  copiedKey,
  onStart,
  onStop,
  onRestart,
  onToggleLogs,
  onRefreshLogs,
  onCopyLogs,
  onEdit,
  onDelete,
  onCopyUrl,
  onOpenUrl,
}: ServiceCardProps) {
  useUiLocale();
  const { spec, status } = snapshot;
  const isActive = status === "ready" || status === "starting";
  const restartRequired = Boolean(snapshot.restartRequired);
  const protocol = spec.port?.protocol ?? "http";
  const url = snapshot.url;
  const canOpen = isOpenableHttpUrl(url, restartRequired ? undefined : protocol);
  const urlCopyKey = `svc-url:${spec.id}`;
  const logsCopyKey = `svc-logs:${spec.id}`;
  const cmdDisplay = formatCommandDisplay(spec.command);
  const preferredPort = spec.port?.preferred;
  const envVar = spec.port?.envVar;
  const runtimeError = formatServiceRuntimeError(snapshot);

  return (
    <article
      className="sp-ws-card"
      data-service-id={spec.id}
      data-status={status}
      data-restart-required={restartRequired ? "true" : undefined}
    >
      <div className="sp-ws-card-head">
        <div className="sp-ws-card-identity">
          <div className="sp-ws-card-title-row">
            <h4 className="sp-ws-card-name" title={spec.name}>
              {spec.name}
            </h4>
            <StatusBadge tone={serviceStatusTone(status)}>
              {serviceStatusLabel(status)}
            </StatusBadge>
            {restartRequired && (
              <span className="sp-ws-pill" data-tone="waiting" data-testid="service-restart-required-badge">
                {tr("shared.services.badge.restartRequired", "待重启生效")}
              </span>
            )}
            <span className="sp-ws-code-tag" title={spec.id}>
              {spec.id}
            </span>
            {spec.autoStart && (
              <span className="sp-ws-pill" data-tone="info">
                {tr("shared.services.badge.autoStart", "自动启动")}
              </span>
            )}
          </div>
          <span className="sp-ws-cmd" title={cmdDisplay}>
            {cmdDisplay}
          </span>
        </div>

        <div className="sp-ws-card-actions">
          {!readOnly && !isActive && (
            <Button
              size="small"
              variant="primary"
              busy={busyAction === "start"}
              disabled={busyAction !== null}
              data-action="service-start"
              onClick={onStart}
            >
              {tr("shared.services.action.start", "启动")}
            </Button>
          )}
          {!readOnly && isActive && (
            <>
              <Button
                size="small"
                variant={restartRequired ? "primary" : undefined}
                busy={busyAction === "restart"}
                disabled={busyAction !== null}
                data-action="service-restart"
                onClick={onRestart}
              >
                {tr("shared.services.action.restart", "重启")}
              </Button>
              <Button
                size="small"
                variant="danger"
                busy={busyAction === "stop"}
                disabled={busyAction !== null}
                data-action="service-stop"
                onClick={onStop}
              >
                {tr("shared.services.action.stop", "停止")}
              </Button>
            </>
          )}
          <Button
            size="small"
            variant="quiet"
            aria-expanded={logsOpen}
            data-action="service-logs"
            onClick={onToggleLogs}
          >
            {logsOpen
              ? tr("shared.services.action.hideLogs", "收起日志")
              : tr("shared.services.action.logs", "日志")}
          </Button>
          {!readOnly && (
            <>
              <Button
                size="small"
                variant="quiet"
                disabled={busyAction !== null}
                data-action="service-edit"
                onClick={onEdit}
              >
                {tr("shared.services.action.edit", "编辑")}
              </Button>
              <Button
                size="small"
                variant="quiet"
                className="sp-button--danger"
                disabled={busyAction !== null}
                data-action="service-delete"
                onClick={onDelete}
              >
                {tr("shared.services.action.delete", "删除")}
              </Button>
            </>
          )}
        </div>
      </div>

      {(snapshot.port !== undefined || url) && (
        <div className="sp-ws-endpoint">
          {snapshot.port !== undefined && (
            <span className="sp-ws-port-badge" data-testid="service-port">
              :{snapshot.port}
            </span>
          )}
          {snapshot.fallbackFromPreferred &&
            preferredPort !== undefined &&
            snapshot.port !== undefined && (
              <span className="sp-ws-pill sp-ws-pill--mono" data-tone="waiting" data-testid="service-fallback-badge">
                {tr(
                  "shared.services.badge.preferredFallback",
                  "偏好 :{preferred} 已占用 → 已分配 :{port}",
                  { preferred: preferredPort, port: snapshot.port },
                )}
              </span>
            )}
          {url && (
            <span className="sp-ws-url" title={url} data-testid="service-url">
              {url}
            </span>
          )}
          {url && (
            <div className="sp-ws-endpoint-actions">
              {canOpen && (
                <Button
                  size="small"
                  data-action="service-open-url"
                  onClick={() => onOpenUrl(url)}
                >
                  <svg className="sp-ws-ico" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M14 5h5v5M10 14 19 5M19 14v5H5V5h5" />
                  </svg>
                  <span>{tr("shared.services.action.open", "打开")}</span>
                </Button>
              )}
              <Button
                size="small"
                variant="quiet"
                data-action="service-copy-url"
                onClick={() => onCopyUrl(url, urlCopyKey)}
              >
                {copiedKey === urlCopyKey
                  ? tr("shared.services.action.copied", "已复制")
                  : tr("shared.services.action.copy", "复制")}
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="sp-ws-meta-row">
        <span className="sp-ws-meta-item sp-ws-meta-item--mono">{protocol.toUpperCase()}</span>
        {!isActive && preferredPort !== undefined && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
            {tr("shared.services.badge.preferred", "偏好 :{port}", { port: preferredPort })}
          </span>
        )}
        {envVar && envVar !== "PORT" && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
            {tr("shared.services.meta.envVar", "变量 {envVar}", { envVar })}
          </span>
        )}
        {spec.cwd && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono" title={spec.cwd}>
            {tr("shared.services.meta.cwd", "目录 {cwd}", { cwd: spec.cwd })}
          </span>
        )}
        {protocol !== "tcp" && spec.healthPath && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono" title={spec.healthPath}>
            {tr("shared.services.meta.health", "探活 {path}", { path: spec.healthPath })}
          </span>
        )}
        {snapshot.pid !== undefined && isActive && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
            {tr("shared.services.badge.pid", "PID {pid}", { pid: snapshot.pid })}
          </span>
        )}
        {!isActive && snapshot.exitCode !== undefined && snapshot.exitCode !== null && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
            {tr("shared.services.badge.exitCode", "退出码 {code}", { code: snapshot.exitCode })}
          </span>
        )}
        {!isActive && snapshot.signal && (
          <span className="sp-ws-meta-item sp-ws-meta-item--mono">
            {tr("shared.services.badge.signal", "信号 {signal}", { signal: snapshot.signal })}
          </span>
        )}
      </div>

      {restartRequired && (
        <p className="sp-ws-warn-inline" role="status" data-testid="service-restart-required-note">
          {tr(
            "shared.services.notice.restartRequired",
            "当前仍在运行旧配置进程，上方已保存的新配置需重启服务后生效。",
          )}
        </p>
      )}

      {runtimeError && (
        <p className="sp-ws-error-inline" role="alert">
          {runtimeError}
        </p>
      )}

      <AnimatedCollapse open={logsOpen} unmountOnExit>
        <div className="sp-ws-logs" data-testid={`service-logs-${spec.id}`}>
          <div className="sp-ws-logs-head">
            <span className="sp-ws-logs-title">
              <span>{tr("shared.services.logs.title", "运行日志")}</span>
              {logsState && !logsState.loading && (
                <span className="sp-ws-logs-meta">
                  {logsState.truncated
                    ? tr("shared.services.logs.truncated", "仅保留最近 {count} 行（总计 {total} 行）", {
                        count: logsState.lines.length,
                        total: logsState.totalLines,
                      })
                    : tr("shared.services.logs.count", "{count} 行", {
                        count: logsState.lines.length,
                      })}
                </span>
              )}
            </span>
            <div className="sp-ws-logs-actions">
              <Button
                size="small"
                variant="quiet"
                busy={Boolean(logsState?.loading)}
                data-action="service-logs-refresh"
                onClick={onRefreshLogs}
              >
                {tr("shared.services.action.refresh", "刷新")}
              </Button>
              {logsState && logsState.lines.length > 0 && (
                <Button
                  size="small"
                  variant="quiet"
                  data-action="service-logs-copy"
                  onClick={onCopyLogs}
                >
                  {copiedKey === logsCopyKey
                    ? tr("shared.services.action.copied", "已复制")
                    : tr("shared.services.action.copy", "复制")}
                </Button>
              )}
            </div>
          </div>

          {logsState?.error ? (
            <p className="sp-ws-error-inline" role="alert">
              {logsState.error}
            </p>
          ) : logsState?.loading && logsState.lines.length === 0 ? (
            <p className="sp-ws-logs-empty">
              {tr("shared.services.logs.loading", "正在加载日志…")}
            </p>
          ) : !logsState || logsState.lines.length === 0 ? (
            <p className="sp-ws-logs-empty">
              {tr("shared.services.logs.empty", "暂无日志输出。")}
            </p>
          ) : (
            <div className="sp-ws-logs-viewport" role="log" aria-live="off">
              {logsState.lines.map((line) => (
                <div
                  key={line.seq}
                  className="sp-ws-log-line"
                  data-stream={line.stream}
                >
                  <span className="sp-ws-log-ts">{formatLogTime(line.ts)}</span>
                  <span className="sp-ws-log-text">
                    {line.stream === "system" ? formatServiceSystemLog(line.text) : line.text}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </AnimatedCollapse>
    </article>
  );
}
