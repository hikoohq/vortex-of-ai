import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  HARNESS_ACCOUNTS_CHANGED_EVENT,
  type HarnessAccountAuthStatusResult,
  type HarnessAccountRecord,
  type HarnessAccountsChangedEvent,
  type HarnessAccountSummary,
  type HarnessAuthFlowKind,
  type HarnessAuthStartResult,
  type HarnessAuthState,
} from "@hikoo-core/ai-law-contracts";
import { i18n, tr } from "../i18n.js";
import { useUiBridge, useUiEvent, useUiLocale } from "./bridge.js";
import { Button, Notice, StatusBadge, type StatusTone } from "./controls.js";
import { formatVortexError, type VortexErrorLike } from "./errors.js";
import { Field, focusFormField } from "./inputs.js";
import { usePaperToast } from "./paper-toast.js";
import { PaperSegmented, type PaperSegmentedOption } from "./sliding-indicator.js";
import { LightDialog } from "./surfaces.js";

type StartResponse = HarnessAuthStartResult & { warnings?: Array<{ code: string }> };
type PendingFlowState = Partial<Omit<StartResponse, "flowId">> & { flowId: string };

const ERROR_TOAST_ID = "harness-account-auth-error";
const INFO_TOAST_ID = "harness-account-auth-info";
const STATUS_WARN_TOAST_ID = "harness-account-status-warn";
const WARN_TOAST_ID = "harness-account-auth-warn";
const ERROR_TOAST_DURATION_MS = 6000;

function authMethodLabel(method: HarnessAuthFlowKind): string {
  switch (method) {
    case "browser":
      return tr("shared.harnessAccounts.authMethod.browserRecommended", "浏览器登录（推荐）");
    case "device-code":
      return tr("shared.harnessAccounts.authMethod.deviceCode", "设备码登录");
    case "terminal":
      return tr("shared.harnessAccounts.authMethod.terminal", "终端登录");
  }
}

function authMethodHint(method: HarnessAuthFlowKind): string {
  switch (method) {
    case "browser":
      return tr(
        "shared.harnessAccounts.authMethodHint.browser",
        "将在该账号专属的独立浏览器配置中打开官方授权页，完成后自动同步状态。",
      );
    case "device-code":
      return tr(
        "shared.harnessAccounts.authMethodHint.deviceCode",
        "生成一次性设备码并在浏览器中验证，适合受限网络或跨设备授权。",
      );
    case "terminal":
      return tr(
        "shared.harnessAccounts.authMethodHint.terminal",
        "打开该账号专属隔离终端完成官方 CLI 登录，完成后点击检查状态。",
      );
  }
}

export function harnessAccountStateMeta(
  state: HarnessAuthState | undefined,
  pending?: boolean,
): { tone: StatusTone; label: string } {
  if (pending) {
    return state === "logged-in"
      ? { tone: "working", label: tr("shared.harnessAccounts.state.reloginPending", "重新登录中") }
      : { tone: "working", label: tr("shared.harnessAccounts.state.pending", "登录中") };
  }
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
    case "BUSY":
      return tr(
        "shared.harnessAccounts.reason.BUSY",
        "该账号正在进行登录，请完成当前授权或取消后再试。",
      );
    case "HARNESS_UNCONFIRMED":
      return tr(
        "shared.harnessAccounts.reason.HARNESS_UNCONFIRMED",
        "这个 AI 工具还没有确认信任。请先在「配置与原生能力」里确认信任，再登录。",
      );
    case "HARNESS_UNAVAILABLE":
      return tr(
        "shared.harnessAccounts.reason.HARNESS_UNAVAILABLE",
        "找不到可用的 AI 引擎，请先在「身份」检查安装路径后再试。",
      );
    case "IDENTITY_LOGIN_UNSUPPORTED":
      return tr(
        "shared.harnessAccounts.reason.IDENTITY_LOGIN_UNSUPPORTED",
        "当前 AI 引擎暂不支持自动查询或托管官方账号登录，请直接打开该客户端确认。",
      );
    default: {
      const trimmed = reason?.trim();
      if (!trimmed) {
        return formatVortexError({ details: { code: "LOGIN_FAILED" } });
      }
      const mapped = formatVortexError({ details: { code: trimmed }, message: trimmed });
      if (mapped !== trimmed) return mapped;
      return /[\u4e00-\u9fff]/.test(trimmed)
        ? trimmed
        : formatVortexError({ details: { code: "LOGIN_FAILED" } });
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
  res: Pick<HarnessAccountAuthStatusResult, "state" | "supported" | "reason" | "targetId" | "pendingFlow">,
  accountLabel?: string,
): { text: string; isError: boolean } {
  const engine = resolveAccountEngineName(res.targetId);
  if (res.reason === "HARNESS_UNAVAILABLE") {
    return {
      isError: true,
      text: tr(
        "shared.harnessAccounts.refresh.unavailable",
        "暂时无法确认这个账号的登录状态，因为找不到可用的 {engine}。请先在「身份」检查安装路径，再回来点刷新。",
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
        "暂时查不到这个账号的登录状态，因为 {engine} 还没有确认信任。请先在「身份」里确认信任，再回来点刷新。",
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
  if (res.pendingFlow && res.state === "logged-in") {
    const base = tr(
      "shared.harnessAccounts.reloginStillPending",
      "原有登录仍有效，本次重新登录尚未完成，请在浏览器或客户端继续授权。",
    );
    const isZh = i18n.get().toLowerCase().startsWith("zh");
    return {
      isError: false,
      text: accountLabel ? (isZh ? `「${accountLabel}」${base}` : `${accountLabel}: ${base}`) : base,
    };
  }
  const meta = harnessAccountStateMeta(res.state, Boolean(res.pendingFlow));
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

export type AuthStatusRefreshOutcome =
  | { kind: "still-pending"; flow: NonNullable<HarnessAccountAuthStatusResult["pendingFlow"]>; warnReason?: string }
  | { kind: "logged-in"; accountLabel?: string }
  | { kind: "failed"; reason?: string }
  | { kind: "status-read-failed" }
  | { kind: "warn"; reason: string }
  | { kind: "noop" };

export function resolveAuthStatusRefreshOutcome(
  status: Pick<HarnessAccountAuthStatusResult, "state" | "reason" | "accountLabel" | "pendingFlow">,
  ctx: { flowKind?: HarnessAuthFlowKind },
): AuthStatusRefreshOutcome {
  if (status.pendingFlow) {
    return {
      kind: "still-pending",
      flow: status.pendingFlow,
      ...(status.reason ? { warnReason: status.reason } : {}),
    };
  }
  if (status.reason === "LOGIN_EXPIRED" || status.reason === "LOGIN_FAILED") {
    return { kind: "failed", reason: status.reason };
  }
  if (status.state === "logged-in") {
    return { kind: "logged-in", accountLabel: status.accountLabel };
  }
  if (status.state === "unknown" && !status.reason) {
    return { kind: "status-read-failed" };
  }
  if (ctx.flowKind !== "terminal") {
    return { kind: "failed", reason: status.reason };
  }
  if (status.reason) {
    return { kind: "warn", reason: status.reason };
  }
  return { kind: "noop" };
}

export type AuthCancelFallbackOutcome =
  | { kind: "still-pending"; flow: NonNullable<HarnessAccountAuthStatusResult["pendingFlow"]> }
  | { kind: "failed"; reason: string }
  | { kind: "logged-in"; accountLabel?: string }
  | { kind: "cancelled" };

export function resolveAuthCancelFallbackOutcome(
  cached: Pick<HarnessAccountAuthStatusResult, "state" | "reason" | "accountLabel" | "pendingFlow"> | null | undefined,
  ctx: { startedFromLoggedIn: boolean },
): AuthCancelFallbackOutcome {
  if (cached?.pendingFlow) {
    return { kind: "still-pending", flow: cached.pendingFlow };
  }
  if (cached?.reason === "LOGIN_EXPIRED" || cached?.reason === "LOGIN_FAILED") {
    return { kind: "failed", reason: cached.reason };
  }
  if (cached?.state === "logged-in" && !ctx.startedFromLoggedIn) {
    return { kind: "logged-in", accountLabel: cached.accountLabel };
  }
  return { kind: "cancelled" };
}

export type PendingResumeOutcome =
  | { kind: "resume"; flow: NonNullable<HarnessAccountAuthStatusResult["pendingFlow"]> }
  | { kind: "logged-in"; accountLabel?: string }
  | { kind: "ready"; state?: HarnessAuthState };

export function resolvePendingResumeOutcome(
  status: Pick<HarnessAccountAuthStatusResult, "state" | "accountLabel" | "pendingFlow"> | null | undefined,
  ctx: { startedFromLoggedIn: boolean },
): PendingResumeOutcome {
  if (status?.pendingFlow) {
    return { kind: "resume", flow: status.pendingFlow };
  }
  if (status?.state === "logged-in" && !ctx.startedFromLoggedIn) {
    return { kind: "logged-in", accountLabel: status.accountLabel };
  }
  return { kind: "ready", state: status?.state };
}

export function formatAccountError(error: unknown): string {
  const err = error as VortexErrorLike | null;
  const detailCode = typeof err?.details?.code === "string" ? err.details.code : undefined;
  if (detailCode === "ACCOUNT_NOT_FOUND") {
    return tr(
      "shared.harnessAccounts.accountNotFound",
      "该官方账号已失效或已被删除，请刷新账号列表后重试。",
    );
  }
  if (detailCode === "ACCOUNT_IN_USE") {
    const usedBy = Array.isArray(err?.details?.usedBy)
      ? (err.details.usedBy as Array<{ identityName?: string; identityId?: string }>)
      : [];
    const sep = i18n.get().toLowerCase().startsWith("zh") ? "、" : ", ";
    const names = usedBy.map((u) => u.identityName || u.identityId || "").filter(Boolean).join(sep);
    return tr(
      "shared.harnessAccounts.inUseGuard",
      "已被 {count} 个身份引用（{names}），请先在「身份」解绑后再删除。",
      { count: usedBy.length, names: names || "—" },
    );
  }
  return formatVortexError(error, {
    HARNESS_UNCONFIRMED: () => describeAccountAuthReason("HARNESS_UNCONFIRMED"),
    HARNESS_UNAVAILABLE: () => describeAccountAuthReason("HARNESS_UNAVAILABLE"),
    IDENTITY_LOGIN_UNSUPPORTED: () => describeAccountAuthReason("IDENTITY_LOGIN_UNSUPPORTED"),
    LOGIN_EXPIRED: () => describeAccountAuthReason("LOGIN_EXPIRED"),
    BUSY: () => describeAccountAuthReason("BUSY"),
  });
}

export { AccountQuotaSlot, type AccountQuotaSlotProps } from "./quota-display.js";
export {
  formatHarnessAccountDisplayLabel,
  formatHarnessAccountIdDisplay,
  nativeHarnessAccountBadgeLabel,
  nativeHarnessAccountSlotLabel,
  nativeHarnessAccountSubtitle,
  type DisplayableHarnessAccount,
} from "./account-display.js";

export function buildHarnessAccountCreateParams(
  targetId: string,
  label: string,
  initialEnabled?: boolean,
): { targetId: string; label: string; enabled?: boolean } {
  return {
    targetId,
    label,
    ...(initialEnabled !== undefined ? { enabled: initialEnabled } : {}),
  };
}

export interface AccountAuthDialogProps {
  open: boolean;
  targetId: string;
  targetName?: string;
  harnessId?: string;
  /** Ordered selectable managed login methods (first is recommended); omit for single-method engines. */
  authMethods?: readonly HarnessAuthFlowKind[];
  /** Initial base-pool participation state when creating a new managed account (defaults to true). */
  initialEnabled?: boolean;
  /** Existing account for re-login; omit to create a new managed account and sign in. */
  account?:
    | (Pick<HarnessAccountSummary, "id" | "label" | "accountLabel" | "lastAuthState"> & {
        pendingFlow?: HarnessAccountSummary["pendingFlow"];
      })
    | null;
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
  authMethods,
  initialEnabled,
  account,
  onClose,
  onCreated,
  onAuthenticated,
}: AccountAuthDialogProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const labelInputId = useId();
  const methodIdPrefix = useId();

  const selectableMethods = authMethods ?? [];
  const hasMethodChoice = selectableMethods.length > 1;
  const defaultMethod: HarnessAuthFlowKind = selectableMethods[0] ?? "browser";

  const [label, setLabel] = useState("");
  const [selectedMethod, setSelectedMethod] = useState<HarnessAuthFlowKind>(defaultMethod);
  const [activeAccount, setActiveAccount] = useState<Pick<
    HarnessAccountRecord,
    "id" | "targetId" | "label" | "accountLabel"
  > | null>(null);
  const [activeAccountState, setActiveAccountState] = useState<HarnessAuthState | undefined>(undefined);
  const [flow, setFlow] = useState<PendingFlowState | null>(null);
  const [phase, setPhase] = useState<"ready" | "starting" | "pending">("ready");
  const [hasFailedAttempt, setHasFailedAttempt] = useState(false);
  const [needsManualRefresh, setNeedsManualRefresh] = useState(false);
  const [checking, setChecking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const openSeqRef = useRef(0);
  const attemptSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const activeAccountRef = useRef(activeAccount);
  activeAccountRef.current = activeAccount;
  const activeAccountStateRef = useRef(activeAccountState);
  activeAccountStateRef.current = activeAccountState;
  const startedFromLoggedInRef = useRef(false);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const cancellingRef = useRef(false);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const pendingFocusLabelRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const effectiveMethod: HarnessAuthFlowKind = selectableMethods.includes(selectedMethod)
    ? selectedMethod
    : defaultMethod;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyUrlTimerRef.current) clearTimeout(copyUrlTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (open && phase === "ready" && !activeAccount && pendingFocusLabelRef.current) {
      pendingFocusLabelRef.current = false;
      focusFormField(labelInputRef.current);
    }
  }, [open, phase, activeAccount]);

  const dismissAuthToasts = useCallback(() => {
    toast.dismiss(ERROR_TOAST_ID);
    toast.dismiss(INFO_TOAST_ID);
    toast.dismiss(STATUS_WARN_TOAST_ID);
    toast.dismiss(WARN_TOAST_ID);
  }, [toast]);

  const pushAuthError = useCallback(
    (text: string) => {
      toast.push({
        id: ERROR_TOAST_ID,
        tone: "error",
        text,
        durationMs: ERROR_TOAST_DURATION_MS,
      });
    },
    [toast],
  );

  const notifyStatusReadFailed = useCallback(() => {
    setNeedsManualRefresh(true);
    toast.push({
      id: STATUS_WARN_TOAST_ID,
      tone: "warn",
      text: tr(
        "shared.harnessAccounts.statusReadFailed",
        "暂时没能查到最新登录状态。如果你正在浏览器或终端里完成登录，请放心继续，完成后回来点「刷新状态」即可。",
      ),
    });
  }, [toast]);

  const resumePendingFlow = useCallback((pending: PendingFlowState) => {
    setNeedsManualRefresh(false);
    setHasFailedAttempt(false);
    setFlow(pending);
    phaseRef.current = "pending";
    setPhase("pending");
  }, []);

  const settleLoggedIn = useCallback(
    (
      target: Pick<HarnessAccountRecord, "id" | "targetId" | "label" | "accountLabel">,
      accountLabel?: string,
    ) => {
      attemptSeqRef.current += 1;
      setNeedsManualRefresh(false);
      setHasFailedAttempt(false);
      setFlow(null);
      setActiveAccountState("logged-in");
      phaseRef.current = "ready";
      setPhase("ready");
      dismissAuthToasts();
      onAuthenticated?.(accountLabel !== undefined ? { ...target, accountLabel } : target);
      onClose();
    },
    [dismissAuthToasts, onAuthenticated, onClose],
  );

  const settleFailed = useCallback(
    (reasonOrMessage?: string, rawMessage = false) => {
      attemptSeqRef.current += 1;
      setNeedsManualRefresh(false);
      setFlow(null);
      setHasFailedAttempt(true);
      phaseRef.current = "ready";
      setPhase("ready");
      pushAuthError(
        rawMessage ? reasonOrMessage || describeAccountAuthReason("LOGIN_FAILED") : describeAccountAuthReason(reasonOrMessage),
      );
    },
    [pushAuthError],
  );

  const startAuthFor = useCallback(
    async (
      target: Pick<HarnessAccountRecord, "id" | "targetId" | "label" | "accountLabel">,
      method?: HarnessAuthFlowKind,
      inheritedOpenSeq?: number,
      inheritedSeq?: number,
    ) => {
      if (!bridge) return;
      const openSeq = inheritedOpenSeq ?? openSeqRef.current;
      if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current) return;
      const seq = inheritedSeq ?? ++attemptSeqRef.current;
      if (seq !== attemptSeqRef.current) return;
      activeAccountRef.current = target;
      setActiveAccount(target);
      startedFromLoggedInRef.current = activeAccountStateRef.current === "logged-in";
      phaseRef.current = "starting";
      setPhase("starting");
      setNeedsManualRefresh(false);
      setFlow(null);
      setCopied(false);
      setCopiedUrl(false);
      dismissAuthToasts();
      try {
        const result = await bridge.invoke<StartResponse>("harnessAccounts.auth.start", {
          accountId: target.id,
          ...(harnessId ? { harnessId } : {}),
          ...(method ? { method } : {}),
        });
        if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current || seq !== attemptSeqRef.current) {
          const supersededByNewAttempt =
            openRef.current &&
            activeAccountRef.current?.id === target.id &&
            (phaseRef.current === "starting" || phaseRef.current === "pending");
          if (!supersededByNewAttempt) {
            void bridge.invoke("harnessAccounts.auth.cancel", { accountId: target.id }).catch(() => undefined);
          }
          return;
        }
        resumePendingFlow(result);
      } catch (error) {
        if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current || seq !== attemptSeqRef.current) {
          return;
        }
        const errCode = (error as VortexErrorLike | null)?.code;
        const msg = formatAccountError(error);
        if (errCode === "BUSY") {
          try {
            const cached = await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
              accountId: target.id,
            });
            if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current || seq !== attemptSeqRef.current) {
              return;
            }
            if (cached?.pendingFlow) {
              resumePendingFlow(cached.pendingFlow);
              pushAuthError(msg);
              return;
            }
          } catch {
            // Fall through to ready state with clear error toast.
          }
        }
        settleFailed(msg, true);
      }
    },
    [bridge, dismissAuthToasts, harnessId, pushAuthError, resumePendingFlow, settleFailed],
  );
  const startAuthForRef = useRef(startAuthFor);
  startAuthForRef.current = startAuthFor;

  // Initialize / reset when dialog opens, closes, or switches target/account.
  useEffect(() => {
    const openSeq = ++openSeqRef.current;
    attemptSeqRef.current += 1;
    pendingFocusLabelRef.current = false;
    if (!open) return;

    dismissAuthToasts();
    setCopied(false);
    setCopiedUrl(false);
    setNeedsManualRefresh(false);
    setHasFailedAttempt(false);
    setFlow(null);
    setSelectedMethod(defaultMethod);

    if (!account) {
      setLabel("");
      activeAccountRef.current = null;
      setActiveAccount(null);
      activeAccountStateRef.current = undefined;
      setActiveAccountState(undefined);
      startedFromLoggedInRef.current = false;
      phaseRef.current = "ready";
      setPhase("ready");
      return;
    }

    const target = {
      id: account.id,
      targetId,
      label: account.label,
      accountLabel: account.accountLabel,
    };
    setLabel(account.label);
    activeAccountRef.current = target;
    setActiveAccount(target);
    activeAccountStateRef.current = account.lastAuthState;
    setActiveAccountState(account.lastAuthState);
    startedFromLoggedInRef.current = account.lastAuthState === "logged-in";

    if (account.pendingFlow) {
      const initAttemptSeq = attemptSeqRef.current;
      resumePendingFlow({ flowId: account.pendingFlow.flowId });
      if (bridge) {
        void bridge
          .invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", { accountId: account.id })
          .then((status) => {
            if (
              !mountedRef.current ||
              !openRef.current ||
              openSeq !== openSeqRef.current ||
              initAttemptSeq !== attemptSeqRef.current
            ) {
              return;
            }
            const outcome = resolvePendingResumeOutcome(status, {
              startedFromLoggedIn: startedFromLoggedInRef.current,
            });
            if (outcome.kind === "resume") {
              resumePendingFlow(outcome.flow);
            } else if (outcome.kind === "logged-in") {
              settleLoggedIn(target, outcome.accountLabel);
            } else {
              setFlow(null);
              if (outcome.state) setActiveAccountState(outcome.state);
              phaseRef.current = "ready";
              setPhase("ready");
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    if (hasMethodChoice) {
      phaseRef.current = "ready";
      setPhase("ready");
      if (bridge) {
        void bridge
          .invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", { accountId: account.id })
          .then((status) => {
            if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current) return;
            if (phaseRef.current === "ready" && status?.pendingFlow) {
              resumePendingFlow(status.pendingFlow);
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    void startAuthForRef.current(target, undefined, openSeq);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account?.id, targetId]);

  useUiEvent<HarnessAccountsChangedEvent>(HARNESS_ACCOUNTS_CHANGED_EVENT, (event) => {
    if (!open || !event || cancellingRef.current) return;
    if (phaseRef.current !== "starting" && phaseRef.current !== "pending") return;
    const current = activeAccountRef.current;
    if (!current || event.accountId !== current.id || event.action !== "auth-changed") return;

    const openSeq = openSeqRef.current;
    const eventSeq = attemptSeqRef.current;

    if (event.reason === "LOGIN_EXPIRED" || event.reason === "LOGIN_FAILED") {
      settleFailed(event.reason);
      return;
    }
    if (event.reason === "STATUS_READ_FAILED") {
      notifyStatusReadFailed();
      return;
    }
    if (event.state === "logged-in" && (!startedFromLoggedInRef.current || !bridge)) {
      settleLoggedIn(current);
      return;
    }

    if (bridge) {
      // One-shot cached status read (no refresh / no CLI spawn) to confirm whether backend flow ended.
      void bridge
        .invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", { accountId: current.id })
        .then((status) => {
          if (
            !mountedRef.current ||
            !openRef.current ||
            openSeq !== openSeqRef.current ||
            eventSeq !== attemptSeqRef.current ||
            activeAccountRef.current?.id !== current.id
          ) {
            return;
          }
          if (status.pendingFlow) {
            resumePendingFlow(status.pendingFlow);
            return;
          }
          if (status.state === "logged-in") {
            if (event.state === "logged-in") {
              settleLoggedIn(current, status.accountLabel ?? current.accountLabel);
            } else if (event.state === "unknown") {
              if (startedFromLoggedInRef.current && !event.reason) {
                attemptSeqRef.current += 1;
                setFlow(null);
                setNeedsManualRefresh(false);
                setHasFailedAttempt(false);
                phaseRef.current = "ready";
                setPhase("ready");
                toast.push({
                  id: INFO_TOAST_ID,
                  tone: "info",
                  text: tr("shared.harnessAccounts.authCancelled", "已取消本次登录授权。"),
                });
              } else {
                // B3: Do not treat stale cached logged-in as verification when event reported unknown.
                notifyStatusReadFailed();
              }
            } else if (!startedFromLoggedInRef.current) {
              settleLoggedIn(current, status.accountLabel ?? current.accountLabel);
            } else {
              setFlow(null);
              setNeedsManualRefresh(false);
              phaseRef.current = "ready";
              setPhase("ready");
            }
          } else {
            if (status.reason) {
              settleFailed(status.reason);
            } else if (status.state === "unknown" || event.state === "unknown") {
              // B3: Keep refresh entry instead of misreporting stale cached logged-out as failure.
              notifyStatusReadFailed();
            } else {
              settleFailed(status.reason);
            }
          }
        })
        .catch(() => {
          if (
            !mountedRef.current ||
            !openRef.current ||
            openSeq !== openSeqRef.current ||
            eventSeq !== attemptSeqRef.current ||
            activeAccountRef.current?.id !== current.id
          ) {
            return;
          }
          // P0-11: Do not clear `flow` or report login failure when status polling itself fails.
          notifyStatusReadFailed();
        });
    }
  });

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!bridge || phaseRef.current !== "ready") return;
    const trimmed = label.trim();
    if (!trimmed) return;
    const openSeq = openSeqRef.current;
    const seq = ++attemptSeqRef.current;
    phaseRef.current = "starting";
    setPhase("starting");
    dismissAuthToasts();
    try {
      const created = await bridge.invoke<HarnessAccountRecord>(
        "harnessAccounts.create",
        buildHarnessAccountCreateParams(targetId, trimmed, initialEnabled),
      );
      if (!mountedRef.current) return;
      onCreated?.(created);
      if (!openRef.current || openSeq !== openSeqRef.current) return;
      activeAccountRef.current = created;
      setActiveAccount(created);
      setActiveAccountState("logged-out");
      if (seq !== attemptSeqRef.current) return;
      await startAuthFor(created, hasMethodChoice ? effectiveMethod : undefined, openSeq, seq);
    } catch (error) {
      if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current || seq !== attemptSeqRef.current) {
        return;
      }
      pendingFocusLabelRef.current = true;
      phaseRef.current = "ready";
      setPhase("ready");
      pushAuthError(formatAccountError(error));
    }
  };

  const handleRefreshStatus = async () => {
    const current = activeAccountRef.current;
    if (!bridge || !current || checking) return;
    const openSeq = openSeqRef.current;
    const refreshSeq = attemptSeqRef.current;
    setChecking(true);
    try {
      const status = await bridge.invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", {
        accountId: current.id,
        refresh: true,
        ...(harnessId ? { harnessId } : {}),
      });
      if (
        !mountedRef.current ||
        !openRef.current ||
        openSeq !== openSeqRef.current ||
        refreshSeq !== attemptSeqRef.current ||
        activeAccountRef.current?.id !== current.id
      ) {
        return;
      }
      const outcome = resolveAuthStatusRefreshOutcome(status, {
        flowKind: flow?.kind,
      });
      if (outcome.kind === "still-pending") {
        resumePendingFlow(outcome.flow);
        if (outcome.warnReason) {
          toast.push({
            id: WARN_TOAST_ID,
            tone: "warn",
            text: describeAccountAuthReason(outcome.warnReason),
          });
        } else if (startedFromLoggedInRef.current) {
          toast.push({
            id: INFO_TOAST_ID,
            tone: "info",
            text: tr(
              "shared.harnessAccounts.reloginStillPending",
              "原有登录仍有效，本次重新登录尚未完成，请在浏览器或客户端继续授权。",
            ),
          });
        }
      } else if (outcome.kind === "logged-in") {
        settleLoggedIn(current, outcome.accountLabel ?? current.accountLabel);
      } else if (outcome.kind === "failed") {
        settleFailed(outcome.reason);
      } else if (outcome.kind === "status-read-failed") {
        notifyStatusReadFailed();
      } else if (outcome.kind === "warn") {
        toast.push({
          id: WARN_TOAST_ID,
          tone: "warn",
          text: describeAccountAuthReason(outcome.reason),
        });
      }
    } catch {
      if (
        !mountedRef.current ||
        !openRef.current ||
        openSeq !== openSeqRef.current ||
        refreshSeq !== attemptSeqRef.current ||
        activeAccountRef.current?.id !== current.id
      ) {
        return;
      }
      // Keep the active login flow open; let the user retry refreshing status once complete.
      notifyStatusReadFailed();
    } finally {
      if (mountedRef.current) setChecking(false);
    }
  };

  const handleCancelStarting = () => {
    attemptSeqRef.current += 1;
    setNeedsManualRefresh(false);
    phaseRef.current = "ready";
    setPhase("ready");
  };

  const handleCancelFlow = async (closeAfter: boolean) => {
    if (cancellingRef.current) return;
    const openSeq = openSeqRef.current;
    const current = activeAccountRef.current;
    if (!bridge || !current) {
      attemptSeqRef.current += 1;
      if (closeAfter) onClose();
      else {
        phaseRef.current = "ready";
        setPhase("ready");
      }
      return;
    }
    cancellingRef.current = true;
    setCancelling(true);
    try {
      const res = await bridge.invoke<{ cancelled?: boolean }>("harnessAccounts.auth.cancel", {
        accountId: current.id,
      });
      if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current) return;
      if (res?.cancelled === false) {
        const cached = await bridge
          .invoke<HarnessAccountAuthStatusResult>("harnessAccounts.auth.status", { accountId: current.id })
          .catch(() => null);
        if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current) return;
        const cancelOutcome = resolveAuthCancelFallbackOutcome(cached, {
          startedFromLoggedIn: startedFromLoggedInRef.current,
        });
        if (cancelOutcome.kind === "logged-in") {
          settleLoggedIn(current, cancelOutcome.accountLabel ?? current.accountLabel);
          return;
        }
        if (cancelOutcome.kind === "still-pending") {
          resumePendingFlow(cancelOutcome.flow);
          pushAuthError(
            tr("shared.harnessAccounts.cancelFailed", "暂时未能取消本次登录，请稍后重试或刷新状态。"),
          );
          return;
        }
        if (cancelOutcome.kind === "failed") {
          settleFailed(cancelOutcome.reason);
          return;
        }
      }
      attemptSeqRef.current += 1;
      setFlow(null);
      setNeedsManualRefresh(false);
      if (closeAfter) {
        onClose();
        return;
      }
      setHasFailedAttempt(false);
      phaseRef.current = "ready";
      setPhase("ready");
      toast.push({
        id: INFO_TOAST_ID,
        tone: "info",
        text: tr("shared.harnessAccounts.authCancelled", "已取消本次登录授权。"),
      });
    } catch (error) {
      if (!mountedRef.current || !openRef.current || openSeq !== openSeqRef.current) return;
      pushAuthError(formatAccountError(error));
    } finally {
      cancellingRef.current = false;
      if (mountedRef.current) setCancelling(false);
    }
  };

  const handleDialogClose = () => {
    if (phaseRef.current === "pending" && activeAccountRef.current) {
      void handleCancelFlow(true);
      return;
    }
    if (phaseRef.current === "starting") {
      attemptSeqRef.current += 1;
    }
    onClose();
  };

  const handleCopyCode = async () => {
    if (!flow?.userCode) return;
    try {
      await navigator.clipboard.writeText(flow.userCode);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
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
      if (copyUrlTimerRef.current) clearTimeout(copyUrlTimerRef.current);
      copyUrlTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedUrl(false);
      }, 1800);
    } catch {
      setCopiedUrl(false);
    }
  };

  const methodOptions = useMemo<PaperSegmentedOption<HarnessAuthFlowKind>[]>(() => {
    void locale;
    return selectableMethods.map((method) => ({
      value: method,
      label: authMethodLabel(method),
    }));
  }, [locale, selectableMethods]);

  const methodSelectorField = hasMethodChoice ? (
    <Field
      label={tr("shared.harnessAccounts.authMethodLabel", "登录方式")}
      hint={authMethodHint(effectiveMethod)}
    >
      <PaperSegmented<HarnessAuthFlowKind>
        idPrefix={methodIdPrefix}
        fullWidth
        overflow="wrap"
        ariaLabel={tr("shared.harnessAccounts.authMethodLabel", "登录方式")}
        options={methodOptions}
        value={effectiveMethod}
        onChange={setSelectedMethod}
      />
    </Field>
  ) : null;

  const hasBrowserFallback = Boolean(
    flow?.warnings?.some((w) => w.code === "BROWSER_NOT_ISOLATED" || w.code === "BROWSER_FALLBACK"),
  );
  const displayTarget = resolveAccountEngineName(targetId, targetName);
  const dialogTitle = account
    ? tr("shared.harnessAccounts.dialogReloginTitle", "登录账号「{label}」", { label: account.label })
    : tr("shared.harnessAccounts.dialogCreateTitle", "新增官方账号并登录");
  const accountStateMeta = harnessAccountStateMeta(activeAccountState ?? "logged-out");
  const showRefreshBtn = Boolean(
    flow && (!flow.kind || flow.kind === "terminal" || needsManualRefresh || (flow.kind === "browser" && !flow.authUrl)),
  );

  return (
    <LightDialog
      open={open}
      onClose={handleDialogClose}
      size="md"
      closeOnBackdrop={phase === "ready"}
      busy={cancelling}
      eyebrow={tr("shared.harnessAccounts.dialogEyebrow", "Hikoo 托管官方账号 · {target}", { target: displayTarget })}
      title={dialogTitle}
    >
      <div className="sp-ha-dialog">
        {phase === "ready" && !activeAccount && (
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
                ref={labelInputRef}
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
            {methodSelectorField}
            <div className="sp-ha-dialog-actions">
              <Button onClick={onClose}>{tr("shared.action.cancel", "取消")}</Button>
              <Button type="submit" variant="primary" disabled={!label.trim()}>
                {tr("shared.harnessAccounts.createAndSignIn", "创建并开始登录")}
              </Button>
            </div>
          </form>
        )}

        {phase === "ready" && activeAccount && (
          <div className="sp-ha-dialog-flow">
            <div className="sp-ha-dialog-flow-head">
              <strong className="sp-ha-dialog-account-name">{activeAccount.label}</strong>
              <StatusBadge tone={accountStateMeta.tone}>{accountStateMeta.label}</StatusBadge>
            </div>
            {activeAccount.accountLabel && (
              <p className="sp-meta sp-ha-dialog-account-sub">{activeAccount.accountLabel}</p>
            )}
            {methodSelectorField}
            <div className="sp-ha-dialog-actions">
              <Button onClick={onClose}>
                {hasFailedAttempt
                  ? tr("shared.action.close", "关闭")
                  : tr("shared.action.cancel", "取消")}
              </Button>
              <Button
                variant="primary"
                onClick={() =>
                  void startAuthFor(activeAccount, hasMethodChoice ? effectiveMethod : undefined)
                }
              >
                {hasFailedAttempt
                  ? tr("shared.harnessAccounts.retryAuth", "重试登录")
                  : tr("shared.harnessAccounts.startSignIn", "开始登录")}
              </Button>
            </div>
          </div>
        )}

        {phase === "starting" && (
          <div className="sp-ha-dialog-flow">
            <div className="sp-ha-dialog-state">
              <StatusBadge tone="working">{tr("shared.harnessAccounts.state.pending", "登录中")}</StatusBadge>
              <p className="sp-meta">{tr("shared.harnessAccounts.starting", "正在拉起官方登录流程…")}</p>
            </div>
            <div className="sp-ha-dialog-actions">
              {needsManualRefresh && activeAccount && (
                <Button variant="primary" busy={checking} onClick={() => void handleRefreshStatus()}>
                  {tr("shared.harnessAccounts.refreshStatus", "刷新状态")}
                </Button>
              )}
              <Button onClick={handleCancelStarting}>{tr("shared.action.cancel", "取消")}</Button>
            </div>
          </div>
        )}

        {phase === "pending" && flow && (
          <div className="sp-ha-dialog-flow">
            <div className="sp-ha-dialog-flow-head">
              <strong className="sp-ha-dialog-account-name">{activeAccount?.label}</strong>
              <StatusBadge tone="working">
                {harnessAccountStateMeta(activeAccountState, true).label}
              </StatusBadge>
            </div>

            {activeAccountState === "logged-in" && (
              <Notice
                tone="info"
                text={tr(
                  "shared.harnessAccounts.reloginPreserveNote",
                  "当前保留原有登录状态，完成本次新授权后将更新；取消或失败不影响原有登录。",
                )}
              />
            )}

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
                  {tr(
                    "shared.harnessAccounts.deviceHint",
                    "请在浏览器中打开下方授权地址并输入一次性设备码完成授权：",
                  )}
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
                  {flow.authUrl
                    ? tr(
                        "shared.harnessAccounts.browserHint",
                        "请在浏览器中打开下方官方授权地址完成登录（若未自动打开，请复制链接手动打开），完成后此弹窗会自动同步状态。",
                      )
                    : tr(
                        "shared.harnessAccounts.pendingResumeHint",
                        "该账号已有正在进行的官方登录授权，可继续完成或在下方取消本次登录。",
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

            {!flow.kind && (
              <div className="sp-ha-flow-note">
                <p className="sp-meta">
                  {tr(
                    "shared.harnessAccounts.pendingResumeHint",
                    "该账号已有正在进行的官方登录授权，可继续完成或在下方取消本次登录。",
                  )}
                </p>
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
              {showRefreshBtn && (
                <Button variant="primary" busy={checking} onClick={() => void handleRefreshStatus()}>
                  {needsManualRefresh || flow.kind !== "terminal"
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
      </div>
    </LightDialog>
  );
}
