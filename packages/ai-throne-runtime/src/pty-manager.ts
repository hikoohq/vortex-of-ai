import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  failedPrecondition, notFound, supportsEmbeddedTerminal, type TerminalDataEvent, type TerminalExitEvent,
  type TerminalOpenedEvent, type TerminalOpenOptions, type TerminalSignal, type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";
import { unpackedPath } from "@hikoo-core/ai-tide-core";
import { PtySession, terminalPlatformUnsupported, type TerminalPeer } from "./pty-session.js";

type Listener<T> = (event: T, owner?: string, peer?: TerminalPeer) => void;

export function resolveTerminalPtyHelper(path = fileURLToPath(new URL("./hikoo-pty-helper", import.meta.url))): string {
  const contents = /^(.*[/\\]Contents)[/\\]Resources[/\\]app\.asar(?:\.unpacked)?[/\\]/.exec(path)?.[1];
  const external = contents && join(contents, "Helpers", "hikoo-pty-helper");
  return external && existsSync(external) ? external : unpackedPath(path);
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

  readonly supported: boolean;

  constructor(private readonly helper?: string, private readonly platform: NodeJS.Platform = process.platform) {
    this.supported = supportsEmbeddedTerminal(platform);
  }

  async open(options: TerminalOpenOptions = {}, onExit?: (event: TerminalExitEvent) => void, owner?: string) {
    if (!this.supported) throw terminalPlatformUnsupported();
    if (this.disposing) throw failedPrecondition("Terminal manager is shutting down.");
    const helper = this.helper ?? resolveTerminalPtyHelper();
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
      throw error;
    }
    for (const listener of this.opened) listener({ session: session.info, focus: options.focus }, owner);
    return session.info;
  }

  write(terminalId: string, data: string) { return this.require(terminalId).write(data); }
  resize(terminalId: string, cols: number, rows: number) { this.require(terminalId).resize(cols, rows); }
  list() { return [...this.sessions.values()].map(session => session.info); }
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
