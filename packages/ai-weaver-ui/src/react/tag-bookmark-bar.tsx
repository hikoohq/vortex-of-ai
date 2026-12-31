import { useCallback, useId, useMemo, useRef, useState } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { appendToken, normalizeTokenList } from "./dual-tag-fields.js";
import { formatVortexError } from "./errors.js";
import { usePaperToast } from "./paper-toast.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export interface TagBookmarkOption {
  tag: string;
  count?: number;
}

export interface TagBookmarkTarget {
  name: string;
  tags: readonly string[];
  onSave: (nextTags: string[]) => Promise<void> | void;
}

export interface TagBookmarkBarProps {
  tags: readonly TagBookmarkOption[];
  totalCount?: number;
  activeTags: readonly string[];
  onChangeActiveTags: (next: string[]) => void;
  multiple?: boolean;
  currentItem?: TagBookmarkTarget | null;
  allLabel?: string;
  suggestions?: readonly string[];
  maxVisible?: number;
  className?: string;
}

export function partitionBookmarkTags(
  tags: readonly TagBookmarkOption[],
  activeTags: readonly string[],
  maxVisible = 8,
): { visible: TagBookmarkOption[]; overflow: TagBookmarkOption[] } {
  const cap = Math.max(1, Math.floor(maxVisible));
  if (tags.length <= cap) return { visible: [...tags], overflow: [] };

  const activeSet = new Set(activeTags.map((t) => t.trim()).filter(Boolean));
  const visible: TagBookmarkOption[] = [];
  const chosen = new Set<string>();

  for (const item of tags) {
    if (activeSet.has(item.tag) && !chosen.has(item.tag)) {
      visible.push(item);
      chosen.add(item.tag);
    }
  }
  for (const item of tags) {
    if (visible.length >= cap) break;
    if (!chosen.has(item.tag)) {
      visible.push(item);
      chosen.add(item.tag);
    }
  }
  const overflow = tags.filter((item) => !chosen.has(item.tag));
  return { visible, overflow };
}

export function buildTagBookmarkOptions<T>(
  items: readonly T[],
  readTags: (item: T) => readonly string[] | undefined,
): TagBookmarkOption[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const seen = new Set<string>();
    for (const raw of readTags(item) ?? []) {
      const clean = raw.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      counts.set(clean, (counts.get(clean) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
    .map(([tag, count]) => ({ tag, count }));
}

export function toggleBookmarkTagSelection(
  current: readonly string[],
  tag: string,
  multiple = false,
): string[] {
  const clean = tag.trim();
  if (!clean) return [];
  if (multiple) {
    return current.includes(clean)
      ? current.filter((item) => item !== clean)
      : [...current, clean];
  }
  return current.length === 1 && current[0] === clean ? [] : [clean];
}

export function shouldCommitTagBookmarkKey(event: {
  key: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  if (event.isComposing || event.nativeEvent?.isComposing) return false;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return false;
  return event.key === "Enter";
}

const STAR_OUTLINE = (
  <svg className="sp-tbm-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z" />
  </svg>
);

const STAR_FILLED = (
  <svg className="sp-tbm-icon sp-tbm-icon--filled" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 3.5l2.7 5.5 6.1.9-4.4 4.3 1 6.1L12 17.4 6.6 20.3l1-6.1-4.4-4.3 6.1-.9L12 3.5z" />
  </svg>
);

const BOOKMARK_ICON = (
  <svg className="sp-tbm-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 4.5h12a1 1 0 0 1 1 1V20l-7-4-7 4V5.5a1 1 0 0 1 1-1z" />
  </svg>
);

/**
 * Chrome-style horizontal tag bookmarks bar placed at the top of resource views.
 * Lets users switch between their private tag collections in one click and
 * star/tag the currently selected item via an anchored bookmark popover.
 */
export function TagBookmarkBar({
  tags,
  totalCount,
  activeTags,
  onChangeActiveTags,
  multiple = false,
  currentItem,
  allLabel,
  suggestions = [],
  maxVisible = 8,
  className = "",
}: TagBookmarkBarProps) {
  useUiLocale();
  const toast = usePaperToast();
  const [open, setOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreQuery, setMoreQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const setFeedback = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );
  const inputRef = useRef<HTMLInputElement | null>(null);
  const popoverId = useId();
  const morePopoverId = useId();

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setFeedback("");
    if (restoreFocus) anchorRef.current?.focus();
  }, []);

  const closeMore = useCallback((restoreFocus: boolean) => {
    setMoreOpen(false);
    setMoreQuery("");
    if (restoreFocus) moreAnchorRef.current?.focus();
  }, []);

  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align: "end",
    matchWidth: false,
    minWidth: 276,
  });

  const { anchorRef: moreAnchorRef, popoverRef: morePopoverRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(moreOpen, closeMore, {
    align: "start",
    matchWidth: false,
    minWidth: 248,
  });

  const { visible: visibleTags, overflow: overflowTags } = useMemo(
    () => partitionBookmarkTags(tags, activeTags, maxVisible),
    [activeTags, maxVisible, tags],
  );

  const filteredOverflowTags = useMemo(() => {
    const q = moreQuery.trim().toLocaleLowerCase();
    if (!q) return overflowTags;
    return overflowTags.filter((item) => item.tag.toLocaleLowerCase().includes(q));
  }, [moreQuery, overflowTags]);

  const normalizedCurrentTags = useMemo(
    () => normalizeTokenList(currentItem?.tags ?? [], 32),
    [currentItem?.tags],
  );

  const allKnownTags = useMemo(() => {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const item of normalizedCurrentTags) {
      if (!seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
    for (const item of tags) {
      const clean = item.tag.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        merged.push(clean);
      }
    }
    for (const raw of suggestions) {
      const clean = raw.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        merged.push(clean);
      }
    }
    return merged;
  }, [normalizedCurrentTags, suggestions, tags]);

  const commitTags = useCallback(
    async (nextTags: string[]) => {
      if (!currentItem || busy) return;
      setBusy(true);
      setFeedback("");
      try {
        await currentItem.onSave(normalizeTokenList(nextTags, 32));
      } catch (err) {
        setFeedback(
          err
            ? formatVortexError(err)
            : tr("shared.tagBookmark.saveFailed", "标签保存失败，请重试。"),
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, currentItem],
  );

  const handleToggleItemTag = useCallback(
    (tag: string) => {
      if (!currentItem) return;
      const exists = normalizedCurrentTags.includes(tag);
      const next = exists
        ? normalizedCurrentTags.filter((item) => item !== tag)
        : appendToken(normalizedCurrentTags, tag, 32, 40).next;
      void commitTags(next);
    },
    [commitTags, currentItem, normalizedCurrentTags],
  );

  const handleAddDraft = useCallback(() => {
    if (!currentItem) return;
    const res = appendToken(normalizedCurrentTags, draft, 32, 40);
    if (!res.added) {
      if (res.reason === "too-long") {
        setFeedback(tr("shared.tagBookmark.tooLong", "单个标签最多 40 个字符。"));
      } else if (res.reason === "limit") {
        setFeedback(tr("shared.tagBookmark.limit", "最多支持 32 个标签。"));
      } else if (res.reason === "duplicate") {
        setDraft("");
      }
      return;
    }
    setDraft("");
    void commitTags(res.next);
  }, [commitTags, currentItem, draft, normalizedCurrentTags]);

  const isStarred = Boolean(currentItem) && normalizedCurrentTags.length > 0;
  const popoverOpen = Boolean(currentItem && open);
  const resolvedAllLabel = allLabel ?? tr("shared.filter.all", "全部");

  return (
    <nav
      className={`sp-tbm-bar${className ? ` ${className}` : ""}`}
      aria-label={tr("shared.tagBookmark.aria", "我的收藏标签栏")}
      data-tag-bookmark-bar=""
    >
      <div className="sp-tbm-tabs" role="group" aria-label={tr("shared.tagBookmark.groupAria", "按我的标签切换")}>
        <button
          type="button"
          className={`sp-tbm-tab sp-tbm-tab--all${activeTags.length === 0 ? " is-active" : ""}`}
          aria-pressed={activeTags.length === 0}
          onClick={() => onChangeActiveTags([])}
        >
          <span className="sp-tbm-label">{resolvedAllLabel}</span>
          {totalCount !== undefined && <span className="sp-tbm-count">{totalCount}</span>}
        </button>

        {visibleTags.map(({ tag, count }) => {
          const active = activeTags.includes(tag);
          return (
            <button
              key={tag}
              type="button"
              className={`sp-tbm-tab${active ? " is-active" : ""}`}
              aria-pressed={active}
              title={tag}
              onClick={() => onChangeActiveTags(toggleBookmarkTagSelection(activeTags, tag, multiple))}
            >
              {BOOKMARK_ICON}
              <span className="sp-tbm-label">{tag}</span>
              {count !== undefined && <span className="sp-tbm-count">{count}</span>}
            </button>
          );
        })}

        {overflowTags.length > 0 && (
          <>
            <button
              ref={moreAnchorRef}
              type="button"
              className={`sp-tbm-more${moreOpen ? " is-open" : ""}`}
              aria-expanded={moreOpen}
              aria-controls={moreOpen ? morePopoverId : undefined}
              aria-haspopup="dialog"
              title={tr("shared.tagBookmark.moreTitle", "查看其余 {count} 个收藏标签", {
                count: overflowTags.length,
              })}
              onClick={() => {
                setMoreQuery("");
                setMoreOpen((prev) => !prev);
              }}
            >
              <span aria-hidden="true">»</span>
              <span>+{overflowTags.length}</span>
            </button>

            {moreOpen && (
              <PopoverPortal>
                <div
                  ref={morePopoverRef}
                  id={morePopoverId}
                  role="dialog"
                  aria-label={tr("shared.tagBookmark.moreAria", "更多收藏标签")}
                  className="sp-tbm-popover sp-tbm-more-popover"
                >
                  {overflowTags.length > 6 && (
                    <input
                      type="text"
                      className="sp-tbm-input"
                      value={moreQuery}
                      placeholder={tr("shared.tagBookmark.moreSearch", "筛选标签…")}
                      onChange={(e) => setMoreQuery(e.target.value)}
                    />
                  )}
                  {filteredOverflowTags.length > 0 ? (
                    <div className="sp-tbm-popover-list sp-tbm-more-list">
                      {filteredOverflowTags.map(({ tag, count }) => {
                        const active = activeTags.includes(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            className={`sp-tbm-option${active ? " is-checked" : ""}`}
                            aria-pressed={active}
                            onClick={() => {
                              onChangeActiveTags(toggleBookmarkTagSelection(activeTags, tag, multiple));
                              if (!multiple) closeMore(false);
                            }}
                          >
                            {BOOKMARK_ICON}
                            <span className="sp-tbm-option-label">{tag}</span>
                            {count !== undefined && <span className="sp-tbm-count">{count}</span>}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="sp-tbm-popover-empty">
                      {tr("shared.tagBookmark.moreEmpty", "没有匹配的标签")}
                    </p>
                  )}
                </div>
              </PopoverPortal>
            )}
          </>
        )}

        {tags.length === 0 && (
          <span className="sp-tbm-empty">
            {currentItem
              ? tr(
                  "shared.tagBookmark.emptyHint",
                  "点击右侧「收藏打标」给常用项分组，标签会像浏览器书签栏一样固定在这里一键切换",
                )
              : tr(
                  "shared.tagBookmark.selectHint",
                  "选中任意市场资源后，点右侧「收藏打标」即可像浏览器书签栏一样收藏分组",
                )}
          </span>
        )}
      </div>

      {currentItem !== undefined && (
        <div className="sp-tbm-actions">
          <button
            ref={anchorRef}
            type="button"
            className={`sp-tbm-star${isStarred ? " is-starred" : ""}${popoverOpen ? " is-open" : ""}`}
            disabled={!currentItem}
            aria-expanded={currentItem ? popoverOpen : undefined}
            aria-controls={popoverOpen ? popoverId : undefined}
            aria-haspopup={currentItem ? "dialog" : undefined}
            title={
              currentItem
                ? tr("shared.tagBookmark.starTitle", "为「{name}」管理收藏标签", { name: currentItem.name })
                : tr("shared.tagBookmark.starDisabledTitle", "请先选中一项资源后再收藏打标")
            }
            onClick={() => {
              if (!currentItem) return;
              setFeedback("");
              setOpen((prev) => !prev);
            }}
          >
            {isStarred ? STAR_FILLED : STAR_OUTLINE}
            <span className="sp-tbm-star-label">
              {isStarred
                ? tr("shared.tagBookmark.starredCount", "已收藏 · {count}", {
                    count: normalizedCurrentTags.length,
                  })
                : tr("shared.tagBookmark.starBtn", "收藏打标")}
            </span>
          </button>

          {popoverOpen && currentItem && (
            <PopoverPortal>
              <div
                ref={popoverRef}
                id={popoverId}
                role="dialog"
                aria-label={tr("shared.tagBookmark.popoverAria", "管理收藏标签")}
                className="sp-tbm-popover"
              >
                <div className="sp-tbm-popover-head">
                  <div className="sp-tbm-popover-title">
                    <strong>{tr("shared.tagBookmark.popoverTitle", "收藏到我的标签")}</strong>
                    <span className="sp-tbm-popover-target" title={currentItem.name}>
                      {currentItem.name}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="sp-tbm-popover-close"
                    aria-label={tr("shared.action.close", "关闭")}
                    onClick={() => close(true)}
                  >
                    ×
                  </button>
                </div>

                <div className="sp-tbm-popover-input-row">
                  <input
                    ref={inputRef}
                    type="text"
                    className="sp-tbm-input"
                    value={draft}
                    disabled={busy}
                    maxLength={40}
                    placeholder={tr("shared.tagBookmark.inputPlaceholder", "输入新标签名，回车即收藏…")}
                    onChange={(e) => {
                      setDraft(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      if (shouldCommitTagBookmarkKey(e)) {
                        e.preventDefault();
                        handleAddDraft();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="sp-tbm-add-btn"
                    disabled={busy || !draft.trim()}
                    onClick={handleAddDraft}
                  >
                    {tr("shared.tagBookmark.addBtn", "添加")}
                  </button>
                </div>

                {allKnownTags.length > 0 ? (
                  <div className="sp-tbm-popover-list" role="group" aria-label={tr("shared.tagBookmark.existingAria", "已有标签")}>
                    {allKnownTags.map((tag) => {
                      const checked = normalizedCurrentTags.includes(tag);
                      return (
                        <button
                          key={tag}
                          type="button"
                          className={`sp-tbm-option${checked ? " is-checked" : ""}`}
                          aria-pressed={checked}
                          disabled={busy}
                          onClick={() => handleToggleItemTag(tag)}
                        >
                          <span className="sp-tbm-check" aria-hidden="true">
                            {checked ? "✓" : "+"}
                          </span>
                          <span className="sp-tbm-option-label">{tag}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="sp-tbm-popover-empty">
                    {tr("shared.tagBookmark.popoverEmpty", "还没有标签，在上方输入名称回车即可创建并收藏。")}
                  </p>
                )}
              </div>
            </PopoverPortal>
          )}
        </div>
      )}
    </nav>
  );
}
