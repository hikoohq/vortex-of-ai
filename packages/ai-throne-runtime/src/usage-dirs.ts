import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessReadUsageExtraDir } from "@hikoo-core/ai-law-contracts";
import { harnessPath, readWorkspaceFile, workspacePaths, type Resource } from "@hikoo-core/ai-scroll-spec";
import { hikooIdSchema } from "@hikoo-core/ai-tide-core";
import { accountProfilesPath, cleanProfilesPath, existingQuotaProfile, isGatewayProfileKey } from "./session-helpers.js";

async function directory(root: string, path: string) {
  if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return;
  return existingQuotaProfile(root, path).catch(() => undefined);
}

async function children(root: string, path: string, accept = (name: string) => hikooIdSchema.safeParse(name).success) {
  const safe = await directory(root, path);
  if (!safe) return [];
  const entries = await readdir(safe, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory() && accept(entry.name))
    .map(entry => entry.name).sort();
}

export async function usageDirectories(home: string, privateRoot: string, targetId: string, resources: readonly Resource[]) {
  if (!hikooIdSchema.safeParse(targetId).success) return [];
  const result = new Map<string, HarnessReadUsageExtraDir>();
  const add = async (root: string, path: string, attribution: Omit<HarnessReadUsageExtraDir, "dir">) => {
    const dir = await directory(root, path);
    if (dir && !result.has(dir)) result.set(dir, { dir, ...attribution });
  };
  const addGateway = async (root: string, base: string, attribution: Omit<HarnessReadUsageExtraDir, "dir">) => {
    await add(root, base, attribution);
    for (const key of await children(root, base, isGatewayProfileKey)) await add(root, join(base, key), attribution);
  };
  const pool = join(privateRoot, "harness-accounts", targetId);
  const accountIds = await children(privateRoot, pool);
  for (const accountId of accountIds) {
    await add(privateRoot, join(pool, accountId), { sourceKind: "account-pool", accountId });
  }
  const identities = new Map(resources.flatMap(entry => entry.kind === "identity" ? [[entry.id, entry.accountId]] : []));
  const accountProfiles = join(accountProfilesPath(home), targetId);
  for (const identityId of await children(home, accountProfiles)) {
    const dir = join(accountProfiles, identityId);
    await add(home, dir, { sourceKind: "account-pool", identityId, accountId: identities.get(identityId) });
    for (const accountId of accountIds)
      await add(home, join(dir, accountId), { sourceKind: "account-pool", identityId, accountId });
  }
  const members = join(privateRoot, "account-profiles", targetId, "members");
  for (const workspaceId of await children(privateRoot, members)) {
    const workspace = join(members, workspaceId);
    for (const memberId of await children(privateRoot, workspace)) {
      const member = join(workspace, memberId);
      for (const accountId of await children(privateRoot, member)) {
        await add(privateRoot, join(member, accountId), { sourceKind: "account-pool", workspaceId, memberId, accountId });
      }
    }
  }
  const cleanProfiles = join(cleanProfilesPath(home), targetId);
  for (const harnessId of await children(home, cleanProfiles)) {
    await add(home, join(cleanProfiles, harnessId), { sourceKind: "clean-profile" });
  }
  const gatewayProfiles = join(home, "runtime", "gateway-profiles", targetId);
  for (const identityId of await children(home, gatewayProfiles)) {
    await addGateway(home, join(gatewayProfiles, identityId), { sourceKind: "clean-profile", identityId });
  }
  for (const entry of resources) {
    if (entry.kind !== "workspace") continue;
    const { id: workspaceId, rootPath: root } = entry;
    const { hikoo, harness, workspace: metadata } = workspacePaths(root);
    if (!await directory(root, hikoo)) continue;
    if (!(await lstat(metadata).catch(() => undefined))?.isFile()) continue;
    const workspace = await readWorkspaceFile(root).catch(() => undefined);
    if (workspace?.id !== workspaceId) continue;
    for (const memberId of await children(root, harness)) {
      const base = harnessPath(root, memberId, targetId);
      const attribution = { sourceKind: "member-harness" as const, workspaceId, memberId };
      await add(root, base, attribution);
      await addGateway(root, join(base, "gateway"), attribution);
    }
  }
  return [...result.values()];
}
