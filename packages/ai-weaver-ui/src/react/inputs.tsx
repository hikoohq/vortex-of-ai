import { useId, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { PaperSelect } from "./paper-select.js";

export function SearchInput({
  value,
  onChange,
  placeholder,
  label,
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  label?: string;
  className?: string;
}) {
  useUiLocale();
  const id = useId();
  const hint = placeholder ?? tr("shared.select.search", "搜索");
  return (
    <label className={`sp-search${className ? ` ${className}` : ""}`} htmlFor={id}>
      <svg className="sp-search-icon" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="10.8" cy="10.8" r="6.3" />
        <path d="m15.4 15.4 4.2 4.2" />
      </svg>
      <span className="sr-only">{label ?? hint}</span>
      <input
        id={id}
        type="search"
        className="sp-input sp-search-input"
        value={value}
        placeholder={hint}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          className="sp-search-clear"
          aria-label={tr("shared.form.clearSearch", "清除搜索")}
          onClick={() => onChange("")}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m7 7 10 10M17 7 7 17" />
          </svg>
        </button>
      )}
    </label>
  );
}

export function Field({
  label,
  htmlFor,
  required = false,
  hint,
  error,
  className = "",
  children,
}: {
  label?: ReactNode;
  htmlFor?: string;
  required?: boolean;
  hint?: ReactNode;
  error?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`sp-field${required ? " is-required" : ""}${className ? ` ${className}` : ""}`}>
      {label && (
        <label className="sp-field-label" htmlFor={htmlFor}>
          {label}
        </label>
      )}
      {children}
      {error ? (
        <p className="sp-field-error">{error}</p>
      ) : hint ? (
        <p className="sp-field-hint">{hint}</p>
      ) : null}
    </div>
  );
}

export interface SelectOptionItem {
  value: string;
  label: string;
  description?: string;
  group?: string;
  disabled?: boolean;
}

export function Select({
  options,
  value,
  onChange,
  placeholder,
  disabled = false,
  id,
  ariaLabel,
  size = "default",
  searchable,
  align = "start",
  className = "",
}: {
  options: readonly SelectOptionItem[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  ariaLabel?: string;
  size?: "default" | "small";
  searchable?: boolean;
  align?: "start" | "end";
  className?: string;
}) {
  const hasMatch = options.some((option) => option.value === value);
  const values = hasMatch ? [value] : value ? [value] : [];
  const allowEmpty = placeholder !== undefined && !options.some((option) => option.value === "");
  return (
    <PaperSelect
      id={id}
      label={ariaLabel ?? placeholder ?? tr("shared.select.choose", "选择")}
      options={options}
      values={values}
      onChange={(next) => onChange(next[0] ?? "")}
      allowEmpty={allowEmpty}
      placeholder={placeholder ?? tr("shared.select.choose", "请选择")}
      size={size}
      block
      hideLabel
      searchable={searchable ?? options.length >= 8}
      align={align}
      disabled={disabled}
      className={className}
    />
  );
}

export function TagList({
  tags,
  max,
  nowrap = false,
  className = "",
}: {
  tags: readonly string[];
  max?: number;
  nowrap?: boolean;
  className?: string;
}) {
  const clean = tags.filter(Boolean);
  if (!clean.length) return null;
  const shown = max !== undefined ? clean.slice(0, Math.max(0, max)) : clean;
  const hidden = clean.length - shown.length;
  return (
    <span className={`sp-tags${nowrap ? " sp-tags--nowrap" : ""}${className ? ` ${className}` : ""}`}>
      {shown.map((tag) => (
        <span className="sp-tag" key={tag} title={tag}>{tag}</span>
      ))}
      {hidden > 0 && (
        <span className="sp-tag sp-tag-more" title={clean.slice(shown.length).join("、")}>
          +{hidden}
        </span>
      )}
    </span>
  );
}

export interface TagEditorProps {
  itemKey: string;
  tags: readonly string[];
  options?: readonly string[];
  creatable?: boolean;
  disabled?: boolean;
  onSave: (tags: string[]) => Promise<void> | void;
  className?: string;
}

export function TagEditor(props: TagEditorProps) {
  return <TagEditorInner key={props.itemKey} {...props} />;
}

function TagEditorInner({
  tags,
  options = [],
  creatable = true,
  disabled = false,
  onSave,
  className = "",
}: TagEditorProps) {
  useUiLocale();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const startEdit = () => {
    setDraft([...tags]);
    setInput("");
    setError("");
    setEditing(true);
  };

  const addTag = (raw: string) => {
    const value = raw.trim();
    if (!value || draft.includes(value)) return;
    setDraft((prev) => [...prev, value]);
    setInput("");
  };

  const removeTag = (target: string) => {
    setDraft((prev) => prev.filter((item) => item !== target));
  };

  const submit = async () => {
    const pending = input.trim();
    const next = pending && creatable && !draft.includes(pending) ? [...draft, pending] : draft;
    setSaving(true);
    setError("");
    try {
      await onSave(next);
      setEditing(false);
      setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("shared.tag.failed", "标签没有保存，请重试。"));
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <div className={`sp-tag-editor${className ? ` ${className}` : ""}`}>
        <div className="sp-tag-editor-view">
          {tags.length ? (
            <TagList tags={tags} />
          ) : (
            <span className="sp-tag-editor-empty">{tr("shared.tag.empty", "还没有标签")}</span>
          )}
          {!disabled && (
            <Button size="small" variant="quiet" onClick={startEdit}>
              {tr("shared.tag.edit", "编辑标签")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  const suggestions = options.filter((opt) => !draft.includes(opt));

  return (
    <div className={`sp-tag-editor${className ? ` ${className}` : ""}`}>
      <div className="sp-tag-editor-form">
        <div className="sp-tags">
          {draft.map((tag) => (
            <span className="sp-tag sp-tag-chip" key={tag}>
              <span>{tag}</span>
              <button
                type="button"
                className="sp-tag-remove"
                aria-label={`移除 ${tag}`}
                onClick={() => removeTag(tag)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        {creatable && (
          <input
            className="sp-input"
            value={input}
            placeholder={tr("shared.tag.placeholder", "选择或输入标签")}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === ",") {
                event.preventDefault();
                addTag(input);
              }
            }}
          />
        )}
        {suggestions.length > 0 && (
          <div className="sp-tags">
            {suggestions.map((opt) => (
              <Button key={opt} size="small" variant="quiet" onClick={() => addTag(opt)}>
                + {opt}
              </Button>
            ))}
          </div>
        )}
        <div className="sp-tag-editor-actions">
          {error && (
            <p className="sp-tag-editor-status" data-tone="error" role="status">
              {error}
            </p>
          )}
          <Button size="small" disabled={saving} onClick={() => setEditing(false)}>
            {tr("shared.tag.cancel", "取消")}
          </Button>
          <Button size="small" variant="primary" busy={saving} onClick={() => void submit()}>
            {tr("shared.tag.save", "保存")}
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface DirectoryPickerFieldProps {
  id?: string;
  name?: string;
  ariaLabel?: string;
  value: string;
  onChange: (path: string) => void;
  onPick?: (path: string) => void;
  onBlur?: () => void;
  pickerDefaultPath?: string;
  title?: string;
  placeholder?: string;
  note?: string;
  invalid?: boolean;
  createDirectory?: boolean;
  chooseLabel?: string;
  disabled?: boolean;
}

export function normalizePastedDirectoryPath(raw: string): string {
  const s = raw.trim();
  return s.length >= 2 && ((s[0] === "\"" && s.at(-1) === "\"") || (s[0] === "'" && s.at(-1) === "'")) ? s.slice(1, -1) : s;
}

const pathStyle = (platform?: string, homeDir?: string): "posix" | "win32" | "any" =>
  platform ? (platform === "win32" ? "win32" : "posix") : homeDir ? (homeDir.startsWith("/") ? "posix" : "win32") : "any";

export function expandDirectoryTilde(raw: string, homeDir?: string, expandBareTilde = false, platform?: string): string {
  if (!homeDir) return raw;
  const base = homeDir.length > 1 ? homeDir.replace(/[\\/]+$/, "") : homeDir;
  if (raw === "~") return expandBareTilde ? base : raw;
  const allowBackslash = pathStyle(platform, homeDir) !== "posix";
  return raw.startsWith("~/") || (allowBackslash && raw.startsWith("~\\")) ? `${base}${raw.slice(1)}` : raw;
}

export function validateDirectoryPathFormat(raw: string, homeDir?: string, platform?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const invalidMsg = () => tr("shared.form.invalidDirectory", "请输入有效的绝对目录路径（例如 /path/to/dir 或 ~/dir）");
  if (/[\0\r\n]/.test(trimmed)) return invalidMsg();
  const style = pathStyle(platform, homeDir);
  const c = expandDirectoryTilde(trimmed, homeDir, true, platform);
  const posixOk = c.startsWith("/") || (!homeDir && (c === "~" || c.startsWith("~/")));
  const winOk = /^[A-Za-z]:[\\/]/.test(c) || c.startsWith("\\\\") || (!homeDir && (c === "~" || c.startsWith("~/") || c.startsWith("~\\")));
  const ok = style === "posix" ? posixOk : style === "win32" ? winOk : (posixOk || winOk);
  return ok ? null : invalidMsg();
}

export function DirectoryPickerField({
  id, name, ariaLabel, value, onChange, onPick, onBlur, pickerDefaultPath, title, placeholder, note,
  invalid = false, createDirectory = false, chooseLabel = "选择目录", disabled = false,
}: DirectoryPickerFieldProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const homeDir = bridge?.homeDir;
  const platform = bridge?.platform;
  const canPick = typeof bridge?.chooseDirectory === "function";
  const [touched, setTouched] = useState(false);

  const formatError = touched ? validateDirectoryPathFormat(value, homeDir, platform) : null;
  const isInvalid = invalid || Boolean(formatError);
  const displayNote = note || formatError || undefined;

  const commitTyped = (raw: string, expandBare = false) => {
    const expanded = expandDirectoryTilde(raw, homeDir, expandBare, platform);
    if (touched && (!expanded.trim() || !validateDirectoryPathFormat(expanded, homeDir, platform))) setTouched(false);
    if (expanded !== value) onChange(expanded);
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = disabled ? "" : event.clipboardData?.getData("text") ?? "";
    if (!pasted) return;
    event.preventDefault();
    const start = event.currentTarget.selectionStart ?? value.length;
    const end = event.currentTarget.selectionEnd ?? value.length;
    const replacingAll = start === 0 && end === value.length;
    const merged = replacingAll
      ? normalizePastedDirectoryPath(pasted)
      : `${value.slice(0, start)}${pasted.replace(/[\r\n]+/g, "")}${value.slice(end)}`;
    commitTyped(merged, replacingAll);
  };

  const handleBlur = () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setTouched(false);
      onBlur?.();
      return;
    }
    const expanded = expandDirectoryTilde(trimmed, homeDir, true, platform);
    if (expanded !== value) onChange(expanded);
    setTouched(true);
    onBlur?.();
  };

  const handlePick = async () => {
    if (!bridge?.chooseDirectory || disabled) return;
    const preferred = pickerDefaultPath?.trim();
    const trimmed = value.trim();
    const rawDefault = preferred || trimmed;
    const chosen = await bridge.chooseDirectory({
      title,
      defaultPath: rawDefault ? expandDirectoryTilde(rawDefault, homeDir, true, platform) : undefined,
      createDirectory,
    }).catch(() => null);
    if (chosen) { setTouched(false); onChange(chosen); onPick?.(chosen); }
  };

  return (
    <div className={`sp-directory${!value ? " is-empty" : ""}${isInvalid ? " is-invalid" : ""}${disabled ? " is-disabled" : ""}`}>
      <svg className="sp-directory-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4.8 5.5h5l2 2h7.4a1.8 1.8 0 0 1 1.8 1.8v7.9a1.8 1.8 0 0 1-1.8 1.8H4.8A1.8 1.8 0 0 1 3 17.2V7.3a1.8 1.8 0 0 1 1.8-1.8Z" />
      </svg>
      <div className="sp-directory-main">
        <input
          id={id} name={name} type="text" className="sp-directory-input" value={value} disabled={disabled}
          aria-label={ariaLabel ?? title} aria-invalid={isInvalid || undefined} title={value || undefined}
          placeholder={placeholder ?? tr("shared.form.noDirectory", "还没有选择文件夹")}
          autoComplete="off" spellCheck={false}
          onChange={(e) => commitTyped(e.target.value, false)}
          onPaste={handlePaste}
          onBlur={handleBlur}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => { if (e.key === "Enter" && value.trim() === "~" && homeDir) commitTyped("~", true); }}
        />
        {displayNote && <span className="sp-directory-note">{displayNote}</span>}
      </div>
      {canPick && <Button size="small" disabled={disabled} onClick={() => void handlePick()}>{chooseLabel}</Button>}
    </div>
  );
}
