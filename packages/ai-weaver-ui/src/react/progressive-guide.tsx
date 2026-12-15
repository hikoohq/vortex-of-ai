import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isBrowser } from "../html.js";
import { useUiLocale } from "./bridge.js";
import { Button, StatusBadge, type StatusTone } from "./controls.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export type GuideStepStatus = "uninstalled" | "pending" | "ready";

export interface GuideQuestion {
  id: string;
  prompt: string;
  hint?: string;
  defaultChecked?: boolean;
  stepIds: readonly string[];
}

export interface GuideStep {
  id: string;
  title: string;
  detail: string;
  status: GuideStepStatus;
  actionLabel?: string;
  onAction?: () => void;
  /** Required foundational step always shown ahead of question-selected steps. */
  required?: boolean;
}

export interface GuideOption {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export interface ProgressiveGuidePanelProps {
  /** Persistent localStorage key (e.g. "hikoo.guide.sky-shell"). */
  storageKey: string;
  title: string;
  subtitle?: string;
  /** Optional summary text shown on the collapsed bar. */
  summaryText?: string;
  /** Auto-expand gently when empty/unready and user has not explicitly collapsed. Requires `allowAutoOpen`. Default false. */
  autoExpand?: boolean;
  /** Permit first-visit auto-open (reserved for non-blocking home guide). Sub-pages default to false. */
  allowAutoOpen?: boolean;
  /** Render expanded guide in document flow instead of a fixed floating overlay. */
  inline?: boolean;
  /** Horizontal alignment of the floating popover relative to its trigger anchor. Default "end". */
  align?: "start" | "end";
  /** Controlled expanded state (pair with `onOpenChange` & `GuideTriggerButton`). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Single-select or multi-select Q&A mode. Default "multi". */
  questionMode?: "multi" | "single";
  questionsHeading?: string;
  stepsHeading?: string;
  /** Hide the built-in collapsed bar when the page exposes a header/`PaperTabs.trailing` trigger. */
  hideCollapsedBar?: boolean;
  compact?: boolean;
  headerExtra?: ReactNode;
  optionsHeading?: string;
  options?: readonly GuideOption[];
  questions: readonly GuideQuestion[];
  steps: readonly GuideStep[];
  className?: string;
}

interface StoredGuideState {
  collapsed?: boolean;
  checkedIds?: string[];
}

function readStoredGuide(storageKey: string): StoredGuideState {
  if (!isBrowser() || !storageKey) return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.collapsed === "boolean" ? { collapsed: record.collapsed } : {}),
      ...(Array.isArray(record.checkedIds)
        ? { checkedIds: record.checkedIds.filter((item): item is string => typeof item === "string") }
        : {}),
    };
  } catch {
    return {};
  }
}

function writeStoredGuide(storageKey: string, patch: Partial<StoredGuideState>): void {
  if (!isBrowser() || !storageKey) return;
  try {
    const current = readStoredGuide(storageKey);
    const next: StoredGuideState = { ...current, ...patch };
    window.localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export interface ProgressiveGuideStateOptions {
  /** Allow auto-expanding on first visit when `autoExpand` is true. Default false (never auto-popup blocking overlay on plugin pages). */
  allowAutoOpen?: boolean;
}

export function useProgressiveGuideState(
  storageKey: string,
  autoExpand = false,
  options?: ProgressiveGuideStateOptions,
) {
  const [stored, setStored] = useState<StoredGuideState>(() => readStoredGuide(storageKey));

  useEffect(() => {
    setStored(readStoredGuide(storageKey));
  }, [storageKey]);

  const allowAutoOpen = options?.allowAutoOpen === true;
  const open =
    stored.collapsed !== undefined
      ? !stored.collapsed
      : Boolean(autoExpand && allowAutoOpen);
  const needsAttention = Boolean(autoExpand && stored.collapsed === undefined && !open);

  const setOpen = useCallback(
    (next: boolean) => {
      writeStoredGuide(storageKey, { collapsed: !next });
      setStored((prev) => ({ ...prev, collapsed: !next }));
    },
    [storageKey],
  );

  const toggle = useCallback(() => {
    setOpen(!open);
  }, [open, setOpen]);

  return { open, setOpen, toggle, needsAttention, hasUserChoice: stored.collapsed !== undefined };
}

export interface GuideTriggerButtonProps {
  open: boolean;
  onToggle: () => void;
  label?: string;
  attention?: boolean;
  className?: string;
}

const COMPASS_ICON = (
  <svg className="sp-guide-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <polygon points="15.4 8.6 13.7 13.7 8.6 15.4 10.3 10.3 15.4 8.6" />
  </svg>
);

const CHECK_ICON = (
  <svg className="sp-guide-check-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3.5 8.2 6.6 11.2 12.5 4.8" />
  </svg>
);

export function GuideTriggerButton({
  open,
  onToggle,
  label,
  attention = false,
  className = "",
}: GuideTriggerButtonProps) {
  const locale = useUiLocale();
  const zh = !locale || locale.toLowerCase().startsWith("zh");
  const text = label ?? (zh ? "指引" : "Guide");

  return (
    <button
      type="button"
      className={`sp-guide-trigger${open ? " is-open" : ""}${className ? ` ${className}` : ""}`}
      aria-expanded={open}
      onClick={onToggle}
    >
      {COMPASS_ICON}
      <span>{text}</span>
      {attention && !open && <span className="sp-guide-dot" aria-hidden="true" />}
    </button>
  );
}

function stepStatusMeta(status: GuideStepStatus, zh: boolean): { tone: StatusTone; label: string } {
  if (status === "ready") return { tone: "ok", label: zh ? "已就绪" : "Ready" };
  if (status === "uninstalled") return { tone: "waiting", label: zh ? "未安装" : "Not installed" };
  return { tone: "info", label: zh ? "未开始" : "Not started" };
}

function findVisibleGuideTrigger(): HTMLElement | null {
  if (!isBrowser() || typeof document === "undefined") return null;
  const openTriggers = Array.from(document.querySelectorAll<HTMLElement>(".sp-guide-trigger.is-open"));
  const allTriggers = Array.from(document.querySelectorAll<HTMLElement>(".sp-guide-trigger"));
  for (const el of [...openTriggers, ...allTriggers]) {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return el;
  }
  return null;
}

export function ProgressiveGuidePanel({
  storageKey,
  title,
  subtitle,
  summaryText,
  autoExpand = false,
  allowAutoOpen = false,
  inline = false,
  align = "end",
  open: controlledOpen,
  onOpenChange,
  questionMode = "multi",
  questionsHeading,
  stepsHeading,
  hideCollapsedBar = false,
  compact = false,
  headerExtra,
  optionsHeading,
  options,
  questions,
  steps,
  className = "",
}: ProgressiveGuidePanelProps) {
  const locale = useUiLocale();
  const zh = !locale || locale.toLowerCase().startsWith("zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const headingId = useId();

  const uncontrolled = useProgressiveGuideState(storageKey, autoExpand, { allowAutoOpen });
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolled.open;

  const setOpen = useCallback(
    (next: boolean) => {
      writeStoredGuide(storageKey, { collapsed: !next });
      if (!isControlled) uncontrolled.setOpen(next);
      onOpenChange?.(next);
    },
    [storageKey, isControlled, uncontrolled, onOpenChange],
  );

  const defaultCheckedKey = questions
    .filter((q) => q.defaultChecked)
    .map((q) => q.id)
    .join("\0");

  const defaultCheckedIds = useMemo(
    () => (defaultCheckedKey ? defaultCheckedKey.split("\0") : []),
    [defaultCheckedKey],
  );

  const [checkedIds, setCheckedIds] = useState<string[]>(() => {
    const saved = readStoredGuide(storageKey).checkedIds;
    return saved !== undefined ? saved : defaultCheckedIds;
  });

  useEffect(() => {
    const saved = readStoredGuide(storageKey).checkedIds;
    setCheckedIds(saved !== undefined ? saved : defaultCheckedIds);
  }, [storageKey, defaultCheckedIds]);

  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds]);

  const toggleQuestion = (questionId: string) => {
    let next: string[];
    if (questionMode === "single") {
      next = checkedSet.has(questionId) ? [] : [questionId];
    } else {
      next = checkedSet.has(questionId)
        ? checkedIds.filter((id) => id !== questionId)
        : [...checkedIds, questionId];
    }
    setCheckedIds(next);
    writeStoredGuide(storageKey, { checkedIds: next });
  };

  const activeSteps = useMemo(() => {
    if (questions.length === 0) return steps;
    const pickedStepIds = new Set<string>();
    for (const q of questions) {
      if (checkedSet.has(q.id)) {
        for (const stepId of q.stepIds) pickedStepIds.add(stepId);
      }
    }
    const required = steps.filter((step) => step.required);
    const chosen = steps.filter((step) => !step.required && pickedStepIds.has(step.id));
    return [...required, ...chosen];
  }, [questions, steps, checkedSet]);

  const readyCount = activeSteps.filter((step) => step.status === "ready").length;
  const firstUnreadyId = activeSteps.find((step) => step.status !== "ready")?.id ?? null;
  const computedSummary =
    summaryText ??
    (activeSteps.length > 0
      ? t(`已就绪 ${readyCount} / ${activeSteps.length}`, `${readyCount} / ${activeSteps.length} ready`)
      : t("勾选你想做的事，生成上手步骤", "Pick what you want to do to see your steps"));

  const collapsedBarRef = useRef<HTMLElement | null>(null);
  const collapsedBtnRef = useRef<HTMLButtonElement | null>(null);

  const closeGuide = useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus) {
        const target = hideCollapsedBar
          ? (anchorRef.current ?? findVisibleGuideTrigger())
          : (collapsedBtnRef.current ?? collapsedBarRef.current);
        target?.focus();
      }
      setOpen(false);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hideCollapsedBar, setOpen],
  );

  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLElement, HTMLElement>(
    isOpen && !inline,
    closeGuide,
    { align, offset: 8, matchWidth: false },
  );

  useLayoutEffect(() => {
    if (!isOpen || inline) return;
    anchorRef.current = hideCollapsedBar ? findVisibleGuideTrigger() : collapsedBarRef.current;
    if (anchorRef.current) {
      place();
      return;
    }
    const pop = popoverRef.current;
    if (!pop) return;
    const viewW = document.documentElement.clientWidth;
    const viewH = window.innerHeight;
    const pad = 12;
    const maxW = Math.min(questions.length === 0 ? 520 : 760, Math.max(240, viewW - pad * 2));
    pop.style.maxWidth = `${maxW}px`;
    pop.style.maxHeight = `${Math.max(180, Math.floor(viewH * 0.68))}px`;
    pop.style.left = "0px";
    pop.style.top = "0px";
    const origin = pop.getBoundingClientRect();
    const left = Math.max(pad, Math.round(viewW - origin.width - pad));
    const top = Math.max(pad, 48);
    pop.style.left = `${Math.round(left - origin.left)}px`;
    pop.style.top = `${Math.round(top - origin.top)}px`;
    pop.style.transformOrigin = "right top";
    pop.dataset.placement = "bottom";
    pop.dataset.placed = "true";
  }, [isOpen, hideCollapsedBar, place, anchorRef, popoverRef]);

  const collapsedBar = hideCollapsedBar ? null : (
    <section
      ref={collapsedBarRef}
      className={`sp-guide sp-guide--collapsed${compact ? " sp-guide--compact" : ""}${className ? ` ${className}` : ""}`}
      aria-labelledby={headingId}
    >
      <div className="sp-guide-collapsed-row">
        <div className="sp-guide-collapsed-title">
          {COMPASS_ICON}
          <strong id={headingId}>{title}</strong>
          <span className="sp-guide-summary">{computedSummary}</span>
        </div>
        <button
          ref={collapsedBtnRef}
          type="button"
          className="sp-button sp-button--quiet sp-button--small"
          aria-expanded={isOpen}
          onClick={() => setOpen(!isOpen)}
        >
          {isOpen ? t("收起指引", "Collapse") : t("展开指引", "Show guide")}
        </button>
      </div>
    </section>
  );

  if (!isOpen) {
    return collapsedBar;
  }

  const stepsOnly = questions.length === 0;
  const hasOptionalPicked = activeSteps.some((step) => !step.required);
  const showStepsHeading = !stepsOnly || Boolean(stepsHeading);
  const panelContent = (
      <section
        ref={inline ? undefined : popoverRef}
        className={`sp-guide sp-guide--expanded${inline ? " sp-guide--inline" : " sp-guide-popover"}${compact ? " sp-guide--compact" : ""}${stepsOnly ? " sp-guide--steps-only" : ""}${className ? ` ${className}` : ""}`}
        role={inline ? "region" : "dialog"}
        aria-modal={inline ? undefined : "false"}
        aria-labelledby={headingId}
      >
        <header className="sp-guide-head">
          <div className="sp-guide-head-main">
            <div className="sp-guide-title-row">
              {COMPASS_ICON}
              <h2 className="sp-guide-title" id={headingId}>{title}</h2>
              {activeSteps.length > 0 && (
                <span className="sp-guide-progress">
                  {t(`已就绪 ${readyCount} / ${activeSteps.length}`, `${readyCount}/${activeSteps.length} ready`)}
                </span>
              )}
            </div>
            {subtitle && <p className="sp-guide-subtitle">{subtitle}</p>}
          </div>
          <div className="sp-guide-head-actions">
            {headerExtra}
            <Button size="small" variant="quiet" onClick={() => closeGuide(true)}>
              {t("收起指引", "Collapse")}
            </Button>
          </div>
        </header>

        <div className={`sp-guide-body${questions.length === 0 ? " sp-guide-body--steps-only" : ""}`}>
          {questions.length > 0 && (
            <div className="sp-guide-col">
              <h3 className="sp-guide-col-title">
                {questionsHeading ?? t("你现在想做什么？", "What do you want to do first?")}
              </h3>
              <div className="sp-guide-questions" role="group" aria-label={questionsHeading ?? title}>
                {questions.map((question) => {
                  const checked = checkedSet.has(question.id);
                  return (
                    <label
                      key={question.id}
                      className={`sp-guide-q${checked ? " is-checked" : ""}`}
                    >
                      <input
                        type={questionMode === "single" ? "radio" : "checkbox"}
                        name={questionMode === "single" ? `${headingId}-q` : undefined}
                        className="sr-only"
                        checked={checked}
                        onChange={() => toggleQuestion(question.id)}
                      />
                      <span className={`sp-guide-check${questionMode === "single" ? " is-radio" : ""}`} aria-hidden="true">
                        {checked && CHECK_ICON}
                      </span>
                      <span className="sp-guide-q-copy">
                        <span className="sp-guide-q-prompt">{question.prompt}</span>
                        {question.hint && <span className="sp-guide-q-hint">{question.hint}</span>}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <div className="sp-guide-col">
            {showStepsHeading && (
              <h3 className="sp-guide-col-title">
                {stepsHeading ?? t("上手步骤", "Your steps")}
              </h3>
            )}
            {activeSteps.length > 0 ? (
              <ol className="sp-guide-steps">
                {activeSteps.map((step, index) => {
                  const meta = stepStatusMeta(step.status, zh);
                  const isPrimaryCta = step.id === firstUnreadyId;
                  return (
                    <li key={step.id} className="sp-guide-step" data-status={step.status}>
                      <span className="sp-guide-step-num" aria-hidden="true">
                        {String(index + 1).padStart(2, "0")}
                      </span>
                      <div className="sp-guide-step-main">
                        <div className="sp-guide-step-head">
                          <strong>{step.title}</strong>
                          <StatusBadge tone={meta.tone} plain={step.status === "ready"}>
                            {meta.label}
                          </StatusBadge>
                        </div>
                        <p className="sp-guide-step-detail">{step.detail}</p>
                      </div>
                      {step.actionLabel && step.onAction && (
                        <div className="sp-guide-step-action">
                          <Button
                            size="small"
                            variant={isPrimaryCta ? "primary" : step.status === "ready" ? "quiet" : "default"}
                            onClick={() => {
                              setOpen(false);
                              step.onAction?.();
                            }}
                          >
                            {step.actionLabel}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            ) : null}
            {questions.length > 0 && !hasOptionalPicked && (
              <p className="sp-guide-empty-hint">
                {t(
                  "勾选你想做的事，这里会列出对应的步骤。",
                  "Check what you want to do and the matching steps will appear here.",
                )}
              </p>
            )}
          </div>
        </div>
        {options && options.length > 0 && (
          <div className="sp-guide-options">
            {optionsHeading && <h3 className="sp-guide-col-title">{optionsHeading}</h3>}
            <div className="sp-guide-questions" role="group" aria-label={optionsHeading ?? title}>
              {options.map((opt) => (
                <label
                  key={opt.id}
                  className={`sp-guide-q${opt.checked ? " is-checked" : ""}`}
                >
                  <input
                    type="checkbox"
                    className="sr-only"
                    checked={opt.checked}
                    onChange={(event) => opt.onChange(event.target.checked)}
                  />
                  <span className="sp-guide-check" aria-hidden="true">
                    {opt.checked && CHECK_ICON}
                  </span>
                  <span className="sp-guide-q-copy">
                    <span className="sp-guide-q-prompt">{opt.label}</span>
                    {opt.hint && <span className="sp-guide-q-hint">{opt.hint}</span>}
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}
      </section>
  );

  const renderedPanel = inline ? panelContent : <PopoverPortal>{panelContent}</PopoverPortal>;

  if (hideCollapsedBar) {
    return renderedPanel;
  }

  return (
    <>
      {collapsedBar}
      {renderedPanel}
    </>
  );
}
