import { existsSync, statSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  failedPrecondition, isVortexError, notFound, supportsEmbeddedTerminal, type TerminalDataEvent, type TerminalExitEvent,
  type TerminalOpenedEvent, type TerminalOpenOptions, type TerminalSignal, type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";
import { unpackedPath } from "@hikoo-core/ai-tide-core";
import { PtySession, terminalPlatformUnsupported, type TerminalPeer } from "./pty-session.js";

type Listener<T> = (event: T, owner?: string, peer?: TerminalPeer) => void;

export function resolveTerminalPtyHelper(
  path: string | undefined = undefined, platform = process.platform,
): string {
  path ??= fileURLToPath(new URL(platform === "win32" ? "./hikoo-pty-helper.exe" : "./hikoo-pty-helper", import.meta.url));
  if (path.endsWith(".exe")) return unpackedPath(path);
  const contents = /^(.*[/\\]Contents)[/\\]Resources[/\\]app\.asar(?:\.unpacked)?[/\\]/.exec(path)?.[1];
  const external = contents && join(contents, "Helpers", "hikoo-pty-helper");
  return external && existsSync(external) ? external : unpackedPath(path);
}

export function isWindowsConPtySupported(osRelease: string): boolean {
  const [major, , build] = osRelease.split(".").map(Number);
  return major > 10 || (major === 10 && build >= 17763);
}

export interface EmbeddedTerminals {
  pty: PtyManager;
  shellOnline(): boolean;
}

export class PtyManager {
  private readonly sessions = new Map<string, PtySession>();
  private readonly opened = new Set<Listener<TerminalOpenedEvent>>();
  private readonly data = new Set<Listener<TerminalDataEvent>>();
  private readonly exited = new Set<Listener<TerminalExitEvent>>();
  private readonly state = new Set<Listener<TerminalStateEvent>>();
  private disposing?: Promise<void>;

  private readonly startupReason?: string;
  private conptyFailure?: string;

  constructor(private readonly helper?: string, readonly platform: NodeJS.Platform = process.platform, osRelease = release()) {
    if (platform !== "win32") return;
    if (!isWindowsConPtySupported(osRelease)) {
      this.startupReason = "内置终端需要 Windows 10 1809 或更新版本，请改用外部终端。";
    } else if (!helper) {
      const file = resolveTerminalPtyHelper(undefined, platform);
      let installed = false;
      try { installed = statSync(file, { throwIfNoEntry: false })?.isFile() === true; } catch { /* Unavailable. */ }
      if (!installed) this.startupReason = "当前安装缺少内置终端组件，请改用外部终端。";
    }
  }

  get supported() { return supportsEmbeddedTerminal(this.platform) && !this.unavailableReason; }
  get unavailableReason() { return this.conptyFailure ?? this.startupReason; }

  assertSupported() {
    if (!this.supported) throw terminalPlatformUnsupported(this.unavailableReason, this.conptyFailure !== undefined);
  }

  async open(options: TerminalOpenOptions = {}, onExit?: (event: TerminalExitEvent) => void, owner?: string) {
    this.assertSupported();
    if (this.disposing) throw failedPrecondition("Terminal manager is shutting down.");
    const helper = this.helper ?? resolveTerminalPtyHelper(undefined, this.platform);
    const session = new PtySession(helper, options,
      (event, peer) => { for (const listener of this.data) listener(event, owner, peer); },
      event => {
        try {
          onExit?.(event);
          for (const listener of this.exited) listener(event, owner);
        } finally {
          if (!event.workbench && (options.meta?.inline || options.kind === "tui")) this.sessions.delete(event.terminalId);
        }
      }, owner, this.platform,
      event => { for (const listener of this.state) listener(event, owner); });
    const { terminalId } = session.info;
    this.sessions.set(terminalId, session);
    try {
      await session.ready;
    } catch (error) {
      this.sessions.delete(terminalId);
      if (isVortexError(error) && error.details?.conptyDegraded === true) this.conptyFailure ??= error.message;
      if (this.platform === "win32") await session.kill();
      throw error;
    }
    for (const listener of this.opened) listener({ session: session.info, focus: options.focus }, owner);
    return session.info;
  }

  write(terminalId: string, data: string) { return this.require(terminalId).write(data); }
  resize(terminalId: string, cols: number, rows: number) { this.require(terminalId).resize(cols, rows); }
  list() { return [...this.sessions.values()].map(session => session.info); }
  bindNativeSession(terminalId: string, id: string) { this.sessions.get(terminalId)?.bindNativeSession(id); }
  info(terminalId: string) { return this.sessions.get(terminalId)?.info; }
  attach(terminalId: string, peer?: TerminalPeer) { return this.require(terminalId).attach(peer); }
  ownsAttachment(terminalId: string, attachId: string, peer: TerminalPeer) {
    return this.sessions.get(terminalId)?.ownsAttachment(attachId, peer) ?? false;
  }
  ack(terminalId: string, bytes: number, attachId?: string) { this.sessions.get(terminalId)?.ack(bytes, attachId); }
  isAttached(terminalId: string) { return this.sessions.get(terminalId)?.isAttached ?? false; }

  ownsInline(terminalId: string, owner: string) {
    const session = this.sessions.get(terminalId);
    return session?.owner === owner && session.info.meta?.inline === true;
  }

  detach(terminalId?: string, attachId?: string) {
    if (terminalId !== undefined) this.sessions.get(terminalId)?.detach(attachId);
    else for (const session of this.sessions.values()) session.detach();
  }

  detachPeer(peer: TerminalPeer) {
    for (const session of this.sessions.values()) session.detachPeer(peer);
  }

  attachmentFor(terminalId: string, peer: TerminalPeer) {
    return this.sessions.get(terminalId)?.attachmentFor(peer);
  }

  async stop(terminalId: string) {
    await this.require(terminalId).kill();
  }

  async kill(terminalId: string, signal?: TerminalSignal) {
    const session = this.sessions.get(terminalId);
    if (!session) return;
    await session.kill(signal);
    if (this.sessions.delete(terminalId) && session.info.meta?.workbench) {
      const { exitCode, signal, exitedAt } = session.info;
      for (const listener of this.exited) listener({
        terminalId, exitCode: exitCode ?? null, signal: signal ?? null, exitedAt: exitedAt!, workbench: true, removed: true,
      });
    }
  }

  disposeAll(): Promise<void> {
    return this.disposing ??= Promise.all([...this.sessions.keys()].map(id => this.kill(id))).then(() => undefined);
  }

  onOpened(listener: Listener<TerminalOpenedEvent>) {
    this.opened.add(listener);
    return () => { this.opened.delete(listener); };
  }
  onData(listener: Listener<TerminalDataEvent>) {
    this.data.add(listener);
    return () => { this.data.delete(listener); };
  }
  onExit(listener: Listener<TerminalExitEvent>) {
    this.exited.add(listener);
    return () => { this.exited.delete(listener); };
  }

  onState(listener: Listener<TerminalStateEvent>) {
    this.state.add(listener);
    return () => { this.state.delete(listener); };
  }

  private require(terminalId: string) {
    const session = this.sessions.get(terminalId);
    if (!session) throw notFound("Terminal session does not exist.");
    return session;
  }
}
