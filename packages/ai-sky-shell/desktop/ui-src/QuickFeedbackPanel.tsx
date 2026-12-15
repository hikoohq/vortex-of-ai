import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  FEEDBACK_CATEGORIES,
  type FeedbackAttachmentInput,
  type FeedbackCaptureSnapshot,
  type FeedbackCategory,
  type FeedbackEndpointStatus,
  type FeedbackOriginPageId,
  type FeedbackPrefillPayload,
  type FeedbackSubmitFailure,
  type FeedbackSubmitResult,
  type FeedbackSubmitSuccess,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Notice,
  formatVortexError,
  useUiBridge,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import type {
  QuickFeedbackHandoffDraft,
  QuickFeedbackOverlaySession,
} from "../../src/quick-feedback-contract.js";
import {
  compositeCaptureToAttachment,
  formatByteSize,
  type FeedbackAttachmentItem,
} from "./feedback-canvas.js";

const MIN_DESCRIPTION_CHARS = 10;
const MAX_DESCRIPTION_CHARS = 4000;
const MAX_DRAFT_CODE_POINTS = 20_000;

export type QuickFeedbackCaptureWarnCode = "" | "partial" | "empty";

function clampUnicodeCodePoints(value: string, maxCodePoints: number): string {
  if (value.length <= maxCodePoints) return value;
  const codePoints = Array.from(value);
  return codePoints.length > maxCodePoints ? codePoints.slice(0, maxCodePoints).join("") : value;
}

function translateQuickCaptureWarn(
  code: QuickFeedbackCaptureWarnCode,
  canSubmitOnline: boolean,
): string {
  if (code === "partial") {
    return tr(
      "sky.feedback.captureDegradedPartial",
      "部分页面视图截图超时（800ms 上限），已自动保留其余已捕获画面，操作未阻塞。",
    );
  }
  if (code === "empty") {
    return canSubmitOnline
      ? tr(
          "sky.quickFeedback.captureFailed",
          "未能自动截取当前页，可直接文字提交、点「截取当前页」重试，或展开完整页补充截图。",
        )
      : tr(
          "sky.quickFeedback.captureFailedOffline",
          "未能自动截取当前页，可点「截取当前页」重试，或展开完整页补充截图。",
        );
  }
  return "";
}

export interface QuickFeedbackLocalDraft {
  category: FeedbackCategory;
  originPageId: FeedbackOriginPageId;
  description: string;
  publishPublicIssue: boolean;
  screenshot: FeedbackAttachmentItem | null;
  screenshotRemoved: boolean;
  captureWarnCode: QuickFeedbackCaptureWarnCode;
  idempotencyKey: string;
  lastSessionSeq: number;
  draftVersion: number;
}

export interface QuickFeedbackPanelProps {
  mode: "overlay" | "fallback";
  visible: boolean;
  session: QuickFeedbackOverlaySession | null;
  capturing?: boolean;
  draftCacheRef?: { current: QuickFeedbackLocalDraft | null };
  cardRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRecapture?: (originPageId: FeedbackOriginPageId) => Promise<FeedbackPrefillPayload | null>;
  onExpandToFull?: (draft: QuickFeedbackHandoffDraft) => Promise<void> | void;
}

const QUICK_CATEGORY_LABELS: Record<FeedbackCategory, { key: string; fallback: string }> = {
  bug: { key: "sky.quickFeedback.catBug", fallback: "缺陷" },
  performance: { key: "sky.quickFeedback.catPerformance", fallback: "性能" },
  ux: { key: "sky.quickFeedback.catUx", fallback: "体验" },
  feature: { key: "sky.quickFeedback.catFeature", fallback: "建议" },
  other: { key: "sky.quickFeedback.catOther", fallback: "其他" },
};

function makeId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `qfb-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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

function isValidFeedbackAttachment(item: FeedbackAttachmentItem | null): item is FeedbackAttachmentItem {
  if (!item) return false;
  if (item.mimeType !== "image/png" && item.mimeType !== "image/jpeg" && item.mimeType !== "image/webp") {
    return false;
  }
  return item.dataUrl.startsWith(`data:${item.mimeType};base64,`);
}

function toAttachmentInputs(item: FeedbackAttachmentItem | null): FeedbackAttachmentInput[] {
  if (!isValidFeedbackAttachment(item)) return [];
  return [{ name: item.name, mimeType: item.mimeType, dataUrl: item.dataUrl }];
}

export function QuickFeedbackPanel({
  mode,
  visible,
  session,
  capturing = false,
  draftCacheRef,
  cardRef,
  onClose,
  onRecapture,
  onExpandToFull,
}: QuickFeedbackPanelProps) {
  const bridge = useUiBridge();
  useUiLocale();

  const titleId = useId();
  const descId = useId();
  const publicIssueId = useId();
  const descRef = useRef<HTMLTextAreaElement | null>(null);

  const cached = draftCacheRef?.current ?? null;
  const [category, setCategory] = useState<FeedbackCategory>(cached?.category ?? "bug");
  const [originPageId, setOriginPageId] = useState<FeedbackOriginPageId>(
    cached?.originPageId ?? session?.originPageId ?? "unknown",
  );
  const [description, setDescription] = useState(cached?.description ?? "");
  const [publishPublicIssue, setPublishPublicIssue] = useState(cached?.publishPublicIssue ?? false);
  const [screenshot, setScreenshot] = useState<FeedbackAttachmentItem | null>(cached?.screenshot ?? null);
  const [screenshotRemoved, setScreenshotRemoved] = useState(cached?.screenshotRemoved ?? false);
  const [captureWarnCode, setCaptureWarnCode] = useState<QuickFeedbackCaptureWarnCode>(
    cached?.captureWarnCode ?? "",
  );

  const [endpointStatus, setEndpointStatus] = useState<FeedbackEndpointStatus | null>(null);
  const [compositing, setCompositing] = useState(false);
  const [recapturing, setRecapturing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [expanding, setExpanding] = useState(false);

  const [formError, setFormError] = useState("");
  const [submitSuccess, setSubmitSuccess] = useState<FeedbackSubmitSuccess | null>(null);
  const [receiptInline, setReceiptInline] = useState(false);
  const [submittedPublicOptIn, setSubmittedPublicOptIn] = useState(false);
  const [submitFailure, setSubmitFailure] = useState<FeedbackSubmitFailure | null>(null);
  const [copiedTicket, setCopiedTicket] = useState(false);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const prevVisibleRef = useRef(false);
  const lastSessionSeqRef = useRef(cached?.lastSessionSeq ?? 0);
  const draftVersionRef = useRef(cached?.draftVersion ?? 0);
  const submittedDraftVersionRef = useRef<number | null>(null);
  const submittedSessionSeqRef = useRef<number | null>(null);
  const receiptInlineRef = useRef(receiptInline);
  receiptInlineRef.current = receiptInline;
  const submitSuccessRef = useRef<FeedbackSubmitSuccess | null>(submitSuccess);
  submitSuccessRef.current = submitSuccess;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const expandingRef = useRef(expanding);
  expandingRef.current = expanding;

  const categoryRef = useRef<FeedbackCategory>(category);
  categoryRef.current = category;
  const originPageRef = useRef<FeedbackOriginPageId>(originPageId);
  originPageRef.current = originPageId;
  const descriptionRef = useRef(description);
  descriptionRef.current = description;
  const publishPublicIssueRef = useRef(publishPublicIssue);
  publishPublicIssueRef.current = publishPublicIssue;
  const screenshotRef = useRef<FeedbackAttachmentItem | null>(screenshot);
  screenshotRef.current = screenshot;
  const screenshotRemovedRef = useRef(screenshotRemoved);
  screenshotRemovedRef.current = screenshotRemoved;
  const captureWarnCodeRef = useRef<QuickFeedbackCaptureWarnCode>(captureWarnCode);
  captureWarnCodeRef.current = captureWarnCode;
  const idempotencyKeyRef = useRef(cached?.idempotencyKey ?? makeId());
  const captureTaskSeqRef = useRef(0);
  const pendingCompositeRef = useRef<Promise<FeedbackAttachmentItem | null> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Persist local draft in optional host ref so DOM-fallback close/reopen keeps unsaved work.
  useEffect(() => {
    if (!draftCacheRef) return;
    if (submitSuccess && !receiptInline) {
      draftCacheRef.current = null;
      return;
    }
    draftCacheRef.current = {
      category,
      originPageId,
      description,
      publishPublicIssue,
      screenshot,
      screenshotRemoved,
      captureWarnCode,
      idempotencyKey: idempotencyKeyRef.current,
      lastSessionSeq: lastSessionSeqRef.current,
      draftVersion: draftVersionRef.current,
    };
  }, [
    draftCacheRef,
    submitSuccess,
    receiptInline,
    category,
    originPageId,
    description,
    publishPublicIssue,
    screenshot,
    screenshotRemoved,
    captureWarnCode,
  ]);

  const resetIdempotency = useCallback(() => {
    idempotencyKeyRef.current = makeId();
  }, []);

  const markDraftEdited = useCallback(() => {
    draftVersionRef.current += 1;
    resetIdempotency();
  }, [resetIdempotency]);

  const setEmptyCaptureWarn = useCallback(() => {
    captureWarnCodeRef.current = "empty";
    setCaptureWarnCode("empty");
  }, []);

  const clearDraftState = useCallback(() => {
    captureTaskSeqRef.current += 1;
    pendingCompositeRef.current = null;
    descriptionRef.current = "";
    publishPublicIssueRef.current = false;
    screenshotRef.current = null;
    screenshotRemovedRef.current = false;
    captureWarnCodeRef.current = "";
    setDescription("");
    setScreenshot(null);
    setScreenshotRemoved(false);
    setPublishPublicIssue(false);
    setCaptureWarnCode("");
    setFormError("");
    setSubmitFailure(null);
    setCompositing(false);
    resetIdempotency();
    if (draftCacheRef) draftCacheRef.current = null;
  }, [draftCacheRef, resetIdempotency]);

  const applyCapturedSnapshot = useCallback(
    (
      capture: FeedbackCaptureSnapshot,
      meta: { sessionSeq: number; originPageId: FeedbackOriginPageId; bumpDraftVersion?: boolean },
    ) => {
      const taskSeq = ++captureTaskSeqRef.current;
      const boundSessionSeq = meta.sessionSeq;
      const boundOriginPageId = meta.originPageId;
      setCompositing(true);
      setCaptureWarnCode("");
      captureWarnCodeRef.current = "";
      const work = compositeCaptureToAttachment(capture, makeId())
        .then((shot) => {
          if (
            !mountedRef.current ||
            captureTaskSeqRef.current !== taskSeq ||
            lastSessionSeqRef.current !== boundSessionSeq ||
            originPageRef.current !== boundOriginPageId
          ) {
            return null;
          }
          if (shot && isValidFeedbackAttachment(shot)) {
            screenshotRef.current = shot;
            screenshotRemovedRef.current = false;
            setScreenshot(shot);
            setScreenshotRemoved(false);
            const warnCode: QuickFeedbackCaptureWarnCode = capture.degraded ? "partial" : "";
            captureWarnCodeRef.current = warnCode;
            setCaptureWarnCode(warnCode);
            if (meta.bumpDraftVersion) {
              draftVersionRef.current += 1;
            }
            resetIdempotency();
            return shot;
          }
          if (capture.degraded) {
            setEmptyCaptureWarn();
          }
          return null;
        })
        .catch(() => null)
        .finally(() => {
          if (mountedRef.current && captureTaskSeqRef.current === taskSeq) {
            setCompositing(false);
          }
          if (pendingCompositeRef.current === work) {
            pendingCompositeRef.current = null;
          }
        });
      pendingCompositeRef.current = work;
      return work;
    },
    [resetIdempotency, setEmptyCaptureWarn],
  );

  // Sync incoming capture session (monotonically deduplicated by session.seq).
  useEffect(() => {
    if (!session || session.seq <= lastSessionSeqRef.current) return;
    const hadPriorSession = lastSessionSeqRef.current > 0;
    lastSessionSeqRef.current = session.seq;

    const prevOrigin = originPageRef.current;
    const nextOrigin = session.originPageId;
    const originChanged = (hadPriorSession || prevOrigin !== "unknown") && nextOrigin !== prevOrigin;
    setOriginPageId(nextOrigin);
    originPageRef.current = nextOrigin;

    // Reset any completed receipt so reopening starts cleanly ready to write.
    const wasFullReceipt = submitSuccessRef.current !== null && !receiptInlineRef.current;
    setSubmitSuccess(null);
    submitSuccessRef.current = null;
    setReceiptInline(false);
    setSubmittedPublicOptIn(false);
    setSubmitFailure(null);
    setFormError("");
    setCopiedTicket(false);

    if (originChanged) {
      // Cross-page arrival: synchronously purge prior screenshot/removed/warn state,
      // cancel any in-flight decode, and reset idempotencyKey before deciding on the new capture.
      captureTaskSeqRef.current += 1;
      pendingCompositeRef.current = null;
      screenshotRef.current = null;
      screenshotRemovedRef.current = false;
      captureWarnCodeRef.current = "";
      setScreenshot(null);
      setScreenshotRemoved(false);
      setCaptureWarnCode("");
      setCompositing(false);
      resetIdempotency();

      if (session.capture) {
        void applyCapturedSnapshot(session.capture, {
          sessionSeq: session.seq,
          originPageId: nextOrigin,
          bumpDraftVersion: false,
        });
      }
      return;
    }

    // Same-page reopen: preserve explicit screenshot removal and keep the existing idempotencyKey.
    if (!wasFullReceipt && screenshotRemovedRef.current) {
      return;
    }

    if (session.capture) {
      void applyCapturedSnapshot(session.capture, {
        sessionSeq: session.seq,
        originPageId: nextOrigin,
        bumpDraftVersion: false,
      });
    }
  }, [session, applyCapturedSnapshot, resetIdempotency]);

  // Fetch online/offline endpoint status whenever popover opens.
  useEffect(() => {
    if (!visible) return;
    if (!bridge) {
      setEndpointStatus(null);
      return;
    }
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
  }, [visible, bridge]);

  // Focus textarea when opening into form state.
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!visible || wasVisible || (submitSuccess && !receiptInline)) return;
    const raf = requestAnimationFrame(() => {
      descRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, submitSuccess, receiptInline]);

  // Escape closes the popover cleanly.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, onClose]);

  const descriptionChars = useMemo(() => [...description.trim()].length, [description]);
  const hasBridge = Boolean(bridge);
  const statusLoaded = hasBridge && endpointStatus !== null;
  const isOnline = Boolean(bridge && endpointStatus?.configured);
  const isOfflineEndpoint = statusLoaded && !isOnline;
  const isPublicDisabled = !isOnline;
  const isBusyCapture = capturing || recapturing || compositing;
  const captureWarnText = translateQuickCaptureWarn(captureWarnCode, isOnline);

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

  const waitForPendingComposite = useCallback(async () => {
    if (pendingCompositeRef.current) {
      await pendingCompositeRef.current.catch(() => null);
    }
  }, []);

  const handleRecaptureClick = useCallback(async () => {
    if (recapturing || submittingRef.current || expandingRef.current) return;
    if (!onRecapture && !bridge) return;
    const boundSessionSeq = lastSessionSeqRef.current;
    const targetOrigin = originPageRef.current;
    setRecapturing(true);
    setFormError("");
    let captured = false;
    try {
      const result = onRecapture
        ? await onRecapture(targetOrigin)
        : await bridge!.invoke<FeedbackPrefillPayload | null>("shell.feedback.capture", {
            originPageId: targetOrigin,
          });
      if (
        !mountedRef.current ||
        lastSessionSeqRef.current !== boundSessionSeq ||
        originPageRef.current !== targetOrigin
      ) {
        return;
      }
      if (result?.capture) {
        captured = true;
        const nextOrigin = result.originPageId ?? targetOrigin;
        if (result.originPageId && result.originPageId !== targetOrigin) {
          setOriginPageId(result.originPageId);
          originPageRef.current = result.originPageId;
        }
        await applyCapturedSnapshot(result.capture, {
          sessionSeq: boundSessionSeq,
          originPageId: nextOrigin,
          bumpDraftVersion: true,
        });
      }
    } catch {
      // Handled below via unified capture-failed warning.
    } finally {
      if (
        !captured &&
        mountedRef.current &&
        lastSessionSeqRef.current === boundSessionSeq &&
        originPageRef.current === targetOrigin
      ) {
        setEmptyCaptureWarn();
      }
      if (mountedRef.current) setRecapturing(false);
    }
  }, [recapturing, onRecapture, bridge, applyCapturedSnapshot, setEmptyCaptureWarn]);

  const handleRemoveScreenshot = useCallback(() => {
    captureTaskSeqRef.current += 1;
    pendingCompositeRef.current = null;
    screenshotRef.current = null;
    screenshotRemovedRef.current = true;
    captureWarnCodeRef.current = "";
    setScreenshot(null);
    setScreenshotRemoved(true);
    setCaptureWarnCode("");
    setCompositing(false);
    markDraftEdited();
  }, [markDraftEdited]);

  const validateForSubmit = useCallback((): boolean => {
    if (descriptionChars < MIN_DESCRIPTION_CHARS) {
      const remaining = MIN_DESCRIPTION_CHARS - descriptionChars;
      setFormError(
        tr("sky.feedback.descTooShort", "请至少填写 10 个字符的说明（当前 {count} 字，还差 {remaining} 字）。", {
          count: descriptionChars,
          remaining,
        }),
      );
      descRef.current?.focus({ preventScroll: true });
      return false;
    }
    if (descriptionChars > MAX_DESCRIPTION_CHARS) {
      setFormError(tr("sky.feedback.descTooLong", "说明不能超过 4000 个字符。"));
      descRef.current?.focus({ preventScroll: true });
      return false;
    }
    setFormError("");
    return true;
  }, [descriptionChars]);

  const handleSubmit = useCallback(async () => {
    if (!bridge || submittingRef.current || expandingRef.current || !isOnline) return;
    if (!validateForSubmit()) return;
    const frozen = {
      sessionSeq: lastSessionSeqRef.current,
      draftVersion: draftVersionRef.current,
      originPageId: originPageRef.current,
      category: categoryRef.current,
      description: descriptionRef.current.trim(),
      publishPublicIssue: isOnline && publishPublicIssueRef.current,
      idempotencyKey: idempotencyKeyRef.current,
    };

    submittingRef.current = true;
    setSubmitting(true);
    setSubmitFailure(null);
    setSubmitSuccess(null);
    submitSuccessRef.current = null;
    setReceiptInline(false);
    setSubmittedPublicOptIn(false);
    try {
      await waitForPendingComposite();
      if (
        !mountedRef.current ||
        !visibleRef.current ||
        lastSessionSeqRef.current !== frozen.sessionSeq ||
        draftVersionRef.current !== frozen.draftVersion ||
        originPageRef.current !== frozen.originPageId
      ) {
        return;
      }
      const attachments = toAttachmentInputs(screenshotRef.current);
      const idempotencyKey = idempotencyKeyRef.current || frozen.idempotencyKey;
      const result = await bridge.invoke<FeedbackSubmitResult>("shell.feedback.submit", {
        category: frozen.category,
        description: frozen.description,
        originPageId: frozen.originPageId,
        attachments,
        includeDiagnostics: false,
        idempotencyKey,
        publishPublicIssue: frozen.publishPublicIssue,
      });
      if (!mountedRef.current) return;
      const draftUnchanged =
        draftVersionRef.current === frozen.draftVersion &&
        lastSessionSeqRef.current === frozen.sessionSeq;
      if (result?.ok) {
        submittedDraftVersionRef.current = frozen.draftVersion;
        submittedSessionSeqRef.current = frozen.sessionSeq;
        setSubmitSuccess(result);
        submitSuccessRef.current = result;
        setSubmittedPublicOptIn(frozen.publishPublicIssue);
        setCopiedTicket(false);
        if (draftUnchanged) {
          setReceiptInline(false);
          clearDraftState();
        } else {
          // A newer draft B was edited/switched while A was in flight: show A's receipt without clearing B.
          setReceiptInline(true);
        }
      } else if (result && draftUnchanged) {
        setSubmitFailure(result);
      }
    } catch (error) {
      if (
        mountedRef.current &&
        draftVersionRef.current === frozen.draftVersion &&
        lastSessionSeqRef.current === frozen.sessionSeq
      ) {
        setSubmitFailure({
          ok: false,
          code: "NETWORK_ERROR",
          message: formatVortexError(error),
          suggestOfflineExport: true,
        });
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }, [bridge, isOnline, validateForSubmit, waitForPendingComposite, clearDraftState]);

  const handleExpandToFull = useCallback(async () => {
    if (expandingRef.current || submittingRef.current) return;
    if (!onExpandToFull && !bridge) return;
    const frozen = {
      sessionSeq: lastSessionSeqRef.current,
      draftVersion: draftVersionRef.current,
      originPageId: originPageRef.current,
      category: categoryRef.current,
      description: descriptionRef.current,
      publishPublicIssue: Boolean(isOnline && publishPublicIssueRef.current),
      idempotencyKey: idempotencyKeyRef.current,
    };

    expandingRef.current = true;
    setExpanding(true);
    try {
      await waitForPendingComposite();
      if (
        !mountedRef.current ||
        !visibleRef.current ||
        lastSessionSeqRef.current !== frozen.sessionSeq ||
        draftVersionRef.current !== frozen.draftVersion ||
        originPageRef.current !== frozen.originPageId
      ) {
        return;
      }
      const warnText = translateQuickCaptureWarn(captureWarnCodeRef.current, isOnline);
      const draft: QuickFeedbackHandoffDraft = {
        category: frozen.category,
        originPageId: frozen.originPageId,
        lastOriginPageId: frozen.originPageId,
        description: frozen.description,
        publishPublicIssue: frozen.publishPublicIssue,
        attachments: toAttachmentInputs(screenshotRef.current),
        screenshotRemoved: screenshotRemovedRef.current,
        ...(warnText ? { captureWarn: warnText } : {}),
      };
      if (onExpandToFull) {
        await onExpandToFull(draft);
      } else if (bridge) {
        await bridge.invoke<boolean>("shell.feedback.expandToFull", { draft });
      }
      if (
        !mountedRef.current ||
        draftVersionRef.current !== frozen.draftVersion ||
        lastSessionSeqRef.current !== frozen.sessionSeq
      ) {
        return;
      }
      clearDraftState();
      setSubmitSuccess(null);
      submitSuccessRef.current = null;
      setReceiptInline(false);
      setSubmittedPublicOptIn(false);
    } catch (error) {
      if (mountedRef.current) {
        setFormError(formatVortexError(error));
      }
    } finally {
      expandingRef.current = false;
      if (mountedRef.current) setExpanding(false);
    }
  }, [isOnline, onExpandToFull, bridge, waitForPendingComposite, clearDraftState]);

  const handleTextareaKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent?.isComposing) {
        event.preventDefault();
        if (isOnline) {
          void handleSubmit();
        } else if (isOfflineEndpoint) {
          void handleExpandToFull();
        }
      }
    },
    [isOnline, isOfflineEndpoint, handleSubmit, handleExpandToFull],
  );

  const handleCopyTicket = useCallback(() => {
    if (!submitSuccess?.ticket_no) return;
    void navigator.clipboard
      ?.writeText(submitSuccess.ticket_no)
      .then(() => {
        if (mountedRef.current) setCopiedTicket(true);
      })
      .catch(() => undefined);
  }, [submitSuccess?.ticket_no]);

  const handleOpenPublicIssue = useCallback(() => {
    if (!bridge?.openExternal || !publicIssueHref) return;
    void bridge.openExternal(publicIssueHref).catch(() => undefined);
  }, [bridge, publicIssueHref]);

  const handleStartAnother = useCallback(() => {
    const hasNewDraft =
      (submittedDraftVersionRef.current !== null &&
        draftVersionRef.current !== submittedDraftVersionRef.current) ||
      (submittedSessionSeqRef.current !== null &&
        lastSessionSeqRef.current !== submittedSessionSeqRef.current);
    setSubmitSuccess(null);
    submitSuccessRef.current = null;
    setReceiptInline(false);
    setSubmittedPublicOptIn(false);
    setSubmitFailure(null);
    setCopiedTicket(false);
    if (!hasNewDraft) {
      clearDraftState();
    }
    requestAnimationFrame(() => {
      descRef.current?.focus({ preventScroll: true });
    });
  }, [clearDraftState]);

  const failureText = submitFailure
    ? submitFailure.code === "RATE_LIMITED" && submitFailure.retryAfterSeconds
      ? tr("sky.feedback.rateLimitedHint", "提交过于频繁，请约 {seconds} 秒后重试，或导出本地反馈包。", {
          seconds: submitFailure.retryAfterSeconds,
        })
      : submitFailure.message
    : "";

  const shotCapturedLabel = tr("sky.quickFeedback.shotCaptured", "已附当前页截图");
  const showFullReceipt = Boolean(submitSuccess && !receiptInline);

  const receiptNotice = submitSuccess ? (
    <div className="sky-qf-receipt" role="status" data-state="receipt">
      <Notice tone="ok" title={tr("sky.quickFeedback.receiptTitle", "反馈已提交")}>
        <div className="sky-qf-receipt-stack">
          <p className="sky-qf-receipt-line">
            {tr("sky.quickFeedback.receiptDesc", "感谢反馈！工单编号（已附 {count} 张截图）：", {
              count: submitSuccess.attachments_count,
            })}
          </p>
          <div className="sky-qf-ticket-row">
            <code className="sky-qf-ticket sp-selectable">{submitSuccess.ticket_no}</code>
            <Button
              size="small"
              data-action="quick-feedback-copy-ticket"
              onClick={handleCopyTicket}
            >
              {copiedTicket
                ? tr("sky.feedback.copiedTicketBtn", "已复制")
                : tr("sky.feedback.copyTicketBtn", "复制编号")}
            </Button>
          </div>

          {publicIssueHref ? (
            <div className="sky-qf-issue-box">
              <p className="sky-qf-issue-note">
                {tr(
                  "sky.feedback.publicIssueCreatedNote",
                  "已同步至 hikoohq/hikoo 公开 Issue（仅含脱敏摘要，不含截图与联系方式）。",
                )}{" "}
                <code className="sky-qf-ticket sp-selectable">{publicIssueRef ?? publicIssueHref}</code>
              </p>
              <Button
                size="small"
                variant="primary"
                data-action="quick-feedback-open-issue"
                disabled={!bridge?.openExternal}
                onClick={handleOpenPublicIssue}
              >
                {publicIssueNumber
                  ? tr("sky.feedback.openPublicIssueNumBtn", "查看公开 Issue #{number} ↗", {
                      number: publicIssueNumber,
                    })
                  : tr("sky.feedback.openPublicIssueBtn", "查看公开 Issue ↗")}
              </Button>
            </div>
          ) : publicIssueDegradedKind === "skipped" ? (
            <p className="sky-qf-issue-warn">
              {tr(
                "sky.feedback.publicIssueSkippedNote",
                "内部工单已保存；当前服务端未启用公开 Issue 同步，已仅保留私有工单。",
              )}
            </p>
          ) : publicIssueDegradedKind === "failed" ? (
            <p className="sky-qf-issue-warn">
              {tr(
                "sky.feedback.publicIssueFailedNote",
                "内部工单已保存；同步至 hikoohq/hikoo 公开 Issue 暂时失败，我们仍会根据内部工单号跟进。",
              )}
            </p>
          ) : null}
        </div>
      </Notice>

      <div className="sky-qf-receipt-actions">
        <Button
          size="small"
          variant="quiet"
          data-action="quick-feedback-another"
          onClick={handleStartAnother}
        >
          {tr("sky.quickFeedback.anotherBtn", "再提一条")}
        </Button>
        <Button
          size="small"
          variant="primary"
          data-action="quick-feedback-close-done"
          onClick={onClose}
        >
          {tr("sky.quickFeedback.closeContinueBtn", "关闭继续工作")}
        </Button>
      </div>
    </div>
  ) : null;

  return (
    <section
      ref={cardRef}
      className="sky-qf-card"
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      data-mode={mode}
    >
      <header className="sky-qf-head">
        <div className="sky-qf-head-copy">
          <div className="sky-qf-title-row">
            <span className="sky-qf-seal-dot" aria-hidden="true" />
            <h2 id={titleId} className="sky-qf-title">
              {tr("sky.quickFeedback.title", "快速反馈")}
            </h2>
          </div>
          <p className="sky-qf-welcome">
            {tr("sky.quickFeedback.welcome", "遇到问题或有想法？直接在这里说，不用离开当前页")}
          </p>
        </div>
        <button
          type="button"
          className="sky-qf-close-btn"
          data-action="quick-feedback-close"
          aria-label={tr("sky.quickFeedback.closeAria", "关闭快速反馈浮窗")}
          onClick={onClose}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>

      <div className="sky-qf-body">
        {showFullReceipt ? (
          receiptNotice
        ) : (
          <div className="sky-qf-form">
            {receiptInline && receiptNotice}

            {submitFailure && (
              <Notice
                tone="error"
                title={tr("sky.feedback.submitFailedTitle", "在线提交未成功")}
                text={failureText}
                actions={
                  <div className="sky-qf-fail-actions">
                    <Button
                      size="small"
                      disabled={submitting || expanding || !isOnline}
                      onClick={() => void handleSubmit()}
                    >
                      {tr("sky.quickFeedback.retryBtn", "重试")}
                    </Button>
                    {submitFailure.suggestOfflineExport && (
                      <Button
                        size="small"
                        variant="primary"
                        busy={expanding}
                        disabled={submitting || (!onExpandToFull && !bridge)}
                        onClick={() => void handleExpandToFull()}
                      >
                        {tr("sky.quickFeedback.expandExportBtn", "带草稿转完整页导 .zip →")}
                      </Button>
                    )}
                  </div>
                }
              />
            )}

            {!hasBridge ? (
              <Notice
                tone="warn"
                text={tr(
                  "sky.quickFeedback.serviceUnavailable",
                  "当前未连接 Hikoo 后台服务，暂不可在线提交。",
                )}
              />
            ) : isOfflineEndpoint ? (
              <Notice
                tone="warn"
                text={tr(
                  "sky.quickFeedback.offlineNote",
                  "当前未配置线上反馈服务端，可带当前草稿展开完整页导出离线包 (.zip)。",
                )}
              />
            ) : null}

            <div
              className="sky-qf-cats"
              role="radiogroup"
              aria-label={tr("sky.feedback.catLabel", "问题分类")}
            >
              {FEEDBACK_CATEGORIES.map((item) => {
                const meta = QUICK_CATEGORY_LABELS[item];
                const selected = category === item;
                return (
                  <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-category={item}
                    className={`sky-qf-cat-pill${selected ? " is-active" : ""}`}
                    onClick={() => {
                      categoryRef.current = item;
                      setCategory(item);
                      markDraftEdited();
                    }}
                  >
                    {tr(meta.key, meta.fallback)}
                  </button>
                );
              })}
            </div>

            <div className="sky-qf-field">
              <label className="sr-only" htmlFor={descId}>
                {tr("sky.quickFeedback.descLabel", "问题描述")}
              </label>
              <textarea
                ref={descRef}
                id={descId}
                className={`sp-input sky-qf-textarea${formError ? " is-error" : ""}`}
                data-field="quick-feedback-description"
                rows={4}
                value={description}
                aria-invalid={Boolean(formError) || undefined}
                placeholder={tr(
                  "sky.quickFeedback.descPlaceholder",
                  "简单描述遇到的问题、卡顿或建议（至少 10 字，⌘/Ctrl + Enter 提交）…",
                )}
                onKeyDown={handleTextareaKeyDown}
                onChange={(event) => {
                  const next = clampUnicodeCodePoints(event.target.value, MAX_DRAFT_CODE_POINTS);
                  descriptionRef.current = next;
                  setDescription(next);
                  if (formError) setFormError("");
                  if (submitFailure) setSubmitFailure(null);
                  markDraftEdited();
                }}
              />
              <div className="sky-qf-desc-meta">
                {formError ? (
                  <span className="sky-qf-error" role="alert">
                    {formError}
                  </span>
                ) : (
                  <span className="sky-qf-shortcut-hint">
                    {tr("sky.quickFeedback.shortcutHint", "⌘/Ctrl + Enter 提交")}
                  </span>
                )}
                <span
                  className={`sky-qf-counter${descriptionChars > MAX_DESCRIPTION_CHARS ? " is-error" : ""}`}
                >
                  {descriptionChars < MIN_DESCRIPTION_CHARS
                    ? tr("sky.feedback.descCounterShort", "已填 {count} 字（至少需 10 字，还差 {remaining} 字）", {
                        count: descriptionChars,
                        remaining: MIN_DESCRIPTION_CHARS - descriptionChars,
                      })
                    : tr("sky.feedback.descCounter", "{count} / 4000 字", { count: descriptionChars })}
                </span>
              </div>
            </div>

            <div className="sky-qf-shot-box" data-section="quick-feedback-screenshot">
              {isBusyCapture ? (
                <div className="sky-qf-shot-row">
                  <span className="sky-qf-shot-status">
                    {tr("sky.quickFeedback.shotCapturing", "正在截取当前页…")}
                  </span>
                </div>
              ) : screenshot ? (
                <div className="sky-qf-shot-row">
                  <div className="sky-qf-shot-thumb-wrap">
                    <img
                      src={screenshot.dataUrl}
                      alt={tr("sky.quickFeedback.shotTitle", "当前页截图")}
                      className="sky-qf-shot-thumb"
                    />
                  </div>
                  <div className="sky-qf-shot-info">
                    <span className="sky-qf-shot-label" title={shotCapturedLabel}>
                      {shotCapturedLabel}
                    </span>
                    <span className="sky-qf-shot-size">
                      {screenshot.width && screenshot.height ? `${screenshot.width}×${screenshot.height} · ` : ""}
                      {formatByteSize(screenshot.byteSize)}
                    </span>
                  </div>
                  <div className="sky-qf-shot-actions">
                    <Button
                      size="small"
                      variant="quiet"
                      data-action="quick-feedback-recapture"
                      disabled={submitting || expanding || (!onRecapture && !bridge)}
                      onClick={() => void handleRecaptureClick()}
                    >
                      {tr("sky.quickFeedback.shotRecaptureBtn", "重截")}
                    </Button>
                    <Button
                      size="small"
                      variant="quiet"
                      data-action="quick-feedback-remove-shot"
                      disabled={submitting || expanding}
                      onClick={handleRemoveScreenshot}
                    >
                      {tr("sky.quickFeedback.shotRemoveBtn", "移除")}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="sky-qf-shot-row">
                  <span className="sky-qf-shot-empty">
                    {isOnline
                      ? tr("sky.quickFeedback.shotNone", "未附带截图（可直接文字提交）")
                      : tr("sky.quickFeedback.shotNoneOffline", "未附带截图")}
                  </span>
                  <Button
                    size="small"
                    variant="quiet"
                    data-action="quick-feedback-recapture"
                    disabled={submitting || expanding || (!onRecapture && !bridge)}
                    onClick={() => void handleRecaptureClick()}
                  >
                    {tr("sky.quickFeedback.shotCaptureBtn", "截取当前页")}
                  </Button>
                </div>
              )}

              {captureWarnText && (
                <p className="sky-qf-shot-warn" role="status">
                  {captureWarnText}
                </p>
              )}

              <p className="sky-qf-shot-privacy">
                {tr("sky.quickFeedback.shotPrivacyNote", "原图随私有工单上传；如需打码请展开完整页")}
              </p>
            </div>

            <div className="sky-qf-public">
              <label
                className={`sky-qf-public-toggle${isPublicDisabled ? " is-disabled" : ""}`}
                htmlFor={publicIssueId}
              >
                <input
                  id={publicIssueId}
                  type="checkbox"
                  data-field="quick-feedback-public-issue"
                  checked={isOnline && publishPublicIssue}
                  disabled={isPublicDisabled}
                  onChange={(event) => {
                    publishPublicIssueRef.current = event.target.checked;
                    setPublishPublicIssue(event.target.checked);
                    markDraftEdited();
                  }}
                />
                <span>
                  {tr("sky.quickFeedback.publicToggle", "同步脱敏摘要到公开 GitHub Issue")}
                </span>
              </label>
              {isPublicDisabled && (
                <p className="sky-qf-public-offline">
                  {tr("sky.quickFeedback.publicOfflineHint", "仅在在线模式下可同步公开 Issue。")}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {!showFullReceipt && (
        <footer className="sky-qf-foot">
          {isOfflineEndpoint ? (
            <Button
              variant="primary"
              className="sky-qf-primary-btn"
              data-action="quick-feedback-expand-offline"
              busy={expanding}
              disabled={submitting || (!onExpandToFull && !bridge)}
              onClick={() => void handleExpandToFull()}
            >
              {expanding
                ? tr("sky.quickFeedback.expandingLink", "正在展开完整反馈页…")
                : tr("sky.quickFeedback.offlineExpandCta", "去完整页导出离线包 (.zip) →")}
            </Button>
          ) : (
            <Button
              variant="primary"
              className="sky-qf-primary-btn"
              data-action="quick-feedback-submit"
              busy={submitting}
              disabled={!hasBridge || !isOnline || expanding}
              onClick={() => void handleSubmit()}
            >
              {submitting
                ? tr("sky.quickFeedback.submittingBtn", "提交中…")
                : tr("sky.quickFeedback.submitBtn", "提交反馈")}
            </Button>
          )}
          <button
            type="button"
            className="sky-qf-expand-link"
            data-action="quick-feedback-expand"
            disabled={submitting || expanding || (!onExpandToFull && !bridge)}
            onClick={() => void handleExpandToFull()}
          >
            {expanding
              ? tr("sky.quickFeedback.expandingLink", "正在展开完整反馈页…")
              : tr("sky.quickFeedback.expandLink", "展开详细反馈（打码 / 诊断 / 离线导出）→")}
          </button>
        </footer>
      )}
    </section>
  );
}
