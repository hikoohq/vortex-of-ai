import { lstat, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { forbidden, invalidArgument, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { communityMaterialSchema, hikooEnv, readJsonFile, signedCommunityRevocationsSchema, z,
  type CommunityMaterial, type CommunityPin } from "@hikoo-core/ai-tide-core";
import { definePlugin, rpcMethod } from "@hikoo-core/ai-tide-core/plugin";
import type { PluginInstaller } from "./installer.js";
import { parseReleaseSignature } from "./installer-verify.js";

const defaultAccess = { kind: "plugin", allowPrivileges: ["market"] } as const;
const pluginId = "vortex.market-installation";
const capability = "hikoo.market.installation";
const methods = ["plugins.verify", "plugins.install", "plugins.rollback", "plugins.uninstallNew", "revocations.sync", "preferences.community",
  "preferences.installPing"];
const release = z.strictObject({ version: z.string(), target: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const active = release.partial({ target: true, sha256: true }).nullable();
const staged = z.strictObject({ source: z.string(), signature: z.unknown(), type: z.enum(["channel", "harness_adapter"]),
  community: communityMaterialSchema.optional() });

async function stagedArchive(home: string, source: string) {
  if (!isAbsolute(source)) throw forbidden("The market archive must originate from Market staging.");
  const root = join(await realpath(home), "market", "stage");
  try {
    const file = await realpath(source);
    const path = relative(root, file);
    const [directory, name, extra] = path.split(sep);
    if (!isAbsolute(path) && /^release-[a-z0-9]+$/i.test(directory) && name === "plugin.tar.gz" && !extra &&
      (await lstat(source)).isFile()) return file;
  } catch { /* The staged release may have expired. */ }
  throw forbidden("The Marketplace archive must originate from Market staging.");
}

function signedStatement(value: unknown) {
  const signature = parseReleaseSignature(value);
  if (!signature) throw invalidArgument("Invalid Marketplace release signature statement.");
  return signature;
}

export async function communityMarketEnabled(home: string) {
  return (await readJsonFile<{ showCommunityExecutablePlugins?: boolean }>(join(home, "desktop", "ui-preferences.json")))?.showCommunityExecutablePlugins === true;
}

/** The anonymous install count is on unless turned off in Settings or with `HIKOO_DISABLE_INSTALL_PING=1`. */
export async function installPingEnabled(home: string) {
  if (/^(?:1|true|yes)$/i.test(hikooEnv.disableInstallPing?.trim() ?? "")) return false;
  return (await readJsonFile<{ marketInstallPing?: boolean }>(join(home, "desktop", "ui-preferences.json")))?.marketInstallPing !== false;
}

export async function useCommunityStage<T>(home: string, pin: CommunityPin, stagedValue: unknown,
  run: (input: { source: string; signature: ReturnType<typeof signedStatement>; type: "channel" | "harness_adapter"; community: CommunityMaterial }) => Promise<T>) {
  const input = staged.parse(stagedValue);
  const source = await stagedArchive(home, input.source);
  try {
    if (!input.community || !isDeepStrictEqual(input.community.pin, pin)) throw forbidden("The staged release does not match the pinned request.");
    return await run({ ...input, source, signature: signedStatement(input.signature), community: input.community });
  } finally { await rm(dirname(source), { recursive: true, force: true }); }
}

/** Private host service, separate from the shell's general plugin-management surface. */
export function marketPluginInstallation(
  home: string,
  installer: PluginInstaller,
  canInstall?: (caller: RpcCallContext | undefined) => boolean,
) {
  const access = canInstall
    ? (caller: RpcCallContext | undefined) => caller?.callerKind === "host" || canInstall(caller)
    : defaultAccess;
  return definePlugin({
    manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR, id: pluginId, name: "Marketplace Plugin Installation",
    version: "1.0.0", kind: "capability", capabilities: [{ name: capability, version: 1, methods }],
  }, (_, kit) => ({
    methods: kit.rpc({
      "plugins.verify": rpcMethod({ access, input: staged, handler: async input => {
        if (input.community && !await communityMarketEnabled(home)) throw forbidden("Community marketplace is disabled.");
        const report = await installer.verifyMarket(await stagedArchive(home, input.source), signedStatement(input.signature), input.type, input.community);
        return { ...report, requiresAdapterConfirm: input.type === "harness_adapter" };
      } }),
      "plugins.install": rpcMethod({ access, input: staged.extend({
        allowAdapter: z.boolean(), runtimeTarget: z.string().min(1).optional(), expectedActive: active,
      }), handler: async input => {
        if (input.community && !await communityMarketEnabled(home)) throw forbidden("Community marketplace is disabled.");
        return installer.install(await stagedArchive(home, input.source), signedStatement(input.signature), input.allowAdapter, {
          type: input.type, runtimeTarget: input.runtimeTarget, expectedActive: input.expectedActive, community: input.community,
        });
      } }),
      "plugins.rollback": rpcMethod({ access, input: z.strictObject({
        id: z.string(), version: z.string(), target: z.string(), expectedActive: release.optional(),
      }), handler: input => installer.rollback(input.id, input.version, input.target, input.expectedActive) }),
      "plugins.uninstallNew": rpcMethod({ access, input: z.strictObject({ id: z.string(), expectedActive: release }),
        handler: input => installer.uninstallNew(input.id, input.expectedActive) }),
      "revocations.sync": rpcMethod({ access, input: signedCommunityRevocationsSchema,
        handler: input => installer.syncCommunityRevocations(input) }),
      "preferences.community": rpcMethod({ access, handler: () => communityMarketEnabled(home) }),
      "preferences.installPing": rpcMethod({ access, handler: () => installPingEnabled(home) }),
    }),
  }));
}
