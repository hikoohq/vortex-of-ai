import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEventHandler,
  type KeyboardEventHandler,
  type ReactNode,
  type Ref,
} from "react";
import {
  slugifyHikooId,
  validateHikooIdInput,
  type HikooIdValidationResult,
  type SlugifyHikooIdOptions,
} from "../hikoo-id.js";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Field } from "./inputs.js";

export interface ResourceIdFieldProps {
  id?: string;
  name?: string;
  label?: ReactNode;
  value: string;
  onChange: (nextId: string) => void;
  /** 关联的显示名称；未手动编辑 ID 且非只读时自动派生合法 ID。 */
  sourceName?: string;
  /** 纯中文名称的默认前缀，默认 `"item"`。 */
  fallbackPrefix?: string;
  /** 本地已存在 ID 集合，用于实时判重。 */
  existingIds?: ReadonlySet<string> | readonly string[];
  /** 业务侧保留名集合（如成员 `user/system/secretary`、工作区目标 `worktrees/artifacts`）。 */
  reservedIds?: ReadonlySet<string> | readonly string[];
  /** 最小长度（默认 `1`）；市集投稿 slug 传 `3`。 */
  minLength?: number;
  /** 是否允许连字符 `-` 结尾（默认 `true`）；市集投稿 slug 传 `false`。 */
  allowTrailingHyphen?: boolean;
  /** 是否必填。默认 `true`。 */
  required?: boolean;
  /** 编辑态只读：隐藏实时报错，不自动派生。 */
  readOnly?: boolean;
  disabled?: boolean;
  /** 点击提交后设为 `true`，立即暴露必填空值错误。 */
  showEmptyError?: boolean;
  /** 默认合法态提示；不传则展示同源中英文 Hikoo ID 规则（无「下划线」）。 */
  hint?: ReactNode;
  /** 外部/服务端错误（优先于内置校验展示）。 */
  externalError?: ReactNode;
  placeholder?: string;
  /** 可选受控手动态；不传则由组件内部维护，随 `resetKey` 重置。 */
  manual?: boolean;
  onManualChange?: (manual: boolean) => void;
  /** 切换实体或重开弹窗时变更此值，重置内部 touched/manual 状态。 */
  resetKey?: string | number;
  onValidationChange?: (result: HikooIdValidationResult) => void;
  /** 透传键盘事件（如 `workspace-select.tsx` 回车创建 / Esc 关闭）。 */
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  /** 透传失焦事件（在组件内部标记 touched 后触发）。 */
  onBlur?: FocusEventHandler<HTMLInputElement>;
  /** 预留槽位行数（与 `FieldProps` 对齐），默认 `2`；传 `true` 等价 `2`。 */
  reserveMessageSlot?: boolean | 1 | 2;
  inputRef?: Ref<HTMLInputElement>;
  className?: string;
}

const VALID_READONLY_RESULT: HikooIdValidationResult = Object.freeze({
  valid: true,
  code: "ok",
  message: "",
});

function computeInitialManual(
  value: string,
  sourceName: string | undefined,
  slugOpts: SlugifyHikooIdOptions,
): boolean {
  if (sourceName === undefined || !value) return false;
  const expected = slugifyHikooId(sourceName, slugOpts);
  return value !== expected;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export function ResourceIdField({
  id,
  name,
  label,
  value,
  onChange,
  sourceName,
  fallbackPrefix = "item",
  existingIds,
  reservedIds,
  minLength,
  allowTrailingHyphen,
  required = true,
  readOnly = false,
  disabled = false,
  showEmptyError = false,
  hint,
  externalError,
  placeholder,
  manual,
  onManualChange,
  resetKey,
  onValidationChange,
  onKeyDown,
  onBlur,
  reserveMessageSlot = 2,
  inputRef,
  className = "",
}: ResourceIdFieldProps) {
  const locale = useUiLocale();
  const autoId = useId();
  const inputId = id ?? `${autoId}-resource-id`;
  const messageId = `${inputId}-msg`;

  const slugOpts: SlugifyHikooIdOptions = {
    fallbackPrefix,
    existingIds,
    reservedIds,
    minLength,
    allowTrailingHyphen,
  };

  const [trackedResetKey, setTrackedResetKey] = useState(resetKey);
  const [touched, setTouched] = useState(false);
  const [composing, setComposing] = useState(false);
  const [internalManual, setInternalManual] = useState(() =>
    computeInitialManual(value, sourceName, slugOpts),
  );

  if (trackedResetKey !== resetKey) {
    setTrackedResetKey(resetKey);
    setTouched(false);
    setComposing(false);
    setInternalManual(computeInitialManual(value, sourceName, slugOpts));
  }

  const effectiveManual = manual !== undefined ? manual : internalManual;
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = useRef(value);
  valueRef.current = value;
  const existingIdsRef = useRef(existingIds);
  existingIdsRef.current = existingIds;
  const reservedIdsRef = useRef(reservedIds);
  reservedIdsRef.current = reservedIds;
  const onValidationChangeRef = useRef(onValidationChange);
  onValidationChangeRef.current = onValidationChange;

  const setMergedRef = useCallback(
    (node: HTMLInputElement | null) => {
      internalInputRef.current = node;
      assignRef(inputRef, node);
    },
    [inputRef],
  );

  const markManual = useCallback(
    (next: boolean) => {
      if (manual === undefined) {
        setInternalManual(next);
      }
      onManualChange?.(next);
    },
    [manual, onManualChange],
  );

  // Auto-derive valid Hikoo ID from sourceName when not manually overridden and not readOnly.
  useEffect(() => {
    if (readOnly || sourceName === undefined || effectiveManual) return;
    const derived = slugifyHikooId(sourceName, {
      fallbackPrefix,
      existingIds: existingIdsRef.current,
      reservedIds: reservedIdsRef.current,
      minLength,
      allowTrailingHyphen,
    });
    if (derived !== valueRef.current) {
      onChangeRef.current(derived);
    }
  }, [
    readOnly,
    sourceName,
    effectiveManual,
    fallbackPrefix,
    minLength,
    allowTrailingHyphen,
    resetKey,
  ]);

  const result = useMemo<HikooIdValidationResult>(() => {
    void locale;
    if (readOnly) return VALID_READONLY_RESULT;
    return validateHikooIdInput(value, {
      required,
      existingIds,
      reservedIds,
      minLength,
      allowTrailingHyphen,
    });
  }, [locale, readOnly, value, required, existingIds, reservedIds, minLength, allowTrailingHyphen]);

  useEffect(() => {
    onValidationChangeRef.current?.(result);
  }, [result.valid, result.code, result.message, result.suggestion]);

  const shownError: ReactNode = (() => {
    if (externalError) return externalError;
    if (readOnly || composing || result.valid) return undefined;
    if (result.code === "empty" && !touched && !showEmptyError) return undefined;
    return result.message;
  })();

  const effectiveHint: ReactNode = (() => {
    if (hint !== undefined) return hint;
    if (readOnly) return undefined;
    const min = Math.max(1, Math.min(64, Math.floor(minLength ?? 1)));
    if (allowTrailingHyphen === false) {
      return tr(
        "shared.resourceId.defaultHintStrict",
        "{min}–64 位，仅 a–z、0–9、-，首尾须为字母或数字。",
        { min },
      );
    }
    if (min > 1) {
      return tr(
        "shared.resourceId.defaultHintMinLen",
        "{min}–64 位，仅 a–z、0–9、-，以字母或数字开头，避开保留名。",
        { min },
      );
    }
    return tr(
      "shared.resourceId.defaultHint",
      "1–64 位，仅 a–z、0–9、-，以字母或数字开头，避开保留名。",
    );
  })();

  const suggestion = !readOnly && !disabled && !composing ? result.suggestion : undefined;
  const showFix = Boolean(suggestion);
  const hasMessageSlot =
    reserveMessageSlot === true || reserveMessageSlot === 1 || reserveMessageSlot === 2;

  const resolvedLabel =
    label !== undefined ? label : tr("shared.resourceId.defaultLabel", "标识 ID");

  const handleApplySuggestion = () => {
    if (!suggestion || readOnly || disabled) return;
    markManual(true);
    onChange(suggestion);
    const input = internalInputRef.current;
    if (input && typeof input.focus === "function") {
      try {
        input.focus({ preventScroll: true });
      } catch {
        input.focus();
      }
    }
  };

  return (
    <Field
      label={resolvedLabel}
      htmlFor={inputId}
      required={required && !readOnly}
      hint={effectiveHint}
      error={shownError}
      reserveMessageSlot={reserveMessageSlot}
      messageId={hasMessageSlot ? messageId : undefined}
      className={className}
    >
      <div className="sp-id-input-wrap">
        <input
          ref={setMergedRef}
          id={inputId}
          name={name}
          type="text"
          className="sp-input sp-input--mono sp-id-input"
          data-has-fix={showFix ? "true" : undefined}
          value={value}
          readOnly={readOnly}
          disabled={disabled}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          aria-invalid={Boolean(shownError) || undefined}
          aria-describedby={hasMessageSlot ? messageId : undefined}
          aria-required={required && !readOnly ? true : undefined}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => {
            setComposing(false);
            const committed = event.currentTarget.value;
            if (committed !== value) {
              markManual(true);
              onChange(committed);
            }
          }}
          onChange={(event) => {
            if (readOnly) return;
            const next = event.target.value;
            markManual(true);
            if (next === "" && value !== "") {
              setTouched(true);
            }
            onChange(next);
          }}
          onBlur={(event) => {
            if (!readOnly) setTouched(true);
            onBlur?.(event);
          }}
          onKeyDown={onKeyDown}
        />
        {showFix && suggestion && (
          <button
            type="button"
            className="sp-id-fix-btn"
            title={tr("shared.resourceId.fixTitle", "一键修正为「{id}」", { id: suggestion })}
            aria-label={tr("shared.resourceId.fixAria", "修正标识 ID 为 {id}", { id: suggestion })}
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleApplySuggestion}
          >
            {tr("shared.resourceId.fixBtn", "修正")}
          </button>
        )}
      </div>
    </Field>
  );
}
