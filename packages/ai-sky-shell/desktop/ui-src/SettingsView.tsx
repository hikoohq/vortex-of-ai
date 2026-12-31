import { useCallback, useEffect, useRef, useState } from "react";
import {
  clampChatImageLimit,
  DEFAULT_CHAT_IMAGE_LIMIT,
  EVALUATION_FEATURE_MODE,
  isEvaluationFeatureEnabled,
  MAX_CHAT_IMAGE_LIMIT,
  SHELL_RUNTIME_CHANGED_EVENT,
  type BusySendMode,
  type EvaluationFeatureMode,
  type ShellBookmarkPageId,
  type ShellRuntimeChanged,
  type ShellRuntimeState,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { sound, tr } from "@hikoo-core/ai-weaver-ui";
import {
  ActionableErrorNotice,
  AdvancedSection,
  AutoSaveBadge,
  Button,
  DefaultTerminalSettingRow,
  DefaultWorkspacesDirSettingRow,
  EmptyState,
  Field,
  HarnessManagerPanel,
  HelpTip,
  Notice,
  PageSaveBar,
  PaperTabs,
  QuotaAutoRefreshSettingRow,
  StandaloneSettingsPanel,
  StatusBadge,
  formatVortexError,
  useActiveRuntimeNodeIdRef,
  useDefaultWorkspacesDirDraft,
  useOperatorIsMac,
  usePageDraftState,
  usePaperToast,
  useShellCapabilities,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  useUiPreferences,
  type AdvancedSummaryItem,
  type HarnessManagerFocusRequest,
  type PageSaveValidationIssue,
  type PaperTabItem,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  type DesktopUpdateStatus,
  type QuickSwitchShortcut,
  type SendShortcut,
  type StartupLanding,
} from "./types.js";
import { MacosPermissionsRow } from "./MacosPermissionsRow.js";
import {
  ExternalMcpSettingsRow,
  type ExternalMcpFocusRequest,
} from "./ExternalMcpSettingsRow.js";
import {
  CredentialsSettingsTab,
  type CredentialsFocusRequest,
} from "./CredentialsSettingsTab.js";
import { RemoteSettingsTab } from "./RemoteSettingsTab.js";
import { SingleNodeScopeBar } from "./RuntimeSwitcherControl.js";
import {
  formatHotUpdateFailureCopy,
  formatHotUpdatePhaseCopy,
  formatHotUpdateRollbackCopy,
  formatManualChannelCopy,
  formatUnofficialBuildWarning,
  formatUpdateFailureReason,
  isUnofficialBuildTrust,
  normalizeBuildTrust,
  normalizePluginHotUpdateState,
  parseReleaseNotesBlocks,
  resolveHotUpdatePluginTitle,
  resolveManualUpgradeUrl,
  type PluginHotUpdateItemStatus,
  type PluginHotUpdateState,
} from "./update-ui-helpers.js";

export type { CredentialsFocusRequest, ExternalMcpFocusRequest };

export function isExternalMcpFocusTab(tab?: string): boolean {
  const clean = tab?.trim();
  return clean === "externalMcp" || clean === "external-mcp";
}

export interface SystemUpdatesFocusRequest {
  seq: number;
  section: "appUpdates";
}

const DISPLAY_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function compareDisplaySemver(aRaw: string, bRaw: string): number | null {
  const aMatch = DISPLAY_SEMVER_RE.exec(aRaw.trim());
  const bMatch = DISPLAY_SEMVER_RE.exec(bRaw.trim());
  if (!aMatch || !bMatch) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(aMatch[i]) - Number(bMatch[i]);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  const aPre = aMatch[4];
  const bPre = bMatch[4];
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  const aParts = aPre.split(".");
  const bParts = bPre.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ap = aParts[i]!;
    const bp = bParts[i]!;
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) return Number(ap) < Number(bp) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

function stripVersionPrefix(version: string): string {
  return version.trim().replace(/^v/i, "");
}

interface AutostartState {
  supported: boolean;
  enabled: boolean;
}

interface BackgroundServiceEntry {
  label: string;
  plistPath: string;
  home?: string;
  state: "current" | "stale" | "protected";
  removable: boolean;
  reason?: string;
}

interface BackgroundServicesListResult {
  supported: boolean;
  services: BackgroundServiceEntry[];
}

interface BackgroundServicesRemoveResult {
  removed: string[];
  skipped: Array<{ label: string; reason: string }>;
}

interface NetworkRoutingDoc {
  marketMirrorUrl?: string;
  [key: string]: unknown;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export type SettingsTabId = "general" | "appearance" | "credentials" | "network" | "remote" | "system" | "harness";

/**
 * Normalizes canonical and legacy/alias focus tab identifiers for the Settings page.
 * Ensures historical deep-links (e.g. `market`, `networkMarket`, `updates`, `permissions`)
 * always land on the exact tab that hosts the target setting card.
 */
export function resolveSettingsTabId(tab?: string): SettingsTabId | undefined {
  if (!tab) return undefined;
  switch (tab.trim()) {
    case "general":
    case "chat":
    case "externalMcp":
    case "external-mcp":
      return "general";
    case "appearance":
    case "interaction":
      return "appearance";
    case "credentials":
    case "mcp":
    case "external-gateways":
    case "externalGateways":
      return "credentials";
    case "network":
    case "market":
    case "networkMarket":
    case "network-market":
    case "mirror":
      return "network";
    case "remote":
    case "remoteAccess":
    case "remote-access":
    case "runtime":
    case "mobile":
    case "mobileApp":
    case "pairing":
      return "remote";
    case "system":
    case "update":
    case "updates":
    case "permissions":
    case "macosPermissions":
    case "autostart":
    case "backgroundServices":
      return "system";
    case "harness":
      return "harness";
    default:
      return undefined;
  }
}

export function validateMarketMirrorInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\s]/.test(trimmed)) {
    return tr("sky.settings.mirrorInvalidUrl", "请输入以 https:// 开头的完整有效网址");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    if (/^https?:\/\/[^/\s]*@/i.test(trimmed)) {
      return tr("sky.settings.mirrorNoCredentials", "镜像地址不可包含账号或密码凭据，请移除网址中的用户名和密码");
    }
    return tr("sky.settings.mirrorInvalidUrl", "请输入以 https:// 开头的完整有效网址");
  }
  if (parsed.username || parsed.password) {
    return tr("sky.settings.mirrorNoCredentials", "镜像地址不可包含账号或密码凭据，请移除网址中的用户名和密码");
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    return tr("sky.settings.mirrorInvalidUrl", "请输入以 https:// 开头的完整有效网址");
  }
  if (parsed.search || parsed.hash) {
    return tr("sky.settings.mirrorNoQueryOrHash", "市场镜像地址不可包含查询参数（?）或锚点（#）");
  }
  return null;
}

export interface SettingsViewProps {
  active?: boolean;
  activeTab: SettingsTabId;
  onTabChange: (tab: SettingsTabId) => void;
  pathInstalled: boolean;
  onOpenPath: () => void;
  gateInstalled?: boolean;
  onOpenGateProxy?: () => void;
  onHarnessChanged?: () => void;
  onCredentialsChanged?: () => void;
  harnessFocusRequest?: HarnessManagerFocusRequest | null;
  credentialsFocusRequest?: CredentialsFocusRequest | null;
  externalMcpFocusRequest?: ExternalMcpFocusRequest | null;
  systemUpdatesFocusRequest?: SystemUpdatesFocusRequest | null;
  onReturnFromHarnessScan?: (targetPageId: ShellBookmarkPageId, selectedHarnessId?: string) => void;
  evaluationMode?: EvaluationFeatureMode;
  runtimeState?: ShellRuntimeState | null;
}

function GeneralSettingsTab({
  active,
  pathInstalled,
  onOpenPath,
  onOpenHarnessFallback,
  evaluationEnabled,
  externalMcpFocusRequest,
}: {
  active: boolean;
  pathInstalled: boolean;
  onOpenPath: () => void;
  onOpenHarnessFallback: () => void;
  evaluationEnabled: boolean;
  externalMcpFocusRequest?: ExternalMcpFocusRequest | null;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const activeNodeIdRef = useActiveRuntimeNodeIdRef();
  const capabilities = useShellCapabilities();
  const { preferences, setPreferences } = useUiPreferences();
  const wsDirDraft = useDefaultWorkspacesDirDraft();
  const isMac = useOperatorIsMac();

  const startupLanding: StartupLanding = preferences.startupLanding ?? "catalog";
  const sendShortcut: SendShortcut = preferences.sendShortcut ?? "enter";
  const rawQuickSwitch: QuickSwitchShortcut = preferences.quickSwitchShortcut ?? "default";
  const quickSwitchShortcut: QuickSwitchShortcut = !isMac && rawQuickSwitch === "ctrl" ? "default" : rawQuickSwitch;
  const busySendMode: BusySendMode = preferences.busySendMode ?? "queue";
  const secretaryCompleteSound = preferences.secretaryCompleteSound !== false;
  const secretaryCompleteNotification = preferences.secretaryCompleteNotification !== false;
  const secretaryNotifyOnlyWhenUnfocused = preferences.secretaryNotifyOnlyWhenUnfocused !== false;
  const secretaryNotifySkipAutoPatrol = preferences.secretaryNotifySkipAutoPatrol !== false;
  const [previewingChime, setPreviewingChime] = useState(false);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (previewTimerRef.current !== null) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    },
    [],
  );
  const handlePreviewSecretaryChime = () => {
    sound.preview("chime");
    setPreviewingChime(true);
    if (previewTimerRef.current !== null) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = null;
      setPreviewingChime(false);
    }, 900);
  };
  const savedChatImageLimit = clampChatImageLimit(preferences.chatImageLimit);
  const [optimisticLimit, setOptimisticLimit] = useState(savedChatImageLimit);
  const [editingLimit, setEditingLimit] = useState<string | null>(null);
  const displayedLimit = editingLimit ?? String(optimisticLimit);
  const originNodeIdRef = useRef<string>(activeNodeIdRef?.current ?? bridge?.nodeId ?? "local");
  const latestNodeIdRef = useRef<string>(activeNodeIdRef?.current ?? bridge?.nodeId ?? "local");
  latestNodeIdRef.current = activeNodeIdRef?.current ?? bridge?.nodeId ?? latestNodeIdRef.current;
  const isStillOnOriginNode = () =>
    (activeNodeIdRef?.current ?? latestNodeIdRef.current) === originNodeIdRef.current;
  const limitSync = useRef({
    desired: savedChatImageLimit, saved: savedChatImageLimit,
    inFlight: false, cancelled: false, timer: null as ReturnType<typeof setTimeout> | null, save: setPreferences,
  });
  limitSync.current.save = setPreferences;

  const cancelPendingLimit = () => {
    const s = limitSync.current;
    s.cancelled = true;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    s.desired = s.saved;
  };

  useUiEvent<Partial<ShellRuntimeChanged>>(SHELL_RUNTIME_CHANGED_EVENT, (ev) => {
    const nextId = ev?.activeTarget?.hostId;
    if (nextId) {
      latestNodeIdRef.current = nextId;
      if (nextId !== originNodeIdRef.current) {
        cancelPendingLimit();
      }
    }
  });

  const drainLimit = () => {
    const s = limitSync.current;
    if (s.inFlight || s.cancelled || !isStillOnOriginNode() || s.desired === s.saved) return;
    const target = s.desired;
    s.inFlight = true;
    void s.save({ chatImageLimit: target }).then(
      () => { s.saved = target; },
      () => { if (!s.cancelled && s.desired === target) { s.desired = s.saved; setOptimisticLimit(s.saved); } },
    ).finally(() => {
      s.inFlight = false;
      if (!s.cancelled && isStillOnOriginNode() && !s.timer && s.desired !== s.saved) drainLimit();
    });
  };
  const scheduleLimit = (next: number, debounceMs = 0) => {
    const s = limitSync.current;
    if (s.cancelled || !isStillOnOriginNode()) return;
    const clamped = clampChatImageLimit(Math.round(next));
    if (debounceMs > 0 && clamped === s.desired) return;
    s.desired = clamped;
    setOptimisticLimit(clamped);
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    if (debounceMs > 0) s.timer = setTimeout(() => { s.timer = null; drainLimit(); }, debounceMs);
    else drainLimit();
  };
  const stepChatImageLimit = (delta: number) => { setEditingLimit(null); scheduleLimit(limitSync.current.desired + delta, 120); };
  const commitChatImageLimit = (raw: number) => { setEditingLimit(null); if (Number.isFinite(raw)) scheduleLimit(raw); };
  useEffect(() => {
    const s = limitSync.current;
    if (!s.inFlight && !s.timer && s.desired === s.saved) { s.saved = s.desired = savedChatImageLimit; setOptimisticLimit(savedChatImageLimit); }
  }, [savedChatImageLimit]);
  useEffect(() => () => {
    const s = limitSync.current;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    if (s.cancelled || !isStillOnOriginNode()) {
      s.cancelled = true;
      s.desired = s.saved;
      return;
    }
    if (!s.inFlight && s.desired !== s.saved) {
      void s.save({ chatImageLimit: (s.saved = s.desired) });
    }
    // Block any in-flight finally() from restarting drainLimit after unmount (BULL-02).
    s.cancelled = true;
  }, []);

  const updatePref = (patch: Partial<UiPreferences>) => {
    void setPreferences(patch);
  };

  const generalAdvSummary: AdvancedSummaryItem[] = [];
  if (optimisticLimit !== DEFAULT_CHAT_IMAGE_LIMIT) {
    generalAdvSummary.push({
      key: "imgLimit",
      label: tr("sky.settings.advImgLimit", "单条 {count}图", { count: optimisticLimit }),
    });
  }
  if (evaluationEnabled && preferences.showEvalDistillActions === true) {
    generalAdvSummary.push({
      key: "evalActions",
      label: tr("sky.settings.advEvalOn", "评测入口开"),
    });
  }
  if (preferences.quotaAutoRefresh === false) {
    generalAdvSummary.push({
      key: "quotaManual",
      label: tr("sky.settings.advQuotaManual", "额度手动"),
    });
  }

  return (
    <div className="paper-scroll-body sky-settings-scroll-body">
      <div className="paper-settings sp-standalone-settings">
        <div className="sp-settings-autosave-head">
          <AutoSaveBadge />
        </div>
        <div className="paper-settings-row" data-setting-row="startupLanding">
          <h2>{tr("sky.settings.landingTitle", "启动默认落点")}</h2>
          <fieldset className="paper-settings-options-inline">
            <label>
              <input
                type="radio"
                name="hikoo-startup-landing"
                value="catalog"
                checked={startupLanding === "catalog"}
                onChange={() => updatePref({ startupLanding: "catalog" })}
              />
              <span>
                <strong>{tr("sky.settings.landingCatalog", "首页书阁目录")}</strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-startup-landing"
                value="written-chat"
                checked={startupLanding === "written-chat"}
                onChange={() => updatePref({ startupLanding: "written-chat" })}
              />
              <span>
                <strong>{tr("sky.settings.landingChat", "如AI所书")}</strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-startup-landing"
                value="last"
                checked={startupLanding === "last"}
                onChange={() => updatePref({ startupLanding: "last" })}
              />
              <span>
                <strong>{tr("sky.settings.landingLast", "恢复上次停留书页")}</strong>
              </span>
            </label>
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="sendShortcut">
          <h2>{tr("sky.settings.shortcutTitle", "聊天发送快捷键")}</h2>
          <fieldset className="paper-settings-options-inline">
            <label>
              <input
                type="radio"
                name="hikoo-send-shortcut"
                value="enter"
                checked={sendShortcut === "enter"}
                onChange={() => updatePref({ sendShortcut: "enter" })}
              />
              <span>
                <strong>{tr("sky.settings.shortcutEnter", "Enter 发送 · Shift + Enter 换行")}</strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-send-shortcut"
                value="mod-enter"
                checked={sendShortcut === "mod-enter"}
                onChange={() => updatePref({ sendShortcut: "mod-enter" })}
              />
              <span>
                <strong>{tr("sky.settings.shortcutMod", "⌘ / Ctrl + Enter 发送 · Enter 换行")}</strong>
              </span>
            </label>
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="quickSwitchShortcut">
          <h2>{tr("sky.settings.quickSwitchTitle", "会话快速切换快捷键")}</h2>
          <fieldset className="paper-settings-options-inline">
            <label>
              <input
                type="radio"
                name="hikoo-quick-switch-shortcut"
                value="default"
                checked={quickSwitchShortcut === "default"}
                onChange={() => updatePref({ quickSwitchShortcut: "default" })}
              />
              <span>
                <strong>
                  {isMac
                    ? tr("sky.settings.quickSwitchMacDefault", "⌘ Command + 1~9（默认）")
                    : tr("sky.settings.quickSwitchOtherDefault", "Ctrl + 1~9（默认）")}
                </strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-quick-switch-shortcut"
                value="alt"
                checked={quickSwitchShortcut === "alt"}
                onChange={() => updatePref({ quickSwitchShortcut: "alt" })}
              />
              <span>
                <strong>
                  {isMac
                    ? tr("sky.settings.quickSwitchMacAlt", "⌥ Option + 1~9")
                    : tr("sky.settings.quickSwitchOtherAlt", "Alt + 1~9")}
                </strong>
              </span>
            </label>
            {isMac && (
              <label>
                <input
                  type="radio"
                  name="hikoo-quick-switch-shortcut"
                  value="ctrl"
                  checked={quickSwitchShortcut === "ctrl"}
                  onChange={() => updatePref({ quickSwitchShortcut: "ctrl" })}
                />
                <span>
                  <strong>{tr("sky.settings.quickSwitchMacCtrl", "⌃ Control + 1~9")}</strong>
                </span>
              </label>
            )}
            <label>
              <input
                type="radio"
                name="hikoo-quick-switch-shortcut"
                value="off"
                checked={quickSwitchShortcut === "off"}
                onChange={() => updatePref({ quickSwitchShortcut: "off" })}
              />
              <span>
                <strong>{tr("sky.settings.quickSwitchOff", "关闭")}</strong>
              </span>
            </label>
            {isMac && quickSwitchShortcut === "ctrl" && (
              <p className="paper-settings-status" data-quick-switch-ctrl-hint="true">
                {tr(
                  "sky.settings.quickSwitchMacCtrlHint",
                  "若系统开启了「控制+数字切换桌面空间」，需先在系统设置取消占用。",
                )}
              </p>
            )}
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="busySendMode">
          <div className="paper-settings-heading-row">
            <h2>{tr("sky.settings.busySendTitle", "对方忙碌时发送方式")}</h2>
            <HelpTip
              fieldLabel={tr("sky.settings.busySendTitle", "对方忙碌时发送方式")}
              content={tr(
                "sky.settings.tip.busySend",
                "排队等待本轮结束；插话会注入当前回合（不支持时自动排队）；打断将立即中止本轮并发送。",
              )}
            />
          </div>
          <fieldset className="paper-settings-options-inline">
            <label>
              <input
                type="radio"
                name="hikoo-busy-send-mode"
                value="queue"
                checked={busySendMode === "queue"}
                onChange={() => updatePref({ busySendMode: "queue" })}
              />
              <span>
                <strong>{tr("sky.settings.busySendQueue", "排队等本轮结束（默认）")}</strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-busy-send-mode"
                value="steer"
                checked={busySendMode === "steer"}
                onChange={() => updatePref({ busySendMode: "steer" })}
              />
              <span>
                <strong>{tr("sky.settings.busySendSteer", "优先中途插话")}</strong>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="hikoo-busy-send-mode"
                value="interrupt"
                checked={busySendMode === "interrupt"}
                onChange={() => updatePref({ busySendMode: "interrupt" })}
              />
              <span>
                <strong>{tr("sky.settings.busySendInterrupt", "打断当前回合并立即发送")}</strong>
              </span>
            </label>
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="secretaryNotify">
          <h2>{tr("sky.settings.secretaryNotifyTitle", "秘书完成提醒")}</h2>
          <fieldset>
            <div className="sky-notify-sound-row">
              <label>
                <input
                  type="checkbox"
                  data-setting-toggle="secretaryCompleteSound"
                  checked={secretaryCompleteSound}
                  onChange={(e) => updatePref({ secretaryCompleteSound: e.target.checked })}
                />
                <span>
                  <strong>{tr("sky.settings.secretaryNotifySound", "回复完成提示音")}</strong>
                </span>
              </label>
              <Button
                size="small"
                variant="default"
                className="sky-notify-preview-btn"
                data-action="preview-secretary-chime"
                data-previewing={previewingChime ? "true" : "false"}
                onClick={handlePreviewSecretaryChime}
              >
                {previewingChime
                  ? tr("sky.settings.secretaryNotifyPreviewing", "试听中…")
                  : tr("sky.settings.secretaryNotifyPreview", "试听")}
              </Button>
            </div>
            <label>
              <input
                type="checkbox"
                data-setting-toggle="secretaryCompleteNotification"
                checked={secretaryCompleteNotification}
                onChange={(e) => updatePref({ secretaryCompleteNotification: e.target.checked })}
              />
              <span>
                <strong>{tr("sky.settings.secretaryNotifySystem", "回复完成系统通知")}</strong>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                data-setting-toggle="secretaryNotifyOnlyWhenUnfocused"
                checked={secretaryNotifyOnlyWhenUnfocused}
                onChange={(e) => updatePref({ secretaryNotifyOnlyWhenUnfocused: e.target.checked })}
              />
              <span>
                <strong>{tr("sky.settings.secretaryNotifyUnfocused", "查看当前秘书对话时不提醒")}</strong>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                data-setting-toggle="secretaryNotifySkipAutoPatrol"
                checked={secretaryNotifySkipAutoPatrol}
                onChange={(e) => updatePref({ secretaryNotifySkipAutoPatrol: e.target.checked })}
              />
              <span>
                <strong>{tr("sky.settings.secretaryNotifySkipPatrol", "跳过后台自动巡检正常回执")}</strong>
              </span>
            </label>
          </fieldset>
        </div>

        <DefaultWorkspacesDirSettingRow draft={wsDirDraft} />

        <DefaultTerminalSettingRow />

        {capabilities.nativeWindowControls ? (
          <ExternalMcpSettingsRow active={active} focusRequest={externalMcpFocusRequest} />
        ) : null}

        {!pathInstalled && (
          <div className="paper-settings-row" data-setting-row="harnessFallback">
            <h2>{tr("sky.settings.harnessFallbackTitle", "本机 AI 引擎")}</h2>
            <fieldset>
              <Notice
                tone="info"
                text={tr(
                  "sky.settings.harnessFallbackDescPathOff",
                  "「身份」当前未启用或未安装，您仍可通过此处内置兜底入口扫描本机 AI 工具、确认执行信任并管理引擎账号池。",
                )}
              />
              <div className="sky-settings-actions">
                <Button
                  size="small"
                  variant="primary"
                  data-action="open-harness-fallback"
                  onClick={onOpenHarnessFallback}
                >
                  {tr("sky.settings.harnessFallbackOpenDirect", "打开本机引擎兜底")}
                </Button>
              </div>
            </fieldset>
          </div>
        )}

        <AdvancedSection
          title={tr("sky.settings.generalAdvTitle", "图片上限、额度自动刷新与本机引擎")}
          summaryItems={generalAdvSummary}
        >
          <div className="paper-settings-row" data-setting-row="chatImageLimit">
            <div className="paper-settings-heading-row">
              <h2>{tr("sky.settings.chatImageLimitTitle", "聊天单条图片上限")}</h2>
              <HelpTip
                fieldLabel={tr("sky.settings.chatImageLimitTitle", "聊天单条图片上限")}
                content={tr(
                  "sky.settings.chatImageLimitHint",
                  "单条消息可附带的图片上限（1～20 张，默认 10 张），在秘书私聊、项目组群聊与多身份接力中实时同步生效。",
                )}
              />
            </div>
            <fieldset>
              <div className="sky-limit-control">
                <div className="sky-limit-stepper" role="group" aria-label={tr("sky.settings.chatImageLimitTitle", "聊天单条图片上限")}>
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={optimisticLimit <= 1}
                    aria-label={tr("sky.settings.chatImageLimitDec", "减少单条图片上限")}
                    onClick={() => stepChatImageLimit(-1)}
                  >
                    −
                  </Button>
                  <input
                    type="number"
                    className="sp-input sky-limit-input"
                    min={1}
                    max={MAX_CHAT_IMAGE_LIMIT}
                    step={1}
                    value={displayedLimit}
                    aria-label={tr("sky.settings.chatImageLimitTitle", "聊天单条图片上限")}
                    onChange={(e) => {
                      const nextText = e.target.value;
                      setEditingLimit(nextText);
                      if (/^\d+$/.test(nextText.trim())) {
                        const parsed = Number.parseInt(nextText.trim(), 10);
                        if (parsed >= 1 && parsed <= MAX_CHAT_IMAGE_LIMIT) scheduleLimit(parsed);
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number.parseInt(displayedLimit.trim(), 10);
                      commitChatImageLimit(parsed);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        const parsed = Number.parseInt(displayedLimit.trim(), 10);
                        commitChatImageLimit(parsed);
                      }
                    }}
                  />
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={optimisticLimit >= MAX_CHAT_IMAGE_LIMIT}
                    aria-label={tr("sky.settings.chatImageLimitInc", "增加单条图片上限")}
                    onClick={() => stepChatImageLimit(1)}
                  >
                    +
                  </Button>
                </div>
                <div className="sky-limit-presets">
                  {[4, DEFAULT_CHAT_IMAGE_LIMIT, MAX_CHAT_IMAGE_LIMIT].map((preset) => (
                    <Button
                      key={preset}
                      size="small"
                      variant={optimisticLimit === preset ? "primary" : "quiet"}
                      onClick={() => commitChatImageLimit(preset)}
                    >
                      {preset === DEFAULT_CHAT_IMAGE_LIMIT
                        ? tr("sky.settings.chatImageLimitDefault", "{count} 张（默认）", { count: preset })
                        : tr("sky.settings.chatImageLimitPreset", "{count} 张", { count: preset })}
                    </Button>
                  ))}
                </div>
              </div>
            </fieldset>
          </div>

          {evaluationEnabled && (
            <div className="paper-settings-row" data-setting-row="showEvalDistillActions">
              <div className="paper-settings-heading-row">
                <h2>{tr("sky.settings.evalDistillTitle", "聊天「转为评测题」入口")}</h2>
                <HelpTip
                  fieldLabel={tr("sky.settings.evalDistillTitle", "聊天「转为评测题」入口")}
                  content={tr(
                    "sky.settings.tip.evalDistill",
                    "开启后在聊天消息操作栏与引用队列展示「转为评测题」，可将真实对话一键提炼为本机考题（默认关闭）。",
                  )}
                />
              </div>
              <fieldset>
                <label>
                  <input
                    type="checkbox"
                    checked={preferences.showEvalDistillActions === true}
                    onChange={(e) => updatePref({ showEvalDistillActions: e.target.checked })}
                  />
                  <span>
                    <strong>{tr("sky.settings.evalDistillLabel", "在聊天消息中展示「转为评测题」按钮")}</strong>
                  </span>
                </label>
              </fieldset>
            </div>
          )}

          <QuotaAutoRefreshSettingRow />

          {pathInstalled && (
            <div className="paper-settings-row" data-setting-row="harnessFallback">
              <h2>{tr("sky.settings.harnessFallbackTitle", "本机 AI 引擎")}</h2>
              <fieldset>
                <div className="sky-settings-actions">
                  <Button size="small" variant="quiet" onClick={onOpenPath}>
                    {tr("sky.settings.harnessFallbackOpenPath", "前往「身份」")}
                  </Button>
                </div>
              </fieldset>
            </div>
          )}
        </AdvancedSection>
      </div>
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
    </div>
  );
}

function NetworkMarketSettingsTab({
  onHasErrorChange,
  gateInstalled = false,
  onOpenGateProxy,
}: {
  onHasErrorChange?: (hasError: boolean) => void;
  gateInstalled?: boolean;
  onOpenGateProxy?: () => void;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();

  const [routingDoc, setRoutingDoc] = useState<NetworkRoutingDoc | null>(null);
  const [mirrorSaving, setMirrorSaving] = useState(false);
  const [mirrorError, setMirrorError] = useState<string | null>(null);
  const setMirrorFeedback = (next: { tone: "ok" | "error"; text: string } | null) => {
    if (next) toast.push({ tone: next.tone, text: next.text });
  };

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<NetworkRoutingDoc>("network.routing.get", {})
      .then((res) => {
        if (!alive || !res) return;
        setRoutingDoc(res);
        setMirrorError(null);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  const savedMirror = typeof routingDoc?.marketMirrorUrl === "string" ? routingDoc.marketMirrorUrl.trim() : "";
  const mirrorDraft = usePageDraftState<string>(savedMirror, {
    isEqual: (a, b) => a.trim() === b.trim(),
  });
  const mirrorDraftRef = useRef(mirrorDraft.draft);
  mirrorDraftRef.current = mirrorDraft.draft;

  const mirrorInvalidMsg = validateMarketMirrorInput(mirrorDraft.draft);
  const hasMirrorError = Boolean(mirrorInvalidMsg || mirrorError);
  useEffect(() => {
    onHasErrorChange?.(hasMirrorError);
  }, [hasMirrorError, onHasErrorChange]);

  const mirrorValidationIssues: readonly PageSaveValidationIssue[] | undefined = mirrorInvalidMsg
    ? [
        {
          fieldId: "sky-setting-market-mirror",
          label: tr("sky.settings.mirrorTitle", "市场镜像源（可选）"),
          message: mirrorInvalidMsg,
        },
      ]
    : undefined;

  const handleSaveMirror = async (rawValue: string) => {
    if (!bridge || mirrorSaving) return;
    const trimmed = rawValue.trim();
    setMirrorSaving(true);
    setMirrorError(null);
    try {
      const latest = await bridge.invoke<NetworkRoutingDoc>("network.routing.get", {});
      const next: NetworkRoutingDoc = { ...latest };
      if (trimmed) next.marketMirrorUrl = trimmed;
      else delete next.marketMirrorUrl;
      const saved = await bridge.invoke<NetworkRoutingDoc>("network.routing.save", next);
      const effective = saved ?? next;
      const effectiveUrl = typeof effective.marketMirrorUrl === "string" ? effective.marketMirrorUrl.trim() : "";
      setRoutingDoc(effective);
      if (mirrorDraftRef.current.trim() === trimmed) {
        mirrorDraft.replace(effectiveUrl);
      } else {
        mirrorDraft.commit(effectiveUrl);
      }
      setMirrorFeedback({
        tone: "ok",
        text: trimmed
          ? tr("sky.settings.mirrorSaved", "市场镜像地址已保存，后续市场拉取将优先经全局代理访问该镜像。")
          : tr("sky.settings.mirrorRestored", "已恢复默认官方市场源。"),
      });
    } catch (err) {
      const msg = formatVortexError(err);
      setMirrorError(msg);
      setMirrorFeedback({ tone: "error", text: msg });
    } finally {
      setMirrorSaving(false);
    }
  };

  return (
    <div className="paper-scroll-body sky-settings-scroll-body">
      <div className="paper-settings sp-standalone-settings">
        <div className="paper-settings-row" data-setting-row="marketCommunity">
          <div className="paper-settings-heading-row">
            <h2>{tr("sky.settings.marketTitle", "市场")}</h2>
            <HelpTip
              fieldLabel={tr("sky.settings.marketTitle", "市场")}
              content={tr(
                "sky.settings.tip.market",
                "社区渠道/适配器安装前仍需确认公钥信任；安装计数仅含条目编号，不含账号与设备信息。",
              )}
            />
          </div>
          <fieldset>
            <label>
              <input
                type="checkbox"
                checked={preferences.showCommunityExecutablePlugins === true}
                onChange={(event) => void setPreferences({ showCommunityExecutablePlugins: event.target.checked })}
              />
              <span>
                <strong>{tr("sky.settings.communityExecutables", "显示社区渠道和适配器")}</strong>
              </span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={preferences.marketInstallPing !== false}
                onChange={(event) => void setPreferences({ marketInstallPing: event.target.checked })}
              />
              <span>
                <strong>{tr("sky.settings.installPing", "安装后发送匿名计数")}</strong>
              </span>
            </label>
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="networkProxy">
          <div className="paper-settings-heading-row">
            <h2>{tr("sky.settings.networkProxyTitle", "网络出口与代理")}</h2>
            <HelpTip
              fieldLabel={tr("sky.settings.networkProxyTitle", "网络出口与代理")}
              content={tr(
                "sky.settings.networkProxyDesc",
                "全局代理节点、本地代理内核与分流规则统一在「网关 → 网络代理」中配置，市场拉取与上游模型请求会自动沿用该出口。",
              )}
            />
          </div>
          <fieldset>
            {onOpenGateProxy && (
              <div className="sky-settings-actions">
                <Button
                  size="small"
                  variant={gateInstalled ? "default" : "quiet"}
                  data-action="open-gate-proxy"
                  onClick={onOpenGateProxy}
                >
                  {tr("sky.settings.networkProxyOpenGate", "前往「网关 → 网络代理」→")}
                </Button>
              </div>
            )}
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="marketMirror">
          <h2>{tr("sky.settings.mirrorTitle", "市场镜像源（可选）")}</h2>
          <fieldset>
            <Field
              fieldId="sky-setting-market-mirror"
              htmlFor="sky-setting-market-mirror"
              messageId="sky-setting-market-mirror-msg"
              label={tr("sky.settings.mirrorLabel", "自定义 HTTPS 镜像地址")}
              helpTip={
                <HelpTip
                  fieldLabel={tr("sky.settings.mirrorLabel", "自定义 HTTPS 镜像地址")}
                  content={tr(
                    "sky.settings.tip.mirror",
                    "留空默认走官方市场源；仅支持 https:// 根地址（不可含凭据、查询参数或锚点）。",
                  )}
                />
              }
              error={mirrorInvalidMsg ?? mirrorError ?? undefined}
            >
              <input
                id="sky-setting-market-mirror"
                type="url"
                className="sp-input sp-input--mono"
                value={mirrorDraft.draft}
                placeholder="https://mirror.example.com/market-of-ai"
                disabled={mirrorSaving}
                aria-invalid={hasMirrorError ? "true" : undefined}
                aria-describedby={hasMirrorError ? "sky-setting-market-mirror-msg" : undefined}
                onChange={(e) => {
                  mirrorDraft.setDraft(e.target.value);
                  if (mirrorError) setMirrorError(null);
                }}
              />
            </Field>
          </fieldset>
        </div>
      </div>
      <PageSaveBar
        mode="edit"
        dirty={mirrorDraft.dirty}
        saving={mirrorSaving}
        dirtySections={
          mirrorDraft.dirty
            ? [{ id: "market-mirror", label: tr("sky.settings.mirrorTitle", "市场镜像源（可选）") }]
            : undefined
        }
        validationIssues={mirrorValidationIssues}
        errorText={mirrorError}
        changeToken={mirrorDraft.changeToken}
        onSave={() => void handleSaveMirror(mirrorDraft.draft)}
        onReset={() => {
          mirrorDraft.reset();
          setMirrorError(null);
        }}
      />
    </div>
  );
}

function SystemUpdatesSettingsTab({
  active,
  focusRequest,
}: {
  active: boolean;
  focusRequest?: SystemUpdatesFocusRequest | null;
}) {
  useUiLocale();
  const bridge = useUiBridge();
  const capabilities = useShellCapabilities();
  const toast = usePaperToast();
  const { preferences, setPreferences } = useUiPreferences();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const settingsContentRef = useRef<HTMLDivElement | null>(null);
  const appUpdatesRowRef = useRef<HTMLDivElement | null>(null);
  const handledFocusSeqRef = useRef(0);

  const [autostart, setAutostart] = useState<AutostartState | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const setAutostartError = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );

  const [bgServices, setBgServices] = useState<BackgroundServicesListResult | null>(null);
  const hasBgServicesRef = useRef(false);
  hasBgServicesRef.current = bgServices !== null;
  const [bgLoading, setBgLoading] = useState(false);
  const [bgLoadError, setBgLoadError] = useState("");
  const [bgRemoving, setBgRemoving] = useState<string | "all" | null>(null);
  const setBgFeedback = useCallback(
    (next: { tone: "ok" | "warn" | "error"; text: string } | null) => {
      if (next) toast.push({ tone: next.tone, text: next.text });
    },
    [toast],
  );

  const loadBackgroundServices = useCallback(async () => {
    if (!bridge) return;
    setBgLoading(true);
    setBgLoadError("");
    try {
      const res = await bridge.invoke<BackgroundServicesListResult>("shell.backgroundServices.list", {});
      setBgServices({
        supported: Boolean(res?.supported),
        services: Array.isArray(res?.services) ? res.services : [],
      });
    } catch (err) {
      const msg = formatVortexError(err);
      if (hasBgServicesRef.current) {
        toast.push({ id: "sky-bg-refresh-err", tone: "error", text: msg });
      } else {
        setBgLoadError(msg);
      }
    } finally {
      setBgLoading(false);
    }
  }, [bridge, toast]);

  const [updateInfo, setUpdateInfo] = useState<DesktopUpdateStatus | null>(null);
  const updateEventSeqRef = useRef(0);
  const [pluginHotUpdate, setPluginHotUpdate] = useState<PluginHotUpdateState | null>(null);
  const [pluginHotUpdateApplying, setPluginHotUpdateApplying] = useState<string | "all" | null>(null);
  const setUpdateActionError = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "error", text: msg });
    },
    [toast],
  );

  useUiEvent("shell.update.changed", (payload) => {
    if (!capabilities.nativeWindowControls || capabilities.runtimeLocation !== "local") return;
    if (payload && typeof payload === "object") {
      updateEventSeqRef.current += 1;
      setUpdateInfo(payload as DesktopUpdateStatus);
    }
  });
  useUiEvent("shell.pluginHotUpdate.changed", (payload) => {
    if (!capabilities.nativeWindowControls || capabilities.runtimeLocation !== "local") return;
    const normalized = normalizePluginHotUpdateState(payload);
    if (normalized) setPluginHotUpdate(normalized);
  });

  useEffect(() => {
    if (!bridge || !capabilities.nativeWindowControls) return;
    let alive = true;
    void bridge
      .invoke<AutostartState>("shell.autostart.get", {})
      .then((res) => {
        if (alive && res) setAutostart({ supported: Boolean(res.supported), enabled: Boolean(res.enabled) });
      })
      .catch(() => {
        if (alive) setAutostart({ supported: false, enabled: false });
      });
    return () => {
      alive = false;
    };
  }, [bridge, capabilities.nativeWindowControls]);

  useEffect(() => {
    if (!active || !bridge || !capabilities.nativeWindowControls) return;
    let alive = true;
    void loadBackgroundServices();
    const seqBefore = updateEventSeqRef.current;
    void bridge
      .invoke<DesktopUpdateStatus>("shell.update.status", {})
      .then((res) => {
        if (alive && res && updateEventSeqRef.current === seqBefore) setUpdateInfo(res);
      })
      .catch(() => {});
    void bridge
      .invoke<PluginHotUpdateState>("shell.pluginHotUpdate.status", {})
      .then((res) => {
        const normalized = normalizePluginHotUpdateState(res);
        if (alive && normalized) setPluginHotUpdate(normalized);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, bridge, capabilities.nativeWindowControls, loadBackgroundServices]);

  useEffect(() => {
    if (!active || focusRequest?.section !== "appUpdates") return;
    const seq = focusRequest.seq;
    if (handledFocusSeqRef.current === seq) return;
    handledFocusSeqRef.current = seq;

    let cancelled = false;
    const scrollToUpdates = () => {
      if (cancelled) return;
      const row = appUpdatesRowRef.current;
      if (!row) return;
      const container = scrollContainerRef.current;
      const containerHeight =
        container && typeof container.getBoundingClientRect === "function"
          ? container.getBoundingClientRect().height
          : 0;
      const hasLayout = !container || containerHeight > 0;
      if (!hasLayout) return;
      if (typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ block: "start", behavior: "auto" });
      }
      if (
        container &&
        typeof row.getBoundingClientRect === "function" &&
        typeof container.getBoundingClientRect === "function"
      ) {
        const containerRect = container.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        if (containerRect.height > 0 && rowRect.height > 0) {
          const delta = rowRect.top - containerRect.top - 12;
          if (Math.abs(delta) > 2) {
            container.scrollTop += delta;
          }
        }
      }
    };

    const stopOnUserScroll = () => {
      cancelled = true;
    };
    const container = scrollContainerRef.current;
    container?.addEventListener("wheel", stopOnUserScroll, { passive: true });
    container?.addEventListener("touchstart", stopOnUserScroll, { passive: true });
    container?.addEventListener("pointerdown", stopOnUserScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => scrollToUpdates());
      if (container) observer.observe(container);
      if (settingsContentRef.current) observer.observe(settingsContentRef.current);
    }

    scrollToUpdates();
    const timers = [60, 200, 450, 750].map((ms) => setTimeout(scrollToUpdates, ms));
    const stopTimer = setTimeout(() => {
      cancelled = true;
      observer?.disconnect();
    }, 900);

    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
      clearTimeout(stopTimer);
      observer?.disconnect();
      container?.removeEventListener("wheel", stopOnUserScroll);
      container?.removeEventListener("touchstart", stopOnUserScroll);
      container?.removeEventListener("pointerdown", stopOnUserScroll);
    };
  }, [active, focusRequest]);

  useUiEvent<AutostartState>("shell.autostart.changed", (payload) => {
    if (!payload) return;
    setAutostart({ supported: Boolean(payload.supported), enabled: Boolean(payload.enabled) });
  });

  const handleCheckUpdate = useCallback(
    async (channel?: "stable" | "beta") => {
      if (!bridge) return;
      setUpdateActionError("");
      const seqBefore = updateEventSeqRef.current;
      try {
        const res = await bridge.invoke<DesktopUpdateStatus>(
          "shell.update.check",
          channel ? { channel } : {},
        );
        if (res && updateEventSeqRef.current === seqBefore) {
          setUpdateInfo(res);
        }
      } catch (err) {
        setUpdateActionError(formatVortexError(err));
      }
    },
    [bridge, setUpdateActionError],
  );

  const handleDownloadUpdate = useCallback(async () => {
    if (!bridge) return;
    setUpdateActionError("");
    try {
      const res = await bridge.invoke<DesktopUpdateStatus>("shell.update.download", {});
      setUpdateInfo(res);
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      setUpdateInfo((prev) =>
        prev && prev.downloadState !== "error"
          ? { ...prev, downloadState: "error", downloadError: rawMessage }
          : prev,
      );
    }
  }, [bridge]);

  const handleOpenDownloaded = useCallback(async () => {
    if (!bridge) return;
    setUpdateActionError("");
    try {
      await bridge.invoke("shell.update.open", {});
    } catch (err) {
      setUpdateActionError(formatVortexError(err));
    }
  }, [bridge]);

  const handleInstallAndRestart = useCallback(async () => {
    if (!bridge) return;
    setUpdateActionError("");
    try {
      await bridge.invoke("shell.update.installAndRestart", {});
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      setUpdateInfo((prev) =>
        prev && prev.installState !== "error"
          ? { ...prev, installState: "error", installError: rawMessage }
          : prev,
      );
    }
  }, [bridge]);

  const handleRevealDownloaded = useCallback(async () => {
    if (!bridge) return;
    setUpdateActionError("");
    try {
      await bridge.invoke("shell.update.reveal", {});
    } catch (err) {
      setUpdateActionError(formatVortexError(err));
    }
  }, [bridge, setUpdateActionError]);

  const handleApplyPluginHotUpdates = useCallback(
    async (pluginId?: string) => {
      if (!bridge) return;
      setPluginHotUpdateApplying(pluginId ?? "all");
      try {
        const res = await bridge.invoke<PluginHotUpdateState>(
          "shell.pluginHotUpdate.apply",
          pluginId ? { pluginId } : {},
        );
        const normalized = normalizePluginHotUpdateState(res);
        if (normalized) setPluginHotUpdate(normalized);
      } catch (err) {
        setUpdateActionError(formatVortexError(err));
      } finally {
        setPluginHotUpdateApplying(null);
      }
    },
    [bridge, setUpdateActionError],
  );

  const handleDismissPluginRollback = useCallback(
    async (noticeId: string) => {
      if (!bridge) return;
      try {
        const res = await bridge.invoke<PluginHotUpdateState>("shell.pluginHotUpdate.dismissNotice", { noticeId });
        const normalized = normalizePluginHotUpdateState(res);
        if (normalized) setPluginHotUpdate(normalized);
      } catch (err) {
        setUpdateActionError(formatVortexError(err));
      }
    },
    [bridge, setUpdateActionError],
  );

  const handleToggleAutostart = async (next: boolean) => {
    if (!bridge || autostartBusy || !autostart?.supported) return;
    setAutostartBusy(true);
    setAutostartError("");
    try {
      const updated = await bridge.invoke<AutostartState>("shell.autostart.set", { enabled: next });
      setAutostart({ supported: Boolean(updated?.supported), enabled: Boolean(updated?.enabled) });
    } catch (err) {
      setAutostartError(formatVortexError(err));
    } finally {
      setAutostartBusy(false);
    }
  };

  const handleRemoveServices = async (labels: string[], mode: string | "all") => {
    if (!bridge || !labels.length || bgRemoving !== null) return;
    setBgRemoving(mode);
    setBgFeedback(null);
    try {
      const res = await bridge.invoke<BackgroundServicesRemoveResult>("shell.backgroundServices.remove", { labels });
      const removed = res?.removed ?? [];
      const skipped = res?.skipped ?? [];
      await loadBackgroundServices();
      if (removed.length > 0 && skipped.length === 0) {
        setBgFeedback({
          tone: "ok",
          text: tr("sky.settings.bgServicesRemoved", "已清理 {count} 项残留后台服务。", { count: removed.length }),
        });
      } else if (skipped.length > 0) {
        setBgFeedback({
          tone: "warn",
          text:
            removed.length > 0
              ? tr("sky.settings.bgServicesPartial", "已清理 {removed} 项，跳过 {skipped} 项（{reason}）。", {
                  removed: removed.length,
                  skipped: skipped.length,
                  reason: skipped[0]?.reason ?? "",
                })
              : tr("sky.settings.bgServicesSkipped", "未清理所选服务：{reason}", {
                  reason: skipped.map((s) => s.reason).join("；"),
                }),
        });
      }
    } catch (err) {
      setBgFeedback({ tone: "error", text: formatVortexError(err) });
    } finally {
      setBgRemoving(null);
    }
  };

  const removableServices = (bgServices?.services ?? []).filter((s) => s.removable && s.state === "stale");
  const autostartDisabled = autostart === null || !autostart.supported || autostartBusy;
  const currentVersionLabel = updateInfo?.currentVersion
    ? tr("sky.settings.updateCurrent", "当前版本：v{version}", {
        version: stripVersionPrefix(updateInfo.currentVersion),
      })
    : tr("sky.settings.updateCurrentLoading", "当前版本：—");
  const buildTrust = normalizeBuildTrust(updateInfo?.buildTrust);
  const isUnofficial = isUnofficialBuildTrust(buildTrust);
  const unofficialReminderEnabled = preferences?.unofficialBuildReminder !== false;

  if (!capabilities.nativeWindowControls) {
    return (
      <div className="paper-scroll-body" ref={scrollContainerRef}>
        <div className="paper-settings sp-standalone-settings" ref={settingsContentRef}>
          <Notice
            tone="info"
            text={tr(
              "sky.settings.systemLocalOnlyNotice",
              "当前连接的是远程运行环境或网页外壳，开机自启、macOS 权限检测与本机安装包更新仅在桌面本机环境可用。",
            )}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="paper-scroll-body" ref={scrollContainerRef}>
      <div className="paper-settings sp-standalone-settings" ref={settingsContentRef}>
        <div className="sp-settings-autosave-head">
          <AutoSaveBadge />
        </div>
        <MacosPermissionsRow active={active} />

        <div className="paper-settings-row" data-setting-row="autostart">
          <div className="paper-settings-heading-row">
            <h2>{tr("sky.settings.autostartTitle", "系统自启")}</h2>
          </div>
          <fieldset>
            <label className={autostartDisabled ? "is-disabled" : undefined}>
              <input
                type="checkbox"
                checked={Boolean(autostart?.enabled)}
                disabled={autostartDisabled}
                onChange={(e) => void handleToggleAutostart(e.target.checked)}
              />
              <span>
                <strong>{tr("sky.settings.autostartLabel", "开机自动启动 Hikoo")}</strong>
              </span>
              {autostart && !autostart.supported && (
                <small>{tr("sky.settings.autostartUnsupported", "")}</small>
              )}
            </label>
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="backgroundServices">
          <div className="paper-settings-heading-row">
            <h2>{tr("sky.settings.bgServicesTitle", "后台服务管理")}</h2>
            <HelpTip
              fieldLabel={tr("sky.settings.bgServicesTitle", "后台服务管理")}
              content={tr(
                "sky.settings.bgServicesDesc",
                "管理本机注册的 Hikoo 后台服务项；当前活跃主服务与受保护实例默认锁定，仅可清理已失效或历史残留项。",
              )}
            />
          </div>
          <fieldset>
            {bgServices === null ? (
              bgLoadError ? (
                <div className="sky-bg-toolbar">
                  <Button size="small" variant="quiet" busy={bgLoading} onClick={() => void loadBackgroundServices()}>
                    {tr("sky.settings.bgServicesRefresh", "刷新")}
                  </Button>
                </div>
              ) : (
                <EmptyState
                  inline
                  loading
                  skeletonLines={2}
                  loadingText={tr("sky.settings.bgServicesLoading", "正在扫描本机后台服务…")}
                />
              )
            ) : !bgServices.supported ? (
              <p className="paper-settings-status">
                {tr("sky.settings.bgServicesUnsupported", "当前平台无需管理 macOS LaunchAgents 后台服务。")}
              </p>
            ) : (
              <>
                <div className="sky-bg-toolbar">
                  <span className="sky-bg-summary">
                    {removableServices.length > 0
                      ? tr("sky.settings.bgServicesCountStale", "共 {total} 项 · 发现 {stale} 项可清理残留", {
                          total: bgServices.services.length,
                          stale: removableServices.length,
                        })
                      : bgServices.services.length > 0
                        ? tr("sky.settings.bgServicesCountClean", "共 {total} 项 · 无历史残留", {
                            total: bgServices.services.length,
                          })
                        : tr("sky.settings.bgServicesEmpty", "当前未注册任何开机后台服务，无历史残留。")}
                  </span>
                  <div className="sky-bg-toolbar-actions">
                    <Button
                      size="small"
                      variant="quiet"
                      busy={bgLoading}
                      disabled={bgRemoving !== null}
                      onClick={() => void loadBackgroundServices()}
                    >
                      {tr("sky.settings.bgServicesRefresh", "刷新")}
                    </Button>
                    {removableServices.length > 0 && (
                      <Button
                        size="small"
                        variant="danger"
                        busy={bgRemoving === "all"}
                        disabled={bgLoading || bgRemoving !== null}
                        data-action="clean-all-stale-services"
                        onClick={() =>
                          void handleRemoveServices(
                            removableServices.map((s) => s.label),
                            "all",
                          )
                        }
                      >
                        {tr("sky.settings.bgServicesCleanAll", "一键清理残留（{count}）", {
                          count: removableServices.length,
                        })}
                      </Button>
                    )}
                  </div>
                </div>
                {bgServices.services.length > 0 && (
                  <ul className="sky-bg-list" data-bg-services-list="">
                    {bgServices.services.map((item) => {
                      const canClean = item.removable && item.state === "stale";
                      const pathText = item.home ?? item.plistPath;
                      const stateTitle =
                        item.state === "current"
                          ? tr("sky.settings.bgServicesStateCurrent", "当前活跃后台服务")
                          : item.state === "stale"
                            ? tr("sky.settings.bgServicesStateStale", "历史残留后台服务")
                            : tr("sky.settings.bgServicesStateProtected", "受保护后台服务");
                      const secondaryText = pathText && pathText !== item.label ? `${item.label} · ${pathText}` : item.label;
                      return (
                        <li
                          key={item.label}
                          className={`sky-bg-item is-${item.state}`}
                          data-bg-service-state={item.state}
                        >
                          <div className="sky-bg-main">
                            <div className="sky-bg-head">
                              <span className="sky-bg-title">{stateTitle}</span>
                              <StatusBadge
                                tone={item.state === "current" ? "ok" : item.state === "stale" ? "waiting" : "idle"}
                              >
                                {item.reason || stateTitle}
                              </StatusBadge>
                            </div>
                            <code className="sky-bg-path" title={secondaryText}>
                              {secondaryText}
                            </code>
                          </div>
                          {canClean && (
                            <Button
                              size="small"
                              variant="quiet"
                              className="sky-bg-clean-btn"
                              busy={bgRemoving === item.label}
                              disabled={bgLoading || bgRemoving !== null}
                              onClick={() => void handleRemoveServices([item.label], item.label)}
                            >
                              {tr("sky.settings.bgServicesCleanOne", "清理")}
                            </Button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
            {bgLoadError && <Notice tone="error" text={bgLoadError} />}
          </fieldset>
        </div>

        <div className="paper-settings-row" data-setting-row="appUpdates" ref={appUpdatesRowRef}>
          <h2>{tr("sky.settings.updateTitle", "应用版本与更新")}</h2>
          <fieldset>
            <div className="sky-update-header">
              <div className="sky-uc-card-title-row">
                <strong className="sky-update-version">{currentVersionLabel}</strong>
                {isUnofficial && (
                  <StatusBadge tone="waiting">
                    {tr("sky.update.unofficialBadge", "非官方版本")}
                  </StatusBadge>
                )}
              </div>
              {updateInfo && !isUnofficial && (
                <div className="sky-update-channels" role="group" aria-label={tr("sky.settings.updateTitle", "应用版本与更新")}>
                  <Button
                    size="small"
                    variant={updateInfo.channel === "stable" ? "primary" : "quiet"}
                    disabled={updateInfo.status === "checking" || updateInfo.downloadState === "downloading"}
                    onClick={() => void handleCheckUpdate("stable")}
                  >
                    {tr("sky.settings.updateChannelStable", "稳定版")}
                  </Button>
                  <Button
                    size="small"
                    variant={updateInfo.channel === "beta" ? "primary" : "quiet"}
                    disabled={updateInfo.status === "checking" || updateInfo.downloadState === "downloading"}
                    onClick={() => void handleCheckUpdate("beta")}
                  >
                    {tr("sky.settings.updateChannelBeta", "预览版")}
                  </Button>
                </div>
              )}
            </div>

            {isUnofficial && (
              <div className="sky-unofficial-guide" data-unofficial-build-guide="true" data-build-trust-reason={buildTrust.reason}>
                <Notice tone="warn" text={formatUnofficialBuildWarning()} />
                <p className="sky-uc-repo-line">
                  <span>{tr("sky.update.officialRepoLabel", "官方仓库：")}</span>
                  <code data-unofficial-repo-url={buildTrust.repositoryUrl}>{buildTrust.repositoryUrl}</code>
                </p>
                <div className="sky-update-toolbar">
                  <Button
                    size="small"
                    variant="primary"
                    data-action="update-open-official-releases"
                    onClick={() => void bridge?.openExternal?.(buildTrust.releasesUrl)}
                  >
                    {tr("sky.update.openOfficialReleasesBtn", "前往官方仓库更新")}
                  </Button>
                </div>
                <label className="sky-unofficial-reminder-toggle">
                  <input
                    type="checkbox"
                    data-setting-toggle="unofficialBuildReminder"
                    checked={unofficialReminderEnabled}
                    onChange={(e) => void setPreferences({ unofficialBuildReminder: e.target.checked })}
                  />
                  <span>
                    <strong>{tr("sky.update.unofficialReminderLabel", "非官方版本提醒")}</strong>
                    <small>
                      {tr(
                        "sky.update.unofficialReminderHint",
                        "开启时在顶栏右上角显示提醒入口；关闭后不再主动提醒，但不会解除自动更新与官方插件热更新拦截。",
                      )}
                    </small>
                  </span>
                </label>
              </div>
            )}

            <div className="sky-update-toolbar">
              <Button
                size="small"
                variant={isUnofficial ? "default" : "primary"}
                className="sky-update-check-btn"
                busy={updateInfo?.status === "checking"}
                disabled={!bridge || updateInfo?.status === "checking" || updateInfo?.downloadState === "downloading"}
                onClick={() => void handleCheckUpdate()}
              >
                {updateInfo?.status === "checking"
                  ? tr("sky.settings.updateCheckingBtn", "检查中…")
                  : tr("sky.settings.updateCheckBtn", "检查更新")}
              </Button>
              {!isUnofficial && updateInfo?.downloadPageUrl && (
                <Button
                  size="small"
                  variant="quiet"
                  onClick={() => void bridge?.openExternal?.(updateInfo.downloadPageUrl)}
                >
                  {tr("sky.settings.updateOpenDownloadPage", "打开下载页")}
                </Button>
              )}
            </div>

            {!isUnofficial && updateInfo?.status === "up-to-date" && (() => {
              const current = stripVersionPrefix(updateInfo.currentVersion);
              const latest = updateInfo.latest?.version ? stripVersionPrefix(updateInfo.latest.version) : "";
              const isAhead = Boolean(latest && (compareDisplaySemver(current, latest) ?? 0) > 0);
              return (
                <p className="paper-settings-status">
                  {isAhead
                    ? tr("sky.settings.updateAhead", "当前版本 v{current}（领先当前渠道 v{latest}）。", {
                        current,
                        latest,
                      })
                    : tr("sky.settings.updateUpToDate", "当前已是最新版本（v{version}）。", {
                        version: current,
                      })}
                </p>
              );
            })()}
            {!isUnofficial && updateInfo?.status === "unavailable" && (
              <p className="paper-settings-status">
                {tr("sky.settings.updateUnavailable", "当前平台（{os}/{arch}）暂未发布该渠道安装包。", {
                  os: updateInfo.os,
                  arch: updateInfo.arch,
                })}
              </p>
            )}
            {!isUnofficial && updateInfo?.status === "error" && updateInfo.error && (
              <ActionableErrorNotice
                error={Object.assign(new Error(updateInfo.error), { code: "UNAVAILABLE" })}
                overrides={{
                  UNAVAILABLE: tr("sky.settings.updateCheckErrorFallback", "检查更新失败，请检查网络连接后重试。"),
                }}
                onRetry={() => void handleCheckUpdate()}
              />
            )}

            {!isUnofficial && (updateInfo?.status === "update-available" || updateInfo?.status === "update-required") &&
              updateInfo.latest && (() => {
                const latest = updateInfo.latest;
                const isManualChannel = Boolean(updateInfo.manualChannelUpgradeOnly);
                const upgradeUrl = resolveManualUpgradeUrl(latest.githubReleaseUrl, updateInfo.downloadPageUrl);
                const hasDownloadError =
                  !isManualChannel &&
                  (updateInfo.downloadState === "error" ||
                    (updateInfo.downloadState !== "verified" && Boolean(updateInfo.downloadError)));
                const hasInstallError =
                  !isManualChannel &&
                  updateInfo.downloadState === "verified" &&
                  (updateInfo.installState === "error" || Boolean(updateInfo.installError));
                const noteBlocks = latest.notesMd ? parseReleaseNotesBlocks(latest.notesMd) : [];
                const manualNoticeText = isManualChannel
                  ? formatManualChannelCopy({
                      required: updateInfo.status === "update-required",
                      version: latest.version,
                      minSupportedVersion: updateInfo.minSupportedVersion,
                      installFormat: updateInfo.installFormat,
                      os: updateInfo.os,
                      detailed: true,
                    })
                  : "";
                return (
                <>
                  {isManualChannel ? (
                    <Notice
                      tone={updateInfo.status === "update-required" ? "error" : "warn"}
                      text={manualNoticeText}
                    />
                  ) : hasDownloadError ? (
                    <Notice
                      tone="error"
                      text={
                        updateInfo.status === "update-required"
                          ? tr("sky.settings.updateRequiredDownloadFailed", "强制更新至 v{version} 失败：{reason}", {
                              version: latest.version,
                              reason: formatUpdateFailureReason("download", updateInfo.downloadError),
                            })
                          : tr("sky.settings.updateAvailableDownloadFailed", "更新至 v{version} 失败：{reason}", {
                              version: latest.version,
                              reason: formatUpdateFailureReason("download", updateInfo.downloadError),
                            })
                      }
                      actions={
                        <Button
                          size="small"
                          variant="default"
                          data-action="update-retry-download"
                          onClick={() => void handleDownloadUpdate()}
                        >
                          {tr("sky.settings.updateRetryDownload", "重新下载")}
                        </Button>
                      }
                    />
                  ) : hasInstallError ? (
                    <Notice
                      tone="error"
                      text={
                        updateInfo.canAutoInstall
                          ? tr(
                              "sky.settings.updateInstallErrorFallback",
                              "自动安装更新失败，可重试或改点「打开安装包」手动安装。",
                            )
                          : tr(
                              "sky.settings.updateHandoffErrorFallback",
                              "打开安装包并交接退出失败，可重试或改点「仅打开安装包」手动安装。",
                            )
                      }
                      actions={
                        <Button size="small" variant="default" onClick={() => void handleInstallAndRestart()}>
                          {tr("sky.settings.updateRetryInstall", "重试")}
                        </Button>
                      }
                    />
                  ) : (
                    <Notice
                      tone={updateInfo.status === "update-required" ? "error" : "warn"}
                      text={
                        updateInfo.status === "update-required"
                          ? tr(
                              "sky.settings.updateRequiredNotice",
                              "当前版本低于服务端最低兼容版本（v{min}），请尽快升级至 v{version}。",
                              {
                                min: updateInfo.minSupportedVersion ?? latest.version,
                                version: latest.version,
                              },
                            )
                          : tr(
                              "sky.settings.updateAvailableNotice",
                              "发现新版本 v{version}，可一键下载并自动校验后安装。",
                              {
                                version: latest.version,
                              },
                            )
                      }
                    />
                  )}
                  {!isManualChannel && latest.sha256 && (
                    <div className="sky-update-meta">
                      <span>SHA-256: {latest.sha256.slice(0, 16)}…</span>
                      {latest.fileSize ? <span>{formatBytes(latest.fileSize)}</span> : null}
                    </div>
                  )}
                  {noteBlocks.length > 0 && (
                    <div className="sky-update-notes">
                      {noteBlocks.map((block, idx) =>
                        block.kind === "heading" ? (
                          <div className="sky-update-notes-heading" key={idx}>
                            {block.text}
                          </div>
                        ) : block.kind === "list" ? (
                          <ul className="sky-update-notes-list" key={idx}>
                            {block.items.map((item, itemIdx) => (
                              <li key={itemIdx}>{item}</li>
                            ))}
                          </ul>
                        ) : (
                          <p className="sky-update-notes-para" key={idx}>
                            {block.text}
                          </p>
                        ),
                      )}
                    </div>
                  )}
                  <div className="sky-update-toolbar">
                    {isManualChannel ? (
                      upgradeUrl ? (
                        <Button
                          size="small"
                          variant="primary"
                          data-action="update-open-download-page"
                          onClick={() => void bridge?.openExternal?.(upgradeUrl)}
                        >
                          {tr("sky.settings.updateOpenDownloadPageUpgrade", "前往下载页升级")}
                        </Button>
                      ) : null
                    ) : updateInfo.downloadState !== "verified" ? (
                      <Button
                        size="small"
                        variant="primary"
                        busy={updateInfo.downloadState === "downloading"}
                        disabled={updateInfo.downloadState === "downloading"}
                        onClick={() => void handleDownloadUpdate()}
                      >
                        {updateInfo.downloadState === "downloading"
                          ? tr("sky.settings.updateDownloading", "正在下载并校验… {done}{total}", {
                              done: formatBytes(updateInfo.downloadedBytes),
                              total: updateInfo.totalBytes > 0 ? ` / ${formatBytes(updateInfo.totalBytes)}` : "",
                            })
                          : hasDownloadError
                            ? tr("sky.settings.updateRetryDownloadBtn", "重新下载安装包")
                            : tr("sky.settings.updateDownloadBtn", "下载并校验安装包")}
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="small"
                          variant="primary"
                          busy={updateInfo.installState === "installing"}
                          disabled={updateInfo.installState === "installing"}
                          data-action="update-install-restart"
                          onClick={() => void handleInstallAndRestart()}
                        >
                          {updateInfo.canAutoInstall
                            ? updateInfo.installState === "installing"
                              ? tr("sky.settings.updateInstalling", "正在安装更新并重启…")
                              : tr("sky.settings.updateInstallRestart", "一键安装并重启")
                            : updateInfo.installState === "installing"
                              ? tr("sky.settings.updateOpeningAndQuitting", "正在打开安装包并退出…")
                              : updateInfo.installFormat === "tar.gz"
                                ? tr("sky.settings.updateOpenArchiveAndQuit", "打开压缩包并退出")
                                : tr("sky.settings.updateOpenAndQuit", "打开安装包并退出")}
                        </Button>
                        <Button
                          size="small"
                          variant="default"
                          data-action="update-open-installer"
                          disabled={updateInfo.installState === "installing"}
                          onClick={() => void handleOpenDownloaded()}
                        >
                          {updateInfo.canAutoInstall
                            ? tr("sky.settings.updateOpenInstaller", "打开安装包")
                            : tr("sky.settings.updateOpenInstallerOnly", "仅打开安装包")}
                        </Button>
                        <Button
                          size="small"
                          variant="quiet"
                          disabled={updateInfo.installState === "installing"}
                          onClick={() => void handleRevealDownloaded()}
                        >
                          {tr("sky.settings.updateRevealInstaller", "在文件夹中显示")}
                        </Button>
                      </>
                    )}
                  </div>
                  {!isManualChannel && updateInfo.downloadState === "verified" && updateInfo.downloadedPath && (
                    <p className="paper-settings-status">
                      {!updateInfo.canAutoInstall && updateInfo.installFormat === "tar.gz"
                        ? tr(
                            "sky.settings.updateVerifiedTarGzHint",
                            "SHA-256 校验通过：{path}（打开后请解压并运行 install.sh 原地升级）",
                            { path: updateInfo.downloadedPath },
                          )
                        : tr("sky.settings.updateVerifiedHint", "SHA-256 校验通过：{path}", {
                            path: updateInfo.downloadedPath,
                          })}
                    </p>
                  )}
                </>
                );
              })()}

            <div className="sky-hot-update-section" data-update-section="pluginHotUpdates">
              <h3 className="sky-hot-update-heading">{tr("sky.hotUpdate.settingsTitle", "官方插件热更新")}</h3>
              {isUnofficial ? (
                <p className="paper-settings-note" data-hot-update-unofficial="true">
                  {tr(
                    "sky.hotUpdate.unofficialSettingsNote",
                    "当前为非官方构建，不支持官方插件自动更新。点击上方「检查更新」仅刷新市场已装扩展。",
                  )}
                </p>
              ) : (
                <p className="paper-settings-note">
                  {tr(
                    "sky.hotUpdate.settingsDesc",
                    "官方插件支持后台静默下载、官方签名校验与免重启平滑切换；有活跃会话或未保存草稿时将自动延后，绝不打断当前工作。",
                  )}{" "}
                  {tr(
                    "sky.hotUpdate.unifiedCheckHint",
                    "点击上方「检查更新」将同步检查桌面端、官方插件热更新与市场已装扩展。",
                  )}
                </p>
              )}
              {!isUnofficial && pluginHotUpdate && pluginHotUpdate.items.filter((item) => item.phase === "ready").length > 1 && (
                <div className="sky-update-toolbar">
                  <Button
                    size="small"
                    variant="primary"
                    data-action="plugin-hot-update-apply-all"
                    busy={pluginHotUpdateApplying === "all" || pluginHotUpdate.status === "applying"}
                    disabled={!bridge || pluginHotUpdateApplying !== null || pluginHotUpdate.status === "applying"}
                    onClick={() => void handleApplyPluginHotUpdates()}
                  >
                    {tr("sky.hotUpdate.applyAllBtn", "应用全部就绪更新")}
                  </Button>
                </div>
              )}

              {!isUnofficial && pluginHotUpdate?.status === "error" && (
                <Notice
                  tone="error"
                  text={formatHotUpdateFailureCopy(pluginHotUpdate.errorCode)}
                  actions={
                    <Button size="small" variant="default" onClick={() => void handleCheckUpdate()}>
                      {tr("sky.settings.updateCheckBtn", "检查更新")}
                    </Button>
                  }
                />
              )}

              {!isUnofficial && pluginHotUpdate && pluginHotUpdate.items.length === 0 && pluginHotUpdate.status !== "checking" && pluginHotUpdate.status !== "error" && (
                <p className="paper-settings-status">
                  {tr("sky.hotUpdate.upToDate", "所有已安装的官方插件均为最新版本。")}
                  {pluginHotUpdate.checkedAt
                    ? ` · ${tr("sky.hotUpdate.lastChecked", "最近检查：{time}", {
                        time: new Date(pluginHotUpdate.checkedAt).toLocaleTimeString(),
                      })}`
                    : ""}
                </p>
              )}

              {!isUnofficial && pluginHotUpdate && pluginHotUpdate.items.length > 0 && (
                <ul className="sky-hot-update-list" data-plugin-hot-update-list="true">
                  {pluginHotUpdate.items.map((item: PluginHotUpdateItemStatus) => {
                    const title = resolveHotUpdatePluginTitle(item.pluginId, item.title);
                    const curVer = item.currentVersion?.replace(/^v/i, "");
                    const nextVer = item.targetVersion.replace(/^v/i, "");
                    const phaseCopy = formatHotUpdatePhaseCopy(item);
                    const itemClass = [
                      "sky-hot-update-item",
                      item.phase === "ready" ? "is-ready" : "",
                      item.phase === "queued-apply" || item.phase === "applying" ? "is-queued" : "",
                      item.phase === "quarantined" ? "is-quarantined" : "",
                    ]
                      .filter(Boolean)
                      .join(" ");
                    return (
                      <li className={itemClass} key={`${item.pluginId}@${item.targetVersion}`} data-plugin-id={item.pluginId} data-phase={item.phase}>
                        <div className="sky-hot-update-item-info">
                          <div className="sky-hot-update-item-head">
                            <span className="sky-hot-update-item-name">{title}</span>
                            <span className="sky-hot-update-item-ver">
                              {curVer ? `v${curVer} → v${nextVer}` : `v${nextVer}`}
                            </span>
                          </div>
                          <p className="sky-hot-update-item-phase">{phaseCopy}</p>
                        </div>
                        {item.phase === "ready" && (
                          <Button
                            size="small"
                            variant="primary"
                            data-action="plugin-hot-update-apply-one"
                            busy={pluginHotUpdateApplying === item.pluginId}
                            disabled={!bridge || pluginHotUpdateApplying !== null}
                            onClick={() => void handleApplyPluginHotUpdates(item.pluginId)}
                          >
                            {tr("sky.hotUpdate.applyOneBtn", "点击应用")}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {pluginHotUpdate && pluginHotUpdate.recentRollbacks.length > 0 && (
                <div className="sky-hot-update-rollbacks" data-plugin-hot-update-rollbacks="true">
                  <p className="sky-hot-update-rollbacks-title">
                    {tr("sky.hotUpdate.recentRollbacksTitle", "最近自动回退记录")}
                  </p>
                  {pluginHotUpdate.recentRollbacks.map((notice) => (
                    <Notice
                      key={notice.id}
                      tone="warn"
                      text={formatHotUpdateRollbackCopy(notice)}
                      actions={
                        <Button
                          size="small"
                          variant="quiet"
                          data-action="hot-update-dismiss-rollback"
                          onClick={() => void handleDismissPluginRollback(notice.id)}
                        >
                          {tr("sky.hotUpdate.bannerDismissBtn", "知道了")}
                        </Button>
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          </fieldset>
        </div>
      </div>
    </div>
  );
}

export function SettingsView({
  active = true,
  activeTab,
  onTabChange,
  pathInstalled,
  onOpenPath,
  gateInstalled = false,
  onOpenGateProxy,
  onHarnessChanged,
  onCredentialsChanged,
  harnessFocusRequest,
  credentialsFocusRequest,
  externalMcpFocusRequest,
  systemUpdatesFocusRequest,
  onReturnFromHarnessScan,
  evaluationMode = EVALUATION_FEATURE_MODE,
  runtimeState = null,
}: SettingsViewProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [networkHasError, setNetworkHasError] = useState(false);

  const evaluationEnabled = isEvaluationFeatureEnabled(evaluationMode);
  const showHarnessTab = !pathInstalled;
  const effectiveActiveTab: SettingsTabId = !showHarnessTab && activeTab === "harness" ? "general" : activeTab;
  const tabs: PaperTabItem[] = [
    {
      id: "general",
      label: tr("sky.settings.tabGeneral", "常规与对话"),
      content: (
        <GeneralSettingsTab
          active={active && effectiveActiveTab === "general"}
          pathInstalled={pathInstalled}
          onOpenPath={onOpenPath}
          onOpenHarnessFallback={() => onTabChange("harness")}
          evaluationEnabled={evaluationEnabled}
          externalMcpFocusRequest={externalMcpFocusRequest}
        />
      ),
    },
    {
      id: "appearance",
      label: tr("sky.settings.tabAppearance", "外观与手感"),
      content: (
        <StandaloneSettingsPanel
          showWindowFrame
          showFeedbackOrb
          showAutoSaveBadge
          showQuotaAutoRefresh={false}
          showDefaultWorkspacesDir={false}
          showDefaultTerminal={false}
        />
      ),
    },
    {
      id: "credentials",
      label: tr("sky.settings.tabCredentials", "凭据与授权"),
      content: (
        <CredentialsSettingsTab
          key={runtimeState?.activeTarget.hostId ?? bridge?.nodeId ?? "local"}
          nodeId={runtimeState?.activeTarget.hostId ?? bridge?.nodeId ?? "local"}
          active={active && effectiveActiveTab === "credentials"}
          focusRequest={credentialsFocusRequest}
          onChanged={onCredentialsChanged}
        />
      ),
    },
    {
      id: "network",
      label: tr("sky.settings.tabNetwork", "网络与市场"),
      hasError: networkHasError,
      content: (
        <NetworkMarketSettingsTab
          onHasErrorChange={setNetworkHasError}
          gateInstalled={gateInstalled}
          onOpenGateProxy={onOpenGateProxy}
        />
      ),
    },
    {
      id: "remote",
      label: tr("sky.settings.tabRemote", "远程接入"),
      content: (
        <RemoteSettingsTab
          key={runtimeState?.activeTarget.hostId ?? bridge?.nodeId ?? "local"}
          active={active && effectiveActiveTab === "remote"}
        />
      ),
    },
    {
      id: "system",
      label: tr("sky.settings.tabSystem", "系统与更新"),
      content: (
        <SystemUpdatesSettingsTab
          active={active && effectiveActiveTab === "system"}
          focusRequest={systemUpdatesFocusRequest}
        />
      ),
    },
    ...(showHarnessTab
      ? [
          {
            id: "harness",
            label: tr("sky.settings.tabHarnessFallback", "本机引擎兜底"),
            content: (
              <HarnessManagerPanel
                active={active && effectiveActiveTab === "harness"}
                focusRequest={harnessFocusRequest}
                onReturnDraft={onReturnFromHarnessScan}
                onChanged={onHarnessChanged}
              />
            ),
          } satisfies PaperTabItem,
        ]
      : []),
  ];

  return (
    <>
      <SingleNodeScopeBar runtimeState={runtimeState} />
      <PaperTabs
        className="hikoo-page-tabs"
        surface="embedded"
        tabs={tabs}
        activeId={effectiveActiveTab}
        onChange={(id) => onTabChange(id as SettingsTabId)}
        ariaLabel={tr("sky.settings.tabsAria", "设置分区")}
      />
    </>
  );
}
