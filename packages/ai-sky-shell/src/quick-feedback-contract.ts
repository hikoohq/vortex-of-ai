import type { FeedbackCaptureSnapshot, FeedbackOriginPageId } from "@hikoo-core/ai-law-contracts";

export const QUICK_FEEDBACK_OPEN_EVENT = "shell.quickFeedback.open";

export interface QuickFeedbackOverlaySession {
  seq: number;
  originPageId: FeedbackOriginPageId;
  capture: FeedbackCaptureSnapshot;
}

export interface QuickFeedbackOverlayState {
  available: boolean;
  open: boolean;
  session: QuickFeedbackOverlaySession | null;
}
