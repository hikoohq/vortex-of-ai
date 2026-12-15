import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  busy,
  failedPrecondition,
  invalidArgument,
  type EffectiveHistorianConfig,
  type GlobalHistorianConfig,
  type HistorianConfigField,
  type WorkspaceHistorianConfig,
} from "@hikoo-core/ai-law-contracts";
import { globalHistorianFile } from "./files.js";
import { checkId, object, versioned } from "./model.js";
import { assertWritableSpecVersion, shortLine, validateAvatarUri, type Document } from "./primitives.js";

const HISTORIAN_FIELDS: readonly HistorianConfigField[] = Object.freeze([
  "enabled",
  "identityId",
  "harnessId",
  "overrideName",
  "overrideAvatar",
  "promptOnClose",
  "autoIntervalMinutes",
  "repoDocsRelPath",
  "defaultInstruction",
]);

export const DEFAULT_GLOBAL_HISTORIAN_CONFIG: Readonly<GlobalHistorianConfig> = Object.freeze({
  specVersion: "1",
  enabled: false,
  promptOnClose: true,
  autoIntervalMinutes: 0,
});

function validateRepoDocsRelPath(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalidArgument(field + " must be a string");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed) || /^[a-z]:/i.test(trimmed) || trimmed.includes("..") || /[\\\x00-\x1f\x7f-\x9f]/.test(trimmed))
    throw invalidArgument(field + " must stay inside its repository");
  return trimmed;
}

function validateDefaultInstruction(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalidArgument(field + " must be a string");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > 400 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(trimmed))
    throw invalidArgument(field + " must be at most 400 characters without control characters");
  return trimmed;
}

export function validateGlobalHistorianConfig(value: unknown): GlobalHistorianConfig {
  const doc = versioned(value);
  const enabled = doc.enabled ?? false;
  if (typeof enabled !== "boolean") throw invalidArgument("enabled must be a boolean");
  const promptOnClose = doc.promptOnClose ?? true;
  if (typeof promptOnClose !== "boolean") throw invalidArgument("promptOnClose must be a boolean");
  const autoIntervalMinutes = doc.autoIntervalMinutes ?? 0;
  if (typeof autoIntervalMinutes !== "number" || !Number.isSafeInteger(autoIntervalMinutes) ||
      autoIntervalMinutes < 0 || autoIntervalMinutes > 10080) {
    throw invalidArgument("autoIntervalMinutes must be an integer between 0 and 10080");
  }
  const identityId = doc.identityId === "" || doc.identityId === undefined ? undefined : checkId(doc.identityId);
  const harnessId = doc.harnessId === "" || doc.harnessId === undefined ? undefined : checkId(doc.harnessId);
  if (identityId !== undefined && harnessId !== undefined)
    throw invalidArgument("identityId and harnessId are mutually exclusive");
  const overrideName =
    doc.overrideName === "" || doc.overrideName === undefined
      ? undefined
      : shortLine(doc.overrideName, "overrideName", 80);
  const overrideAvatar =
    doc.overrideAvatar === "" || doc.overrideAvatar === undefined
      ? undefined
      : validateAvatarUri(doc.overrideAvatar, "overrideAvatar");
  const repoDocsRelPath = validateRepoDocsRelPath(doc.repoDocsRelPath, "repoDocsRelPath");
  const defaultInstruction = validateDefaultInstruction(doc.defaultInstruction, "defaultInstruction");

  return {
    specVersion: "1",
    enabled,
    ...(identityId !== undefined ? { identityId } : {}),
    ...(harnessId !== undefined ? { harnessId } : {}),
    ...(overrideName !== undefined ? { overrideName } : {}),
    ...(overrideAvatar !== undefined ? { overrideAvatar } : {}),
    promptOnClose,
    autoIntervalMinutes,
    ...(repoDocsRelPath !== undefined ? { repoDocsRelPath } : {}),
    ...(defaultInstruction !== undefined ? { defaultInstruction } : {}),
  };
}

export interface GlobalHistorianDiagnostic {
  file: string;
  reason: "invalid_json" | "invalid_config";
  message: string;
}

const historianQueue = new Map<string, Promise<unknown>>();
const LOCK_RETRY_MS = 15;
const LOCK_TIMEOUT_MS = 2500;
const LOCK_STALE_MS = 5000;

async function withHistorianLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const prev = historianQueue.get(file) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(async () => {
    const dir = dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw failedPrecondition("Expected a Hikoo home directory");
    const lockFile = `${file}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        const handle = await open(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const st = await lstat(lockFile).catch(() => undefined);
        if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await rm(lockFile, { force: true }).catch(() => {});
          continue;
        }
        if (Date.now() >= deadline) throw busy("Global historian config is locked by another operation");
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    try {
      return await task();
    } finally {
      await rm(lockFile, { force: true }).catch(() => {});
    }
  });
  historianQueue.set(file, next);
  try {
    return await next;
  } finally {
    if (historianQueue.get(file) === next) historianQueue.delete(file);
  }
}

async function readHistorianText(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw failedPrecondition("Expected a regular global historian config file");
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function readGlobalHistorianConfigWithDiagnostic(
  home?: string,
): Promise<{ config: GlobalHistorianConfig; diagnostic?: GlobalHistorianDiagnostic }> {
  const file = globalHistorianFile(home);
  const text = await readHistorianText(file);
  if (text === undefined) return { config: { ...DEFAULT_GLOBAL_HISTORIAN_CONFIG } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      config: { ...DEFAULT_GLOBAL_HISTORIAN_CONFIG },
      diagnostic: {
        file,
        reason: "invalid_json",
        message: error instanceof Error ? error.message : "Invalid JSON in historian.json",
      },
    };
  }
  try {
    return { config: validateGlobalHistorianConfig(parsed) };
  } catch (error) {
    return {
      config: { ...DEFAULT_GLOBAL_HISTORIAN_CONFIG },
      diagnostic: {
        file,
        reason: "invalid_config",
        message: error instanceof Error ? error.message : "Invalid fields in historian.json",
      },
    };
  }
}

export async function readGlobalHistorianConfig(
  home?: string,
  onDiagnostic?: (diagnostic: GlobalHistorianDiagnostic) => void,
): Promise<GlobalHistorianConfig> {
  const { config, diagnostic } = await readGlobalHistorianConfigWithDiagnostic(home);
  if (diagnostic) {
    if (onDiagnostic) onDiagnostic(diagnostic);
    else console.warn(`[hikoo] historian.json fallback (${diagnostic.reason}): ${diagnostic.file}: ${diagnostic.message}`);
  }
  return config;
}

async function writeGlobalHistorianConfigUnlocked(
  file: string,
  normalized: GlobalHistorianConfig,
): Promise<GlobalHistorianConfig> {
  const dir = dirname(file);
  const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && !existing.isFile()) throw failedPrecondition("Expected a regular global historian config file");
  const text = existing && await readHistorianText(file);
  let extensions: Document = {};
  if (text !== undefined) {
    try {
      const raw: unknown = JSON.parse(text);
      assertWritableSpecVersion(raw, file);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const known = new Set<string>(["specVersion", ...HISTORIAN_FIELDS]);
        extensions = Object.fromEntries(Object.entries(raw).filter(([key]) => !known.has(key)));
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const temp = join(dir, ".historian-" + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify({ ...extensions, ...normalized }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return normalized;
}

export async function writeGlobalHistorianConfig(
  home: string | undefined,
  value: GlobalHistorianConfig,
): Promise<GlobalHistorianConfig> {
  const normalized = validateGlobalHistorianConfig(value);
  const file = globalHistorianFile(home);
  return withHistorianLock(file, () => writeGlobalHistorianConfigUnlocked(file, normalized));
}

export async function patchGlobalHistorianConfig(
  home: string | undefined,
  patch: Partial<Omit<GlobalHistorianConfig, "specVersion">>,
): Promise<GlobalHistorianConfig> {
  const input = object(patch, "patch") as Partial<Omit<GlobalHistorianConfig, "specVersion">>;
  const hasIdentity = typeof input.identityId === "string" && Boolean(input.identityId.trim());
  const hasHarness = typeof input.harnessId === "string" && Boolean(input.harnessId.trim());
  if (hasIdentity && hasHarness) throw invalidArgument("identityId and harnessId are mutually exclusive");
  const file = globalHistorianFile(home);
  return withHistorianLock(file, async () => {
    const current = await readGlobalHistorianConfig(home);
    const next: Record<string, unknown> = { ...current };
    for (const field of HISTORIAN_FIELDS) {
      if (!(field in input)) continue;
      const val = input[field];
      if (val === undefined || (typeof val === "string" && !val.trim())) {
        delete next[field];
        continue;
      }
      next[field] = val;
      if (field === "identityId") delete next.harnessId;
      if (field === "harnessId") delete next.identityId;
    }
    const normalized = validateGlobalHistorianConfig(next as unknown as GlobalHistorianConfig);
    return writeGlobalHistorianConfigUnlocked(file, normalized);
  });
}

export function resolveEffectiveHistorianConfig(
  globalConfig: GlobalHistorianConfig,
  wsOverride?: WorkspaceHistorianConfig,
): EffectiveHistorianConfig {
  const base = validateGlobalHistorianConfig(globalConfig);
  const { specVersion: _spec, ...baseConfig } = base;
  const overrideObj = wsOverride ? (object(wsOverride, "wsOverride") as WorkspaceHistorianConfig) : undefined;
  const definedKeys = overrideObj
    ? HISTORIAN_FIELDS.filter((field) => overrideObj[field] !== undefined)
    : [];

  if (!overrideObj || definedKeys.length === 0) {
    return {
      mode: "inherit",
      config: { ...baseConfig },
      inheritedFields: [...HISTORIAN_FIELDS],
    };
  }

  if (overrideObj.identityId !== undefined && overrideObj.harnessId !== undefined)
    throw invalidArgument("historian.identityId and historian.harnessId are mutually exclusive");

  const merged: Omit<GlobalHistorianConfig, "specVersion"> = { ...baseConfig };
  const inherited = new Set<HistorianConfigField>(HISTORIAN_FIELDS);

  for (const field of definedKeys) {
    inherited.delete(field);
    if (field === "identityId") {
      const id = overrideObj.identityId === "" ? undefined : checkId(overrideObj.identityId);
      if (id) merged.identityId = id;
      else delete merged.identityId;
      delete merged.harnessId;
      inherited.delete("harnessId");
    } else if (field === "harnessId") {
      const id = overrideObj.harnessId === "" ? undefined : checkId(overrideObj.harnessId);
      if (id) merged.harnessId = id;
      else delete merged.harnessId;
      delete merged.identityId;
      inherited.delete("identityId");
    } else if (field === "repoDocsRelPath") {
      const rel = validateRepoDocsRelPath(overrideObj.repoDocsRelPath, "historian.repoDocsRelPath");
      if (rel !== undefined) merged.repoDocsRelPath = rel;
      else delete merged.repoDocsRelPath;
    } else if (field === "defaultInstruction") {
      const inst = validateDefaultInstruction(overrideObj.defaultInstruction, "historian.defaultInstruction");
      if (inst !== undefined) merged.defaultInstruction = inst;
      else delete merged.defaultInstruction;
    } else if (field === "overrideName") {
      const name = overrideObj.overrideName === "" ? undefined : shortLine(overrideObj.overrideName, "historian.overrideName", 80);
      if (name !== undefined) merged.overrideName = name;
      else delete merged.overrideName;
    } else if (field === "overrideAvatar") {
      const avatar = overrideObj.overrideAvatar === "" ? undefined : validateAvatarUri(overrideObj.overrideAvatar, "historian.overrideAvatar");
      if (avatar !== undefined) merged.overrideAvatar = avatar;
      else delete merged.overrideAvatar;
    } else if (field === "enabled") {
      if (typeof overrideObj.enabled !== "boolean") throw invalidArgument("historian.enabled must be a boolean");
      merged.enabled = overrideObj.enabled;
    } else if (field === "promptOnClose") {
      if (typeof overrideObj.promptOnClose !== "boolean") throw invalidArgument("historian.promptOnClose must be a boolean");
      merged.promptOnClose = overrideObj.promptOnClose;
    } else if (field === "autoIntervalMinutes") {
      const mins = overrideObj.autoIntervalMinutes;
      if (typeof mins !== "number" || !Number.isSafeInteger(mins) || mins < 0 || mins > 10080)
        throw invalidArgument("historian.autoIntervalMinutes must be an integer between 0 and 10080");
      merged.autoIntervalMinutes = mins;
    }
  }

  return {
    mode: overrideObj.enabled === false ? "disabled" : "override",
    config: merged,
    inheritedFields: HISTORIAN_FIELDS.filter((field) => inherited.has(field)),
  };
}
