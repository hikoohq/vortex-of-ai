import { useEffect, useId, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MutableRefObject } from "react";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export interface PaperComboboxOption {
  value: string;
  label?: string;
  description?: string;
  disabled?: boolean;
}

export type PaperComboboxEntry = string | PaperComboboxOption;

export interface PaperComboboxProps {
  id?: string;
  name?: string;
  value: string;
  options: readonly PaperComboboxEntry[];
  onChange: (value: string) => void;
  /** Fired when user chooses a suggestion or presses Enter (outside IME composition). */
  onCommit?: (value: string) => void;
  /** Fired when focus leaves both the input and its suggestion popover. */
  onBlurOutside?: (event: FocusEvent<HTMLInputElement>) => void;
  /** Optional input keydown hook invoked before combobox default key handling. */
  onInputKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  /** Optional ref mirrored with the rendered suggestion popover DOM node. */
  popoverElementRef?: MutableRefObject<HTMLDivElement | null>;
  placeholder?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  maxLength?: number;
  disabled?: boolean;
  readOnly?: boolean;
  size?: "default" | "small";
  mono?: boolean;
  align?: "start" | "end";
  /** Show matching suggestions immediately when focused. Default true. */
  openOnFocus?: boolean;
  /** Show all options on initial focus before typing so switching a chosen value needs no clearing. */
  showAllOnFocus?: boolean;
  className?: string;
  inputClassName?: string;
}

export function normalizeComboboxOptions(
  entries: readonly PaperComboboxEntry[],
): PaperComboboxOption[] {
  const seen = new Set<string>();
  const out: PaperComboboxOption[] = [];
  for (const entry of entries) {
    const item: PaperComboboxOption = typeof entry === "string" ? { value: entry } : entry;
    const val = item.value.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push({ ...item, value: val });
  }
  return out;
}

export function filterComboboxOptions(
  entries: readonly PaperComboboxEntry[],
  query: string,
): PaperComboboxOption[] {
  const normalized = normalizeComboboxOptions(entries);
  const needle = query.trim().toLowerCase();
  if (!needle) return normalized;
  const prefix: PaperComboboxOption[] = [];
  const rest: PaperComboboxOption[] = [];
  for (const opt of normalized) {
    const v = opt.value.toLowerCase();
    const l = (opt.label ?? "").toLowerCase();
    const d = (opt.description ?? "").toLowerCase();
    if (v.startsWith(needle) || l.startsWith(needle)) prefix.push(opt);
    else if (v.includes(needle) || l.includes(needle) || d.includes(needle)) rest.push(opt);
  }
  return [...prefix, ...rest];
}

/**
 * Paper-and-ink free-text input with viewport-anchored autocomplete suggestions,
 * replacing native `<datalist>` across all plugins.
 */
export function PaperCombobox({
  id,
  name,
  value,
  options,
  onChange,
  onCommit,
  onBlurOutside,
  onInputKeyDown,
  popoverElementRef,
  placeholder,
  ariaLabel,
  ariaInvalid = false,
  ariaDescribedBy,
  maxLength,
  disabled = false,
  readOnly = false,
  size = "default",
  mono = false,
  align = "start",
  openOnFocus = true,
  showAllOnFocus = false,
  className = "",
  inputClassName = "",
}: PaperComboboxProps) {
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [typedSinceOpen, setTypedSinceOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const suppressFocusOpenRef = useRef(false);

  const filtered = useMemo(
    () => filterComboboxOptions(options, showAllOnFocus && !typedSinceOpen ? "" : value),
    [options, value, showAllOnFocus, typedSinceOpen],
  );
  const showMenu = open && !disabled && !readOnly && filtered.length > 0;

  useEffect(() => {
    if (disabled || readOnly) {
      setOpen(false);
      setTypedSinceOpen(false);
      setActive(-1);
    }
  }, [disabled, readOnly]);

  const restoreInputFocus = () => {
    const input = anchorRef.current;
    if (!input) return;
    if (typeof document !== "undefined" && document.activeElement !== input) {
      suppressFocusOpenRef.current = true;
      try {
        input.focus();
      } finally {
        suppressFocusOpenRef.current = false;
      }
      return;
    }
    input.focus();
  };

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    setTypedSinceOpen(false);
    setActive(-1);
    if (restoreFocus) restoreInputFocus();
  };

  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLInputElement, HTMLDivElement>(
    showMenu,
    close,
    { align, matchWidth: true },
  );

  const activeIndex = filtered.length ? Math.min(active, filtered.length - 1) : -1;

  useEffect(() => {
    if (showMenu) place();
  }, [showMenu, filtered.length, place]);

  useEffect(() => {
    if (!showMenu || activeIndex < 0) return;
    const node = listRef.current?.children[activeIndex] as HTMLElement | undefined;
    node?.scrollIntoView?.({ block: "nearest" });
  }, [showMenu, activeIndex]);

  const move = (from: number, step: number) => {
    if (!filtered.length) return -1;
    let next = from < 0 ? (step > 0 ? -1 : filtered.length) : from;
    for (let i = 0; i < filtered.length; i += 1) {
      next = (next + step + filtered.length) % filtered.length;
      if (!filtered[next].disabled) return next;
    }
    return from;
  };

  const selectOption = (opt: PaperComboboxOption | undefined) => {
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    onCommit?.(opt.value);
    setOpen(false);
    setTypedSinceOpen(false);
    setActive(-1);
    restoreInputFocus();
  };

  const setPopoverNode = (node: HTMLDivElement | null) => {
    popoverRef.current = node;
    if (popoverElementRef) popoverElementRef.current = node;
  };

  useEffect(() => {
    if (!showMenu && popoverElementRef) {
      popoverElementRef.current = null;
    }
  }, [showMenu, popoverElementRef]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target === anchorRef.current && onInputKeyDown) {
      onInputKeyDown(event as KeyboardEvent<HTMLInputElement>);
      if (event.defaultPrevented) return;
    }
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      if (showMenu) {
        event.preventDefault();
        close(true);
      } else if (open) {
        setOpen(false);
        setTypedSinceOpen(false);
        setActive(-1);
      }
    } else if (event.key === "ArrowDown") {
      if (!filtered.length) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(move(-1, 1));
      } else {
        setActive((idx) => move(idx, 1));
      }
    } else if (event.key === "ArrowUp") {
      if (!filtered.length) return;
      event.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(move(-1, -1));
      } else {
        setActive((idx) => move(idx, -1));
      }
    } else if (event.key === "Enter" || (event.key === " " && event.target !== anchorRef.current)) {
      if (showMenu && activeIndex >= 0 && filtered[activeIndex]) {
        event.preventDefault();
        selectOption(filtered[activeIndex]);
      } else if (event.key === "Enter" && onCommit) {
        event.preventDefault();
        onCommit(value);
        setOpen(false);
        setActive(-1);
      }
    } else if (event.key === "Tab") {
      setOpen(false);
      setActive(-1);
    }
  };

  const inputClasses = ["sp-input", "paper-combobox-input"];
  if (size === "small") inputClasses.push("paper-combobox-input--small");
  if (mono) inputClasses.push("sp-input--mono");
  if (inputClassName) inputClasses.push(inputClassName);

  return (
    <div className={`paper-combobox${className ? ` ${className}` : ""}`}>
      <input
        ref={anchorRef}
        id={id}
        name={name}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showMenu}
        aria-controls={showMenu ? `${baseId}-list` : undefined}
        aria-activedescendant={showMenu && activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid ? "true" : undefined}
        aria-describedby={ariaDescribedBy}
        className={inputClasses.join(" ")}
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        readOnly={readOnly}
        autoComplete="off"
        spellCheck={false}
        onFocus={() => {
          setTypedSinceOpen(false);
          if (suppressFocusOpenRef.current) {
            suppressFocusOpenRef.current = false;
            return;
          }
          if (openOnFocus && !disabled && !readOnly) setOpen(true);
        }}
        onClick={() => {
          if (openOnFocus && !disabled && !readOnly && !open) {
            setTypedSinceOpen(false);
            setOpen(true);
          }
        }}
        onBlur={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && (anchorRef.current?.contains(next) || popoverRef.current?.contains(next))) return;
          if (!showMenu || next !== null) {
            setOpen(false);
            setTypedSinceOpen(false);
            setActive(-1);
          }
          onBlurOutside?.(event);
        }}
        onChange={(event) => {
          onChange(event.target.value);
          if (!disabled && !readOnly) {
            setTypedSinceOpen(true);
            setOpen(true);
            setActive(-1);
          }
        }}
        onKeyDown={onKeyDown}
      />
      {showMenu && (
        <PopoverPortal>
          <div ref={setPopoverNode} className="paper-popover paper-combobox-popover" onKeyDown={onKeyDown}>
            <div
              ref={listRef}
              id={`${baseId}-list`}
              className="paper-select-list"
              role="listbox"
              aria-label={ariaLabel ?? placeholder}
            >
              {filtered.map((opt, index) => {
                const selected = opt.value === value.trim();
                const showLabel = Boolean(opt.label && opt.label !== opt.value);
                const optionAriaLabel = [showLabel ? opt.label : opt.value, showLabel ? opt.value : "", opt.description ?? ""]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <div
                    key={opt.value}
                    id={`${baseId}-opt-${index}`}
                    role="option"
                    tabIndex={-1}
                    className={`paper-select-option paper-combobox-option${index === activeIndex ? " is-active" : ""}`}
                    aria-label={optionAriaLabel}
                    aria-selected={selected}
                    aria-disabled={opt.disabled || undefined}
                    onMouseDown={(event) => event.preventDefault()}
                    onFocus={() => setActive(index)}
                    onPointerEnter={() => setActive(index)}
                    onClick={() => selectOption(opt)}
                  >
                    <span className="paper-select-option-body">
                      <span className="paper-select-option-label">
                        {showLabel ? opt.label : opt.value}
                      </span>
                      {(showLabel || opt.description) && (
                        <span className="paper-select-option-desc">
                          {[showLabel ? opt.value : "", opt.description ?? ""].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
