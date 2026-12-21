import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { AnimatedCollapse } from "./motion-primitives.js";

export const EXPAND_ADVANCED_EVENT = "sp:expand-advanced";

export interface AdvancedSummaryItem {
  /** 稳定标识键 */
  key: string;
  /** 极简状态短语（中文严格 2–4 字，英文 <= 16 字符，如 "巡检 2m"、"替补 2席"、"冷却 60s"） */
  label: string;
  /** 语义色调：默认 "active"（已配置非默认值）；"warn" 用于需注意的非默认态 */
  tone?: "default" | "active" | "warn";
}

export interface AdvancedSectionProps {
  /** 折叠栏标题，默认读取 shared.advanced.title（"高级设置" / "Advanced"） */
  title?: ReactNode;
  /** 当前偏离默认值的状态摘要项列表；为空数组时自动渲染 emptySummary（默认 "全部默认" / "All defaults"） */
  summaryItems?: readonly AdvancedSummaryItem[];
  /** summaryItems 为空时的静默文案，默认读取 shared.advanced.allDefault */
  emptySummary?: ReactNode;
  /** 折叠态最多展示的摘要胶囊数，默认 3；超出部分自动聚合为 "+N" */
  maxSummaryItems?: number;
  /** 受控展开状态 */
  open?: boolean;
  /** 非受控初始展开状态，默认 false（全站铁律：高级区默认收起） */
  defaultOpen?: boolean;
  /** 展开状态变更回调 */
  onOpenChange?: (open: boolean) => void;
  /** 折叠区内是否存在未保存草稿改动；收起态下在标题旁展示静默脏点指示 */
  dirty?: boolean;
  /** 折叠区内是否存在校验错误；一旦从 false 变为 true 自动展开并显示错误指示 */
  hasError?: boolean;
  /** 容器与面板可选 DOM id */
  id?: string;
  className?: string;
  children: ReactNode;
}

/**
 * Progressive-disclosure container for low-frequency configuration fields.
 * Collapsed by default, keeps children mounted (`unmountOnExit={false}`), renders
 * compact non-default summary pills, and auto-expands on `hasError` or `sp:expand-advanced`.
 */
export function AdvancedSection({
  title,
  summaryItems,
  emptySummary,
  maxSummaryItems = 3,
  open,
  defaultOpen = false,
  onOpenChange,
  dirty = false,
  hasError = false,
  id,
  className = "",
  children,
}: AdvancedSectionProps) {
  useUiLocale();
  const autoId = useId();
  const sectionId = id ?? `sp-adv-${autoId}`;
  const panelId = `${sectionId}-panel`;
  const rootRef = useRef<HTMLElement | null>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(() => Boolean(defaultOpen || hasError));
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : uncontrolledOpen;

  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const isControlledRef = useRef(isControlled);
  isControlledRef.current = isControlled;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const setOpenState = useCallback((next: boolean) => {
    if (!isControlledRef.current) setUncontrolledOpen(next);
    if (next !== isOpenRef.current) onOpenChangeRef.current?.(next);
  }, []);

  const prevHasErrorRef = useRef(Boolean(hasError));
  useEffect(() => {
    const prev = prevHasErrorRef.current;
    prevHasErrorRef.current = Boolean(hasError);
    if (!prev && hasError && !isOpenRef.current) {
      setOpenState(true);
    }
  }, [hasError, setOpenState]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof el.addEventListener !== "function") return;
    const onExpand = () => {
      if (!isOpenRef.current) setOpenState(true);
    };
    el.addEventListener(EXPAND_ADVANCED_EVENT, onExpand);
    return () => el.removeEventListener(EXPAND_ADVANCED_EVENT, onExpand);
  }, [setOpenState]);

  const resolvedTitle = title ?? tr("shared.advanced.title", "高级设置");
  const resolvedEmpty = emptySummary ?? tr("shared.advanced.allDefault", "全部默认");
  const maxChips = Math.max(1, Math.floor(maxSummaryItems));
  const cleanItems = (summaryItems ?? []).filter((item) => item && item.label.trim().length > 0);
  const visibleItems = cleanItems.slice(0, maxChips);
  const overflowCount = Math.max(0, cleanItems.length - visibleItems.length);
  const unsavedLabel = tr("shared.config.unsaved", "有未保存改动");
  const errorLabel = tr("shared.advanced.hasError", "含错误");

  const classes = ["sp-adv", className].filter(Boolean).join(" ");

  return (
    <section
      ref={rootRef}
      id={id}
      className={classes}
      data-open={isOpen ? "true" : "false"}
      data-sp-advanced-closed={!isOpen ? "true" : undefined}
      data-dirty={dirty ? "true" : undefined}
      data-has-error={hasError ? "true" : undefined}
    >
      <button
        type="button"
        className="sp-adv-trigger"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={() => setOpenState(!isOpen)}
      >
        <span className="sp-adv-head-main">
          <svg
            className="sp-fold-chevron sp-adv-chevron"
            data-open={isOpen ? "true" : "false"}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3.5L10.5 8L6 12.5" />
          </svg>
          <span className="sp-adv-title">{resolvedTitle}</span>
          {hasError && (
            <>
              <span className="sp-adv-error-dot" aria-hidden="true" />
              <span className="sr-only"> ({errorLabel})</span>
            </>
          )}
          {dirty && !isOpen && (
            <>
              <span className="sp-adv-dirty-dot" aria-hidden="true" />
              <span className="sr-only"> ({unsavedLabel})</span>
            </>
          )}
        </span>
        <span className="sp-adv-summary">
          {visibleItems.length > 0 ? (
            <>
              {visibleItems.map((item) => (
                <span
                  key={item.key}
                  className="sp-adv-chip"
                  data-tone={item.tone ?? "active"}
                >
                  {item.label}
                </span>
              ))}
              {overflowCount > 0 && (
                <span className="sp-adv-chip sp-adv-chip--more" data-tone="default">
                  {tr("shared.advanced.moreCount", "+{count}", { count: overflowCount })}
                </span>
              )}
            </>
          ) : (
            <span className="sp-adv-empty">{resolvedEmpty}</span>
          )}
        </span>
      </button>
      <AnimatedCollapse open={isOpen} unmountOnExit={false} className="sp-adv-collapse">
        <div id={panelId} className="sp-adv-body">
          {children}
        </div>
      </AnimatedCollapse>
    </section>
  );
}
