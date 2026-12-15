import { normalizeAiContextBadgeIcon, type AiContextBadgeIcon } from "@hikoo-core/ai-law-contracts";
import { tr } from "../i18n.js";
import { useUiLocale, useUiPreferences } from "./bridge.js";
import { PaperTooltip } from "./popover.js";

export { normalizeAiContextBadgeIcon, type AiContextBadgeIcon };

export function AiContextBadgeIconGlyph({
  icon,
  className = "sp-ai-ctx-ico",
}: {
  icon: Exclude<AiContextBadgeIcon, "off">;
  className?: string;
}) {
  if (icon === "bot") {
    return (
      <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.2v2" />
        <rect x="3" y="4.5" width="10" height="8" rx="2" />
        <circle cx="6.2" cy="8.4" r="0.9" fill="currentColor" stroke="none" />
        <circle cx="9.8" cy="8.4" r="0.9" fill="currentColor" stroke="none" />
        <path d="M6.2 10.6h3.6" />
      </svg>
    );
  }
  if (icon === "eye") {
    return (
      <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z" />
        <circle cx="8" cy="8" r="1.9" />
      </svg>
    );
  }
  if (icon === "brain") {
    return (
      <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 3.2v9.6" />
        <path d="M8 4.2a2.2 2.2 0 0 0-3.9 1.1 2 2 0 0 0-.6 3.5 2.1 2.1 0 0 0 1.4 3.4A2 2 0 0 0 8 11.8" />
        <path d="M8 4.2a2.2 2.2 0 0 1 3.9 1.1 2 2 0 0 1 .6 3.5 2.1 2.1 0 0 1-1.4 3.4A2 2 0 0 1 8 11.8" />
      </svg>
    );
  }
  return (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2.1 9.5 6.5 13.9 8 9.5 9.5 8 13.9 6.5 9.5 2.1 8 6.5 6.5 8 2.1Z" />
    </svg>
  );
}

export interface AiContextIndicatorProps {
  /** Custom hover tooltip text explaining how this field enters AI context. */
  tooltip?: string;
  className?: string;
}

/**
 * Restrained inline indicator marking fields that actually enter the AI prompt
 * or tool namespace. Respects `UiPreferences.aiContextBadgeIcon` and renders
 * nothing when set to `"off"`.
 */
export function AiContextIndicator({ tooltip, className = "" }: AiContextIndicatorProps) {
  useUiLocale();
  const { preferences } = useUiPreferences();
  const icon = normalizeAiContextBadgeIcon(preferences.aiContextBadgeIcon);
  if (icon === "off") return null;

  const label =
    tooltip?.trim() ||
    tr("shared.aiContext.tooltip", "此字段会进入 AI 上下文（提示词 / 工具定义）");

  return (
    <PaperTooltip label={label} placement="top" className="sp-ai-ctx-anchor">
      <span
        className={`sp-ai-ctx-indicator${className ? ` ${className}` : ""}`}
        tabIndex={0}
        role="img"
        aria-label={label}
        data-ai-ctx-icon={icon}
      >
        <AiContextBadgeIconGlyph icon={icon} />
      </span>
    </PaperTooltip>
  );
}
