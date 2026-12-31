import { lstat, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { callerKey, DETAIL_CODES, failedPrecondition, forbidden, invalidArgument, isNativeHarnessAccountId, isVortexError, mergeHarnessCapabilities, notFound, notSupported, supportsEmbeddedTerminal, unavailable,
  type HarnessAdapter, type HarnessInstallation,
  type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { checkId, isExternalGateway, object, readCatalog, readResource, resolveIdentity, resolveSessionRoute, worktreePath,
  type Harness, type IdentityRef, type SessionRoute } from "@hikoo-core/ai-scroll-spec";
import { buildIsolatedEnv, findPathExecutables, runProcess } from "@hikoo-core/ai-tide-core";
import { ensureSessionProfile, probeHarnessLocation, sessionProfile, type Services } from "./session-helpers.js";
import { ensureMemberDirectory, existingLocation, memberWorkspace, workspaceMember } from "./session-records.js";
import { canRestartDesktop } from "./harness-capabilities.js";

import { openExternalBrowser, planBrowser, writeBrowserLauncher, writeBrowserOpenShimDir, writeLauncher } from "./launchers.js";
import type { HarnessAccountManager } from "./harness-accounts.js";
import { requirePoolSupply, type SupplyPools } from "./supply-pools.js";
import type { ChaseRuntime } from "@hikoo-core/ai-chase-runtime";
import type { EmbeddedTerminals } from "./pty-manager.js";
import { defaultTerminalShell, defaultTerminalShellArgs, terminalPlatformUnsupported } from "./pty-session.js";
import { discoverDefaultWindowsTerminal, discoverTerminalApps, launchLinuxTerminal, launchWindowsTerminal, openExternalTui } from "./terminal-apps.js";

export { writeLauncher } from "./launchers.js";

export async function resolveTerminalCwd(cwd: unknown): Promise<string> {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0"))
    throw invalidArgument("Terminal cwd must be an absolute path.");
  const missing = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  };
  const directory = await realpath(cwd).catch(missing);
  if (!directory || !(await lstat(directory).catch(missing))?.isDirectory()) {
    throw failedPrecondition("Terminal working directory does not exist or is not a directory.",
      { code: "TERMINAL_CWD_NOT_FOUND", path: cwd });
  }
  return directory;
}

export async function openExternalAt(cwd: string) {
  if (!isAbsolute(cwd)) throw invalidArgument("Terminal cwd must be absolute.");
  const dir = await realpath(cwd);
  if (!(await lstat(dir)).isDirectory()) throw invalidArgument("Terminal cwd must be a directory.");
  if (process.platform === "linux") {
    await openLinuxTerminal(dir);
    return { opened: true as const, mode: "external" as const };
  }
  const opened = process.platform === "win32"
    ? await launchWindowsTerminal(await discoverDefaultWindowsTerminal(), dir)
    : (await runProcess("open", ["-a", "Terminal", dir])).code === 0;
  if (!opened) throw failedPrecondition("Could not open the system terminal.");
  return { opened: true as const, mode: "external" as const };
}

async function openLinuxTerminal(cwd: string, runner?: string) {
  const app = (await discoverTerminalApps()).find(terminal => "launch" in terminal && terminal.launch === "linux");
  if (!app) throw failedPrecondition("No supported Linux terminal is available.");
  await launchLinuxTerminal(app, cwd, runner);
}

const identifier = (value: unknown, field: string) => {
  try { return checkId(value); } catch { throw invalidArgument("Invalid " + field + "."); }
};
export class Locations {
  constructor(private readonly home: string, private readonly privateRoot: string,
    private readonly adapterFor: (target: string) => HarnessAdapter,
    private readonly confirm: (harness: Harness) => Promise<{ entry: string }>,
    private readonly accounts: HarnessAccountManager,
    private readonly chase: Services["chase"] & Partial<Pick<ChaseRuntime, "getSession" | "sessionSupply">>,
    private readonly terminals?: EmbeddedTerminals, private readonly supplyPools?: SupplyPools) {}
  async openBrowser(params: Record<string, unknown>) {
    if (Object.keys(params).some((key) => key !== "identity" && key !== "accountId"))
      throw invalidArgument("Expected a saved identity or managed account.");
    const hasIdentity = params.identity !== undefined, hasAccount = params.accountId !== undefined;
    if (hasIdentity === hasAccount) throw invalidArgument("Expected exactly one of identity or accountId.");
    let profileId: string, target = "identity";
    if (hasAccount) {
      try { profileId = checkId(params.accountId); } catch { throw invalidArgument("Invalid accountId."); }
      if (isNativeHarnessAccountId(profileId))
        throw invalidArgument("Native accounts use the local default browser and have no isolated Hikoo browser profile.");
      const record = await this.accounts.findRecord(profileId);
      if (!record) throw notFound("Harness account not found.", { code: DETAIL_CODES.ACCOUNT_NOT_FOUND, accountId: profileId });
      if (record.isNative === true)
        throw invalidArgument("Native accounts use the local default browser and have no isolated Hikoo browser profile.");
      target = "account";
    } else {
      try { profileId = checkId(params.identity); } catch { throw invalidArgument("Invalid identity."); }
      await readResource(this.home, "identity", profileId);
    }
    const plan = await planBrowser(this.home, profileId), result = await openExternalBrowser("about:blank", { args: plan.args });
    if (result.code !== 0) throw failedPrecondition("Could not open the " + target + " browser.");
    return { ...plan, warnings: plan.isolated ? [] : [{ code: "BROWSER_NOT_ISOLATED" }] };
  }
  private async resolveTarget(params: Record<string, unknown>, actionLabel: string, cwdKind?: "desktop" | "terminal") {
    const worktreeLocation = params.worktree !== undefined;
    const memberLocation = params.workspaceId !== undefined || params.memberId !== undefined;
    const allowed = worktreeLocation ? ["workspaceId", "worktree", "identity", "harness"]
      : memberLocation ? ["workspaceId", "memberId"] : cwdKind ? ["identity", "harness", "cwd"] : ["identity", "harness"];
    if (Object.keys(params).some((key) => !allowed.includes(key))) throw invalidArgument("Unsupported location parameter.");
    let ref: IdentityRef, cwd = homedir(), root: string | undefined;
    let member: { root: string; workspaceId: string; memberId: string } | undefined;
    if (!worktreeLocation && memberLocation) {
      const m = await workspaceMember(this.home, identifier(params.workspaceId, "workspaceId"), identifier(params.memberId, "memberId"));
      ref = m.member.identity ? { identity: m.member.identity } : { harness: m.member.harness! };
      cwd = resolve(m.root, m.member.cwd ?? ".");
      root = m.root;
      member = { root, workspaceId: m.registration.id, memberId: m.member.id };
    } else {
      if ((params.identity !== undefined) === (params.harness !== undefined)) throw invalidArgument("Expected exactly one identity or harness.");
      ref = params.identity !== undefined ? { identity: identifier(params.identity, "identity") } : { harness: identifier(params.harness, "harness") };
      if (worktreeLocation) {
        const worktree = object(params.worktree, "worktree"), proto = Object.getPrototypeOf(worktree);
        if ((proto !== Object.prototype && proto !== null) || Object.keys(worktree).some(key => key !== "memberId" && key !== "repoId"))
          throw invalidArgument("Expected worktree memberId and repoId.");
        const workspaceId = identifier(params.workspaceId, "workspaceId");
        const member = identifier(worktree.memberId, "worktree.memberId"), repo = identifier(worktree.repoId, "worktree.repoId");
        const workspace = await memberWorkspace(this.home, workspaceId);
        root = await realpath(workspace.root);
        cwd = await existingLocation(root, worktreePath(root, member, repo));
        if (cwd === root || !await lstat(join(cwd, ".git")).then(info => info.isFile(), () => false))
          throw failedPrecondition("Expected a linked Git worktree.", { code: "WORKTREE_NOT_LINKED" });
      } else if (params.cwd !== undefined && cwdKind === "terminal") {
        cwd = await resolveTerminalCwd(params.cwd);
      } else if (params.cwd !== undefined) {
        if (typeof params.cwd !== "string" || !isAbsolute(params.cwd)) throw invalidArgument("Desktop cwd must be absolute.");
        const directory = await realpath(params.cwd).catch(() => undefined);
        if (!directory || !(await lstat(directory).catch(() => undefined))?.isDirectory())
          throw invalidArgument("Desktop cwd must be a directory.");
        cwd = directory;
      }
    }
    const { resources } = await readCatalog(this.home);
    const resolved = resolveIdentity(resources, ref);
    if (resolved.issues.some((issue) => issue.severity === "error")) throw failedPrecondition(`Resolve identity issues before ${actionLabel}.`, { issues: resolved.issues });
    const harness = resolved.harness!;
    return { harness, identity: resolved.identity, gateway: resolved.gateway, model: resolved.options.model,
      route: resolveSessionRoute(resolved.identity), cwd, member, root, resources };
  }
  private async location(params: Record<string, unknown>) {
    const target = await this.resolveTarget(params, "opening a terminal", "terminal");
    if (target.route.mode === "gateway") {
      throw failedPrecondition(
        "This identity uses a model gateway and does not use native CLI subscription login. Configure gateway credentials in Gateway.",
        { code: DETAIL_CODES.GATEWAY_LOGIN_NOT_APPLICABLE, gatewayId: target.route.gatewayId },
      );
    }
    const { entry } = await this.confirm(target.harness);
    const adapter = this.adapterFor(target.harness.targetId);
    const installation = await probeHarnessLocation(adapter, entry);
    if (!installation.available) throw failedPrecondition("Harness installation is unavailable.");
    return this.prepareLocation(target, adapter, installation, entry);
  }
  private async prepareLocation(target: Awaited<ReturnType<Locations["resolveTarget"]>>, adapter: HarnessAdapter, installation: HarnessInstallation,
    entry = target.harness.entryPath) {
    const poolAccount = target.route.mode === "account-pool"
      ? await this.accounts.selectPoolAccount(adapter, installation, target.model) : undefined;
    const accountId = target.route.mode === "account" ? target.route.accountId : poolAccount?.id;
    const prepare = async () => {
      const profile = await sessionProfile({ home: this.home, privateRoot: this.privateRoot, accounts: this.accounts },
        adapter, target.route, target.member, target.identity?.id, target.harness, poolAccount?.id);
      const { targetDir: harnessDir, identityProfileDir, accountProfilesRoot, cleanProfilesRoot, nativeOptions } = profile;
      const usesHarnessDir = Boolean(target.member || cleanProfilesRoot || accountProfilesRoot);
      const location = await adapter.resolveLocation({ installation, harnessDir: usesHarnessDir ? harnessDir : undefined,
        identityProfileDir, ...nativeOptions });
      if (harnessDir && usesHarnessDir) {
        await ensureSessionProfile(profile, target.member?.root);
        if (target.root) await existingLocation(target.root, target.cwd);
        const releaseAccountSession = accountProfilesRoot
          ? this.chase.reserveAccountSession(target.harness.targetId, location.environment) : undefined;
        try {
          await adapter.shareLogin({ nativeDir: location.nativeDir, harnessDir, identityProfileDir, installation, ...nativeOptions });
        } catch (error) {
          if (identityProfileDir || (error as { details?: { code?: string } })?.details?.code !== DETAIL_CODES.LOGIN_REQUIRED) throw error;
        } finally {
          releaseAccountSession?.();
        }
      }
      const envRoot = accountProfilesRoot ?? target.member?.root ?? cleanProfilesRoot;
      if (envRoot && location.environment.tempDir) await ensureMemberDirectory(envRoot, location.environment.tempDir);
      return { ...location, cwd: target.cwd, identity: target.identity, harness: target.harness,
        entryPath: adapter.kind === "cli" && extname(target.harness.entryPath).toLowerCase() === ".app" ? entry : target.harness.entryPath,
        isolatedLogin: identityProfileDir !== undefined };
    };
    return accountId ? this.accounts.withAccountLock(accountId, prepare) : prepare();
  }
  async openDesktop(params: Record<string, unknown>, caller: RpcCallContext) {
    const { sessionId, ...location } = params;
    if (caller.callerKind === "ui" && Object.keys(location).some(key => !["identity", "harness", "cwd"].includes(key)))
      throw invalidArgument("Expected an identity or harness.");
    const allowCwd = caller.callerKind === "plugin" || caller.callerKind === "ui" || caller.callerKind === "host";
    const target = await this.resolveTarget(location, "opening the desktop app", allowCwd ? "desktop" : undefined);
    const { targetId } = target.harness;
    if (sessionId !== undefined) {
      if (typeof sessionId !== "string" || !sessionId) throw invalidArgument("Invalid session ID.");
      const owner = callerKey(caller);
      const session = this.chase.getSession?.(sessionId, owner);
      if (!session || session.targetId !== targetId) throw notFound("Harness session not found.");
      const binding = this.chase.sessionSupply?.(sessionId, owner);
      if (binding && binding.isNative !== true)
        throw failedPrecondition("The current session does not use the native desktop login.", { code: DETAIL_CODES.IDENTITY_DESKTOP_UNSUPPORTED });
      if (binding) target.route = { mode: "native" };
    } else if (this.supplyPools && !(target.gateway && isExternalGateway(target.gateway)) &&
        (target.identity?.supply || await this.supplyPools.persisted(targetId))) {
      const decision = await this.supplyPools.resolve(target.harness, target.identity, target.resources, { mode: "advisory", model: target.model });
      const entry = requirePoolSupply(decision);
      const native = decision.candidates.find(row => row.entry.id === entry.id)?.isNative;
      target.route = entry.kind === "gateway" ? { mode: "gateway", gatewayId: entry.gatewayId }
        : native ? { mode: "native" } : { mode: "account", accountId: entry.accountId };
    }
    await this.requireNativeDesktop(target.route, target.harness.targetId);
    const adapter = this.adapterFor(target.harness.targetId);
    if (!adapter.capabilities.openDesktop || !adapter.openDesktop) {
      throw notSupported("This harness does not support opening a desktop app.");
    }
    const { entry } = await this.confirm(target.harness);
    const cwd = target.root ? await existingLocation(target.root, target.cwd) : target.cwd;
    const installation = await probeHarnessLocation(adapter, entry);
    if (!installation.available) throw failedPrecondition("Harness installation is unavailable.");
    const capabilities = mergeHarnessCapabilities(adapter.capabilities, installation.capabilities);
    if (!capabilities.openDesktop) throw notSupported("This Harness installation cannot open a desktop app.");
    if (params.worktree !== undefined && capabilities.openDesktopDirectory === false) {
      throw notSupported("This harness desktop app cannot open a specific worktree directory directly.",
        { code: DETAIL_CODES.DESKTOP_DIRECTORY_UNSUPPORTED });
    }
    const directoryRequested = params.worktree !== undefined || params.cwd !== undefined || target.member !== undefined;
    const shouldOpenDirectory = directoryRequested && capabilities.openDesktopDirectory !== false;
    const options = await this.desktopOptions(target, adapter, installation);
    const result = await adapter.openDesktop({ installation, cwd: shouldOpenDirectory ? cwd : homedir(),
      openDirectory: shouldOpenDirectory, ...options });
    return params.cwd === undefined ? result
      : { ...result, directoryApplied: result.opened && shouldOpenDirectory ? (result.directoryApplied ?? true) : false };
  }
  private async requireNativeDesktop(route: SessionRoute, targetId: string) {
    if (route.mode === "gateway")
      throw failedPrecondition(
        "Gateway-routed identities use an isolated local gateway endpoint and cannot be opened directly in the native desktop app.",
        { code: "GATEWAY_DESKTOP_UNSUPPORTED", gatewayId: route.gatewayId },
      );
    const account = route.mode === "account" ? await this.accounts.findRecord(route.accountId) : undefined;
    if (route.mode === "account-pool" || (route.mode === "account" && (account?.targetId !== targetId || account.isNative !== true)))
      throw failedPrecondition("Open the managed Harness account in a terminal.", { code: DETAIL_CODES.IDENTITY_DESKTOP_UNSUPPORTED });
  }
  private async desktopOptions(target: Awaited<ReturnType<Locations["resolveTarget"]>>, adapter: HarnessAdapter, installation: HarnessInstallation) {
    const nativeExtensions = target.identity ? undefined : target.harness.nativeExtensions !== false;
    const location = nativeExtensions === false && adapter.capabilities.isolatedProfile
      ? await this.prepareLocation(target, adapter, installation) : undefined;
    return { ...(nativeExtensions !== undefined && { nativeExtensions }), ...(location && { environment: location.environment }) };
  }
  async recover(params: Record<string, unknown>, desktopTargetId?: string) {
    const { action, confirmed, ...targetParams } = params;
    if (action !== "reload-mcp" && action !== "reopen-desktop") throw invalidArgument("Unknown host recovery action.");
    if (confirmed !== undefined && typeof confirmed !== "boolean") throw invalidArgument("confirmed must be a boolean.");
    if (Object.hasOwn(targetParams, "worktree")) throw invalidArgument("Unsupported location parameter.");
    const target = await this.resolveTarget(targetParams, "recovering the harness host");
    if (desktopTargetId !== undefined && target.harness.targetId !== desktopTargetId)
      throw failedPrecondition("The registered Harness changed. Select the desktop app again.");
    const adapter = this.adapterFor(target.harness.targetId);
    if (!adapter.capabilities.recoveryActions?.includes(action) || !adapter.recover) throw notSupported("Host recovery unavailable.");
    if (action === "reopen-desktop") {
      await this.requireNativeDesktop(target.route, target.harness.targetId);
      if (confirmed !== true) throw failedPrecondition("Confirm before reopening the desktop app.", { code: DETAIL_CODES.RECOVERY_CONFIRM_REQUIRED, action });
      if (!adapter.capabilities.openDesktop) throw notSupported("This harness does not support opening a desktop app.");
    }
    const { entry } = await this.confirm(target.harness);
    const cwd = target.root ? await existingLocation(target.root, target.cwd) : target.cwd;
    const installation = await probeHarnessLocation(adapter, entry);
    if (!installation.available) throw failedPrecondition("Harness installation is unavailable.");
    if (action === "reopen-desktop") {
      const capabilities = mergeHarnessCapabilities(adapter.capabilities, installation.capabilities);
      if (!capabilities.openDesktop || (desktopTargetId !== undefined && !canRestartDesktop(adapter, installation)))
        throw notSupported("This Harness installation cannot open a desktop app.");
      const { environment } = await this.desktopOptions(target, adapter, installation);
      if (desktopTargetId !== undefined && this.adapterFor(desktopTargetId) !== adapter)
        throw failedPrecondition("The desktop adapter changed. Select the desktop app again.");
      return adapter.recover({ action, installation, cwd, ...(environment && { environment }) });
    }
    if (target.route.mode === "account" || target.route.mode === "account-pool") {
      const { environment } = await this.prepareLocation(target, adapter, installation);
      return adapter.recover({ action, installation, cwd, environment });
    }
    const profile = await sessionProfile({ home: this.home, privateRoot: this.privateRoot, accounts: this.accounts },
      adapter, target.route, target.member, target.identity?.id, target.harness);
    await ensureSessionProfile(profile, target.root);
    const { environment } = await adapter.resolveLocation({ installation, harnessDir: profile.targetDir, identityProfileDir: profile.identityProfileDir,
      ...profile.nativeOptions });
    return adapter.recover({ action, installation, cwd, environment });
  }
  async openTerminal(params: Record<string, unknown>, caller: RpcCallContext) {
    const { mode, surface, validateOnly, ...locationParams } = params;
    if (validateOnly !== undefined) {
      if (validateOnly !== true || mode !== undefined || surface !== undefined ||
          Object.keys(locationParams).some(key => key !== "cwd")) throw invalidArgument("Expected only a working directory.");
      return { cwd: await resolveTerminalCwd(locationParams.cwd) };
    }
    if (caller.callerKind === "ui" && Object.keys(locationParams).some(key => !["identity", "harness", "cwd"].includes(key)))
      throw invalidArgument("Expected an identity or harness.");
    if (mode !== undefined && mode !== "embedded" && mode !== "external")
      throw invalidArgument("Invalid terminal mode.");
    if (surface !== undefined && (surface !== "workbench" || mode === "external")) throw invalidArgument("Invalid terminal surface.");
    const workbench = surface === "workbench";
    if (!workbench && caller.callerKind === "ui" && caller.callerId === "hikoo.as-ai-has-written")
      throw forbidden("The main workbench may only open a workbench terminal.");
    if (workbench && caller.callerKind !== "host" && caller.callerKind !== "ui")
      throw forbidden("The CLI workbench requires an official identity UI or host.");
    const embedded = mode === "embedded" || workbench;
    const platform = this.terminals?.pty.platform ?? process.platform;
    if (embedded && (platform !== "win32" || workbench)) {
      this.terminals?.pty.assertSupported();
      if (!supportsEmbeddedTerminal(platform)) throw terminalPlatformUnsupported();
      if (!this.terminals?.shellOnline()) throw unavailable("The Hikoo terminal is unavailable.");
    }
    const location = await this.location(locationParams);
    const env: Record<string, string> = { ...location.environment.env,
      PATH: dirname(location.entryPath) + delimiter + (process.env.PATH ?? "") };
    if (platform === "win32") {
      const shellEnv = buildIsolatedEnv(process.env, env, platform);
      delete shellEnv.ELECTRON_RUN_AS_NODE;
      const warnings = location.identity ? [{ code: "BROWSER_NOT_ISOLATED" }] : [];
      if (mode !== "external" && this.terminals?.pty.supported && this.terminals.shellOnline()) {
        const command = defaultTerminalShell(platform);
        const identityName = location.identity?.name ?? location.harness.name;
        try {
          const { terminalId } = await this.terminals.pty.open({
            kind: "shell", title: identityName, cwd: location.cwd, command, args: defaultTerminalShellArgs(command, platform),
            env: shellEnv, focus: !workbench,
            ...(workbench && { meta: { workbench: true, identityName, ...(location.identity && { identityId: location.identity.id }) } }),
          });
          return { opened: true as const, mode: "embedded" as const, terminalId, warnings };
        } catch (error) {
          if (workbench || !isVortexError(error) || error.details?.conptyDegraded !== true) throw error;
        }
      }
      if (workbench) {
        this.terminals?.pty.assertSupported();
        throw unavailable("The Hikoo terminal is unavailable.");
      }
      const app = await discoverDefaultWindowsTerminal();
      const powerShell = app.launch === "wt" ? app.powerShell : app.executable;
      const launch = await openExternalTui(this.privateRoot, app, {
        cwd: location.cwd, env: shellEnv, command: powerShell ?? process.env.COMSPEC ?? "cmd.exe",
        args: powerShell ? ["-NoLogo"] : [],
      });
      void launch.done.catch(() => {});
      return { opened: true as const, mode: "external" as const, warnings };
    }
    const shell = process.env.SHELL ?? (await findPathExecutables(["zsh", "bash", "sh"]))[0];
    if (!shell) throw failedPrecondition("No interactive shell is available.");
    let browserFile: string | undefined, browserOpenShimDir: string | undefined, isolated: boolean | undefined;
    const cleanBrowser = async () => {
      try { if (browserFile) await rm(browserFile, { force: true }); }
      finally { if (browserOpenShimDir) await rm(browserOpenShimDir, { recursive: true, force: true }); }
    };
    if (location.identity) {
      try {
        const browser = await planBrowser(this.home, location.identity.id); isolated = browser.isolated;
        browserFile = await writeBrowserLauncher(this.privateRoot, browser);
        if (browserFile) {
          env.BROWSER = browserFile;
          browserOpenShimDir = await writeBrowserOpenShimDir(this.privateRoot, browserFile);
          if (browserOpenShimDir) env.PATH = browserOpenShimDir + delimiter + env.PATH;
        }
      } catch (error) {
        await cleanBrowser();
        throw error;
      }
    }
    const shellEnv = location.isolatedLogin ? buildIsolatedEnv(process.env, env) : env;
    delete shellEnv.ELECTRON_RUN_AS_NODE;
    const warnings = isolated === false ? [{ code: "BROWSER_NOT_ISOLATED" }] : [];
    if (mode !== "external" && this.terminals?.pty.supported && this.terminals.shellOnline()) {
      try {
        const identityName = location.identity?.name ?? location.harness.name;
        const { terminalId } = await this.terminals.pty.open({
          kind: "shell", title: identityName, cwd: location.cwd,
          command: shell, args: ["-i"], env: shellEnv, focus: !workbench,
          ...(workbench && { meta: { workbench: true, identityName, ...(location.identity && { identityId: location.identity.id }) } }),
        }, () => { void cleanBrowser().catch(() => {}); });
        return { opened: true as const, mode: "embedded" as const, terminalId, warnings };
      } catch (error) {
        await cleanBrowser();
        throw error;
      }
    }
    let file: string | undefined;
    try {
      if (embedded) throw unavailable("The Hikoo terminal is unavailable.");
      file = await writeLauncher(this.privateRoot, `const {spawn} = require('node:child_process');
const {rm} = require('node:fs/promises');
const env = {...${location.isolatedLogin ? "{TERM: process.env.TERM || 'xterm-256color'}" : "process.env"},...${JSON.stringify(shellEnv)}}; delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(${JSON.stringify(shell)}, ['-i'], {stdio:'inherit', cwd:${JSON.stringify(location.cwd)}, env});
const cleanup = async () => {for (const target of [process.argv[1],${JSON.stringify(browserFile ?? null)},${JSON.stringify(browserOpenShimDir ?? null)}].filter(Boolean)) await rm(target,{recursive:true,force:true});};
child.on('error', e => {console.error(e.message); process.exitCode=1; void cleanup();});
child.on('exit', code => {process.exitCode=code || 0; void cleanup();});\n`);
      if (process.platform === "linux") await openLinuxTerminal(location.cwd, file);
      else if ((await runProcess("open", ["-a", "Terminal", file])).code !== 0) {
        throw failedPrecondition("Could not open the system terminal.");
      }
      return { opened: true as const, mode: "external" as const, warnings };
    } catch (error) {
      if (file) await rm(file, { force: true });
      await cleanBrowser();
      throw error;
    }
  }
}
