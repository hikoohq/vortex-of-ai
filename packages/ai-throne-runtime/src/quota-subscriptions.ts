import { join } from "node:path";
import { isValidHikooId, type QuotaScopeKind, type SubscriptionOverride } from "@hikoo-core/ai-law-contracts";
import { readJsonFile, SerialQueue, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";

export const subscriptionOverrideSchema = z.strictObject({
  date: z.iso.date(), renewalMode: z.enum(["once", "monthly"]),
});

/** Local user settings are independent of quota cache eviction and provider refreshes. */
export class QuotaSubscriptions {
  private readonly file: string;
  private readonly writer = new SerialQueue();
  private entries: Record<string, SubscriptionOverride> = {};

  constructor(privateRoot: string) {
    this.file = join(privateRoot, "quota-subscriptions.json");
  }

  async load() {
    const raw = await readJsonFile<unknown>(this.file).catch(error => {
      if (!(error instanceof SyntaxError)) throw error;
    });
    const entries: Record<string, SubscriptionOverride> = {};
    for (const [key, value] of Object.entries(raw ?? {})) {
      const [scope, id, extra] = key.split(":");
      const parsed = subscriptionOverrideSchema.safeParse(value);
      if (extra === undefined && ["harness", "account", "gateway"].includes(scope) && isValidHikooId(id) && parsed.success)
        entries[key] = parsed.data;
    }
    this.entries = entries;
  }

  get(scope: QuotaScopeKind, scopeId: string): SubscriptionOverride | undefined {
    return this.entries[scope + ":" + scopeId];
  }

  list(scope: QuotaScopeKind) {
    return Object.entries(this.entries).flatMap(([key, value]) => key.startsWith(scope + ":")
      ? [{ scope, scopeId: key.slice(scope.length + 1), ...value }] : []);
  }

  set(scope: QuotaScopeKind, scopeId: string, value: SubscriptionOverride | null, nativeAlias?: string) {
    return this.writer.run(async () => {
      const next = { ...this.entries }, key = scope + ":" + scopeId;
      if (nativeAlias) delete next["account:" + nativeAlias];
      if (value) next[key] = value;
      else delete next[key];
      await writeJsonAtomic(this.file, next, { mode: 0o600 });
      this.entries = next;
    });
  }
}
