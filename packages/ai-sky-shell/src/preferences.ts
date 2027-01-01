import { resolve } from "node:path";
import { DEFAULT_UI_PREFERENCES, isVortexError, sanitizeUiPreferences, timeoutError, uiPreferencesEqual, type UiPreferences } from "@hikoo-core/ai-law-contracts";
import { validateDefaultWorkspacesDirSetting } from "@hikoo-core/ai-scroll-spec";
import { readJsonFile, SerialQueue, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { settleWithin } from "./settle.js";

const WRITE_THROUGH_TIMEOUT_MS = 2_980;
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 60_000];

export { DEFAULT_UI_PREFERENCES } from "@hikoo-core/ai-law-contracts";

export async function validateWorkspaceDirectoryPatch(patch: Partial<UiPreferences>, hikooHome: string): Promise<Partial<UiPreferences>> {
  if (!Object.hasOwn(patch, "defaultWorkspacesDir")) return patch;
  const dir = await validateDefaultWorkspacesDirSetting(patch.defaultWorkspacesDir, hikooHome);
  // Preserve an explicit reset across the host's JSON-RPC transport.
  return { ...patch, defaultWorkspacesDir: dir ?? "" };
}

export class PreferencesStore {
  private readonly filePath?: string;
  private readonly writeThrough?: (patch: Partial<UiPreferences>) => Promise<Partial<UiPreferences>>;
  private readonly validatePatch?: (patch: Partial<UiPreferences>) => Promise<Partial<UiPreferences>> | Partial<UiPreferences>;
  private readonly writeThroughReturnsFullSnapshot: boolean;
  private current: UiPreferences;
  private confirmed: UiPreferences;
  private readonly listeners = new Set<(prefs: UiPreferences) => void>();
  private loaded = false;
  private savedFile = false;
  private explicitLocale = false;
  private readonly queue = new SerialQueue();
  private readonly writeTimeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly onWriteError?: (error: unknown) => void;
  /** Changes applied locally while the write-through target did not answer, oldest first. */
  private pending?: Partial<UiPreferences>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;
  private disposed = false;

  constructor(options: {
    filePath?: string;
    defaults?: Partial<UiPreferences>;
    writeThrough?: (patch: Partial<UiPreferences>) => Promise<Partial<UiPreferences>>;
    validatePatch?: (patch: Partial<UiPreferences>) => Promise<Partial<UiPreferences>> | Partial<UiPreferences>;
    writeThroughReturnsFullSnapshot?: boolean;
    writeTimeoutMs?: number;
    retryDelaysMs?: readonly number[];
    onWriteError?: (error: unknown) => void;
  } = {}) {
    this.filePath = options.filePath ? resolve(options.filePath) : undefined;
    this.writeThrough = options.writeThrough;
    this.validatePatch = options.validatePatch;
    this.writeThroughReturnsFullSnapshot = options.writeThroughReturnsFullSnapshot ?? false;
    this.writeTimeoutMs = options.writeTimeoutMs ?? WRITE_THROUGH_TIMEOUT_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.onWriteError = options.onWriteError;
    this.confirmed = this.current = sanitizeUiPreferences(options.defaults, DEFAULT_UI_PREFERENCES);
  }

  async load(): Promise<UiPreferences> {
    // Once loaded, never wait behind a queued write-through (opening a window calls this).
    if (this.loaded) return this.get();
    return this.queue.run(async () => {
      await this.readOnce();
      return this.get();
    });
  }

  private async readOnce(): Promise<void> {
    if (this.loaded) return;
    if (this.filePath) {
      const saved = await readJsonFile<Partial<UiPreferences>>(this.filePath);
      if (saved !== undefined) {
        this.savedFile = true;
        this.confirmed = this.current = sanitizeUiPreferences(saved, this.current);
        // Discard the old desktop opt-in. The host wire format only retains a disabled placeholder.
        if (saved?.externalMcpEnabled === true) delete this.current.externalMcpEnabled;
      }
    }
    this.loaded = true;
  }

  get(): UiPreferences {
    return { ...this.current };
  }

  get hasSavedFile(): boolean {
    return this.savedFile;
  }

  async setDefaultLocale(locale: "zh-CN" | "en"): Promise<UiPreferences> {
    return this.queue.run(async () => {
      await this.readOnce();
      if (this.hasSavedFile || this.explicitLocale || this.pending?.locale) return this.get();
      this.confirmed = { ...this.confirmed, locale };
      return this.setCurrent(sanitizeUiPreferences(this.pending, this.confirmed));
    });
  }

  async update(patch: Partial<UiPreferences>): Promise<UiPreferences> {
    return this.queue.run(() => this.persist(patch));
  }

  dispose(): void {
    this.disposed = true;
    this.clearPending();
    this.listeners.clear();
  }

  private async persist(patch: Partial<UiPreferences>): Promise<UiPreferences> {
    if (this.validatePatch) patch = await this.validatePatch(patch);
    await this.readOnce();
    if (this.writeThrough) {
      if (this.disposed) return this.get();
      const request = { ...this.pending, ...patch };
      if (!Object.keys(request).length) return this.get();
      let committed: Partial<UiPreferences>;
      try {
        committed = await settleWithin(this.writeThrough(request), this.writeTimeoutMs,
          () => timeoutError("Host preferences did not answer in time."));
      } catch (error) {
        if (this.disposed) return this.get();
        if (!isVortexError(error) || (error.code !== "TIMEOUT" && error.code !== "UNAVAILABLE")) {
          if (this.pending) {
            this.clearPending();
            this.setCurrent(this.confirmed);
          }
          throw error;
        }
        // Apply locally so the UI responds now; the change is resent until the target accepts it.
        this.pending = request;
        this.onWriteError?.(error);
        this.scheduleRetry();
        return this.setCurrent(sanitizeUiPreferences(request, this.confirmed));
      }
      this.clearPending();
      const base = this.writeThroughReturnsFullSnapshot ? { ...DEFAULT_UI_PREFERENCES, locale: this.confirmed.locale } : this.confirmed;
      const next = sanitizeUiPreferences(committed, base);
      const confirmedChanged = !uiPreferencesEqual(next, this.confirmed);
      if (confirmedChanged || (typeof request.locale === "string" && request.locale.trim()))
        this.savedFile = true;
      this.confirmed = next;
      return this.setCurrent(next, confirmedChanged);
    }
    const next = sanitizeUiPreferences(patch, this.current);
    const explicitLocale = typeof patch.locale === "string" && Boolean(patch.locale.trim());
    if (!uiPreferencesEqual(next, this.current) || (explicitLocale && !this.hasSavedFile)) {
      if (this.filePath) {
        await writeJsonAtomic(this.filePath, next);
        this.savedFile = true;
      }
      this.explicitLocale ||= explicitLocale;
      this.confirmed = next;
    }
    return this.setCurrent(next);
  }

  async applyExternal(next: Partial<UiPreferences>, { replace = false, saved = false }: {
    replace?: boolean; saved?: boolean;
  } = {}): Promise<UiPreferences> {
    const apply = () => {
      this.savedFile ||= saved;
      const base = replace ? { ...DEFAULT_UI_PREFERENCES, locale: this.confirmed.locale } : this.confirmed;
      const confirmed = sanitizeUiPreferences(next, base);
      const confirmedChanged = !uiPreferencesEqual(confirmed, this.confirmed);
      this.confirmed = confirmed;
      if (!this.pending) return this.setCurrent(confirmed, confirmedChanged);
      void this.update({}).catch(() => undefined);
      return this.setCurrent(sanitizeUiPreferences(this.pending, confirmed), confirmedChanged);
    };
    if (!this.writeThrough) {
      return this.queue.run(async () => {
        await this.readOnce();
        return apply();
      });
    }
    if (!this.loaded) await this.load();
    return apply();
  }

  private setCurrent(next: UiPreferences, confirmedChanged = false): UiPreferences {
    const currentChanged = !uiPreferencesEqual(next, this.current);
    if (currentChanged) this.current = next;
    if (currentChanged || confirmedChanged) this.notify();
    return this.get();
  }

  private clearPending() {
    this.pending = undefined;
    this.retryAttempt = 0;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private scheduleRetry() {
    if (this.retryTimer) return;
    const delay = this.retryDelaysMs[Math.min(this.retryAttempt++, this.retryDelaysMs.length - 1)];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.pending) void this.update({}).catch(() => undefined);
    }, delay);
    this.retryTimer.unref?.();
  }

  private notify() {
    for (const listener of this.listeners) {
      try { listener(this.get()); } catch {}
    }
  }

  subscribe(listener: (prefs: UiPreferences) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
