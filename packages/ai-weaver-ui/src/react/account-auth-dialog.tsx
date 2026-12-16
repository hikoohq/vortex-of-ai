import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type HarnessAccountAuthStatusResult,
  type HarnessAccountRecord,
  type HarnessAccountsChangedEvent,
  type HarnessAccountSummary,
  type HarnessAuthStartResult,
  type HarnessAuthState,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import { Button, Notice, StatusBadge, type StatusTone } from "./controls.js";
import { formatVortexError, type VortexErrorLike } from "./errors.js";
import { Field, focusFormField } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { LightDialog } from "./surfaces.js";

type StartResponse = HarnessAuthStartResult & { warnings?: Array<{ code: string }> };

export function harnessAccountStateMeta(
  state: HarnessAuthState | undefined,
  pending?: boolean,
): { tone: StatusTone; label: string } {
  if (pending) return { tone: "working", label: tr("shared.harnessAccounts.state.pending", "登录中") };
  switch (state) {
    case "logged-in":
      return { tone: "ok", label: tr("shared.harnessAccounts.state.loggedIn", "已登录") };
    case "logged-out":
      return { tone: "idle", label: tr("shared.harnessAccounts.state.loggedOut", "未登录") };
    case "unsupported":
      return { tone: "error", label: tr("shared.harnessAccounts.state.unsupported", "不支持") };
    default:
      return { tone: "waiting", label: tr("shared.harnessAccounts.state.unknown", "状态未知") };
  }
}

export function describeAccountAuthReason(reason?: string): string {
  switch (reason) {
    case "LOGIN_EXPIRED":
      return tr("shared.harnessAccounts.reason.LOGIN_EXPIRED", "登录授权已超时，请重试。");
    case "LOGIN_FAILED":
      return tr("shared.harnessAccounts.reason.LOGIN_FAILED", "登录失败，请检查网络连接或账号状态后重试。");
    case "HARNESS_UNCONFIRMED":
      return tr(
        "shared.harnessAccounts.reason.HARNESS_UNCONFIRMED",
        "这个 AI 工具还没有确认信任。请先在「配置与原生能力」里确认信任，再登录。",
      );
    case "HARNESS_UNAVAILABLE":
      return tr(
        "shared.harnessAccounts.reason.HARNESS_UNAVAILABLE",
        "找不到可用的 AI 引擎，请先在「命途」检查安装路径后再试。",
      );
    case "IDENTITY_LOGIN_UNSUPPORTED":
      return tr(
        "shared.harnessAccounts.reason.IDENTITY_LOGIN_UNSUPPORTED",
        "当前 AI 引擎暂不支持自动查询或托管官方账号登录，请直接打开该客户端确认。",
      );
    default: {
      const trimmed = reason?.trim();
      if (!trimmed) {
        return tr("shared.harnessAccounts.reason.LOGIN_FAILED", "登录失败，请检查网络连接或账号状态后重试。");
      }
      const mapped = formatVortexError({ details: { code: trimmed }, message: trimmed });
      if (mapped !== trimmed) return mapped;
      return /[\u4e00-\u9fff]/.test(trimmed)
        ? trimmed
        : tr("shared.harnessAccounts.reason.LOGIN_FAILED", "登录失败，请检查网络连接或账号状态后重试。");
    }
  }
}

export const ACCOUNT_ENGINE_NAMES: Readonly<Record<string, string>> = {
  "claude-code-cli": "Claude Code",
  "claude-code": "Claude Code",
  "codex-cli": "Codex",
  "opencode-cli": "OpenCode",
  "kimi-cli": "Kimi",
  "kimi-desktop": "Kimi",
  "zcode-cli": "ZCode",
  "dsh-cli": "DeepSeek Harness (dsh)",
  "qwen-code-cli": "Qwen Code",
  "qwen-code": "Qwen Code",
  "trae-cli": "Trae",
  "trae-cn-cli": "Trae CN",
  "grok-cli": "Grok CLI",
  "minimax-code-cli": "MiniMax Code",
  "antigravity-cli": "Antigravity CLI",
  "codebuddy-cli": "CodeBuddy",
  "codebuddy-cn-cli": "CodeBuddy CN",
  "qoder-cli": "Qoder",
  "qoder-cn-cli": "Qoder CN",
  "antigravity-desktop": "Antigravity",
  "workbuddy-desktop": "WorkBuddy",
  "workbuddy-ai-desktop": "WorkBuddy AI",
  "traework-desktop": "TRAE",
  "traework-cn-desktop": "TRAE CN",
  "gemini-cli": "Gemini CLI",
  "copilot-cli": "GitHub Copilot CLI",
  "cursor-cli": "Cursor Agent CLI",
  "kiro-cli": "Kiro CLI",
  "amp-cli": "Amp CLI",
  "droid-cli": "Factory Droid CLI",
  "auggie-cli": "Auggie CLI",
  "goose-cli": "Goose CLI",
  "aider-cli": "Aider",
  "aider": "Aider",
  "cline-cli": "Cline CLI",
  "vibe-cli": "Mistral Vibe CLI",
  "openhands-cli": "OpenHands CLI",
  "pi-cli": "Pi Coding Agent",
  "cursor-desktop": "Cursor",
  "windsurf-desktop": "Windsurf",
  "kiro-desktop": "Kiro",
  "zed-desktop": "Zed",
};

export function resolveAccountEngineName(targetId?: string, fallbackName?: string): string {
  const id = targetId?.trim() ?? "";
  const explicit = fallbackName?.trim() ?? "";
  if (explicit && explicit !== id) return explicit;
  if (id && ACCOUNT_ENGINE_NAMES[id]) return ACCOUNT_ENGINE_NAMES[id];
  if (explicit) return explicit;
  if (id) return id;
  return tr("shared.harnessAccounts.defaultEngine", "该 AI 引擎");
}

export function formatAccountStatusRefresh(
  res: Pick<HarnessAccountAuthStatusResult, "state" | "supported" | "reason" | "targetId">,
  accountLabel?: string,
): { text: string; isError: boolean } {
  const engine = resolveAccountEngineName(res.targetId);
  if (res.reason === "HARNESS_UNAVAILABLE") {
    return {
      isError: true,
      text: tr(
        "shared.harnessAccounts.refresh.unavailable",
        "暂时无法确认这个账号的登录状态，因为找不到可用的 {engine}。请先在「命途」检查安装路径，再回来点刷新。",
        { engine },
      ),
    };
  }
  if (res.reason === "IDENTITY_LOGIN_UNSUPPORTED" || res.state === "unsupported" || res.supported === false) {
    return {
      isError: true,
      text: tr(
        "shared.harnessAccounts.refresh.unsupported",
        "{engine} 暂不支持自动查询登录状态，请直接打开该客户端确认。",
        { engine },
      ),
    };
  }
  if (res.reason === "HARNESS_UNCONFIRMED") {
    return {
      isError: true,
      text: tr(
        "shared.harnessAccounts.refresh.unconfirmed",
        "暂时查不到这个账号的登录状态，因为 {engine} 还没有确认信任。请先在「命途」里确认信任，再回来点刷新。",
        { engine },
      ),
    };
  }
  if (res.state === "unknown") {
    return {
      isError: true,
      text: res.reason
        ? describeAccountAuthReason(res.reason)
        : tr(
            "shared.harnessAccounts.refresh.unknown",
            "{engine} 暂不支持自动查询登录状态，或客户端未返回结果。请直接打开该客户端确认。",
            { engine },
          ),
    };
  }
  const meta = harnessAccountStateMeta(res.state);
  return {
    isError: false,
    text: accountLabel
      ? tr("shared.harnessAccounts.checkedOneOk", "已刷新「{label}」登录态：{state}。", {
          label: accountLabel,
          state: meta.label,
        })
      : tr("shared.identity.accountRefreshed", "账号登录态已刷新：{state}。", { state: meta.label }),
  };
}

export function formatAccountError(error: unknown): string {
  const err = error as VortexErrorLike | null;
  const detailCode = typeof err?.details?.code === "string" ? err.details.code : undefined;
  if (detailCode === "ACCOUNT_IN_USE") {
    const usedBy = Array.isArray(err?.details?.usedBy)
      ? (err.details.usedBy as Array<{ identityName?: string; identityId?: string }>)
      : [];
    const sep = i18n.get().toLowerCase().startsWith("zh") ? "、" : ", ";
    const names = usedBy.map((u) => u.identityName || u.identityId || "").filter(Boolean).join(sep);
    return tr(
      "shared.harnessAccounts.inUseGuard",
      "已被 {count} 个身份引用（{names}），请先在「命途」解绑后再删除。",
      { count: usedBy.length, names: names || "—" },
    );
  }
  return formatVortexError(error, {
    HARNESS_UNCONFIRMED: () => describeAccountAuthReason("HARNESS_UNCONFIRMED"),
    HARNESS_UNAVAILABLE: () => describeAccountAuthReason("HARNESS_UNAVAILABLE"),
    IDENTITY_LOGIN_UNSUPPORTED: () => describeAccountAuthReason("IDENTITY_LOGIN_UNSUPPORTED"),
    LOGIN_EXPIRED: () => describeAccountAuthReason("LOGIN_EXPIRED"),
    LOGIN_FAILED: () => describeAccountAuthReason("LOGIN_FAILED"),
  });
}

export { AccountQuotaSlot, type AccountQuotaSlotProps } from "./quota-display.js";

export interface AccountAuthDialogProps {
  open: boolean;
  targetId: string;
  targetName?: string;
  harnessId?: string;
  /** Existing account for re-login; omit to create a new managed account and sign in. */
  account?: Pick<HarnessAccountSummary, "id" | "label" | "accountLabel" | "lastAuthState"> | null;
  onClose: () => void;
  /** Invoked immediately after a new account record is created in the pool. */
  onCreated?: (account: HarnessAccountRecord) => void;
  /** Invoked once the account reaches `logged-in`. */
  onAuthenticated?: (account: Pick<HarnessAccountRecord, "id" | "targetId" | "label" | "accountLabel">) => void;
}

export function AccountAuthDialog({
  open,
  targetId,
  targetName,
  harnessId,
  account,
  onClose,
  onCreated,
  onAuthenticated,
}: AccountAuthDialogProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const labelInputId = useId();

  const [label, setLabel] = useState("");
  const [activeAccount, setActiveAccount] = useState<Pick<
    HarnessAccountRecord,
    "id" | "targetId" | "label" | "accountLabel"
  > | null>(null);
  const [flow, setFlow] = useState<StartResponse | null>(null);
  const [phase, setPhase] = useState<"name" | "starting" | "pending" | "error">("name");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [needsManualRefresh, setNeedsManualRefresh] = useState(false);
  const [checking, setChecking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const startedForSessionRef = useRef(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const activeAccountRef = useRef(activeAccount);
  activeAccountRef.current = activeAccount;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const startAuthFor = useCallback(
    async (target: Pick<HarnessAccountRecord, "id" | "targetId" | "label" | "accountLabel">) => {
      if (!bridge) return;
      activeAccountRef.current = target;
      setActiveAccount(target);
      setPhase("starting");
      setErrorText(null);
      setNeedsManualRefresh(false);
      setFlow(null);
      setCopied(false);
      setCopiedUrl(false);
      try {
        const result = await bridge.invoke<StartResponse>("harnessAccounts.auth.start", {
          accountId: target.id,
          ...(harnessId ? { harnessId } : {}),
        });
        if (!mountedRef.current || !openRef.current) return;
        setNeedsManualRefresh(false);
        setFlow(result);
        setPhase("pending");
      } catch (error) {
        if (!mountedRef.current || !openRef.current) return;
        setPhase("error");
        setErrorText(formatAccountError(error));
      }
    },
    [bridge, harnessId],
  );

  // Initialize / reset when dialog opens or closes.
  useEffect(() => {
    if (!open) {
      startedForSessionRef.current = false;
      return;
    }
    setCopied(false);
    setCopiedUrl(false);
    setErrorText(null);
    setNeedsManualRefresh(false);
    setFlow(null);
    if (account) {
      const target = {
        id: account.id,
        targetId,
        label: account.label,
        accountLabel: account.accountLabel,
      };
      setLabel(account.label);
      setActiveAccount(target);
      if (!startedForSessionRef.current) {
        startedForSessionRef.current = true;
        void startAuthFor(target);
      }
    } else {
      setLabel("");
      setActiveAccount(null);
      setPhase("name");
    }
  }, [open, account?.id, targetId, startAuthFor]);

  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, (event) => {
    if (!open || !event) return;
    const current = activeAccountRef.current;
    if (!current || event.accountId !== current.id) return;
    if (event.action !== "auth-changed") return;
    if (event.state === "logged-in") {
      setNeedsManualRefresh(false);
      setFlow(null);
      setPhase("name");
      onAuthenticated?.(current);
      onClose();
      return;
    }
    if (event.reason === "LOGIN_EXPIRED" || event.reason === "LOGIN_FAILED") {
      setNeedsManualRefresh(false);
      setFlow(null);
      setPhase("error");
      setErrorText(describeAccountAuthReason(event.reason));
      return;
    }
    const notifyStatusReadFailed = () => {
      setNeedsManualRefresh(true);
      toast.push({
        id: "harness-account-status-warn",
        tone: "warn",
        text: tr(
          "shared.harnessAccounts.statusReadFailed",
          "暂时没能查到最新登录状态。如果你正在浏览器或终端里完成登录，请放心继续，完成后回来点「刷新状态」即可。",
        ),
      });
    };

    if ((phaseRef.current === "pending" || phaseRef.current === "starting") && bridge) {
      // One-shot cached status read (no refresh / no CLI spawn) to confirm whether backend flow ended.
      void bridge
        .invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", { accountId: current.id })
        .then((status) => {
          if (!mountedRef.current || !openRef.current || activeAccountRef.current?.id !== current.id) return;
          if (status.state === "logged-in") {
            setNeedsManualRefresh(false);
            setFlow(null);
            setPhase("name");
            onAuthenticated?.({ ...current, accountLabel: status.accountLabel ?? current.accountLabel });
            onClose();
          } else if (!status.pendingFlow) {
            if (status.state === "unknown" && !status.reason) {
              notifyStatusReadFailed();
            } else {
              setNeedsManualRefresh(false);
              setFlow(null);
              setPhase("error");
              setErrorText(describeAccountAuthReason(status.reason));
            }
          }
        })
        .catch(() => {
          if (!mountedRef.current || !openRef.current || activeAccountRef.current?.id !== current.id) return;
          // P0-11: Do not clear `flow` or report login failure when status polling itself fails.
          notifyStatusReadFailed();
        });
    }
  });

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!bridge || phase === "starting") return;
    const trimmed = label.trim();
    if (!trimmed) return;
    setPhase("starting");
    setErrorText(null);
    try {
      const created = await bridge.invoke<HarnessAccountRecord>("harnessAccounts.create", {
        targetId,
        label: trimmed,
      });
      if (!mountedRef.current) return;
      onCreated?.(created);
      await startAuthFor(created);
    } catch (error) {
      if (!mountedRef.current) return;
      const msg = formatAccountError(error);
      if (activeAccountRef.current) {
        setPhase("error");
        setErrorText(msg);
      } else {
        setPhase("name");
        toast.push({ id: "harness-account-auth-error", tone: "error", text: msg });
        focusFormField(labelInputId);
      }
    }
  };

  const handleRefreshStatus = async () => {
    const current = activeAccountRef.current;
    if (!bridge || !current || checking) return;
    setChecking(true);
    setErrorText(null);
    try {
      const status = await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
        accountId: current.id,
        refresh: true,
        ...(harnessId ? { harnessId } : {}),
      });
      if (!mountedRef.current || !openRef.current || activeAccountRef.current?.id !== current.id) return;
      if (status.state === "logged-in") {
        setNeedsManualRefresh(false);
        setFlow(null);
        setPhase("name");
        onAuthenticated?.({ ...current, accountLabel: status.accountLabel ?? current.accountLabel });
        onClose();
      } else if (status.reason === "LOGIN_EXPIRED" || status.reason === "LOGIN_FAILED") {
        setNeedsManualRefresh(false);
        setFlow(null);
        setPhase("error");
        setErrorText(describeAccountAuthReason(status.reason));
      } else if (!status.pendingFlow && status.state === "unknown" && !status.reason) {
        setNeedsManualRefresh(true);
        toast.push({
          id: "harness-account-status-warn",
          tone: "warn",
          text: tr(
            "shared.harnessAccounts.statusReadFailed",
            "暂时没能查到最新登录状态。如果你正在浏览器或终端里完成登录，请放心继续，完成后回来点「刷新状态」即可。",
          ),
        });
      } else if (!status.pendingFlow && flow?.kind !== "terminal") {
        setNeedsManualRefresh(false);
        setFlow(null);
        setPhase("error");
        setErrorText(describeAccountAuthReason(status.reason));
      } else if (status.reason) {
        toast.push({
          id: "harness-account-auth-warn",
          tone: "warn",
          text: describeAccountAuthReason(status.reason),
        });
      }
    } catch {
      if (!mountedRef.current || !openRef.current || activeAccountRef.current?.id !== current.id) return;
      // Keep the active login flow open; let the user retry refreshing status once complete.
      setNeedsManualRefresh(true);
      toast.push({
        id: "harness-account-status-warn",
        tone: "warn",
        text: tr(
          "shared.harnessAccounts.statusReadFailed",
          "暂时没能查到最新登录状态。如果你正在浏览器或终端里完成登录，请放心继续，完成后回来点「刷新状态」即可。",
        ),
      });
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

  const handleCancelFlow = async (closeAfter: boolean) => {
    const current = activeAccountRef.current;
    if (!bridge || !current) {
      if (closeAfter) onClose();
      return;
    }
    setCancelling(true);
    try {
      await bridge.invoke("harnessAccounts.auth.cancel", { accountId: current.id }).catch(() => undefined);
      if (!mountedRef.current) return;
      setFlow(null);
      setNeedsManualRefresh(false);
      if (closeAfter) {
        onClose();
      } else {
        setPhase("error");
        setErrorText(tr("shared.harnessAccounts.authCancelled", "已取消本次登录授权。"));
      }
    } finally {
      if (mountedRef.current) setCancelling(false);
    }
  };

  const handleDialogClose = () => {
    if (phaseRef.current === "pending" && activeAccountRef.current) {
      void handleCancelFlow(true);
      return;
    }
    onClose();
  };

  const handleCopyCode = async () => {
    if (!flow?.userCode) return;
    try {
      await navigator.clipboard.writeText(flow.userCode);
      setCopied(true);
      setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleCopyUrl = async (url: string) => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => {
        if (mountedRef.current) setCopiedUrl(false);
      }, 1800);
    } catch {
      setCopiedUrl(false);
    }
  };

  const hasBrowserFallback = Boolean(
    flow?.warnings?.some((w) => w.code === "BROWSER_NOT_ISOLATED" || w.code === "BROWSER_FALLBACK"),
  );
  const displayTarget = resolveAccountEngineName(targetId, targetName);
  const dialogTitle = account
    ? tr("shared.harnessAccounts.dialogReloginTitle", "登录账号「{label}」", { label: account.label })
    : tr("shared.harnessAccounts.dialogCreateTitle", "新增官方账号并登录");

  return (
    <LightDialog
      open={open}
      onClose={handleDialogClose}
      size="md"
      closeOnBackdrop={phase !== "pending" && phase !== "starting"}
      busy={phase === "starting" || cancelling}
      eyebrow={tr("shared.harnessAccounts.dialogEyebrow", "Hikoo 托管官方账号 · {target}", { target: displayTarget })}
      title={dialogTitle}
    >
      <div className="sp-ha-dialog">
        {phase === "name" && !activeAccount && (
          <form className="sp-form" onSubmit={(e) => void handleCreateSubmit(e)}>
            <Field
              label={tr("shared.harnessAccounts.labelField", "账号备注名")}
              htmlFor={labelInputId}
              required
              hint={tr(
                "shared.harnessAccounts.labelHint",
                "用于在不同官方账号间区分用途，随时可改名；凭据仅存本机私密目录，绝不进入市场。",
              )}
            >
              <input
                id={labelInputId}
                className="sp-input"
                maxLength={80}
                required
                data-drawer-autofocus=""
                value={label}
                placeholder={tr("shared.harnessAccounts.labelPlaceholder", "例如 主力 Plus、团队 Pro")}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <div className="sp-ha-dialog-actions">
              <Button onClick={onClose}>{tr("shared.action.cancel", "取消")}</Button>
              <Button type="submit" variant="primary" disabled={!label.trim()}>
                {tr("shared.harnessAccounts.createAndSignIn", "创建并开始登录")}
              </Button>
            </div>
          </form>
        )}

        {phase === "starting" && (
          <div className="sp-ha-dialog-state">
            <StatusBadge tone="working">{tr("shared.harnessAccounts.state.pending", "登录中")}</StatusBadge>
            <p className="sp-meta">{tr("shared.harnessAccounts.starting", "正在拉起官方登录流程…")}</p>
            {needsManualRefresh && activeAccount && (
              <div className="sp-ha-dialog-actions">
                <Button variant="primary" busy={checking} onClick={() => void handleRefreshStatus()}>
                  {tr("shared.harnessAccounts.refreshStatus", "刷新状态")}
                </Button>
              </div>
            )}
          </div>
        )}

        {phase === "pending" && flow && (
          <div className="sp-ha-dialog-flow">
            <div className="sp-ha-dialog-flow-head">
              <strong className="sp-ha-dialog-account-name">{activeAccount?.label}</strong>
              <StatusBadge tone="working">{tr("shared.harnessAccounts.state.pending", "登录中")}</StatusBadge>
            </div>

            {hasBrowserFallback && (
              <Notice
                tone="warn"
                text={tr(
                  "shared.harnessAccounts.browserFallbackWarn",
                  "未找到隔离外部浏览器，已退回系统默认浏览器打开授权页。",
                )}
              />
            )}

            {flow.kind === "device-code" && (
              <div className="sp-ha-device-box">
                <p className="sp-meta">
                  {tr("shared.harnessAccounts.deviceHint", "请在已打开的浏览器中输入下方一次性设备码完成授权：")}
                </p>
                {flow.userCode && (
                  <div className="sp-ha-device-code-row">
                    <code className="sp-ha-device-code sp-selectable">{flow.userCode}</code>
                    <Button size="small" onClick={() => void handleCopyCode()}>
                      {copied
                        ? tr("shared.feedback.copied", "已复制")
                        : tr("shared.harnessAccounts.copyCode", "复制设备码")}
                    </Button>
                  </div>
                )}
                {flow.verificationUri && (
                  <p className="sp-meta sp-mono sp-selectable sp-ha-url-text">
                    {tr("shared.harnessAccounts.verifyUri", "授权地址：{uri}", { uri: flow.verificationUri })}
                  </p>
                )}
              </div>
            )}

            {flow.kind === "browser" && (
              <div className="sp-ha-flow-note">
                <p className="sp-meta">
                  {tr(
                    "shared.harnessAccounts.browserHint",
                    "已在浏览器发起官方授权，完成登录后此弹窗会自动同步状态。",
                  )}
                </p>
                {flow.authUrl && (
                  <div className="sp-ha-url-row">
                    <p className="sp-meta sp-mono sp-selectable sp-ha-url-text">
                      {tr("shared.harnessAccounts.browserUrl", "授权地址：{url}", { url: flow.authUrl })}
                    </p>
                    <Button size="small" variant="quiet" onClick={() => void handleCopyUrl(flow.authUrl!)}>
                      {copiedUrl
                        ? tr("shared.feedback.copied", "已复制")
                        : tr("shared.harnessAccounts.copyUrl", "复制链接")}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {flow.kind === "terminal" && (
              <div className="sp-ha-flow-note">
                <p className="sp-meta">
                  {tr(
                    "shared.harnessAccounts.terminalHint",
                    "已打开该账号的专属隔离终端，请在终端内完成官方登录后点击下方「检查状态」。",
                  )}
                </p>
              </div>
            )}

            <div className="sp-ha-dialog-actions">
              {(flow.kind === "terminal" || needsManualRefresh) && (
                <Button variant="primary" busy={checking} onClick={() => void handleRefreshStatus()}>
                  {needsManualRefresh
                    ? tr("shared.harnessAccounts.refreshStatus", "刷新状态")
                    : tr("shared.harnessAccounts.checkAll", "检查状态")}
                </Button>
              )}
              <Button busy={cancelling} onClick={() => void handleCancelFlow(false)}>
                {tr("shared.harnessAccounts.cancelAuth", "取消登录")}
              </Button>
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="sp-ha-dialog-flow">
            {activeAccount && (
              <div className="sp-ha-dialog-flow-head">
                <strong className="sp-ha-dialog-account-name">{activeAccount.label}</strong>
                <StatusBadge tone="error">{tr("shared.harnessAccounts.state.loggedOut", "未登录")}</StatusBadge>
              </div>
            )}
            <Notice tone="error" text={errorText || describeAccountAuthReason("LOGIN_FAILED")} />
            <div className="sp-ha-dialog-actions">
              <Button onClick={onClose}>{tr("shared.action.close", "关闭")}</Button>
              {activeAccount && (
                <Button variant="primary" onClick={() => void startAuthFor(activeAccount)}>
                  {tr("shared.harnessAccounts.retryAuth", "重试登录")}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </LightDialog>
  );
}
