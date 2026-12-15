import type {
  FeedbackAttachmentInput,
  FeedbackCaptureSnapshot,
  FeedbackCategory,
  FeedbackOriginPageId,
} from "@hikoo-core/ai-law-contracts";

export const QUICK_FEEDBACK_OPEN_EVENT = "shell.quickFeedback.open";
export const FEEDBACK_HANDOFF_EVENT = "feedback.handoff";
export const QUICK_FEEDBACK_TOGGLE_COOLDOWN_MS = 150;

export interface QuickFeedbackHandoffDraft {
  category: FeedbackCategory;
  originPageId: FeedbackOriginPageId;
  lastOriginPageId: FeedbackOriginPageId;
  description: string;
  publishPublicIssue: boolean;
  attachments: FeedbackAttachmentInput[];
  screenshotRemoved: boolean;
  captureWarn?: string;
}

export interface QuickFeedbackHandoffEnvelope {
  seq: number;
  draft: QuickFeedbackHandoffDraft;
}

export interface QuickFeedbackOverlaySession {
  seq: number;
  originPageId: FeedbackOriginPageId;
  capture: FeedbackCaptureSnapshot | null;
}

export interface ShellQuickFeedbackAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
