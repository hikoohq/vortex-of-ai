import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { constants, homedir } from "node:os";
import { basename, resolve, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  DETAIL_CODES, failedPrecondition, notSupported, supportsEmbeddedTerminal, unavailable, type RpcCallContext, type TerminalAttachResult,
  type TerminalActivityState, type TerminalDataEvent, type TerminalExitEvent,
  type TerminalOpenOptions, type TerminalSessionInfo, type TerminalSignal, type TerminalStateEvent,
} from "@hikoo-core/ai-law-contracts";
import { buildIsolatedEnv, findWindowsExecutable, planWindowsProcess, windowsEnvValue } from "@hikoo-core/ai-tide-core";

const BATCH_BYTES = 16 * 1024;
const REPLAY_BYTES = 128 * 1024;
const HIGH_WATER_BYTES = 256 * 1024;
const LOW_WATER_BYTES = 64 * 1024;
const ACTIVITY_IDLE_SETTLE_MS = 1_800;
const ACTIVITY_TAIL_CHARS = 256;
const confirmationPrompt = /\[(?:[yY]\/[nN]|yes\/no)\]|\b(?:Allow|Approve|Confirm|Proceed|Continue|Trust|Password|Passphrase)\b[^\r\n]{0,60}[?:]\s*$|(?:确认|允许|继续|是否|密码|授权)[^\r\n]{0,40}[？?:：]\s*$/i;

export type TerminalPeer = NonNullable<RpcCallContext["terminalPeer"]>;
type Attachment = { owner: TerminalPeer; bytes: number; lastSeq?: number };
type ActivityEscape = "escape" | "csi" | "osc" | "osc-escape";

export function defaultTerminalShell(platform = process.platform, env = process.env, find = findWindowsExecutable) {
  if (platform !== "win32") return env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const system = windowsEnvValue(env, "SystemRoot") ?? windowsEnvValue(env, "WINDIR");
  return find("pwsh.exe", { env }) ?? find("powershell.exe", {
    env, extraDirs: system ? [win32.join(system, "System32", "WindowsPowerShell", "v1.0")] : [],
  }) ?? (windowsEnvValue(env, "COMSPEC") || "cmd.exe");
}

export function defaultTerminalShellArgs(command: string, platform = process.platform) {
  if (platform !== "win32") return ["-l"];
  return /^(?:pwsh|powershell)(?:\.exe)?$/i.test(win32.basename(command)) ? ["-NoLogo"] : [];
}

function dimension(value: number | undefined, fallback: number, min: number, max: number) {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
}

function size(cols?: number, rows?: number) {
  return { cols: dimension(cols, 80, 20, 500), rows: dimension(rows, 24, 5, 200) };
}

const terminalStartFailed = () => unavailable(
  "终端启动失败，未能拉起系统命令行。请重试，或在「设置」中检查默认终端配置。",
  { code: "TERMINAL_START_FAILED" },
);

export const terminalPlatformUnsupported = (reason?: string, conptyDegraded = false) => notSupported(
  reason ?? "当前系统暂不支持内置终端，请改用外部终端（Windows Terminal / PowerShell）。",
  { code: DETAIL_CODES.TERMINAL_PLATFORM_UNSUPPORTED, ...(conptyDegraded && { conptyDegraded }) },
);

function cwdError(cwd: string) {
  try {
    if (statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") return terminalStartFailed();
  }
  return failedPrecondition(
    "终端没能打开，因为当前工作目录已不存在。请重新选择有效目录后再开终端。",
    { code: "TERMINAL_CWD_NOT_FOUND" },
  );
}

// A cut immediately before a continuation byte would split a code point.
function boundary(bytes: Buffer, at: number, step: -1 | 1) {
  while (at < bytes.length && (bytes[at] & 0xc0) === 0x80) at += step;
  return at;
}

export class PtySession {
  private readonly session: TerminalSessionInfo;
  private readonly input: Writable;
  private readonly output: Readable;
  private readonly control: Writable;
  private readonly child: ReturnType<typeof spawn>;
  private readonly windows: boolean;
  private shutdownTimer?: ReturnType<typeof setTimeout>;
  private readonly decoder = new StringDecoder("utf8");
  private readonly replay: Buffer[] = [];
  private replaySize = 0;
  private seq = 0;
  private pending = "";
  private pendingSize = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private attached = false;
  private unackedBytes = 0;
  private readonly peers = new Map<string, Attachment>();
  private paused = false;
  private activityReady = false;
  private activityStopped = false;
  private activityTimer?: ReturnType<typeof setTimeout>;
  private activityEscape?: ActivityEscape;
  private promptTail = "";
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;

  constructor(
    helper: string, options: TerminalOpenOptions,
    private readonly onData: (event: TerminalDataEvent, peer?: TerminalPeer) => void,
    onExit: (event: TerminalExitEvent) => void,
    readonly owner?: string,
    platform: NodeJS.Platform = process.platform,
    private readonly onState?: (event: TerminalStateEvent) => void,
  ) {
    if (!supportsEmbeddedTerminal(platform)) throw terminalPlatformUnsupported();
    this.windows = platform === "win32";
    const terminalId = randomUUID(), dims = size(options.cols, options.rows);
    const cwd = resolve(options.cwd ?? homedir());
    const directoryError = cwdError(cwd);
    if (directoryError) throw directoryError;
    const command = options.command ?? defaultTerminalShell(platform);
    const args = options.args ?? (options.command ? [] : defaultTerminalShellArgs(command, platform));
    const env = buildIsolatedEnv(process.env, {
      HOME: process.env.HOME || homedir(), USER: process.env.USER, LOGNAME: process.env.LOGNAME,
      TERM: "xterm-256color", COLORTERM: "truecolor", LANG: process.env.LANG || "en_US.UTF-8",
      ...options.env,
    }, platform);
    let child: ReturnType<typeof spawn>;
    try {
      const dimensions = [String(dims.cols), String(dims.rows)];
      if (this.windows) {
        const launch = planWindowsProcess(command, args, { cwd, env, extraDirs: [cwd] });
        child = spawn(helper, ["--pty", ...dimensions, ...(launch.verbatim ? ["--verbatim"] : []),
          "--", launch.command, ...launch.args], {
          cwd, env: { ...env, HIKOO_PTY_PARENT_PID: String(process.pid) }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        });
      } else {
        child = spawn(helper, [...dimensions, "3", "--", command, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe", "pipe"] });
      }
    } catch {
      throw terminalStartFailed();
    }
    this.session = {
      terminalId, kind: options.kind ?? "shell", title: options.title ?? (this.windows ? win32.basename(command) : basename(command)), cwd, command,
      ...dims, status: "running", pid: child.pid, createdAt: new Date().toISOString(),
      ...(options.meta && { meta: { ...options.meta } }),
      ...(options.meta?.workbench && { activity: "starting" }),
    };
    this.child = child;
    this.input = child.stdin!;
    this.output = child.stdout!;
    this.control = this.windows ? this.input : child.stdio[3] as Writable;
    // Closing a terminal can race an in-flight pipe write.
    this.input.on("error", () => {});
    if (!this.windows) this.control.on("error", () => {});
    this.output.on("data", (chunk: Buffer) => this.append(this.decoder.write(chunk)));
    child.once("exit", () => {
      this.unackedBytes = 0;
      this.resumeOutput();
    });
    let started = false;
    let failStartup: (() => void) | undefined;
    this.ready = new Promise<void>((resolve, reject) => {
      let failed = false;
      let diagnostic = "";
      const timeout = this.windows ? setTimeout(() => onFailure(), 8_000) : undefined;
      const onFailure = () => {
        if (started || failed) return;
        failed = true;
        clearTimeout(timeout);
        reject(this.windows && diagnostic.startsWith("!CONPTY:")
          ? terminalPlatformUnsupported("当前 Windows 的内置终端不可用，会自动切换到外部终端（Windows Terminal 或 PowerShell）。", true)
          : cwdError(cwd) ?? terminalStartFailed());
      };
      failStartup = onFailure;
      child.on("error", onFailure);
      if (this.windows) child.stderr!.on("data", (chunk: Buffer) => {
        diagnostic = (diagnostic + chunk.toString("utf8")).slice(0, 256);
      });
      else child.stderr!.once("data", onFailure);
      child.stderr!.once("end", () => {
        if (failed) return;
        if (diagnostic || (this.windows && this.control.writableEnded)) return onFailure();
        clearTimeout(timeout);
        started = true;
        resolve();
        if (this.workbench && !this.activityStopped) {
          this.activityReady = true;
          if (this.session.lastOutputAt) this.session.activity = "active";
          this.settleActivity();
        }
      });
    });
    this.closed = new Promise<void>((resolve) => {
      child.once("close", (exitCode, signal) => {
        failStartup?.();
        clearTimeout(this.shutdownTimer);
        this.stopActivity();
        this.append(this.decoder.end());
        this.flush();
        this.detach();
        const exitedAt = new Date().toISOString();
        Object.assign(this.session, { status: "exited", exitCode, signal, exitedAt });
        if (started && this.workbench) this.setActivity("exited");
        for (const [attachId, peer] of this.peers) this.resyncPeer(attachId, peer);
        this.peers.clear();
        resolve();
        if (started) onExit({ terminalId, exitCode, signal, exitedAt, ...(this.workbench && { workbench: true }) });
      });
    });
  }

  get info(): TerminalSessionInfo {
    const { meta, ...snapshot } = this.session;
    return { ...snapshot, ...(meta && { meta: { ...meta } }) };
  }

  get isAttached(): boolean { return this.attached; }
  get workbench(): boolean { return this.session.meta?.workbench === true; }

  attach(owner?: TerminalPeer): TerminalAttachResult {
    this.flush();
    const attachId = owner && randomUUID();
    if (owner && attachId) this.peers.set(attachId, { owner, bytes: 0, lastSeq: this.seq });
    else {
      this.attached = true;
      this.unackedBytes = 0;
    }
    this.resumeOutput();
    return { session: this.info, replay: Buffer.concat(this.replay, this.replaySize).toString("utf8"), seq: this.seq,
      ...(attachId && { attachId }) };
  }

  ownsAttachment(attachId: string, owner: TerminalPeer): boolean {
    const attached = this.peers.get(attachId)?.owner;
    return attached?.connectionId === owner.connectionId && attached.webContentsId === owner.webContentsId;
  }

  attachmentFor(owner: TerminalPeer): string | undefined {
    for (const [attachId, peer] of this.peers) {
      if (peer.owner.connectionId === owner.connectionId && peer.owner.webContentsId === owner.webContentsId) return attachId;
    }
  }

  ack(bytes: number, attachId?: string): void {
    if (attachId) {
      const peer = this.peers.get(attachId);
      if (peer) {
        peer.bytes = Math.max(0, peer.bytes - bytes);
        if (peer.bytes < HIGH_WATER_BYTES) this.resyncPeer(attachId, peer);
      }
      return;
    }
    if (!this.attached || !Number.isFinite(bytes) || bytes <= 0) return;
    this.unackedBytes = Math.max(0, this.unackedBytes - bytes);
    if (this.paused && this.unackedBytes <= LOW_WATER_BYTES) this.resumeOutput();
  }

  detach(attachId?: string): void {
    if (attachId) {
      this.peers.delete(attachId);
      return;
    }
    this.attached = false;
    this.unackedBytes = 0;
    this.resumeOutput();
  }

  detachPeer(owner: TerminalPeer): void {
    for (const [attachId, peer] of this.peers) {
      if (peer.owner.connectionId === owner.connectionId &&
        (owner.webContentsId === undefined || owner.webContentsId === peer.owner.webContentsId)) this.detach(attachId);
    }
  }

  write(data: string): Promise<void> {
    this.requireRunning();
    if (this.workbench && data) {
      if (this.pendingSize > 0) this.flush();
      this.promptTail = "";
      if (this.session.activity === "awaiting-input") {
        this.setActivity("active");
        this.settleActivity();
      }
    }
    if (this.paused && data.includes("\x03")) {
      this.unackedBytes = 0;
      this.resumeOutput();
      if (this.pendingSize > 0) this.flush();
    }
    let payload: string | Buffer = data;
    if (this.windows) {
      const bytes = Buffer.from(data), header = Buffer.alloc(5);
      header.writeUInt32LE(bytes.length, 1);
      payload = Buffer.concat([header, bytes]);
    }
    return new Promise<void>((resolve, reject) => this.input.write(payload, error => error ? reject(error) : resolve()));
  }

  resize(cols: number, rows: number): void {
    this.requireRunning();
    const next = size(cols, rows);
    if (next.cols === this.session.cols && next.rows === this.session.rows) return;
    if (this.windows) {
      const frame = Buffer.alloc(5);
      frame[0] = 1;
      frame.writeUInt16LE(next.cols, 1);
      frame.writeUInt16LE(next.rows, 3);
      this.control.write(frame);
    } else this.control.write("R " + next.cols + " " + next.rows + "\n");
    Object.assign(this.session, next);
  }

  kill(signal?: TerminalSignal): Promise<void> {
    this.stopActivity();
    if (!this.control.destroyed && !this.control.writableEnded) {
      if (this.windows) {
        this.control.end(Buffer.from([2, constants.signals[signal ?? "SIGHUP"]]));
      } else if (signal) this.control.end("K " + constants.signals[signal] + "\n");
      else this.control.end();
    }
    if (this.windows && this.session.status === "running" && !this.shutdownTimer) {
      // Closing ConPTY can wait on synchronous I/O. Terminating the helper closes its job handle.
      this.shutdownTimer = setTimeout(() => this.child.kill("SIGKILL"), 2_000);
      this.shutdownTimer.unref();
    }
    this.peers.clear();
    this.detach();
    return this.closed;
  }

  private pauseOutput() {
    this.paused = true;
    this.output.pause();
  }

  private resumeOutput() {
    if (!this.paused) return;
    this.paused = false;
    this.output.resume();
  }

  private requireRunning() {
    if (this.session.status !== "running" || this.control.writableEnded) throw failedPrecondition("Terminal has exited.");
  }

  private append(text: string) {
    if (!text) return;
    this.pending += text;
    this.pendingSize += Buffer.byteLength(text);
    if (this.pendingSize >= BATCH_BYTES) this.flush();
    else this.flushTimer ??= setTimeout(() => this.flush(), 16);
  }

  private resyncPeer(attachId: string, peer: Attachment) {
    if (peer.lastSeq === undefined || peer.lastSeq === this.seq) return;
    // Pause this attachment until the viewer requests a fresh replay.
    peer.lastSeq = undefined;
    this.onData({ terminalId: this.session.terminalId, attachId, seq: this.seq, data: "", resync: true }, peer.owner);
  }

  bindNativeSession(nativeSessionId: string) {
    const { meta, status, activity } = this.session;
    if (!meta?.workbench || !activity || status !== "running" || meta.nativeSessionId) return;
    meta.nativeSessionId = nativeSessionId;
    this.setActivity(activity, nativeSessionId);
  }

  private setActivity(activity: TerminalActivityState, nativeSessionId?: string) {
    if (this.session.activity === activity && !nativeSessionId) return;
    const { terminalId, lastOutputAt } = this.session;
    this.session.activity = activity;
    this.onState?.({ terminalId, activity, ...(lastOutputAt && { lastOutputAt }), workbench: true,
      ...(nativeSessionId && { nativeSessionId }) });
  }

  private stopActivity() {
    this.activityStopped = true;
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
  }

  private settleActivity() {
    if (!this.activityReady || this.activityStopped) return;
    clearTimeout(this.activityTimer);
    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      const line = this.promptTail.trimEnd().split(/[\r\n]/).at(-1) ?? "";
      this.setActivity(this.promptTail.endsWith("\x07") || confirmationPrompt.test(line) ? "awaiting-input" : "idle");
    }, ACTIVITY_IDLE_SETTLE_MS);
    this.activityTimer.unref();
  }

  private recordActivity(output: string) {
    this.session.lastOutputAt = new Date().toISOString();
    if (this.activityStopped) return;
    // Strip CSI and OSC sequences, including escapes split over multiple output batches.
    let visible = "", start = 0;
    for (let i = this.activityEscape ? 0 : output.indexOf("\x1b"); i >= 0 && i < output.length; i++) {
      const char = output[i];
      switch (this.activityEscape) {
        case "escape":
          this.activityEscape = char === "[" ? "csi" : char === "]" ? "osc" : undefined;
          break;
        case "csi":
          if (char === "\x1b") this.activityEscape = "escape";
          else if (char >= "@" && char <= "~") this.activityEscape = undefined;
          break;
        case "osc":
          if (char === "\x07") this.activityEscape = undefined;
          else if (char === "\x1b") this.activityEscape = "osc-escape";
          break;
        case "osc-escape":
          this.activityEscape = char === "\\" || char === "\x07" ? undefined : "osc";
          break;
        default:
          if (char !== "\x1b") continue;
          visible += output.slice(start, i);
          this.activityEscape = "escape";
      }
      start = i + 1;
    }
    this.promptTail = (this.promptTail + visible + output.slice(start)).slice(-ACTIVITY_TAIL_CHARS);
    if (this.activityReady) {
      this.setActivity("active");
      this.settleActivity();
    }
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const output = this.pending;
    this.pending = "";
    this.pendingSize = 0;
    if (output && this.workbench) this.recordActivity(output);
    let bytes = Buffer.from(output);
    while (bytes.length) {
      const end = boundary(bytes, Math.min(bytes.length, BATCH_BYTES), -1);
      const chunk = bytes.subarray(0, end);
      bytes = bytes.subarray(end);
      this.remember(chunk);
      const event = { terminalId: this.session.terminalId, data: chunk.toString("utf8"), seq: ++this.seq };
      for (const [attachId, peer] of this.peers) {
        if (peer.bytes >= HIGH_WATER_BYTES || peer.lastSeq !== event.seq - 1) continue;
        peer.lastSeq = event.seq;
        peer.bytes += chunk.length;
        this.onData({ ...event, attachId }, peer.owner);
      }
      if (this.workbench) continue;
      if (this.attached) {
        this.unackedBytes += chunk.length;
        if (!this.paused && this.unackedBytes >= HIGH_WATER_BYTES) this.pauseOutput();
      }
      this.onData(event);
    }
  }

  private remember(chunk: Buffer) {
    this.replay.push(chunk);
    this.replaySize += chunk.length;
    while (this.replaySize > REPLAY_BYTES) {
      const oldest = this.replay[0], excess = this.replaySize - REPLAY_BYTES;
      if (excess >= oldest.length) {
        this.replay.shift();
        this.replaySize -= oldest.length;
      } else {
        const start = boundary(oldest, excess, 1);
        this.replay[0] = oldest.subarray(start);
        this.replaySize -= start;
      }
    }
  }
}
