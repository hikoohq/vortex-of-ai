import { memo, useRef, type KeyboardEvent } from "react";
import type {
  AdapterCapabilitySummary,
  ExecutionPermissionMode,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Notice } from "../controls.js";
import { Field } from "../inputs.js";
import {
  evaluatePermissionModeSupport,
  getSelectablePermissionModes,
  permissionModeLabel,
  resolvePermissionModeKeyNavigation,
} from "./model.js";

export type PermissionModeScope = "seat" | "secretary";

export interface PermissionModeFieldProps {
  idPrefix: string;
  value: ExecutionPermissionMode;
  onChange: (next: ExecutionPermissionMode) => void;
  /** Context scope for field hint & high-privilege warning copy. Defaults to `"seat"`. */
  scope?: PermissionModeScope;
  disabled?: boolean;
  capability?: Pick<AdapterCapabilitySummary, "permissionModes">;
  /** Human-readable engine display name (never raw targetId or harnessId). */
  engineName?: string;
  /**
   * When editing an existing seat or secretary whose explicit `permissionMode` is unset
   * (`undefined`) and runtime is currently inheriting a legacy identity permission, pass that
   * inherited mode here to display a single gentle migration hint.
   */
  legacyInheritedMode?: Exclude<ExecutionPermissionMode, "inherit">;
  /** Slightly tighter padding for compact containers. */
  compact?: boolean;
  /** Whether the `"inherit"` option is shown. Defaults to `true`. */
  allowInherit?: boolean;
}

interface PermissionModeOptionMeta {
  value: ExecutionPermissionMode;
  label: string;
  description: string;
  badge?: string;
  tone?: "default" | "warn";
}

export const PermissionModeField = memo(function PermissionModeField({
  idPrefix,
  value,
  onChange,
  scope = "seat",
  disabled = false,
  capability,
  engineName,
  legacyInheritedMode,
  compact = false,
  allowInherit = true,
}: PermissionModeFieldProps) {
  useUiLocale();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const support = evaluatePermissionModeSupport(value, capability);

  const options: readonly PermissionModeOptionMeta[] = [
    {
      value: "inherit",
      label: tr("shared.identity.perm.inherit", "跟随引擎默认"),
      description: tr(
        "shared.identity.perm.inheritDesc",
        "沿用底层 AI 引擎原本的授权弹窗与默认安全策略。",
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

  const allowedModes = getSelectablePermissionModes(allowInherit);
  const visibleOptions = options.filter((opt) => allowedModes.includes(opt.value));
  const visibleModes = visibleOptions.map((opt) => opt.value);
  const selectedVisibleIndex = visibleOptions.findIndex((opt) => opt.value === value);
  const htmlForMode = selectedVisibleIndex >= 0 ? value : (visibleOptions[0]?.value ?? value);

  const handleKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    const nav = resolvePermissionModeKeyNavigation(visibleModes, index, event.key);
    if (!nav) return;
    event.preventDefault();
    onChange(nav.mode);
    buttonRefs.current[nav.nextIndex]?.focus();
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

  const legacyNoticeText = legacyInheritedMode
    ? tr("shared.perm.legacyHint", "当前沿用旧版身份遗留权限（{mode}），保存后固定", {
        mode: permissionModeLabel(legacyInheritedMode),
      })
    : null;

  const showFullAccessWarn = value === "full-access" && (!support.known || support.supported);
  const resolvedLabel = tr("shared.identity.fieldPermission", "执行权限");
  const resolvedHint =
    scope === "secretary"
      ? tr(
          "shared.perm.fieldSecretaryHint",
          "控制秘书对话会话在底层 AI 引擎中的文件与命令执行授权；变更保存后会自动重启秘书会话生效，秘书自身无法在对话中修改此项。",
        )
      : tr(
          "shared.perm.fieldSeatHint",
          "仅决定本席位新建或重启会话时的执行授权，换绑或降级顶班时权限始终跟随席位；不影响其他席位或 CLI 工作台。",
        );

  return (
    <div
      className={`sp-perm-box${compact ? " is-compact" : ""}`}
      data-permission-field=""
      data-permission-scope={scope}
    >
      <Field label={resolvedLabel} htmlFor={`${idPrefix}-perm-${htmlForMode}`} hint={resolvedHint}>
        <div
          className="sp-perm-grid"
          role="radiogroup"
          aria-label={resolvedLabel}
          aria-disabled={disabled || undefined}
        >
          {visibleOptions.map((opt, index) => {
            const selected = opt.value === value;
            const isTabStop = selectedVisibleIndex >= 0 ? selected : index === 0;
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
                tabIndex={disabled ? -1 : isTabStop ? 0 : -1}
                disabled={disabled}
                data-permission-mode={opt.value}
                data-tone={opt.tone === "warn" ? "warn" : undefined}
                className={`sp-perm-card${selected ? " is-selected" : ""}`}
                onClick={() => {
                  if (!disabled && opt.value !== value) onChange(opt.value);
                }}
                onKeyDown={(event) => handleKeyDown(index, event)}
              >
                <span className="sp-perm-radio" aria-hidden="true">
                  <span className="sp-perm-dot" />
                </span>
                <span className="sp-perm-copy">
                  <span className="sp-perm-head">
                    <span className="sp-perm-title">{opt.label}</span>
                    {opt.badge && <span className="sp-perm-badge">{opt.badge}</span>}
                  </span>
                  <span className="sp-perm-desc">{opt.description}</span>
                </span>
              </button>
            );
          })}
        </div>
      </Field>

      {(legacyNoticeText || showFullAccessWarn || fallbackNotice) && (
        <div className="sp-perm-notices" aria-live="polite">
          {legacyNoticeText && (
            <div data-legacy-permission-hint="">
              <Notice tone="info" text={legacyNoticeText} />
            </div>
          )}
          {showFullAccessWarn && (
            <Notice
              tone="warn"
              title={tr("shared.identity.perm.fullAccessWarnTitle", "完全自主执行提示")}
              text={
                scope === "secretary"
                  ? tr(
                      "shared.perm.fullAccessWarnSecretaryText",
                      "以该权限启动秘书会话时将跳过底层引擎权限弹窗，可直接读写文件并执行终端命令。建议仅在充分信任且配合审批模式管控时开启；市场导出时不会包含本机此项。",
                    )
                  : tr(
                      "shared.identity.perm.fullAccessWarnText",
                      "以该权限启动本席位会话时将跳过权限确认弹窗，可直接修改文件并执行终端命令。建议仅授予可信施工或发版席位，并优先配合工作区沙箱使用。",
                    )
              }
            />
          )}
          {fallbackNotice && <Notice tone={fallbackNotice.tone} text={fallbackNotice.text} />}
        </div>
      )}
    </div>
  );
});
