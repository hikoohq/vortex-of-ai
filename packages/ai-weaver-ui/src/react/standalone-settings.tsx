import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  DEFAULT_WORKSPACES_DIR_NAME,
  defaultWorkspacesDirPath,
  resolveDefaultWorkspacesDir,
  sanitizeUiZoom,
  supportsEmbeddedTerminal,
  UI_ZOOM_LEVELS,
  type AiContextBadgeIcon,
  type DefaultTerminalApp,
  type TerminalAppsResult,
  type TranscriptLayout,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { sound } from "../sound.js";
import { AiContextBadgeIconGlyph, normalizeAiContextBadgeIcon } from "./ai-context-indicator.js";
import { useUiBridge, useUiPreferences } from "./bridge.js";
import { Button } from "./controls.js";
import { AdvancedSection, type AdvancedSummaryItem } from "./advanced-section.js";
import { formatDefaultWorkspacesDirReason, formatVortexError } from "./errors.js";
import { HelpTip } from "./help-tip.js";
import { DirectoryPickerField } from "./inputs.js";
import { AutoSaveBadge, PageSaveBar, usePageDraftState } from "./page-save-bar.js";
import { usePaperToast } from "./paper-toast.js";
import type { TabDissolveMode } from "./tab-dissolve.js";

export function formatDefaultWorkspacesDirError(err: unknown, zh: boolean): string {
  const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason;
  const fromReason = formatDefaultWorkspacesDirReason(reason, zh);
  if (fromReason) return fromReason;
  return formatVortexError(err);
}

export interface DefaultWorkspacesDirDraftState {
  draft: string;
  setDraft: (next: string) => void;
  effectiveDir: string;
  defaultDisplay: string;
  defaultHintLabel: string;
  isCustom: boolean;
  dirty: boolean;
  saving: boolean;
  errorText: string | null;
  changeToken: string;
  heading: string;
  save: () => Promise<void>;
  reset: () => void;
}

export function useDefaultWorkspacesDirDraft(): DefaultWorkspacesDirDraftState {
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const homeDir = bridge?.homeDir;
  const platform = bridge?.platform;
  const isWin = platform === "win32";

  const configured = preferences.defaultWorkspacesDir?.trim() ?? "";
  const isCustom = Boolean(configured);
  const defaultHintLabel = isWin
    ? `%USERPROFILE%\\${DEFAULT_WORKSPACES_DIR_NAME}`
    : `~/${DEFAULT_WORKSPACES_DIR_NAME}`;
  const defaultDisplay = homeDir ? defaultWorkspacesDirPath(homeDir, platform) : defaultHintLabel;
  const effectiveDir = resolveDefaultWorkspacesDir(configured || undefined, homeDir, platform);

  const pageDraft = usePageDraftState(effectiveDir, {
    isEqual: (a, b) => a.trim() === b.trim(),
  });
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    setErrorText(null);
  }, [effectiveDir]);

  const setDraft = useCallback(
    (next: string) => {
      pageDraft.setDraft(next);
      setErrorText(null);
    },
    [pageDraft],
  );

  const reset = useCallback(() => {
    pageDraft.reset();
    setErrorText(null);
  }, [pageDraft]);

  const save = useCallback(async () => {
    if (saving) return;
    const nextRaw = pageDraft.draft.trim();
    if (!nextRaw && !isCustom) {
      pageDraft.replace(effectiveDir);
      setErrorText(null);
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      const updated = await setPreferences({ defaultWorkspacesDir: nextRaw } satisfies Partial<UiPreferences>);
      const nextEffective = resolveDefaultWorkspacesDir(updated.defaultWorkspacesDir, homeDir, platform);
      pageDraft.replace(nextEffective);
      toast.push({
        tone: "ok",
        text: nextRaw
          ? t("默认工作区目录已保存。", "Default workspaces folder saved.")
          : t("已恢复系统默认目录。", "Restored default folder."),
      });
    } catch (err) {
      const msg = formatDefaultWorkspacesDirError(err, zh);
      setErrorText(msg);
      toast.push({ tone: "error", text: msg });
    } finally {
      setSaving(false);
    }
  }, [effectiveDir, homeDir, isCustom, pageDraft, platform, saving, setPreferences, toast, zh]);

  return {
    draft: pageDraft.draft,
    setDraft,
    effectiveDir,
    defaultDisplay,
    defaultHintLabel,
    isCustom,
    dirty: pageDraft.dirty,
    saving,
    errorText,
    changeToken: `${pageDraft.changeToken}:${pageDraft.draft}`,
    heading: t("默认工作区目录", "Default Workspaces Folder"),
    save,
    reset,
  };
}

export interface DefaultWorkspacesDirSettingRowProps {
  /** Controlled page-level draft state; when omitted, mounts a local PageSaveBar below the row. */
  draft?: DefaultWorkspacesDirDraftState;
}

export function DefaultWorkspacesDirSettingRow({ draft: controlledDraft }: DefaultWorkspacesDirSettingRowProps = {}) {
  const { preferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const internalDraft = useDefaultWorkspacesDirDraft();
  const state = controlledDraft ?? internalDraft;
  const { effectiveDir, defaultDisplay, defaultHintLabel, isCustom, saving, errorText } = state;

  const badgeText = isCustom
    ? t("自定义", "Custom")
    : effectiveDir !== defaultHintLabel
      ? t(`默认 · ${defaultHintLabel}`, `Default · ${defaultHintLabel}`)
      : t("默认", "Default");

  const rowNode = (
    <div className="paper-settings-row" data-setting-row="defaultWorkspacesDir">
      <div className="paper-settings-heading-row">
        <h2>{state.heading}</h2>
        <HelpTip
          fieldLabel={state.heading}
          content={t(
            "新建工作区与项目组默认在此建子目录，原始 Git 仓库保持原位；改后点底部保存生效，清空保存可恢复默认。",
            "New workspaces and groups create subfolders here while original Git repos stay in place. Click Save below to apply, or clear and save to restore default.",
          )}
        />
      </div>
      <fieldset>
        <div className="sp-wsdir-summary">
          <span
            className={`sp-tag sp-wsdir-badge${isCustom ? " is-custom" : ""}`}
            data-wsdir-mode={isCustom ? "custom" : "default"}
          >
            {badgeText}
          </span>
          <code className="sp-wsdir-current" title={effectiveDir}>
            {effectiveDir}
          </code>
        </div>
        <div className="sp-wsdir-control">
          <DirectoryPickerField
            id="sp-setting-default-workspaces-dir"
            ariaLabel={state.heading}
            value={state.draft}
            placeholder={defaultDisplay}
            title={t("选择默认工作区目录", "Choose Default Workspaces Folder")}
            chooseLabel={t("选择目录…", "Choose folder…")}
            createDirectory
            disabled={saving}
            invalid={Boolean(errorText)}
            onChange={state.setDraft}
            onPick={state.setDraft}
          />
        </div>
      </fieldset>
    </div>
  );

  if (controlledDraft) return rowNode;

  return (
    <div className="sp-wsdir-standalone">
      {rowNode}
      <PageSaveBar
        mode="edit"
        dirty={state.dirty}
        saving={state.saving}
        dirtySections={state.dirty ? [{ id: "default-workspaces-dir", label: state.heading }] : undefined}
        errorText={state.errorText}
        changeToken={state.changeToken}
        onSave={() => void state.save()}
        onReset={state.reset}
      />
    </div>
  );
}

export function DefaultTerminalSettingRow() {
  const bridge = useUiBridge();
  const { preferences, setPreferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [apps, setApps] = useState<TerminalAppsResult["apps"]>([]);
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() => supportsEmbeddedTerminal(bridge?.platform));
  const [embeddedUnavailableReason, setEmbeddedUnavailableReason] = useState<string | undefined>(undefined);

  const current: DefaultTerminalApp = preferences.defaultTerminalApp ?? "cli-workbench";

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<TerminalAppsResult>("locations.terminalApps", {})
      .then((res) => {
        if (!alive) return;
        if (Array.isArray(res?.apps)) setApps(res.apps);
        if (typeof res?.embeddedSupported === "boolean") setEmbeddedSupported(res.embeddedSupported);
        setEmbeddedUnavailableReason(
          typeof res?.embeddedUnavailableReason === "string" && res.embeddedUnavailableReason.trim()
            ? res.embeddedUnavailableReason.trim()
            : undefined,
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge]);

  const handleSelect = (nextValue: DefaultTerminalApp) => {
    void setPreferences({ defaultTerminalApp: nextValue } satisfies Partial<UiPreferences>);
  };

  const hasLaunchableExternal = apps.some((app) => app.launchable);
  const workbenchOption: { value: DefaultTerminalApp; title: string; desc?: string; disabled: boolean } = embeddedSupported
    ? {
        value: "cli-workbench",
        title: t("内置 CLI 组（主工作台，默认）", "Built-in CLI Groups (Main Workbench, default)"),
        disabled: false,
      }
    : {
        value: "cli-workbench",
        title: t("内置 CLI 组（当前环境不可用）", "Built-in CLI Groups (Unavailable)"),
        desc:
          embeddedUnavailableReason ||
          t(
            "当前系统环境无法启用内置终端，将自动使用外部终端（Windows Terminal / PowerShell）。",
            "Built-in terminal is unavailable in this environment; external terminals (Windows Terminal / PowerShell) are used instead.",
          ),
        disabled: true,
      };
  const externalOptions: Array<{ value: DefaultTerminalApp; title: string; desc?: string; disabled: boolean }> = [
    ...(hasLaunchableExternal
      ? [
          {
            value: "auto" as const,
            title: embeddedSupported
              ? t("自动检测外部终端", "Auto-detect external terminal")
              : t("自动检测外部终端（推荐）", "Auto-detect external terminal (Recommended)"),
            disabled: false,
          },
        ]
      : []),
    ...apps.map((app) => {
      const displayName =
        app.id === "terminal" && bridge?.platform === "darwin"
          ? t("系统 Terminal (Terminal.app)", "Terminal.app (System)")
          : app.name;
      return {
        value: app.id,
        title: app.launchable
          ? displayName
          : `${displayName} ${t("（暂不支持隔离命令直启）", "(Isolated launch unsupported)")}`,
        desc: app.launchable
          ? undefined
          : t(
              "暂不支持以隔离环境参数直接拉起 AI CLI。",
              "Does not support isolated CLI command launch directly.",
            ),
        disabled: !app.launchable,
      };
    }),
  ];
  const options = embeddedSupported ? [workbenchOption, ...externalOptions] : [...externalOptions, workbenchOption];
  const effectiveCurrent: DefaultTerminalApp =
    !embeddedSupported && current === "cli-workbench" && hasLaunchableExternal ? "auto" : current;
  const statusNote = !embeddedSupported && !hasLaunchableExternal
    ? t(
        "当前环境无法启用内置终端，且未检测到可用的 Windows Terminal 或 PowerShell，安装后将自动出现在此列表。",
        "Built-in terminal is unavailable and no launchable Windows Terminal or PowerShell was detected yet. Install one to use external terminal launches.",
      )
    : !embeddedSupported && current === "cli-workbench"
      ? t(
          "当前系统环境无法启用内置终端，已自动使用外部终端（Windows Terminal / PowerShell）。",
          "Built-in terminal is unavailable in this environment; external terminals (Windows Terminal / PowerShell) are used automatically.",
        )
      : null;

  const terminalHeading = t("默认启动终端", "Default Launch Terminal");

  return (
    <div className="paper-settings-row" data-setting-row="defaultTerminalApp">
      <div className="paper-settings-heading-row">
        <h2>{terminalHeading}</h2>
      </div>
      <fieldset>
        {options.map((opt) => (
          <label key={opt.value} className={opt.disabled ? "is-disabled" : undefined}>
            <input
              type="radio"
              name="sp-setting-defaultTerminalApp"
              value={opt.value}
              checked={effectiveCurrent === opt.value}
              disabled={opt.disabled}
              onChange={() => handleSelect(opt.value)}
            />
            <span>
              <strong>{opt.title}</strong>
            </span>
            {opt.desc && <small>{opt.desc}</small>}
          </label>
        ))}
        {statusNote && <p className="paper-settings-status">{statusNote}</p>}
      </fieldset>
    </div>
  );
}

export function QuotaAutoRefreshSettingRow() {
  const { preferences, setPreferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const enabled = preferences.quotaAutoRefresh !== false;
  const heading = t("自动刷新剩余额度", "Auto-Refresh Quota");

  return (
    <div className="paper-settings-row" data-setting-row="quotaAutoRefresh">
      <div className="paper-settings-heading-row">
        <h2>{heading}</h2>
        <HelpTip
          fieldLabel={heading}
          content={t(
            "页面可见时后台静默刷新：离线引擎每 60s，在线引擎与网关每 5m；隐藏自动暂停，关闭后仅手动刷新。",
            "Refreshes silently while visible: 60s for local offline engines, 5m for online engines and gateways. Pauses in background; when off, refresh manually.",
          )}
        />
      </div>
      <fieldset>
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => void setPreferences({ quotaAutoRefresh: event.target.checked })}
          />
          <span>
            <strong>
              {t("页面可见时自动刷新剩余额度", "Auto-refresh remaining quota while visible")}
            </strong>
          </span>
        </label>
      </fieldset>
    </div>
  );
}

export interface StandaloneSettingsPanelProps {
  className?: string;
  /** Host-only: renders the Classic Book / Borderless high-efficiency window frame toggle. */
  showWindowFrame?: boolean;
  /** Host-only: renders the bottom-right floating feedback orb toggle. */
  showFeedbackOrb?: boolean;
  /** Render the global quota auto-refresh toggle row (default true for standalone windows). */
  showQuotaAutoRefresh?: boolean;
  /** Render the global default workspaces directory row (default true for standalone windows). */
  showDefaultWorkspacesDir?: boolean;
  /** Render the global default launch terminal selector (default true for standalone windows). */
  showDefaultTerminal?: boolean;
  /** Render an AutoSaveBadge header when this panel contains only instant-apply preferences. */
  showAutoSaveBadge?: boolean;
  /** Optional plugin-specific preference sections rendered below shared appearance settings. */
  children?: ReactNode;
}

interface SettingOption {
  value: string;
  checked: boolean;
  title: ReactNode;
}

interface SettingRow {
  name: "theme" | "windowFrame" | "feedbackOrb" | "density" | "uiZoom" | "transcriptLayout" | "aiContextBadgeIcon" | "locale" | "motion" | "sound" | "tabTransition" | "confirmBeforeSave";
  heading: string;
  helpTip?: string;
  note?: string;
  extra?: ReactNode;
  options: readonly SettingOption[];
}

function isZh(locale?: string): boolean {
  return !locale || locale.toLowerCase().startsWith("zh");
}

/**
 * Shared Appearance & Feel settings panel for standalone plugin windows'
 * right-zone `设置` Tab and the host shell's `设置 → 外观与手感` Tab.
 * Deliberately omits host-only preferences (e.g. startup landing page) unless
 * explicitly enabled (such as `showWindowFrame` in the host shell) and omits
 * top-level `<h1>` chrome so `PaperTabs` stays flush with the paper edge.
 */
export function StandaloneSettingsPanel({
  className = "",
  showWindowFrame = false,
  showFeedbackOrb = false,
  showQuotaAutoRefresh = true,
  showDefaultWorkspacesDir = true,
  showDefaultTerminal = true,
  showAutoSaveBadge = false,
  children,
}: StandaloneSettingsPanelProps) {
  const { preferences, setPreferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const tabTransition: TabDissolveMode = preferences.tabTransition ?? "partition";
  const uiZoom = sanitizeUiZoom(preferences.uiZoom);
  const windowFrame = preferences.windowFrame === "borderless" ? "borderless" : "book";
  const transcriptLayout: TranscriptLayout = preferences.transcriptLayout === "editorial" ? "editorial" : "bubble";
  const aiContextBadgeIcon: AiContextBadgeIcon = normalizeAiContextBadgeIcon(preferences.aiContextBadgeIcon);
  const soundEnabled = preferences.sound === true;
  const wsDirDraft = useDefaultWorkspacesDirDraft();

  const primaryRows: readonly SettingRow[] = [
    {
      name: "theme",
      heading: t("书页明暗", "Theme"),
      options: [
        { value: "day", checked: preferences.theme === "day", title: t("日间羊皮纸", "Day parchment") },
        { value: "night", checked: preferences.theme === "night", title: t("夜间靛墨", "Night indigo") },
        { value: "system", checked: preferences.theme === "system", title: t("跟随系统", "Follow system") },
      ],
    },
    {
      name: "density",
      heading: t("排版密度", "Density"),
      options: [
        { value: "compact", checked: preferences.density === "compact", title: t("紧凑工作台", "Compact") },
        { value: "comfortable", checked: preferences.density === "comfortable", title: t("宽松书页", "Comfortable") },
      ],
    },
    {
      name: "uiZoom",
      heading: t("界面缩放", "Interface Zoom"),
      helpTip: t(
        "将整个 Hikoo 界面（主窗口、插件页与浮层）等比缩放，也可以使用 ⌘ / Ctrl + = / - / 0 调整。",
        "Scales the entire Hikoo interface (host window, plugin pages and overlays). You can also use Cmd/Ctrl + = / - / 0.",
      ),
      options: UI_ZOOM_LEVELS.map((level) => ({
        value: String(level),
        checked: uiZoom === level,
        title: `${Math.round(level * 100)}%${level === 1 ? t("（默认）", " (default)") : ""}`,
      })),
    },
    {
      name: "locale",
      heading: t("界面语言", "Language"),
      options: [
        { value: "zh-CN", checked: zh, title: "简体中文" },
        { value: "en", checked: !zh, title: "English" },
      ],
    },
    {
      name: "transcriptLayout",
      heading: t("对话排版", "Transcript Layout"),
      options: [
        { value: "bubble", checked: transcriptLayout === "bubble", title: t("聊天气泡（默认）", "Chat bubbles (default)") },
        { value: "editorial", checked: transcriptLayout === "editorial", title: t("AI 对话流（宽版阅读）", "AI editorial stream") },
      ],
    },
    ...(showWindowFrame
      ? [
          {
            name: "windowFrame" as const,
            heading: t("主窗口边框", "Window Frame"),
            options: [
              { value: "book", checked: windowFrame === "book", title: t("经典书阁（默认）", "Classic book (default)") },
              { value: "borderless", checked: windowFrame === "borderless", title: t("简洁无边框（高屏效）", "Borderless") },
            ],
          },
        ]
      : []),
  ];

  const advancedRows: readonly SettingRow[] = [
    {
      name: "aiContextBadgeIcon",
      heading: t("AI 上下文字段标记", "AI Context Badge"),
      helpTip: t(
        "在进入模型提示词或工具定义的输入项旁展示图标标记，帮助识别 AI 可见字段。",
        "Marks form fields whose values are sent into AI prompts or tool definitions.",
      ),
      options: (() => {
        const iconTitle = (icon: Exclude<AiContextBadgeIcon, "off">, label: string) => (
          <span className="sp-ai-ctx-preview">
            <span className="sp-ai-ctx-preview-chip" aria-hidden="true">
              <AiContextBadgeIconGlyph icon={icon} />
            </span>
            <span>{label}</span>
          </span>
        );
        return [
          { value: "spark", checked: aiContextBadgeIcon === "spark", title: iconTitle("spark", t("星芒（默认）", "Spark (default)")) },
          { value: "bot", checked: aiContextBadgeIcon === "bot", title: iconTitle("bot", t("小机器人", "Bot")) },
          { value: "eye", checked: aiContextBadgeIcon === "eye", title: iconTitle("eye", t("注视之眼", "Eye")) },
          { value: "brain", checked: aiContextBadgeIcon === "brain", title: iconTitle("brain", t("思维脑图", "Brain")) },
          { value: "off", checked: aiContextBadgeIcon === "off", title: t("隐藏标记", "Off") },
        ];
      })(),
    },
    {
      name: "motion",
      heading: t("界面动效", "Motion"),
      options: [
        { value: "system", checked: preferences.motion !== "reduced", title: t("标准（跟随系统）", "Standard (follow system)") },
        { value: "reduced", checked: preferences.motion === "reduced", title: t("减弱动效", "Reduced motion") },
      ],
    },
    {
      name: "sound",
      heading: t("提示微音效", "Micro-Sounds"),
      helpTip: t(
        "仅在安装、发布、合并、删除与任务完成等关键瞬间播放柔和本地微音。",
        "Plays subtle local tactile cues on key milestones like install, publish, delete, or task completion.",
      ),
      options: [
        { value: "off", checked: !soundEnabled, title: t("关闭（默认）", "Off (default)") },
        { value: "on", checked: soundEnabled, title: t("开启", "On") },
      ],
      extra: (
        <div className="sp-settings-sound-actions">
          <Button size="small" onClick={() => sound.preview("stamp")}>
            {t("试听", "Preview")}
          </Button>
        </div>
      ),
    },
    {
      name: "tabTransition",
      heading: t("页签切换动效", "Tab Transition"),
      note:
        preferences.motion === "reduced"
          ? t("已开启减弱动效，当前自动暂停溶解过渡。", "Reduced motion is active; transitions are paused.")
          : undefined,
      options: [
        { value: "partition", checked: tabTransition === "partition", title: t("分区溶解（默认）", "Partition (default)") },
        { value: "focusEdge", checked: tabTransition === "focusEdge", title: t("焦边溶解", "Focus-edge") },
        { value: "none", checked: tabTransition === "none", title: t("无动效", "None") },
      ],
    },
    {
      name: "confirmBeforeSave",
      heading: t("保存前二次确认", "Two-Click Save"),
      helpTip: t(
        "开启后首次点「保存」先进入确认态，再点一次落盘，防止误触提交。",
        "When enabled, the first click arms Save and a second click commits changes.",
      ),
      options: [
        { value: "off", checked: preferences.confirmBeforeSave !== true, title: t("单击立即保存（默认）", "Single-click (default)") },
        { value: "on", checked: preferences.confirmBeforeSave === true, title: t("保存前再次确认", "Confirm before save") },
      ],
    },
    ...(showFeedbackOrb
      ? [
          {
            name: "feedbackOrb" as const,
            heading: t("书签栏「提反馈」入口", "Rail Feedback Shortcut"),
            helpTip: t(
              "隐藏后仍可从右侧「反馈」书签进入完整问题反馈页。",
              "Even when hidden, the full Feedback page remains available via the Feedback bookmark.",
            ),
            options: [
              { value: "on", checked: preferences.feedbackOrb !== false, title: t("显示（默认）", "Show (default)") },
              { value: "off", checked: preferences.feedbackOrb === false, title: t("隐藏", "Hide") },
            ],
          },
        ]
      : []),
  ];

  const advancedSummary: AdvancedSummaryItem[] = [];
  if (aiContextBadgeIcon !== "spark") {
    advancedSummary.push({
      key: "aiBadge",
      label: aiContextBadgeIcon === "off" ? t("标记隐藏", "No AI badge") : t("自定义标记", "Custom badge"),
    });
  }
  if (preferences.motion === "reduced") {
    advancedSummary.push({ key: "motion", label: t("减弱动效", "Reduced motion") });
  }
  if (soundEnabled) {
    advancedSummary.push({ key: "sound", label: t("微音效开", "Sound on") });
  }
  if (tabTransition !== "partition") {
    advancedSummary.push({
      key: "tabFx",
      label: tabTransition === "none" ? t("无页签动效", "No tab FX") : t("焦边溶解", "Focus dissolve"),
    });
  }
  if (preferences.confirmBeforeSave === true) {
    advancedSummary.push({ key: "confirmSave", label: t("二次确认", "2-click save") });
  }
  if (showFeedbackOrb && preferences.feedbackOrb === false) {
    advancedSummary.push({ key: "feedbackOrb", label: t("反馈隐藏", "Feedback hidden") });
  }
  if (showQuotaAutoRefresh && preferences.quotaAutoRefresh === false) {
    advancedSummary.push({ key: "quotaRefresh", label: t("额度手动", "Manual quota") });
  }
  if (showDefaultTerminal && preferences.defaultTerminalApp && preferences.defaultTerminalApp !== "cli-workbench") {
    advancedSummary.push({ key: "terminal", label: t("自定终端", "Custom terminal") });
  }

  const renderSettingRow = (row: SettingRow) => (
    <div className="paper-settings-row" key={row.name} data-setting-row={row.name}>
      <div className="paper-settings-heading-row">
        <h2>{row.heading}</h2>
        {row.helpTip && <HelpTip fieldLabel={row.heading} content={row.helpTip} />}
      </div>
      <fieldset className="paper-settings-options-inline">
        {row.options.map((opt) => (
          <label key={opt.value}>
            <input
              type="radio"
              name={`sp-setting-${row.name}`}
              value={opt.value}
              checked={opt.checked}
              onChange={() => handleRowChange(row.name, opt.value)}
            />
            <span>
              <strong>{opt.title}</strong>
            </span>
          </label>
        ))}
        {row.extra}
        {row.note && <p className="paper-settings-status">{row.note}</p>}
      </fieldset>
    </div>
  );

  const handleRowChange = (name: SettingRow["name"], value: string) => {
    if (name === "sound") {
      const enabled = value === "on";
      void setPreferences({ sound: enabled });
      if (enabled) sound.preview("knock");
      return;
    }
    if (name === "feedbackOrb") {
      void setPreferences({ feedbackOrb: value === "on" });
      return;
    }
    if (name === "confirmBeforeSave") {
      void setPreferences({ confirmBeforeSave: value === "on" });
      return;
    }
    if (name === "uiZoom") {
      void setPreferences({ uiZoom: sanitizeUiZoom(Number(value)) });
      return;
    }
    void setPreferences({ [name]: value } as Partial<UiPreferences>);
  };

  return (
    <div
      className={`paper-scroll-body${showDefaultWorkspacesDir ? " sp-standalone-settings-scroll--footer" : ""}${className ? ` ${className}` : ""}`}
    >
      <div className="paper-settings sp-standalone-settings">
        {showAutoSaveBadge && (
          <div className="sp-settings-autosave-head">
            <AutoSaveBadge />
          </div>
        )}
        {primaryRows.map(renderSettingRow)}
        {showDefaultWorkspacesDir && <DefaultWorkspacesDirSettingRow draft={wsDirDraft} />}
        <AdvancedSection
          title={t("终端、动效、音效与标记", "Terminal, motion & indicators")}
          summaryItems={advancedSummary}
        >
          {showDefaultTerminal && <DefaultTerminalSettingRow />}
          {advancedRows.map(renderSettingRow)}
          {showQuotaAutoRefresh && <QuotaAutoRefreshSettingRow />}
        </AdvancedSection>
        {children && <div className="sp-standalone-settings-extra">{children}</div>}
      </div>
      {showDefaultWorkspacesDir && (
        <PageSaveBar
          mode="edit"
          dirty={wsDirDraft.dirty}
          saving={wsDirDraft.saving}
          dirtySections={
            wsDirDraft.dirty ? [{ id: "default-workspaces-dir", label: wsDirDraft.heading }] : undefined
          }
          errorText={wsDirDraft.errorText}
          changeToken={wsDirDraft.changeToken}
          onSave={() => void wsDirDraft.save()}
          onReset={wsDirDraft.reset}
        />
      )}
    </div>
  );
}
