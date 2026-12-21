import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  DEFAULT_WORKSPACES_DIR_NAME,
  defaultWorkspacesDirPath,
  resolveDefaultWorkspacesDir,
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
import { formatDefaultWorkspacesDirReason, formatVortexError } from "./errors.js";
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
      <h2>{state.heading}</h2>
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
        <p className="paper-settings-status">
          {t(
            "新建工作区或项目组未手动选目录时，将自动在此下创建子目录；原始 Git 仓库保持原位不变。开关与下拉项更改后即时自动生效；修改默认工作区目录后，点击页面底部自动浮现的「保存」栏生效，清空路径并保存可恢复系统默认目录。",
            "New workspaces and project groups create subfolders here unless you pick another directory. Original Git repositories stay in place. Toggles and dropdowns save automatically; after editing this path, click Save in the bottom bar that appears (or clear the path and save to restore the default).",
          )}
        </p>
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
  const [embeddedSupported, setEmbeddedSupported] = useState<boolean>(() => bridge?.platform !== "win32");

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
  const workbenchOption: { value: DefaultTerminalApp; title: string; desc: string; disabled: boolean } = embeddedSupported
    ? {
        value: "cli-workbench",
        title: t("内置 CLI 工作台（默认）", "Built-in CLI Workbench (default)"),
        desc: t(
          "在应用内「CLI 工作台」原位启动并保持跨应用实时共享，退出自动清理隔离挂载。",
          "Launches inside the shared CLI Workbench tab/bookmark with live cross-app viewing.",
        ),
        disabled: false,
      }
    : {
        value: "cli-workbench",
        title: t("内置 CLI 工作台（Windows 暂不支持）", "Built-in CLI Workbench (Unsupported on Windows)"),
        desc: t(
          "Windows 平台暂不支持应用内 PTY 终端，发起启动时将自动改用外部终端。",
          "In-app PTY terminals are not supported on Windows yet; launches will use an external terminal.",
        ),
        disabled: true,
      };
  const externalOptions: Array<{ value: DefaultTerminalApp; title: string; desc: string; disabled: boolean }> = [
    ...(hasLaunchableExternal
      ? [
          {
            value: "auto" as const,
            title: embeddedSupported
              ? t("自动检测外部终端", "Auto-detect external terminal")
              : t("自动检测外部终端（推荐）", "Auto-detect external terminal (Recommended)"),
            desc: t(
              "按本机已安装终端自动择优拉起外部窗口。",
              "Automatically picks the best available external terminal app on this machine.",
            ),
            disabled: false,
          },
        ]
      : []),
    ...apps.map((app) => ({
      value: app.id,
      title: app.launchable
        ? app.name
        : `${app.name} ${t("（暂不支持隔离命令直启）", "(Isolated launch unsupported)")}`,
      desc: app.launchable
        ? t("在外部终端应用「{name}」中直接打开已就绪的 AI CLI。", "Opens ready AI CLI inside {name}.").replace(
            "{name}",
            app.name,
          )
        : t(
            "已检测到 {name}，但该终端暂不支持以隔离环境参数直接拉起 AI CLI，请改用内置 CLI 工作台或其他可直启终端。",
            "{name} is installed, but it does not support isolated CLI command launch directly. Use CLI Workbench or another supported terminal.",
          ).replace("{name}", app.name),
      disabled: !app.launchable,
    })),
  ];
  const options = embeddedSupported ? [workbenchOption, ...externalOptions] : [...externalOptions, workbenchOption];
  const effectiveCurrent: DefaultTerminalApp =
    !embeddedSupported && current === "cli-workbench" && hasLaunchableExternal ? "auto" : current;
  const statusNote = !embeddedSupported && !hasLaunchableExternal
    ? t(
        "当前未检测到可用的 Windows Terminal 或 PowerShell，安装后将自动出现在此列表。",
        "No launchable Windows Terminal or PowerShell was detected yet. Install one to use external terminal launches.",
      )
    : !embeddedSupported && current === "cli-workbench"
      ? t(
          "Windows 暂不支持内置 CLI 工作台，当前自动使用外部终端；也可在上方指定具体终端。",
          "Built-in CLI Workbench is unsupported on Windows; external terminals are used automatically. You can pick a specific terminal above.",
        )
      : t(
          "发起快捷启动时也可单次临时切换终端，不改此处默认设置。",
          "You can still switch terminals per launch without changing this default.",
        );

  return (
    <div className="paper-settings-row" data-setting-row="defaultTerminalApp">
      <h2>{t("默认启动终端类型", "Default Launch Terminal")}</h2>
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
            <small>{opt.desc}</small>
          </label>
        ))}
        <p className="paper-settings-status">{statusNote}</p>
      </fieldset>
    </div>
  );
}

export function QuotaAutoRefreshSettingRow() {
  const { preferences, setPreferences } = useUiPreferences();
  const zh = isZh(preferences.locale);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const enabled = preferences.quotaAutoRefresh !== false;

  return (
    <div className="paper-settings-row" data-setting-row="quotaAutoRefresh">
      <h2>{t("自动刷新剩余额度", "Auto-Refresh Remaining Quota")}</h2>
      <fieldset>
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => void setPreferences({ quotaAutoRefresh: event.target.checked })}
          />
          <span>
            <strong>
              {t("页面可见时自动分层刷新剩余额度", "Automatically refresh remaining quota while visible")}
            </strong>
          </span>
          <small>
            {t(
              "打开含额度视图先秒出本地缓存，并按档位在后台静默更新：本地离线引擎（如 Codex、Claude Code）每 60 秒，在线查额引擎与网关 API 供应商每 5 分钟；页面隐藏自动暂停，切回前台按需补刷。关闭后仅保留实时事件更新与手动刷新。",
              "Shows cached quota immediately on open, then refreshes silently while visible: every 60s for local offline engines (e.g. Codex, Claude Code) and every 5m for online engines and Gateway API providers. Pauses while hidden and refreshes stale items when returning. When off, only live events and manual refresh update quota.",
            )}
          </small>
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
  desc: string;
}

interface SettingRow {
  name: "theme" | "windowFrame" | "feedbackOrb" | "density" | "transcriptLayout" | "aiContextBadgeIcon" | "locale" | "motion" | "sound" | "tabTransition" | "confirmBeforeSave";
  heading: string;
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
  const windowFrame = preferences.windowFrame === "borderless" ? "borderless" : "book";
  const transcriptLayout: TranscriptLayout = preferences.transcriptLayout === "editorial" ? "editorial" : "bubble";
  const aiContextBadgeIcon: AiContextBadgeIcon = normalizeAiContextBadgeIcon(preferences.aiContextBadgeIcon);
  const soundEnabled = preferences.sound === true;
  const wsDirDraft = useDefaultWorkspacesDirDraft();

  const rows: readonly SettingRow[] = [
    {
      name: "theme",
      heading: t("书页明暗", "Theme"),
      options: [
        {
          value: "day",
          checked: preferences.theme === "day",
          title: t("日间羊皮纸", "Day parchment"),
          desc: t("温暖典雅的纸面与古铜金色线条。", "Warm parchment paper with antique gold rules."),
        },
        {
          value: "night",
          checked: preferences.theme === "night",
          title: t("夜间靛墨", "Night indigo"),
          desc: t("深蓝靛墨纸面与柔光浅金。", "Deep indigo paper with pale gold accents."),
        },
        {
          value: "system",
          checked: preferences.theme === "system",
          title: t("跟随系统", "Follow system"),
          desc: t("随系统外观自动切换日间与夜间。", "Matches your operating system appearance."),
        },
      ],
    },
    ...(showWindowFrame
      ? [
          {
            name: "windowFrame" as const,
            heading: t("主应用边框", "Window Frame"),
            options: [
              {
                value: "book",
                checked: windowFrame === "book",
                title: t("经典书阁（默认）", "Classic book frame (default)"),
                desc: t(
                  "保留星空画布与古籍书框质感，适合沉浸阅读与翻页体验。",
                  "Keeps the starry sky backdrop and antique book frame.",
                ),
              },
              {
                value: "borderless",
                checked: windowFrame === "borderless",
                title: t("简洁无边框（高屏效）", "Borderless (high efficiency)"),
                desc: t(
                  "去除外框与星空留白，最大化代码、会话与工作台有效显示面积。",
                  "Removes outer frame margins to maximize canvas area for code and workbenches.",
                ),
              },
            ],
          },
        ]
      : []),
    ...(showFeedbackOrb
      ? [
          {
            name: "feedbackOrb" as const,
            heading: t("书签栏底部「提反馈」快捷入口", "Bookmark Rail Feedback Shortcut"),
            options: [
              {
                value: "on",
                checked: preferences.feedbackOrb !== false,
                title: t("开启（默认）", "On (default)"),
                desc: t(
                  "在主窗口右侧书签栏底部固定显示「提反馈」快捷入口（与正文零重叠），点击可一键截屏并打开反馈页。",
                  "Pin a Feedback shortcut button in the bottom slot of the right bookmark rail (zero content overlap) for one-click screenshot reporting.",
                ),
              },
              {
                value: "off",
                checked: preferences.feedbackOrb === false,
                title: t("关闭", "Off"),
                desc: t(
                  "隐藏书签栏底部快捷入口；仍可随时从右侧「反馈」书签进入完整问题反馈页。",
                  "Hide the bookmark rail shortcut; the full Feedback page remains available from the Feedback bookmark.",
                ),
              },
            ],
          },
        ]
      : []),
    {
      name: "density",
      heading: t("排版密度", "Density"),
      options: [
        {
          value: "compact",
          checked: preferences.density === "compact",
          title: t("紧凑工作台", "Compact"),
          desc: t("适合并排查看列表、详情与表格数据。", "Higher information density for workbench views."),
        },
        {
          value: "comfortable",
          checked: preferences.density === "comfortable",
          title: t("宽松书页", "Comfortable"),
          desc: t("更舒展的行距与留白。", "More breathing room across panels and rows."),
        },
      ],
    },
    {
      name: "transcriptLayout",
      heading: t("对话排版", "Transcript Layout"),
      options: [
        {
          value: "bubble",
          checked: transcriptLayout === "bubble",
          title: t("聊天气泡（默认）", "Chat bubbles (default)"),
          desc: t("经典左右对话气泡，收发角色一眼分明。", "Classic left/right chat bubbles with clear sender contrast."),
        },
        {
          value: "editorial",
          checked: transcriptLayout === "editorial",
          title: t("AI 对话流（宽版阅读）", "AI editorial stream (wide reading)"),
          desc: t("助手回复去重框通栏排布，更适合阅读长文、代码块、表格与工具折叠。", "Full-width document flow for long replies, code blocks, tables, and tool folds."),
        },
      ],
    },
    {
      name: "aiContextBadgeIcon",
      heading: t("AI 上下文字段标记", "AI Context Field Indicator"),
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
          {
            value: "spark",
            checked: aiContextBadgeIcon === "spark",
            title: iconTitle("spark", t("星芒（默认）", "Spark (default)")),
            desc: t("在真正进入提示词或工具定义的字段旁显示克制星芒图标。", "Show a subtle spark icon next to fields that enter AI prompts or tool definitions."),
          },
          {
            value: "bot",
            checked: aiContextBadgeIcon === "bot",
            title: iconTitle("bot", t("小机器人", "Bot")),
            desc: t("用极简机器人图标直观标明 AI 可见的输入项。", "Use a minimal bot icon to identify AI-visible fields."),
          },
          {
            value: "eye",
            checked: aiContextBadgeIcon === "eye",
            title: iconTitle("eye", t("注视之眼", "Eye")),
            desc: t("用注视之眼图标提示此字段会被 AI 读取。", "Use an eye icon to mark fields read by AI."),
          },
          {
            value: "brain",
            checked: aiContextBadgeIcon === "brain",
            title: iconTitle("brain", t("思维脑图", "Brain")),
            desc: t("用脑形线条图标标明写入模型上下文的内容。", "Use a brain glyph for fields injected into model context."),
          },
          {
            value: "off",
            checked: aiContextBadgeIcon === "off",
            title: t("关闭（隐藏标记）", "Off (hide indicator)"),
            desc: t("全站隐藏 AI 上下文字段标记图标，保持纯文字表单。", "Hide AI context field indicators across all views."),
          },
        ];
      })(),
    },
    {
      name: "locale",
      heading: t("界面语言", "Language"),
      options: [
        {
          value: "zh-CN",
          checked: zh,
          title: "简体中文",
          desc: "以中文显示主窗口与工具界面。",
        },
        {
          value: "en",
          checked: !zh,
          title: "English",
          desc: "Display the host shell and tool windows in English.",
        },
      ],
    },
    {
      name: "motion",
      heading: t("动效档位", "Motion"),
      options: [
        {
          value: "system",
          checked: preferences.motion !== "reduced",
          title: t("标准动效（跟随系统）", "Standard motion (follow system)"),
          desc: t("保留物理阻尼、滑动墨线与柔和过渡动效。", "Enable physical damping, sliding ink bars, and gentle transitions."),
        },
        {
          value: "reduced",
          checked: preferences.motion === "reduced",
          title: t("极简无动效", "Reduced motion"),
          desc: t("关闭翻页、弹层与滑动过渡，改为即时切换，节省电量与降低眩晕感。", "Disable motion transitions and switch immediately."),
        },
      ],
    },
    {
      name: "sound",
      heading: t("书斋微音效", "Study Micro-Sounds"),
      options: [
        {
          value: "off",
          checked: !soundEnabled,
          title: t("关闭（默认）", "Off (default)"),
          desc: t("保持完全静音，所有按键与操作不发出声音。", "Stay completely silent across all actions."),
        },
        {
          value: "on",
          checked: soundEnabled,
          title: t("开启", "On"),
          desc: t("仅在发布、安装、合并、删除与任务完成等关键瞬间播放柔和物理微音，不随动效档位关闭。", "Play subtle tactile cues only on key moments such as install, merge, publish, delete, and task completion."),
        },
      ],
      extra: (
        <div className="sp-settings-sound-actions">
          <Button
            size="small"
            onClick={() => sound.preview("stamp")}
          >
            {t("试听", "Preview")}
          </Button>
          <span className="paper-settings-status sp-settings-sound-hint">
            {t("点击即可本地合成一声柔和木质落印微音（无需联网）。", "Synthesizes a soft local Web Audio cue on click.")}
          </span>
        </div>
      ),
    },
    {
      name: "tabTransition",
      heading: t("页内 Tab 动效", "Tab Transition"),
      note:
        preferences.motion === "reduced"
          ? t(
              "已开启「极简无动效」，当前自动暂停溶解动画。",
              "Reduced motion is active; dissolve transitions are currently paused.",
            )
          : undefined,
      options: [
        {
          value: "partition",
          checked: tabTransition === "partition",
          title: t("分区溶解", "Partition dissolve"),
          desc: t(
            "从点击处所在小片区域起，其余区域错峰逐步溶解切换页内标签。",
            "Paper partitions stagger-dissolve outward from the clicked tab.",
          ),
        },
        {
          value: "focusEdge",
          checked: tabTransition === "focusEdge",
          title: t("焦边溶解", "Focus-edge dissolve"),
          desc: t(
            "从点击处起火并沿未燃纸面生出多点星火焦边，逐帧燃尽旧页露出新内容。",
            "Ignites from the click with multi-point sparks and charred paper edges burning away the old view.",
          ),
        },
        {
          value: "none",
          checked: tabTransition === "none",
          title: t("无动效", "None"),
          desc: t("直接切换页内标签，不播放溶解过渡。", "Switch in-page tabs immediately without dissolve effects."),
        },
      ],
    },
    {
      name: "confirmBeforeSave",
      heading: t("底部保存栏二次确认", "Two-Click Save Confirmation"),
      options: [
        {
          value: "off",
          checked: preferences.confirmBeforeSave !== true,
          title: t("单击立即保存（默认）", "Single-click save (default)"),
          desc: t(
            "点击底部「保存」或按 ⌘S / Ctrl+S 直接落盘；「恢复已保存」仍独立弹出确认框防误触。",
            "Click Save or press ⌘S / Ctrl+S to save immediately; Reset still asks for confirmation separately.",
          ),
        },
        {
          value: "on",
          checked: preferences.confirmBeforeSave === true,
          title: t("保存前再次确认", "Confirm before saving"),
          desc: t(
            "首次点击「保存」先进入待确认状态，再点一次才正式写入配置，防止误点提交。",
            "First click arms the Save button; a second click commits changes.",
          ),
        },
      ],
    },
  ];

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
        {rows.map((row) => (
          <div className="paper-settings-row" key={row.name} data-setting-row={row.name}>
            <h2>{row.heading}</h2>
            <fieldset>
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
                  <small>{opt.desc}</small>
                </label>
              ))}
              {row.extra}
              {row.note && <p className="paper-settings-status">{row.note}</p>}
            </fieldset>
          </div>
        ))}
        {showQuotaAutoRefresh && <QuotaAutoRefreshSettingRow />}
        {showDefaultWorkspacesDir && <DefaultWorkspacesDirSettingRow draft={wsDirDraft} />}
        {showDefaultTerminal && <DefaultTerminalSettingRow />}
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
