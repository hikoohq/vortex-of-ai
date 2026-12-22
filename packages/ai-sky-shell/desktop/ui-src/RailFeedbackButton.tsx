import { tr } from "@hikoo-core/ai-weaver-ui";
import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";

export interface RailFeedbackButtonProps {
  visible: boolean;
  /** True when the full Feedback bookmark page is currently active. */
  active?: boolean;
  /** True when the in-place quick-feedback overlay popup is currently open. */
  popupOpen?: boolean;
  capturing?: boolean;
  onCapture: () => void;
}

export function RailFeedbackButton({
  visible,
  active = false,
  popupOpen = false,
  capturing = false,
  onCapture,
}: RailFeedbackButtonProps) {
  useUiLocale();
  if (!visible) return null;

  const highlighted = active || popupOpen;
  const visibleLabel = tr("sky.slot.feedback.rail", "反馈");
  const title = capturing
    ? tr("sky.chrome.quickFeedbackCapturing", "正在截取当前页面…")
    : popupOpen
      ? tr("sky.chrome.quickFeedbackCloseAria", "收起快速反馈浮窗")
      : tr("sky.chrome.quickFeedbackTitle", "遇到问题、卡顿或好点子？随时告诉我们");

  return (
    <button
      id="btn-rail-feedback-capture"
      type="button"
      className={`sky-rail-feedback-btn${highlighted ? " is-active" : ""}${popupOpen ? " is-popup-open" : ""}`}
      data-action="rail-feedback-capture"
      title={title}
      aria-label={title}
      aria-haspopup="dialog"
      aria-expanded={popupOpen}
      aria-current={active && !popupOpen ? "page" : undefined}
      aria-busy={capturing || undefined}
      disabled={capturing}
      onClick={onCapture}
    >
      <svg
        className="sky-rail-feedback-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M5 17.5 4.2 20.5l3.4-1.2H17a2.5 2.5 0 0 0 2.5-2.5V7A2.5 2.5 0 0 0 17 4.5H7A2.5 2.5 0 0 0 4.5 7v8c0 .95.2 1.8.5 2.5Z" />
        <path d="M12 8.2v4.3" />
        <circle cx="12" cy="15.3" r="0.85" fill="currentColor" stroke="none" />
      </svg>
      <span className="sky-rail-feedback-label">{visibleLabel}</span>
    </button>
  );
}
