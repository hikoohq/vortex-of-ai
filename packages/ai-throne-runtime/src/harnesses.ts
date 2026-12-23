import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";
import { DETAIL_CODES, alreadyExists, disambiguateHarnessInstallations, failedPrecondition, invalidArgument, isVortexError,
  mergeHarnessCapabilities, notFound, registeredHarnessDisplayNames, type UnifiedQuotaSnapshot } from "@hikoo-core/ai-law-contracts";
import type { ChaseRuntime } from "@hikoo-core/ai-chase-runtime";
import { checkId, directories, normalizeUserTags, parseHarnessDefault, parseJson, readCatalog, readHarnessNativeLinks, readResource,
  readUserTagsFile, removeResource, resolveResourceUserTags, writeResource, type Catalog, type Harness } from "@hikoo-core/ai-scroll-spec";
import { ensureMacLoginShellPath, nonEmptyStringSchema, parseWithSchema, readJsonFile, SerialQueue, hikooIdSchema, z } from "@hikoo-core/ai-tide-core";
import { legacyHarnessConfirmationKey, legacyHarnessDigest, type SecretVault } from "./vault.js";
import { invalidateHarnessCapabilities, readHarnessCapabilities, rememberHarnessCapabilities,
  reportedHarnessCapabilities } from "./harness-capabilities.js";
import { HarnessNative } from "./harness-native.js";
import { harnessApproval, matchesHarnessAdapter, resolveHarnessEntry, type HarnessBinding, type HarnessPreview,
  type HarnessRegistration } from "./harness-trust.js";
import type { UserTagsService } from "./user-tags-service.js";

const nativeOptionFields = { nativeExtensions: z.boolean().optional(), shareNativeAssets: z.boolean().optional() };
const nativeOptionsSchema = z.object({ id: hikooIdSchema, ...nativeOptionFields });
const saveSchema = z.object({
  id: hikooIdSchema.optional(),
  targetId: hikooIdSchema,
  entryPath: nonEmptyStringSchema,
  label: z.string().optional(),
  defaultModel: z.string().nullable().optional(),
  defaultReasoningEffort: z.string().nullable().optional(),
  userTags: z.array(z.string()).optional(),
  create: z.boolean().optional(),
  confirm: z.boolean().optional(),
  expectedResolvedEntry: nonEmptyStringSchema.optional(),
  ...nativeOptionFields,
}).refine(input => input.expectedResolvedEntry === undefined || input.confirm === true,
  { path: ["expectedResolvedEntry"], message: "Expected confirm: true when supplying a resolved entry." });
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function harnessFile(home: string, id: string) {
  return join(home, directories.harness, id + ".json");
}

async function fileExists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (absent(error)) return false;
    throw error;
  }
}

async function normalizedEntry(entryPath: string) {
  const absolute = resolve(entryPath);
  return realpath(absolute).catch(() => absolute);
}

function comparablePath(path: string) {
  const trimmed = path.trim();
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(trimmed) ? trimmed.replace(/[\\/]+$/, "") : trimmed.replace(/\/+$/, "");
}

function checkExpectedEntry(expectedResolvedEntry: string, actualResolvedEntry: string) {
  if (expectedResolvedEntry === actualResolvedEntry) return;
  if (expectedResolvedEntry === expectedResolvedEntry.trimEnd() && actualResolvedEntry === actualResolvedEntry.trimEnd() &&
      comparablePath(expectedResolvedEntry) === comparablePath(actualResolvedEntry)) return;
  throw failedPrecondition("The Harness resolved entry changed. Scan again before confirming.", {
    code: "HARNESS_PATH_MISMATCH", expectedResolvedEntry, actualResolvedEntry,
  });
}

async function registrations(catalog: Catalog) {
  const entries = await Promise.all(catalog.resources.filter((r) => r.kind === "harness").map(async (h) =>
    [h.targetId + "\0" + await normalizedEntry(h.entryPath), h] as const,
  ));
  return new Map(entries);
}

async function validateEntryPath(path: string): Promise<void> {
  if (!isAbsolute(path)) throw invalidArgument("Harness 入口路径必须为绝对路径。", { code: DETAIL_CODES.HARNESS_ENTRY_RELATIVE });
  const info = await stat(path).catch((error: unknown) => {
    if (absent(error)) throw invalidArgument("找不到指定的 Harness 入口路径，请检查路径是否正确。", { code: DETAIL_CODES.HARNESS_ENTRY_NOT_FOUND });
    throw invalidArgument(`无法访问 Harness 入口路径：${String(error)}`);
  });
  if (info.isDirectory() && process.platform === "darwin" && extname(path).toLowerCase() === ".app") return;
  if (!info.isFile()) throw invalidArgument("Harness 入口路径必须是可执行文件或 macOS .app 应用包。", { code: DETAIL_CODES.ENTRY_NOT_EXECUTABLE });
  if (process.platform !== "win32") {
    await access(path, constants.X_OK).catch(() => {
      throw invalidArgument("指定的 Harness 入口文件没有可执行权限。", { code: DETAIL_CODES.ENTRY_NOT_EXECUTABLE });
    });
  }
}

type IdentityReference = { id: string; name: string; harness: string };

async function readIdentityReferences(home: string, catalog: Catalog): Promise<IdentityReference[]> {
  const identities = catalog.resources.flatMap((r) => r.kind === "identity" && r.harness
    ? [{ id: r.id, name: r.name, harness: r.harness }] : []);
  for (const error of catalog.errors) {
    if (error.kind !== "identity" || !error.file.endsWith(".json")) continue;
    try {
      const id = checkId(error.file.slice(0, -5));
      const file = join(home, directories.identity, error.file);
      if (!(await lstat(file)).isFile()) continue;
      const doc = await readJsonFile<{ name?: unknown; harness?: unknown }>(file);
      const name = typeof doc?.name === "string" && doc.name.trim() ? doc.name : id;
      identities.push({ id, name, harness: checkId(doc?.harness) });
    } catch { /* Unreadable files and malformed references are already reported in the catalog. */ }
  }
  return identities;
}

function references(identities: IdentityReference[], id: string) {
  return identities.flatMap((r) => r.harness === id ? [{ id: r.id, name: r.name }] : []);
}

async function defaultHarnessId(home: string, targetId: string, identities: IdentityReference[]) {
  const referenced = new Set(identities.map((identity) => identity.harness));
  const base = targetId.slice(0, 56);
  let id = base;
  for (let suffix = 2; referenced.has(id) || await fileExists(harnessFile(home, id)); suffix += 1) {
    id = base + "-" + suffix;
  }
  return id;
}

export class Harnesses {
  private readonly writes = new SerialQueue();
  private readonly native: HarnessNative;

  constructor(
    private readonly home: string,
    private readonly vault: SecretVault,
    private readonly tags: Pick<UserTagsService, "update">,
    private readonly preview: (harness: Harness, allowAutoRenew: boolean) => Promise<HarnessPreview>,
    private readonly bind: (harness: HarnessRegistration) => Promise<HarnessBinding>,
    private readonly chase: Pick<ChaseRuntime, "listAdapters" | "adapters">,
    private readonly adaptersReady?: () => Promise<unknown>,
    private readonly changed: (event: { kind: string; id?: string }) => void = () => {},
    private readonly getQuota?: (harnessId: string) => Promise<UnifiedQuotaSnapshot | null>,
    private readonly clearQuota?: (harnessId: string, switchedTargetId?: string) => Promise<void> | void,
  ) { this.native = new HarnessNative(home, vault, target => chase.adapters.get(target), changed); }

  withRegistrationLock<T>(work: () => Promise<T>) { return this.writes.run(work); }

  async inspect(harness: Harness) {
    const adapter = this.chase.adapters.get(harness.targetId);
    const preview = adapter && await this.preview(harness, false).catch(() => undefined);
    const resolvedEntry = preview?.target.resolvedEntry ?? await normalizedEntry(harness.entryPath);
    const capabilities = adapter && await readHarnessCapabilities(adapter, resolvedEntry, preview?.approvalState === "granted");
    return { resolvedEntry, capabilities };
  }

  private async invalidateCapabilities(harness: HarnessRegistration) {
    const adapter = this.chase.adapters.get(harness.targetId);
    if (!adapter) return;
    const resolved = await resolveHarnessEntry(harness.entryPath, adapter).catch(() => undefined);
    if (resolved) invalidateHarnessCapabilities(adapter, resolved.entry);
  }

  private async describe(harness: Harness, identities: IdentityReference[], userTags: string[], ledger?: Awaited<ReturnType<HarnessNative["ledger"]>>,
    allowAutoRenew = true) {
    const { id, name, label, targetId, entryPath, defaultModel, defaultReasoningEffort } = harness;
    const nativeSummary = this.native.summary(ledger ?? await this.native.ledger(), id);
    const entry = { id, name: label ?? name, ...(label ? { label } : {}), targetId, entryPath, userTags, usedBy: references(identities, id),
      ...(defaultModel !== undefined && { defaultModel }), ...(defaultReasoningEffort !== undefined && { defaultReasoningEffort }),
      quota: await this.getQuota?.(id) ?? null,
      nativeExtensions: harness.nativeExtensions !== false, shareNativeAssets: harness.shareNativeAssets !== false,
      isolatedProfile: this.chase.adapters.get(targetId)?.capabilities.isolatedProfile === true, ...(nativeSummary && { nativeSummary }) };
    try {
      if (!allowAutoRenew) await validateEntryPath(entryPath);
      const { approvalState, digest, target, previousResolvedEntry, previousTargetId } = await this.preview(harness, allowAutoRenew).catch(async error => {
        if (allowAutoRenew) await validateEntryPath(entryPath);
        throw error;
      });
      const adapter = this.chase.adapters.get(targetId);
      const capabilities = adapter && await readHarnessCapabilities(adapter, target.resolvedEntry, approvalState === "granted");
      return {
        ...entry, entryPath: target.entryPath, available: true as const, granted: approvalState === "granted", approvalState, digest,
        ...(capabilities && { capabilities }),
        resolvedEntry: target.resolvedEntry, ...(previousResolvedEntry !== undefined && { previousResolvedEntry, previousTargetId }),
      };
    } catch (error) {
      const errorCode = isVortexError(error) ? error.details?.code : undefined;
      return {
        ...entry, available: false as const, granted: false,
        ...harnessApproval(this.vault, id),
        resolvedEntry: await normalizedEntry(entryPath), error: error instanceof Error ? error.message : String(error),
        ...(errorCode ? { errorCode } : {}),
      };
    }
  }

  async list() {
    const [catalog, tagStore] = await this.writes.run(() => Promise.all([
      readCatalog(this.home, ["harness", "identity"]), readUserTagsFile(this.home),
    ]));
    const identities = await readIdentityReferences(this.home, catalog);
    await this.adaptersReady?.();
    const ledger = await this.native.ledger();
    const rows = await Promise.all(catalog.resources.filter((r) => r.kind === "harness")
      .map(h => this.describe(h, identities, resolveResourceUserTags(tagStore, "harness", h.id), ledger)));
    const names = registeredHarnessDisplayNames(rows);
    const harnesses = rows.map(row => {
      const name = names.get(row.id);
      return name ? { ...row, name, label: name } : row;
    });
    return { harnesses, adapters: this.chase.listAdapters(), issues: catalog.errors };
  }

  async discover(targetId?: unknown, { force = true }: { force?: boolean } = {}) {
    const id = targetId === undefined ? undefined : checkId(targetId);
    await ensureMacLoginShellPath({ force });
    await this.adaptersReady?.();
    const adapters = this.chase.adapters.list().filter(adapter => id === undefined || adapter.targetId === id);
    const [catalog, installations] = await Promise.all([
      readCatalog(this.home, ["harness"]),
      Promise.all(adapters.map(async adapter => {
        const items = await adapter.discover().catch(() => []);
        if (!Array.isArray(items)) return [];
        return items.filter(item => matchesHarnessAdapter(adapter, item)).map(item => ({ adapter, item }));
      })),
    ]);
    const registered = await registrations(catalog);
    const discovered = await Promise.all(installations.flat().map(async ({ adapter, item }) => {
      const absolute = resolve(item.entryPath);
      const resolved = await resolveHarnessEntry(absolute, adapter).catch(() => undefined);
      if (resolved) rememberHarnessCapabilities(adapter, resolved.entry, item);
      const { root, entry } = resolved ?? { root: absolute, entry: absolute };
      const registeredId = registered.get(item.targetId + "\0" + root)?.id ?? null;
      const override = reportedHarnessCapabilities(item);
      const { openTui, tuiResume, openDesktop, openDesktopDirectory, identityLogin, supportedModelProtocols } = adapter.capabilities;
      const capabilities = override && mergeHarnessCapabilities(
        { openTui, tuiResume, openDesktop, openDesktopDirectory, identityLogin, supportedModelProtocols }, override);
      return { ...item, ...(capabilities && { capabilities }), resolvedEntry: entry, registeredId };
    }));
    return { adapters: this.chase.listAdapters(), discovered: disambiguateHarnessInstallations(discovered) };
  }

  private async bindForSave(harness: HarnessRegistration, { confirm, expectedResolvedEntry }: z.infer<typeof saveSchema>) {
    if (!confirm || (!this.chase.adapters.get(harness.targetId) && expectedResolvedEntry === undefined)) return;
    const bound = await this.bind(harness);
    if (expectedResolvedEntry !== undefined) checkExpectedEntry(expectedResolvedEntry, bound.target.resolvedEntry);
    return bound;
  }

  private async legacyDigest(harness: HarnessRegistration, bound?: HarnessBinding) {
    if (this.vault.confirmationState(legacyHarnessConfirmationKey(harness.id)) === "pending") return;
    const target = (bound ?? await this.bind(harness).catch(() => undefined))?.target;
    return target && legacyHarnessDigest(target);
  }

  save(raw: Record<string, unknown>) {
    return this.writes.run(async () => {
      const input = parseWithSchema(saveSchema, raw, "harnesses.save");
      const { defaultModel, defaultReasoningEffort } = input;
      const userTags = input.userTags === undefined ? undefined : normalizeUserTags(input.userTags);
      const defaultsPatch = {
        ...(defaultModel !== undefined && { defaultModel: parseHarnessDefault(defaultModel ?? undefined, "defaultModel", { allowBlank: true }) }),
        ...(defaultReasoningEffort !== undefined && {
          defaultReasoningEffort: parseHarnessDefault(defaultReasoningEffort ?? undefined, "defaultReasoningEffort", { allowBlank: true }),
        }),
      };
      const label = input.label?.trim() || undefined;
      if (label && (/[\x00-\x1f\x7f]/.test(label) || label.length > 60))
        throw invalidArgument("显示名称须为单行且不超过 60 字符。");
      const catalog = await readCatalog(this.home, ["harness", "identity"]);
      const identities = await readIdentityReferences(this.home, catalog);
      const { targetId } = input;
      const path = input.expectedResolvedEntry === undefined ? input.entryPath.trim() : input.entryPath;
      const entryPath = path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))
        ? join(homedir(), path.slice(2)) : path;
      await validateEntryPath(entryPath);
      const existing = input.id === undefined
        ? (await registrations(catalog)).get(targetId + "\0" + await normalizedEntry(entryPath)) : undefined;
      const id = existing?.id ?? input.id ?? await defaultHarnessId(this.home, targetId, identities);
      const exists = !!existing || await fileExists(harnessFile(this.home, id));
      if (!existing && exists && input.create === true) throw alreadyExists(`Harness ID「${id}」已存在。`);
      if (!exists && input.create === false) throw notFound(`找不到 Harness「${id}」。`);
      const previous = existing ?? catalog.resources.find((r): r is Harness => r.kind === "harness" && r.id === id) ??
        (exists ? await this.read(id) : undefined);
      const registration = { id, targetId, entryPath: existing?.entryPath ?? entryPath };
      const nativeExtensions = input.nativeExtensions ?? previous?.nativeExtensions ?? true;
      const shareNativeAssets = input.shareNativeAssets ?? previous?.shareNativeAssets ?? true;
      const patch = { ...registration, ...(input.label !== undefined && { label }), nativeExtensions, shareNativeAssets, ...defaultsPatch };
      const harness = parseJson("harness", id, { specVersion: "1", ...previous?.document, ...patch }) as Harness;
      const tags = userTags ?? resolveResourceUserTags(await readUserTagsFile(this.home), "harness", id);
      const entryChanged = previous && (previous.targetId !== targetId || previous.entryPath !== registration.entryPath);
      const nativeChanged = previous && (previous.nativeExtensions !== nativeExtensions || previous.shareNativeAssets !== shareNativeAssets);
      if (input.confirm) await this.adaptersReady?.();
      const bound = await this.bindForSave(registration, input);
      // An interrupted removal can leave an approval without a registration.
      if (!exists) {
        const legacyDigest = await this.legacyDigest(registration, bound);
        if (legacyDigest || this.vault.confirmedHarness(id)) await this.vault.forgetHarness(id, legacyDigest);
      }
      const commit = () => writeResource(this.home, "harness", id, patch, { createOnly: !exists });
      if (userTags === undefined) await commit();
      else await this.tags.update("harness", id, userTags, commit);
      this.changed({ kind: "harness", id });
      if (entryChanged || nativeChanged) await this.clearQuota?.(id, previous?.nativeExtensions !== nativeExtensions ? harness.targetId : undefined);
      if (bound) await this.vault.confirmHarness(id, bound.digest, bound.target);
      await this.invalidateCapabilities(registration);
      if (entryChanged) await this.invalidateCapabilities(previous);
      if (!input.confirm) await this.adaptersReady?.();
      if (!previous || entryChanged || nativeChanged || bound) await this.native.sync(harness, previous?.shareNativeAssets === false && shareNativeAssets);
      const row = await this.describe(harness, identities, tags, undefined, false);
      const siblings = await Promise.all(catalog.resources.filter((other): other is Harness => other.kind === "harness" && other.targetId === targetId && other.id !== id)
        .map(async other => ({ ...other, resolvedEntry: await normalizedEntry(other.entryPath) })));
      const name = registeredHarnessDisplayNames([row, ...siblings]).get(id);
      return name ? { ...row, name, label: name } : row;
    });
  }

  remove(idValue: unknown) {
    const id = checkId(idValue);
    return this.writes.run(async () => {
      const identities = await readIdentityReferences(this.home, await readCatalog(this.home, ["identity"]));
      const harness = await this.read(id).catch(() => undefined);
      const legacyDigest = harness && await this.legacyDigest(harness);
      const removed = await removeResource(this.home, "harness", id);
      if (harness) await this.invalidateCapabilities(harness);
      await this.vault.forgetHarness(id, legacyDigest);
      if (removed) await this.clearQuota?.(id);
      await this.native.remove(id);
      if (!removed) throw notFound(`找不到 Harness「${id}」。`);
      return { removed: true, id, affectedIdentities: references(identities, id) };
    });
  }

  private async read(id: unknown) { return await readResource(this.home, "harness", checkId(id)) as Harness; }

  async nativeAssets(id: unknown) {
    await this.adaptersReady?.();
    return this.native.assets(await this.read(id));
  }

  syncNativeAssets(id: unknown) {
    return this.writes.run(async () => {
      await this.adaptersReady?.();
      return this.native.sync(await this.read(id));
    });
  }

  setNativeOptions(raw: Record<string, unknown>) {
    const { id, nativeExtensions, shareNativeAssets } = parseWithSchema(nativeOptionsSchema, raw, "harnesses.setNativeOptions");
    return this.writes.run(async () => {
      const harness = await this.read(id);
      const options = { nativeExtensions: nativeExtensions ?? harness.nativeExtensions, shareNativeAssets: shareNativeAssets ?? harness.shareNativeAssets };
      await writeResource(this.home, "harness", id, options);
      if (options.nativeExtensions !== harness.nativeExtensions || options.shareNativeAssets !== harness.shareNativeAssets) {
        this.changed({ kind: "harness", id });
      }
      if (options.nativeExtensions !== harness.nativeExtensions) await this.clearQuota?.(id, harness.targetId);
      await this.adaptersReady?.();
      return this.native.sync({ ...harness, ...options }, harness.shareNativeAssets === false && shareNativeAssets === true);
    });
  }

  nativeLinks() { return readHarnessNativeLinks(this.home); }
  unlinkNativeAsset(kind: unknown, id: unknown) { return this.writes.run(() => this.native.unlink(kind, id)); }

  async reconcileNativeAssets() {
    const { resources } = await readCatalog(this.home, ["harness"]);
    for (const harness of resources) {
      if (harness.kind === "harness" && harness.shareNativeAssets !== false) await this.syncNativeAssets(harness.id).catch(() => {});
    }
  }

  confirm(id: unknown, digest: unknown) {
    return this.writes.run(async () => {
      const harness = await this.read(id);
      const bound = await this.bind(harness);
      if (digest !== bound.digest) throw failedPrecondition("Harness configuration changed. Review it again.");
      return this.vault.confirmHarness(harness.id, bound.digest, bound.target);
    });
  }
}
