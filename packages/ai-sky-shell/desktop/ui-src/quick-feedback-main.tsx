import "./i18n.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  FeedbackCaptureSnapshot,
  FeedbackOriginPageId,
  FeedbackPrefillPayload,
  UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  createShellUiBridge,
  LightDialog,
  PaperToastProvider,
  SurfaceScopeProvider,
  UiBridgeProvider,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  QUICK_FEEDBACK_OPEN_EVENT,
  type QuickFeedbackOverlaySession,
  type QuickFeedbackOverlayState,
} from "../../src/quick-feedback-contract.js";
import {
  FeedbackView,
  type FeedbackDraftState,
  type FeedbackPrefillInput,
} from "./FeedbackView.js";

function fallbackDegradedCapture(originPageId: FeedbackOriginPageId): FeedbackCaptureSnapshot {
  return {
    capturedAt: new Date().toISOString(),
    originPageId,
    viewport: {
      width: typeof window !== "undefined" ? Math.max(1, window.innerWidth) : 1280,
      height: typeof window !== "undefined" ? Math.max(1, window.innerHeight) : 800,
    },
    shell: null,
    embedded: null,
    degraded: true,
  };
}

export function createOverlayUiBridge(): UiBridge | null {
  const base = createShellUiBridge();
  if (!base) return null;
  // Strip setViewKeepAlive so UiBridgeProvider does not report modal keep-alive back to embedded-view tracking.
  return Object.freeze({ ...base, setViewKeepAlive: undefined });
}

export function QuickFeedbackOverlayApp() {
  const bridge = useUiBridge();
  useUiLocale();
  const { preferences } = useUiPreferences();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lastOriginPageId, setLastOriginPageId] = useState<FeedbackOriginPageId>("written-chat");
  const [prefill, setPrefill] = useState<{
    seq: number;
    payload: FeedbackPrefillInput;
    mode: "append" | "cross-page";
  } | null>(null);

  const draftRef = useRef<FeedbackDraftState | null>(null);
  const lastOriginPageRef = useRef<FeedbackOriginPageId>(lastOriginPageId);
  lastOriginPageRef.current = lastOriginPageId;
  const lastAppliedSessionSeqRef = useRef(0);
  const localPrefillSeqRef = useRef(0);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  const applySession = useCallback((next: QuickFeedbackOverlaySession | null | undefined) => {
    if (!next || typeof next.seq !== "number" || next.seq <= lastAppliedSessionSeqRef.current) return;
    lastAppliedSessionSeqRef.current = next.seq;
    const originPageId = next.originPageId || "written-chat";
    setLastOriginPageId(originPageId);
    setPrefill({
      seq: ++localPrefillSeqRef.current,
      payload: {
        originPageId,
        capture: next.capture ?? fallbackDegradedCapture(originPageId),
      },
      mode: "cross-page",
    });
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<QuickFeedbackOverlayState>("shell.overlay.quickFeedbackState", {})
      .then((res) => {
        if (!alive || !res) return;
        if (res.session) applySession(res.session);
        if (typeof res.open === "boolean") setVisible(res.open);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, applySession]);

  useUiEvent<QuickFeedbackOverlaySession>(QUICK_FEEDBACK_OPEN_EVENT, (payload) => {
    applySession(payload);
    setVisible(true);
  });

  useUiEvent<{ quickFeedbackOpen?: boolean }>("shell.overlay.state", (payload) => {
    if (typeof payload?.quickFeedbackOpen === "boolean") {
      setVisible(payload.quickFeedbackOpen);
    }
  });

  const handleConsumePrefill = useCallback((seq: number) => {
    setPrefill((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleRecaptureCurrentPage = useCallback(async () => {
    if (!bridge) return;
    const originPageId = draftRef.current?.originPageId ?? lastOriginPageRef.current;
    try {
      const payload = await bridge.invoke<FeedbackPrefillPayload | null>("shell.feedback.capture", {
        originPageId,
      });
      if (!payload) return;
      const resolvedOrigin = payload.originPageId || originPageId;
      setPrefill({
        seq: ++localPrefillSeqRef.current,
        payload: {
          originPageId: resolvedOrigin,
          capture: payload.capture ?? fallbackDegradedCapture(resolvedOrigin),
        },
        mode: "append",
      });
    } catch {
      // Keep current draft intact if recapture transiently fails.
    }
  }, [bridge]);

  const handleClose = useCallback(() => {
    setVisible(false);
    if (!bridge) return;
    void bridge.invoke("shell.overlay.setQuickFeedback", { open: false }).catch(() => undefined);
  }, [bridge]);

  return (
    <SurfaceScopeProvider active={visible}>
      <LightDialog
        open
        onClose={handleClose}
        busy={busy}
        size="lg"
        title={tr("sky.feedback.title", "问题反馈")}
        className="hikoo-qf-dialog"
      >
        <FeedbackView
          variant="modal"
          active={visible}
          lastOriginPageId={lastOriginPageId}
          draftRef={draftRef}
          prefill={prefill}
          onConsumePrefill={handleConsumePrefill}
          onRecapturePreviousPage={handleRecaptureCurrentPage}
          onClose={handleClose}
          onBusyChange={setBusy}
        />
      </LightDialog>
    </SurfaceScopeProvider>
  );
}

const rootEl =
  typeof document !== "undefined" && typeof document.getElementById === "function"
    ? document.getElementById("hikoo-quick-feedback-root")
    : null;
if (rootEl) {
  createRoot(rootEl).render(
    <UiBridgeProvider bridge={createOverlayUiBridge()}>
      <PaperToastProvider>
        <QuickFeedbackOverlayApp />
      </PaperToastProvider>
    </UiBridgeProvider>,
  );
}
