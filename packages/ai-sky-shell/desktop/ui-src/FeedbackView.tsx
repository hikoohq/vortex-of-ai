import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  FEEDBACK_CATEGORIES,
  type FeedbackAttachmentInput,
  type FeedbackCaptureSnapshot,
  type FeedbackCategory,
  type FeedbackDiagnostics,
  type FeedbackEndpointStatus,
  type FeedbackExportResult,
  type FeedbackOriginPageId,
  type FeedbackPickImagesResult,
  type FeedbackPrefillPayload,
  type FeedbackSubmitResult,
  type FeedbackSubmitSuccess,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  AnimatedCollapse,
  Button,
  ConfigSectionCard,
  DetailBar,
  Field,
  LightDialog,
  Notice,
  Select,
  StatusBadge,
  focusFormField,
  formatVortexError,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiLocale,
  type SelectOptionItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  MAX_FEEDBACK_ATTACHMENTS,
  compositeCaptureToAttachment,
  fileToFeedbackAttachment,
  formatByteSize,
  measureAttachment,
  type FeedbackAttachmentItem,
} from "./feedback-canvas.js";
import { FeedbackMosaicModal } from "./FeedbackMosaicModal.js";
import { SKY_MESSAGES } from "./i18n.js";
import { SHELL_SLOTS, slotTitle } from "./types.js";

export interface FeedbackDraftState {
  category: FeedbackCategory;
  originPageId: FeedbackOriginPageId;
  originLocked: boolean;
  description: string;
  contact: string;
  rememberedContact?: string;
  attachments: FeedbackAttachmentItem[];
  includeDiagnostics: boolean;
  publishPublicIssue: boolean;
  showDiagJson: boolean;
  idempotencyKey: string;
  captureWarn: string;
}

export const FEEDBACK_DESC_MIN_CHARS = 10;
export const FEEDBACK_DESC_MAX_CHARS = 4000;
export const FEEDBACK_CONTACT_MAX_CHARS = 128;

export function countFeedbackCodepoints(value: string): number {
  return Array.from(value).length;
}

export function deduplicateAttachmentName(name: string, existingNames: ReadonlySet<string>): string {
  const trimmed = name.trim() || "screenshot.webp";
  if (!existingNames.has(trimmed)) return trimmed;
  const dot = trimmed.lastIndexOf(".");
  const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  const ext = dot > 0 ? trimmed.slice(dot) : "";
  let index = 2;
  while (existingNames.has(`${stem}-${index}${ext}`)) {
    index += 1;
  }
  return `${stem}-${index}${ext}`;
}

export interface FeedbackPrefillInput {
  originPageId: FeedbackOriginPageId;
  capture: FeedbackCaptureSnapshot | null;
}

export interface FeedbackViewProps {
  active: boolean;
  variant?: "page" | "modal";
  lastOriginPageId: FeedbackOriginPageId;
  draftRef: { current: FeedbackDraftState | null };
  prefill: { seq: number; payload: FeedbackPrefillInput; mode?: "append" | "cross-page" } | null;
  onConsumePrefill: (seq: number) => void;
  onRecapturePreviousPage: () => Promise<void>;
  onReturnPreviousPage?: () => void;
  onClose?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

function makeId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `fb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeGithubIssueUrl(raw?: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*\/?$/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.origin === "https://github.com" && parsed.href === trimmed
      ? parsed.href.replace(/\/$/, "")
      : null;
  } catch {
    return null;
  }
}

function formatGithubIssueRef(href: string | null, fallbackNumber?: number): string | null {
  if (!href) return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)$/.exec(href);
  if (!match) return href;
  return `${match[1]}#${fallbackNumber ?? Number(match[2])}`;
}

const CATEGORY_LABEL_KEYS: Record<FeedbackCategory, { key: string; fallback: string }> = {
  bug: { key: "sky.feedback.catBug", fallback: "缺陷异常" },
  performance: { key: "sky.feedback.catPerformance", fallback: "性能卡顿" },
  ux: { key: "sky.feedback.catUx", fallback: "交互体验" },
  feature: { key: "sky.feedback.catFeature", fallback: "功能建议" },
  other: { key: "sky.feedback.catOther", fallback: "其他" },
};

type CaptureWarnState =
  | { kind: "partial" }
  | { kind: "empty" }
  | { kind: "custom"; text: string }
  | null;

interface ExportSuccessState {
  filePath: string;
  withDiagnostics: boolean;
  attachmentCount: number;
  hasUnredacted: boolean;
}

function collectMessageVariants(key: string): string[] {
  const entry = SKY_MESSAGES[key];
  if (!entry) return [];
  const variants: string[] = [];
  if (typeof entry["zh-CN"] === "string") variants.push(entry["zh-CN"]);
  if (typeof entry.en === "string") variants.push(entry.en);
  return variants;
}

const PARTIAL_CAPTURE_WARN_TEXTS = new Set(collectMessageVariants("sky.feedback.captureDegradedPartial"));
const EMPTY_CAPTURE_WARN_TEXTS = new Set(collectMessageVariants("sky.feedback.captureDegradedEmpty"));

function parseCaptureWarn(raw?: string): CaptureWarnState {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  if (PARTIAL_CAPTURE_WARN_TEXTS.has(trimmed)) return { kind: "partial" };
  if (EMPTY_CAPTURE_WARN_TEXTS.has(trimmed)) return { kind: "empty" };
  return { kind: "custom", text: trimmed };
}

function resolveCaptureWarn(
  state: CaptureWarnState,
  attachmentCount: number,
): { title: string; text: string } | null {
  if (!state) return null;
  if (state.kind === "partial" && attachmentCount > 0) {
    return {
      title: tr("sky.feedback.captureDegradedTitle", "截图已降级保留"),
      text: tr(
        "sky.feedback.captureDegradedPartial",
        "部分页面视图截图超时（800ms 上限），已自动保留其余已捕获画面，操作未阻塞。",
      ),
    };
  }
  if (state.kind === "empty" || state.kind === "partial") {
    return {
      title: tr("sky.feedback.captureDegradedEmptyTitle", "自动截图未捕获到画面"),
      text: tr(
        "sky.feedback.captureDegradedEmpty",
        "本次自动截图超时，你仍可直接按 ⌘V / Ctrl+V 粘贴截图或点击「添加本地图片」。",
      ),
    };
  }
  return {
    title:
      attachmentCount > 0
        ? tr("sky.feedback.captureDegradedTitle", "截图已降级保留")
        : tr("sky.feedback.captureDegradedEmptyTitle", "自动截图未捕获到画面"),
    text: state.text,
  };
}

export function FeedbackView({
  active,
  variant = "page",
  lastOriginPageId,
  draftRef,
  prefill,
  onConsumePrefill,
  onRecapturePreviousPage,
  onReturnPreviousPage,
  onClose,
  onBusyChange,
}: FeedbackViewProps) {
  const isModal = variant === "modal";
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const canUseNativeFileDialog = capabilities.nativeFileDialog;
  const locale = useUiLocale();
  const toast = usePaperToast();
  const descId = useId();
  const contactId = useId();
  const originId = useId();
  const publicIssueId = useId();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const descRef = useRef<HTMLTextAreaElement | null>(null);
  const contactRef = useRef<HTMLInputElement | null>(null);

  const initialDraft = draftRef.current;
  const [category, setCategory] = useState<FeedbackCategory>(initialDraft?.category ?? "bug");
  const [originPageId, setOriginPageId] = useState<FeedbackOriginPageId>(
    initialDraft?.originPageId ?? lastOriginPageId,
  );
  const [originLocked, setOriginLocked] = useState<boolean>(initialDraft?.originLocked ?? false);
  const [description, setDescription] = useState(initialDraft?.description ?? "");
  const [contact, setContact] = useState(initialDraft?.contact ?? "");
  const [attachments, setAttachments] = useState<FeedbackAttachmentItem[]>(initialDraft?.attachments ?? []);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(initialDraft?.includeDiagnostics ?? true);
  const [publishPublicIssue, setPublishPublicIssue] = useState(initialDraft?.publishPublicIssue ?? false);
  const [showDiagJson, setShowDiagJson] = useState(initialDraft?.showDiagJson ?? false);

  const [endpointStatus, setEndpointStatus] = useState<FeedbackEndpointStatus | null>(null);
  const [diagnostics, setDiagnostics] = useState<FeedbackDiagnostics | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);

  const [recapturing, setRecapturing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copiedTicket, setCopiedTicket] = useState(false);

  const [captureWarnState, setCaptureWarnState] = useState<CaptureWarnState>(() =>
    parseCaptureWarn(initialDraft?.captureWarn),
  );
  const setShotNotice = useCallback(
    (message: string) => {
      const trimmed = message.trim();
      if (!trimmed) {
        toast.dismiss("feedback-shot-notice");
        return;
      }
      toast.push({ id: "feedback-shot-notice", tone: "warn", text: trimmed });
    },
    [toast],
  );
  const [descError, setDescError] = useState<string>("");
  const [contactError, setContactError] = useState<string>("");
  const [unredactedAppendNotice, setUnredactedAppendNotice] = useState(false);
  const [pendingCrossPage, setPendingCrossPage] = useState<{
    seq: number;
    originPageId: FeedbackOriginPageId;
    degraded: boolean;
    shot: FeedbackAttachmentItem | null;
    resolving: boolean;
  } | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<FeedbackSubmitSuccess | null>(null);
  const [submittedPublicOptIn, setSubmittedPublicOptIn] = useState(false);
  const [exportSuccess, setExportSuccess] = useState<ExportSuccessState | null>(null);

  const [mosaicTargetId, setMosaicTargetId] = useState<string | null>(null);
  const [previewTargetId, setPreviewTargetId] = useState<string | null>(null);
  const lastPreviewRef = useRef<FeedbackAttachmentItem | null>(null);

  const consumedSeqRef = useRef(0);
  const draftVersionRef = useRef(0);
  const draftEpochRef = useRef(0);
  const idempotencyKeyRef = useRef(initialDraft?.idempotencyKey ?? makeId());
  const diagRequestSeqRef = useRef(0);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const descriptionRef = useRef(description);
  descriptionRef.current = description;
  const contactValueRef = useRef(contact);
  contactValueRef.current = contact;
  const rememberedContactRef = useRef(initialDraft?.rememberedContact ?? "");
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const mountedRef = useRef(true);
  const prevActiveRef = useRef(active);
  const submittedSuccessRef = useRef(false);
  const pendingScrollTopRef = useRef(false);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const [scrollTopSignal, setScrollTopSignal] = useState(0);

  const captureWarnNotice = resolveCaptureWarn(captureWarnState, attachments.length);
  const persistedCaptureWarn = captureWarnNotice?.text ?? "";

  const isBusy = submitting || exporting || recapturing;
  useEffect(() => {
    onBusyChangeRef.current?.(isBusy);
  }, [isBusy]);
  useEffect(() => () => {
    onBusyChangeRef.current?.(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lastPreviewRef.current = null;
    };
  }, []);

  // Persist draft in BookShellApp ref so locale-triggered book rebuilds never clear user work.
  useEffect(() => {
    draftRef.current = {
      category,
      originPageId,
      originLocked,
      description,
      contact,
      rememberedContact: rememberedContactRef.current,
      attachments,
      includeDiagnostics,
      publishPublicIssue,
      showDiagJson,
      idempotencyKey: idempotencyKeyRef.current,
      captureWarn: persistedCaptureWarn,
    };
  }, [
    draftRef,
    category,
    originPageId,
    originLocked,
    description,
    contact,
    attachments,
    includeDiagnostics,
    publishPublicIssue,
    showDiagJson,
    persistedCaptureWarn,
  ]);

  const resetIdempotency = useCallback(() => {
    idempotencyKeyRef.current = makeId();
  }, []);

  const markDraftChanged = useCallback(() => {
    draftVersionRef.current += 1;
    resetIdempotency();
  }, [resetIdempotency]);

  const refreshDiagnostics = useCallback(
    async (origin: FeedbackOriginPageId) => {
      if (!bridge) return;
      const reqSeq = ++diagRequestSeqRef.current;
      setDiagLoading(true);
      try {
        const result = await bridge.invoke<FeedbackDiagnostics>("shell.feedback.diagnostics", {
          originPageId: origin,
        });
        if (diagRequestSeqRef.current === reqSeq && result) {
          setDiagnostics(result);
        }
      } catch {
        // Keep previous diagnostics snapshot if refresh fails transiently.
      } finally {
        if (diagRequestSeqRef.current === reqSeq) setDiagLoading(false);
      }
    },
    [bridge],
  );

  // Sync default origin page only while the form is fresh (no locked capture, attachments, or typed draft).
  useEffect(() => {
    const hasActiveDraft = originLocked || description.trim().length > 0 || attachments.length > 0;
    if (!hasActiveDraft && lastOriginPageId !== "feedback") {
      setOriginPageId(lastOriginPageId);
    }
  }, [lastOriginPageId, originLocked, description, attachments.length]);

  // When re-entering the Feedback tab after a completed submission, clear the old
  // receipt and refresh origin/diagnostics (while preserving any new unsubmitted draft).
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (active && !wasActive && submittedSuccessRef.current) {
      submittedSuccessRef.current = false;
      setSubmitSuccess(null);
      setSubmittedPublicOptIn(false);
      setExportSuccess(null);
      setCopiedTicket(false);
      if (!description.trim() && attachmentsRef.current.length === 0) {
        setPublishPublicIssue(false);
        setCaptureWarnState(null);
        setShotNotice("");
        setDescError("");
        setContactError("");
        setOriginLocked(false);
        const nextOrigin: FeedbackOriginPageId =
          lastOriginPageId !== "feedback" ? lastOriginPageId : "written-chat";
        setOriginPageId(nextOrigin);
        resetIdempotency();
        scrollContainerRef.current?.scrollTo({ top: 0 });
        if (includeDiagnostics) {
          void refreshDiagnostics(nextOrigin);
        }
      }
    }
  }, [active, description, lastOriginPageId, includeDiagnostics, refreshDiagnostics, resetIdempotency, setShotNotice]);

  // Load endpoint status & diagnostics whenever the Feedback page becomes active.
  useEffect(() => {
    if (!active || !bridge) return;
    let alive = true;
    void bridge
      .invoke<FeedbackEndpointStatus>("shell.feedback.status", {})
      .then((res) => {
        if (alive && res) setEndpointStatus(res);
      })
      .catch(() => {
        if (alive) setEndpointStatus({ configured: false, mode: "offline-only" });
      });
    return () => {
      alive = false;
    };
  }, [active, bridge]);

  useEffect(() => {
    if (!active || !bridge || !includeDiagnostics) return;
    if (!diagnostics || diagnostics.origin_page_id !== originPageId) {
      void refreshDiagnostics(originPageId);
    }
  }, [active, bridge, includeDiagnostics, originPageId, diagnostics, refreshDiagnostics]);

  const scheduleScrollTop = useCallback(() => {
    pendingScrollTopRef.current = true;
    setScrollTopSignal((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!active || !pendingScrollTopRef.current) return;
    pendingScrollTopRef.current = false;
    const run = () => scrollContainerRef.current?.scrollTo({ top: 0 });
    if (typeof requestAnimationFrame === "function") {
      const raf = requestAnimationFrame(run);
      return () => cancelAnimationFrame(raf);
    }
    run();
    return undefined;
  }, [active, scrollTopSignal]);

  const appendShotsToDraft = useCallback(
    (incoming: readonly FeedbackAttachmentItem[]): { inserted: number; trimmed: boolean } => {
      const prev = attachmentsRef.current;
      const room = MAX_FEEDBACK_ATTACHMENTS - prev.length;
      if (room <= 0) {
        return { inserted: 0, trimmed: incoming.length > 0 };
      }
      const trimmed = incoming.length > room;
      const hadRedacted = prev.some((item) => item.redacted);
      const existingNames = new Set(prev.map((item) => item.name));
      let appendedUnredactedOverRedacted = false;
      const toAppend = incoming.slice(0, room).map((item) => {
        const uniqueName = deduplicateAttachmentName(item.name, existingNames);
        existingNames.add(uniqueName);
        if (hadRedacted && !item.redacted) appendedUnredactedOverRedacted = true;
        return uniqueName === item.name ? item : { ...item, name: uniqueName };
      });
      const inserted = toAppend.length;
      if (inserted > 0) {
        const next = [...prev, ...toAppend];
        attachmentsRef.current = next;
        setAttachments(next);
        if (appendedUnredactedOverRedacted) setUnredactedAppendNotice(true);
        markDraftChanged();
      }
      return { inserted, trimmed };
    },
    [markDraftChanged],
  );

  // Consume one-shot capture prefill from the rail quick feedback button or in-page recapture button.
  useEffect(() => {
    if (!prefill || prefill.seq <= consumedSeqRef.current) return;
    const currentSeq = prefill.seq;
    consumedSeqRef.current = currentSeq;
    onConsumePrefill(currentSeq);

    const nextOrigin = prefill.payload.originPageId;
    const mode = prefill.mode ?? "cross-page";
    const capture = prefill.payload.capture;
    const degraded = capture ? Boolean(capture.degraded) : true;

    if (mode === "append") {
      // In-page append: keep existing draft, origin, and current scroll position.
      const appendEpoch = draftEpochRef.current;
      if (!originLocked && attachmentsRef.current.length === 0 && !descriptionRef.current.trim()) {
        setOriginLocked(true);
        setOriginPageId(nextOrigin);
        if (includeDiagnostics) void refreshDiagnostics(nextOrigin);
      }
      const compositePromise = capture
        ? compositeCaptureToAttachment(capture, makeId())
        : Promise.resolve(null);
      void compositePromise.then((shot) => {
        if (!mountedRef.current || appendEpoch !== draftEpochRef.current) return;
        if (shot) {
          const { inserted, trimmed } = appendShotsToDraft([shot]);
          if (trimmed && inserted === 0) {
            setShotNotice(
              tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。"),
            );
          }
          setCaptureWarnState(degraded ? { kind: "partial" } : null);
        } else if (degraded) {
          setCaptureWarnState({ kind: "empty" });
        } else {
          setCaptureWarnState(null);
        }
      });
      return;
    }

    // Cross-page quick feedback: guard substantive unsubmitted drafts instead of silently overwriting.
    // A lone unmodified auto-captured screenshot (or contact auto-retained from a completed submit)
    // is not a substantive edit, so reopening fresh clears the stale auto-capture and loads the new page.
    const trimmedContact = contactValueRef.current.trim();
    const hasUnsavedContact =
      trimmedContact.length > 0 && trimmedContact !== rememberedContactRef.current;
    const currentAttachments = attachmentsRef.current;
    const hasSubstantiveAttachments =
      currentAttachments.length > 1 ||
      currentAttachments.some((item) => !item.captured || item.redacted);
    const hasSubstantiveDraft =
      !submittedSuccessRef.current &&
      (descriptionRef.current.trim().length > 0 ||
        hasUnsavedContact ||
        hasSubstantiveAttachments);

    scheduleScrollTop();

    if (hasSubstantiveDraft) {
      const pendingEpoch = draftEpochRef.current;
      setPendingCrossPage({
        seq: currentSeq,
        originPageId: nextOrigin,
        degraded,
        shot: null,
        resolving: Boolean(capture),
      });
      if (capture) {
        void compositeCaptureToAttachment(capture, makeId()).then((shot) => {
          if (!mountedRef.current || pendingEpoch !== draftEpochRef.current) return;
          setPendingCrossPage((prev) =>
            prev && prev.seq === currentSeq ? { ...prev, shot, resolving: false } : prev,
          );
        });
      }
      return;
    }

    const freshEpoch = ++draftEpochRef.current;
    submittedSuccessRef.current = false;
    setPendingCrossPage(null);
    setUnredactedAppendNotice(false);
    setOriginLocked(true);
    setOriginPageId(nextOrigin);
    setCategory("bug");
    attachmentsRef.current = [];
    setAttachments([]);
    setMosaicTargetId(null);
    setPreviewTargetId(null);
    lastPreviewRef.current = null;
    setSubmitSuccess(null);
    setSubmittedPublicOptIn(false);
    setExportSuccess(null);
    setCopiedTicket(false);
    setPublishPublicIssue(false);
    setCaptureWarnState(null);
    setShotNotice("");
    setDescError("");
    setContactError("");
    markDraftChanged();

    if (capture) {
      void compositeCaptureToAttachment(capture, makeId()).then((shot) => {
        if (!mountedRef.current || freshEpoch !== draftEpochRef.current) return;
        if (shot) {
          appendShotsToDraft([shot]);
          setCaptureWarnState(degraded ? { kind: "partial" } : null);
        } else if (degraded) {
          setCaptureWarnState({ kind: "empty" });
        } else {
          setCaptureWarnState(null);
        }
      });
    } else {
      setCaptureWarnState({ kind: "empty" });
    }

    if (includeDiagnostics) void refreshDiagnostics(nextOrigin);
  }, [
    prefill,
    onConsumePrefill,
    includeDiagnostics,
    originLocked,
    refreshDiagnostics,
    markDraftChanged,
    appendShotsToDraft,
    scheduleScrollTop,
    setShotNotice,
  ]);

  const mosaicTarget = mosaicTargetId ? attachments.find((item) => item.id === mosaicTargetId) ?? null : null;
  const previewTarget = previewTargetId ? attachments.find((item) => item.id === previewTargetId) ?? null : null;
  if (previewTarget) lastPreviewRef.current = previewTarget;
  const displayPreview = previewTarget ?? lastPreviewRef.current;
  const subModalOpen = Boolean(mosaicTarget || previewTarget);

  // Page-level clipboard paste (⌘V / Ctrl+V) for screenshots.
  useEffect(() => {
    if (!active || subModalOpen) return;
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (!imageFiles.length) return;
      event.preventDefault();

      const pasteEpoch = draftEpochRef.current;
      void (async () => {
        const added: FeedbackAttachmentItem[] = [];
        let invalidCount = 0;
        for (const file of imageFiles) {
          const item = await fileToFeedbackAttachment(file, makeId());
          if (!mountedRef.current || pasteEpoch !== draftEpochRef.current) return;
          if (item) added.push(item);
          else invalidCount += 1;
        }
        if (!mountedRef.current || pasteEpoch !== draftEpochRef.current) return;
        if (added.length) {
          const { trimmed } = appendShotsToDraft(added);
          setShotNotice(
            trimmed
              ? tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。")
              : invalidCount > 0
                ? tr("sky.feedback.shotInvalidWarn", "仅支持 ≤ 5 MB 的 PNG / JPEG / WebP 图片。")
                : "",
          );
        } else if (invalidCount > 0) {
          setShotNotice(tr("sky.feedback.shotInvalidWarn", "仅支持 ≤ 5 MB 的 PNG / JPEG / WebP 图片。"));
        }
      })();
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [active, subModalOpen, appendShotsToDraft, setShotNotice]);

  const originOptions = useMemo<SelectOptionItem[]>(
    () => [
      { value: "catalog", label: tr("sky.chrome.catalogTitle", "书阁目录") },
      ...SHELL_SLOTS.map((slot) => ({ value: slot.pageId, label: slotTitle(slot) })),
      { value: "unknown", label: tr("sky.feedback.originUnknown", "未指定 / 通用") },
    ],
    [locale],
  );

  const descriptionChars = useMemo(() => countFeedbackCodepoints(description.trim()), [description]);
  const contactChars = useMemo(() => countFeedbackCodepoints(contact.trim()), [contact]);
  const liveDescError =
    descriptionChars > FEEDBACK_DESC_MAX_CHARS
      ? tr(
          "sky.feedback.descTooLongLive",
          "说明超出 {max} 字上限（当前 {count} / {max} 字），请删减后再提交。",
          { count: descriptionChars, max: FEEDBACK_DESC_MAX_CHARS },
        )
      : descError;
  const liveContactError =
    contactChars > FEEDBACK_CONTACT_MAX_CHARS
      ? tr(
          "sky.feedback.contactTooLongLive",
          "联系方式超出 {max} 字上限（当前 {count} / {max} 字），请删减后再提交。",
          { count: contactChars, max: FEEDBACK_CONTACT_MAX_CHARS },
        )
      : contactError;

  const reportValidationError = useCallback(
    (message: string, field: "desc" | "contact" | "diag") => {
      setDescError(field === "desc" ? message : "");
      setContactError(field === "contact" ? message : "");
      toast.push({
        id: "feedback-validation",
        tone: "error",
        title: tr("sky.feedback.validationFailedTitle", "请先完善反馈内容"),
        text: message,
      });
      if (field === "desc") focusFormField(descId);
      else if (field === "contact") focusFormField(contactId);
    },
    [toast, descId, contactId],
  );

  const validateBeforeSend = (): boolean => {
    if (descriptionChars < FEEDBACK_DESC_MIN_CHARS) {
      const remaining = FEEDBACK_DESC_MIN_CHARS - descriptionChars;
      reportValidationError(
        tr("sky.feedback.descTooShort", "请至少填写 10 个字符的说明（当前 {count} 字，还差 {remaining} 字）。", {
          count: descriptionChars,
          remaining,
        }),
        "desc",
      );
      return false;
    }
    if (descriptionChars > FEEDBACK_DESC_MAX_CHARS) {
      reportValidationError(
        tr(
          "sky.feedback.descTooLongLive",
          "说明超出 {max} 字上限（当前 {count} / {max} 字），请删减后再提交。",
          { count: descriptionChars, max: FEEDBACK_DESC_MAX_CHARS },
        ),
        "desc",
      );
      return false;
    }
    if (contactChars > FEEDBACK_CONTACT_MAX_CHARS) {
      reportValidationError(
        tr(
          "sky.feedback.contactTooLongLive",
          "联系方式超出 {max} 字上限（当前 {count} / {max} 字），请删减后再提交。",
          { count: contactChars, max: FEEDBACK_CONTACT_MAX_CHARS },
        ),
        "contact",
      );
      return false;
    }
    if (includeDiagnostics && (!diagnostics || diagnostics.origin_page_id !== originPageId)) {
      reportValidationError(
        tr("sky.feedback.diagNotReady", "诊断信息尚未就绪，请等待采集完成或取消勾选后再提交。"),
        "diag",
      );
      return false;
    }
    setDescError("");
    setContactError("");
    return true;
  };

  const buildPayload = (includePublicOptIn?: boolean) => ({
    category,
    description: descriptionRef.current.trim(),
    ...(contact.trim() ? { contact: contact.trim() } : {}),
    originPageId,
    attachments: attachmentsRef.current.map(({ name, mimeType, dataUrl }) => ({
      name,
      mimeType,
      dataUrl,
    })),
    includeDiagnostics,
    ...(includeDiagnostics && diagnostics && diagnostics.origin_page_id === originPageId ? { diagnostics } : {}),
    idempotencyKey: idempotencyKeyRef.current,
    ...(includePublicOptIn !== undefined ? { publishPublicIssue: includePublicOptIn } : {}),
  });

  const handlePickLocalImages = async () => {
    if (!bridge || !canUseNativeFileDialog) return;
    if (attachmentsRef.current.length >= MAX_FEEDBACK_ATTACHMENTS) {
      setShotNotice(tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。"));
      return;
    }
    const pickEpoch = draftEpochRef.current;
    try {
      const picked = await bridge.invoke<FeedbackPickImagesResult>("shell.feedback.pickImages", {});
      if (!mountedRef.current || pickEpoch !== draftEpochRef.current || !picked) return;
      const room = MAX_FEEDBACK_ATTACHMENTS - attachmentsRef.current.length;
      const toAdd = picked.images.slice(0, Math.max(0, room));
      const measured = await Promise.all(toAdd.map((item) => measureAttachment(item, makeId())));
      if (!mountedRef.current || pickEpoch !== draftEpochRef.current) return;
      if (measured.length) {
        appendShotsToDraft(measured);
      }
      if (picked.images.length > room) {
        setShotNotice(tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。"));
      } else if (picked.skipped.length) {
        setShotNotice(picked.skipped.join("；"));
      } else {
        setShotNotice("");
      }
    } catch (error) {
      if (!mountedRef.current || pickEpoch !== draftEpochRef.current) return;
      setShotNotice(formatVortexError(error));
    }
  };

  const handleRecapture = async () => {
    if (recapturing) return;
    if (attachments.length >= MAX_FEEDBACK_ATTACHMENTS) {
      setShotNotice(tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。"));
      return;
    }
    setRecapturing(true);
    try {
      await onRecapturePreviousPage();
    } finally {
      setRecapturing(false);
    }
  };

  const handleSubmit = async () => {
    if (!bridge || submittingRef.current || !validateBeforeSend()) return;
    const optedInPublic = Boolean(endpointStatus?.configured) && publishPublicIssue;
    const submitVersion = draftVersionRef.current;
    const payload = buildPayload(optedInPublic);
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitSuccess(null);
    setSubmittedPublicOptIn(false);
    setExportSuccess(null);
    try {
      const result = await bridge.invoke<FeedbackSubmitResult>("shell.feedback.submit", payload);
      if (!mountedRef.current) return;
      const draftUnchanged = draftVersionRef.current === submitVersion;
      if (result?.ok) {
        setSubmitSuccess(result);
        setSubmittedPublicOptIn(optedInPublic);
        setCopiedTicket(false);
        if (draftUnchanged) {
          draftEpochRef.current += 1;
          submittedSuccessRef.current = true;
          // Clear the submitted form payload immediately so re-entering or submitting
          // again never carries over stale text/screenshots or replays the old ticket.
          rememberedContactRef.current = contactValueRef.current.trim();
          setOriginLocked(false);
          descriptionRef.current = "";
          setDescription("");
          attachmentsRef.current = [];
          setAttachments([]);
          setMosaicTargetId(null);
          setPreviewTargetId(null);
          lastPreviewRef.current = null;
          setPublishPublicIssue(false);
          setCaptureWarnState(null);
          setShotNotice("");
          setDescError("");
          setContactError("");
          resetIdempotency();
          draftRef.current = null;
        }
        if (isModal) scheduleScrollTop();
        toast.push({
          id: "feedback-submit-result",
          tone: "ok",
          title: tr("sky.feedback.submitSuccessTitle", "反馈已收到"),
          text: tr("sky.feedback.submitSuccessToast", "已提交，工单编号：{ticketNo}", {
            ticketNo: result.ticket_no,
          }),
        });
      } else if (result) {
        const failMsg =
          result.code === "RATE_LIMITED" && result.retryAfterSeconds
            ? tr("sky.feedback.rateLimitedHint", "提交过于频繁，请约 {seconds} 秒后重试，或导出本地反馈包。", {
                seconds: result.retryAfterSeconds,
              })
            : result.message;
        toast.push({
          id: "feedback-submit-result",
          tone: "error",
          title: tr("sky.feedback.submitFailedTitle", "在线提交未成功"),
          text: failMsg,
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const errMsg = formatVortexError(error);
      toast.push({
        id: "feedback-submit-result",
        tone: "error",
        title: tr("sky.feedback.submitFailedTitle", "在线提交未成功"),
        text: errMsg,
      });
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleExport = async () => {
    if (!bridge || !canUseNativeFileDialog || exporting || !validateBeforeSend()) return;
    const exportedAttachments = attachmentsRef.current;
    const attachmentCount = exportedAttachments.length;
    const hasUnredacted = exportedAttachments.some((item) => !item.redacted);
    const exportedWithDiagnostics = includeDiagnostics;
    setExporting(true);
    setExportSuccess(null);
    try {
      const result = await bridge.invoke<FeedbackExportResult>("shell.feedback.export", buildPayload());
      if (!mountedRef.current) return;
      if (result && !result.canceled && result.filePath) {
        setExportSuccess({
          filePath: result.filePath,
          withDiagnostics: exportedWithDiagnostics,
          attachmentCount,
          hasUnredacted,
        });
        if (isModal) scheduleScrollTop();
        toast.push({
          id: "feedback-export-result",
          tone: "ok",
          title: tr("sky.feedback.exportSuccessTitle", "本地反馈包已导出"),
          text: tr("sky.feedback.exportSuccessToast", "已导出本地反馈包 (.zip)"),
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const errMsg = formatVortexError(error);
      toast.push({
        id: "feedback-export-result",
        tone: "error",
        title: tr("sky.feedback.exportBtn", "导出本地反馈包 (.zip)"),
        text: errMsg,
      });
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  };

  const handleRevealExport = () => {
    if (!bridge || !canUseNativeFileDialog || !exportSuccess?.filePath) return;
    void bridge.invoke("shell.feedback.revealExport", { filePath: exportSuccess.filePath }).catch(() => undefined);
  };

  const handleCopyTicket = () => {
    if (!submitSuccess?.ticket_no) return;
    void navigator.clipboard?.writeText(submitSuccess.ticket_no).then(() => {
      setCopiedTicket(true);
    }).catch(() => undefined);
  };

  const handleResetForm = () => {
    draftEpochRef.current += 1;
    submittedSuccessRef.current = false;
    setPendingCrossPage(null);
    setUnredactedAppendNotice(false);
    setOriginLocked(false);
    draftRef.current = null;
    setCategory("bug");
    setOriginPageId(lastOriginPageId !== "feedback" ? lastOriginPageId : "written-chat");
    descriptionRef.current = "";
    setDescription("");
    contactValueRef.current = "";
    rememberedContactRef.current = "";
    setContact("");
    attachmentsRef.current = [];
    setAttachments([]);
    setMosaicTargetId(null);
    setPreviewTargetId(null);
    lastPreviewRef.current = null;
    setPublishPublicIssue(false);
    setCaptureWarnState(null);
    setShotNotice("");
    setDescError("");
    setContactError("");
    setSubmitSuccess(null);
    setSubmittedPublicOptIn(false);
    setExportSuccess(null);
    setCopiedTicket(false);
    markDraftChanged();
  };

  const handleCrossPageStartNew = () => {
    if (!pendingCrossPage) return;
    const incoming = pendingCrossPage;
    draftEpochRef.current += 1;
    submittedSuccessRef.current = false;
    setPendingCrossPage(null);
    setUnredactedAppendNotice(false);
    setOriginLocked(true);
    setOriginPageId(incoming.originPageId);
    setCategory("bug");
    descriptionRef.current = "";
    setDescription("");
    contactValueRef.current = "";
    rememberedContactRef.current = "";
    setContact("");
    const nextShots = incoming.shot ? [incoming.shot] : [];
    attachmentsRef.current = nextShots;
    setAttachments(nextShots);
    setMosaicTargetId(null);
    setPreviewTargetId(null);
    lastPreviewRef.current = null;
    setPublishPublicIssue(false);
    setShotNotice("");
    setSubmitSuccess(null);
    setSubmittedPublicOptIn(false);
    setExportSuccess(null);
    setCopiedTicket(false);
    setDescError("");
    setContactError("");
    setCaptureWarnState(
      incoming.shot ? (incoming.degraded ? { kind: "partial" } : null) : incoming.degraded ? { kind: "empty" } : null,
    );
    markDraftChanged();
    if (includeDiagnostics) void refreshDiagnostics(incoming.originPageId);
  };

  const handleCrossPageMerge = () => {
    if (!pendingCrossPage) return;
    const incoming = pendingCrossPage;
    if (incoming.shot && attachmentsRef.current.length >= MAX_FEEDBACK_ATTACHMENTS) {
      setShotNotice(
        tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。"),
      );
      return;
    }
    setPendingCrossPage(null);
    if (incoming.shot) {
      appendShotsToDraft([incoming.shot]);
      if (incoming.degraded) setCaptureWarnState({ kind: "partial" });
    } else if (incoming.degraded) {
      setCaptureWarnState({ kind: "empty" });
    }
  };

  const isOnline = Boolean(endpointStatus?.configured);
  const shotsAtLimit = attachments.length >= MAX_FEEDBACK_ATTACHMENTS;
  const diagJsonText = useMemo(
    () => (diagnostics ? JSON.stringify(diagnostics, null, 2) : ""),
    [diagnostics],
  );
  const publicIssueHref = useMemo(
    () => safeGithubIssueUrl(submitSuccess?.publicIssueUrl),
    [submitSuccess?.publicIssueUrl],
  );
  const publicIssueNumber =
    typeof submitSuccess?.publicIssueNumber === "number" &&
    Number.isSafeInteger(submitSuccess.publicIssueNumber) &&
    submitSuccess.publicIssueNumber > 0
      ? submitSuccess.publicIssueNumber
      : undefined;
  const publicIssueRef = useMemo(
    () => formatGithubIssueRef(publicIssueHref, publicIssueNumber),
    [publicIssueHref, publicIssueNumber],
  );
  const publicIssueDegradedKind: "skipped" | "failed" | null = publicIssueHref
    ? null
    : submitSuccess?.publicIssueStatus === "failed"
      ? "failed"
      : submittedPublicOptIn && submitSuccess?.publicIssueStatus === "skipped"
        ? "skipped"
        : submittedPublicOptIn
          ? "failed"
          : null;

  const handleOpenPublicIssue = () => {
    if (!bridge?.openExternal || !publicIssueHref) return;
    void bridge.openExternal(publicIssueHref).catch(() => undefined);
  };

  const publicOptInControl = (
    <div className="hikoo-fb-public-optin">
      <label
        className={`hikoo-checkbox-row hikoo-fb-public-toggle${!isOnline ? " is-disabled" : ""}`}
        htmlFor={publicIssueId}
      >
        <input
          id={publicIssueId}
          type="checkbox"
          checked={isOnline && publishPublicIssue}
          disabled={!isOnline}
          onChange={(event) => {
            setPublishPublicIssue(event.target.checked);
            markDraftChanged();
          }}
        />
        <span>
          {tr(
            "sky.feedback.publicIssueToggle",
            "同时将脱敏摘要发布为 hikoohq/hikoo 公开 Issue 以追踪处理进度",
          )}
        </span>
      </label>
      {isModal ? (
        <p className="hikoo-fb-public-hint">
          {!isOnline
            ? tr("sky.feedback.publicIssueOfflineHint", "仅在在线提交模式下可同步公开 Issue。")
            : tr(
                "sky.feedback.privacyNotice",
                "敏感诊断、联系方式与截图仅保留在官方后台用于排查，绝不对外公开。",
              )}
        </p>
      ) : (
        <>
          <p className="hikoo-fb-public-hint">
            {includeDiagnostics
              ? tr(
                  "sky.feedback.publicIssueHint",
                  "公开 Issue 仅含工单号、分类、基础环境、服务端二次脱敏后的描述与脱敏外壳事件摘要，不包含截图、联系方式、插件清单与本机路径。",
                )
              : tr(
                  "sky.feedback.publicIssueHintNoDiag",
                  "公开 Issue 仅含工单号、分类与服务端二次脱敏后的描述；已关闭诊断，不包含应用版本、系统环境、截图、联系方式、插件清单与本机路径。",
                )}
          </p>
          {!isOnline && (
            <p className="hikoo-fb-public-offline">
              {tr("sky.feedback.publicIssueOfflineHint", "仅在在线提交模式下可同步公开 Issue。")}
            </p>
          )}
        </>
      )}
    </div>
  );

  const footerActionButtons = (
    <div className="hikoo-fb-footer-actions">
      {canUseNativeFileDialog && (
        <Button
          size={isModal ? "small" : undefined}
          variant={isOnline ? "default" : "primary"}
          busy={exporting}
          disabled={submitting}
          onClick={() => void handleExport()}
        >
          {exporting
            ? tr("sky.feedback.exportingBtn", "正在导出…")
            : tr("sky.feedback.exportBtn", "导出本地反馈包 (.zip)")}
        </Button>
      )}
      {!canUseNativeFileDialog && !isOnline && (
        <Notice
          tone="info"
          text={tr(
            "sky.feedback.remoteExportLocalOnly",
            "远程访问模式下不支持导出本地压缩包或调用宿主机文件框；您可以直接在线提交反馈或粘贴截图。",
          )}
        />
      )}
      {isOnline && (
        <Button
          size={isModal ? "small" : undefined}
          variant="primary"
          busy={submitting}
          disabled={exporting}
          onClick={() => void handleSubmit()}
        >
          {submitting
            ? tr("sky.feedback.submittingBtn", "提交中…")
            : publishPublicIssue
              ? tr("sky.feedback.submitAndPublishBtn", "提交并公开脱敏摘要")
              : tr("sky.feedback.submitBtn", "提交反馈")}
        </Button>
      )}
    </div>
  );

  const formContent = (
    <div ref={scrollContainerRef} className={`paper-scroll-body hikoo-fb-scroll${isModal ? " hikoo-fb-scroll--modal" : ""}`}>
      <div className={`hikoo-fb-page${isModal ? " hikoo-fb-page--modal" : ""}`}>
        {!isModal && (
          <DetailBar
            className="hikoo-fb-bar"
            title={tr("sky.feedback.title", "问题反馈")}
            subtitle={tr("sky.feedback.subtitle", "一键截图、本地打码脱敏，并可完整审阅脱敏诊断信息")}
            actions={
              <div className="hikoo-fb-bar-actions">
                <StatusBadge tone={isOnline ? "ok" : "idle"}>
                  {isOnline
                    ? tr("sky.feedback.statusOnline", "在线通道就绪")
                    : tr("sky.feedback.statusOffline", "本地导出模式")}
                </StatusBadge>
                {onReturnPreviousPage && (
                  <Button size="small" onClick={onReturnPreviousPage}>
                    {tr("sky.feedback.returnPrevBtn", "返回上一页")}
                  </Button>
                )}
              </div>
            }
          />
        )}

        {(submitSuccess || exportSuccess) && (
          <div
            className={isModal ? "hikoo-fb-receipt-inline" : "hikoo-fb-receipt-dock"}
            role="region"
            aria-label={tr("sky.feedback.submitSuccessTitle", "反馈已收到")}
          >
            {submitSuccess && (
              <Notice
                tone="ok"
                title={tr("sky.feedback.submitSuccessTitle", "反馈已收到")}
                actions={
                  <div className="hikoo-fb-notice-actions">
                    {publicIssueHref && (
                      <Button
                        size="small"
                        variant="primary"
                        disabled={!bridge?.openExternal}
                        onClick={handleOpenPublicIssue}
                      >
                        {publicIssueNumber
                          ? tr("sky.feedback.openPublicIssueNumBtn", "查看公开 Issue #{number} ↗", {
                              number: publicIssueNumber,
                            })
                          : tr("sky.feedback.openPublicIssueBtn", "查看公开 Issue ↗")}
                      </Button>
                    )}
                    <Button size="small" onClick={handleCopyTicket}>
                      {copiedTicket
                        ? tr("sky.feedback.copiedTicketBtn", "已复制")
                        : tr("sky.feedback.copyTicketBtn", "复制编号")}
                    </Button>
                    <Button size="small" variant="quiet" onClick={handleResetForm}>
                      {tr("sky.feedback.newFeedbackBtn", "继续提交新反馈")}
                    </Button>
                    {isModal && onClose && (
                      <Button size="small" variant="quiet" onClick={onClose}>
                        {tr("shared.action.close", "关闭")}
                      </Button>
                    )}
                  </div>
                }
              >
                <div className="hikoo-fb-notice-stack">
                  <span className="hikoo-fb-notice-line">
                    {tr("sky.feedback.submitSuccessDesc", "感谢反馈！工单编号如下（已附带 {count} 张截图）：", {
                      count: submitSuccess.attachments_count,
                    })}{" "}
                    <code className="hikoo-fb-ticket sp-selectable">{submitSuccess.ticket_no}</code>
                  </span>
                  {publicIssueHref ? (
                    <span className="hikoo-fb-notice-sub">
                      {tr(
                        "sky.feedback.publicIssueCreatedNote",
                        "已同步至 hikoohq/hikoo 公开 Issue（仅含脱敏摘要，不含截图与联系方式）。",
                      )}{" "}
                      <code className="hikoo-fb-ticket sp-selectable">
                        {publicIssueRef ?? publicIssueHref}
                      </code>
                    </span>
                  ) : publicIssueDegradedKind === "skipped" ? (
                    <span className="hikoo-fb-notice-sub is-warn">
                      {tr(
                        "sky.feedback.publicIssueSkippedNote",
                        "内部工单已保存；当前服务端未启用公开 Issue 同步，已仅保留私有工单。",
                      )}
                    </span>
                  ) : publicIssueDegradedKind === "failed" ? (
                    <span className="hikoo-fb-notice-sub is-warn">
                      {tr(
                        "sky.feedback.publicIssueFailedNote",
                        "内部工单已保存；同步至 hikoohq/hikoo 公开 Issue 暂时失败，我们仍会根据内部工单号跟进。",
                      )}
                    </span>
                  ) : null}
                </div>
              </Notice>
            )}

            {exportSuccess && (
              <Notice
                tone="ok"
                title={tr("sky.feedback.exportSuccessTitle", "本地反馈包已导出")}
                actions={
                  <div className="hikoo-fb-notice-actions">
                    {canUseNativeFileDialog && (
                      <Button size="small" onClick={handleRevealExport}>
                        {tr("sky.feedback.revealBtn", "在访达中显示")}
                      </Button>
                    )}
                    <Button size="small" variant="quiet" onClick={() => setExportSuccess(null)}>
                      {tr("shared.action.close", "关闭")}
                    </Button>
                  </div>
                }
              >
                <span className="hikoo-fb-notice-line">
                  {exportSuccess.attachmentCount === 0
                    ? tr("sky.feedback.exportSuccessDescNoShots", "包含 feedback.json{diag}，保存路径：", {
                        diag: exportSuccess.withDiagnostics
                          ? tr("sky.feedback.exportSuccessWithDiagNoShots", " 与脱敏 diagnostics.json")
                          : "",
                      })
                    : exportSuccess.hasUnredacted
                      ? tr(
                          "sky.feedback.exportSuccessDescUnredacted",
                          "包含 feedback.json、未打码原图{diag}（外部分享前请确认不含敏感信息），保存路径：",
                          {
                            diag: exportSuccess.withDiagnostics
                              ? tr("sky.feedback.exportSuccessWithDiag", "与脱敏 diagnostics.json")
                              : "",
                          },
                        )
                      : tr("sky.feedback.exportSuccessDesc", "包含 feedback.json、已打码截图{diag}，保存路径：", {
                          diag: exportSuccess.withDiagnostics
                            ? tr("sky.feedback.exportSuccessWithDiag", "与脱敏 diagnostics.json")
                            : "",
                        })}
                  {" "}
                  <code className="hikoo-fb-path sp-selectable">{exportSuccess.filePath}</code>
                </span>
              </Notice>
            )}
          </div>
        )}

        {pendingCrossPage && (
          <Notice
            tone="warn"
            title={tr("sky.feedback.dirtyDraftTitle", "当前有未提交的反馈草稿")}
            text={tr(
              "sky.feedback.dirtyDraftText",
              "您刚从「{origin}」发起了快速反馈截图。请选择另起新反馈（清空当前草稿）或将新截图合并追加到当前草稿。",
              {
                origin:
                  originOptions.find((opt) => opt.value === pendingCrossPage.originPageId)?.label ??
                  pendingCrossPage.originPageId,
              },
            )}
            actions={
              <div className="hikoo-fb-notice-actions">
                <Button
                  size="small"
                  variant="primary"
                  disabled={pendingCrossPage.resolving}
                  data-action="feedback-prefill-start-new"
                  onClick={handleCrossPageStartNew}
                >
                  {tr("sky.feedback.dirtyDraftStartNew", "另起新反馈")}
                </Button>
                <Button
                  size="small"
                  disabled={pendingCrossPage.resolving || (Boolean(pendingCrossPage.shot) && shotsAtLimit)}
                  title={
                    Boolean(pendingCrossPage.shot) && shotsAtLimit
                      ? tr("sky.feedback.shotLimitWarn", "最多只能附带 4 张截图，请先移除部分附件后再添加。")
                      : undefined
                  }
                  data-action="feedback-prefill-merge"
                  onClick={handleCrossPageMerge}
                >
                  {tr("sky.feedback.dirtyDraftMerge", "合并并追加截图")}
                </Button>
                <Button
                  size="small"
                  variant="quiet"
                  data-action="feedback-prefill-ignore"
                  onClick={() => setPendingCrossPage(null)}
                >
                  {tr("sky.feedback.dirtyDraftIgnore", "忽略本次截图")}
                </Button>
              </div>
            }
          />
        )}

        {captureWarnNotice && (
          <Notice
            tone="warn"
            title={captureWarnNotice.title}
            text={captureWarnNotice.text}
          />
        )}

        <ConfigSectionCard
          title={tr("sky.feedback.cardDescTitle", "问题描述")}
          subtitle={tr("sky.feedback.cardDescSub", "请选择分类并简要说明复现步骤或期望效果（10–4000 字）")}
        >
          <div className="hikoo-fb-form-grid">
            <div className="hikoo-fb-row-split">
              <Field label={tr("sky.feedback.catLabel", "问题分类")} required>
                <div
                  className="hikoo-fb-cat-group"
                  role="radiogroup"
                  aria-label={tr("sky.feedback.catLabel", "问题分类")}
                >
                  {FEEDBACK_CATEGORIES.map((item) => {
                    const meta = CATEGORY_LABEL_KEYS[item];
                    const selected = category === item;
                    return (
                      <button
                        key={item}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`hikoo-fb-pill-btn${selected ? " is-active" : ""}`}
                        onClick={() => {
                          setCategory(item);
                          markDraftChanged();
                        }}
                      >
                        {tr(meta.key, meta.fallback)}
                      </button>
                    );
                  })}
                </div>
              </Field>

              <Field
                label={tr("sky.feedback.originLabel", "来源页面")}
                htmlFor={originId}
                hint={tr("sky.feedback.originHint", "自动记录触发截图时的所在书签页，也可按需切换。")}
              >
                <Select
                  id={originId}
                  size="small"
                  options={originOptions}
                  value={originPageId}
                  onChange={(next) => {
                    setOriginLocked(true);
                    setOriginPageId(next as FeedbackOriginPageId);
                    markDraftChanged();
                  }}
                />
              </Field>
            </div>

            <Field
              label={tr("sky.feedback.descLabel", "详细说明（至少 10 字）")}
              htmlFor={descId}
              messageId={`${descId}-msg`}
              required
              reserveMessageSlot={2}
              error={liveDescError || undefined}
              hint={
                descriptionChars < FEEDBACK_DESC_MIN_CHARS
                  ? tr("sky.feedback.descCounterShort", "已填 {count} 字（至少需 10 字，还差 {remaining} 字）", {
                      count: descriptionChars,
                      remaining: FEEDBACK_DESC_MIN_CHARS - descriptionChars,
                    })
                  : tr("sky.feedback.descCounter", "{count} / 4000 字", { count: descriptionChars })
              }
            >
              <textarea
                ref={descRef}
                id={descId}
                className="sp-input hikoo-fb-textarea"
                rows={isModal ? 3 : 5}
                data-drawer-autofocus={isModal ? "" : undefined}
                value={description}
                aria-invalid={Boolean(liveDescError) || undefined}
                aria-describedby={`${descId}-msg`}
                placeholder={tr(
                  "sky.feedback.descPlaceholder",
                  "请描述发生了什么、如何复现以及期望结果（至少 10 个字）；本页可直接按 ⌘V / Ctrl+V 粘贴截图…",
                )}
                onChange={(event) => {
                  descriptionRef.current = event.target.value;
                  setDescription(event.target.value);
                  if (descError) setDescError("");
                  markDraftChanged();
                }}
              />
            </Field>

            <Field
              label={tr("sky.feedback.contactLabel", "联系方式（可选）")}
              htmlFor={contactId}
              messageId={`${contactId}-msg`}
              error={liveContactError || undefined}
              hint={tr("sky.feedback.contactHint", "可留空匿名提交；最多 128 个字符。")}
            >
              <input
                ref={contactRef}
                id={contactId}
                type="text"
                className="sp-input"
                value={contact}
                aria-invalid={Boolean(liveContactError) || undefined}
                aria-describedby={`${contactId}-msg`}
                placeholder={tr("sky.feedback.contactPlaceholder", "邮箱 / 微信 / GitHub（仅用于回访跟进）")}
                onChange={(event) => {
                  contactValueRef.current = event.target.value;
                  setContact(event.target.value);
                  if (contactError) setContactError("");
                  markDraftChanged();
                }}
              />
            </Field>
          </div>
        </ConfigSectionCard>

        <ConfigSectionCard
          title={tr("sky.feedback.cardShotsTitle", "截图附件")}
          count={`${attachments.length} / ${MAX_FEEDBACK_ATTACHMENTS}`}
          subtitle={tr(
            "sky.feedback.cardShotsSub",
            "最多 4 张（PNG/JPEG/WebP，单张 ≤ 5 MB），支持 ⌘V / Ctrl+V 粘贴；提交的截图仅存于官方私有后台、不会进入公开 Issue，也可先在本地打码",
          )}
          actions={
            <div className="hikoo-fb-card-actions">
              <Button
                size="small"
                busy={recapturing}
                disabled={shotsAtLimit}
                onClick={() => void handleRecapture()}
              >
                {recapturing
                  ? tr("sky.feedback.capturingBtn", "截图中…")
                  : isModal
                    ? tr("sky.feedback.recaptureCurrentBtn", "重新截当前页")
                    : attachments.length > 0
                      ? tr("sky.feedback.appendCaptureBtn", "追加截取上一页")
                      : tr("sky.feedback.capturePrevBtn", "截取上一页")}
              </Button>
              {canUseNativeFileDialog && (
                <Button
                  size="small"
                  disabled={shotsAtLimit}
                  onClick={() => void handlePickLocalImages()}
                >
                  + {tr("sky.feedback.addLocalBtn", "添加本地图片")}
                </Button>
              )}
            </div>
          }
        >
          {unredactedAppendNotice && attachments.some((item) => !item.redacted) && (
            <div className="hikoo-fb-inline-notice">
              <Notice
                tone="warn"
                text={tr(
                  "sky.feedback.unredactedAppendWarn",
                  "新追加的截图尚未打码，提交或导出前请核查是否需要打码脱敏。",
                )}
              />
            </div>
          )}
          {attachments.length === 0 ? (
            <div className="hikoo-fb-shots-empty">
              <p>
                {!canUseNativeFileDialog
                  ? tr("sky.feedback.shotsEmptyRemote", "尚未附带截图。可直接按 ⌘V / Ctrl+V 粘贴截图。")
                  : isModal
                    ? tr(
                        "sky.feedback.shotsEmptyModal",
                        "尚未附带截图。可点击上方「重新截当前页」「添加本地图片」，或直接按 ⌘V / Ctrl+V 粘贴截图。",
                      )
                    : tr(
                        "sky.feedback.shotsEmpty",
                        "尚未附带截图。可点击上方「截取上一页」「添加本地图片」，或直接按 ⌘V / Ctrl+V 粘贴截图。",
                      )}
              </p>
            </div>
          ) : (
            <div className="hikoo-fb-shots-grid">
              {attachments.map((shot, idx) => (
                <article className="hikoo-fb-shot-card" key={shot.id}>
                  <button
                    type="button"
                    className="hikoo-fb-shot-thumb-btn"
                    onClick={() => setPreviewTargetId(shot.id)}
                    aria-label={`${tr("sky.feedback.shotPreviewBtn", "预览")} #${idx + 1}`}
                  >
                    <img src={shot.dataUrl} alt={shot.name} className="hikoo-fb-shot-thumb" />
                    {shot.redacted ? (
                      <span className="hikoo-fb-shot-badge is-redacted">
                        {tr("sky.feedback.shotBadgeRedacted", "已打码")}
                      </span>
                    ) : shot.captured ? (
                      <span className="hikoo-fb-shot-badge">
                        {tr("sky.feedback.shotBadgeCaptured", "自动截图")}
                      </span>
                    ) : null}
                  </button>
                  <div className="hikoo-fb-shot-meta">
                    <span className="hikoo-fb-shot-name" title={shot.name}>
                      #{idx + 1} · {shot.name}
                    </span>
                    <span className="hikoo-fb-shot-size">
                      {shot.width && shot.height ? `${shot.width}×${shot.height} · ` : ""}
                      {formatByteSize(shot.byteSize)}
                    </span>
                  </div>
                  <div className="hikoo-fb-shot-actions">
                    <Button size="small" onClick={() => setMosaicTargetId(shot.id)}>
                      {tr("sky.feedback.shotMosaicBtn", "打码脱敏")}
                    </Button>
                    <Button size="small" variant="quiet" onClick={() => setPreviewTargetId(shot.id)}>
                      {tr("sky.feedback.shotPreviewBtn", "预览")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      onClick={() => {
                        const next = attachmentsRef.current.filter((item) => item.id !== shot.id);
                        attachmentsRef.current = next;
                        setAttachments(next);
                        if (!next.some((item) => !item.redacted)) setUnredactedAppendNotice(false);
                        if (next.length === 0) {
                          setCaptureWarnState((prev) =>
                            prev?.kind === "partial" ? { kind: "empty" } : prev,
                          );
                        }
                        markDraftChanged();
                      }}
                    >
                      {tr("sky.feedback.shotRemoveBtn", "移除")}
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </ConfigSectionCard>

        <ConfigSectionCard
          title={tr("sky.feedback.cardDiagTitle", "脱敏诊断信息")}
          subtitle={tr(
            "sky.feedback.cardDiagSub",
            "仅含 6 项宿主可枚举白名单字段（应用版本、运行环境、来源页、插件清单、脱敏外壳生命周期事件、采集时间），不含守护进程/插件自由日志、聊天正文、群规、Vault 密钥与用户名路径",
          )}
          actions={
            includeDiagnostics ? (
              <div className="hikoo-fb-card-actions">
                <Button
                  size="small"
                  variant="quiet"
                  busy={diagLoading}
                  onClick={() => void refreshDiagnostics(originPageId)}
                >
                  {tr("sky.feedback.diagRefreshBtn", "刷新诊断")}
                </Button>
                <Button
                  size="small"
                  onClick={() => setShowDiagJson((open) => !open)}
                  aria-expanded={showDiagJson}
                >
                  {showDiagJson
                    ? tr("sky.feedback.diagHideJson", "收起发送内容")
                    : tr("sky.feedback.diagShowJson", "查看完整发送内容")}
                </Button>
              </div>
            ) : undefined
          }
        >
          <label className="hikoo-checkbox-row hikoo-fb-diag-toggle">
            <input
              type="checkbox"
              checked={includeDiagnostics}
              onChange={(event) => {
                setIncludeDiagnostics(event.target.checked);
                markDraftChanged();
              }}
            />
            <span>{tr("sky.feedback.diagToggle", "附带脱敏诊断信息（推荐，默认开启，可关闭）")}</span>
          </label>

          {!includeDiagnostics ? (
            <p className="hikoo-fb-diag-note">
              {tr(
                "sky.feedback.diagDisabledNote",
                "已取消附带诊断信息：本次提交或导出包含分类、来源页、问题描述、可选联系方式、已选截图与公开 Issue 选项（如勾选），不发送应用版本、系统类型、CPU 架构、界面语言、插件清单与设备日志。",
              )}
            </p>
          ) : diagLoading && !diagnostics ? (
            <p className="hikoo-fb-diag-note">{tr("sky.feedback.diagLoading", "正在采集并脱敏诊断信息…")}</p>
          ) : diagnostics ? (
            <>
              <div className="hikoo-fb-diag-pills">
                <span className="hikoo-fb-diag-pill">
                  {diagnostics.app.name} v{diagnostics.app.version}
                </span>
                <span className="hikoo-fb-diag-pill">
                  {diagnostics.environment.os} · {diagnostics.environment.arch}
                </span>
                <span className="hikoo-fb-diag-pill">
                  {tr("sky.feedback.diagSummaryPlugins", "{count} 项插件状态", {
                    count: diagnostics.plugins.length,
                  })}
                </span>
                {diagnostics.recent_shell_events && diagnostics.recent_shell_events.length > 0 && (
                  <span className="hikoo-fb-diag-pill">
                    {tr("sky.feedback.diagSummaryShellEvents", "{count} 条外壳生命周期事件", {
                      count: diagnostics.recent_shell_events.length,
                    })}
                  </span>
                )}
              </div>

              <AnimatedCollapse open={showDiagJson}>
                <div className="hikoo-fb-diag-viewer">
                  <p className="hikoo-fb-diag-viewer-label">
                    {tr("sky.feedback.diagJsonLabel", "以下为将要发送 / 导出的完整脱敏诊断 JSON（只读，可划选复制）：")}
                  </p>
                  <pre className="hikoo-fb-json sp-selectable">{diagJsonText}</pre>
                </div>
              </AnimatedCollapse>
            </>
          ) : null}
        </ConfigSectionCard>

        {!isModal && (
          <>
            <ConfigSectionCard
              title={tr("sky.feedback.cardPrivacyTitle", "隐私与公开追踪")}
              subtitle={tr(
                "sky.feedback.cardPrivacySub",
                "敏感信息仅留官方后台；可按需将脱敏摘要同步至 hikoohq/hikoo 公开 Issue",
              )}
            >
              <div className="hikoo-fb-privacy-banner" role="note">
                <svg className="hikoo-fb-privacy-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path
                    d="M10 2.5L4 5v4.6c0 3.7 2.55 6.95 6 7.9 3.45-.95 6-4.2 6-7.9V5l-6-2.5Z"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M7.6 10.1l1.65 1.65 3.35-3.45"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <p className="hikoo-fb-privacy-text">
                  {tr(
                    "sky.feedback.privacyNotice",
                    "敏感诊断、联系方式与截图仅保留在官方后台用于排查，绝不对外公开。",
                  )}
                </p>
              </div>

              {publicOptInControl}
            </ConfigSectionCard>

            <footer className="hikoo-fb-footer">
              <span className="hikoo-fb-footer-hint">
                {isOnline && endpointStatus?.displayOrigin
                  ? tr("sky.feedback.footerOnlineHint", "线上通道：{origin}（走全局代理设置）", {
                      origin: endpointStatus.displayOrigin,
                    })
                  : tr("sky.feedback.footerOfflineHint", "当前未配置线上反馈服务端，可直接导出本地 .zip 反馈包离线提交。")}
              </span>
              {footerActionButtons}
            </footer>
          </>
        )}
      </div>
    </div>
  );

  const subModals = (
    <>
      <FeedbackMosaicModal
        attachment={mosaicTarget}
        onCancel={() => setMosaicTargetId(null)}
        onApply={(next) => {
          if (!mosaicTarget) return;
          setAttachments((prev) => {
            const updated = prev.map((item) =>
              item.id === mosaicTarget.id
                ? {
                    ...item,
                    dataUrl: next.dataUrl,
                    mimeType: next.mimeType,
                    width: next.width,
                    height: next.height,
                    byteSize: next.byteSize,
                    redacted: true,
                  }
                : item,
            );
            attachmentsRef.current = updated;
            if (!updated.some((item) => !item.redacted)) setUnredactedAppendNotice(false);
            return updated;
          });
          markDraftChanged();
          setMosaicTargetId(null);
        }}
      />

      <LightDialog
        open={Boolean(previewTarget)}
        onClose={() => setPreviewTargetId(null)}
        onExited={() => {
          lastPreviewRef.current = null;
        }}
        size="lg"
        title={displayPreview?.name ?? tr("sky.feedback.shotPreviewBtn", "预览")}
        className="hikoo-fb-dialog"
        footer={
          <div className="hikoo-fb-dialog-foot">
            {displayPreview && (
              <Button
                size="small"
                onClick={() => {
                  const id = displayPreview.id;
                  setPreviewTargetId(null);
                  setMosaicTargetId(id);
                }}
              >
                {tr("sky.feedback.shotMosaicBtn", "打码脱敏")}
              </Button>
            )}
            <Button size="small" variant="quiet" onClick={() => setPreviewTargetId(null)}>
              {tr("sky.feedback.previewClose", "关闭预览")}
            </Button>
          </div>
        }
      >
        {displayPreview && (
          <div className="hikoo-fb-preview-body">
            <img src={displayPreview.dataUrl} alt={displayPreview.name} className="hikoo-fb-preview-img" />
          </div>
        )}
      </LightDialog>
    </>
  );

  if (isModal) {
    return (
      <div className="hikoo-fb-modal-shell">
        {formContent}
        <footer className="hikoo-fb-footer hikoo-fb-footer--modal">
          {publicOptInControl}
          <div className="hikoo-fb-modal-foot-row">
            <div className="hikoo-fb-modal-foot-meta">
              <StatusBadge tone={isOnline ? "ok" : "idle"}>
                {isOnline
                  ? tr("sky.feedback.statusOnline", "在线通道就绪")
                  : tr("sky.feedback.statusOffline", "本地导出模式")}
              </StatusBadge>
            </div>
            {footerActionButtons}
          </div>
        </footer>
        {subModals}
      </div>
    );
  }

  return (
    <>
      {formContent}
      {subModals}
    </>
  );
}
