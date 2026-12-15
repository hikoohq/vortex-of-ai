import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import semver from "semver";
import { DEFAULT_CHANNEL_ACCOUNT_ID as defaultAccount, failedPrecondition, type PluginInstance } from "@hikoo-core/ai-law-contracts";
import { readJsonFile, writeJsonAtomic, z } from "@hikoo-core/ai-tide-core";
import type { InstalledRelease } from "./installer-verify.js";
import type { ChannelReplacement } from "./runtime.js";
import type { SecretVault } from "./vault.js";

export const telegramPluginId = "hikoo.channel-telegram";
const caller = { callerId: telegramPluginId, callerKind: "plugin" } as const;
const namespace = "plugins/" + telegramPluginId + "/";
const legacyToken = namespace + "bot-token";
const defaultToken = namespace + defaultAccount + ":bot-token";
const checkpoint = namespace + "market-transition";
const localHost = { callerId: "host", callerKind: "host" } as const;

const flatConfig = z.looseObject({ enabled: z.boolean().optional() });
const accountConfig = z.looseObject({ accountId: z.string(), secretaryId: z.string().nullable().optional(), config: flatConfig });
const accountsConfig = z.looseObject({ accounts: z.array(accountConfig) });
type Config = z.infer<typeof flatConfig> | z.infer<typeof accountsConfig>;
const snapshot = z.object({
  config: z.string().nullable(),
  legacyCursor: z.string().nullable(),
  defaultCursor: z.string().nullable(),
  accountsDirectory: z.boolean(),
  defaultDirectory: z.boolean(),
});
const journalSchema = z.object({
  phase: z.enum(["quiesced", "candidate-starting", "committed"]),
  target: z.object({ version: z.string(), target: z.string(), sha256: z.string() }),
  wasEnabled: z.array(z.string()),
  before: snapshot,
});
type Journal = z.infer<typeof journalSchema>;
const tokenSchema = z.tuple([z.string().nullable(), z.string().nullable()]);

function readConfig(bytes: string | null): Config | undefined {
  if (bytes === null) return;
  const raw: unknown = JSON.parse(bytes);
  return raw && typeof raw === "object" && "accounts" in raw ? accountsConfig.parse(raw) : flatConfig.parse(raw);
}

function asAccounts(config?: Config) {
  return config && Array.isArray(config.accounts) ? accountsConfig.parse(config) : undefined;
}

function sameRelease(active: InstalledRelease | undefined, target: InstalledRelease) {
  return active?.version === target.version && active.target === target.target && active.sha256 === target.sha256;
}

function readBytes(path: string) {
  return readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

function directoryExists(path: string) {
  return lstat(path).then(info => info.isDirectory(), error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function restoreBytes(path: string, value: string | null) {
  if (value === null) return rm(path, { force: true });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(path), "." + randomUUID() + ".tmp");
  try {
    await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The two Telegram layouts share a channel file and Vault namespace. Keep the switch repeatable after a process exit. */
export class TelegramReplacement {
  private readonly config: string;
  private readonly legacyCursor: string;
  private readonly defaultCursor: string;
  private readonly journal: string;

  constructor(home: string, dataDir: string, private readonly vault: SecretVault) {
    this.config = join(home, "channels", "telegram.json");
    this.legacyCursor = join(dataDir, "telegram-offset.json");
    this.defaultCursor = join(dataDir, "accounts", defaultAccount, "telegram-offset.json");
    this.journal = join(dataDir, ".market-transition.json");
  }

  private async readJournal() {
    const entry = await readJsonFile(this.journal);
    return entry === undefined ? undefined : journalSchema.parse(entry);
  }

  private async clear() {
    await rm(this.journal, { force: true });
    if (this.vault.status([checkpoint], caller)[0].configured) await this.vault.delete(checkpoint, caller);
  }

  private async restore(journal: Journal) {
    const tokens = tokenSchema.parse(JSON.parse(this.vault.readOwn(checkpoint, caller)));
    await restoreBytes(this.config, journal.before.config);
    await restoreBytes(this.legacyCursor, journal.before.legacyCursor);
    await restoreBytes(this.defaultCursor, journal.before.defaultCursor);
    const defaultDir = dirname(this.defaultCursor);
    const created = [[defaultDir, journal.before.defaultDirectory], [dirname(defaultDir), journal.before.accountsDirectory]] as const;
    for (const [dir, existed] of created) {
      if (existed) continue;
      await rmdir(dir).catch(error => {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      });
    }
    await this.writeToken(legacyToken, tokens[0]);
    await this.writeToken(defaultToken, tokens[1]);
    await this.clear();
  }

  async recover(active?: InstalledRelease) {
    const journal = await this.readJournal();
    if (!journal) return this.clear();
    // A process can exit between the atomic registry write and the next journal write.
    // The daemon resumes a committed channel through its normal RPC after the active worker starts.
    if (!sameRelease(active, journal.target)) await this.restore(journal);
  }

  async pending(active?: InstalledRelease) {
    const journal = await this.readJournal();
    return Boolean(journal && sameRelease(active, journal.target));
  }

  async resume(active: InstalledRelease, save: (params: { accountId: string; enabled: true }) => unknown) {
    const journal = await this.readJournal();
    if (!journal || !sameRelease(active, journal.target)) return;
    try {
      if (journal.phase !== "committed") await writeJsonAtomic(this.journal, { ...journal, phase: "committed" });
      for (const accountId of journal.wasEnabled) await save({ accountId, enabled: true });
      await this.clear();
    } catch {
      throw failedPrecondition("Telegram is active. Retry the same release to finish restoring its enabled accounts.",
        { code: "CHANNEL_RESUME_PENDING" });
    }
  }

  async checkTarget(target: InstalledRelease) {
    this.requireLegacyCompatible(target, asAccounts(readConfig(await readBytes(this.config))));
  }

  private requireLegacyCompatible(target: InstalledRelease, accounts?: z.infer<typeof accountsConfig>) {
    if (semver.lt(target.version, "0.2.0") && accounts &&
      (accounts.accounts.length > 1 || accounts.accounts.some(account => account.accountId !== defaultAccount))) {
      throw failedPrecondition("Remove other Telegram accounts before rolling back to the single-account version.");
    }
  }

  private writeToken(key: string, value: string | null) {
    return value === null ? this.vault.delete(key, caller) : this.vault.set(key, value, caller);
  }

  private async stage(target: InstalledRelease) {
    const before = {
      config: await readBytes(this.config),
      legacyCursor: await readBytes(this.legacyCursor),
      defaultCursor: await readBytes(this.defaultCursor),
      accountsDirectory: await directoryExists(dirname(dirname(this.defaultCursor))),
      defaultDirectory: await directoryExists(dirname(this.defaultCursor)),
    };
    const config = readConfig(before.config);
    const accounts = asAccounts(config);
    this.requireLegacyCompatible(target, accounts);
    const wasEnabled = accounts ? accounts.accounts.filter(account => account.config.enabled).map(account => account.accountId)
      : config?.enabled ? [defaultAccount] : [];
    const tokens = this.vault.status([legacyToken, defaultToken], caller)
      .map(({ key, configured }) => configured ? this.vault.readOwn(key, caller) : null);
    await this.vault.set(checkpoint, JSON.stringify(tokens), caller);
    const journal: Journal = { target, phase: "quiesced", before, wasEnabled };
    await writeJsonAtomic(this.journal, journal);
    if (accounts && semver.lt(target.version, "0.2.0")) {
      const account = accounts.accounts.find(account => account.accountId === defaultAccount);
      if (account) {
        const bindings = z.array(z.looseObject({ target: z.looseObject({}) })).optional().parse(account.config.bindings);
        const legacy: Record<string, unknown> = { ...account.config, enabled: false };
        if (bindings && account.secretaryId) {
          legacy.bindings = bindings.map(binding =>
            ({ ...binding, target: { ...binding.target, secretaryId: account.secretaryId } }));
        }
        await writeJsonAtomic(this.config, legacy);
      } else {
        await restoreBytes(this.config, null);
      }
      // The stored cursor already points at the next update; it must also be the old client's next offset.
      if (before.defaultCursor !== null) {
        await restoreBytes(this.legacyCursor, before.defaultCursor);
        await restoreBytes(this.defaultCursor, null);
      }
      if (tokens[1] !== null) {
        await this.writeToken(legacyToken, tokens[1]);
        if (this.vault.readOwn(legacyToken, caller) !== tokens[1]) throw failedPrecondition("Telegram credential migration did not persist.");
        await this.writeToken(defaultToken, null);
      }
    } else if (accounts) {
      await writeJsonAtomic(this.config, { ...accounts, accounts: accounts.accounts.map(account =>
        ({ ...account, config: { ...account.config, enabled: false } })) });
    } else if (config) {
      await writeJsonAtomic(this.config, { ...config, enabled: false });
    }
    await writeJsonAtomic(this.journal, { ...journal, phase: "candidate-starting" });
  }

  handoff(target: InstalledRelease): ChannelReplacement {
    return {
      stage: () => this.stage(target),
      ready: instance => this.checkCandidate(instance),
      restore: async () => {
        const journal = await this.readJournal();
        if (journal) await this.restore(journal);
      },
      committed: instance => this.resume(target, params => instance.methods!["channel.config.save"](params, localHost)),
    };
  }

  private async checkCandidate(instance: PluginInstance) {
    const config = readConfig(await readBytes(this.config));
    if (!config) return;
    const ids = asAccounts(config)?.accounts.map(account => account.accountId) ?? [defaultAccount];
    for (const accountId of ids) {
      // This also resolves Telegram's lazy migration of the default token inside its existing Vault namespace.
      const live = await instance.methods?.["channel.config.get"]?.({ accountId }, localHost) as { enabled?: boolean } | undefined;
      if (live?.enabled !== false) throw failedPrecondition("The Telegram candidate did not become ready with polling disabled.");
    }
  }
}
