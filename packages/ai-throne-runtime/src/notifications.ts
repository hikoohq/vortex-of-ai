import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  classifyQuotaState, effectiveQuotaWindows, quotaAlertLevel, quotaAlertRemainingPercent, quotaScopeKey, SHELL_BOOKMARK_PAGE_IDS,
  type DesktopRestartTarget, type HostMcpStaleStatus, type NotificationAction, type NotificationCenterItem,
  type NotificationCenterSnapshot, type NotificationUpsertInput, type UnifiedQuotaSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { KeyedSerialQueue, SerialQueue, parseWithSchema, readJsonFile, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";

type Notice = Omit<NotificationCenterItem, "id" | "createdAt" | "updatedAt" | "read" | "dismissed">;
type QuotaAccount = { displayName?: string; harnessId?: string };
const severity = z.enum(["info", "warn", "error"]);
const severityRank = { info: 0, warn: 1, error: 2 } as const;
const RESET_ROUNDING_MS = 1_000;
const quotaBucketLabels = new Map([
  ["gemini", "Gemini"], ["gemini-argon", "Gemini Argon"], ["3p", "Claude"],
  ["opus", "Opus"], ["sonnet", "Sonnet"], ["haiku", "Haiku"], ["spark", "Spark"], ["codex", "Codex"],
  ["claude", "Claude"], ["openai", "OpenAI"], ["deepseek", "DeepSeek"], ["other", "其他"],
]);
const stateSchema = z.array(z.tuple([z.string(), z.object({
  fingerprint: z.string(), read: z.boolean(), dismissed: z.boolean(), updatedAt: z.string(),
})]));
type State = z.infer<typeof stateSchema>[number][1];

const text = z.string().trim().min(1);
const systemKey = text.startsWith("system:");
const navigation = z.strictObject({
  pageId: z.enum(SHELL_BOOKMARK_PAGE_IDS).optional(),
  section: z.enum(["chat", "secretary", "groups", "templates", "historian"]).optional(),
  workspaceId: text.optional(), secretaryId: text.optional(), tab: text.optional(), itemId: text.optional(),
  intentId: text.optional(), intentVersion: text.optional(), intentCommit: text.optional(),
  action: text.optional(), firstTask: text.optional(),
});
const upsertInput = z.strictObject({
  dedupKey: systemKey, category: z.literal("system"), severity,
  code: text.optional(), fingerprint: text.optional(), title: text, body: text,
  actions: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("navigate"), label: text, payload: navigation }),
    z.strictObject({ kind: z.literal("open-external"), label: text, url: text.refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    }) }),
  ])).optional(),
});
const readInput = z.strictObject({ ids: z.array(text).optional(), all: z.literal(true).optional() })
  .refine(p => p.all === true || p.ids !== undefined);
const dismissInput = z.strictObject({ id: text.optional(), all: z.literal(true).optional() })
  .refine(p => p.all === true || p.id !== undefined);
const resolveInput = z.strictObject({ dedupKey: systemKey });

export class Notifications {
  private readonly items = new Map<string, NotificationCenterItem>();
  private readonly state = new Map<string, State>();
  private readonly writer = new SerialQueue();
  private readonly hostMcpUpdates = new SerialQueue();
  private readonly accountQuotaUpdates = new KeyedSerialQueue();
  private readonly checkedQuota = new Map<string, string>();

  constructor(private readonly file: string, private readonly targets: () => Promise<DesktopRestartTarget[]>,
    private readonly emit: (snapshot: NotificationCenterSnapshot) => void,
    private readonly resolveQuotaAccount?: (id: string) => Promise<QuotaAccount | undefined>) {}

  async load() {
    const saved = stateSchema.safeParse(await readJsonFile<unknown>(this.file, []).catch(error => {
      if (error instanceof SyntaxError) return [];
      throw error;
    }));
    if (saved.success) for (const [key, value] of saved.data.slice(-200)) this.state.set(key, value);
  }

  private async snapshot(targets?: DesktopRestartTarget[]): Promise<NotificationCenterSnapshot> {
    const restartTargets = targets ?? await this.targets();
    const restartable = new Set(restartTargets.filter(target => target.available).map(target => target.targetId));
    const items = [...this.items.values()].filter(item => !item.dismissed && (item.category !== "client-restart" ||
      (item.clientRestart && restartable.has(item.clientRestart.targetId))))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { items, unreadCount: items.filter(item => !item.read).length, restartTargets };
  }

  private async publish(targets?: DesktopRestartTarget[]) {
    const snapshot = await this.snapshot(targets);
    this.emit(snapshot);
    return snapshot;
  }

  private record(item: NotificationCenterItem) {
    const { dedupKey, fingerprint, severity, read, dismissed, updatedAt } = item;
    this.state.delete(dedupKey);
    this.state.set(dedupKey, { fingerprint: severity + ":" + (fingerprint ?? ""), read, dismissed, updatedAt });
    while (this.state.size > 200) this.state.delete(this.state.keys().next().value!);
  }

  private save() {
    return this.writer.run(() => writeJsonAtomic(this.file, [...this.state]));
  }

  private add(notice: Notice): { item: NotificationCenterItem; changed: boolean } {
    const prev = this.items.get(notice.dedupKey);
    if (prev) {
      const { id, createdAt, updatedAt, read, dismissed, ...content } = prev;
      if (isDeepStrictEqual(content, notice)) return { item: prev, changed: false };
    }
    const saved = this.state.get(notice.dedupKey);
    const before = saved ? severity.safeParse(saved.fingerprint.split(":", 1)[0]) : undefined;
    const preserve = saved && saved.fingerprint.slice(saved.fingerprint.indexOf(":") + 1) === (notice.fingerprint ?? "")
      && before?.success && severityRank[notice.severity] <= severityRank[before.data];
    const now = new Date().toISOString();
    const item = { ...notice, id: prev?.id ?? randomUUID(), createdAt: prev?.createdAt ?? now, updatedAt: now,
      read: preserve ? saved.read : false, dismissed: preserve ? saved.dismissed : false };
    this.items.set(item.dedupKey, item);
    this.record(item);
    return { item, changed: true };
  }

  private remove(key: string) {
    const existed = this.items.delete(key);
    return this.state.delete(key) || existed;
  }

  private async applyFlags(ids: string[] | undefined, flag: "read" | "dismissed") {
    let changed = false;
    for (const item of this.items.values()) {
      if (item[flag] || (ids && !ids.includes(item.id))) continue;
      item[flag] = true;
      this.record(item);
      changed = true;
    }
    if (!changed) return this.snapshot();
    await this.save();
    return this.publish();
  }

  methods() {
    return {
      "notifications.list": () => this.snapshot(),
      "notifications.markRead": (params: unknown) => {
        const { ids, all } = parseWithSchema(readInput, params, "notifications.markRead");
        return this.applyFlags(all ? undefined : ids, "read");
      },
      "notifications.dismiss": (params: unknown) => {
        const { id, all } = parseWithSchema(dismissInput, params, "notifications.dismiss");
        return this.applyFlags(all ? undefined : [id!], "dismissed");
      },
      "notifications.upsert": async (params: unknown) => {
        const input: NotificationUpsertInput = parseWithSchema(upsertInput, params, "notifications.upsert");
        const { item, changed } = this.add(input);
        if (changed) await this.changed();
        return { item };
      },
      "notifications.resolve": (params: unknown) =>
        this.resolve(parseWithSchema(resolveInput, params, "notifications.resolve").dedupKey),
    };
  }

  private async changed() {
    await this.save();
    await this.publish();
  }

  async system(code: string, subject: string, title: string, body: string, actions?: readonly NotificationAction[]) {
    if (this.add({ dedupKey: "system:" + code + ":" + subject, category: "system",
      severity: "error", code, title, body, ...(actions && { actions }) }).changed) await this.changed();
  }

  async resolve(dedupKey: string) {
    const resolved = this.remove(dedupKey);
    if (resolved) await this.changed();
    return { resolved };
  }

  private quotaCycle(key: string) {
    return this.items.get(key)?.fingerprint ?? this.state.get(key)?.fingerprint.replace(/^[^:]*:/, "");
  }

  hostMcp(items: readonly HostMcpStaleStatus[]) {
    return this.hostMcpUpdates.run(async () => {
      const targets = await this.targets();
      const restartable = new Set(targets.filter(target => target.available).map(target => target.targetId));
      const active = new Set<string>();
      let changed = false;
      for (const row of items) {
        if (!row.stale || row.suggestedAction !== "reopen-desktop" || !restartable.has(row.targetId)) continue;
        const dedupKey = "client-restart:" + row.targetId;
        active.add(dedupKey);
        const displayName = row.displayName ?? row.targetId;
        changed = this.add({ dedupKey, category: "client-restart", severity: "info",
          fingerprint: row.adapterVersion, title: "Restart " + displayName,
          body: "Restart the client to use the updated adapter.",
          clientRestart: { targetId: row.targetId, displayName, currentVersion: row.connectedAdapterVersion,
            targetVersion: row.adapterVersion, reason: row.reason, recoveryAction: row.suggestedAction },
          actions: [{ kind: "recover-harness", label: "Restart", targetId: row.targetId,
            action: row.suggestedAction, requiresConfirm: true }],
        }).changed || changed;
      }
      for (const key of this.items.keys())
        if (key.startsWith("client-restart:") && !active.has(key)) changed = this.remove(key) || changed;
      for (const row of items)
        if (!row.stale) changed = this.remove("client-restart:" + row.targetId) || changed;
      if (changed) await this.save();
      await this.publish(targets);
    });
  }

  async quota(snapshot: UnifiedQuotaSnapshot) {
    if (await this.updateQuota(snapshot, true)) await this.changed();
  }

  async restoreQuota(snapshots: UnifiedQuotaSnapshot[]) {
    let changed = false;
    for (const snapshot of snapshots)
      if (quotaAlertLevel(snapshot.state)) changed = await this.updateQuota(snapshot, false) || changed;
    if (changed) await this.changed();
  }

  private updateQuota(snapshot: UnifiedQuotaSnapshot, allowRecovery: boolean) {
    if (!snapshot || snapshot.stale || snapshot.errorKind || !["ok", "low", "exhausted"].includes(snapshot.state)) return false;
    const resolveAccount = this.resolveQuotaAccount;
    if (snapshot.scope !== "account" || !resolveAccount) return this.applyQuota(snapshot, allowRecovery);
    return this.accountQuotaUpdates.run(snapshot.scopeId, async () => {
      const account = await resolveAccount(snapshot.scopeId).catch(error => {
        console.warn("[throne:notifications] Could not resolve the quota account:", error);
        return undefined;
      });
      return this.applyQuota(snapshot, allowRecovery, account);
    });
  }

  private applyQuota(snapshot: UnifiedQuotaSnapshot, allowRecovery: boolean, account?: QuotaAccount) {
    const { scope, scopeId, bucket } = snapshot;
    const displayName = scope === "harness" && bucket ? `${scopeId} · ${quotaBucketLabels.get(bucket) ?? bucket}` : account?.displayName;
    const quotaScope = { scope, scopeId, ...(bucket && { bucket }), ...(displayName && { displayName }) };
    const scopeKey = quotaScopeKey({ scope, id: scopeId, bucket });
    if ((this.checkedQuota.get(scopeKey) ?? "") > snapshot.checkedAt) return false;
    this.checkedQuota.set(scopeKey, snapshot.checkedAt);
    const prefix = "quota:" + scopeKey + ":";
    const relevant = scope === "gateway" ? effectiveQuotaWindows(snapshot.windows) : snapshot.windows ?? [];
    const windows = new Map(relevant.map(window => [window.key,
      { window, state: classifyQuotaState({ windows: [window] }) }]));
    const { remaining, limit, unit, resetsAt } = snapshot;
    const balance = windows.get("balance")?.window ?? { key: "balance", remaining, limit, unit, resetsAt };
    const balanceState = classifyQuotaState({ windows: [balance] });
    // Some providers report balance thresholds or hard limits only in the overall state.
    const overallLevel = quotaAlertLevel(snapshot.state);
    const unattributed = overallLevel && ![...windows.values()].some(({ state }) => state === overallLevel || state === "exhausted");
    windows.set("balance", { window: balance,
      state: unattributed ? overallLevel : balanceState === "unknown" && snapshot.state === "ok" ? "ok" : balanceState });
    const actions = [{ kind: "navigate", label: "View quota", payload: {
      pageId: scope === "gateway" ? "plugin-hikoo-gate-of-ai" : "plugin-hikoo-path-of-ai",
      itemId: account?.harnessId ?? scopeId,
      ...(scope === "account" && { tab: "accounts" }),
    } }] as const;
    let changed = false;
    for (const { window, state } of windows.values()) {
      const level = quotaAlertLevel(state);
      if (!overallLevel || !level) continue;
      const key = prefix + window.key;
      const cycle = this.quotaCycle(key);
      const sameCycle = cycle && window.resetsAt && Math.abs(Date.parse(cycle) - Date.parse(window.resetsAt)) <= RESET_ROUNDING_MS;
      const remainingPercent = quotaAlertRemainingPercent(window);
      changed = this.add({ dedupKey: key, category: "quota", severity: level === "low" ? "warn" : "error",
        fingerprint: sameCycle ? cycle : window.resetsAt, title: level === "low" ? "Quota low" : "Quota exhausted",
        body: "Check quota status.", actions,
        quota: { ...quotaScope, windowKey: window.key, state: level,
          ...(window.label && { windowLabel: window.label }),
          ...(window.windowMinutes !== undefined && { windowMinutes: window.windowMinutes }),
          ...(remainingPercent !== undefined && { remainingPercent }),
          remaining: window.remaining, limit: window.limit, unit: window.unit, resetsAt: window.resetsAt },
      }).changed || changed;
    }
    if (allowRecovery && snapshot.state !== "exhausted") {
      for (const key of new Set([...this.items.keys(), ...this.state.keys()])) {
        if (!key.startsWith(prefix)) continue;
        const windowKey = key.slice(prefix.length);
        if (scope === "harness" && windowKey.includes(":")) continue;
        const current = windows.get(windowKey);
        const cycle = this.quotaCycle(key);
        const previous = this.items.get(key)?.quota;
        const previousReset = previous?.resetsAt ?? cycle;
        const expired = !previousReset || Date.parse(previousReset) <= Date.now();
        if (current ? current.state !== "ok" : snapshot.state !== "ok" || !expired) continue;
        const dedupKey = "quota-reset:" + scopeKey + ":" + windowKey + ":" + (cycle || snapshot.checkedAt.slice(0, 10));
        changed = this.remove(key) || changed;
        if (!this.state.has(dedupKey)) {
          const windowLabel = current?.window.label || previous?.windowLabel;
          const windowMinutes = current?.window.windowMinutes ?? previous?.windowMinutes;
          this.add({ dedupKey, category: "quota", severity: "info", title: "Quota restored",
            body: "Quota is available again.", actions,
            quota: { ...quotaScope, windowKey, state: "reset", ...(windowLabel && { windowLabel }),
              ...(windowMinutes !== undefined && { windowMinutes }), resetsAt: current?.window.resetsAt },
          });
        }
      }
    }
    return changed;
  }
}
