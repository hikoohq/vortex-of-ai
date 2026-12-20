import { useCallback, useEffect, useState, type ReactNode } from "react";
import { isBrowser } from "../html.js";
import { Button } from "./controls.js";

export interface SubPageShellProps {
  /** 固定返回文案，如 "返回秘书" / "返回工具"（自动前置 ← 图标） */
  backLabel: string;
  onBack: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  /** 页头动作区：首屏至多 1 个主 CTA + 可选 ActionMenu（…） */
  actions?: ReactNode;
  /** 页头下方可选吸顶工具条（如 FilterBar / PaperTabs） */
  toolbar?: ReactNode;
  /** 底部统一 PageSaveBar 槽位（仅脏态/缺项时浮现） */
  saveBar?: ReactNode;
  children: ReactNode;
  className?: string;
}

function readPersistedValue<T extends string>(
  storageKey: string,
  allowedValues: readonly T[],
  defaultValue: T,
): T {
  if (!storageKey || !isBrowser()) return defaultValue;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw && (allowedValues as readonly string[]).includes(raw)) {
      return raw as T;
    }
  } catch {
    // Ignore sandboxed or quota-restricted storage.
  }
  return defaultValue;
}

/** 独立持久化嵌入子视图路由，刷新必还原，绝不改写右侧主书签高亮 */
export function usePersistedSubView<T extends string>(
  storageKey: string,
  allowedValues: readonly T[],
  defaultValue: T,
): [T, (next: T) => void] {
  const [value, setValueState] = useState<T>(() =>
    readPersistedValue(storageKey, allowedValues, defaultValue),
  );

  useEffect(() => {
    setValueState(readPersistedValue(storageKey, allowedValues, defaultValue));
    // Re-read when storageKey changes; allowedValues/defaultValue may be inline literals.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  const setValue = useCallback(
    (next: T) => {
      if (!(allowedValues as readonly string[]).includes(next)) return;
      setValueState(next);
      if (!storageKey || !isBrowser()) return;
      try {
        window.localStorage.setItem(storageKey, next);
      } catch {
        // Ignore storage errors.
      }
    },
    [allowedValues, storageKey],
  );

  return [value, setValue];
}

export function SubPageShell({
  backLabel,
  onBack,
  title,
  subtitle,
  badge,
  actions,
  toolbar,
  saveBar,
  children,
  className = "",
}: SubPageShellProps) {
  return (
    <div className={`sp-subpage${className ? ` ${className}` : ""}`} data-subpage-shell="true">
      <header className="sp-subpage-head">
        <div className="sp-subpage-head-start">
          <Button
            size="small"
            variant="quiet"
            className="sp-subpage-back"
            data-action="subpage-back"
            onClick={onBack}
          >
            <span aria-hidden="true">←</span>
            <span>{backLabel}</span>
          </Button>
          <div className="sp-subpage-heading">
            <div className="sp-subpage-title-row">
              <h1 className="sp-subpage-title">{title}</h1>
              {badge && <span className="sp-subpage-badge">{badge}</span>}
            </div>
            {subtitle && <p className="sp-subpage-subtitle">{subtitle}</p>}
          </div>
        </div>
        {actions && <div className="sp-subpage-actions">{actions}</div>}
      </header>
      {toolbar && <div className="sp-subpage-toolbar">{toolbar}</div>}
      <div className="sp-subpage-body">{children}</div>
      {saveBar && <div className="sp-subpage-footer">{saveBar}</div>}
    </div>
  );
}
