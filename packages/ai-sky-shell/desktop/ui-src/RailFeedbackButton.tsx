import { tr } from "@hikoo-core/ai-weaver-ui";
import { useUiLocale } from "@hikoo-core/ai-weaver-ui/react";

export interface RailFeedbackButtonProps {
  visible: boolean;
  open?: boolean;
  capturing?: boolean;
  onCapture: () => void;
}

export function RailFeedbackButton({
  visible,
  open = false,
  capturing = false,
  onCapture,
}: RailFeedbackButtonProps) {
  useUiLocale();
  if (!visible) return null;

  const visibleLabel = tr("sky.chrome.quickFeedbackLabel", "提反馈");
  const title = capturing
    ? tr("sky.chrome.quickFeedbackCapturing", "正在截取当前页面…")
    : tr("sky.chrome.quickFeedbackTitle", "遇到问题、卡顿或好点子？随时告诉我们");
  const ariaLabel = capturing
    ? tr("sky.chrome.quickFeedbackCapturing", "正在截取当前页面…")
    : open
      ? tr("sky.chrome.quickFeedbackCloseAria", "收起快速反馈浮窗")
      : tr("sky.chrome.quickFeedbackAria", "打开快速反馈浮窗");

  return (
    <button
      id="btn-rail-feedback-capture"
      type="button"
      className={`sky-rail-feedback-btn${open ? " is-open" : ""}`}
      data-action="rail-feedback-capture"
      data-open={open ? "true" : "false"}
      title={title}
      aria-label={ariaLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-busy={capturing || undefined}
      disabled={capturing}
      onClick={onCapture}
    >
      <svg
        className="sky-rail-feedback-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M5 17.5 4.2 20.5l3.4-1.2H17a2.5 2.5 0 0 0 2.5-2.5V7A2.5 2.5 0 0 0 17 4.5H7A2.5 2.5 0 0 0 4.5 7v8c0 .95.2 1.8.5 2.5Z" />
        <path d="M9 10.2h6" />
        <path d="M9 13.8h3.8" />
      </svg>
      <span className="sky-rail-feedback-label">{visibleLabel}</span>
    </button>
  );
}
