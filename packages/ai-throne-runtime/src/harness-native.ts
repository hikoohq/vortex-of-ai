import { createHash } from "node:crypto";
import { lstat, mkdir, readlink, realpath, stat, symlink, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { failedPrecondition, invalidArgument, notFound, type HarnessAdapter, type HarnessNativeAssets,
  type HarnessNativeAssetsResult, type HarnessNativeLinkView, type NativeMcpAsset, type NativeSkillAsset } from "@hikoo-core/ai-law-contracts";
import { checkId, directories, harnessNativeLinksPath, object, parseJson, readMcpHarnessSource, readSkill,
  type Binding, type Document, type Harness, type HarnessAssetSource } from "@hikoo-core/ai-scroll-spec";
import { isPathWithin, readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import type { SecretVault } from "./vault.js";

type Kind = HarnessNativeLinkView["kind"];
const slots = { skill: "skills", mcp: "mcps" } as const;
type Links = Record<(typeof slots)[Kind], Record<string, HarnessAssetSource>>;
type Ledger = { specVersion: "1"; links: Links; excluded: Record<string, string[]>;
  scans: Record<string, { plugins: number; syncedAt: string }> };
type Changed = (event: { kind: string; id?: string }) => void;
const sensitiveKey = /(TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL|COOKIE|PRIVATE)/i;
const sensitiveValue = /^(?:Bearer\s+|sk-|ghp_|gho_|xox[baprs]-)/i;
const sensitiveQuery = /(token|key|secret|password|pass|auth|apikey|api_key|sig|signature|credential)/i;
const sensitiveFlag = /^--[^=]*(?:key|token|secret|password|pass|auth|credential)/i;
const mcpSourceKey = "x-hikoo-harness-source";
const absent = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
const nativeMcp = (name: string) => !/^hikoo-/i.test(name);
const mcpWarning = (name: string) => `MCP「${name}」含不支持的配置或无法安全关联，已跳过。`;

async function readMcpDocument(path: string) {
  return readJsonFile<Document>(path).catch(error => {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  });
}

function managedId(harnessId: string, kind: Kind, name: string, sourcePath: string) {
  const slug = (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || kind);
  const prefix = `native-${harnessId}-${slug}`.slice(0, 57).replace(/-$/g, "");
  const hash = createHash("sha256").update(JSON.stringify([harnessId, kind, name, sourcePath])).digest("hex").slice(0, 6);
  return checkId(`${prefix}-${hash}`);
}

function validateNativeMcp(config: NativeMcpAsset["config"]): { type: "stdio" } | { type: "http" | "sse"; url: string } {
  const transport = config.type ?? config.transport ?? (config.url !== undefined ? "http" : "stdio");
  const type = transport === "streamable-http" || transport === "streamableHttp" ? "http" : transport;
  if (type === "stdio") {
    const args = config.args === undefined ? [] : config.args;
    if (!Array.isArray(args) || !args.every(arg => typeof arg === "string"))
      throw invalidArgument("Expected MCP arguments to be strings.");
    if (args.some((argument, index) => {
      const arg = argument.trim(), equals = arg.indexOf("=");
      if (sensitiveValue.test(arg)) return true;
      if (!sensitiveFlag.test(arg)) return false;
      if (equals !== -1) return arg.slice(equals + 1).trim().length > 0;
      const next = args[index + 1]?.trim();
      return Boolean(next && !next.startsWith("-"));
    })) throw invalidArgument("MCP arguments contain credentials.");
    return { type };
  }
  if (type !== "http" && type !== "sse") throw invalidArgument("Unsupported MCP transport.");
  const bearer = config.bearer_token_env_var, envHeaders = config.env_http_headers;
  if ((bearer != null && (typeof bearer !== "string" || bearer.trim())) ||
      (envHeaders != null && Object.keys(object(envHeaders, "MCP environment headers")).length))
    throw invalidArgument("MCP uses environment-based HTTP authentication.");
  if (typeof config.url !== "string") throw invalidArgument("MCP URL is required.");
  const url = new URL(config.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      [...url.searchParams.keys()].some(key => sensitiveQuery.test(key)))
    throw invalidArgument("Expected an HTTP(S) URL without credentials.");
  return { type, url: url.href };
}

function mappedMcp(id: string, asset: NativeMcpAsset, source: HarnessAssetSource) {
  const config = asset.config, connection = validateNativeMcp(config);
  const secrets = new Map<string, string>();
  function bindings(value: unknown): Record<string, Binding> {
    if (value === undefined) return {};
    return Object.fromEntries(Object.entries(object(value, "MCP bindings")).map(([key, value]) => {
      if (typeof value !== "string") throw invalidArgument("MCP binding must be a string.");
      if (!value || !(sensitiveKey.test(key) || sensitiveValue.test(value.trim()))) return [key, value];
      secrets.set(key, value);
      return [key, { $secret: `mcp/${id}/${key}` }];
    }));
  }
  const doc: Document = { specVersion: "1", id, name: asset.name, ...connection, [mcpSourceKey]: source };
  if (connection.type === "stdio") Object.assign(doc, { command: config.command,
    ...(config.args !== undefined && { args: config.args }), ...(config.cwd !== undefined && { cwd: config.cwd }), env: bindings(config.env) });
  else Object.assign(doc, { headers: bindings(config.headers) });
  parseJson("mcp", id, doc);
  return { doc, secrets };
}

export class HarnessNative {
  constructor(private readonly home: string, private readonly vault: SecretVault,
    private readonly adapterFor: (target: string) => HarnessAdapter | undefined, private readonly changed: Changed) {}

  async ledger(): Promise<Ledger> {
    const previous = await readJsonFile<Ledger>(harnessNativeLinksPath(this.home));
    return { specVersion: "1", links: { skills: previous?.links?.skills ?? {}, mcps: previous?.links?.mcps ?? {} },
      excluded: previous?.excluded ?? {}, scans: previous?.scans ?? {} };
  }

  summary(ledger: Ledger, id: string): HarnessNativeAssetsResult["nativeSummary"] {
    const scan = Object.hasOwn(ledger.scans, id) ? ledger.scans[id] : undefined;
    const count = (kind: Kind) => Object.values(ledger.links[slots[kind]]).filter(source => source.harnessId === id).length;
    const skills = count("skill"), mcps = count("mcp");
    if (scan || skills || mcps) return { skills, mcps, plugins: scan?.plugins ?? 0, syncedAt: scan?.syncedAt };
  }

  private async discover(harness: Harness) {
    const adapter = this.adapterFor(harness.targetId);
    try {
      const assets = await adapter?.discoverNativeAssets?.({ harnessId: harness.id, entryPath: harness.entryPath });
      if (!assets) return { adapter, assets, warnings: [] };
      const root = await realpath(this.home), warnings = assets.warnings?.slice() ?? [];
      const skills: NativeSkillAsset[] = [];
      for (const asset of assets.skills) {
        try {
          if (!isAbsolute(asset.sourcePath)) continue;
          const rawDir = await realpath(asset.sourcePath).catch(absent);
          if (!rawDir || isPathWithin(root, rawDir)) continue;
          const mdReal = await realpath(join(rawDir, "SKILL.md")).catch(absent);
          if (!mdReal || !(await stat(mdReal).catch(absent))?.isFile()) continue;
          const candidates = [rawDir];
          if (!isPathWithin(rawDir, mdReal) && basename(mdReal) === "SKILL.md") {
            const realDir = dirname(mdReal);
            if (!isPathWithin(root, realDir)) candidates.push(realDir);
          }
          let resolvedPath: string | undefined;
          for (const candidate of candidates) {
            try {
              await readSkill(candidate, managedId(harness.id, "skill", asset.name, candidate));
              resolvedPath = candidate;
              break;
            } catch { /* fall back to canonical target directory if SKILL.md was symlinked */ }
          }
          if (resolvedPath) skills.push({ ...asset, sourcePath: resolvedPath });
          else warnings.push(`Skill「${asset.name}」包含外部符号链接或无效结构，已跳过。`);
        } catch { warnings.push(`Skill「${asset.name}」无法读取，已跳过。`); }
      }
      return { adapter, assets: { ...assets, skills, mcps: assets.mcps.filter(asset => nativeMcp(asset.name)) }, warnings };
    } catch {
      return { adapter, assets: undefined, warnings: ["暂时无法读取此 Harness 的原生资产。"] };
    }
  }

  private view(harness: Harness, ledger: Ledger, adapter?: HarnessAdapter, assets?: HarnessNativeAssets,
    warnings = assets?.warnings?.slice() ?? []): HarnessNativeAssetsResult {
    const prepare = (kind: Kind, asset: { name: string; sourcePath: string; origin?: HarnessAssetSource["origin"] }) => {
      const id = managedId(harness.id, kind, asset.name, asset.sourcePath);
      return { kind, id, name: asset.name, ...this.source(harness, asset), linked: Object.hasOwn(ledger.links[slots[kind]], id) };
    };
    const mcps = (assets?.mcps ?? []).map(asset => {
      const link = prepare("mcp", asset);
      try { validateNativeMcp(asset.config); }
      catch { warnings.push(mcpWarning(asset.name)); link.linked = false; }
      return link;
    });
    return {
      id: harness.id, targetId: harness.targetId, supported: Boolean(adapter?.discoverNativeAssets),
      nativeExtensions: harness.nativeExtensions !== false, shareNativeAssets: harness.shareNativeAssets !== false,
      isolatedProfile: adapter?.capabilities.isolatedProfile === true,
      skills: (assets?.skills ?? []).map(asset => prepare("skill", asset)),
      mcps, plugins: assets?.plugins ?? [], warnings: [...new Set(warnings)], nativeSummary: this.summary(ledger, harness.id),
    };
  }

  private source(harness: Harness, asset: { sourcePath: string; origin?: HarnessAssetSource["origin"] }): HarnessAssetSource {
    return { harnessId: harness.id, targetId: harness.targetId, displayName: harness.label ?? harness.name,
      sourcePath: asset.sourcePath, ...(asset.origin && { origin: asset.origin }) };
  }

  async assets(harness: Harness) {
    const [{ adapter, assets, warnings }, ledger] = await Promise.all([this.discover(harness), this.ledger()]);
    return this.view(harness, ledger, adapter, assets, warnings);
  }

  private async directory(name: string, create = false) {
    const path = join(this.home, name);
    if (create) await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path).catch(absent);
    if (info && !info.isDirectory()) throw failedPrecondition("Expected a local Harness resource directory.");
    return info ? path : undefined;
  }

  private async save(ledger: Ledger, id: string) {
    await this.directory("local", true);
    await writeJsonAtomic(harnessNativeLinksPath(this.home), ledger);
    this.changed({ kind: "skill" });
    this.changed({ kind: "mcp" });
    this.changed({ kind: "harness", id });
  }

  private async detach(ledger: Ledger, kind: Kind, id: string) {
    const records = ledger.links[slots[kind]], source = records[id];
    const directory = await this.directory(directories[kind]);
    const path = directory && join(directory, kind === "skill" ? id : id + ".json");
    const info = path ? await lstat(path).catch(absent) : undefined;
    if (kind === "skill") {
      if (path && info?.isSymbolicLink()) {
        const link = await readlink(path).catch(absent);
        if (link && resolve(dirname(path), link) === source.sourcePath) await unlink(path).catch(absent);
      }
    } else {
      const marker = path && info?.isFile() ? readMcpHarnessSource(await readMcpDocument(path)) : null;
      if (path && marker?.harnessId === source.harnessId) await unlink(path).catch(absent);
      if (!info || marker?.harnessId === source.harnessId) await this.vault.forgetMcp(id);
    }
    delete records[id];
  }

  private async prune(ledger: Ledger, harnessId: string, keep: Set<string>) {
    let pruned = false;
    for (const kind of ["skill", "mcp"] as const)
      for (const [id, source] of Object.entries(ledger.links[slots[kind]])) {
        if (source.harnessId !== harnessId || keep.has(id)) continue;
        await this.detach(ledger, kind, checkId(id));
        pruned = true;
      }
    return pruned;
  }

  async remove(harnessId: string) {
    const ledger = await this.ledger();
    if (!this.summary(ledger, harnessId) && !Object.hasOwn(ledger.excluded, harnessId)) return;
    await this.prune(ledger, harnessId, new Set());
    delete ledger.excluded[harnessId];
    delete ledger.scans[harnessId];
    await this.save(ledger, harnessId);
  }

  async unlink(kind: unknown, value: unknown) {
    if (kind !== "skill" && kind !== "mcp") throw invalidArgument("Expected a native Skill or MCP.");
    const id = checkId(value), ledger = await this.ledger(), source = ledger.links[slots[kind]][id];
    if (!source || !Object.hasOwn(ledger.links[slots[kind]], id)) throw notFound("Native Harness link not found.");
    await this.detach(ledger, kind, id);
    const excluded = new Set(Object.hasOwn(ledger.excluded, source.harnessId) ? ledger.excluded[source.harnessId] : []);
    excluded.add(id);
    ledger.excluded[source.harnessId] = [...excluded];
    await this.save(ledger, source.harnessId);
    return { id, removed: true };
  }

  async sync(harness: Harness, resetExcluded = false): Promise<HarnessNativeAssetsResult> {
    const id = harness.id, ledger = await this.ledger();
    let updated = resetExcluded && Object.hasOwn(ledger.excluded, id);
    if (updated) delete ledger.excluded[id];
    if (harness.shareNativeAssets === false) {
      const pruned = await this.prune(ledger, id, new Set());
      if (pruned || updated) await this.save(ledger, id);
      const { adapter, assets, warnings } = await this.discover(harness);
      return this.view(harness, ledger, adapter, assets, warnings);
    }
    const { adapter, assets, warnings } = await this.discover(harness);
    if (!assets) {
      if (updated) await this.save(ledger, id);
      return this.view(harness, ledger, adapter, assets, warnings);
    }
    const keep = new Set<string>(), excluded = new Set(Object.hasOwn(ledger.excluded, id) ? ledger.excluded[id] : []);
    if (assets.unreadableMcpSources?.length) {
      const unreadable = new Set(assets.unreadableMcpSources.map(path => resolve(path)));
      for (const [key, source] of Object.entries(ledger.links.mcps)) {
        if (source.harnessId === id && unreadable.has(resolve(source.sourcePath))) keep.add(key);
      }
    }
    await this.directory("local", true);
    for (const asset of assets.skills) {
      const key = managedId(id, "skill", asset.name, asset.sourcePath);
      if (excluded.has(key) || keep.has(key)) continue;
      try {
        const real = asset.sourcePath, previous = ledger.links.skills[key];
        const directory = (await this.directory(directories.skill, true))!;
        const path = join(directory, key), info = await lstat(path).catch(absent);
        if (info) {
          if (!info.isSymbolicLink() || (previous && previous.harnessId !== id) ||
              resolve(dirname(path), await readlink(path)) !== real) throw invalidArgument("Skill path is already in use.");
        } else {
          await symlink(real, path, "dir");
          updated = true;
        }
        const source = this.source(harness, asset);
        if (!isDeepStrictEqual(previous, source)) {
          ledger.links.skills[key] = source;
          updated = true;
        }
        keep.add(key);
      } catch { warnings.push(`Skill「${asset.name}」无法建立关联，已跳过。`); }
    }
    for (const asset of assets.mcps) {
      const key = managedId(id, "mcp", asset.name, asset.sourcePath);
      if (excluded.has(key) || keep.has(key)) continue;
      try {
        const source = this.source(harness, { sourcePath: asset.sourcePath });
        const { doc, secrets } = mappedMcp(key, asset, source);
        const directory = (await this.directory(directories.mcp, true))!;
        const path = join(directory, key + ".json"), info = await lstat(path).catch(absent);
        const current = info?.isFile() ? await readMcpDocument(path) : undefined;
        if (info && readMcpHarnessSource(current)?.harnessId !== id)
          throw invalidArgument("MCP path is already in use.");
        for (const [name, value] of secrets) {
          if (!this.vault.mcpSecretsStatus(key, [name])[0].configured || this.vault.mcpSecretRead(key, name).value !== value) {
            await this.vault.mcpSecretSet(key, name, value);
            updated = true;
          }
        }
        if (!isDeepStrictEqual(current, doc)) {
          await writeJsonAtomic(path, doc);
          updated = true;
        }
        if (!isDeepStrictEqual(ledger.links.mcps[key], source)) {
          ledger.links.mcps[key] = source;
          updated = true;
        }
        keep.add(key);
      } catch { warnings.push(mcpWarning(asset.name)); }
    }
    const pruned = await this.prune(ledger, id, keep);
    const plugins = assets.plugins.length;
    if (pruned || updated || ledger.scans[id]?.plugins !== plugins) {
      ledger.scans[id] = { plugins, syncedAt: new Date().toISOString() };
      await this.save(ledger, id);
    }
    return this.view(harness, ledger, adapter, assets, warnings);
  }
}
