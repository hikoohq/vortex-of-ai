import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DESKTOP_APPROVAL_STALL_CODE,
  type HarnessMessage,
  type HarnessMessagePart,
  type HarnessTurnEvent,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { copyTextToClipboard } from "../markdown.js";
import {
  transcriptCopiedLabel,
  transcriptCopyMarkdownLabel,
  transcriptDesktopStallBody,
  transcriptDesktopStallHistoryText,
  transcriptDesktopStallInterruptLabel,
  transcriptDesktopStallOpenLabel,
  transcriptDesktopStallTitle,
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
  /** True once a terminal turn-completed or turn-failed event has settled this live turn. */
  settled?: boolean;
}

export interface DesktopStallActions {
  /** Optional desktop stall recovery action: bring the bound desktop client window to front. */
  onOpenDesktop?: () => void | Promise<void>;
  /** Optional desktop stall recovery action: interrupt or stop the stalled live turn. */
  onInterrupt?: () => void | Promise<void>;
}

export interface SessionTranscriptViewProps extends DesktopStallActions {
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

interface PartCounts {
  readonly toolCount: number;
  readonly completedToolCount: number;
  readonly runningToolCount: number;
  readonly reasoningCount: number;
  readonly patchCount: number;
  readonly fileCount: number;
  readonly errorCount: number;
  readonly toolCounts: ReadonlyArray<{ readonly name: string; readonly count: number }>;
}

function countParts(parts: Iterable<HarnessMessagePart>): PartCounts {
  let toolCount = 0;
  let completedToolCount = 0;
  let runningToolCount = 0;
  let reasoningCount = 0;
  let patchCount = 0;
  let fileCount = 0;
  let errorCount = 0;
  const freq = new Map<string, number>();

  for (const part of parts) {
    if (part.type === "tool") {
      toolCount += 1;
      const status = part.status ?? "completed";
      if (status === "completed") completedToolCount += 1;
      else if (status === "running" || status === "pending") runningToolCount += 1;
      else if (status === "error") errorCount += 1;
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

  const toolCounts = [...freq.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  return {
    toolCount,
    completedToolCount,
    runningToolCount,
    reasoningCount,
    patchCount,
    fileCount,
    errorCount,
    toolCounts,
  };
}

export function summarizeToolGroup(messages: readonly HarnessMessage[]): ToolGroupSummary {
  let firstCreatedAt: string | undefined;
  let lastCreatedAt: string | undefined;
  let modelId: string | undefined;
  const allParts: HarnessMessagePart[] = [];

  for (const msg of messages) {
    if (msg.createdAt) {
      if (!firstCreatedAt) firstCreatedAt = msg.createdAt;
      lastCreatedAt = msg.createdAt;
    }
    if (msg.modelId) modelId = msg.modelId;
    for (const part of msg.parts) allParts.push(part);
  }

  const { toolCount, reasoningCount, patchCount, fileCount, errorCount, toolCounts } = countParts(allParts);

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

export interface PartActivityGroupSegment {
  readonly kind: "activity-group";
  readonly startIndex: number;
  readonly items: ReadonlyArray<{ readonly index: number; readonly part: HarnessMessagePart }>;
  readonly toolCount: number;
  readonly completedToolCount: number;
  readonly runningToolCount: number;
  readonly reasoningCount: number;
  readonly patchCount: number;
  readonly fileCount: number;
  readonly errorCount: number;
  readonly toolCounts: ReadonlyArray<{ readonly name: string; readonly count: number }>;
}

export type MessagePartSegment =
  | { readonly kind: "part"; readonly index: number; readonly part: HarnessMessagePart }
  | PartActivityGroupSegment;

/**
 * Pure O(N) part-level segmentation for a single message or live turn:
 * any contiguous activity run (`tool`/`reasoning`/`patch`/`file`) with `>= 2` tool calls
 * collapses into a single expandable summary bar, whether followed by text or still streaming.
 */
export function segmentMessageParts(parts: readonly HarnessMessagePart[]): MessagePartSegment[] {
  const out: MessagePartSegment[] = [];
  let run: Array<{ readonly index: number; readonly part: HarnessMessagePart }> = [];

  const flush = () => {
    if (run.length === 0) return;
    const counted = countParts(run.map((entry) => entry.part));

    if (counted.toolCount >= 2) {
      out.push({
        kind: "activity-group",
        startIndex: run[0]!.index,
        items: run,
        ...counted,
      });
    } else {
      for (const item of run) {
        out.push({ kind: "part", index: item.index, part: item.part });
      }
    }
    run = [];
  };

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.type === "notice" || (part.type === "text" && part.text.trim().length > 0)) {
      flush();
      out.push({ kind: "part", index, part });
    } else if (part.type === "text") {
      // Whitespace-only text parts do not break a contiguous tool run.
      if (run.length === 0) out.push({ kind: "part", index, part });
    } else {
      run.push({ index, part });
    }
  }
  flush();
  return out;
}

/**
 * Pure O(N) grouping of adjacent tool/reasoning-only assistant messages (`>= 2`),
 * or a single pure-activity assistant message containing `>= 2` tool calls.
 * Group keys anchor to the first message's id so `onLoadOlder` never shifts state.
 */
export function groupTranscriptMessages(messages: readonly HarnessMessage[]): TranscriptRenderItem[] {
  const out: TranscriptRenderItem[] = [];
  let run: HarnessMessage[] = [];

  const flush = () => {
    if (run.length === 0) return;
    const summary = summarizeToolGroup(run);
    if (run.length === 1 && summary.toolCount < 2) {
      out.push({ kind: "message", key: run[0].id, message: run[0] });
    } else {
      out.push({
        kind: "tool-group",
        key: run[0].id,
        messages: run,
        summary,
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

function isDesktopStallNoticePart(part: HarnessMessagePart): boolean {
  return part.type === "notice" && part.code === DESKTOP_APPROVAL_STALL_CODE;
}

function stripDesktopStallParts(parts: readonly HarnessMessagePart[]): HarnessMessagePart[] {
  return parts.filter((part) => !isDesktopStallNoticePart(part));
}

function isForeignTurnMessage(current: SessionLiveTurn | null, messageId?: string): boolean {
  return Boolean(
    current &&
      messageId &&
      current.messageId &&
      current.messageId !== "pending" &&
      current.messageId !== messageId,
  );
}

export function applyTurnEventToLiveTurn(
  current: SessionLiveTurn | null,
  event: HarnessTurnEvent,
): SessionLiveTurn | null {
  if (event.type === "turn-started") {
    const sameTurn = current && current.messageId === event.messageId;
    if (sameTurn) {
      const { error: _clearedError, settled: _clearedSettled, ...rest } = current;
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
  if (event.type === "session-closed") {
    if (!current || !current.parts.some(isDesktopStallNoticePart)) return current;
    return { ...current, parts: stripDesktopStallParts(current.parts) };
  }
  if (event.type === "metrics" || event.type === "async-reply") return current;
  if (event.type === "turn-completed") {
    if (isForeignTurnMessage(current, event.result.messageId)) {
      return current;
    }
    const base: SessionLiveTurn =
      current && current.messageId === event.result.messageId
        ? current
        : { messageId: event.result.messageId, role: "assistant", parts: [] };
    const cleanParts = stripDesktopStallParts(base.parts);
    const hasText = cleanParts.some((p) => p.type === "text" && p.text.trim());
    const parts =
      !hasText && event.result.text
        ? [...cleanParts, { type: "text" as const, text: event.result.text }]
        : cleanParts;
    return {
      ...base,
      ...(event.result.servedModel ? { modelId: event.result.servedModel } : {}),
      parts,
      status: event.result.complete ? "running" : "error",
      settled: true,
      ...(event.result.error ? { error: event.result.error } : {}),
    };
  }
  if (event.type === "turn-failed") {
    if (isForeignTurnMessage(current, event.messageId)) {
      return current;
    }
    const base: SessionLiveTurn =
      current && current.messageId === event.messageId
        ? current
        : { messageId: event.messageId, role: "assistant", parts: [] };
    return {
      ...base,
      parts: [...stripDesktopStallParts(base.parts), { type: "notice", level: "error", text: event.error }],
      status: "error",
      settled: true,
      error: event.error,
    };
  }
  if (event.type === "notice") {
    if (event.code === DESKTOP_APPROVAL_STALL_CODE) {
      if (current?.settled || isForeignTurnMessage(current, event.messageId)) {
        return current;
      }
    }
    const base: SessionLiveTurn = current ?? {
      messageId: event.messageId ?? "live-notice",
      role: "assistant",
      parts: [],
      status: "running",
    };
    const nextNotice: HarnessMessagePart = {
      type: "notice",
      text: event.text,
      ...(event.level ? { level: event.level } : {}),
      ...(event.code ? { code: event.code } : {}),
    };
    if (event.code === DESKTOP_APPROVAL_STALL_CODE) {
      const existingIdx = base.parts.findIndex(isDesktopStallNoticePart);
      if (existingIdx >= 0) {
        const updated = [...base.parts];
        updated[existingIdx] = nextNotice;
        return { ...base, parts: updated };
      }
    }
    return {
      ...base,
      parts: [...base.parts, nextNotice],
    };
  }

  if (!("messageId" in event)) return current;
  if (isForeignTurnMessage(current, event.messageId)) return current;

  const base: SessionLiveTurn =
    current && current.messageId === event.messageId
      ? current
      : { messageId: event.messageId, role: "assistant", parts: [], status: "running" };
  const nextParts = stripDesktopStallParts(base.parts);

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

interface PartRendererProps extends DesktopStallActions {
  messageId: string;
  parts: readonly HarnessMessagePart[];
  openFolds: ReadonlySet<string>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
  isLive?: boolean;
  disablePartGrouping?: boolean;
}

function DesktopStallCard({ onOpenDesktop, onInterrupt }: DesktopStallActions) {
  useUiLocale();
  const [busyAction, setBusyAction] = useState<"open" | "interrupt" | null>(null);
  const busyRef = useRef<"open" | "interrupt" | null>(null);

  const runAction = (kind: "open" | "interrupt", fn?: () => void | Promise<void>) => {
    if (!fn || busyRef.current !== null) return;
    busyRef.current = kind;
    setBusyAction(kind);
    void Promise.resolve()
      .then(() => fn())
      .catch(() => undefined)
      .finally(() => {
        busyRef.current = null;
        setBusyAction(null);
      });
  };

  const hasOpen = Boolean(onOpenDesktop);
  const hasInterrupt = Boolean(onInterrupt);
  return (
    <div
      className="spt-stall-card"
      role="status"
      data-stall-card="true"
      data-notice-code={DESKTOP_APPROVAL_STALL_CODE}
    >
      <div className="spt-stall-card-head">
        <svg
          className="spt-stall-card-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4.5 20.2 19H3.8L12 4.5Z" />
          <path d="M12 10v4m0 2.6h.01" />
        </svg>
        <span className="spt-stall-card-title">{transcriptDesktopStallTitle()}</span>
      </div>
      <div className="spt-stall-card-body">
        {transcriptDesktopStallBody({ hasOpen, hasInterrupt })}
      </div>
      {(hasOpen || hasInterrupt) && (
        <div className="spt-stall-card-actions">
          {onOpenDesktop && (
            <Button
              size="small"
              variant="default"
              busy={busyAction === "open"}
              disabled={busyAction !== null && busyAction !== "open"}
              data-stall-action="open-desktop"
              onClick={() => runAction("open", onOpenDesktop)}
            >
              {transcriptDesktopStallOpenLabel()}
            </Button>
          )}
          {onInterrupt && (
            <Button
              size="small"
              variant="danger"
              busy={busyAction === "interrupt"}
              disabled={busyAction !== null && busyAction !== "interrupt"}
              data-stall-action="interrupt"
              onClick={() => runAction("interrupt", onInterrupt)}
            >
              {transcriptDesktopStallInterruptLabel()}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** Memoized: a running turn redraws on every update, while its finished parts stay the same objects. */
const MessagePart = memo(function MessagePart({
  messageId,
  part,
  index,
  openFolds,
  onToggleFold,
  stallActions,
}: {
  messageId: string;
  part: HarnessMessagePart;
  index: number;
  openFolds: ReadonlySet<string>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
  stallActions?: DesktopStallActions;
}) {
  useUiLocale();
  const foldKey = transcriptFoldKey(messageId, part, index);
  if (part.type === "text") {
    return (
      <MarkdownContent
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
      <div className="spt-file">
        {tr("shared.transcript.patch", "改动")}{tr("shared.transcript.separator", "：")}{part.files.join("、")}
      </div>
    );
  }
  if (part.type === "file") {
    return (
      <div className="spt-file">
        {tr("shared.transcript.file", "附件")}{tr("shared.transcript.separator", "：")}{part.filename ?? part.mimeType ?? tr("shared.transcript.file", "文件")}
      </div>
    );
  }
  if (part.code === DESKTOP_APPROVAL_STALL_CODE) {
    if (stallActions) {
      return (
        <DesktopStallCard
            onOpenDesktop={stallActions.onOpenDesktop}
          onInterrupt={stallActions.onInterrupt}
        />
      );
    }
    return (
      <div className="spt-notice" data-level="warn">
        <span>{transcriptDesktopStallHistoryText()}</span>
      </div>
    );
  }
  return (
    <div className="spt-notice" data-level={part.level ?? "warn"}>
      <span>{part.text}</span>
      {part.code && <span className="spt-notice-code">{part.code}</span>}
    </div>
  );
});

interface PartActivityGroupProps {
  messageId: string;
  segment: PartActivityGroupSegment;
  isLive: boolean;
  openFolds: ReadonlySet<string>;
  onToggleFold: (messageId: string, key: string, open: boolean) => void;
}

/** The segment is rebuilt on every update, but everything in it follows from its items. */
function isSameActivityGroup(prev: PartActivityGroupProps, next: PartActivityGroupProps): boolean {
  const before = prev.segment.items;
  const after = next.segment.items;
  return (
    prev.messageId === next.messageId &&
    prev.isLive === next.isLive &&
    prev.openFolds === next.openFolds &&
    prev.onToggleFold === next.onToggleFold &&
    before.length === after.length &&
    before.every((item, i) => item.part === after[i].part && item.index === after[i].index)
  );
}

const PartActivityGroup = memo(function PartActivityGroup({
  messageId,
  segment,
  isLive,
  openFolds,
  onToggleFold,
}: PartActivityGroupProps) {
  useUiLocale();
  const panelId = useId();
  const foldKey = `${messageId}:part-group:${segment.startIndex}`;
  const open = openFolds.has(foldKey);
  const running = isLive && segment.runningToolCount > 0;
  const hasError = segment.errorCount > 0;
  const headline = running
    ? tr("shared.transcript.toolGroupRunning", "正在调用工具（已完成 {done} / 共 {total} 个）", {
        done: segment.completedToolCount,
        total: segment.toolCount,
      })
    : tr("shared.transcript.toolGroupTools", "已调用 {count} 个工具", {
        count: segment.toolCount,
      });
  const detail = formatGroupDetail({
    messageCount: 1,
    toolCount: segment.toolCount,
    reasoningCount: segment.reasoningCount,
    patchCount: segment.patchCount,
    fileCount: segment.fileCount,
    errorCount: segment.errorCount,
    toolCounts: segment.toolCounts,
  });

  return (
    <div
      className="spt-tool-group spt-tool-group--inline"
      data-open={open ? "true" : "false"}
      data-has-error={hasError ? "true" : undefined}
      data-part-group-key={foldKey}
    >
      <button
        type="button"
        className="spt-tool-group-btn"
        aria-expanded={open}
        aria-controls={panelId}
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
        <span className="spt-tool-group-main">
          <span className="spt-tool-group-title">{headline}</span>
          <span className="spt-tool-group-detail" title={detail.full}>
            {detail.short}
          </span>
        </span>
        <span className="spt-tool-group-end">
          {hasError && (
            <span className="spt-tool-group-err" data-tool-group-error="">
              {tr("shared.transcript.toolGroupError", "{count} 项失败", { count: segment.errorCount })}
            </span>
          )}
          <span className="spt-tool-group-action">
            {open
              ? tr("shared.transcript.toolGroupCollapse", "收起")
              : tr("shared.transcript.toolGroupExpandView", "展开查看")}
          </span>
        </span>
      </button>
      <AnimatedCollapse open={open} unmountOnExit>
        <div id={panelId} className="spt-tool-group-list">
          {segment.items.map(({ index, part }) => (
            <MessagePart
              key={transcriptFoldKey(messageId, part, index)}
              messageId={messageId}
              part={part}
              index={index}
              openFolds={openFolds}
              onToggleFold={onToggleFold}
            />
          ))}
        </div>
      </AnimatedCollapse>
    </div>
  );
}, isSameActivityGroup);

function MessageParts({
  messageId,
  parts,
  openFolds,
  onToggleFold,
  isLive = false,
  disablePartGrouping = false,
  onOpenDesktop,
  onInterrupt,
}: PartRendererProps) {
  const renderPart = (part: HarnessMessagePart, index: number) => (
    <MessagePart
      key={transcriptFoldKey(messageId, part, index)}
      messageId={messageId}
      part={part}
      index={index}
      openFolds={openFolds}
      onToggleFold={onToggleFold}
      stallActions={isLive && isDesktopStallNoticePart(part) ? { onOpenDesktop, onInterrupt } : undefined}
    />
  );
  if (disablePartGrouping) return <>{parts.map(renderPart)}</>;
  return (
    <>
      {segmentMessageParts(parts).map((segment) =>
        segment.kind === "activity-group" ? (
          <PartActivityGroup
            key={`${messageId}:part-group:${segment.startIndex}`}
            messageId={messageId}
            segment={segment}
            isLive={isLive}
            openFolds={openFolds}
            onToggleFold={onToggleFold}
          />
        ) : (
          renderPart(segment.part, segment.index)
        ),
      )}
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

/** Reasoning / tool messages take the full bubble lane (see `.spt-message--activity` in transcript.css). */
const ACTIVITY_MESSAGE_CLASS = "spt-message--activity";

function hasActivityPart(parts: readonly HarnessMessagePart[]): boolean {
  return parts.some((part) => part.type === "reasoning" || part.type === "tool");
}

function textPartsLength(parts: readonly HarnessMessagePart[]): number {
  let len = 0;
  for (const part of parts) {
    if (part.type === "text") len += part.text.length;
  }
  return len;
}

/** More text than the few lines a folded message shows, however wide the page is. */
const FOLDED_PREVIEW_CHARS = 2_000;

export function previewParts(parts: readonly HarnessMessagePart[]): HarnessMessagePart[] {
  const preview: HarnessMessagePart[] = [];
  let left = FOLDED_PREVIEW_CHARS;
  for (const part of parts) {
    if (left <= 0) break;
    preview.push(part.type === "text" ? { ...part, text: part.text.slice(0, left) } : part);
    if (part.type === "text") left -= part.text.length;
  }
  return preview;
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
  const foldedParts = useMemo(
    () => (collapsible ? previewParts(message.parts) : message.parts),
    [collapsible, message.parts],
  );

  return (
    <TranscriptMessage
      role={role}
      className={hasActivityPart(message.parts) ? ACTIVITY_MESSAGE_CLASS : undefined}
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
      {(expanded) => (
        <MessageParts
          messageId={message.id}
          parts={expanded ? message.parts : foldedParts}
          openFolds={openFolds}
          onToggleFold={onToggleFold}
        />
      )}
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
    const tools = tr("shared.transcript.toolGroupTools", "已调用 {count} 个工具", {
      count: summary.toolCount,
    });
    const reasoning = tr("shared.transcript.toolGroupReasoningStep", "{count} 段思考", {
      count: summary.reasoningCount,
    });
    return `${tools} · ${reasoning}`;
  }
  if (summary.toolCount > 0) {
    return tr("shared.transcript.toolGroupTools", "已调用 {count} 个工具", {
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
      className={ACTIVITY_MESSAGE_CLASS}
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
                    disablePartGrouping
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
  onOpenDesktop,
  onInterrupt,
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
    const single = groupMessages.length === 1 ? groupMessages[0] : null;
    const singlePartKey = single ? `${single.id}:part-group:0` : null;
    const openFromLive =
      single !== null && singlePartKey !== null && (openFoldsByMessage[single.id]?.has(singlePartKey) ?? false);
    if (openFromLive && single && singlePartKey) {
      toggleFold(single.id, singlePartKey, false);
    }
    setOpenGroups((prev) => {
      const next = new Set(prev);
      const isCurrentlyOpen = openFromLive || groupMessages.some((m) => next.has(m.id));
      if (isCurrentlyOpen) {
        for (const m of groupMessages) next.delete(m.id);
      } else {
        next.add(groupMessages[0].id);
      }
      return next;
    });
  }, [openFoldsByMessage, toggleFold]);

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
          isLive={liveTurn.status !== "error"}
          onOpenDesktop={onOpenDesktop}
          onInterrupt={onInterrupt}
        />
      )}
    </TranscriptMessage>
  ) : null;

  const renderedRows: ReactNode[] = groupedItems.map((item) => {
    if (item.kind === "tool-group") {
      const single = item.messages.length === 1 ? item.messages[0] : null;
      const inheritedOpen =
        single !== null && (openFoldsByMessage[single.id]?.has(`${single.id}:part-group:0`) ?? false);
      return (
        <TranscriptToolGroupRow
          key={item.key}
          groupKey={item.key}
          messages={item.messages}
          summary={item.summary}
          authorLabel={labels.assistant}
          formatTime={formatTime}
          open={inheritedOpen || item.messages.some((m) => openGroups.has(m.id))}
          onToggleGroup={toggleGroup}
          openFoldsByMessage={openFoldsByMessage}
          onToggleFold={toggleFold}
        />
      );
    }
    return (
      <TranscriptMessageRow
        key={item.key}
        message={item.message}
        mode={mode}
        authorLabel={labels[item.message.role]}
        formatTime={formatTime}
        openFolds={openFoldsByMessage[item.message.id] ?? EMPTY_FOLDS}
        onToggleFold={toggleFold}
      />
    );
  });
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
