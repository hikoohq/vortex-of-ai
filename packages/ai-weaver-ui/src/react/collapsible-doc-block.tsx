import { useId, useState, type ReactNode } from "react";
import { MarkdownContent } from "./markdown.js";
import { AnimatedCollapse } from "./motion-primitives.js";

export interface CollapsibleDocBlockProps {
  /** 折叠态单行中文摘要，如 "内置工具调用说明（点击展开原文）" */
  summary: ReactNode;
  badge?: ReactNode;
  defaultOpen?: boolean;
  markdown?: string;
  children?: ReactNode;
  maxHeight?: number;
  className?: string;
}

export function CollapsibleDocBlock({
  summary,
  badge,
  defaultOpen = false,
  markdown,
  children,
  maxHeight,
  className = "",
}: CollapsibleDocBlockProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();

  return (
    <div
      className={`sp-doc-block${className ? ` ${className}` : ""}`}
      data-collapsible-doc-block="true"
      data-open={open ? "true" : "false"}
    >
      <button
        type="button"
        className="sp-doc-block-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((prev) => !prev)}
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
        <span className="sp-doc-block-summary">{summary}</span>
        {badge && <span className="sp-doc-block-badge">{badge}</span>}
      </button>
      <AnimatedCollapse open={open} unmountOnExit>
        <div
          id={bodyId}
          className="sp-doc-block-body"
          style={maxHeight && maxHeight > 0 ? { maxHeight: `${Math.round(maxHeight)}px` } : undefined}
        >
          {markdown ? <MarkdownContent text={markdown} /> : null}
          {children}
        </div>
      </AnimatedCollapse>
    </div>
  );
}
