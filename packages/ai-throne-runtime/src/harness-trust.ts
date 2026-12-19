import { constants, type BigIntStats } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import semver from "semver";
import { classifyHarnessInstallSource, type HarnessAdapter, type HarnessInstallation } from "@hikoo-core/ai-law-contracts";
import { configDigest, type Harness } from "@hikoo-core/ai-scroll-spec";
import { isExecutableFile, isPathWithin } from "@hikoo-core/ai-tide-core";
import type { BinaryCodeSignature, BinaryTrustInfo } from "./harness-signature.js";
import { harnessConfirmationKey, type ConfirmedHarnessMeta, type SecretVault } from "./vault.js";

export type HarnessRegistration = Pick<Harness, "id" | "entryPath" | "targetId">;
type ResolvedEntry = { root: string; entry: string };

export async function resolveHarnessEntry(entryPath: string, adapter?: HarnessAdapter): Promise<ResolvedEntry> {
  const root = await realpath(entryPath);
  if (process.platform === "darwin" && adapter?.kind === "cli" && root.toLowerCase().endsWith(".app")) {
    const entries = adapter.capabilities.appBundleEntries;
    if (entries?.length && (await lstat(root)).isDirectory()) {
      for (const name of entries) {
        const entry = await realpath(join(root, name)).catch(() => undefined);
        if (entry && isPathWithin(root, entry) && await isExecutableFile(entry)) return { root, entry };
      }
    }
  }
  return { root, entry: root };
}

export function matchesHarnessAdapter(adapter: HarnessAdapter, item: HarnessInstallation): boolean {
  return item?.targetId === adapter.targetId && item.kind === adapter.kind && typeof item.entryPath === "string";
}

export function bindHarness(harness: HarnessRegistration, resolvedEntry: string, provider: string, trust?: BinaryTrustInfo) {
  const target: ConfirmedHarnessMeta = { entryPath: harness.entryPath, resolvedEntry, targetId: harness.targetId, provider,
    ...(trust?.sha256 && { binarySha256: trust.sha256 }),
    ...(trust?.sha256 && trust.signature.status === "verified" && { codeSignature: trust.signature.signature }) };
  return { target, digest: configDigest(target), key: harnessConfirmationKey(harness.id) };
}

export function matchesCodeSignature(prev?: BinaryCodeSignature, next?: BinaryCodeSignature): boolean {
  return !!prev && !!next && prev.platform === next.platform && prev.scheme === next.scheme &&
    prev.teamIdentifier === next.teamIdentifier && prev.identifier === next.identifier;
}

export function versionedHarnessPath(path: string): { root: string; version: string } | undefined {
  const match = /^(.*)[\\/](v?\d+\.\d+\.\d+(?:[-+][^\\/]+)?)[\\/].+$/.exec(path);
  if (!match) return;
  const version = semver.valid(match[2]);
  if (version) return { root: match[1], version };
}

export function isSameInstallSource(oldEntryPath: string, newEntryPath: string): boolean {
  const oldVersion = versionedHarnessPath(oldEntryPath);
  if (oldVersion) return versionedHarnessPath(newEntryPath)?.root === oldVersion.root;
  const oldSource = classifyHarnessInstallSource(oldEntryPath), newSource = classifyHarnessInstallSource(newEntryPath);
  return oldSource.originKind === newSource.originKind && !!oldSource.sourceLabel && oldSource.sourceLabel === newSource.sourceLabel;
}

export type HarnessBinding = ReturnType<typeof bindHarness>;
export interface HarnessApproval {
  approvalState: ReturnType<SecretVault["confirmationState"]>;
  previousResolvedEntry?: string;
  previousTargetId?: string;
}
export type HarnessPreview = HarnessBinding & HarnessApproval;

export function harnessApproval(vault: SecretVault, id: string, digest?: string,
  previous = vault.confirmedHarness(id)): HarnessApproval {
  if (!previous) return { approvalState: vault.legacyHarnessConfirmationState(id, digest) };
  if (previous.meta && previous.digest === digest) return { approvalState: "granted" };
  return { approvalState: "changed", ...(previous.meta && {
    previousResolvedEntry: previous.meta.resolvedEntry, previousTargetId: previous.meta.targetId,
  }) };
}

export function untrustedHarnessDirectories(home: string): string[] {
  const user = homedir();
  const temp = process.platform === "win32"
    ? [process.env.TEMP, process.env.TMP].filter((dir): dir is string => Boolean(dir && isAbsolute(dir)))
    : ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/dev/shm"];
  return [home, tmpdir(), ...temp, join(user, "Downloads"), join(user, "Desktop"), join(user, ".Trash")];
}

const absolutePath = (path: string) => isAbsolute(path) && !path.includes("\0");
const containmentPath = (path: string) => process.platform === "darwin" ? path.normalize("NFC").toLowerCase() : path;

export async function safeHarnessFile(entryPath: string, { root, entry }: ResolvedEntry,
  adapter: HarnessAdapter, blocked: readonly string[]): Promise<Pick<BigIntStats, "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs"> | undefined> {
  if (![entryPath, root, entry].every(absolutePath)) return;
  try {
    const parent = dirname(entryPath), resolvedParent = await realpath(parent);
    const canonicalRoots = await Promise.all(blocked.map(path => realpath(path).catch(() => path)));
    const blockedRoots = [...blocked, ...canonicalRoots].map(containmentPath);
    if ([entryPath, resolvedParent, root, entry].map(containmentPath).some(path => blockedRoots.some(dir => isPathWithin(dir, path)))) return;

    const file = await stat(entry, { bigint: true });
    if (adapter.kind === "cli") {
      if (!file.isFile()) return;
      if (process.platform !== "win32") await access(entry, constants.X_OK);
    }
    if (process.platform !== "win32") {
      const uid = BigInt(process.getuid!());
      const owned = (info: BigIntStats) => info.uid === 0n || info.uid === uid;
      const safe = (info: BigIntStats) => owned(info) && (info.mode & 0o002n) === 0n;
      const link = await lstat(entryPath, { bigint: true });
      // Symlink mode bits do not protect the target. Check link ownership and the directories that can replace it.
      if (!owned(link) || (!link.isSymbolicLink() && !safe(link)) || !safe(file)) return;
      const direct = new Set([parent, resolvedParent, dirname(entry)]);
      if (root !== entry) direct.add(root);
      for (const dir of direct) {
        const info = await stat(dir, { bigint: true });
        if (!info.isDirectory() || !safe(info)) return;
      }
      const checked = new Set(direct);
      for (const dir of direct) {
        for (let ancestor = dirname(dir); !checked.has(ancestor); ancestor = dirname(ancestor)) {
          checked.add(ancestor);
          const info = await stat(ancestor, { bigint: true });
          if ((info.mode & 0o002n) !== 0n && (info.mode & 0o1000n) === 0n) return;
        }
      }
    }
    const { dev, ino, size, mtimeNs, ctimeNs } = file;
    return { dev, ino, size, mtimeNs, ctimeNs };
  } catch { return undefined; }
}
