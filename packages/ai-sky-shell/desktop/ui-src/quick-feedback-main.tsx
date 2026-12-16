import "./i18n.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { VORTEX_BRIDGE_GLOBAL, type ShellHostBridge } from "@hikoo-core/ai-law-contracts";
import {
  createShellUiBridge,
  PaperToastProvider,
  UiBridgeProvider,
  useUiBridge,
  useUiEvent,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  QUICK_FEEDBACK_OPEN_EVENT,
  type QuickFeedbackOverlaySession,
} from "../../src/quick-feedback-contract.js";
import { QuickFeedbackPanel } from "./QuickFeedbackPanel.js";

function measureNaturalCardHeight(card: HTMLElement): number {
  const head = card.querySelector<HTMLElement>(".sky-qf-head");
  const body = card.querySelector<HTMLElement>(".sky-qf-body");
  const foot = card.querySelector<HTMLElement>(".sky-qf-foot");
  if (body) {
    const headH = head ? head.getBoundingClientRect().height : 0;
    const footH = foot ? foot.getBoundingClientRect().height : 0;
    const bodyH = Math.max(body.scrollHeight, body.getBoundingClientRect().height);
    const chromeBorder = Math.max(0, card.offsetHeight - card.clientHeight);
    return Math.ceil(headH + bodyH + footH + chromeBorder);
  }
  return Math.ceil(Math.max(card.scrollHeight, card.getBoundingClientRect().height));
}

function QuickFeedbackOverlayApp() {
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const [visible, setVisible] = useState(false);
  const [session, setSession] = useState<QuickFeedbackOverlaySession | null>(null);
  const lastAppliedSeqRef = useRef(0);
  const lastReportedHeightRef = useRef(0);
  const cardRef = useRef<HTMLElement | null>(null);

  const applySession = useCallback((next: QuickFeedbackOverlaySession | null | undefined) => {
    if (!next || typeof next.seq !== "number" || next.seq <= lastAppliedSeqRef.current) return;
    lastAppliedSeqRef.current = next.seq;
    setSession(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  // Pull initial state & session on mount (zero dependency on preload pendingEvents).
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{
        available?: boolean;
        open?: boolean;
        session?: QuickFeedbackOverlaySession | null;
      }>("shell.overlay.quickFeedbackState", {})
      .then((res) => {
        if (!alive || !res) return;
        if (typeof res.open === "boolean") setVisible(res.open);
        if (res.session) applySession(res.session);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, applySession]);

  // Push updates for new capture sessions and visibility state.
  useUiEvent<QuickFeedbackOverlaySession>(QUICK_FEEDBACK_OPEN_EVENT, (payload) => {
    applySession(payload);
    setVisible(true);
  });

  useUiEvent<{ quickFeedbackOpen?: boolean }>("shell.overlay.state", (payload) => {
    if (typeof payload?.quickFeedbackOpen === "boolean") {
      setVisible(payload.quickFeedbackOpen);
    }
  });

  // Sync natural card height to main process so transparent overlay never leaves dead click zones.
  useEffect(() => {
    if (!bridge || !visible) {
      lastReportedHeightRef.current = 0;
      return;
    }
    const card = cardRef.current;
    if (!card) return;
    let rafId = 0;

    const reportHeight = () => {
      rafId = 0;
      const el = cardRef.current;
      if (!el) return;
      const height = measureNaturalCardHeight(el);
      if (height > 0 && Math.abs(height - lastReportedHeightRef.current) >= 2) {
        lastReportedHeightRef.current = height;
        void bridge.invoke("shell.overlay.syncLayout", { quickFeedbackHeight: height }).catch(() => undefined);
      }
    };

    const schedule = () => {
      if (!rafId) rafId = requestAnimationFrame(reportHeight);
    };

    schedule();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    if (observer) {
      observer.observe(card);
      const body = card.querySelector<HTMLElement>(".sky-qf-body");
      if (body) {
        observer.observe(body);
        if (body.firstElementChild) observer.observe(body.firstElementChild);
      }
    }
    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            if (observer) {
              const body = card.querySelector<HTMLElement>(".sky-qf-body");
              if (body?.firstElementChild) observer.observe(body.firstElementChild);
            }
            schedule();
          })
        : null;
    mutationObserver?.observe(card, { childList: true, subtree: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [bridge, visible, preferences.locale]);

  const handleClose = useCallback(() => {
    if (!bridge) return;
    void bridge.invoke("shell.overlay.setQuickFeedback", { open: false }).catch(() => undefined);
  }, [bridge]);

  return (
    <div className="sky-qf-overlay-surface" data-visible={visible ? "true" : "false"}>
      <QuickFeedbackPanel
        mode="overlay"
        visible={visible}
        session={session}
        cardRef={cardRef}
        onClose={handleClose}
      />
    </div>
  );
}

const rawBridge =
  ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
    | ShellHostBridge
    | undefined) ?? null;

const uiBridge = createShellUiBridge(rawBridge);
const rootEl =
  document.getElementById("hikoo-quick-feedback-root") ??
  document.getElementById("quick-feedback-root");
if (rootEl) {
  createRoot(rootEl).render(
    <UiBridgeProvider bridge={uiBridge}>
      <PaperToastProvider>
        <QuickFeedbackOverlayApp />
      </PaperToastProvider>
    </UiBridgeProvider>,
  );
}
