import type { HarnessRecoveryAction } from "./harness.js";
import type { QuotaScopeKind, QuotaUnit } from "./quota.js";
import type { ShellNavigatePayload } from "./shell.js";

export const NOTIFICATIONS_CHANGED_EVENT = "core.notifications.changed" as const;
export type NotificationCategory = "client-restart" | "quota" | "system";
export type NotificationSeverity = "info" | "warn" | "error";

export type NotificationAction =
  | { kind: "recover-harness"; label: string; targetId: string; action: HarnessRecoveryAction; requiresConfirm: true }
  | { kind: "navigate"; label: string; payload: ShellNavigatePayload }
  | { kind: "open-external"; label: string; url: string };

export interface NotificationCenterItem {
  id: string;
  dedupKey: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  code?: string;
  fingerprint?: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  read: boolean;
  dismissed: boolean;
  actions?: readonly NotificationAction[];
  clientRestart?: {
    targetId: string;
    displayName: string;
    currentVersion?: string;
    targetVersion?: string;
    reason?: string;
    recoveryAction: HarnessRecoveryAction;
  };
  quota?: {
    scope: QuotaScopeKind;
    scopeId: string;
    bucket?: string;
    displayName?: string;
    state: "low" | "exhausted" | "reset";
    windowKey?: string;
    remainingPercent?: number;
    remaining?: number;
    limit?: number;
    unit?: QuotaUnit;
    resetsAt?: string;
  };
}

export type NotificationUpsertInput = Pick<
  NotificationCenterItem, "dedupKey" | "severity" | "code" | "fingerprint" | "title" | "body"
> & {
  category: "system";
  actions?: readonly Exclude<NotificationAction, { kind: "recover-harness" }>[];
};

export interface DesktopRestartTarget {
  harnessId: string;
  targetId: string;
  displayName: string;
  available: boolean;
  stale?: boolean;
  currentVersion?: string;
  targetVersion?: string;
}

export interface NotificationCenterSnapshot {
  items: NotificationCenterItem[];
  unreadCount: number;
  restartTargets: DesktopRestartTarget[];
}
