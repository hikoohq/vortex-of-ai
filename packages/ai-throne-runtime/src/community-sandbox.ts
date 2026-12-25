import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { CHANNEL_PROVIDER_CAPABILITY, failedPrecondition, type PluginManifest } from "@hikoo-core/ai-law-contracts";
import { resolveElectronNodeExecPath, resolveOuterMacAppBundlePath } from "@hikoo-core/ai-tide-core";

const sandbox = "/usr/bin/sandbox-exec";
const run = promisify(execFile);
export const communityId = (id: string) => id.startsWith("community.");
export function needsCommunitySandbox(manifest: PluginManifest) {
  return communityId(manifest.id) || !/^(hikoo|vortex)(\.|$)/.test(manifest.id) &&
    (manifest.kind === "harness-adapter" || manifest.capabilities?.some(cap => cap.name === CHANNEL_PROVIDER_CAPABILITY));
}
export type CommunityScope = { read: string[]; write: string[]; channelFile?: string; cli?: string; cliSha256?: string;
  workspace?: string; egressHosts: string[]; alive: () => boolean };
const evaluationError = () => failedPrecondition("Community executable isolation is unavailable in this runtime.",
  { code: "COMMUNITY_SANDBOX_UNSUPPORTED" });

let executable: Promise<{ path: string; libraries: string[] }> | undefined;
export function resolveCommunityRuntime() {
  return executable ??= (async () => {
    const path = await realpath(resolveElectronNodeExecPath());
    const bundle = resolveOuterMacAppBundlePath(path);
    if (process.versions.electron && bundle) return { path, libraries: [join(bundle, "Contents")] };
    const { stdout } = await run("/usr/bin/otool", ["-L", path], { timeout: 2_000 });
    const dependencies = [...stdout.matchAll(/^\s+(\/.+?)\s+\(compatibility/mg)].map(match => match[1])
      .filter(dependency => !dependency.startsWith("/System/") && !dependency.startsWith("/usr/lib/"));
    return { path, libraries: [...new Set(await Promise.all(dependencies.map(async dependency => dirname(await realpath(dependency)))))] };
  })();
}

function rule(mode: "literal" | "subpath", value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw evaluationError();
  return "(" + mode + " " + JSON.stringify(value) + ")";
}

async function command(script: string[], scope: Omit<CommunityScope, "alive">, permission: boolean, approvedProgram?: string) {
  const binary = await resolveCommunityRuntime();
  const system = ["/System", "/usr/lib", ...binary.libraries];
  const special = ["/dev/null", "/dev/random", "/dev/urandom", "/private/etc/localtime", binary.path];
  const ro = await Promise.all([...new Set([...scope.read, ...scope.write])].map(path => realpath(path)));
  const rw = await Promise.all([...new Set(scope.write)].map(path => realpath(path)));
  const channelFile = scope.channelFile && await realpath(dirname(scope.channelFile))
    .then(dir => join(dir, basename(scope.channelFile!))).catch(() => undefined);
  const cli = scope.cli && await realpath(scope.cli), program = approvedProgram ?? binary.path;
  const readRules = await Promise.all(ro.map(async path => rule((await stat(path)).isDirectory() ? "subpath" : "literal", path)));
  const configRule = channelFile ? [rule("literal", channelFile)] : [];
  const profile = [
    "(version 1)", "(deny default)", '(import "system.sb")', "(deny network*)", "(deny process-fork)",
    "(allow process-exec " + rule("literal", program) + ")",
    "(allow sysctl-read)", "(allow file-read-metadata)",
    "(allow mach-lookup (global-name \"com.apple.system.logger\"))",
    "(allow file-map-executable " + [...system.map(path => rule("subpath", path)), rule("literal", program)].join(" ") + ")",
    "(allow file-read* " + [...system.map(path => rule("subpath", path)), ...special.map(path => rule("literal", path)),
      ...readRules, ...configRule, ...(cli ? [rule("literal", cli)] : [])].join(" ") + ")",
    "(allow file-write* " + [rule("literal", "/dev/null"), ...rw.map(path => rule("subpath", path)), ...configRule].join(" ") + ")",
    "(deny file-read* file-write* " + [".ssh", ".aws"].map(dir => rule("subpath", join(homedir(), dir))).join(" ") + ")",
    ...(cli ? ["(deny file-write* " + rule("literal", cli) + ")"] : []),
  ].join("\n");
  const configPaths = channelFile ? [channelFile, resolve(scope.channelFile!)] : [];
  const reads = new Set([...ro, ...scope.read.map(path => resolve(path)), ...scope.write.map(path => resolve(path)), ...configPaths,
    ...(cli && scope.cli ? [cli, resolve(scope.cli)] : [])]);
  const writes = new Set([...rw, ...scope.write.map(path => resolve(path)), ...configPaths]);
  const node = permission ? ["--permission", ...[...reads].map(path => "--allow-fs-read=" + path),
    ...[...writes].map(path => "--allow-fs-write=" + path)] : [];
  return { command: sandbox, args: ["-p", profile, program, ...node, ...script] };
}

let tested: Promise<boolean> | undefined;
export function communitySandboxSupported() {
  return tested ??= (async () => {
    if (process.platform !== "darwin" || process.arch !== "arm64") return false;
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "hikoo-isolation-")));
    try {
      await access(sandbox);
      const permitted = join(scratch, "allowed.txt"), excluded = join(scratch, "excluded.txt");
      await Promise.all([writeFile(permitted, "allow"), writeFile(excluded, "deny")]);
      const probe = 'const fs = require("node:fs"); const [yes, no, model] = process.argv.slice(1); ' +
        'if (Boolean(process.permission) !== (model === "on") || fs.readFileSync(yes,"utf8") !== "allow") process.exit(2); ' +
        'try { fs.readFileSync(no); process.exit(3); } catch (e) { if (!["EACCES","EPERM","ERR_ACCESS_DENIED"].includes(e.code)) process.exit(4); } ' +
        'try { if (!require("node:child_process").spawnSync("/bin/echo").error) process.exit(5); } catch (e) { if (e.code !== "ERR_ACCESS_DENIED") process.exit(6); }';
      for (const permission of [false, true]) {
        const request = await command(["-e", probe, permitted, excluded, permission ? "on" : "off"], { read: [permitted], write: [], egressHosts: [] }, permission);
        await run(request.command, request.args, { env: { ELECTRON_RUN_AS_NODE: "1", OPENSSL_CONF: "/dev/null" }, timeout: 5_000, maxBuffer: 16_384 });
      }
      const cli = await realpath("/usr/bin/printf");
      const approved = await command(["%s", "broker-ready"], { read: [], write: [], cli, egressHosts: [] }, false, cli);
      if ((await run(approved.command, approved.args, { env: {}, timeout: 5_000, maxBuffer: 16_384 })).stdout !== "broker-ready") return false;
      return true;
    } catch { return false; }
    finally { await rm(scratch, { recursive: true, force: true }); }
  })();
}

export async function communityWorker(worker: string, scope: CommunityScope) {
  if (!scope.alive() || !await communitySandboxSupported()) throw evaluationError();
  return command([await realpath(worker)], { ...scope, read: [...scope.read, worker] }, true);
}

export async function communityCli(args: string[], scope: CommunityScope) {
  if (!scope.cli || !scope.alive() || !await communitySandboxSupported()) throw evaluationError();
  if (await communityCliDigest(scope.cli) !== scope.cliSha256) throw failedPrecondition("The approved CLI changed. Review the Harness registration again.");
  return command(args, scope, false, await realpath(scope.cli));
}

export async function communityCliDigest(path: string) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest("hex");
}
