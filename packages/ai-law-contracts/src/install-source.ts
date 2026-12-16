import type { HarnessInstallation } from "./harness.js";

export type HarnessInstallOriginKind = "app-bundle" | "cli";

export interface HarnessInstallSourceInfo {
  originKind: HarnessInstallOriginKind;
  sourceLabel?: string;
  appBundleName?: string;
}

export interface HarnessInstallNamingSpec {
  appBaseName: string;
  cliName: string;
}

const managers: ReadonlyArray<readonly [string, RegExp]> = [
  ["Homebrew", /^(?:\/opt\/homebrew\/|\/usr\/local\/Cellar\/|\/home\/linuxbrew\/)/i],
  ["nvm", /\/\.nvm\/versions\/node\/|\/(?:nvm|nvm-windows)\/v\d/i],
  ["fnm", /\/(?:\.fnm|fnm_multishells)(?:\/|$)/i],
  ["Volta", /\/\.?volta(?:\/|$)/i],
  ["pnpm", /\/(?:pnpm|\.pnpm|\.pnpm-global)(?:\/|$)/i],
  ["Bun", /\/\.bun(?:\/|$)/i],
  ["Yarn", /\/\.?yarn(?:\/|$)/i],
  ["Cargo", /\/\.cargo\/bin\//i],
  ["uv", /\/\.?uv(?:\/|$)/i],
  ["pipx", /\/\.?pipx(?:\/|$)/i],
  ["mise", /\/\.?mise(?:\/|$)/i],
  ["asdf", /\/\.asdf(?:\/|$)/i],
  ["Nix", /^\/nix\/store\//i],
  ["Scoop", /\/scoop(?:\/|$)/i],
  ["Chocolatey", /\/chocolatey(?:\/|$)/i],
  ["npm", /\/(?:\.?npm(?:-global)?|node_modules)(?:\/|$)/i],
];

function slashPath(path: string): string {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replace(/\\/g, "/") : path;
}

export function harnessAppBundlePath(entryPath: string): string | undefined {
  return /^(.*?\.app)(?:\/|$)/i.exec(slashPath(entryPath))?.[1];
}

function parentPath(path: string): string {
  return slashPath(path).replace(/\/+$/, "").replace(/[^/]+$/, "").replace(/\/+$/, "");
}

function compactDirectory(path: string): string {
  const dir = parentPath(path).replace(/^(?:\/(?:Users|home)\/[^/]+|[a-z]:\/Users\/[^/]+)(?=\/|$)/i, "~");
  const parts = dir.split("/").filter(Boolean);
  return dir.startsWith("~") || parts.length <= 2 ? dir || "/" : parts.slice(-2).join("/");
}

function knownSource(path: string): HarnessInstallSourceInfo | undefined {
  const app = /\/Library\/Application Support\/Claude\/claude-code(?:\/|$)/i.test(path)
    ? "Claude.app" : harnessAppBundlePath(path)?.split("/").at(-1);
  if (app) return { originKind: "app-bundle", appBundleName: app, sourceLabel: app };
  const volume = /^\/Volumes\/([^/]+)(?:\/|$)/.exec(path)?.[1];
  const sourceLabel = volume ? `/Volumes/${volume}` : managers.find(([, pattern]) => pattern.test(path))?.[0];
  if (sourceLabel) return { originKind: "cli", sourceLabel };
}

export function classifyHarnessInstallSource(entryPath: string, resolvedPath?: string): HarnessInstallSourceInfo {
  const path = slashPath(entryPath);
  const source = knownSource(path);
  if (source) return source;
  const dir = parentPath(path);
  if (/^\/usr\/(?:local\/)?bin$|\/(?:\.local\/bin|\.kimi-code\/bin|\.claude\/local)$/i.test(dir)) {
    return resolvedPath && slashPath(resolvedPath) !== path ? classifyHarnessInstallSource(resolvedPath) : { originKind: "cli" };
  }
  return { originKind: "cli", sourceLabel: compactDirectory(path) };
}

const LABEL_LIMIT = 60;
const singleLine = (value: string) => value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const left = Math.ceil((limit - 1) / 2);
  const right = limit - 1 - left;
  return text.slice(0, left).replace(/[\uD800-\uDBFF]$/, "") + "…" +
    (right ? text.slice(-right).replace(/^[\uDC00-\uDFFF]/, "") : "");
}

export function sanitizeHarnessInstallLabel(name: string): string {
  return shorten(singleLine(name), LABEL_LIMIT);
}

export function stripLegacyHarnessDisplaySuffix(name: string): string {
  return name.trim().replace(/\s+\((?:desktop\s*\/\s*cli|cli\s*\/\s*desktop)\)$/i, "");
}

function withSource(name: string, source: string): string {
  const text = singleLine(source);
  if (!text) return sanitizeHarnessInstallLabel(name);
  const prefix = shorten(singleLine(name), LABEL_LIMIT - 3 - Math.min(16, text.length));
  const label = shorten(text, LABEL_LIMIT - prefix.length - 3);
  return `${prefix} (${label})`;
}

export function formatHarnessInstallName(spec: HarnessInstallNamingSpec, source: HarnessInstallSourceInfo): string {
  const name = source.originKind === "app-bundle" ? spec.appBaseName : spec.cliName;
  return source.sourceLabel ? withSource(name, source.sourceLabel) : sanitizeHarnessInstallLabel(name);
}

type NamedInstallation = Pick<HarnessInstallation, "targetId" | "displayName" | "entryPath" | "version">;

/** Give each installation of an engine a distinct, saveable label. */
export function disambiguateHarnessInstallations<T extends NamedInstallation>(
  installations: readonly T[], keepName: (item: T) => boolean = () => false,
): T[] {
  const items = installations.map(item => ({
    ...item, displayName: keepName(item) ? item.displayName : sanitizeHarnessInstallLabel(item.displayName) || sanitizeHarnessInstallLabel(item.targetId),
  }));
  const targets = new Map<string, Map<string, typeof items>>();
  for (const item of items) {
    const names = targets.get(item.targetId) ?? new Map<string, typeof items>();
    targets.set(item.targetId, names);
    const key = item.displayName.toLowerCase();
    const group = names.get(key) ?? [];
    group.push(item);
    names.set(key, group);
  }
  for (const names of targets.values()) {
    const reserved = new Set(names.keys());
    for (const group of names.values()) {
      if (group.length === 1) continue;
      const dirs = group.map(item => parentPath(item.entryPath));
      for (const [index, item] of group.entries()) {
        if (keepName(item)) continue;
        const name = item.displayName;
        const parts = dirs[index].split("/").filter(Boolean);
        let source = item.version || compactDirectory(item.entryPath);
        for (let length = 1; length <= parts.length; length++) {
          const suffix = parts.slice(-length).join("/");
          if (dirs.every((dir, peer) => peer === index || (dir !== suffix && !dir.endsWith("/" + suffix)))) {
            source = suffix;
            break;
          }
        }
        const qualified = withSource(name, source);
        let label = qualified;
        for (let ordinal = 2; reserved.has(label.toLowerCase()); ordinal++) {
          const suffix = ` ${ordinal}`;
          label = shorten(qualified, LABEL_LIMIT - suffix.length) + suffix;
        }
        item.displayName = label;
        reserved.add(label.toLowerCase());
      }
    }
  }
  return items;
}

// These are the names produced by discovery and setup for the adapters that shipped the dual-mode label.
const registeredInstallNames = new Map<string, HarnessInstallNamingSpec>([
  ["codex-cli", { appBaseName: "Codex", cliName: "Codex CLI" }],
  ["claude-code-cli", { appBaseName: "Claude", cliName: "Claude Code CLI" }],
  ["kimi-cli", { appBaseName: "Kimi", cliName: "Kimi CLI" }],
  ["zcode-cli", { appBaseName: "ZCode", cliName: "ZCode CLI" }],
]);

interface RegisteredHarnessInstall {
  id: string;
  name: string;
  label?: string;
  targetId: string;
  entryPath: string;
  resolvedEntry?: string;
}

export function registeredHarnessDisplayNames(installations: readonly RegisteredHarnessInstall[]): Map<string, string> {
  const labelKey = (targetId: string, name: string) => `${targetId}\0${name.toLowerCase()}`;
  const counts = new Map<string, number>();
  for (const { targetId, name, label } of installations) {
    const key = labelKey(targetId, label ?? name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const repeatedAutomaticNames = new Set<string>();
  const rows = installations.map(item => {
    const displayName = item.label ?? item.name;
    const row = { ...item, displayName, version: null };
    const spec = registeredInstallNames.get(item.targetId);
    if (!spec) return { ...row, sourcedName: undefined, legacy: false };

    const { entryPath, resolvedEntry } = item;
    const source = classifyHarnessInstallSource(entryPath, resolvedEntry);
    const sourcedName = formatHarnessInstallName(spec, { ...source, sourceLabel: source.sourceLabel ?? compactDirectory(entryPath) });
    const plainName = stripLegacyHarnessDisplaySuffix(displayName);
    const engineNames = [spec.appBaseName, spec.cliName, spec.cliName.replace(/ CLI$/, "")].map(name => name.toLowerCase());
    const legacy = plainName !== displayName.trim() && engineNames.includes(plainName.toLowerCase());
    const key = labelKey(item.targetId, displayName);
    if ((counts.get(key) ?? 0) > 1 && [...engineNames, sourcedName.toLowerCase()].includes(displayName.toLowerCase()))
      repeatedAutomaticNames.add(key);
    return { ...row, sourcedName, legacy };
  });
  const candidates = rows.map(row => {
    const automatic = row.legacy === true || repeatedAutomaticNames.has(labelKey(row.targetId, row.displayName));
    return { ...row, automatic, displayName: automatic ? row.sourcedName ?? row.displayName : row.displayName };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const named = disambiguateHarnessInstallations(candidates, item => !item.automatic);
  return new Map(named.filter(item => item.automatic).map(item => [item.id, item.displayName]));
}

export function nameDiscoveredHarnessInstallations<T extends HarnessInstallation>(
  installations: readonly T[], spec: HarnessInstallNamingSpec,
): T[] {
  const available = installations.filter(item => item.available);
  return disambiguateHarnessInstallations(installations.map(item => {
    const isCli = classifyHarnessInstallSource(item.entryPath).originKind === "cli";
    if (!isCli) return item;
    const displayName = item.available && available.length === 1 ? spec.cliName : installations.length > 1 && item.displayName === spec.cliName
      ? withSource(spec.cliName, compactDirectory(item.entryPath)) : item.displayName;
    return { ...item, displayName };
  }));
}
