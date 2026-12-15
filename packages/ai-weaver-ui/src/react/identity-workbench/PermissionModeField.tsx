import { memo, useRef, type KeyboardEvent } from "react";
import {
  IDENTITY_PERMISSION_MODES,
  type AdapterCapabilitySummary,
  type IdentityPermissionMode,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Notice } from "../controls.js";
import { Field } from "../inputs.js";
import { evaluateIdentityPermissionSupport, permissionModeLabel } from "./model.js";

export interface PermissionModeFieldProps {
  idPrefix: string;
  value: IdentityPermissionMode;
  onChange: (next: IdentityPermissionMode) => void;
  disabled?: boolean;
  capability?: Pick<AdapterCapabilitySummary, "permissionModes">;
  engineName?: string;
}

interface PermissionModeOptionMeta {
  value: IdentityPermissionMode;
  label: string;
  description: string;
  badge?: string;
  tone?: "default" | "warn";
}

export const PermissionModeField = memo(function PermissionModeField({
  idPrefix,
  value,
  onChange,
  disabled = false,
  capability,
  engineName,
}: PermissionModeFieldProps) {
  useUiLocale();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const support = evaluateIdentityPermissionSupport(value, capability);

  const options: readonly PermissionModeOptionMeta[] = [
    {
      value: "inherit",
      label: tr("shared.identity.perm.inherit", "跟随引擎默认"),
      description: tr(
        "shared.identity.perm.inheritDesc",
        "沿用基类工具原本的授权弹窗与默认安全策略。",
      ),
    },
    {
      value: "read-only",
      label: tr("shared.identity.perm.readOnly", "只读分析"),
      description: tr(
        "shared.identity.perm.readOnlyDesc",
        "引擎层仅读取与分析代码，不直接修改工作区文件（已挂载的 MCP 等外部工具仍按自身权限运行）。",
      ),
    },
    {
      value: "edits",
      label: tr("shared.identity.perm.edits", "允许改文件"),
      description: tr(
        "shared.identity.perm.editsDesc",
        "自动放行工作区内文件读写，敏感命令仍按引擎规则确认。",
      ),
    },
    {
      value: "full-access",
      label: tr("shared.identity.perm.fullAccess", "完全自主执行"),
      description: tr(
        "shared.identity.perm.fullAccessDesc",
        "跳过授权弹窗，允许直接修改文件并执行终端命令。",
      ),
      badge: tr("shared.identity.perm.highPrivilegeBadge", "高权限"),
      tone: "warn",
    },
  ];

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % IDENTITY_PERMISSION_MODES.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (index - 1 + IDENTITY_PERMISSION_MODES.length) % IDENTITY_PERMISSION_MODES.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = IDENTITY_PERMISSION_MODES.length - 1;
    }
    if (nextIndex < 0) return;
    event.preventDefault();
    const nextMode = IDENTITY_PERMISSION_MODES[nextIndex];
    if (nextMode) {
      onChange(nextMode);
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  const displayEngine = engineName?.trim() || tr("shared.identity.perm.currentEngine", "当前引擎");
  const unsupported = support.known && !support.supported;
  const fallbackNotice: { tone: "warn" | "info"; text: string } | null = unsupported
    ? value === "read-only"
      ? {
          tone: "warn",
          text: tr(
            "shared.identity.perm.fallbackReadOnly",
            "注意：{engine} 不支持只读模式，启动后将按引擎默认权限运行，可能修改工作区文件。",
            { engine: displayEngine },
          ),
        }
      : support.supportedModes.length > 0
        ? {
            tone: "info",
            text: tr(
              "shared.identity.perm.fallbackPartial",
              "{engine} 当前仅支持「{supported}」；你选择的「{selected}」不会生效，启动后将按引擎默认权限运行。",
              {
                engine: displayEngine,
                supported: support.supportedModes.map((m) => permissionModeLabel(m)).join(" / "),
                selected: permissionModeLabel(value),
              },
            ),
          }
        : {
            tone: "info",
            text: tr(
              "shared.identity.perm.fallbackNone",
              "{engine} 暂不支持切换执行权限；保存后启动仍按引擎默认权限运行。",
              { engine: displayEngine },
            ),
          }
    : null;
  const showFullAccessWarn = value === "full-access" && (!support.known || support.supported);

  return (
    <div className="sp-idw-perm-box" data-permission-field="">
      <Field
        label={tr("shared.identity.fieldPermission", "执行权限")}
        htmlFor={`${idPrefix}-perm-${value}`}
        hint={tr(
          "shared.identity.fieldPermissionHint",
          "仅决定此身份新建或重启会话时的执行授权；不会影响其他身份或正在运行的会话。",
        )}
      >
        <div
          className="sp-idw-perm-grid"
          role="radiogroup"
          aria-label={tr("shared.identity.fieldPermission", "执行权限")}
          aria-disabled={disabled || undefined}
        >
          {options.map((opt, index) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  buttonRefs.current[index] = el;
                }}
                id={`${idPrefix}-perm-${opt.value}`}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={disabled ? -1 : selected ? 0 : -1}
                disabled={disabled}
                data-permission-mode={opt.value}
                data-tone={opt.tone === "warn" ? "warn" : undefined}
                className={`sp-idw-perm-card${selected ? " is-selected" : ""}`}
                onClick={() => {
                  if (!disabled && opt.value !== value) onChange(opt.value);
                }}
                onKeyDown={(event) => handleKeyDown(index, event)}
              >
                <span className="sp-idw-perm-radio" aria-hidden="true">
                  <span className="sp-idw-perm-dot" />
                </span>
                <span className="sp-idw-perm-copy">
                  <span className="sp-idw-perm-head">
                    <span className="sp-idw-perm-title">{opt.label}</span>
                    {opt.badge && <span className="sp-idw-perm-badge">{opt.badge}</span>}
                  </span>
                  <span className="sp-idw-perm-desc">{opt.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Field>

      {(showFullAccessWarn || fallbackNotice) && (
        <div className="sp-idw-perm-notices" aria-live="polite">
          {showFullAccessWarn && (
            <Notice
              tone="warn"
              title={tr("shared.identity.perm.fullAccessWarnTitle", "完全自主执行提示")}
              text={tr(
                "shared.identity.perm.fullAccessWarnText",
                "以该权限启动会话时将跳过权限确认弹窗，可直接修改文件并执行终端命令。建议仅授予可信施工或发版身份，并优先配合工作区沙箱使用；市场导出时会自动剥离此项。",
              )}
            />
          )}
          {fallbackNotice && <Notice tone={fallbackNotice.tone} text={fallbackNotice.text} />}
        </div>
      )}
    </div>
  );
});
