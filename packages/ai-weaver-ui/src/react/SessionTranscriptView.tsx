import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  HarnessMessage,
  HarnessMessagePart,
  HarnessTurnEvent,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { copyTextToClipboard } from "../markdown.js";
import {
  transcriptCopiedLabel,
  transcriptCopyMarkdownLabel,
  transcriptLiveErrorLabel,
  transcriptLivePendingLabel,
  transcriptLiveRunningLabel,
} from "../markdown-messages.js";
import { useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { MarkdownContent } from "./markdown.js";
import { AnimatedCollapse } from "./motion-primitives.js";
import { PaperTooltip } from "./popover.js";
import {
  TranscriptMessage,
  TranscriptStream,
  type TranscriptLayout,
  type TranscriptMode,
} from "./transcript-message.js";

export interface SessionLiveTurn {
  messageId: string;
  role?: "assistant" | "system";
  modelId?: string;
  createdAt?: string;
  anchorSeq?: number;
  anchorMessageId?: string;
  parts: readonly HarnessMessagePart[];
  status?: "running" | "error";
  error?: string;
}

export interface SessionTranscriptViewProps {
  messages: readonly HarnessMessage[];
  liveTurn?: SessionLiveTurn | null;
  liveAvatar?: ReactNode;
  mode?: TranscriptMode;
  layout?: TranscriptLayout;
  /** True while transcript messages are loading; hides `emptyText` and shows a loading skeleton. */
  loading?: boolean;
  /** Optional status caption displayed while `loading` is true. */
  loadingText?: string;
  emptyText?: string;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  loadOlderLabel?: string;
  roleLabels?: Partial<Record<HarnessMessage["role"], string>>;
  formatTime?: (iso?: string) => string;
  className?: string;
}

const DEFAULT_ROLE_LABELS: Record<HarnessMessage["role"], string> = {
  user: "用户",
  assistant: "助手",
  system: "系统",
};

const TOOL_STATUS_LABELS: Record<NonNullable<Extract<HarnessMessagePart, { type: "tool" }>["status"]>, string> = {
  pending: "等待中",
  running: "执行中",
  completed: "已完成",
  error: "失败",
};

export function transcriptFoldKey(
  messageId: string,
  part: HarnessMessagePart,
  partIndex: number,
): string {
  if (part.type === "tool") return `${messageId}:tool:${part.callId ?? partIndex}`;
  return `${messageId}:${part.type}:${partIndex}`;
}

export interface ToolGroupSummary {
  readonly messageCount: number;
  readonly toolCount: number;
  readonly reasoningCount: number;
  readonly patchCount: number;
  readonly fileCount: number;
  readonly errorCount: number;
  readonly toolCounts: ReadonlyArray<{ readonly name: string; readonly count: number }>;
  readonly firstCreatedAt?: string;
  readonly lastCreatedAt?: string;
  readonly modelId?: string;
}

export type TranscriptRenderItem =
  | { readonly kind: "message"; readonly key: string; readonly message: HarnessMessage }
  | {
      readonly kind: "tool-group";
      readonly key: string;
      readonly messages: readonly HarnessMessage[];
      readonly summary: ToolGroupSummary;
    };

/**
 * Pure presentation predicate: returns true only for assistant messages containing
 * tool/reasoning/patch/file activity with zero non-empty text and zero notices.
 */
export function isCollapsibleToolActivityMessage(message: HarnessMessage): boolean {
  if (message.role !== "assistant" || message.parts.length === 0) return false;
  let hasActivity = false;
  for (const part of message.parts) {
    if (part.type === "notice") return false;
    if (part.type === "text") {
      if (part.text.trim().length > 0) return false;
      continue;
    }
    hasActivity = true;
  }
  return hasActivity;
}

export function summarizeToolGroup(messages: readonly HarnessMessage[]): ToolGroupSummary {
  let toolCount = 0;
  let reasoningCount = 0;
  let patchCount = 0;
  let fileCount = 0;
  let errorCount = 0;
  const freq = new Map<string, number>();
  let firstCreatedAt: string | undefined;
  let lastCreatedAt: string | undefined;
  let modelId: string | undefined;

  for (const msg of messages) {
    if (msg.createdAt) {
      if (!firstCreatedAt) firstCreatedAt = msg.createdAt;
      lastCreatedAt = msg.createdAt;
    }
    if (msg.modelId) modelId = msg.modelId;
    for (const part of msg.parts) {
      if (part.type === "tool") {
        toolCount += 1;
        if (part.status === "error") errorCount += 1;
        const name = (part.name || "tool").trim() || "tool";
        freq.set(name, (freq.get(name) ?? 0) + 1);
      } else if (part.type === "reasoning") {
        reasoningCount += 1;
      } else if (part.type === "patch") {
        patchCount += 1;
      } else if (part.type === "file") {
        fileCount += 1;
      }
    }
  }

  const toolCounts = [...freq.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  return {
    messageCount: messages.length,
    toolCount,
    reasoningCount,
    patchCount,
    fileCount,
    errorCount,
    toolCounts,
    ...(firstCreatedAt ? { firstCreatedAt } : {}),
    ...(lastCreatedAt ? { lastCreatedAt } : {}),
    ...(modelId ? { modelId } : {}),
  };
}

/**
 * Pure O(N) grouping of adjacent tool/reasoning-only assistant messages (`>= 2`).
 * Single items stay unwrapped; text/notice/user/system messages split immediately.
 * Group keys anchor to the first message's id so `onLoadOlder` never shifts state.
 */
export function groupTranscriptMessages(messages: readonly HarnessMessage[]): TranscriptRenderItem[] {
  const out: TranscriptRenderItem[] = [];
  let run: HarnessMessage[] = [];

  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      out.push({ kind: "message", key: run[0].id, message: run[0] });
    } else {
      out.push({
        kind: "tool-group",
        key: run[0].id,
        messages: run,
        summary: summarizeToolGroup(run),
      });
    }
    run = [];
  };

  for (const message of messages) {
    if (isCollapsibleToolActivityMessage(message)) {
      run.push(message);
    } else {
      flush();
      out.push({ kind: "message", key: message.id, message });
    }
  }
  flush();
  return out;
}

export function applyTurnEventToLiveTurn(
  current: SessionLiveTurn | null,
  event: HarnessTurnEvent,
): SessionLiveTurn | null {
  if (event.type === "turn-started") {
    const sameTurn = current && current.messageId === event.messageId;
    if (sameTurn) {
      const { error: _clearedError, ...rest } = current;
      return {
        ...rest,
        role: current.role ?? "assistant",
        createdAt: current.createdAt || new Date().toISOString(),
        status: "running",
      };
    }
    return {
      messageId: event.messageId,
      role: "assistant",
      createdAt: new Date().toISOString(),
      parts: [],
      status: "running",
    };
  }
  if (event.type === "session-closed" || event.type === "metrics" || event.type === "async-reply") return current;
  if (event.type === "turn-completed") {
    if (current && current.messageId !== "pending" && current.messageId !== event.result.messageId) {
      return current;
    }
    const base: SessionLiveTurn =
      current && current.messageId === event.result.messageId
        ? current
        : { messageId: event.result.messageId, role: "assistant", parts: [] };
    const hasText = base.parts.some((p) => p.type === "text" && p.text.trim());
    const parts =
      !hasText && event.result.text
        ? [...base.parts, { type: "text" as const, text: event.result.text }]
        : base.parts;
    return {
      ...base,
      ...(event.result.servedModel ? { modelId: event.result.servedModel } : {}),
      parts,
      status: event.result.complete ? "running" : "error",
      ...(event.result.error ? { error: event.result.error } : {}),
    };
  }
  if (event.type === "turn-failed") {
    if (current && current.messageId !== "pending" && current.messageId !== event.messageId) {
      return current;
    }
    const base: SessionLiveTurn =
      current && current.messageId === event.messageId
        ? current
        : { messageId: event.messageId, role: "assistant", parts: [] };
    return {
      ...base,
      parts: [...base.parts, { type: "notice", level: "error", text: event.error }],
      status: "error",
      error: event.error,
    };
  }
  if (event.type === "notice") {
    const base: SessionLiveTurn = current ?? {
      messageId: event.messageId ?? "live-notice",
      role: "assistant",
      parts: [],
      status: "running",
    };
    return {
      ...base,
      parts: [
        ...base.parts,
        {
          type: "notice",
          text: event.text,
          ...(event.level ? { level: event.level } : {}),
          ...(event.code ? { code: event.code } : {}),
        },
      ],
    };
  }

  if (!("messageId" in event)) return current;

  const base: SessionLiveTurn =
    current && current.messageId === event.messageId
      ? current
      : { messageId: event.messageId, role: "assistant", parts: [], status: "running" };
  const nextParts = [...base.parts];

  if (event.type === "text-delta") {
    const last = nextParts[nextParts.length - 1];
    if (last?.type === "text") {
      nextParts[nextParts.length - 1] = { type: "text", text: last.text + event.delta };
    } else {
      nextParts.push({ type: "text", text: event.delta });
    }
    return { ...base, parts: nextParts, status: "running" };
  }

  if (event.type === "reasoning-delta") {
    const last = nextParts[nextParts.length - 1];
    if (last?.type === "reasoning") {
      nextParts[nextParts.length - 1] = { type: "reasoning", text: last.text + event.delta };
    } else {
      nextParts.push({ type: "reasoning", text: event.delta });
    }
    return { ...base, parts: nextParts, status: "running" };
  }

  if (event.type === "tool-update") {
    const idx = event.callId
      ? nextParts.findIndex((p) => p.type === "tool" && p.callId === event.callId)
      : -1;
    const prev = idx >= 0 ? (nextParts[idx] as Extract<HarnessMessagePart, { type: "tool" }>) : undefined;
    const merged: Extract<HarnessMessagePart, { type: "tool" }> = {
      type: "tool",
      ...(event.callId ? { callId: event.callId } : prev?.callId ? { callId: prev.callId } : {}),
      name: event.name || prev?.name || "tool",
      status: event.status,
      ...(event.title !== undefined ? { title: event.title } : prev?.title ? { title: prev.title } : {}),
      ...(event.input !== undefined ? { input: event.input } : prev?.input ? { input: prev.input } : {}),
      ...(event.output !== undefined ? { output: event.output } : prev?.output ? { output: prev.output } : {}),
    };
    if (idx >= 0) nextParts[idx] = merged;
    else nextParts.push(merged);
    return { ...base, parts: nextParts, status: "running" };
  }

  return base;
}

function defaultFormatTime(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

const EMPTY_FOLDS: ReadonlySet<string> = new Set();

interface PartRendererProps {
  messageId: string;
  parts: readonly HarnessMessagePart[];
  openFolds: ReadonlySet<string>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
}

function MessageParts({ messageId, parts, openFolds, onToggleFold }: PartRendererProps) {
  useUiLocale();
  return (
    <>
      {parts.map((part, idx) => {
        const foldKey = transcriptFoldKey(messageId, part, idx);
        if (part.type === "text") {
          return (
            <MarkdownContent
              key={foldKey}
              text={part.text}
              variant="chat"
              className="spt-text"
            />
          );
        }
        if (part.type === "reasoning") {
          const open = openFolds.has(foldKey);
          return (
            <div
              key={foldKey}
              className="spt-reasoning"
              data-open={open ? "true" : "false"}
            >
              <button
                type="button"
                className="spt-fold-btn"
                aria-expanded={open}
                onClick={() => onToggleFold(messageId, foldKey, !open)}
              >
                <svg
                  className="sp-fold-chevron"
                  data-open={open ? "true" : "false"}
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
                <span>{tr("shared.transcript.reasoning", "思考过程")}</span>
              </button>
              <AnimatedCollapse open={open} unmountOnExit>
                <p>{part.text}</p>
              </AnimatedCollapse>
            </div>
          );
        }
        if (part.type === "tool") {
          const status = part.status ?? "completed";
          const open = openFolds.has(foldKey);
          const hasBody = Boolean(part.input || part.output);
          return (
            <div
              key={foldKey}
              className="spt-tool"
              data-open={open ? "true" : "false"}
            >
              <button
                type="button"
                className="spt-fold-btn"
                aria-expanded={open}
                onClick={() => onToggleFold(messageId, foldKey, !open)}
              >
                <svg
                  className="sp-fold-chevron"
                  data-open={open ? "true" : "false"}
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
                <span className="spt-tool-icon" aria-hidden="true">⚙</span>
                <span className="spt-tool-name" title={part.name}>{part.name}</span>
                {part.title && <span className="spt-tool-title">{part.title}</span>}
                <span className={`spt-tool-status ${status}`}>
                  {tr(`shared.transcript.status.${status}`, TOOL_STATUS_LABELS[status])}
                </span>
              </button>
              {hasBody && (
                <AnimatedCollapse open={open} unmountOnExit>
                  <div className="spt-tool-body">
                    {part.input && (
                      <div>
                        <div className="spt-tool-label">{tr("shared.transcript.toolInput", "输入")}</div>
                        <pre className="spt-code">{part.input}</pre>
                      </div>
                    )}
                    {part.output && (
                      <div>
                        <div className="spt-tool-label">{tr("shared.transcript.toolOutput", "输出")}</div>
                        <pre className="spt-code">{part.output}</pre>
                      </div>
                    )}
                  </div>
                </AnimatedCollapse>
              )}
            </div>
          );
        }
        if (part.type === "patch") {
          return (
            <div key={foldKey} className="spt-file">
              {tr("shared.transcript.patch", "改动")}{tr("shared.transcript.separator", "：")}{part.files.join("、")}
            </div>
          );
        }
        if (part.type === "file") {
          return (
            <div key={foldKey} className="spt-file">
              {tr("shared.transcript.file", "附件")}{tr("shared.transcript.separator", "：")}{part.filename ?? part.mimeType ?? tr("shared.transcript.file", "文件")}
            </div>
          );
        }
        return (
          <div key={foldKey} className="spt-notice" data-level={part.level ?? "warn"}>
            <span>{part.text}</span>
            {part.code && <span className="spt-notice-code">{part.code}</span>}
          </div>
        );
      })}
    </>
  );
}

interface TranscriptMessageRowProps {
  message: HarnessMessage;
  mode: TranscriptMode;
  authorLabel: string;
  formatTime: (iso?: string) => string;
  openFolds: ReadonlySet<string>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
}

export function extractHarnessMessageMarkdown(parts: readonly HarnessMessagePart[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && part.text.trim().length > 0) {
      chunks.push(part.text);
    }
  }
  return chunks.join("\n\n");
}

/**
 * Resolves where `liveTurn` should render inside `groupedItems` so user interjection messages
 * sent while the model is still thinking/streaming appear below the live bubble rather than
 * being pushed above it out of view.
 */
export function resolveTranscriptLiveTurnIndex(
  items: readonly TranscriptRenderItem[],
  liveTurn: SessionLiveTurn,
): number {
  if (liveTurn.anchorMessageId) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      const matched =
        item.kind === "message"
          ? item.message.id === liveTurn.anchorMessageId
          : item.messages.some((m) => m.id === liveTurn.anchorMessageId);
      if (matched) return i + 1;
    }
  }
  const liveMs = liveTurn.createdAt ? Date.parse(liveTurn.createdAt) : Number.NaN;
  if (Number.isFinite(liveMs)) {
    let insertAt = items.length;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item.kind !== "message" || item.message.role !== "user") break;
      const msgMs = item.message.createdAt ? Date.parse(item.message.createdAt) : Number.NaN;
      if (!Number.isFinite(msgMs) || msgMs <= liveMs) break;
      insertAt = i;
    }
    return insertAt;
  }
  return items.length;
}

const TranscriptCopyButton = memo(function TranscriptCopyButton({ rawText }: { rawText: string }) {
  useUiLocale();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const label = copied ? transcriptCopiedLabel() : transcriptCopyMarkdownLabel();
  const ariaLabel = transcriptCopyMarkdownLabel();

  const handleCopy = () => {
    void copyTextToClipboard(rawText).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1400);
    });
  };

  return (
    <PaperTooltip label={label}>
      <button
        type="button"
        className={`spt-action-btn${copied ? " is-copied" : ""}`}
        aria-label={ariaLabel}
        onClick={handleCopy}
      >
        {copied ? (
          <svg
            className="spt-action-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3.2 8.4 6.4 11.6 12.8 4.8" />
          </svg>
        ) : (
          <svg
            className="spt-action-icon"
            viewBox="0 0 16 16"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5" />
          </svg>
        )}
      </button>
    </PaperTooltip>
  );
});

function textPartsLength(parts: readonly HarnessMessagePart[]): number {
  let len = 0;
  for (const part of parts) {
    if (part.type === "text") len += part.text.length;
  }
  return len;
}

const TranscriptMessageRow = memo(function TranscriptMessageRow({
  message,
  mode,
  authorLabel,
  formatTime,
  openFolds,
  onToggleFold,
}: TranscriptMessageRowProps) {
  const timeLabel = formatTime(message.createdAt);
  const role = message.role === "user" ? "user" : message.role === "assistant" ? "assistant" : "system";
  const rawMarkdown = useMemo(() => extractHarnessMessageMarkdown(message.parts), [message.parts]);
  const collapsible = useMemo(() => {
    if (mode !== "history" || role !== "user") return undefined;
    const len = textPartsLength(message.parts);
    return len > 800 ? { textLength: len, maxChars: 800, label: "展开完整指令" } : undefined;
  }, [mode, role, message.parts]);

  return (
    <TranscriptMessage
      role={role}
      showByline
      author={authorLabel}
      meta={
        <>
          {timeLabel && <time className="spt-time">{timeLabel}</time>}
          {message.modelId && <span className="spt-model">{message.modelId}</span>}
        </>
      }
      actions={rawMarkdown.trim().length > 0 ? <TranscriptCopyButton rawText={rawMarkdown} /> : undefined}
      collapsible={collapsible}
    >
      <MessageParts
        messageId={message.id}
        parts={message.parts}
        openFolds={openFolds}
        onToggleFold={onToggleFold}
      />
    </TranscriptMessage>
  );
});

const TOOL_GROUP_SUMMARY_MAX_NAMES = 4;

interface TranscriptToolGroupRowProps {
  groupKey: string;
  messages: readonly HarnessMessage[];
  summary: ToolGroupSummary;
  authorLabel: string;
  formatTime: (iso?: string) => string;
  open: boolean;
  onToggleGroup: (messages: readonly HarnessMessage[]) => void;
  openFoldsByMessage: Record<string, ReadonlySet<string>>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
}

function formatGroupTimeRange(
  summary: ToolGroupSummary,
  formatTime: (iso?: string) => string,
): string {
  const start = formatTime(summary.firstCreatedAt);
  const end = formatTime(summary.lastCreatedAt);
  if (start && end && start !== end) return `${start} – ${end}`;
  return start || end;
}

function formatGroupHeadline(summary: ToolGroupSummary): string {
  if (summary.toolCount > 0 && summary.reasoningCount > 0) {
    const tools = tr("shared.transcript.toolGroupTools", "执行 {count} 次工具调用", {
      count: summary.toolCount,
    });
    const reasoning = tr("shared.transcript.toolGroupReasoningStep", "{count} 段思考", {
      count: summary.reasoningCount,
    });
    return `${tools} · ${reasoning}`;
  }
  if (summary.toolCount > 0) {
    return tr("shared.transcript.toolGroupTools", "执行 {count} 次工具调用", {
      count: summary.toolCount,
    });
  }
  if (summary.reasoningCount > 0) {
    return tr("shared.transcript.toolGroupReasoning", "{count} 段连续思考", {
      count: summary.reasoningCount,
    });
  }
  return tr("shared.transcript.toolGroupActivity", "{count} 步中间执行记录", {
    count: summary.messageCount,
  });
}

function formatGroupDetail(summary: ToolGroupSummary): { short: string; full: string } {
  const fullParts = summary.toolCounts.map((item) =>
    item.count > 1 ? `${item.name} ×${item.count}` : item.name,
  );
  const visibleParts = fullParts.slice(0, TOOL_GROUP_SUMMARY_MAX_NAMES);
  const hiddenCount = fullParts.length - visibleParts.length;
  if (hiddenCount > 0) {
    visibleParts.push(tr("shared.transcript.toolGroupMoreTools", "等 {count} 项", { count: hiddenCount }));
  }
  if (summary.patchCount > 0) {
    const label = tr("shared.transcript.toolGroupPatchCount", "{count} 处改动", { count: summary.patchCount });
    visibleParts.push(label);
    fullParts.push(label);
  }
  if (summary.fileCount > 0) {
    const label = tr("shared.transcript.toolGroupFileCount", "{count} 个附件", { count: summary.fileCount });
    visibleParts.push(label);
    fullParts.push(label);
  }
  if (visibleParts.length === 0) {
    const fallback = tr("shared.transcript.toolGroupSteps", "{count} 条消息", { count: summary.messageCount });
    return { short: fallback, full: fallback };
  }
  return { short: visibleParts.join(" · "), full: fullParts.join(" · ") };
}

const TranscriptToolGroupRow = memo(function TranscriptToolGroupRow({
  groupKey,
  messages,
  summary,
  authorLabel,
  formatTime,
  open,
  onToggleGroup,
  openFoldsByMessage,
  onToggleFold,
}: TranscriptToolGroupRowProps) {
  useUiLocale();
  const panelId = useId();
  const timeRange = formatGroupTimeRange(summary, formatTime);
  const headline = formatGroupHeadline(summary);
  const detail = formatGroupDetail(summary);
  const hasError = summary.errorCount > 0;

  return (
    <TranscriptMessage
      role="assistant"
      showByline
      author={authorLabel}
      meta={
        <>
          {timeRange && <time className="spt-time">{timeRange}</time>}
          <span className="spt-role">
            {tr("shared.transcript.toolGroupSteps", "{count} 条消息", { count: summary.messageCount })}
          </span>
          {summary.modelId && <span className="spt-model">{summary.modelId}</span>}
        </>
      }
    >
      <div
        className="spt-tool-group"
        data-open={open ? "true" : "false"}
        data-has-error={hasError ? "true" : undefined}
        data-tool-group-key={groupKey}
      >
        <button
          type="button"
          className="spt-tool-group-btn"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => onToggleGroup(messages)}
        >
          <svg
            className="sp-fold-chevron"
            data-open={open ? "true" : "false"}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3.5 10.5 8 6 12.5" />
          </svg>
          <span className="spt-tool-icon" aria-hidden="true">⚙</span>
          <span className="spt-tool-group-main">
            <span className="spt-tool-group-title">{headline}</span>
            <span className="spt-tool-group-detail" title={detail.full}>
              {detail.short}
            </span>
          </span>
          <span className="spt-tool-group-end">
            {hasError && (
              <span className="spt-tool-group-err" data-tool-group-error="">
                {tr("shared.transcript.toolGroupError", "{count} 项失败", { count: summary.errorCount })}
              </span>
            )}
            <span className="spt-tool-group-action">
              {open
                ? tr("shared.transcript.toolGroupCollapse", "收起")
                : tr("shared.transcript.toolGroupExpand", "展开")}
            </span>
          </span>
        </button>

        <AnimatedCollapse open={open} unmountOnExit>
          <div id={panelId} className="spt-tool-group-list">
            {messages.map((message, index) => {
              const stepTime = formatTime(message.createdAt);
              return (
                <div key={message.id} className="spt-tool-group-step" data-step-msg-id={message.id}>
                  <div className="spt-tool-group-step-meta">
                    <span className="spt-tool-group-step-idx">#{index + 1}</span>
                    {stepTime && <time className="spt-time">{stepTime}</time>}
                  </div>
                  <MessageParts
                    messageId={message.id}
                    parts={message.parts}
                    openFolds={openFoldsByMessage[message.id] ?? EMPTY_FOLDS}
                    onToggleFold={onToggleFold}
                  />
                </div>
              );
            })}
          </div>
        </AnimatedCollapse>
      </div>
    </TranscriptMessage>
  );
});

export function SessionTranscriptView({
  messages,
  liveTurn = null,
  liveAvatar,
  mode = "history",
  layout,
  loading = false,
  loadingText,
  emptyText = "暂无会话上下文记录。",
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  loadOlderLabel = "加载更早消息",
  roleLabels,
  formatTime = defaultFormatTime,
  className = "",
}: SessionTranscriptViewProps) {
  const [openFoldsByMessage, setOpenFoldsByMessage] = useState<
    Record<string, ReadonlySet<string>>
  >(() => ({}));
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFold = useCallback((messageId: string, key: string, open: boolean) => {
    setOpenFoldsByMessage((prev) => {
      const current = prev[messageId];
      const has = current?.has(key) ?? false;
      if (has === open) return prev;
      const nextSet = new Set(current);
      if (open) nextSet.add(key);
      else nextSet.delete(key);
      if (nextSet.size === 0) {
        const next = { ...prev };
        delete next[messageId];
        return next;
      }
      return { ...prev, [messageId]: nextSet };
    });
  }, []);
  const toggleGroup = useCallback((groupMessages: readonly HarnessMessage[]) => {
    if (groupMessages.length === 0) return;
    setOpenGroups((prev) => {
      const next = new Set(prev);
      const isCurrentlyOpen = groupMessages.some((m) => next.has(m.id));
      if (isCurrentlyOpen) {
        for (const m of groupMessages) next.delete(m.id);
      } else {
        next.add(groupMessages[0].id);
      }
      return next;
    });
  }, []);

  const locale = useUiLocale();
  const groupedItems = useMemo(() => groupTranscriptMessages(messages), [messages]);

  const labels = useMemo(
    () => ({
      user: roleLabels?.user ?? tr("shared.transcript.self", DEFAULT_ROLE_LABELS.user),
      assistant: roleLabels?.assistant ?? tr("shared.transcript.assistant", DEFAULT_ROLE_LABELS.assistant),
      system: roleLabels?.system ?? tr("shared.transcript.system", DEFAULT_ROLE_LABELS.system),
    }),
    [locale, roleLabels?.user, roleLabels?.assistant, roleLabels?.system],
  );
  const isLoadingEmpty = loading && messages.length === 0 && !liveTurn;
  const isEmpty = !loading && messages.length === 0 && !liveTurn;
  const liveInsertIndex = useMemo(
    () => (liveTurn ? resolveTranscriptLiveTurnIndex(groupedItems, liveTurn) : -1),
    [groupedItems, liveTurn],
  );

  const liveNode = liveTurn ? (
    <TranscriptMessage
      key="live-turn"
      role={liveTurn.role ?? "assistant"}
      live
      showByline
      avatar={liveAvatar}
      author={labels[liveTurn.role ?? "assistant"]}
      meta={
        <>
          <span className="spt-role">
            {liveTurn.status === "error" ? transcriptLiveErrorLabel() : transcriptLiveRunningLabel()}
          </span>
          {liveTurn.modelId && <span className="spt-model">{liveTurn.modelId}</span>}
        </>
      }
    >
      {liveTurn.parts.length === 0 ? (
        <div className="spt-text is-pending">{transcriptLivePendingLabel()}</div>
      ) : (
        <MessageParts
          messageId={liveTurn.messageId}
          parts={liveTurn.parts}
          openFolds={openFoldsByMessage[liveTurn.messageId] ?? EMPTY_FOLDS}
          onToggleFold={toggleFold}
        />
      )}
    </TranscriptMessage>
  ) : null;

  const renderedRows: ReactNode[] = groupedItems.map((item) =>
    item.kind === "tool-group" ? (
      <TranscriptToolGroupRow
        key={item.key}
        groupKey={item.key}
        messages={item.messages}
        summary={item.summary}
        authorLabel={labels.assistant}
        formatTime={formatTime}
        open={item.messages.some((m) => openGroups.has(m.id))}
        onToggleGroup={toggleGroup}
        openFoldsByMessage={openFoldsByMessage}
        onToggleFold={toggleFold}
      />
    ) : (
      <TranscriptMessageRow
        key={item.key}
        message={item.message}
        mode={mode}
        authorLabel={labels[item.message.role]}
        formatTime={formatTime}
        openFolds={openFoldsByMessage[item.message.id] ?? EMPTY_FOLDS}
        onToggleFold={toggleFold}
      />
    ),
  );
  if (liveNode) {
    const insertAt = Math.max(0, Math.min(liveInsertIndex, renderedRows.length));
    renderedRows.splice(insertAt, 0, liveNode);
  }

  return (
    <TranscriptStream mode={mode} layout={layout} className={className}>
      {hasOlder && onLoadOlder && (
        <div className="spt-load-older">
          <Button size="small" variant="quiet" busy={loadingOlder} onClick={onLoadOlder}>
            {loadOlderLabel}
          </Button>
        </div>
      )}

      {isLoadingEmpty ? (
        <div
          className="spt-loading"
          role="status"
          aria-busy="true"
          aria-label={loadingText ?? tr("shared.transcript.loading", "正在读取会话上下文…")}
          data-loading="true"
        >
          <div className="sp-skeleton" aria-hidden="true">
            <span className="sp-skeleton-line is-title" />
            <span className="sp-skeleton-line is-mid" />
            <span className="sp-skeleton-line is-short" />
          </div>
          <p className="spt-loading-text">
            {loadingText ?? tr("shared.transcript.loading", "正在读取会话上下文…")}
          </p>
        </div>
      ) : isEmpty ? (
        <div className="spt-empty">{emptyText}</div>
      ) : (
        renderedRows
      )}
    </TranscriptStream>
  );
}
